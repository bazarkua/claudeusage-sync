import chalk from "chalk";

import { hasCopiedLogs, uploadedElsewhere } from "../aggregate/copied-logs.js";
import { buildPayload, hashWatermark, latestWatermark } from "../aggregate/payload.js";
import { detailPieces } from "../aggregate/price-detail.js";
import {
  getCoverage,
  type Coverage,
  IngestConflict,
  NeedsReauth,
  postIngest,
  postMissingDetail,
  RateLimited,
} from "../api/ingest-client.js";
import { getMachineId, hasMachineOwner, legacyMachineId, pinMachineId, systemMachineId } from "../auth/machine.js";
import { ConfigUnreadable, readConfig, saveProgress, writeConfig, type Config } from "../auth/config.js";
import { runDeviceFlow, type DeviceIdentity } from "../auth/device-flow.js";
import { readPackageInfo } from "../package.js";
import {
  dedupe,
  detectOutputTokenUndercount,
  recordWatermarkKey,
} from "../parse/dedupe.js";
import { FAILED_REQUEST_MODEL, type RawRecord } from "../parse/jsonl.js";
import { toLocalDateKey } from "../parse/hours.js";
import { MAX_HELD_MINUTES, readLogs, type LogRead } from "../parse/read-logs.js";
import { resolveClaudeDir } from "../parse/paths.js";
import { startSpinner } from "../spinner.js";

const DEFAULT_API = "https://www.claudeusage.com";
const { version } = readPackageInfo(import.meta.url);
// A recent-files read goes back this far before the checkpoint. It must reach the
// start of the checkpoint's day, so that a session of that day is not counted twice.
const RECENT_FILES_MARGIN_MS = 48 * 60 * 60_000;

export type SyncOptions = {
  // Started by the Claude Code hook with nobody watching: never opens a browser, and throws every
  // problem as it is, so that the background run can sort it (src/auto/run.ts).
  auto?: boolean;
  dryRun?: boolean;
  full?: boolean;
  // For background syncs: read only recently changed files when that is safe.
  recentOnly?: boolean;
  since?: string;
  token?: string;
};

export type SyncResult = {
  uploaded: boolean;
  // What the server said about the plan and the battles. An older server does not say it.
  plan?: Coverage["plan"];
  arena?: Coverage["arena"];
};

export function parseSince(value: string): number {
  const date = new Date(`${value}T00:00:00`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      !Number.isFinite(date.getTime()) || date.getDate() !== Number(value.slice(-2))) {
    throw new Error(`bad --since value: ${value}`);
  }
  return date.getTime();
}

// What the server holds under one of the ids of this computer.
type MachineCoverage = { id: string; coverage: Coverage };

type Cursor = Pick<Config, "lastSyncAt" | "lastSyncMessageId">;

// Tells for each record whether it was sent: the cursor covers it, or another computer sent it.
// A cursor without a message key covers every message at its instant.
function coveredBy(cursor: Cursor | undefined, elsewhere: ReadonlySet<string>): (record: RawRecord) => boolean {
  const isElsewhere = (record: RawRecord) => elsewhere.size > 0 && elsewhere.has(recordWatermarkKey(record));
  if (!cursor?.lastSyncAt) return isElsewhere;
  const { lastSyncMessageId } = cursor;
  const lastSyncAt = new Date(cursor.lastSyncAt).toISOString();
  return record => record.timestamp < lastSyncAt ||
    (record.timestamp === lastSyncAt && (!lastSyncMessageId || recordWatermarkKey(record) <= lastSyncMessageId)) ||
    isElsewhere(record);
}

// Splits the usage in the logs into what still has to go up and the messages that were sent.
//
// A streaming request can produce multiple lines straddling the checkpoint.
// Once an earlier line was counted, uploading the final cumulative counters
// again would count the same input and message twice.
export function splitRecords(records: RawRecord[], cursor?: Cursor, elsewhere: ReadonlySet<string> = new Set()):
    { selected: RawRecord[]; sent: RawRecord[] } {
  const isCovered = coveredBy(cursor, elsewhere);
  const counted = new Map<string, RawRecord>();
  const daySessions = new Set<string>();
  const sessionKey = (record: RawRecord) => toLocalDateKey(new Date(record.timestamp)) + ":" + record.sessionId;
  const pending: RawRecord[] = [];
  for (const record of records) {
    if (isCovered(record)) {
      const key = recordWatermarkKey(record);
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
      const cacheCreateTokens = Math.max(0, record.cacheCreateTokens - prior.cacheCreateTokens);
      selected.push({
        ...record,
        continuation: true,
        sessionId: "",
        inputTokens: Math.max(0, record.inputTokens - prior.inputTokens),
        cacheCreateTokens,
        // The server refuses a one-hour part that is larger than the whole.
        cacheCreate1hTokens: Math.min(cacheCreateTokens,
          Math.max(0, record.cacheCreate1hTokens - prior.cacheCreate1hTokens)),
        cacheReadTokens: Math.max(0, record.cacheReadTokens - prior.cacheReadTokens),
        outputTokens: record.outputTokens - prior.outputTokens,
      });
    } else {
      selected.push(record.sessionId && daySessions.has(sessionKey(record))
        ? { ...record, sessionId: "" } : record);
    }
  }
  return { selected, sent: [...counted.values()] };
}

