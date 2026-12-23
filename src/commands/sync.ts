import chalk from "chalk";
import ora from "ora";

import { buildPayload, hashWatermark, latestWatermark } from "../aggregate/payload.js";
import {
  getCoverage,
  type Coverage,
  IngestConflict,
  NeedsReauth,
  postIngest,
  RateLimited,
} from "../api/ingest-client.js";
import { getMachineId, hasMachineOwner, legacyMachineId, pinMachineId, systemMachineId } from "../auth/machine.js";
import { readConfig, writeConfig, type Config } from "../auth/config.js";
import { runDeviceFlow, type DeviceIdentity } from "../auth/device-flow.js";
import { readPackageInfo } from "../package.js";
import {
  dedupe,
  detectOutputTokenUndercount,
  recordWatermarkKey,
} from "../parse/dedupe.js";
import { streamAllRecords, type RawRecord } from "../parse/jsonl.js";
import { toLocalDateKey } from "../parse/hours.js";
import { resolveClaudeDir } from "../parse/paths.js";

const DEFAULT_API = "https://www.claudeusage.com";
const { version } = readPackageInfo(import.meta.url);
// The server refuses an upload that ends more than this far ahead of its clock.
const MAX_CLOCK_LEAD_MS = 5 * 60_000;

export type SyncOptions = {
  dryRun?: boolean;
  full?: boolean;
  since?: string;
  token?: string;
};

export function parseSince(value: string): number {
  const date = new Date(`${value}T00:00:00`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      !Number.isFinite(date.getTime()) || date.getDate() !== Number(value.slice(-2))) {
    throw new Error(`bad --since value: ${value}`);
  }
  return date.getTime();
}

type Cursor = Pick<Config, "lastSyncAt" | "lastSyncMessageId">;

// A streaming request can produce multiple lines straddling the checkpoint.
// Once an earlier line was counted, uploading the final cumulative counters
// again would count the same input and message twice.
export function pendingRecords(records: RawRecord[], cursor?: Cursor): RawRecord[] {
  if (!cursor?.lastSyncAt) return dedupe(records);
  const { lastSyncMessageId } = cursor;
  const lastSyncAt = new Date(cursor.lastSyncAt).toISOString();
  const counted = new Map<string, RawRecord>();
  const daySessions = new Set<string>();
  const sessionKey = (record: RawRecord) => toLocalDateKey(new Date(record.timestamp)) + ":" + record.sessionId;
  const pending: RawRecord[] = [];
  for (const record of records) {
    const key = recordWatermarkKey(record);
    if (record.timestamp < lastSyncAt ||
        (record.timestamp === lastSyncAt && (!lastSyncMessageId || key <= lastSyncMessageId))) {
      const prior = counted.get(key);
      if (!prior || record.outputTokens > prior.outputTokens) counted.set(key, record);
      if (record.sessionId) daySessions.add(sessionKey(record));
    } else {
      pending.push(record);
    }
  }
  const selected: RawRecord[] = [];
  for (const record of dedupe(pending)) {
    const prior = counted.get(recordWatermarkKey(record));
    if (prior) {
      if (record.outputTokens <= prior.outputTokens) continue;
      selected.push({
        ...record,
        continuation: true,
        sessionId: "",
        inputTokens: Math.max(0, record.inputTokens - prior.inputTokens),
        cacheCreateTokens: Math.max(0, record.cacheCreateTokens - prior.cacheCreateTokens),
        cacheReadTokens: Math.max(0, record.cacheReadTokens - prior.cacheReadTokens),
        outputTokens: record.outputTokens - prior.outputTokens,
      });
    } else {
      selected.push(record.sessionId && daySessions.has(sessionKey(record))
        ? { ...record, sessionId: "" } : record);
    }
  }
  return selected;
}

// The latest time a record may have and still be uploaded. Usually that is this
// computer's own time, so a clock that is a little fast changes nothing. A clock
// too fast for the server would block every upload, so then the server's counts.
export function latestUploadTime(localNow: number, serverNow: number): number {
  return localNow - serverNow > MAX_CLOCK_LEAD_MS ? serverNow : localNow;
}

// Leaves out records dated after the limit, which a wrong clock can write. One
// of them would make the server refuse the whole upload. They must go before
// the checkpoint moves: past it, all records made until that date would look
// already sent. Once their date has passed, a normal sync uploads them.
export function withoutFutureRecords(records: RawRecord[], limit: number): RawRecord[] {
  const usable = records.filter(row => Date.parse(row.timestamp) <= limit);
  const skipped = records.length - usable.length;
  if (skipped) {
    console.log(chalk.yellow(`skipped ${skipped} ${skipped === 1 ? "record" : "records"} dated in the future. ` +
      "Check this computer's clock. A sync after that date uploads what was skipped."));
  }
  return usable;
}

