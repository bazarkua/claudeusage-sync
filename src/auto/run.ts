// The background upload, started by hook.ts as its own process. Nobody watches it: no output, no
// question, no browser. What happened goes into auto.json, where `status` reads it.
import { rm } from "node:fs/promises";
import { constants, getPriority, setPriority } from "node:os";
import { setTimeout as wait } from "node:timers/promises";

import {
  getCoverage, IngestConflict, isOffline, NeedsReauth, PlanRequired, RateLimited,
} from "../api/ingest-client.js";
import { ConfigUnreadable, readConfig } from "../auth/config.js";
import { getMachineId } from "../auth/machine.js";
import { runSync } from "../commands/sync.js";
import { REQUEST_WRITE_DELAY_MS } from "../parse/read-logs.js";
import { installedVersion } from "./app-copy.js";
import {
  isDue, retryGap, RUN_GAP_MS, RUN_LIMIT_MS, runGap, takeLock, type AutoState, type HookEvent, type RunResult,
} from "./schedule.js";
import { lockFile, readAutoState, writeAutoState } from "./state.js";

const HOUR_MS = 60 * 60_000;

type Outcome = { result: RunResult; waitMs: number; detail?: string; planAllowed?: boolean };

async function upload(): Promise<Outcome> {
  const config = await readConfig();
  if (!config) throw new NeedsReauth();
  // The linked server, whatever a project sets in the environment of its sessions.
  process.env.CLAUDEUSAGE_API = config.apiBase;
  // Ask the server before the logs are read. Without a sign-in, a plan or internet, reading
  // gigabytes would be for nothing.
  const { arena, plan } = await getCoverage(config.apiBase, config.token, getMachineId(false, Boolean(config.lastSyncAt)));
  if (plan && !plan.allowed) return { result: "plan", waitMs: 24 * HOUR_MS };
  // The session has just ended, and a sync leaves out the last seconds. After a short session, such as
  // one of `claude -p`, that would be everything, and the next run comes hours later.
  await wait(REQUEST_WRITE_DELAY_MS + 1_000);
  const uploaded = (await runSync({ auto: true, recentOnly: true }))?.uploaded;
  return { result: uploaded ? "uploaded" : "nothing-new", waitMs: runGap(arena?.live.length), planAllowed: uploaded || plan?.allowed };
}

// Ends the wait for a server that takes every request and answers none. Each request has its own limit,
// but several in a row can take longer than the lock is good for.
async function tooLong(): Promise<never> {
  await wait(RUN_LIMIT_MS, undefined, { ref: false });
  throw new Error("it took longer than 10 minutes");
}

function outcomeOfError(error: unknown): Outcome {
  if (error instanceof NeedsReauth || error instanceof ConfigUnreadable) return { result: "sign-in", waitMs: 0 };
  if (error instanceof PlanRequired) return { result: "plan", waitMs: 24 * HOUR_MS };
  if (isOffline(error)) return { result: "offline", waitMs: HOUR_MS };
  if (error instanceof RateLimited) return { result: "busy", waitMs: error.retryAfterSec * 1000 };
  if (error instanceof IngestConflict && error.retryAfterSec) return { result: "busy", waitMs: error.retryAfterSec * 1000 };
  const message = error instanceof Error ? error.message : String(error);
  return { result: "failed", waitMs: RUN_GAP_MS, detail: message.replace(/\s+/g, " ").slice(0, 200) };
}

// Saves only while auto upload is on: `auto off` or `unlink` can happen during a run, and both
// remove the copy first. The saved answer cannot tell, because a member can delete that file, and
// then every session end would upload.
async function save(changes: (state: AutoState) => Partial<AutoState>): Promise<void> {
  const state = await readAutoState();
  if (installedVersion()) await writeAutoState({ ...state, ...changes(state), answer: "yes" });
}

async function run(): Promise<void> {
  // Sessions that end together can start several runs. The first one has moved nextAt.
  const event = process.argv[2] as HookEvent;
  if (!isDue(await readAutoState(), event, Date.now())) return;
  const at = new Date().toISOString();
  const nextAt = (waitMs: number) => new Date(Date.now() + waitMs).toISOString();
  // Saved before the work, because a run that crashes or is stopped cannot save anything later.
  await save(() => ({ lastRun: { at, result: "unfinished" }, nextAt: nextAt(retryGap(event)) }));
  const { result, waitMs, detail, planAllowed } = await Promise.race([upload(), tooLong()]).catch(outcomeOfError);
  await save((state) => ({
    lastRun: { at, result, detail },
    nextAt: nextAt(waitMs),
    lastGoodAt: result === "uploaded" || result === "nothing-new" ? at : state.lastGoodAt,
    // "Nothing new" alone does not prove that the plan is back.
    paused: result === "sign-in" || result === "plan" ? result : planAllowed ? undefined : state.paused,
  }));
}

// Ends what tooLong() leaves open, a minute after it. On a disk that does not answer, such as a network
// drive, not even the result can be saved. There process.exit() would wait forever for the open file
// steps, and each run would leave one more stuck process.
setTimeout(() => process.kill(process.pid, "SIGKILL"), RUN_LIMIT_MS + 60_000).unref();

// Only down: a session that already runs with a lower priority may not raise it.
if (getPriority() < constants.priority.PRIORITY_BELOW_NORMAL) setPriority(constants.priority.PRIORITY_BELOW_NORMAL);
if (takeLock(lockFile())) {
  try {
    await run();
  } finally {
    await rm(lockFile(), { force: true });
  }
}
