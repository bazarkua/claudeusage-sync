import chalk from "chalk";

import { deleteAutoState } from "../auto/state.js";
import { deleteConfig } from "../auth/config.js";
import { turnAutoOff } from "./auto.js";

export async function runUnlink(): Promise<void> {
  await deleteConfig();
  await turnAutoOff();
  await deleteAutoState();
  console.log(chalk.gray("removed local config and auto upload. run `claudeusage-sync` to re-link."));
}