// What is left to upload once the server has said what it holds for this
// machine id. Ids followed the hostname before they were stored, so an older
// or missing server window can be this same computer under an earlier id. On
// an account with data the local checkpoint therefore never moves back: that
// history is already counted, and the server adds whatever it receives.
export function recordsAfterProbe(
  records: RawRecord[],
  checkpoint: Cursor | undefined,
  coverage: Pick<Coverage, "hasData" | "machineWindowEnd">,
): RawRecord[] {
  const serverEnd = coverage.machineWindowEnd ? new Date(coverage.machineWindowEnd).toISOString() : undefined;
  if (checkpoint?.lastSyncAt && coverage.hasData &&
      !(serverEnd && Date.parse(serverEnd) > Date.parse(checkpoint.lastSyncAt))) {
    return pendingRecords(records, checkpoint);
  }
  return pendingRecords(records, { lastSyncAt: serverEnd });
}

function printDryRun(records: RawRecord[]) {
  const payload = buildPayload(records, version, "preview");
  const totals = { input: 0, output: 0, cacheCreate: 0, cacheRead: 0, messages: 0 };

  console.log(chalk.bold("\ndry run - local payload preview:"));
  console.log("  records:     ", records.length);
  console.log("  windowStart: ", payload.windowStart);
  console.log("  windowEnd:   ", payload.windowEnd);
  console.log("  sessions:    ", payload.sessionCount);
  console.log("  dailyBuckets:", payload.dailyBuckets.length);
  for (const day of payload.dailyBuckets) {
    console.log(`  ${day.date}  ${day.hoursActive} active hours`);
    for (const [id, model] of Object.entries(day.perModel)) {
      totals.input += model.inputTokens;
      totals.output += model.outputTokens;
      totals.cacheCreate += model.cacheCreateTokens;
      totals.cacheRead += model.cacheReadTokens;
      totals.messages += model.messageCount;
      console.log(`    ${id}  input=${model.inputTokens} output=${model.outputTokens} cacheWrite=${model.cacheCreateTokens} cacheRead=${model.cacheReadTokens}`);
    }
  }
  console.log("  messages:    ", totals.messages);
  console.log("  inputTokens: ", totals.input);
  console.log("  outputTokens:", totals.output);
  console.log("  cacheCreate: ", totals.cacheCreate);
  console.log("  cacheRead:   ", totals.cacheRead);
  console.log("No upload. The server may already have some of these records.");
}

// The ids this computer may have uploaded under besides the given one: the
// platform-derived one and the one from its current hostname.
function otherMachineIds(id: string): string[] {
  return [...new Set([systemMachineId(), legacyMachineId()])].filter(other => other !== id);
}

type CheckpointStatus = "reached" | "later" | "empty" | "unconfirmed";

// What an account says about a checkpoint written before the CLI recorded the
// account id: one of this computer's ids holds it or a later window, or the
// account has no data.
export async function checkpointStatus(apiBase: string, token: string, checkpoint: Cursor): Promise<CheckpointStatus> {
  const id = getMachineId(false, true);
  let later = false;
  for (const machineId of [id, ...otherMachineIds(id)]) {
    const coverage = await getCoverage(apiBase, token, machineId);
    if (!coverage.hasData) return "empty";
    if (holdsCheckpoint(coverage, checkpoint)) return "reached";
    later ||= Boolean(coverage.machineWindowEnd &&
      Date.parse(coverage.machineWindowEnd) > Date.parse(checkpoint.lastSyncAt!));
  }
  return later ? "later" : "unconfirmed";
}

// The config after a new sign-in. A checkpoint carries over to the same
// account, or from an older folder when the new account holds it.
export function replacementConfig(apiBase: string, device: DeviceIdentity, previous: Config | undefined,
  status: CheckpointStatus | undefined): Config {
  const keep = previous && (previous.userId ? previous.userId === device.userId : status === "reached");
  return {
    ...(keep ? previous : {}),
    apiBase,
    token: device.token,
    userId: device.userId,
    username: device.username ?? undefined,
  };
}

