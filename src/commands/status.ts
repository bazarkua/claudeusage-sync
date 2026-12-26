import chalk from "chalk";
import { stat } from "node:fs/promises";

import { getCoverage, isOffline, NeedsReauth, RateLimited, type Coverage } from "../api/ingest-client.js";
import { configFile, readConfig, type Config } from "../auth/config.js";
import { getMachineId } from "../auth/machine.js";
import { readSyncedFolders } from "../auth/synced-folders.js";
import { installedVersion } from "../auto/app-copy.js";
import { appFolder, hasHooks, hooksSwitchedOffIn, settingsFile } from "../auto/claude-settings.js";
import type { AutoState, RunResult } from "../auto/schedule.js";
import { readAutoState } from "../auto/state.js";
import { recordWatermarkKey } from "../parse/dedupe.js";
import { streamFile, transcriptFiles } from "../parse/jsonl.js";
import { existingFolders, resolveClaudeDir } from "../parse/paths.js";
import { MAX_HELD_MINUTES } from "../parse/read-logs.js";
import { hooksFolder, hooksOffWarning, pausedLine } from "./auto.js";

const SERVER_LIMIT_MS = 5_000;
// Sessions end and hooks run several times in two days. Later than that, something is wrong.
const LATE_AFTER_MS = 48 * 60 * 60_000;

const RUN_TEXT: Record<RunResult, string> = {
  "uploaded": "uploaded new usage",
  "nothing-new": "found nothing new",
  "sign-in": "stopped until the next sync by hand",
  "plan": "stopped, syncing needs an active trial or plan",
  "offline": "could not reach the site, tries again after an hour",
  "busy": "the site asked to wait, tries again later",
  "failed": "failed",
  "unfinished": "started and did not finish",
};

function formatTime(iso: string): string {
  return new Date(iso).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
}

function formatAge(iso: string): string {
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));
  if (minutes < 1) return "just now";
  const [count, unit] = minutes < 60 ? [minutes, "minute"]
    : minutes < 48 * 60 ? [Math.round(minutes / 60), "hour"]
    : [Math.round(minutes / (24 * 60)), "day"];
  return `${count} ${unit}${count === 1 ? "" : "s"} ago`;
}

type Waiting = "usage" | "last-minutes" | "nothing";

const WAITING_TEXT: Record<Waiting, string> = {
  "usage": "newer usage waits for upload",
  "last-minutes": `only usage from the last ${MAX_HELD_MINUTES} minutes waits for the next upload`,
  "nothing": "no newer usage",
};

// What this computer has that is newer than the last uploaded message. A log file that did not
// change since then cannot hold any, so only the few changed files are opened, newest first, until
// a record shows up that the last sync should have taken.
async function findWaitingUsage(config: Config): Promise<Waiting> {
  const synced = await readSyncedFolders(config);
  const folders = await existingFolders([resolveClaudeDir(), ...synced.keys()]);
  // With several folders, each one has its own end. A folder without one can also have older usage that
  // is not on the site yet.
  const isOnlyOne = new Set([...folders, ...synced.keys()]).size === 1;
  const waiting = await Promise.all(folders.map(folder => findWaitingIn(folder, (isOnlyOne ? config.lastSyncAt : synced.get(folder)) ?? undefined)));
  return (["usage", "last-minutes", "nothing"] as const).find(kind => waiting.includes(kind)) ?? "nothing";
}

async function findWaitingIn(folder: string, checkpoint: string | undefined): Promise<Waiting> {
  const since = checkpoint ? Date.parse(checkpoint) : 0;
  // A sync can leave a few minutes of usage for the next one. That is no problem to report.
  const delayed = Date.now() - MAX_HELD_MINUTES * 60_000;
  let found: Waiting = "nothing";
  const changed: Array<{ path: string; time: number }> = [];
  for await (const path of transcriptFiles(folder)) {
    // Claude Code can delete an old log between the listing and this question.
    const time = await stat(path).then((file) => file.mtimeMs, () => 0);
    if (time > since) changed.push({ path, time });
  }
  changed.sort((a, b) => b.time - a.time);
  for (const { path } of changed) {
    // Claude Code writes one message as several lines with later and later times. When the first
    // ones are uploaded, the message is.
    const uploaded = new Set<string>();
    for await (const record of streamFile(path)) {
      const time = Date.parse(record.timestamp);
      const message = recordWatermarkKey(record);
      if (time <= since) uploaded.add(message);
      // Claude Code also writes a line without tokens for a request that failed. That is no usage.
      const tokens = record.inputTokens + record.outputTokens + record.cacheCreateTokens + record.cacheReadTokens;
      if (uploaded.has(message) || !tokens) continue;
      if (time <= delayed) return "usage";
      found = "last-minutes";
    }
  }
  return found;
}

type Account = {
  signIn: "ok" | "rejected" | "unknown";
  plan?: Coverage["plan"];
  // Why the server could not be asked.
  problem?: string;
  // A problem on this computer that stops every sync.
  blocked?: string;
};