// The latest time a record may have and still be uploaded. When this computer's clock is fast, that is
// the server's time: the next sync starts after the newest uploaded record, and once the clock is
// right again, new records would have an earlier time and look sent. The server gives its time in
// whole seconds, or NaN when its reply has none.
export function latestUploadTime(localNow: number, serverNow: number): number {
  return Number.isNaN(serverNow) ? localNow : Math.min(localNow, serverNow + 999);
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

// The records that this sync may upload, and whether newer ones have to wait. A
// message with an earlier time may not be in its file yet, and once the checkpoint
// is past that time, it would be lost. The checks before an upload use all records,
// because an earlier version also uploaded failed requests as messages.
function uploadableRecords(logs: LogRead, limit: number): { held: boolean; uploadable: RawRecord[] } {
  const usage = withoutFutureRecords(logs.records, limit).filter(row => row.model !== FAILED_REQUEST_MODEL);
  const uploadable = usage.filter(row => Date.parse(row.timestamp) <= logs.completeUntil);
  return { held: uploadable.length < usage.length, uploadable };
}

function printSomeUsageWaits() {
  console.log(`Some usage from the last ${MAX_HELD_MINUTES} minutes goes up with your next sync, ` +
    "because Claude Code may still be writing a response.");
}

function printNothingToUpload(held: boolean) {
  console.log(chalk.yellow(held
    ? "Your newest usage can't be uploaded yet: Claude Code may still be writing a response. " +
      `Run the same command again when it is done, or in ${MAX_HELD_MINUTES} minutes.`
    : "no new Claude Code usage records to sync."));
}

// Where the upload starts once the server has said what it holds for this
// machine id. Ids followed the hostname before they were stored, so an older
// or missing server window can be this same computer under an earlier id. On
// an account with data the local checkpoint therefore never moves back: that
// history is already counted, and the server adds whatever it receives.
export function cursorAfterProbe(
  checkpoint: Cursor | undefined,
  coverage: Pick<Coverage, "hasData" | "machineWindowEnd">,
): Cursor {
  const serverEnd = coverage.machineWindowEnd ? new Date(coverage.machineWindowEnd).toISOString() : undefined;
  if (checkpoint?.lastSyncAt && coverage.hasData &&
      !(serverEnd && Date.parse(serverEnd) > Date.parse(checkpoint.lastSyncAt))) {
    return checkpoint;
  }
  return { lastSyncAt: serverEnd };
}

function printDryRun(records: RawRecord[], sent: RawRecord[]) {
  const payload = buildPayload(records, version, "preview", sent);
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

// Whether the recently changed files alone lead to the same upload as all files.
// Everything in an older file is before the checkpoint, so it was sent. That says
// nothing when the server lost the data or has an older window, and the checks in
// syncAccount need the record of the checkpoint and of the last receipt.
function recentFilesAreEnough(records: RawRecord[], checkpoint: Cursor, coverage: Coverage): boolean {
  const { lastSyncAt, lastSyncMessageId } = checkpoint;
  if (!coverage.hasData || hasCopiedLogs(records, coverage.otherComputers) || coverage.uploadsWithoutDetail.length || !lastSyncAt || !coverage.machineWindowEnd ||
      Date.parse(coverage.machineWindowEnd) < Date.parse(lastSyncAt)) return false;
  return !confirmedCursor(records, coverage).unknownKey &&
    records.some(row => Date.parse(row.timestamp) === Date.parse(lastSyncAt) &&
      (!lastSyncMessageId || recordWatermarkKey(row) === lastSyncMessageId));
}

// The messages of an earlier upload, or none when it came from another log folder. messages are all
// messages in this folder, in time order, and times the times of all their lines.
function messagesOfUpload(upload: Coverage["uploadsWithoutDetail"][number], messages: RawRecord[], times: Set<string>): RawRecord[] {
  const { end, messages: count, start, subagents } = upload;
  const inside = messages.filter(row => row.timestamp >= start && row.timestamp <= end && (subagents || !row.file?.isSubagent));
  // An upload starts and ends with one of its messages. When neither is here, it is from this folder
  // only if most of its messages are: then somebody deleted the logs that held these two.
  const isFromHere = times.has(start) || times.has(end) ||
    (count !== undefined && inside.length <= count && inside.length * 2 >= count);
  if (!isFromHere) return [];
  // Versions before 0.4.4 did not wait for a response that was still being written, so it was never
  // uploaded. In each file, that can only be the last message up to the end of the upload.
  const missed = count === undefined ? 0 : inside.length - count;
  if (missed <= 0) return inside;
  const lastOfFile = new Map(inside.map(row => [row.file, row]));
  const unfinished = new Set([...lastOfFile.values()].filter(row => row.timestamp !== end)
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp)).slice(0, missed));
  return inside.filter(row => !unfinished.has(row));
}

