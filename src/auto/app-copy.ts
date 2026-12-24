// Auto upload runs a fixed copy of this package in ~/.claudeusage/app. npx keeps its packages in a
// cache that can be cleaned at any time, and new code must never start on a member's computer by
// itself. We copy the files that run right now instead of calling `npm install`: that needs no
// internet, works the same for npm, pnpm and Bun, and the member already runs exactly this code.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, readFile, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { readPackageInfo } from "../package.js";
import { appFolder, hookAddress } from "./claude-settings.js";

const PACKAGE_FOLDER = fileURLToPath(new URL("../..", import.meta.url));

// Looks for a package the way Node does: in node_modules next to the package that needs it, then
// one folder higher, and so on.
async function findPackage(name: string, from: string): Promise<string> {
  for (let folder = from; ; folder = dirname(folder)) {
    const candidate = join(folder, "node_modules", name);
    // pnpm links its packages. The packages that this one needs are next to the real folder.
    if (existsSync(join(candidate, "package.json"))) return realpath(candidate);
    if (folder === dirname(folder)) throw new Error(`Cannot find the package ${name}.`);
  }
}

// Each package gets its own node_modules, so two packages can need different versions of a third.
async function copyDependencies(from: string, to: string, parents: string[]): Promise<void> {
  const { dependencies = {} } = JSON.parse(await readFile(join(from, "package.json"), "utf8")) as
    { dependencies?: Record<string, string> };
  for (const name of Object.keys(dependencies)) {
    const source = await findPackage(name, from);
    // Two packages that need each other: the copy one level up serves both.
    if (parents.includes(source)) continue;
    const target = join(to, "node_modules", name);
    await cp(source, target, { recursive: true, filter: (path) => basename(path) !== "node_modules" });
    await copyDependencies(source, target, [...parents, source]);
  }
}

export async function installApp(): Promise<void> {
  const app = appFolder();
  const fresh = `${app}.new`;
  const { version } = readPackageInfo(import.meta.url);
  try {
    await rm(fresh, { recursive: true, force: true });
    for (const part of ["bin", "dist", "package.json"]) {
      await cp(join(PACKAGE_FOLDER, part), join(fresh, part), { recursive: true });
    }
    await copyDependencies(await realpath(PACKAGE_FOLDER), fresh, []);
    // Starting it loads every file of the copy, so a missing one shows up here and not in silence
    // at the end of a session.
    const { stdout } = await promisify(execFile)(process.execPath, [join(fresh, "bin", "cli.js"), "--version"]);
    if (stdout.trim() !== version) throw new Error(`The copy answers ${stdout.trim()} instead of ${version}.`);
    // maxRetries: on Windows a virus scanner can hold a file for a moment.
    await rm(app, { recursive: true, force: true, maxRetries: 5 });
    await renameWithRetries(fresh, app);
  } catch (error) {
    await rm(fresh, { recursive: true, force: true });
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not copy this package for auto upload: ${reason}`, { cause: error });
  }
}

// rename has no maxRetries of its own.
async function renameWithRetries(from: string, to: string): Promise<void> {
  for (let retries = 10; ; retries -= 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      if (process.platform !== "win32" || !retries) throw error;
      await wait(200);
    }
  }
}

export async function removeApp(): Promise<void> {
  await rm(appFolder(), { recursive: true, force: true, maxRetries: 5 });
}

// undefined when there is no copy, for example after the folder was deleted by hand.
export function installedVersion(): string | undefined {
  return existsSync(fileURLToPath(hookAddress())) ? readPackageInfo(hookAddress()).version : undefined;
}
