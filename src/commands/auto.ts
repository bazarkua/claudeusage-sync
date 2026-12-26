import chalk from "chalk";
import { homedir } from "node:os";
import { resolve } from "node:path";

import { installApp, removeApp } from "../auto/app-copy.js";
import {
  addHooks, appFolder, checkSettings, claudeDir, hasHooks, hooksSwitchedOffIn, removeHooks, settingsFile,
} from "../auto/claude-settings.js";
import { MIN_NODE_MAJOR, runGap, type AutoState } from "../auto/schedule.js";
import { readAutoState, writeAutoState } from "../auto/state.js";
import { readConfig } from "../auth/config.js";

// The Claude Code folder with our hooks, or the current one when they are nowhere. One folder with
// hooks is enough, because each run uploads the logs of all folders that were synced before.
export async function hooksFolder({ claudeDir: saved }: AutoState): Promise<string> {
  return saved && await hasHooks(saved).catch(() => false) ? saved : resolve(claudeDir());
}

// Copies this package, then adds the hooks. Running it again repairs or updates both.
export async function turnAutoOn(dir = resolve(claudeDir())): Promise<void> {
  if (Number(process.versions.node.split(".")[0]) < MIN_NODE_MAJOR) {
    throw new Error(`Auto upload needs Node.js ${MIN_NODE_MAJOR} or newer. This is ${process.versions.node}.`);
  }
  const config = await readConfig();
  if (!config) throw new Error("This computer is not linked yet. Run npx claudeusage-sync first.");
  const state = await readAutoState();
  await checkSettings(dir);
  if (state.claudeDir && state.claudeDir !== dir) await removeHooks(state.claudeDir);
  await installApp();
  const { lastUploadAt } = config;
  await writeAutoState({
    lastGoodAt: lastUploadAt,
    nextAt: lastUploadAt && new Date(Date.parse(lastUploadAt) + runGap(0, new Date(lastUploadAt))).toISOString(),
    ...state,
    // With another folder, this only renews the copy. The member did not ask for that folder now.
    ...(dir === resolve(claudeDir()) ? { paused: state.paused === "plan" ? "plan" : undefined, userId: config.userId } : {}),
    answer: "yes",
    claudeDir: dir,
    node: process.execPath,
  });
  await addHooks(dir).catch(async (error: unknown) => {
    await removeApp();
    throw error;
  });
}

// Takes out the hooks and the copy. A settings file that cannot be changed keeps our hooks, but
// they do nothing: the program that they start is gone.
export async function turnAutoOff(): Promise<void> {
  const { claudeDir: savedDir } = await readAutoState();
  await removeApp();
  for (const dir of new Set([resolve(claudeDir()), ...(savedDir ? [savedDir] : [])])) {
    await removeHooks(dir).catch((error: unknown) => {
      console.log(chalk.yellow(`${error instanceof Error ? error.message : String(error)} ` +
        `Our two hooks stay in ${settingsFile(dir)}, but they do nothing now.`));
    });
  }
}

export async function runAutoOn(): Promise<void> {
  await turnAutoOn();
  const { paused } = await readAutoState();
  const switchedOff = await hooksSwitchedOffIn(claudeDir());
  console.log(chalk.green("auto upload is on."));
  console.log("New usage uploads in the background when a Claude Code session ends: the first time on a new day,");
  console.log("then at most every 6 hours, or every hour while you have a live battle in the arena.");
  console.log(chalk.gray(`Added two hooks to ${settingsFile(claudeDir())} and a copy of this program to ${appFolder()}.`));
  console.log(chalk.gray("Check it: npx claudeusage-sync status. Turn it off: npx claudeusage-sync auto off"));
  if (switchedOff) console.log(chalk.yellow(hooksOffWarning(switchedOff)));
  if (paused) console.log(chalk.yellow(pausedLine(paused, resolve(claudeDir()))));
}

export async function runAutoOff(): Promise<void> {
  await turnAutoOff();
  // Also remembers the answer, so the question does not come back.
  await writeAutoState({ answer: "no" });
  console.log("auto upload is off.");
  console.log(chalk.gray("Upload by hand: npx claudeusage-sync"));
}

export const hooksOffWarning = (where: string) =>
  `Hooks are switched off by ${where}, so auto upload cannot start. Change that setting to use it.`;

// "sign-in": the site rejected the sign-in, or another account signed in. A sync of the folder with the
// hooks by hand helps in both cases.
export function pausedLine(reason: "sign-in" | "plan", dir: string): string {
  if (reason === "plan") return "Auto upload is paused: syncing needs an active trial or plan. It tries again once a day.";
  // With CLAUDE_CONFIG_DIR in the terminal, the plain command syncs that folder, not the usual one.
  const isPlain = dir === resolve(homedir(), ".claude") && !process.env.CLAUDE_CONFIG_DIR;
  return `Auto upload is paused. It starts again when you sync ${dir} by hand: ` +
    `${isPlain ? "" : `CLAUDE_CONFIG_DIR="${dir}" `}npx claudeusage-sync`;
}
