import { mkdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { z } from "zod";

import { replaceFile } from "../files.js";

const configSchema = z.object({
  // Older versions saved the address without www. Today it only redirects, and a redirect to
  // another host drops the token.
  apiBase: z.string().url().transform((base) =>
    base.replace(/\/$/, "").replace(/^https:\/\/claudeusage\.com$/, "https://www.claudeusage.com")),
  consentAcceptedAt: z.string().optional(),
  // The log folders that were searched for the price detail of uploads from before version 0.5.0.
  detailSearchedIn: z.array(z.string()).optional(),
  lastSyncAt: z.string().optional(),
  lastSyncMessageId: z.string().optional(),
  // When the server last accepted an upload. lastSyncAt is the time of the newest uploaded message.
  lastUploadAt: z.string().optional(),
  localMachineId: z.string().optional(),
  token: z.string().regex(/^cu_live_[a-f0-9]{48}$/),
  // Identity of the account this token belongs to. Optional so configs written
  // by older CLI versions (which never stored it) still parse; it is populated
  // the next time the user authorizes.
  userId: z.string().optional(),
  username: z.string().optional(),
});

export type Config = z.infer<typeof configSchema>;

export function configDir(): string {
  return resolve(process.env.CLAUDEUSAGE_CONFIG_DIR ?? homedir(), ".claudeusage");
}

export function configFile(): string {
  return resolve(configDir(), "config.json");
}

export class ConfigUnreadable extends Error {
  constructor(cause: unknown) {
    super(`Cannot read ${configFile()}. Run npx claudeusage-sync unlink, then sync again.`, { cause });
    this.name = "ConfigUnreadable";
  }
}

// null means that this computer is not linked. A file that exists but cannot be used is an error:
// treating it as "not linked" would start a new sign-in and drop the saved checkpoint.
export async function readConfig(): Promise<Config | null> {
  try {
    return configSchema.parse(JSON.parse(await readFile(configFile(), "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new ConfigUnreadable(error);
  }
}

export async function writeConfig(config: Config): Promise<void> {
  await mkdir(configDir(), { recursive: true, mode: 0o700 });
  await replaceFile(configFile(), `${JSON.stringify(config, null, 2)}\n`, 0o600);
}

// Saves how far a sync came. A sync can take half a minute, and an unlink or a new sign-in in that
// time wins: writing this config over it would bring the old token back.
export async function saveProgress(config: Config): Promise<void> {
  if ((await readConfig())?.token === config.token) await writeConfig(config);
}

export async function deleteConfig(): Promise<void> {
  await rm(configFile(), { force: true });
}
