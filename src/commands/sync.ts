import chalk from "chalk";
import ora from "ora";

import { buildPayload, latestWatermark } from "../aggregate/payload.js";
import {
  type Coverage,
  getCoverage,
  IngestConflict,
  NeedsReauth,
  postIngest,
  RateLimited,
} from "../api/ingest-client.js";
import { computeMachineId } from "../auth/machine.js";
import {
  deleteConfig,
  readConfig,
  writeConfig,
  type Config,
} from "../auth/config.js";
import { type DeviceIdentity, runDeviceFlow } from "../auth/device-flow.js";
import { readPackageInfo } from "../package.js";
import {
  dedupe,
  detectOutputTokenUndercount,
  recordWatermarkKey,
} from "../parse/dedupe.js";
import type { RawRecord } from "../parse/jsonl.js";
import { streamAllRecords } from "../parse/jsonl.js";
import { resolveClaudeDir } from "../parse/paths.js";

const DEFAULT_API = "https://www.claudeusage.com";
const packageInfo = readPackageInfo(import.meta.url);

export type SyncOptions = {
  dryRun?: boolean;
  full?: boolean;
  since?: string;
  token?: string;
};

// The account a token authenticates as, in the shape the config stores it
// (username absent, not null, when the account has no handle). A re-auth mid
// sync can switch accounts, so this identity is threaded alongside the token to
// keep whatever config we write last describing the account it actually holds.
type Identity = {
  token: string;
  userId?: string;
  username?: string;
};

function toIdentity(device: DeviceIdentity): Identity {
  return {
    token: device.token,
    userId: device.userId,
    username: device.username ?? undefined,
  };
}

function apiBase(): string {
  return (process.env.CLAUDEUSAGE_API ?? DEFAULT_API).replace(/\/$/, "");
}

function parseSince(value: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error(`bad --since value: ${value}`);
  }

  const ms = Date.parse(`${value}T00:00:00`);

  if (!Number.isFinite(ms)) {
    throw new Error(`bad --since value: ${value}`);
  }

  return ms;
}

function afterWatermark(record: RawRecord, config: Config): boolean {
  if (!config.lastSyncAt) {
    return true;
  }

  if (record.timestamp > config.lastSyncAt) {
    return true;
  }

  return (
    record.timestamp === config.lastSyncAt &&
    Boolean(config.lastSyncMessageId) &&
    recordWatermarkKey(record) > config.lastSyncMessageId!
  );
}

async function readRecords(): Promise<RawRecord[]> {
  const rootDir = resolveClaudeDir();
  const records: RawRecord[] = [];

  for await (const record of streamAllRecords(rootDir)) {
    records.push(record);
  }

  return records;
}

// Shown once, on the first sync — transparency, not a question. Authorization
// already happened in the browser device-approval step, so there's nothing to
// answer here; the CLI just states exactly what it uploads and proceeds.
function printUploadNotice(dayCount: number, sessionCount: number) {
  console.log("");
  console.log(chalk.bold("uploading aggregate usage only:"));
  console.log(`  ${dayCount} day-buckets across ${sessionCount} sessions`);
  console.log("  numeric totals only: tokens, hours, and message counts");
  console.log(
    chalk.gray(
      "  never uploaded: prompts, responses, file paths, project names, or raw files",
    ),
  );
  console.log(chalk.gray("  privacy: https://claudeusage.com/privacy"));
  console.log("");
}

function printDryRun(payload: ReturnType<typeof buildPayload>, records: number) {
  const totals = payload.dailyBuckets.reduce(
    (acc, bucket) => {
      for (const model of Object.values(bucket.perModel)) {
        acc.input += model.inputTokens;
        acc.output += model.outputTokens;
        acc.cacheCreate += model.cacheCreateTokens;
        acc.cacheRead += model.cacheReadTokens;
        acc.messages += model.messageCount;
      }
      return acc;
    },
    { cacheCreate: 0, cacheRead: 0, input: 0, messages: 0, output: 0 },
  );

  console.log(chalk.bold("\ndry run - payload summary:"));
  console.log("  records:     ", records);
  console.log("  windowStart: ", payload.windowStart);
  console.log("  windowEnd:   ", payload.windowEnd);
  console.log("  sessions:    ", payload.sessionCount);
  console.log("  dailyBuckets:", payload.dailyBuckets.length);
  console.log("  messages:    ", totals.messages);
  console.log("  inputTokens: ", totals.input);
  console.log("  outputTokens:", totals.output);
  console.log("  cacheCreate: ", totals.cacheCreate);
  console.log("  cacheRead:   ", totals.cacheRead);
}

