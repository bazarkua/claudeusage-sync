import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { access, readFile, readdir, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { writeConfig } from "../dist/auth/config.js";
import { getMachineId, legacyMachineId } from "../dist/auth/machine.js";
import { runSync } from "../dist/commands/sync.js";

async function home(t) {
  const root = await mkdtemp(join(tmpdir(), "sync-home-"));
  // The home folder too: a sync can look for the last upload in the usual log folder.
  for (const name of ["CLAUDEUSAGE_CONFIG_DIR", "CLAUDE_CONFIG_DIR", "HOME", "USERPROFILE"]) process.env[name] = root;
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "projects", "demo"), { recursive: true });
  return join(root, ".claudeusage");
}

test("a machine file copied from another computer cannot silently reuse its window", async t => {
  const dir = await home(t);
  getMachineId();
  assert.match((await readFile(join(dir, "machine-owner"), "utf8")).trim(), /^[a-f0-9]{64}$/);
  await writeFile(join(dir, "machine-owner"), "0".repeat(64));
  assert.throws(() => getMachineId(), ({ message }) => /another computer/.test(message) && message.includes(`delete ${dir} and`));
});

test("a full disk leaves no half machine file, and an empty one from an older version counts as missing",
  { skip: process.platform === "win32" }, async t => {
    const dir = await home(t);
    const code = `import(${JSON.stringify(new URL("../dist/auth/machine.js", import.meta.url).href)}).then(({ getMachineId }) => getMachineId())`;
    // With this limit a file can be made, but nothing can be written into it.
    const { status, stderr } = spawnSync("/bin/sh", ["-c", 'ulimit -f 0; exec "$0" -e "$1"', process.execPath, code], { encoding: "utf8" });
    assert.notEqual(status, 0, stderr);
    assert.deepEqual(await readdir(dir), []);
    await writeFile(join(dir, "machine-id"), "");
    const id = getMachineId();
    assert.equal((await readFile(join(dir, "machine-id"), "utf8")).trim(), id);
  });