async function authorize(apiBase: string, previous?: Config): Promise<Config> {
  const device = await runDeviceFlow(apiBase);
  // Older clients did not record the account id. A later window lets the
  // server's coverage take over; no confirmation at all could upload twice.
  const status = previous?.lastSyncAt && !previous.userId
    ? await checkpointStatus(apiBase, device.token, previous) : undefined;
  if (status === "unconfirmed") {
    throw new Error("Cannot confirm the older account's checkpoint. Check the account and original sync folder.");
  }
  const config = replacementConfig(apiBase, device, previous, status);
  await writeConfig(config);
  return config;
}

// The server's last receipt as a cursor. A saved key whose hash the server
// holds names the receipt when its transcript is gone. With localAhead, the
// saved checkpoint wins at the same instant when it is further on: a later key
// was sent, maybe under another id, and no key means the instant was closed.
type ServerCursor = Cursor & { unknownKey?: boolean };

function confirmedCursor(records: RawRecord[], coverage: Coverage, local?: Cursor, localAhead = true): ServerCursor {
  if (!coverage.machineWindowEnd) return {};
  const lastSyncAt = new Date(coverage.machineWindowEnd).toISOString();
  const sameInstant = Boolean(local?.lastSyncAt && Date.parse(local.lastSyncAt) === Date.parse(lastSyncAt));
  if (localAhead && sameInstant && !local?.lastSyncMessageId) return { lastSyncAt };
  const localKey = sameInstant ? local?.lastSyncMessageId : undefined;
  const last = coverage.machineWindowKey && records.find(row =>
    row.timestamp === lastSyncAt && hashWatermark(recordWatermarkKey(row)) === coverage.machineWindowKey);
  // The saved key also proves the receipt when its transcript is gone.
  const key = last ? recordWatermarkKey(last)
    : localKey && hashWatermark(localKey) === coverage.machineWindowKey ? localKey : undefined;
  if (localAhead && key && localKey && localKey > key) return { lastSyncAt, lastSyncMessageId: localKey };
  return { lastSyncAt, lastSyncMessageId: key, ...(coverage.machineWindowKey && !key ? { unknownKey: true } : {}) };
}

// Whether this window ends at the checkpoint: a later window proves only that
// this computer uploaded something, not that the checkpoint is its own.
// Receipts from 0.4.3 and older carry no key, so they match on the instant.
function holdsCheckpoint(coverage: Coverage, checkpoint: Cursor): boolean {
  const key = checkpoint.lastSyncMessageId;
  return Boolean(coverage.machineWindowEnd && checkpoint.lastSyncAt &&
    Date.parse(coverage.machineWindowEnd) === Date.parse(checkpoint.lastSyncAt) &&
    (!coverage.machineWindowKey || (key && coverage.machineWindowKey === hashWatermark(key))));
}

// Whether cursor a is past b. A confirmed instant without a key covers all of
// it; a key the server holds but this computer cannot name ranks lowest.
function isAfter(a: ServerCursor, b: ServerCursor): boolean {
  if (!a.lastSyncAt) return false;
  if (!b.lastSyncAt) return true;
  const order = Date.parse(a.lastSyncAt) - Date.parse(b.lastSyncAt);
  if (order) return order > 0;
  if (a.unknownKey) return false;
  if (b.unknownKey) return true;
  if (!b.lastSyncMessageId) return false;
  return !a.lastSyncMessageId || a.lastSyncMessageId > b.lastSyncMessageId;
}