// Pick the records that are safe to upload given what the server already has for
// this machine. Returns null when uploading would risk double-counting (account
// has data but this machine has no ingest frontier).
function selectRecordsForCoverage(
  allRecords: RawRecord[],
  coverage: Coverage,
): RawRecord[] | null {
  const frontier = coverage.machineWindowEnd;

  if (!coverage.hasData) {
    return frontier
      ? allRecords.filter((record) => record.timestamp > frontier)
      : allRecords;
  }

  if (!frontier) {
    return null;
  }

  return allRecords.filter((record) => record.timestamp > frontier);
}

async function resolveOverlapFrontier(
  base: string,
  identity: Identity,
  reportedFrontier?: string,
): Promise<string | null> {
  if (reportedFrontier) {
    return reportedFrontier;
  }

  try {
    const coverage = await getCoverage(
      base,
      identity.token,
      computeMachineId(),
    );
    return coverage.machineWindowEnd;
  } catch {
    return null;
  }
}

// After unlink (or any lost local watermark), the CLI would otherwise re-upload
// full history and trip the server overlap guard. Probe coverage and keep only
// records past this machine's last accepted window — same frontier the guard uses.
async function alignMissingWatermark(
  base: string,
  identity: Identity,
  allRecords: RawRecord[],
  options: { allowReauth: boolean },
): Promise<
  | { kind: "upload"; identity: Identity; records: RawRecord[] }
  | { kind: "noop"; identity: Identity }
> {
  const machineId = computeMachineId();
  let activeIdentity = identity;
  const probe = ora("checking the server for your synced history...").start();
  let coverage: Coverage;

  try {
    coverage = await getCoverage(base, activeIdentity.token, machineId);
    probe.stop();
  } catch (error) {
    if (error instanceof NeedsReauth && options.allowReauth) {
      probe.warn("sync token no longer valid; re-authorizing");
      await deleteConfig();
      activeIdentity = toIdentity(await runDeviceFlow(base));
      coverage = await getCoverage(base, activeIdentity.token, machineId);
      probe.stop();
    } else if (error instanceof RateLimited) {
      probe.info("server busy; uploading without a coverage check this run");
      return { kind: "upload", identity: activeIdentity, records: allRecords };
    } else {
      // Older server / network: proceed with the unfiltered window; the reactive
      // overlap recovery below still protects against double-counts.
      probe.warn("could not verify server coverage; continuing");
      return { kind: "upload", identity: activeIdentity, records: allRecords };
    }
  }

  const selected = selectRecordsForCoverage(allRecords, coverage);

  if (selected === null) {
    return { kind: "noop", identity: activeIdentity };
  }

  return { kind: "upload", identity: activeIdentity, records: selected };
}

async function uploadPastFrontier(
  base: string,
  identity: Identity,
  allRecords: RawRecord[],
  version: string,
  frontier: string | null,
): Promise<{ identity: Identity; uploaded: boolean }> {
  const records = frontier
    ? allRecords.filter((record) => record.timestamp > frontier)
    : allRecords;
  const incremental = buildPayload(dedupe(records), version);

  if (incremental.dailyBuckets.length === 0) {
    return { identity, uploaded: false };
  }

  const result = await postIngest(base, identity.token, incremental);
  console.log(
    chalk.green(
      result.duplicate
        ? "already synced; duplicate upload ignored"
        : `synced ${result.newRecords} day-buckets (${result.messageCount} messages)`,
    ),
  );
  return { identity, uploaded: true };
}

