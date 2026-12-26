import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";

import { takeLock } from "../auto/schedule.js";
import { replaceFile } from "../files.js";
import { configDir, readConfig, type Config } from "./config.js";

// The log folders that this computer has synced for an account. Each later sync reads all of them, also
// one that was away for a while. The value is the end of the last upload after which all usage of the
// folder had been sent, or null when this is not sure.
export type SyncedFolders = Map<string, string | null>;

const fileSchema = z.object({ folders: z.record(z.string(), z.string().nullable()), userId: z.string().optional() });

// Not in config.json: versions before 0.6.2 drop what they do not know when they save that file.
const foldersFile = () => join(configDir(), "log-folders.json");

const isSignedIn = async ({ token }: Config) => (await readConfig())?.token === token;

// Empty for another account and for a run with its own token. A broken file counts as empty too: at
// worst, each folder has to be synced once more.
export async function readSyncedFolders(config: Config): Promise<SyncedFolders> {
  try {
    const { folders, userId } = fileSchema.parse(JSON.parse(await readFile(foldersFile(), "utf8")));
    if (userId === config.userId && await isSignedIn(config)) return new Map(Object.entries(folders));
  } catch {
    // Counts as empty, see above.
  }
  return new Map();
}

// Changes only these folders in the list, because another sync can have added one in the meantime. An
// unlink or a new sign-in in that time wins, as in saveProgress.
export async function saveSyncedFolders(config: Config, folders: SyncedFolders): Promise<void> {
  await mkdir(configDir(), { recursive: true, mode: 0o700 });
  // One save takes a few milliseconds. A lock that stays for a second is left from a crash.
  const lock = join(configDir(), "log-folders.lock");
  for (let tries = 0; tries < 100 && !takeLock(lock); tries += 1) await wait(10);
  try {
    if (!await isSignedIn(config)) return;
    const all = Object.fromEntries([...await readSyncedFolders(config), ...folders]);
    await replaceFile(foldersFile(), `${JSON.stringify({ folders: all, userId: config.userId }, null, 2)}\n`, 0o600);
  } finally {
    await rm(lock, { force: true });
  }
}

export async function deleteSyncedFolders(): Promise<void> {
  await rm(foldersFile(), { force: true });
}