async function syncAccount(
  config: Config,
  records: RawRecord[],
  options: SyncOptions,
): Promise<void> {
  const { apiBase, token } = config;
  const checkpoint = config.lastSyncAt && new Date(config.lastSyncAt).toISOString();
  const migrating = !hasMachineOwner();
  // A prior request may have committed after a lost response, or used
  // --token without changing the local checkpoint. Always check the server.
  let machineId = getMachineId(false, Boolean(checkpoint));
  let coverage = await getCoverage(apiBase, token, machineId);
  const windows = [coverage];
  let closedAt: string | undefined;
  if (coverage.hasData) {
    // This computer may also have uploaded under its other ids: a headless
    // upload, an older installation or an earlier hostname. Continue from the
    // latest window, ranked by the server's receipts alone.
    let best = { id: machineId, coverage, cursor: confirmedCursor(records, coverage, config, false) };
    const cursors = [best.cursor];
    for (const id of otherMachineIds(machineId)) {
      const other = await getCoverage(apiBase, token, id);
      windows.push(other);
      const cursor = confirmedCursor(records, other, config, false);
      cursors.push(cursor);
      if (isAfter(cursor, best.cursor)) best = { id, coverage: other, cursor };
    }
    closedAt = cursors.find(cursor => cursor.unknownKey && cursor.lastSyncAt === best.cursor.lastSyncAt)?.lastSyncAt;
    // Another computer can share a hostname id, so take another id's window
    // only if its last record is on this computer.
    if (best.id !== machineId) {
      const matches = best.coverage.machineWindowKey
        ? best.cursor.lastSyncMessageId
        : records.some(row => row.timestamp === best.cursor.lastSyncAt);
      if (!matches) throw new Error("Cannot match the saved sync checkpoint to this computer. Check the original sync folder.");
      machineId = best.id;
      coverage = best.coverage;
    }
  }
  // A folder from an older CLI has no identity files. Its checkpoint must be
  // this computer's: a local record or one of its server windows holds it.
  if (checkpoint && migrating &&
      !records.some(row => row.timestamp === checkpoint &&
        (!config.lastSyncMessageId || recordWatermarkKey(row) === config.lastSyncMessageId)) &&
      !windows.some(window => holdsCheckpoint(window, config))) {
    throw new Error("Unable to match the saved sync checkpoint to this computer. Check the sync folder before uploading.");
  }
  const confirmed = confirmedCursor(records, coverage, config);
  // A receipt this computer cannot name may hold any message at its instant,
  // so that whole instant counts as sent.
  const cursor: Cursor = confirmed.lastSyncAt && confirmed.lastSyncAt === closedAt
    ? { lastSyncAt: closedAt } : confirmed;
  if (coverage.hasData && !cursor.lastSyncAt && records.length &&
      (options.token || ((options.full || options.since || checkpoint) && pendingRecords(records, config).length))) {
    throw new Error("This machine has no upload history. These records may be already counted. Restore the original sync folder before replaying history.");
  }

  if (!options.token) {
    const pinned = pinMachineId(machineId);
    if (pinned && config.localMachineId !== pinned) {
      config.localMachineId = pinned;
      await writeConfig(config);
    }
  }
  // A confirmed instant with no recoverable key is closed. Replaying just
  // part of that instant would duplicate messages after a lost response.
  if (!coverage.hasData || (cursor.lastSyncAt && (!checkpoint || cursor.lastSyncAt >= checkpoint))) {
    if (config.lastSyncAt !== cursor.lastSyncAt || config.lastSyncMessageId !== cursor.lastSyncMessageId) {
      config.lastSyncAt = cursor.lastSyncAt;
      config.lastSyncMessageId = cursor.lastSyncMessageId;
      if (!options.token) await writeConfig(config);
    }
  }
  // Only the upload leaves future records out. The checks above need them to
  // recognize an earlier upload when this computer's clock is now too slow.
  const uploadable = withoutFutureRecords(records, latestUploadTime(Date.now(), coverage.serverNow));
  let selected = recordsAfterProbe(uploadable, config, coverage);
  if (options.since) {
    const cutoff = parseSince(options.since);
    const inRange = selected.filter(row => Date.parse(row.timestamp) >= cutoff);
    if (inRange.length && inRange.length !== selected.length) {
      throw new Error("There are unsent records before --since. Run a normal sync first.");
    }
    selected = inRange;
  }
  if (selected.length === 0) {
    console.log(chalk.yellow("no new Claude Code usage records to sync."));
    return;
  }

  if (detectOutputTokenUndercount(selected)) {
    console.log(chalk.yellow("Some output counts look incomplete. Avoid syncing mid-response."));
  }
  if (!config.consentAcceptedAt) {
    console.log("Uploading usage totals, model names and device metadata. Chats and code stay local.");
    console.log(chalk.gray("https://www.claudeusage.com/privacy"));
  }

  const post = () => postIngest(apiBase, token, {
    ...buildPayload(selected, version, machineId),
    previousBatchId: coverage.machineBatchId,
  });
  let result;
  try {
    result = await post();
  } catch (error) {
    if (!(error instanceof IngestConflict) || error.code !== "ingest_overlap") throw error;
    coverage = await getCoverage(apiBase, token, machineId);
    const confirmed = confirmedCursor(records, coverage, config);
    const accepted = error.lastAcceptedWindowEnd;
    if (accepted && (!confirmed.lastSyncAt || Date.parse(accepted) > Date.parse(confirmed.lastSyncAt))) {
      confirmed.lastSyncAt = new Date(accepted).toISOString();
      confirmed.lastSyncMessageId = undefined;
    }
    if (!confirmed.lastSyncAt) throw error;
    if (!config.lastSyncAt || Date.parse(confirmed.lastSyncAt) >= Date.parse(config.lastSyncAt)) {
      config.lastSyncAt = confirmed.lastSyncAt;
      config.lastSyncMessageId = confirmed.lastSyncMessageId;
      if (!options.token) await writeConfig(config);
    }
    selected = pendingRecords(uploadable, config);
    if (options.since) {
      const cutoff = parseSince(options.since);
      selected = selected.filter(row => Date.parse(row.timestamp) >= cutoff);
    }
    if (!selected.length) {
      console.log(chalk.yellow("no new Claude Code usage records to sync."));
      return;
    }
    result = await post();
  }

  if (!result.accepted) throw new Error("server did not accept the upload");
  if (!options.token) {
    await writeConfig({
      ...config,
      ...latestWatermark(selected),
      consentAcceptedAt: config.consentAcceptedAt ?? new Date().toISOString(),
    });
  }
  console.log(chalk.green(result.duplicate
    ? "already synced; duplicate upload ignored"
    : `synced ${result.newRecords} day-buckets (${result.messageCount} messages)`));
  console.log(chalk.bold("\nprofile:"), chalk.hex("#d97757")(`${apiBase}/dashboard`));
}

