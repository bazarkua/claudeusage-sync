import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

import { configDir, type Config } from "../auth/config.js";
import { replaceFile } from "../files.js";
import type { AutoState } from "./schedule.js";

const autoStateSchema: z.ZodType<AutoState> = z.object({
  answer: z.enum(["yes", "no"]).optional(),
  claudeDir: z.string().optional(),
  userId: z.string().optional(),
  node: z.string().optional(),
  lastRun: z.object({
    at: z.string(),
    result: z.enum(["uploaded", "nothing-new", "sign-in", "plan", "offline", "busy", "failed", "unfinished"]),
    detail: z.string().optional(),
  }).optional(),
  lastGoodAt: z.string().optional(),
  nextAt: z.string().optional(),
  paused: z.enum(["sign-in", "plan"]).optional(),
});

const stateFile = () => join(configDir(), "auto.json");
export const lockFile = () => join(configDir(), "auto.lock");

// A missing or broken file counts as empty: at worst the question comes again or one upload runs
// early, and the server counts nothing twice.
export async function readAutoState(): Promise<AutoState> {
  try {
    return autoStateSchema.parse(JSON.parse(await readFile(stateFile(), "utf8")));
  } catch {
    return {};
  }
}

// Whether the member turned auto upload on with another account than this one.
export const isForOtherAccount = ({ userId }: AutoState, config: Config | null): boolean =>
  userId !== undefined && config?.userId !== undefined && userId !== config.userId;

export async function writeAutoState(state: AutoState): Promise<void> {
  await mkdir(configDir(), { recursive: true, mode: 0o700 });
  await replaceFile(stateFile(), `${JSON.stringify(state, null, 2)}\n`, 0o600);
}

export async function deleteAutoState(): Promise<void> {
  await rm(stateFile(), { force: true });
  await rm(lockFile(), { force: true });
}