async function askServer(config: Config): Promise<Account> {
  let machineId: string;
  try {
    machineId = getMachineId(false, Boolean(config.lastSyncAt));
  } catch (error) {
    return { signIn: "unknown", blocked: (error as Error).message };
  }
  try {
    return { signIn: "ok", plan: (await getCoverage(config.apiBase, config.token, machineId, { limitMs: SERVER_LIMIT_MS })).plan };
  } catch (error) {
    if (error instanceof NeedsReauth) return { signIn: "rejected" };
    const problem = isOffline(error) ? "no connection to the site"
      : error instanceof RateLimited ? "too many requests, try again later"
      : (error as Error).message;
    return { signIn: "unknown", problem };
  }
}

function planText({ plan, problem }: Account): string {
  if (!plan) return `could not check${problem ? ` (${problem})` : ""}`;
  if (!plan.allowed) return "none, new usage does not upload";
  return `${plan.trial ? "free trial" : "active"}${plan.until ? ` until ${formatTime(plan.until)}` : ""}`;
}

type AutoUpload = { on: boolean; text: string; paused?: string; problem?: string };

async function checkAutoUpload(state: AutoState): Promise<AutoUpload> {
  const dir = await hooksFolder(state);
  let on: boolean;
  try {
    on = await hasHooks(dir);
  } catch (error) {
    const reason = (error as Error).message;
    return { on: false, text: "could not check", problem: state.answer === "yes" ? `Auto upload cannot be checked. ${reason}` : undefined };
  }
  if (!on) return { on, text: "off" };
  const version = installedVersion();
  if (!version) {
    const problem = "The copy for auto upload is missing. Run npx claudeusage-sync auto on";
    return { on, text: "on, but its files are missing", problem };
  }
  const switchedOff = await hooksSwitchedOffIn(dir);
  if (switchedOff) return { on, text: "on, but hooks are switched off", problem: hooksOffWarning(switchedOff) };
  return { on, text: `${state.paused ? "paused" : "on"}, version ${version}`, paused: state.paused && pausedLine(state.paused, dir) };
}

function nextStep(config: Config, state: AutoState, account: Account, auto: AutoUpload, waiting: Waiting): string {
  if (account.blocked) return account.blocked;
  if (account.signIn === "rejected") return "Run npx claudeusage-sync and approve this computer again.";
  if (account.plan?.allowed === false) return `Open ${config.apiBase}/billing. New usage uploads again with a trial or plan.`;
  if (auto.problem) return auto.problem;
  // A plan that the server just confirmed counts more than the note from the last run.
  if (auto.paused && (state.paused === "sign-in" || !account.plan)) return auto.paused;
  if (waiting !== "usage") {
    return config.lastSyncAt ? "Nothing to do. Your usage is on the site."
      : "Nothing from this computer is on the site yet. Use Claude Code, then run npx claudeusage-sync";
  }
  if (!auto.on) return "Run npx claudeusage-sync. To upload by itself from now on: npx claudeusage-sync auto on";
  return state.lastGoodAt && Date.now() - Date.parse(state.lastGoodAt) > LATE_AFTER_MS
    ? "Auto upload is late. Run npx claudeusage-sync to upload now."
    : "Nothing to do. Auto upload sends the new usage after a Claude Code session ends.";
}

export async function runStatus({ verbose = false }: { verbose?: boolean } = {}): Promise<void> {
  const config = await readConfig();
  if (!config) {
    console.log(chalk.yellow("This computer is not linked. Run npx claudeusage-sync"));
    return;
  }
  const state = await readAutoState();
  const [account, auto, waiting] = await Promise.all([
    askServer(config), checkAutoUpload(state), findWaitingUsage(config),
  ]);
  const { lastRun } = state;
  const rows: Array<[string, string]> = [
    ["Account", `${config.username ? `@${config.username}` : "unknown"}${account.signIn === "rejected" ? ", sign-in rejected" : ""}`],
    ["Last upload", config.lastUploadAt
      ? `${formatAge(config.lastUploadAt)} (${formatTime(config.lastUploadAt)})`
      : config.lastSyncAt ? `time not saved, includes messages until ${formatTime(config.lastSyncAt)}` : "never"],
    ["On this computer", WAITING_TEXT[waiting]],
    ["Auto upload", auto.text],
    ...(auto.on ? [["Last automatic run", lastRun
      ? `${formatAge(lastRun.at)}, ${RUN_TEXT[lastRun.result]}${lastRun.detail ? `: ${lastRun.detail}` : ""}`
      : "none yet"] as [string, string]] : []),
    ["Plan", planText(account)],
  ];
  if (verbose) {
    rows.push(
      ["Newest uploaded message", config.lastSyncAt ? formatTime(config.lastSyncAt) : "none"],
      ["Next automatic run", auto.on && state.nextAt ? `not before ${formatTime(state.nextAt)}` : "not planned"],
      ["Token", `${config.token.slice(0, 12)}...${config.token.slice(-4)}`],
      ["Server", config.apiBase],
      ["Config", configFile()],
      ["Claude Code settings", settingsFile(await hooksFolder(state))],
      ["Auto upload files", appFolder()],
    );
  }
  const width = Math.max(...rows.map(([name]) => name.length));
  for (const [name, value] of rows) console.log(`${chalk.gray(name.padEnd(width))}  ${value}`);
  console.log(`\n${nextStep(config, state, account, auto, waiting)}`);
}
