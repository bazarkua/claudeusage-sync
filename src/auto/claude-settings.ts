// Adds our two hooks to the member's Claude Code settings and takes out exactly those two again.
// That file also holds the member's own permissions and hooks, so anything unexpected in it stops
// the change before a single byte is written.
import { isUtf8 } from "node:buffer";
import { existsSync } from "node:fs";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

import { configDir } from "../auth/config.js";
import { replaceFile } from "../files.js";
import { resolveClaudeDir } from "../parse/paths.js";
import { addEntry, removeEntry } from "./json-text.js";

type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const NO_SETTINGS = "{}\n";
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

export const claudeDir = () => dirname(resolveClaudeDir());
export const settingsFile = (dir: string) => join(dir, "settings.json");
export const appFolder = () => join(configDir(), "app");

// A file address, because `import` takes no Windows path. It also marks a hook as ours.
export const hookAddress = () => pathToFileURL(join(appFolder(), "dist", "auto", "hook.js")).href;

// Claude Code tells the member when a hook fails, also an `async` one that it does not wait for.
// So this one never fails: `import().catch()` stays silent when our folder was deleted by hand,
// and the shell line when there is no `node`. A session that was not started from a terminal often
// has no `node` in its PATH, so the folder of the Node that runs now comes last in it.
// Windows starts `node` directly, because it has no shell that is always there and quotes safely.
// With `args`, Claude Code hands over every value as it is, so no path needs quotes.
const SILENT_NODE = 'PATH=$PATH:$0; node "$@" >/dev/null 2>&1; exit 0';

function hookGroup(event: "start" | "end", matcher?: string): JsonObject {
  const nodeArgs = ["-e", "import(process.argv[1]).catch(()=>{})", hookAddress(), event];
  return {
    ...(matcher ? { matcher } : {}),
    hooks: [{
      type: "command",
      ...(process.platform === "win32"
        ? { command: "node", args: nodeArgs }
        : { command: "/bin/sh", args: ["-c", SILENT_NODE, dirname(process.execPath), ...nodeArgs] }),
      async: true,
    }],
  };
}

const ourHooks = () => ({
  SessionEnd: hookGroup("end"),
  SessionStart: hookGroup("start", "startup|resume"),
});

const isOurs = (hook: unknown) =>
  isObject(hook) && Array.isArray(hook.args) && hook.args.includes(hookAddress());

// Where the first hook of ours is in the settings: its whole group, or only the hook when the member
// put others next to it.
function findOurs(settings: JsonObject): Array<string | number> | undefined {
  if (!isObject(settings.hooks)) return;
  for (const event of Object.keys(ourHooks())) {
    const groups = settings.hooks[event];
    if (!Array.isArray(groups)) continue;
    for (const [index, group] of groups.entries()) {
      if (!isObject(group) || !Array.isArray(group.hooks)) continue;
      const hook = group.hooks.findIndex(isOurs);
      if (hook >= 0) return ["hooks", event, index, ...(group.hooks.length > 1 ? ["hooks", hook] : [])];
    }
  }
}

function takeOutHooks(text: string): string {
  const path = findOurs(parseSettings(text));
  return path ? takeOutHooks(removeEntry(text, path)) : text;
}

function insertHooks(text: string, path: string): string {
  // Ours may be there already, maybe written differently by another version. Then they are replaced.
  let result = takeOutHooks(text);
  for (const [event, group] of Object.entries(ourHooks())) {
    const { hooks } = parseSettings(result);
    if (hooks === undefined) {
      result = addEntry(result, [], "hooks", { [event]: [group] });
      continue;
    }
    if (!isObject(hooks)) throw new Error(`"hooks" in ${path} is not an object.`);
    const groups = hooks[event];
    if (groups !== undefined && !Array.isArray(groups)) throw new Error(`"${event}" in ${path} is not a list.`);
    result = groups ? addEntry(result, ["hooks", event], undefined, group) : addEntry(result, ["hooks"], event, [group]);
  }
  return isDeepStrictEqual(parseSettings(result), parseSettings(text)) ? text : result;
}