// Before version 0.5.0 an upload did not say which tokens have their own price, so
// the server's cost of that usage is too low. This sends the missing part from the
// logs that are still here. The server takes it once. Whatever goes wrong, new
// usage still uploads, and the next sync tries again. Returns whether there were such
// uploads and this folder has nothing more for them.
async function correctEarlierUploads(config: Config, records: RawRecord[], machines: MachineCoverage[]): Promise<boolean> {
  if (!machines.some(({ coverage }) => coverage.uploadsWithoutDetail.length)) return false;
  const times = new Set(records.map(row => row.timestamp));
  const messages = dedupe(records);
  let corrected = 0;
  let isDone = true;
  for (const { id: machineId, coverage: { machineWindowEnd: windowEnd, uploadsWithoutDetail } } of machines) {
    const uploads = uploadsWithoutDetail
      .map(upload => ({ id: upload.id, messages: messagesOfUpload(upload, messages, times) }))
      .filter(upload => upload.messages.length);
    if (!windowEnd || !uploads.length) continue;
    const pieces = uploads.flatMap(upload => detailPieces(upload.messages));
    const ids = uploads.flatMap(({ id }) => id ?? []);
    try {
      corrected += await postMissingDetail(config.apiBase, config.token,
        { machineId, pieces, ...(ids.length ? { uploads: ids } : {}), windowEnd });
    } catch {
      isDone = false;
      console.log(chalk.gray("Could not correct the cost of earlier days. The next sync tries again."));
    }
  }
  if (corrected) {
    console.log(`corrected the estimated cost of ${corrected} earlier ${corrected === 1 ? "day" : "days"}`);
  }
  return isDone;
}

