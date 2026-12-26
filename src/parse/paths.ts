import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";

import { ignoreMissing } from "./jsonl.js";

// The usual log folder of Claude Code.
export const defaultLogFolder = () => resolve(homedir(), ".claude", "projects");

export function resolveClaudeDir(): string {
  const override = process.env.CLAUDE_CONFIG_DIR;
  return override ? resolve(override, "projects") : defaultLogFolder();
}

// The log folders that exist, each one once. Links are followed, because one folder can have two names.
export async function existingFolders(paths: string[]): Promise<string[]> {
  const real = await Promise.all(paths.map(path => realpath(path).catch(ignoreMissing)));
  return [...new Set(real.filter(path => path !== undefined))];
}
