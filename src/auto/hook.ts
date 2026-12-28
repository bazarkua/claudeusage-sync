// Claude Code starts this file when a session begins or ends (src/auto/claude-settings.ts writes
// the command). It only decides whether an upload is due and starts it as a separate process, so
// the session never waits. It prints nothing. For its syntax, see the top of schedule.ts.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { isDue, isLocked, MIN_NODE_MAJOR, type AutoState, type HookEvent } from "./schedule.js";

function readState(folder: string): AutoState {
  try {
    return JSON.parse(readFileSync(join(folder, "auto.json"), "utf8"));
  } catch {
    return {};
  }
}

// Node starts as: node -e "<import the first argument>" <address of this file> <event>
// import.meta.url would name the real place of a linked folder, not the folder of the member.
const [, address, event] = process.argv;
const autoFolder = dirname(fileURLToPath(address));
const folder = join(autoFolder, "..", "..", "..");
const state = readState(folder);
const node = Number(process.versions.node.split(".")[0]) >= MIN_NODE_MAJOR ? process.execPath : state.node;

if (node && isDue(state, event as HookEvent, Date.now()) && !isLocked(join(folder, "auto.lock"))) {
  spawn(node, [join(autoFolder, "run.js"), event], {
    // The session's folder would stay in use on Windows while the upload runs.
    cwd: folder,
    detached: true,
    env: {
      ...process.env,
      CLAUDEUSAGE_CONFIG_DIR: dirname(folder),
      ...(state.claudeDir ? { CLAUDE_CONFIG_DIR: state.claudeDir } : {}),
    },
    stdio: "ignore",
    windowsHide: true,
  })
    // The saved Node may be gone. Then the next session tries again.
    .on("error", () => {})
    .unref();
}