export async function runSync(options: SyncOptions): Promise<void> {
  const apiBase = (process.env.CLAUDEUSAGE_API ?? DEFAULT_API).replace(/\/$/, "");
  const cutoff = options.since === undefined ? -Infinity : parseSince(options.since);
  if (options.token !== undefined && !/^cu_live_[a-f0-9]{48}$/.test(options.token)) {
    throw new Error("invalid --token");
  }
  // Only the same credential on the same server may reuse a local checkpoint.
  const saved = await readConfig();
  if (!options.dryRun && saved?.localMachineId && getMachineId(false) !== saved.localMachineId) {
    throw new Error("The machine ID changed inside this sync folder. Restore the original folder or link another computer separately.");
  }
  if (saved && saved.apiBase.replace(/\/$/, "") === "https://claudeusage.com" && apiBase === DEFAULT_API) {
    saved.apiBase = DEFAULT_API;
  }
  const stored = options.token && (saved?.token !== options.token ||
    saved.apiBase.replace(/\/$/, "") !== apiBase) ? null : saved;
  const savedBase = stored?.apiBase.replace(/\/$/, "");
  if (stored && savedBase !== apiBase && !options.dryRun) {
    throw new Error("Saved account uses a different API. Use a separate CLAUDEUSAGE_CONFIG_DIR.");
  }
  if (!options.token && stored?.username) {
    console.log(`signed in as @${stored.username}. Wrong account? Run npx claudeusage-sync unlink`);
  }

  const spinner = ora("reading Claude Code session files...").start();
  const records: RawRecord[] = [];
  try {
    for await (const record of streamAllRecords(resolveClaudeDir())) {
      records.push(record);
    }
    spinner.succeed(`read ${records.length} records from ${resolveClaudeDir()}`);
  } finally {
    spinner.stop();
  }

  if (options.dryRun) {
    const uploadable = withoutFutureRecords(records, Date.now());
    const preview = options.full || options.since ? dedupe(uploadable) : pendingRecords(uploadable, stored ?? undefined);
    printDryRun(preview.filter(row => Date.parse(row.timestamp) >= cutoff));
    return;
  }
  if (options.since && !records.some(row => Date.parse(row.timestamp) >= cutoff)) {
    console.log(chalk.yellow("no records in the requested date range."));
    return;
  }

  const config = options.token ? { ...stored, apiBase, token: options.token } : stored ?? await authorize(apiBase);
  try {
    await syncAccount(config, records, options);
  } catch (error) {
    if (error instanceof NeedsReauth) {
      if (options.token) throw new Error("Sync token rejected. Provide a valid --token.");
      console.log(chalk.yellow("Sync token rejected. Approve the device again."));
      // Preserve the checkpoint only if the same account approved the new token.
      await syncAccount(await authorize(apiBase, config), records, options);
      return;
    }
    if (error instanceof RateLimited) throw new Error(`rate-limited. retry in ${error.retryAfterSec}s.`);
    if (error instanceof IngestConflict && error.code === "ingest_in_progress") {
      throw new Error(`another upload is in progress. retry in ${error.retryAfterSec ?? 30}s.`);
    }
    throw error;
  }
}