async function syncAccount(
  config: Config,
  logs: LogRead,
  options: SyncOptions,
  isSecondPart = false,
): Promise<SyncResult> {
  const { apiBase, token } = config;
  const checkpoint = config.lastSyncAt && new Date(config.lastSyncAt).toISOString();
  const migrating = !hasMachineOwner();
  // A prior request may have committed after a lost response, or used
  // --token without changing the local checkpoint. Always check the server.
  let machineId = getMachineId(false, Boolean(checkpoint));
  // Some uploads never get their price detail, because their logs are gone. A background sync asks for
  // them only until this log folder was searched, because the search reads all files.
  const claudeDir = resolveClaudeDir();
  const detail = !(options.recentOnly && config.detailSearchedIn?.includes(claudeDir));
  let coverage = await getCoverage(apiBase, token, machineId, { detail, others: true });
  const { otherComputers } = coverage;
  const complete = logs.partial && !recentFilesAreEnough(logs.records, config, coverage)
    ? await readLogs(claudeDir) : logs;
  const { partial, records } = complete;
  const machines: MachineCoverage[] = [{ id: machineId, coverage }];
  let closedAt: string | undefined;
  if (coverage.hasData) {
    // This computer may also have uploaded under its other ids: a headless
    // upload, an older installation or an earlier hostname. Continue from the
    // latest window, ranked by the server's receipts alone.
    let best = { id: machineId, coverage, cursor: confirmedCursor(records, coverage, config, false) };
    const cursors = [best.cursor];
    for (const id of otherMachineIds(machineId)) {
      const other = await getCoverage(apiBase, token, id, { detail });
      machines.push({ id, coverage: other });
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
      !machines.some(machine => holdsCheckpoint(machine.coverage, config))) {
    throw new Error("Unable to match the saved sync checkpoint to this computer. Check the sync folder before uploading.");
  }
  const confirmed = confirmedCursor(records, coverage, config);
  // A receipt this computer cannot name may hold any message at its instant,
  // so that whole instant counts as sent.
  const cursor: Cursor = confirmed.lastSyncAt && confirmed.lastSyncAt === closedAt
    ? { lastSyncAt: closedAt } : confirmed;
  // Before version 0.4.4 a new hostname gave a computer a new id. An upload of this account that ended
  // at the saved checkpoint is then its own, so the checkpoint counts and the new id goes on from it.
  const wasRenamed = otherComputers.some(days => days.some(({ end }) => end === checkpoint));
  if (coverage.hasData && !cursor.lastSyncAt && !wasRenamed && records.length &&
      (options.token || ((options.full || options.since || checkpoint) && splitRecords(records, config).selected.length))) {
    throw new Error("This machine has no upload history. These records may be already counted. Restore the original sync folder before replaying history.");
  }

  if (!options.token) {
    const pinned = pinMachineId(machineId);
    if (pinned && config.localMachineId !== pinned) {
      config.localMachineId = pinned;
      await saveProgress(config);
    }
  }
  // A confirmed instant with no recoverable key is closed. Replaying just
  // part of that instant would duplicate messages after a lost response.
  if (!coverage.hasData || (cursor.lastSyncAt && (!checkpoint || cursor.lastSyncAt >= checkpoint))) {
    if (config.lastSyncAt !== cursor.lastSyncAt || config.lastSyncMessageId !== cursor.lastSyncMessageId) {
      config.lastSyncAt = cursor.lastSyncAt;
      config.lastSyncMessageId = cursor.lastSyncMessageId;
      if (!options.token) await saveProgress(config);
    }
  }
  // The server takes a correction once, so it must come from all logs.
  if (!partial && !isSecondPart && await correctEarlierUploads(config, records, machines) && !options.token) {
    config.detailSearchedIn = [...new Set([...(config.detailSearchedIn ?? []), claudeDir])];
    await saveProgress(config);
  }

  // Only the upload leaves future records out. The checks above need them to
  // recognize an earlier upload when this computer's clock is now too slow.
  const { held, uploadable: ready } = uploadableRecords(complete, latestUploadTime(Date.now(), coverage.serverNow));
  const { copiedAt, uploaded: elsewhere } = uploadedElsewhere(records, otherComputers);
  let uploadable = ready;
  const start = cursorAfterProbe(config, coverage);
  let { selected, sent } = splitRecords(uploadable, start, elsewhere);
  const copied = elsewhere.size ? splitRecords(uploadable, start).selected.length - selected.length : 0;
  if (copied) {
    console.log(`left out ${copied} ${copied === 1 ? "message" : "messages"} that another computer of yours already uploaded`);
  }
  // What the other computer had not uploaded when its logs were copied is still in its logs too. It
  // goes up on its own, so that the other computer finds exactly these messages and leaves them out.
  const isBeforeCopy = (row: RawRecord) => Date.parse(row.timestamp) <= copiedAt;
  const hasSecondPart = !isSecondPart && selected.some(isBeforeCopy) && !selected.every(isBeforeCopy);
  if (hasSecondPart) {
    uploadable = ready.filter(isBeforeCopy);
    ({ selected, sent } = splitRecords(uploadable, start, elsewhere));
  }
  if (options.since) {
    const cutoff = parseSince(options.since);
    const inRange = selected.filter(row => Date.parse(row.timestamp) >= cutoff);
    if (inRange.length && inRange.length !== selected.length) {
      throw new Error("There are unsent records before --since. Run a normal sync first.");
    }
    selected = inRange;
  }
  if (selected.length === 0) {
    printNothingToUpload(held);
    return { uploaded: false, plan: coverage.plan, arena: coverage.arena };
  }

  if (detectOutputTokenUndercount(selected)) {
    console.log(chalk.yellow("Some output counts look incomplete. Avoid syncing mid-response."));
  }
  if (!config.consentAcceptedAt) {
    console.log("Uploading usage totals, model names and device metadata. Chats and code stay local.");
    console.log(chalk.gray("https://www.claudeusage.com/privacy"));
  }

  const post = () => postIngest(apiBase, token, {
    ...buildPayload(selected, version, machineId, sent),
    previousBatchId: coverage.machineBatchId,
    trigger: options.auto ? "auto" : "manual",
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
      if (!options.token) await saveProgress(config);
    }
    ({ selected, sent } = splitRecords(uploadable, config, elsewhere));
    if (options.since) {
      const cutoff = parseSince(options.since);
      selected = selected.filter(row => Date.parse(row.timestamp) >= cutoff);
    }
    if (selected.length === 0) {
      printNothingToUpload(held);
      return { uploaded: false, plan: coverage.plan, arena: coverage.arena };
    }
    result = await post();
  }

  if (!result.accepted) throw new Error("server did not accept the upload");
  const now = new Date().toISOString();
  const progress: Config = {
    ...config,
    ...latestWatermark(selected),
    consentAcceptedAt: config.consentAcceptedAt ?? now,
    lastUploadAt: now,
  };
  if (!options.token) await saveProgress(progress);
  console.log(chalk.green(result.duplicate
    ? "already synced; duplicate upload ignored"
    : `synced ${result.newRecords} day-buckets (${result.messageCount} messages)`));
  if (hasSecondPart) return syncAccount(progress, complete, options, true);
  if (held) printSomeUsageWaits();
  console.log(chalk.bold("\nprofile:"), chalk.hex("#d97757")(`${apiBase}/dashboard`));
  return { uploaded: true, plan: coverage.plan, arena: coverage.arena };
}

// null: the server was not asked, as in a preview or without a record in the date range.
export async function runSync(options: SyncOptions): Promise<SyncResult | null> {
  const apiBase = (process.env.CLAUDEUSAGE_API ?? DEFAULT_API).replace(/\/$/, "");
  const cutoff = options.since === undefined ? -Infinity : parseSince(options.since);
  if (options.token !== undefined && !/^cu_live_[a-f0-9]{48}$/.test(options.token)) {
    throw new Error("invalid --token");
  }
  // Only the same credential on the same server may reuse a local checkpoint.
  const saved = await readConfig().catch((error: unknown) => {
    // A run with its own token does not need the saved sign-in.
    if (options.token && error instanceof ConfigUnreadable) return null;
    throw error;
  });
  if (!options.dryRun && saved?.localMachineId && getMachineId(false) !== saved.localMachineId) {
    throw new Error("The machine ID changed inside this sync folder. Restore the original folder or link another computer separately.");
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

  const spinner = startSpinner("reading Claude Code session files...");
  const changedSince = options.recentOnly && stored?.lastSyncAt
    ? Date.parse(stored.lastSyncAt) - RECENT_FILES_MARGIN_MS : undefined;
  let logs: LogRead;
  try {
    logs = await readLogs(resolveClaudeDir(), changedSince);
    if (!logs.partial && !logs.records.length) {
      throw new Error(`No Claude Code usage found in ${resolveClaudeDir()}. If Claude Code keeps its files in ` +
        'another folder, set CLAUDE_CONFIG_DIR to that folder. It is the one that has "projects" inside.');
    }
    spinner.succeed(`read ${logs.records.length} records from ${resolveClaudeDir()}`);
  } finally {
    spinner.stop();
  }
  const { records } = logs;

  if (options.dryRun) {
    const { held, uploadable } = uploadableRecords(logs, Date.now());
    const { selected, sent } = splitRecords(uploadable, options.full || options.since ? undefined : stored ?? undefined);
    printDryRun(selected.filter(row => Date.parse(row.timestamp) >= cutoff), sent);
    if (held) printSomeUsageWaits();
    return null;
  }
  if (options.since && !records.some(row => Date.parse(row.timestamp) >= cutoff)) {
    console.log(chalk.yellow("no records in the requested date range."));
    return null;
  }

  if (options.auto && !stored) throw new NeedsReauth();
  const config = options.token ? { ...stored, apiBase, token: options.token } : stored ?? await authorize(apiBase);
  try {
    return await syncAccount(config, logs, options);
  } catch (error) {
    if (options.auto) throw error;
    if (error instanceof NeedsReauth) {
      if (options.token) throw new Error("Sync token rejected. Provide a valid --token.");
      console.log(chalk.yellow("Sync token rejected. Approve the device again."));
      // Preserve the checkpoint only if the same account approved the new token.
      return await syncAccount(await authorize(apiBase, config), logs, options);
    }
    if (error instanceof RateLimited) throw new Error(`rate-limited. retry in ${error.retryAfterSec}s.`);
    if (error instanceof IngestConflict && error.code === "ingest_in_progress") {
      throw new Error(`another upload is in progress. retry in ${error.retryAfterSec ?? 30}s.`);
    }
    throw error;
  }
}
