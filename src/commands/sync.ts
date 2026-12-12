import chalk from "chalk";
import ora from "ora";

import { buildPayload, latestWatermark } from "../aggregate/payload.js";
import {
  getCoverage,
  IngestConflict,
  NeedsReauth,
  postIngest,
  RateLimited,
} from "../api/ingest-client.js";
import { computeMachineId } from "../auth/machine.js";
import { readConfig, writeConfig, type Config } from "../auth/config.js";
import { runDeviceFlow } from "../auth/device-flow.js";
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
  const { lastSyncAt, lastSyncMessageId } = cursor;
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

function printDryRun(records: RawRecord[]) {
  const payload = buildPayload(records, version);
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

async function authorize(apiBase: string): Promise<Config> {
  const device = await runDeviceFlow(apiBase);
  return {
    apiBase,
    token: device.token,
    userId: device.userId,
    username: device.username ?? undefined,
  };
}

async function syncAccount(
  config: Config,
  records: RawRecord[],
  options: SyncOptions,
): Promise<void> {
  const { apiBase, token } = config;
  const incremental = !options.full && !options.since && Boolean(config.lastSyncAt);
  let selected = incremental ? pendingRecords(records, config) : [];

  // A regular incremental upload is one POST. Probe once on first link,
  // recovery or an empty local window. Other machines' dates don't tell us
  // which files THIS machine has already uploaded.
  if (!incremental || selected.length === 0) {
    const { machineWindowEnd } = await getCoverage(apiBase, token, computeMachineId());
    if (!incremental || config.lastSyncAt !== machineWindowEnd) {
      selected = pendingRecords(records, { lastSyncAt: machineWindowEnd ?? undefined });
    }
    if (selected.length === 0) {
      // Only remember coverage the server actually acknowledged. An empty
      // --since range must never advance the normal sync checkpoint.
      if (machineWindowEnd && !options.token && !options.since &&
          (!config.lastSyncAt || config.lastSyncAt < machineWindowEnd)) {
        await writeConfig({ ...config, lastSyncAt: machineWindowEnd, lastSyncMessageId: undefined });
      }
      console.log(chalk.yellow("no new Claude Code usage records to sync."));
      return;
    }
  }

  if (detectOutputTokenUndercount(selected)) {
    console.log(chalk.yellow("Some output counts look incomplete. Avoid syncing mid-response."));
  }
  if (!config.consentAcceptedAt) {
    console.log("Uploading usage totals, model names and device metadata. Chats and code stay local.");
    console.log(chalk.gray("https://www.claudeusage.com/privacy"));
  }

  let result;
  try {
    result = await postIngest(apiBase, token, buildPayload(selected, version));
  } catch (error) {
    if (!(error instanceof IngestConflict) || error.code !== "ingest_overlap") throw error;
    const end = error.lastAcceptedWindowEnd ??
      (await getCoverage(apiBase, token, computeMachineId())).machineWindowEnd;
    if (!end) throw error;
    selected = pendingRecords(records, { lastSyncAt: end });
    if (selected.length === 0) {
      if (!options.token && !options.since) {
        await writeConfig({ ...config, lastSyncAt: end, lastSyncMessageId: undefined });
      }
      console.log(chalk.yellow("no new Claude Code usage records to sync."));
      return;
    }
    result = await postIngest(apiBase, token, buildPayload(selected, version));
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
  // Headless credentials are per-run. Never read, replace or remove another
  // account's saved token, identity or watermark.
  const stored = options.token ? null : await readConfig();
  const savedBase = stored?.apiBase.replace(/\/$/, "");
  if (stored && savedBase === "https://claudeusage.com" && apiBase === DEFAULT_API) {
    stored.apiBase = DEFAULT_API;
  } else if (stored && savedBase !== apiBase && !options.dryRun) {
    throw new Error("Saved account uses a different API. Use a separate CLAUDEUSAGE_CONFIG_DIR.");
  }
  if (stored?.username) {
    console.log(`signed in as @${stored.username}. Wrong account? Run npx claudeusage-sync unlink`);
  }

  const spinner = ora("reading Claude Code session files...").start();
  const records: RawRecord[] = [];
  try {
    for await (const record of streamAllRecords(resolveClaudeDir())) {
      if (Date.parse(record.timestamp) >= cutoff) records.push(record);
    }
    spinner.succeed(`read ${records.length} records from ${resolveClaudeDir()}`);
  } finally {
    spinner.stop();
  }

  if (options.dryRun) {
    printDryRun(pendingRecords(records, options.since || options.full ? undefined : stored ?? undefined));
    return;
  }
  if (!records.length && options.since) {
    console.log(chalk.yellow("no records in the requested date range."));
    return;
  }

  const config = options.token ? { apiBase, token: options.token } : stored ?? await authorize(apiBase);
  try {
    await syncAccount(config, records, options);
  } catch (error) {
    if (error instanceof NeedsReauth) {
      if (options.token) throw new Error("Sync token rejected. Provide a valid --token.");
      console.log(chalk.yellow("Sync token rejected. Approve the device again."));
      // Authorization can switch accounts. Recheck coverage with the new token
      // and the original date-filtered records, never the previous account's cursor.
      await syncAccount(await authorize(apiBase), records, options);
      return;
    }
    if (error instanceof RateLimited) throw new Error(`rate-limited. retry in ${error.retryAfterSec}s.`);
    if (error instanceof IngestConflict && error.code === "ingest_in_progress") {
      throw new Error(`another upload is in progress. retry in ${error.retryAfterSec ?? 30}s.`);
    }
    throw error;
  }
}
