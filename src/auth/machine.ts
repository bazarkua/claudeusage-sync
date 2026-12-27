import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { resolve } from "node:path";

import { configDir } from "./config.js";

export type SupportedOs = "darwin" | "linux" | "win32";

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

// An empty file counts as missing. Versions before 0.6.3 could leave one on a full disk.
function readLocalFile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8").trim() || undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

// Only a one-way digest of the platform identity is stored locally. null means
// the lookup failed, e.g. a missing or blocked system tool. One lookup per run
// keeps every check in it consistent.
let ownerLookup: { owner: string | undefined | null } | undefined;
function machineOwner(): string | undefined | null {
  ownerLookup ??= { owner: lookupOwner() };
  return ownerLookup.owner;
}

function lookupOwner(): string | undefined | null {
  let id: string | undefined;
  try {
    id = platformIdentity();
  } catch {
    return null;
  }
  if (!id || id === "uninitialized" || /^0+$/.test(id.replaceAll("-", ""))) return;
  return sha256("owner:" + id + ":" + userInfo().username);
}

function platformIdentity(): string | undefined {
  let id: string | undefined;
  if (process.platform === "darwin") {
    id = execFileSync("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], {
      encoding: "utf8",
    }).match(/"IOPlatformUUID" = "([^"]+)"/)?.[1];
  } else if (process.platform === "win32") {
    id = execFileSync("reg.exe", ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"], {
      encoding: "utf8",
      // A background upload has no window. Without this, Windows opens one for reg.exe.
      windowsHide: true,
    }).match(/MachineGuid\s+REG_SZ\s+(\S+)/)?.[1];
  } else {
    for (const file of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
      const candidate = readLocalFile(file);
      if (candidate && /^[a-f0-9]{32}$/i.test(candidate) && !/^0+$/.test(candidate)) {
        id = candidate;
        break;
      }
    }
  }
  return id;
}

export function hasMachineOwner(): boolean {
  return Boolean(readLocalFile(resolve(configDir(), "machine-owner")));
}

export function legacyMachineId() {
  return sha256(`${hostname()}:${userInfo().username || "unknown"}`);
}

export function systemMachineId() {
  return sha256(`sync:${machineOwner() ?? legacyMachineId()}:${userInfo().username || "unknown"}`);
}

// The owner file binds the saved id to this computer, so neither file can be
// copied from another computer on its own.
function writeMachineFiles(id: string, current: string) {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const files = Object.entries({ "machine-id": id, "machine-owner": sha256(`${current}:${id}`) })
    .map(([name, text]) => {
      const path = resolve(configDir(), name);
      return { path, temporary: `${path}.${process.pid}.tmp`, text: text + "\n" };
    });
  try {
    // Both texts are on the disk before one of them gets its name. A full disk that leaves only a part
    // would look like a folder from another computer.
    for (const { temporary, text } of files) writeFileSync(temporary, text, { mode: 0o600 });
    for (const { path, temporary, text } of files) {
      try {
        renameSync(temporary, path);
      } catch {
        // Windows refuses it while a virus scanner reads the file. One file without the other would look
        // like a folder from another computer too.
        writeFileSync(path, text, { mode: 0o600 });
      }
    }
  } finally {
    for (const { temporary } of files) rmSync(temporary, { force: true });
  }
}

const otherComputer = () => new Error("This sync folder belongs to another computer. If you moved your files to this one, " +
  `delete ${configDir()} and run npx claudeusage-sync again. If both computers share this folder, set another ` +
  "CLAUDEUSAGE_CONFIG_DIR on this one.");

export function getMachineId(persist = true, useLegacy = false): string {
  const stored = readLocalFile(resolve(configDir(), "machine-id"));
  const owner = readLocalFile(resolve(configDir(), "machine-owner"));
  const legacy = legacyMachineId();
  const platform = machineOwner();
  if (stored !== undefined && !/^[a-f0-9]{64}$/.test(stored)) {
    throw otherComputer();
  }
  // A failed lookup can neither check nor bind the owner, so this run keeps the
  // saved id, or the hostname id as 0.4.3 did, and writes nothing.
  if (platform === null) return stored ?? legacy;
  const current = platform ?? legacy;
  const systemId = sha256(`sync:${current}:${userInfo().username || "unknown"}`);
  // Setup writes the id first. A lone id is safe only if no other computer can
  // produce it: the hostname id can collide, the platform-derived id cannot.
  if ((owner === undefined && stored !== undefined && stored !== systemId) ||
      (owner !== undefined && (stored === undefined || owner !== sha256(`${current}:${stored}`)))) {
    throw otherComputer();
  }
  const id = stored ?? (useLegacy ? legacy : systemId);
  if (persist && owner === undefined) writeMachineFiles(id, current);
  return id;
}

// Keeps the id an upload was accepted under, which may be this computer's other
// id. Returns undefined when a failed lookup leaves nothing pinned.
export function pinMachineId(id: string): string | undefined {
  const platform = machineOwner();
  if (platform === null) return;
  if (getMachineId() !== id) writeMachineFiles(id, platform ?? legacyMachineId());
  return id;
}

export function computeHostnameHash(): string {
  return sha256(hostname());
}

export function detectOs(): SupportedOs {
  if (
    process.platform === "darwin" ||
    process.platform === "linux" ||
    process.platform === "win32"
  ) {
    return process.platform;
  }

  return "linux";
}