async function uploadWithReauth(
  base: string,
  identity: Identity,
  payload: ReturnType<typeof buildPayload>,
  allRecords: RawRecord[],
  version: string,
): Promise<Identity> {
  const token = identity.token;
  const upload = ora(`uploading ${payload.dailyBuckets.length} day-buckets...`).start();

  try {
    const result = await postIngest(base, token, payload);
    upload.succeed(
      result.duplicate
        ? "already synced; duplicate upload ignored"
        : `synced ${result.newRecords} day-buckets (${result.messageCount} messages)`,
    );
    return identity;
  } catch (error) {
    if (error instanceof NeedsReauth) {
      upload.warn("token rejected; re-authorizing and re-uploading full history");
      await deleteConfig();
      // Re-auth can land on a DIFFERENT account than the one we started with, so
      // carry the fresh identity back to the caller — otherwise the config
      // written after this returns would pair the new token with the old handle.
      const freshIdentity = toIdentity(await runDeviceFlow(base));
      // A rejected token means the account was reset/recreated, so it holds no
      // prior data. Send the FULL history — not just the window after the old
      // watermark, which would drop everything before the last sync. If the
      // account actually still has data (e.g. only the token was revoked), the
      // server rejects the overlap and we upload only past its frontier.
      const fullPayload = buildPayload(dedupe(allRecords), version);

      try {
        const result = await postIngest(base, freshIdentity.token, fullPayload);
        console.log(
          chalk.green(
            result.duplicate
              ? "already synced after re-auth; duplicate upload ignored"
              : `synced full history after re-auth (${result.newRecords} day-buckets, ${result.messageCount} messages)`,
          ),
        );
      } catch (reError) {
        if (reError instanceof IngestConflict && reError.code === "ingest_overlap") {
          upload.info("server already has history for this machine; uploading only what is new");
          const frontier = await resolveOverlapFrontier(
            base,
            freshIdentity,
            reError.lastAcceptedWindowEnd,
          );
          const recovered = await uploadPastFrontier(
            base,
            freshIdentity,
            allRecords,
            version,
            frontier,
          );
          if (!recovered.uploaded) {
            console.log(chalk.yellow("no new Claude Code usage records to sync."));
          }
        } else {
          throw reError;
        }
      }

      return freshIdentity;
    }

    if (error instanceof RateLimited) {
      upload.fail(`rate-limited. retry in ${error.retryAfterSec}s.`);
      throw error;
    }

    if (error instanceof IngestConflict) {
      if (error.code === "ingest_overlap") {
        // Common after `unlink` (local watermark gone) or a lost config: the CLI
        // tried to re-send history this machine already contributed. Recover by
        // uploading only past the server's per-machine frontier instead of failing.
        upload.info(
          "server already has history for this machine; uploading only what is new",
        );
        const frontier = await resolveOverlapFrontier(
          base,
          identity,
          error.lastAcceptedWindowEnd,
        );
        const recovered = await uploadPastFrontier(
          base,
          identity,
          allRecords,
          version,
          frontier,
        );
        if (!recovered.uploaded) {
          console.log(chalk.yellow("no new Claude Code usage records to sync."));
        }
        return identity;
      }

      if (error.code === "ingest_in_progress") {
        upload.fail(
          `another upload is still being applied. retry in ${error.retryAfterSec ?? 30}s.`,
        );
        throw error;
      }
    }

    upload.fail(error instanceof Error ? error.message : String(error));
    throw error;
  }
}

