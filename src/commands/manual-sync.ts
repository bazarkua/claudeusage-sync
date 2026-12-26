import chalk from "chalk";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as wait } from "node:timers/promises";

import { readConfig } from "../auth/config.js";
import { installedVersion } from "../auto/app-copy.js";
import { appFolder, checkSettings, claudeDir, hasHooks, hooksSwitchedOffIn, settingsFile } from "../auto/claude-settings.js";
import { runGap } from "../auto/schedule.js";
import { isForOtherAccount, readAutoState, writeAutoState } from "../auto/state.js";
import { isNewer, newestVersion } from "../new-version.js";
import { readPackageInfo } from "../package.js";
import { hooksFolder, pausedLine, turnAutoOn } from "./auto.js";
import { pauseAutoUpload, runSync, type SyncOptions, type SyncResult } from "./sync.js";

const { version } = readPackageInfo(import.meta.url);

// A sync that a person starts by hand: the sync itself, and around it the few lines that keep
// auto upload working. A preview stays offline, and a run with --token has nobody to talk to.
export async function runManualSync(options: SyncOptions): Promise<void> {
  if (options.dryRun || options.token !== undefined) {
    await runSync(options);
    return;
  }
  // Asked now and shown at the end, so the answer arrives while the logs are read.
  const newest = newestVersion();
  const state = await readAutoState();
  if (state.paused) console.log(chalk.yellow(pausedLine(state.paused, await hooksFolder(state))));
  try {
    // Versions before 0.6.2 did not save whose the folder with the hooks is, and another account can have
    // signed in since. It has to pause before the upload, because this sync can fail.
    if (state.userId === undefined && state.paused !== "sign-in" && (await readConfig())?.userId) await pauseAutoUpload();
    const result = await runSync(options);
    if (!result) return;
    if (!result.uploaded && result.plan?.allowed === false) {
      console.log(chalk.yellow("Your plan does not allow syncing now. Open https://www.claudeusage.com/billing."));
    }
    printArena(result.arena);
    // The upload is done. A problem with auto upload must not look like a failed sync.
    await keepAutoUploadGoing(result).catch((error: unknown) => {
      console.log(chalk.yellow(error instanceof Error ? error.message : String(error)));
    });
  } finally {
    const available = await newest;
    if (available && isNewer(available, version)) {
      console.log(chalk.yellow(`Version ${available} is available, you use ${version}. Run npx claudeusage-sync@latest`));
    }
  }
}

// Says that somebody waits for an answer, because many members open the website only now and then.
function printArena({ live, news, offers }: NonNullable<SyncResult["arena"]> = { live: [], news: 0, offers: 0 }): void {
  const parts = [
    ...(offers ? [`${offers} open battle ${offers === 1 ? "offer" : "offers"}`] : []),
    ...(live.length ? [`${live.length} live ${live.length === 1 ? "battle" : "battles"}`] : []),
    ...(news ? [`${news} new ${news === 1 ? "answer or result" : "answers or results"}`] : []),
  ];
  if (parts.length) console.log(chalk.bold("arena:"), `${parts.join(", ")},`, chalk.hex("#d97757")("https://www.claudeusage.com/arena"));
}

async function keepAutoUploadGoing({ arena, plan, uploaded, userId: syncedBy }: SyncResult): Promise<void> {
  // `auto off` can leave the hooks in a settings file that it could not change. They stay without
  // effect: only the member can turn auto upload on again.
  const before = await readAutoState();
  if (before.answer === "no") return;
  const dir = await hooksFolder(before);
  if (await hasHooks(dir).catch(() => false)) {
    const installed = installedVersion();
    if (!installed || isNewer(version, installed)) {
      await turnAutoOn(dir);
      console.log(chalk.gray(`auto upload now runs version ${version}. While you have a live battle, it uploads up to once an hour.`));
    }
  } else if (plan?.allowed === false || !(await shouldAsk()) || !(await askOnce())) {
    return;
  }
  const config = await readConfig();
  // The member synced the folder with the hooks by hand, so it belongs to the account of this sync now.
  // Nobody knows whose another folder is when an older version saved no account.
  const userId = dir === resolve(claudeDir()) ? syncedBy : before.userId ?? "";
  const state = { ...await readAutoState(), userId };
  const isForOther = isForOtherAccount(state, config);
  if (isForOther && before.paused !== "sign-in") console.log(chalk.yellow(pausedLine("sign-in", dir)));
  const now = Date.now();
  await writeAutoState({
    ...state,
    answer: "yes",
    lastGoodAt: new Date(now).toISOString(),
    nextAt: new Date(now + runGap(arena?.live.length)).toISOString(),
    // "Nothing new" alone does not prove that the plan is back.
    paused: isForOther ? "sign-in"
      : state.paused === "plan" && !uploaded && !plan?.allowed ? "plan" : undefined,
  });
}

// Only a person at a terminal who never answered, and only when a yes can work.
async function shouldAsk(): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  if ((await readAutoState()).answer || await hooksSwitchedOffIn(claudeDir())) return false;
  return checkSettings(claudeDir()).then(() => true, () => false);
}

// Throws away the keys that were pressed before the question was on the screen. The terminal keeps
// them, so an early Enter would answer yes to a text that nobody has read.
async function dropEarlyKeys(): Promise<void> {
  process.stdin.setRawMode(true).resume();
  await wait(50);
  process.stdin.pause().setRawMode(false);
}

async function askOnce(): Promise<boolean> {
  console.log(chalk.bold("\nKeep your profile up to date by itself?"));
  console.log("Claude Code deletes the logs of terminal sessions after 30 days by default. Usage that is on");
  console.log("your profile by then stays there.");
  console.log("Yes uploads new totals in the background when a session ends: the first time on a new day, then at");
  console.log("most every 6 hours, or every hour while you have a live battle in the arena.");
  console.log(`It adds two small hooks to ${settingsFile(claudeDir())}`);
  console.log(`and a copy of this program to ${appFolder()}.`);
  console.log(chalk.gray("Turn it off at any time: npx claudeusage-sync auto off"));
  await dropEarlyKeys();
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    let answer: string;
    do {
      answer = (await terminal.question("Turn on auto upload? [Y/n] ")).trim().toLowerCase();
    } while (!["", "y", "yes", "n", "no"].includes(answer));
    if (answer.startsWith("n")) {
      await writeAutoState({ answer: "no" });
      console.log(chalk.gray("OK. If you change your mind: npx claudeusage-sync auto on"));
      return false;
    }
  } finally {
    terminal.close();
  }
  // Saved first, so the question does not come back when turning it on fails.
  await writeAutoState({ answer: "yes" });
  await turnAutoOn();
  console.log(chalk.green("auto upload is on."), chalk.gray("Check it: npx claudeusage-sync status"));
  return true;
}
