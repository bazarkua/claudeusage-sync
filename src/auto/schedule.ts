// When a background upload may start. The hook reads this file with whatever Node the session has,
// which can be an old one in an nvm project. So: only syntax and built-in modules of Node 16.
import { closeSync, openSync, rmSync, statSync } from "node:fs";

export const MIN_NODE_MAJOR = 22;
const HOUR_MS = 60 * 60_000;
// A profile shows whole days, so a few uploads a day keep it up to date.
export const RUN_GAP_MS = 6 * HOUR_MS;
// The pause after a good upload. In a live battle both players want to see the score, and the last
// evening must not get lost. Not more often than every hour: the score is public and would show when
// somebody works. Only an upload tells the computer about a new battle, which always starts with a
// new day of the member. So the first session end of a day may upload too.
export function runGap(liveBattles = 0, now = new Date()): number {
  if (liveBattles > 0) return HOUR_MS;
  const nextDay = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return Math.min(RUN_GAP_MS, nextDay.getTime() - now.getTime());
}
// A session start only catches up when nothing went well for about a day, or when the last run was stopped.
const CATCH_UP_AFTER_MS = 20 * HOUR_MS;
// The longest pause we ever save is a day. A longer one comes from a clock that was wrong.
const LONGEST_WAIT_MS = 25 * HOUR_MS;
// A run stops itself before its lock gets this old, so an older lock is left from a crash.
export const RUN_LIMIT_MS = 10 * 60_000;
const LOCK_LIMIT_MS = 15 * 60_000;

export type HookEvent = "start" | "end";
// The pause after a run that did not finish. T3 Code stops everything that a session left behind, often
// also a run at its end. The next session start tries again as soon as the lock of the stopped run is
// old, because it has the whole session to finish. A session end waits the usual 6 hours. When the run
// at the start does not finish either, it may crash each time, and that should not come at every start.
export const retryGap = (event: HookEvent): number => event === "end" ? LOCK_LIMIT_MS : HOUR_MS;

export type RunResult =
  | "uploaded" | "nothing-new" | "sign-in" | "plan" | "offline" | "busy" | "failed" | "unfinished";

// What auto.json holds. Times are ISO strings.
export type AutoState = {
  // The member's answer to the one question, or their last `auto on` or `auto off`.
  answer?: "yes" | "no";
  // The Claude Code folder whose settings hold our hooks.
  claudeDir?: string;
  // The account that gets the usage of this folder. Versions before 0.6.2 did not save it. Empty: another
  // account signed in, and nobody knows whose the folder was.
  userId?: string;
  // The Node that ran `auto on`, for sessions whose own Node is too old.
  node?: string;
  lastRun?: { at: string; result: RunResult; detail?: string };
  // The last sync without a problem, automatic or by hand.
  lastGoodAt?: string;
  nextAt?: string;
  paused?: "sign-in" | "plan";
};

export function isDue(state: AutoState, event: HookEvent, now: number): boolean {
  if (state.paused === "sign-in") return false;
  const wait = Date.parse(state.nextAt ?? "") - now;
  if (wait > 0 && wait < LONGEST_WAIT_MS) return false;
  const wasStopped = state.lastRun?.result === "unfinished";
  if (event === "end") return !(wasStopped && isWithin(RUN_GAP_MS, state.lastRun?.at, now));
  return wasStopped || !isWithin(CATCH_UP_AFTER_MS, state.lastGoodAt, now);
}

// No for a missing time, and for one in the future, which comes from a clock that was wrong.
function isWithin(ms: number, time: string | undefined, now: number): boolean {
  const since = now - Date.parse(time ?? "");
  return since >= 0 && since < ms;
}

export function isLocked(lockFile: string): boolean {
  try {
    return Math.abs(Date.now() - statSync(lockFile).mtimeMs) < LOCK_LIMIT_MS;
  } catch {
    return false;
  }
}

// Lets one background run work at a time, also when several sessions end together.
export function takeLock(lockFile: string): boolean {
  if (createLock(lockFile)) return true;
  if (isLocked(lockFile)) return false;
  rmSync(lockFile, { force: true });
  return createLock(lockFile);
}

function createLock(lockFile: string): boolean {
  try {
    closeSync(openSync(lockFile, "wx"));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}
