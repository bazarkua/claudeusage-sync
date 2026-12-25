// When a background upload may start. The hook reads this file with whatever Node the session has,
// which can be an old one in an nvm project. So: only syntax and built-in modules of Node 16.
import { closeSync, openSync, rmSync, statSync } from "node:fs";

export const MIN_NODE_MAJOR = 22;
const HOUR_MS = 60 * 60_000;
// Every upload cuts the day once, and the active time across the cut is lost. Six hours keep that
// loss under one percent.
export const RUN_GAP_MS = 6 * HOUR_MS;
// In a live battle both players want to see the score, and the last evening must not get lost. Not
// more often: the score is public and would show when somebody works.
export const runGap = (liveBattles = 0): number => liveBattles > 0 ? HOUR_MS : RUN_GAP_MS;
// A session start only catches up when nothing went well for about a day.
const CATCH_UP_AFTER_MS = 20 * HOUR_MS;
// The longest pause we ever save is a day. A longer one comes from a clock that was wrong.
const LONGEST_WAIT_MS = 25 * HOUR_MS;
// A run stops itself before its lock gets this old, so an older lock is left from a crash.
export const RUN_LIMIT_MS = 10 * 60_000;
const LOCK_LIMIT_MS = 15 * 60_000;

export type HookEvent = "start" | "end";
export type RunResult =
  | "uploaded" | "nothing-new" | "sign-in" | "plan" | "offline" | "busy" | "failed" | "unfinished";

// What auto.json holds. Times are ISO strings.
export type AutoState = {
  // The member's answer to the one question, or their last `auto on` or `auto off`.
  answer?: "yes" | "no";
  // The Claude Code folder whose settings hold our hooks.
  claudeDir?: string;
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
  if (event === "end") return true;
  const sinceGood = now - Date.parse(state.lastGoodAt ?? "");
  return !(sinceGood >= 0 && sinceGood < CATCH_UP_AFTER_MS);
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