// Some Windows editors put a byte order mark first, which JSON.parse does not take.
const parseSettings = (text: string): JsonObject => JSON.parse(text.replace(/^\uFEFF/, ""));

type SettingsFile = { text: string; target: string; mode: number };

async function readSettings(dir: string): Promise<SettingsFile> {
  const path = settingsFile(dir);
  let target: string;
  try {
    // Dotfiles are often linked. The new text goes into the real file, and the link stays.
    target = await realpath(path);
  } catch (error) {
    if (!isMissing(error)) throw error;
    if (await lstat(path).then(() => true, () => false)) {
      throw new Error(`${path} links to a file that does not exist.`);
    }
    return { text: NO_SETTINGS, target: path, mode: 0o600 };
  }
  const bytes = await readFile(target);
  // Reading other bytes as UTF-8 replaces them, and writing the file back would make that permanent.
  if (!isUtf8(bytes)) throw new Error(`${path} is not saved as UTF-8 text.`);
  const raw = bytes.toString("utf8");
  const text = raw.trim() ? raw : NO_SETTINGS;
  let settings: unknown;
  try {
    settings = parseSettings(text);
  } catch (error) {
    throw new Error(`${path} is not valid JSON.`, { cause: error });
  }
  if (!isObject(settings)) throw new Error(`${path} does not hold a settings object.`);
  return { text, target, mode: (await stat(target)).mode & 0o777 };
}

async function change(dir: string, edit: (text: string) => string): Promise<void> {
  const { text, target, mode } = await readSettings(dir);
  const changed = edit(text);
  if (changed === text) return;
  await replaceFile(target, changed, mode).catch((error: NodeJS.ErrnoException) => {
    throw new Error(`Cannot change ${settingsFile(dir)} (${error.code ?? error.message}).`, { cause: error });
  });
}

export async function addHooks(dir: string): Promise<void> {
  await change(dir, (text) => insertHooks(text, settingsFile(dir)));
}

export async function removeHooks(dir: string): Promise<void> {
  await change(dir, takeOutHooks);
}

// Throws the reason when the settings could not take our hooks. Writes nothing.
export async function checkSettings(dir: string): Promise<void> {
  if (!existsSync(dir)) {
    throw new Error(`There is no folder ${dir}. Start Claude Code once on this computer. If it keeps its files in ` +
      "another folder, set CLAUDE_CONFIG_DIR to that folder.");
  }
  insertHooks((await readSettings(dir)).text, settingsFile(dir));
}

// Whether a hook of ours is really in the settings now, whatever we saved about it. One is enough:
// a member can take out the other by hand, and the one that is left still uploads.
export async function hasHooks(dir: string): Promise<boolean> {
  return findOurs(parseSettings((await readSettings(dir)).text)) !== undefined;
}

// Where a company puts settings that a member cannot change:
// https://code.claude.com/docs/en/managed-settings
const MANAGED_SETTINGS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "/Library/Application Support/ClaudeCode/managed-settings.json",
  linux: "/etc/claude-code/managed-settings.json",
  win32: "C:\\Program Files\\ClaudeCode\\managed-settings.json",
};

// The file that switches our hooks off, with the name of the setting. Rules from a management
// system or a project are not visible here, so undefined does not prove that hooks run.
export async function hooksSwitchedOffIn(dir: string): Promise<string | undefined> {
  const managed = MANAGED_SETTINGS[process.platform];
  for (const path of [settingsFile(dir), ...(managed ? [managed] : [])]) {
    const settings: unknown = await readFile(path, "utf8").then(parseSettings).catch(() => null);
    if (!isObject(settings)) continue;
    if (settings.disableAllHooks === true) return `"disableAllHooks" in ${path}`;
    if (path === managed && settings.allowManagedHooksOnly === true) return `"allowManagedHooksOnly" in ${path}`;
  }
}
