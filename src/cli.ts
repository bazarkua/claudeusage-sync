import chalk from "chalk";
import { Argument, Command } from "commander";

import { isOffline, offlineText } from "./api/ingest-client.js";
import { runAutoOff, runAutoOn } from "./commands/auto.js";
import { runDoctor } from "./commands/doctor.js";
import { runManualSync } from "./commands/manual-sync.js";
import { runStatus } from "./commands/status.js";
import type { SyncOptions } from "./commands/sync.js";
import { runUnlink } from "./commands/unlink.js";
import { readPackageInfo } from "./package.js";

const packageInfo = readPackageInfo(import.meta.url);

function handleError(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  console.error(chalk.red(isOffline(error) ? offlineText(error) : message));
  process.exit(1);
}

const program = new Command();

program
  .name("claudeusage-sync")
  .description("sync your Claude Code usage stats to claudeusage.com")
  .version(packageInfo.version)
  .option(
    "--token <token>",
    "use this sync token instead of the browser device flow (headless/CI)",
  )
  .option("--dry-run", "parse and build the payload but do not upload")
  .option("--since <date>", "include records on or after this local date (YYYY-MM-DD)")
  .option(
    "--full",
    "check the full local history against this machine's last accepted upload",
  )
  .action((options: SyncOptions) => {
    runManualSync(options).catch(handleError);
  });

program
  .command("doctor")
  .description("show local Claude Code source coverage")
  .action(() => {
    runDoctor().catch(handleError);
  });

program
  .command("status")
  .description("show whether your usage is safe on the site")
  .option("--verbose", "also show the masked token, addresses and file paths")
  .action((options: { verbose?: boolean }) => {
    runStatus(options).catch(handleError);
  });

program
  .command("auto")
  .description("upload new usage in the background when a Claude Code session ends")
  .addArgument(new Argument("<state>", "turn it on or off").choices(["on", "off"]))
  .action((state: "on" | "off") => {
    (state === "on" ? runAutoOn() : runAutoOff()).catch(handleError);
  });

program
  .command("unlink")
  .description("remove local config and auto upload so the next sync starts fresh")
  .action(() => {
    runUnlink().catch(handleError);
  });

program
  .command("logout")
  .description("alias of unlink")
  .action(() => {
    runUnlink().catch(handleError);
  });

program.parseAsync().catch(handleError);