// A member of 0.4.3 keeps the id of the hostname. Without its owner file it looks like another computer.
for (const refused of [1, 2]) {
  test(`both machine files are there when Windows refuses rename ${refused}`, async t => {
    const dir = await home(t);
    const original = fs.renameSync;
    let count = 0;
    const mock = t.mock.method(fs, "renameSync", (from, to) => {
      if (++count === refused) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      original(from, to);
    });
    syncBuiltinESMExports();
    try {
      assert.equal(getMachineId(true, true), legacyMachineId());
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(getMachineId(), legacyMachineId());
    assert.deepEqual((await readdir(dir)).sort(), ["machine-id", "machine-owner"]);
  });
}

test("preview and token runs leave no machine file", async t => {
  const dir = await home(t);
  await writeFile(join(process.env.CLAUDE_CONFIG_DIR, "projects", "demo", "a.jsonl"),
    JSON.stringify({ model: "claude-sonnet-4-6", ...row(1) }));
  await runSync({ dryRun: true });
  await assert.rejects(access(join(dir, "machine-id")), { code: "ENOENT" });
  process.env.CLAUDEUSAGE_API = "http://127.0.0.1:1";
  await assert.rejects(runSync({ token: "cu_live_" + randomBytes(24).toString("hex") }), /fetch failed/);
  await assert.rejects(access(join(dir, "machine-id")), { code: "ENOENT" });
});

for (const options of [{ full: true }, { since: "2026-11-01" }]) {
  test(JSON.stringify(options) + " respects a checkpoint even when the server has no machine window", async t => {
    await home(t);
    const timestamp = "2026-12-01T15:00:00.000Z";
    const row = { timestamp, messageId: "first", model: "claude-sonnet-4-6", usage: { input_tokens: 3 } };
    await writeFile(join(process.env.CLAUDE_CONFIG_DIR, "projects", "demo", "a.jsonl"), JSON.stringify(row));
    const methods = [];
    const server = createServer((request, response) => {
      methods.push(request.method);
      response.end(JSON.stringify({ hasData: true, machineWindowEnd: null, accountWindowEnd: timestamp }));
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const apiBase = process.env.CLAUDEUSAGE_API = "http://127.0.0.1:" + server.address().port;
    const token = "cu_live_" + randomBytes(24).toString("hex");
    await writeConfig({ apiBase, token, lastSyncAt: timestamp });
    await runSync(options);
    await assert.rejects(runSync({ ...options, token }), /already counted/);
    assert.equal(methods.includes("POST"), false);
  });
}

async function syncFixture(t, rows, checkpoint, conflict = false, window = rows[0].timestamp, windowKey, accountHasData = window !== null) {
  const dir = await home(t);
  const posts = [];
  const server = createServer(async (request, response) => {
    if (request.method === "GET") {
      if (posts.length && conflict?.end) {
        response.end(JSON.stringify({ hasData: true, machineWindowEnd: conflict.end, machineWindowKey: conflict.key,
          accountWindowEnd: conflict.end, machineBatchId: "c".repeat(64) }));
        return;
      }
      response.end(JSON.stringify({ hasData: accountHasData, machineBatchId: window ? "e".repeat(64) : null, machineWindowEnd: window, machineWindowKey: windowKey,
        accountWindowEnd: checkpoint ?? null }));
      return;
    }
    let body = "";
    for await (const chunk of request) body += chunk;
    posts.push(JSON.parse(body));
    if (conflict && posts.length === 1) {
      response.writeHead(409);
      response.end(JSON.stringify({ error: "ingest_overlap", lastAcceptedWindowEnd: conflict.end ?? rows[0].timestamp }));
      return;
    }
    response.end(JSON.stringify({ accepted: true, messageCount: 1, newRecords: 1,
      updatedAt: checkpoint, userId: "test" }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const apiBase = process.env.CLAUDEUSAGE_API = "http://127.0.0.1:" + server.address().port;
  const token = "cu_live_" + randomBytes(24).toString("hex");
  await writeFile(join(process.env.CLAUDE_CONFIG_DIR, "projects", "demo", "test.jsonl"),
    rows.map(row => JSON.stringify({ model: "claude-sonnet-4-6", ...row })).join("\n"));
  await writeConfig({ apiBase, token, lastSyncAt: checkpoint });
  return { dir, posts, token };
}

const row = (day, messageId = String(day), output = 1) => ({
  messageId, timestamp: new Date(2026, 11, day, 12).toISOString(), stop_reason: "end_turn",
  usage: { input_tokens: 10, output_tokens: output },
});

test("--since keeps prior context for a streaming continuation", async t => {
  const { posts } = await syncFixture(t, [row(1, "a"), row(2, "a", 100)], row(1).timestamp);
  await runSync({ since: "2026-12-02" });
  const model = posts[0].dailyBuckets[0].perModel["claude-sonnet-4-6"];
  assert.deepEqual([model.inputTokens, model.outputTokens, model.messageCount], [0, 99, 0]);
});

test("--since cannot advance over an unsent day", async t => {
  const { posts } = await syncFixture(t, [row(1), row(2), row(3)], row(1).timestamp);
  await assert.rejects(runSync({ since: "2026-12-03" }), /unsent/);
  assert.equal(posts.length, 0);
});

test("a record from the future is left out and the rest still uploads", async t => {
  const future = { ...row(9), timestamp: new Date(Date.now() + 30 * 86_400_000).toISOString() };
  // The first upload conflicts, so the retry must leave the record out as well.
  const { posts, dir } = await syncFixture(t, [row(1), row(2), row(3), future], row(1).timestamp, { end: row(2).timestamp });
  const log = t.mock.method(console, "log", () => {});
  await runSync({});
  assert.deepEqual(posts.map(p => [p.windowStart, p.windowEnd]),
    [[row(2).timestamp, row(3).timestamp], [row(3).timestamp, row(3).timestamp]]);
  assert.equal(JSON.parse(await readFile(join(dir, "config.json"), "utf8")).lastSyncAt, row(3).timestamp);
  const lines = log.mock.calls.map(call => String(call.arguments[0])).filter(line => line.includes("future"));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /skipped 1 record dated in the future/);
});

test("a stale overlap retry never sends counted rows", async t => {
  const { posts } = await syncFixture(t, [row(1), row(2), row(3)], row(2).timestamp, true);
  await runSync({ full: true });
  assert.deepEqual(posts.map(p => p.windowStart), [row(3).timestamp, row(3).timestamp]);
});

test("a successful --token upload leaves the entire config folder untouched", async t => {
  const { dir, token, posts } = await syncFixture(t, [row(1), row(2)], row(1).timestamp);
  const before = await readFile(join(dir, "config.json"), "utf8");
  await runSync({ token });
  assert.equal(posts.length, 1);
  assert.deepEqual(await readdir(dir), ["config.json"]);
  assert.equal((await readFile(join(dir, "config.json"), "utf8")) === before, true);
});

test("overlap retry remembers newer server coverage and streaming context", async t => {
  const { posts } = await syncFixture(t, [row(1), row(2,"a"), row(3,"a",100)],
    row(1).timestamp, true, row(2).timestamp);
  await runSync({ since: "2026-12-03" });
  assert.deepEqual(posts.map(p => p.dailyBuckets[0].perModel["claude-sonnet-4-6"].outputTokens), [99,99]);
});

test("an overlap after an empty account restore keeps the remaining days", async t => {
  const { posts } = await syncFixture(t, [row(1), row(2), row(3)], row(3).timestamp, true, null);
  await runSync({ full: true });
  assert.deepEqual(posts.map(p => p.windowStart), [row(1).timestamp, row(2).timestamp]);
});

test("token and regular sync agree before the first identity file is written", async t => {
  await syncFixture(t, [row(1)], row(1).timestamp);
  assert.equal(getMachineId(false), getMachineId());
});

test("interrupted setup can recover the same machine id", async t => {
  const dir = await home(t);
  const first = getMachineId();
  await rm(join(dir, "machine-owner"));
  assert.equal(getMachineId(), first);
});

test("equivalent server timestamps close the same upload window", async t => {
  const { posts } = await syncFixture(t, [row(1), row(2)], row(1).timestamp, false,
    row(2).timestamp.replace(".000Z", "+00:00"));
  await runSync({ full: true });
  assert.equal(posts.length, 0);
});

test("a legacy checkpoint missing from local history cannot silently hide older messages", async t => {
  const { posts } = await syncFixture(t, [row(1), row(3)], row(2).timestamp);
  await assert.rejects(runSync({}), /match the saved sync checkpoint/);
  assert.equal(posts.length, 0);
});

test("explicit token honors a newer matching saved checkpoint", async t => {
  const { posts, token } = await syncFixture(t, [row(1), row(2), row(3)], row(3).timestamp);
  await runSync({ token, full: true });
  assert.equal(posts.length, 0);
});

test("legacy checkpoint comparisons use the instant", async t => {
  const { posts } = await syncFixture(t, [row(1), row(2), row(3)], row(2).timestamp.replace(".000Z", "+00:00"));
  await runSync({});
  assert.deepEqual(posts.map(p => p.windowStart), [row(3).timestamp]);
});

for (const [rows, reason] of [[[], /No Claude Code usage/], [[row(3)], /match the saved sync checkpoint/]]) {
  test("a legacy folder whose checkpoint only another computer's id holds stays unclaimed (" + rows.length + " rows)", async t => {
    const { posts, dir } = await machinesFixture(t, rows, { lastSyncAt: row(2).timestamp },
      { ["f".repeat(64)]: { end: row(2).timestamp, key: null } });
    await assert.rejects(runSync({}), reason);
    await assert.rejects(access(join(dir, "machine-owner")), { code: "ENOENT" });
    assert.equal(posts.length, 0);
  });
}

test("creating a config cannot change the machine id used by a token", async t => {
  await home(t);
  const id = getMachineId(false);
  await writeConfig({ apiBase: "http://localhost", token: "cu_live_" + randomBytes(24).toString("hex") });
  assert.equal(getMachineId(), id);
});

test("an ordinary sync checks for a previous upload with no local response", async t => {
  const { posts } = await syncFixture(t, [row(1), row(2), row(3)], row(1).timestamp, false, row(2).timestamp);
  getMachineId();
  await runSync({});
  assert.deepEqual(posts.map(p => p.windowStart), [row(3).timestamp]);
});

test("a server receipt at the checkpoint can include another message at the same instant", async t => {
  const { createHash } = await import("node:crypto");
  const { token, dir, posts } = await syncFixture(t, [row(1,"a"), row(1,"b"), row(2)], row(1).timestamp,
    false, row(1).timestamp, createHash("sha256").update("b:").digest("hex"));
  const config = JSON.parse(await readFile(join(dir, "config.json"), "utf8"));
  await writeConfig({ ...config, lastSyncMessageId: "a:" });
  await runSync({ token, full: true });
  assert.deepEqual(posts.map(p => p.windowStart), [row(2).timestamp]);
});

test("regular sync learns the old hostname id on upgrade", async t => {
  await syncFixture(t, [row(1)], row(1).timestamp);
  await runSync({});
  assert.equal(getMachineId(), legacyMachineId());
});

test("an older receipt without a key closes the full instant after a lost response", async t => {
  const { posts, dir } = await syncFixture(t, [row(1,"a"), row(1,"b"), row(2)], row(1).timestamp);
  const config = JSON.parse(await readFile(join(dir, "config.json"), "utf8"));
  await writeConfig({ ...config, lastSyncMessageId: "a:" });
  await runSync({ full: true });
  assert.deepEqual(posts.map(p => p.windowStart), [row(2).timestamp]);
});

test("a newer accepted key preserves the unsubmitted message at the same time", async t => {
  const { createHash } = await import("node:crypto");
  const { posts } = await syncFixture(t, [row(1), row(2), row(3,"a"), row(3,"b"), row(4)], row(1).timestamp,
    { end: row(3).timestamp, key: createHash("sha256").update("a:").digest("hex") });
  await runSync({});
  assert.deepEqual(posts.map(p => p.windowStart), [row(2).timestamp, row(3).timestamp]);
  assert.equal(posts[1].previousBatchId, "c".repeat(64));
  assert.equal(posts[1].dailyBuckets[0].perModel["claude-sonnet-4-6"].messageCount, 1);
});

for (const options of [{ full: true }, { since: "2026-11-30" }]) {
  test(JSON.stringify(options) + " cannot move the saved message key backwards", async t => {
    const { hashWatermark } = await import("../dist/aggregate/payload.js");
    const { dir, posts } = await syncFixture(t, [row(1, "a"), row(1, "b"), row(2)], row(1).timestamp,
      false, row(1).timestamp, hashWatermark("a:"));
    const config = JSON.parse(await readFile(join(dir, "config.json"), "utf8"));
    await writeConfig({ ...config, lastSyncMessageId: "b:" });
    await runSync(options);
    assert.deepEqual(posts.map(p => p.windowStart), [row(2).timestamp]);
  });
}

test("a machine id swapped into an existing link cannot move its checkpoint", async t => {
  const { dir, posts } = await syncFixture(t, [row(1), row(2)], row(1).timestamp);
  await runSync({});
  await writeFile(join(dir, "machine-id"), "d".repeat(64));
  await assert.rejects(runSync({}), /machine ID|another computer/);
  assert.equal(posts.length, 1);
});

for (const options of [{ full: true }, { since: "2026-12-01" }]) {
  test(JSON.stringify(options) + " rejects history without coverage or checkpoint", async t => {
    const { posts } = await syncFixture(t, [row(1),row(2)], undefined, false, null, undefined, true);
    await assert.rejects(runSync(options), /already counted/);
    assert.equal(posts.length, 0);
  });
}

test("uploads acknowledge the last receipt and hash the final message key", async t => {
  const { hashWatermark } = await import("../dist/aggregate/payload.js");
  const { posts } = await syncFixture(t, [row(1), row(2)], row(1).timestamp);
  await runSync({});
  assert.equal(posts[0].previousBatchId, "e".repeat(64));
  assert.equal(posts[0].windowEndKey, hashWatermark("2:"));
});

test("a machine id copied over this computer's file is refused before the first sync", async t => {
  const dir = await home(t);
  getMachineId();
  await writeFile(join(dir, "machine-id"), "f".repeat(64) + "\n");
  assert.throws(() => getMachineId(), /another computer/);
});

// Answers coverage per machine id, as the server does.
async function machinesFixture(t, rows, config, windows, overlapAt) {
  const dir = await home(t);
  const posts = [];
  const server = createServer(async (request, response) => {
    if (request.method === "GET") {
      const window = windows[new URL(request.url, "http://x").searchParams.get("machineId")];
      response.end(JSON.stringify({ hasData: true, accountWindowEnd: null, machineBatchId: window ? "e".repeat(64) : null,
        machineWindowEnd: window?.end ?? null, machineWindowKey: window?.key ?? null }));
      return;
    }
    let body = "";
    for await (const chunk of request) body += chunk;
    posts.push(JSON.parse(body));
    if (overlapAt && posts.length === 1) {
      response.writeHead(409);
      response.end(JSON.stringify({ error: "ingest_overlap", lastAcceptedWindowEnd: overlapAt }));
      return;
    }
    response.end(JSON.stringify({ accepted: true, messageCount: 1, newRecords: 1,
      updatedAt: new Date().toISOString(), userId: "test" }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const apiBase = process.env.CLAUDEUSAGE_API = "http://127.0.0.1:" + server.address().port;
  const token = "cu_live_" + randomBytes(24).toString("hex");
  await writeFile(join(process.env.CLAUDE_CONFIG_DIR, "projects", "demo", "test.jsonl"),
    rows.map(row => JSON.stringify({ model: "claude-sonnet-4-6", ...row })).join("\n"));
  await writeConfig({ apiBase, token, ...config });
  return { dir, posts, token };
}

test("a later window under the other machine id is not uploaded again", async t => {
  const { hashWatermark } = await import("../dist/aggregate/payload.js");
  const { systemMachineId } = await import("../dist/auth/machine.js");
  const { posts, token } = await machinesFixture(t, [row(1), row(2)], {}, {
    [systemMachineId()]: { end: row(1).timestamp, key: hashWatermark("1:") },
    [legacyMachineId()]: { end: row(2).timestamp, key: hashWatermark("2:") },
  });
  await runSync({ token, full: true });
  assert.equal(posts.length, 0);
});

test("an upload under the other machine id keeps that id after a rename", async t => {
  const { hashWatermark } = await import("../dist/aggregate/payload.js");
  const legacy = legacyMachineId();
  const { dir, posts } = await machinesFixture(t, [row(1), row(2)], { lastSyncAt: row(1).timestamp },
    { [legacy]: { end: row(1).timestamp, key: hashWatermark("1:") } });
  getMachineId();
  await runSync({});
  assert.equal(posts[0].machineId, legacy);
  assert.equal((await readFile(join(dir, "machine-id"), "utf8")).trim(), legacy);
});

test("a saved message key confirmed by the server still opens its instant", async t => {
  const { hashWatermark } = await import("../dist/aggregate/payload.js");
  const at = row(1).timestamp;
  const { posts } = await machinesFixture(t, [{ ...row(1, "b"), timestamp: at }],
    { lastSyncAt: at, lastSyncMessageId: "a:" }, { [legacyMachineId()]: { end: at, key: hashWatermark("a:") } });
  getMachineId(true, true);
  await runSync({});
  assert.equal(posts.length, 1);
});

const at = (hour, messageId) => ({ messageId, timestamp: new Date(2026, 11, 1, hour).toISOString(),
  usage: { input_tokens: 10, output_tokens: 1 } });
const sent = posts => posts.flatMap(p => p.dailyBuckets.flatMap(d => Object.values(d.perModel)))
  .reduce((total, model) => total + model.messageCount, 0);

test("equal times under two machine ids continue after the later message key", async t => {
  const { hashWatermark } = await import("../dist/aggregate/payload.js");
  const { systemMachineId } = await import("../dist/auth/machine.js");
  const T = at(12).timestamp;
  const { posts } = await machinesFixture(t, [at(12, "a"), at(12, "b"), at(12, "c")], {}, {
    [systemMachineId()]: { end: T, key: hashWatermark("a:") },
    [legacyMachineId()]: { end: T, key: hashWatermark("b:") },
  });
  await runSync({ full: true });
  assert.equal(sent(posts), 1);
});

test("nothing pending locally still checks the other machine id", async t => {
  const { hashWatermark } = await import("../dist/aggregate/payload.js");
  const { systemMachineId } = await import("../dist/auth/machine.js");
  const { posts } = await machinesFixture(t, [at(12, "a"), at(12, "b")], { lastSyncAt: at(12).timestamp }, {
    [systemMachineId()]: { end: at(12).timestamp, key: hashWatermark("a:") },
    [legacyMachineId()]: { end: at(13).timestamp, key: null },
  });
  getMachineId();
  await runSync({ full: true }).catch(() => {});
  assert.equal(posts.length, 0);
});

test("a saved id from an earlier hostname still sees the system id's later window", async t => {
  const { hashWatermark } = await import("../dist/aggregate/payload.js");
  const { pinMachineId, systemMachineId } = await import("../dist/auth/machine.js");
  const earlier = "e".repeat(64);
  const { posts } = await machinesFixture(t, [row(1), row(2), row(3), row(4)], { lastSyncAt: row(1).timestamp }, {
    [earlier]: { end: row(1).timestamp, key: hashWatermark("1:") },
    [systemMachineId()]: { end: row(3).timestamp, key: hashWatermark("3:") },
  });
  pinMachineId(earlier);
  await runSync({ full: true });
  assert.equal(sent(posts), 1);
  assert.equal(posts[0].windowStart, row(4).timestamp);
});

test("a machine id file without its owner file is refused", async t => {
  const dir = await home(t);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "machine-id"), legacyMachineId() + "\n");
  assert.throws(() => getMachineId(), /another computer/);
});

test("a saved key confirmed only under the other machine id still opens its instant", async t => {
  const { hashWatermark } = await import("../dist/aggregate/payload.js");
  const T = at(12).timestamp;
  const { posts } = await machinesFixture(t, [at(12, "b")], { lastSyncAt: T, lastSyncMessageId: "a:" },
    { [legacyMachineId()]: { end: T, key: hashWatermark("a:") } });
  getMachineId();
  await runSync({});
  assert.equal(sent(posts), 1);
});

test("an upgrade accepts a saved message key the server confirms after its transcript is gone", async t => {
  const { hashWatermark } = await import("../dist/aggregate/payload.js");
  const T = at(12).timestamp;
  // A config from an older CLI: a checkpoint, no identity files.
  const { posts } = await machinesFixture(t, [at(12, "b")], { lastSyncAt: T, lastSyncMessageId: "a:" },
    { [legacyMachineId()]: { end: T, key: hashWatermark("a:") } });
  await runSync({});
  assert.equal(sent(posts), 1);
});

test("an older window without its transcript does not stop the latest window", async t => {
  const { hashWatermark } = await import("../dist/aggregate/payload.js");
  const { legacyMachineId, pinMachineId, systemMachineId } = await import("../dist/auth/machine.js");
  const earlier = "e".repeat(64);
  const { posts } = await machinesFixture(t, [row(1), row(3), row(4)], { lastSyncAt: row(1).timestamp }, {
    [earlier]: { end: row(1).timestamp, key: hashWatermark("1:") },
    [systemMachineId()]: { end: row(2).timestamp, key: hashWatermark("2:") },
    [legacyMachineId()]: { end: row(3).timestamp, key: hashWatermark("3:") },
  });
  pinMachineId(earlier);
  await runSync({ full: true });
  assert.equal(sent(posts), 1);
  assert.equal(posts[0].machineId, legacyMachineId());
  assert.equal(posts[0].windowStart, row(4).timestamp);
});

test("the local checkpoint does not hide which machine id holds the latest receipt", async t => {
  const { hashWatermark } = await import("../dist/aggregate/payload.js");
  const { legacyMachineId, pinMachineId, systemMachineId } = await import("../dist/auth/machine.js");
  const T = at(12).timestamp;
  const { posts } = await machinesFixture(t, [at(12, "a"), at(12, "b"), at(12, "c")],
    { lastSyncAt: T, lastSyncMessageId: "b:" }, {
      [systemMachineId()]: { end: T, key: hashWatermark("a:") },
      [legacyMachineId()]: { end: T, key: hashWatermark("b:") },
    });
  pinMachineId(systemMachineId());
  await runSync({});
  assert.equal(sent(posts), 1);
  assert.equal(posts[0].machineId, legacyMachineId());
});

test("a new sign-in confirms an older checkpoint under any of this computer's ids", async t => {
  const { checkpointStatus } = await import("../dist/commands/sync.js");
  const { systemMachineId } = await import("../dist/auth/machine.js");
  const T = row(2).timestamp;
  const { token } = await machinesFixture(t, [row(2)], { lastSyncAt: T }, {
    [systemMachineId()]: { end: T, key: null },
  });
  assert.equal(await checkpointStatus(process.env.CLAUDEUSAGE_API, token, { lastSyncAt: T }), "reached");
  assert.equal(await checkpointStatus(process.env.CLAUDEUSAGE_API, token, { lastSyncAt: row(1).timestamp }), "later");
  assert.equal(await checkpointStatus(process.env.CLAUDEUSAGE_API, token, { lastSyncAt: row(3).timestamp }), "unconfirmed");
});

async function closedInstantFixture(t, later, overlapAt) {
  const { hashWatermark } = await import("../dist/aggregate/payload.js");
  const { pinMachineId, systemMachineId } = await import("../dist/auth/machine.js");
  const earlier = "e".repeat(64);
  const T = at(12).timestamp;
  const fixture = await machinesFixture(t, [at(11, "x"), at(12, "b"), at(12, "c"), ...later],
    { lastSyncAt: at(11).timestamp }, {
      [earlier]: { end: T, key: hashWatermark("d:") },
      [systemMachineId()]: { end: T, key: hashWatermark("b:") },
    }, overlapAt);
  pinMachineId(earlier);
  return fixture;
}

test("an instant closed by an unnamed receipt stays closed on the next sync", async t => {
  const { posts } = await closedInstantFixture(t, []);
  await runSync({});
  await runSync({});
  assert.equal(posts.length, 0);
});

test("an overlap retry keeps an instant closed by an unnamed receipt", async t => {
  const { posts } = await closedInstantFixture(t, [at(13, "n")], at(12).timestamp);
  await runSync({});
  assert.equal(posts.length, 2);
  assert.equal(sent([posts[1]]), 1);
  assert.equal(posts[1].windowStart, at(13).timestamp);
});

test("a checkpoint matches a keyed receipt only by its key", async t => {
  const { checkpointStatus } = await import("../dist/commands/sync.js");
  const { hashWatermark } = await import("../dist/aggregate/payload.js");
  const { systemMachineId } = await import("../dist/auth/machine.js");
  const T = row(2).timestamp;
  const { token } = await machinesFixture(t, [], { lastSyncAt: T }, {
    [systemMachineId()]: { end: T, key: hashWatermark("b:") },
  });
  const status = cursor => checkpointStatus(process.env.CLAUDEUSAGE_API, token, cursor);
  assert.equal(await status({ lastSyncAt: T, lastSyncMessageId: "b:" }), "reached");
  assert.equal(await status({ lastSyncAt: T, lastSyncMessageId: "z:" }), "unconfirmed");
  assert.equal(await status({ lastSyncAt: T }), "unconfirmed");
});

test("a new sign-in keeps an older checkpoint only when the account holds it", async () => {
  const { replacementConfig } = await import("../dist/commands/sync.js");
  const previous = { apiBase: "http://x", token: "cu_live_" + "0".repeat(48), lastSyncAt: row(2).timestamp, lastSyncMessageId: "a:" };
  const device = { token: "cu_live_" + "1".repeat(48), userId: "u2", username: null };
  assert.deepEqual(replacementConfig("http://x", device, previous, "reached"),
    { ...previous, apiBase: "http://x", token: device.token, userId: "u2", username: undefined });
  assert.equal(replacementConfig("http://x", device, previous, "empty").lastSyncAt, undefined);
  assert.equal(replacementConfig("http://x", device, { ...previous, userId: "u1" }, "reached").lastSyncAt, undefined);
});

test("a copied legacy folder is refused even when this computer has a later window", async t => {
  const { hashWatermark } = await import("../dist/aggregate/payload.js");
  const { systemMachineId } = await import("../dist/auth/machine.js");
  const { posts } = await machinesFixture(t, [row(3), row(4)], { lastSyncAt: row(2).timestamp }, {
    ["a".repeat(64)]: { end: row(2).timestamp, key: null },
    [systemMachineId()]: { end: row(3).timestamp, key: hashWatermark("3:") },
  });
  await assert.rejects(runSync({}), /match the saved sync checkpoint/);
  assert.equal(posts.length, 0);
});

for (const unnamed of ["a:", "d:"]) {
  test("a receipt this computer cannot name closes its instant (" + unnamed + ")", async t => {
    const { hashWatermark } = await import("../dist/aggregate/payload.js");
    const { legacyMachineId, pinMachineId, systemMachineId } = await import("../dist/auth/machine.js");
    const earlier = "e".repeat(64);
    const T = at(12).timestamp;
    const { posts } = await machinesFixture(t, [at(11, "x"), at(12, "b"), at(12, "c"), at(13, "n")],
      { lastSyncAt: at(11).timestamp }, {
        [earlier]: { end: at(11).timestamp, key: hashWatermark("x:") },
        [systemMachineId()]: { end: T, key: hashWatermark(unnamed) },
        [legacyMachineId()]: { end: T, key: hashWatermark("b:") },
      });
    pinMachineId(earlier);
    await runSync({});
    // Whether the unnamed receipt came before or after c:, c: may be counted;
    // only the message after the instant is sent.
    assert.equal(sent(posts), 1);
    assert.equal(posts[0].windowStart, at(13).timestamp);
    assert.equal(posts[0].machineId, legacyMachineId());
  });
}