export async function runSync(options: SyncOptions): Promise<void> {
  const base = apiBase();
  const existingConfig = await readConfig();
  let token = options.token ?? existingConfig?.token;
  const config: Config | null = existingConfig
    ? { ...existingConfig, apiBase: base }
    : token
      ? { apiBase: base, token }
      : null;

  // Surface which account we're about to upload to, so someone who switched
  // accounts on the website notices before syncing to the wrong one. Only when
  // we're using the STORED token (not a --token override) and the config carries
  // a username (older configs won't until the user re-authorizes).
  if (existingConfig?.token && !options.token && existingConfig.username) {
    console.log(
      chalk.gray("signed in as ") +
        chalk.hex("#d97757")(`@${existingConfig.username}`) +
        chalk.gray(" — wrong account? run: npx claudeusage-sync unlink"),
    );
  }

  const spinner = ora("reading Claude Code session files...").start();
  const allRecords = await readRecords();
  spinner.succeed(`read ${allRecords.length} records from ${resolveClaudeDir()}`);

  let filtered = allRecords;

  if (options.since) {
    const cutoff = parseSince(options.since);
    filtered = allRecords.filter(
      (record) => new Date(record.timestamp).getTime() >= cutoff,
    );
  } else if (config?.lastSyncAt && !options.full) {
    // --full ignores the local watermark and re-sends the entire history. This
    // is the recovery path after deleting + recreating an account: an ordinary
    // incremental sync would only upload the window after the old watermark
    // (often just the last day) to the brand-new, empty account.
    filtered = allRecords.filter((record) => afterWatermark(record, config));
  }

  let deduped = dedupe(filtered);

  if (detectOutputTokenUndercount(deduped)) {
    console.log(
      chalk.yellow(
        "warning: output token undercount suspected in this data; output totals may be low.",
      ),
    );
  }

  console.log(chalk.gray(`  ${deduped.length} records after dedupe`));

  let payload = buildPayload(deduped, packageInfo.version);

  if (options.dryRun) {
    printDryRun(payload, deduped.length);
    return;
  }

  // Fresh auth here means there was no stored token/config, so the identity to
  // record comes from the device flow; otherwise it's whatever the config holds.
  // Auth runs before the empty-payload / missing-watermark branches so both can
  // probe server coverage with a live token.
  let identity: Identity;
  if (!token) {
    identity = toIdentity(await runDeviceFlow(base));
    token = identity.token;
  } else {
    identity = { token, userId: config?.userId, username: config?.username };
  }

  // No local watermark (unlink, first link, or a prior run that authorized but
  // never finished uploading). Align with the server's per-machine frontier so
  // we never re-send history this machine already contributed.
  if (!options.full && !options.since && !config?.lastSyncAt) {
    const aligned = await alignMissingWatermark(base, identity, allRecords, {
      allowReauth: !options.token,
    });
    identity = aligned.identity;
    token = identity.token;

    if (aligned.kind === "noop") {
      const writableConfig: Config = {
        ...(config ?? { apiBase: base, token }),
        apiBase: base,
        token,
        userId: identity.userId,
        username: identity.username,
      };
      await persistNoop(base, writableConfig, identity, allRecords);
      return;
    }

    deduped = dedupe(aligned.records);
    payload = buildPayload(deduped, packageInfo.version);
    console.log(
      chalk.gray(
        `  ${deduped.length} records after aligning with server history`,
      ),
    );
  }

  if (payload.dailyBuckets.length === 0) {
    // The local watermark filtered everything out — but it may be STALE (e.g. the
    // account was deleted + recreated, so the server actually has nothing). Before
    // declaring "nothing to do", reconcile against the server's real coverage so a
    // plain `claudeusage-sync` self-heals and restores the full history with no
    // flag. Skipped for headless --token runs (must never pop a browser) and the
    // explicit --since / --full paths, which already choose the window themselves.
    if (token && config && !options.full && !options.since && !options.token) {
      await reconcileEmptyPayload(base, token, {
        ...config,
        userId: identity.userId,
        username: identity.username,
      }, allRecords);
      return;
    }

    console.log(chalk.yellow("no new Claude Code usage records to sync."));
    const writableConfig: Config = {
      ...(config ?? { apiBase: base, token }),
      apiBase: base,
      token,
      userId: identity.userId,
      username: identity.username,
    };
    await persistNoop(base, writableConfig, identity, allRecords);
    return;
  }

  const writableConfig: Config = config ?? { apiBase: base, token };
  writableConfig.apiBase = base;
  writableConfig.token = token;
  writableConfig.userId = identity.userId;
  writableConfig.username = identity.username;

  if (!writableConfig.consentAcceptedAt) {
    printUploadNotice(payload.dailyBuckets.length, payload.sessionCount);
    writableConfig.consentAcceptedAt = new Date().toISOString();
  }

  await writeConfig(writableConfig);

  // uploadWithReauth may re-auth into a different account; the returned identity
  // is the one matching the token we ultimately store, so write both together.
  const finalIdentity = await uploadWithReauth(
    base,
    identity,
    payload,
    allRecords,
    packageInfo.version,
  );
  const watermark = latestWatermark(deduped);

  await writeConfig({
    ...writableConfig,
    ...watermark,
    apiBase: base,
    token: finalIdentity.token,
    userId: finalIdentity.userId,
    username: finalIdentity.username,
  });

  console.log(chalk.bold("\nprofile:"), chalk.hex("#d97757")(`${base}/dashboard`));
}

// Reached when the local watermark says there is nothing new to upload. The
// watermark can be STALE — most importantly after the account was deleted and
// recreated, where the server now holds nothing but the old watermark still hides
// the entire history. We probe the server's real coverage and, if it is behind,
// re-upload exactly the missing window (the full history for a fresh account),
// anchored on the per-machine ingest frontier so the overlap guard never trips.
async function reconcileEmptyPayload(
  base: string,
  token: string,
  config: Config,
  allRecords: RawRecord[],
): Promise<void> {
  const machineId = computeMachineId();
  // The account the stored token belongs to; may be replaced by a re-auth below.
  let activeIdentity: Identity = {
    token,
    userId: config.userId,
    username: config.username,
  };

  const probe = ora("checking the server for your synced history...").start();
  let coverage: Coverage;

  try {
    coverage = await getCoverage(base, activeIdentity.token, machineId);
    probe.stop();
  } catch (error) {
    if (error instanceof NeedsReauth) {
      // Token rejected: the account was deleted/recreated, or the token was
      // revoked. Re-authorize, then RE-PROBE with the fresh token so we upload
      // only what the (possibly brand-new) account is missing — never a blind
      // full re-upload, which would double-count an account that still has data.
      probe.warn("sync token no longer valid; re-authorizing");
      await deleteConfig();
      activeIdentity = toIdentity(await runDeviceFlow(base));
      coverage = await getCoverage(base, activeIdentity.token, machineId);
    } else if (error instanceof RateLimited) {
      probe.info("server busy; skipping the history check this run");
      await persistNoop(base, config, activeIdentity, allRecords);
      return;
    } else {
      // 404 (older server without this endpoint) / 5xx / network — never break a
      // routine no-op sync over a failed reconcile.
      probe.warn("could not verify server coverage; skipping the history check");
      await persistNoop(base, config, activeIdentity, allRecords);
      return;
    }
  }

  const selected = selectRecordsForCoverage(allRecords, coverage);

  if (selected === null) {
    // Account already holds data but this machine has no ingest frontier (e.g.
    // the data came from another machine). Uploading could double-count, so no-op.
    await persistNoop(base, config, activeIdentity, allRecords);
    return;
  }

  const resyncDeduped = dedupe(selected);
  const resyncPayload = buildPayload(resyncDeduped, packageInfo.version);

  if (resyncPayload.dailyBuckets.length === 0) {
    // Server is already caught up with this machine — a genuine no-op.
    await persistNoop(base, config, activeIdentity, allRecords);
    return;
  }

  console.log(
    chalk.cyan(
      `server is missing history — restoring ${resyncPayload.dailyBuckets.length} day-buckets.`,
    ),
  );

  const writableConfig: Config = {
    ...config,
    apiBase: base,
    token: activeIdentity.token,
    userId: activeIdentity.userId,
    username: activeIdentity.username,
  };

  if (!writableConfig.consentAcceptedAt) {
    printUploadNotice(resyncPayload.dailyBuckets.length, resyncPayload.sessionCount);
    writableConfig.consentAcceptedAt = new Date().toISOString();
  }

  await writeConfig(writableConfig);

  // A mid-upload re-auth can switch accounts, so store the identity it returns
  // next to the token it returns — never the stale one from before the upload.
  const finalIdentity = await uploadWithReauth(
    base,
    activeIdentity,
    resyncPayload,
    allRecords,
    packageInfo.version,
  );
  const watermark = latestWatermark(resyncDeduped);

  await writeConfig({
    ...writableConfig,
    ...watermark,
    apiBase: base,
    token: finalIdentity.token,
    userId: finalIdentity.userId,
    username: finalIdentity.username,
  });

  console.log(chalk.bold("\nprofile:"), chalk.hex("#d97757")(`${base}/dashboard`));
}

// Genuine "nothing to do": print the message and persist config with the latest
// local record as the watermark (and any refreshed token), so the next run filters
// from the right place even if we just re-authorized.
async function persistNoop(
  base: string,
  config: Config,
  identity: Identity,
  allRecords: RawRecord[],
): Promise<void> {
  console.log(chalk.yellow("no new Claude Code usage records to sync."));
  const watermark = latestWatermark(dedupe(allRecords));
  await writeConfig({
    ...config,
    ...watermark,
    apiBase: base,
    token: identity.token,
    userId: identity.userId,
    username: identity.username,
  });
}
