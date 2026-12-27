import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { randomBytes } from "node:crypto";
import fs, { appendFile, chmod, mkdir, mkdtemp, realpath, rename, rm, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

import { buildPayload, hashWatermark } from "../dist/aggregate/payload.js";
import { detailPieces } from "../dist/aggregate/price-detail.js";
import { readConfig, writeConfig } from "../dist/auth/config.js";
import { deleteSyncedFolders, readSyncedFolders, saveSyncedFolders } from "../dist/auth/synced-folders.js";
import { readAutoState, writeAutoState } from "../dist/auto/state.js";
import { runSync } from "../dist/commands/sync.js";
import { dedupe } from "../dist/parse/dedupe.js";
import { readLogs } from "../dist/parse/read-logs.js";

test("a made-up log folder gives exactly these tokens", async () => {
  const { records } = await readLogs([fileURLToPath(new URL("fixtures/claude/projects", import.meta.url))]);
  const { dailyBuckets } = buildPayload(dedupe(records), "test", "a".repeat(64));
  const counts = ({ inputTokens, outputTokens, cacheCreateTokens, cacheCreate1hTokens, cacheReadTokens }) =>
    [inputTokens, outputTokens, cacheCreateTokens, cacheCreate1hTokens, cacheReadTokens];
  const rows = Object.entries(dailyBuckets[0].perModel).map(([model, row]) =>
    [model, row.messageCount, counts(row), row.fast && counts(row.fast), row.longPrompt && counts(row.longPrompt)]);
  assert.equal(dailyBuckets.length, 1);
  // Input, output, cache writes, one-hour cache writes, cache reads.
  assert.deepEqual(rows.sort(), [
    ["claude-haiku-5-5", 2, [150, 340, 20_000, 0, 189_900], undefined, [50, 300, 20_000, 0, 90_000]],
    ["claude-opus-5-5", 2, [110, 2500, 3400, 2400, 15_000], [100, 2000, 400, 400, 5000], undefined],
    ["claude-sonnet-5", 1, [5, 70, 600, 0, 0], undefined, undefined],
  ]);
});

test("a copied log came to its folder at the time of the copy, also when it kept its old dates", async t => {
  const root = await mkdtemp(join(tmpdir(), "sync-arrival-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const [written, copied] = ["written", "copied"].map(name => join(root, "demo", `${name}.jsonl`));
  await mkdir(join(root, "demo"));
  await writeFile(written, line("a", ago(0)));
  await writeFile(copied, line("b", ago(HOUR)));
  await utimes(copied, new Date(Date.now() - HOUR), new Date(Date.now() - HOUR));
  await setTimeout(20);
  await appendFile(written, line("c", ago(0)));
  const { records } = await readLogs([root]);
  const file = id => records.find(row => row.messageId === id).file;
  assert.equal(file("a").arrivedAt < file("a").changedAt, true);
  assert.equal(file("b").arrivedAt, file("b").changedAt);
});

const MODEL = "claude-sonnet-5";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const ago = ms => new Date(Date.now() - ms).toISOString();
const line = (id, timestamp, model = MODEL, stop_reason = "tool_use") => JSON.stringify({ timestamp, requestId: "r", sessionId: "s", message: {
  id, model, stop_reason, usage: { input_tokens: 5, output_tokens: 10, cache_creation_input_tokens: 100,
    cache_creation: { ephemeral_1h_input_tokens: 100 } },
} }) + "\n";
const prompt = (timestamp, text) => JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] }, timestamp }) + "\n";
const request = timestamp => JSON.stringify({ type: "user", timestamp }) + "\n";

// A folder with these transcripts, and a server that keeps what it accepted.
async function computer(t, files, { approved, checkpoint, coverage = {}, detailStatus = 200, earlierName, isOlderServer } = {}) {
  const root = await mkdtemp(join(tmpdir(), "sync-accuracy-"));
  // The home folder too: a sync can look for the last upload in the usual log folder.
  for (const name of ["CLAUDEUSAGE_CONFIG_DIR", "HOME", "USERPROFILE"]) process.env[name] = root;
  delete process.env.CLAUDE_CONFIG_DIR;
  const project = join(root, ".claude", "projects", "demo");
  for (const [name, text] of Object.entries(files)) {
    await mkdir(dirname(join(project, name)), { recursive: true });
    await writeFile(join(project, name), text);
  }
  const uploads = [];
  const corrections = [];
  const requests = [];
  const faster = [];
  let machineId;
  const state = { hasData: false, machineWindowEnd: null, accountWindowEnd: null, ...coverage };
  const server = createServer(async (request, response) => {
    response.setHeader("Date", new Date().toUTCString());
    let body = "";
    for await (const chunk of request) body += chunk;
    // With "approved", the saved token is rejected, and a new sign-in gives this one.
    if (request.url === "/api/cli/auth/start") return response.end(JSON.stringify({ deviceCode: "d", expiresIn: 60, interval: 1,
      userCode: "c", verificationUri: "http://localhost", verificationUriComplete: "http://localhost" }));
    if (request.url === "/api/cli/auth/poll") return response.end(JSON.stringify({ status: "approved", username: null, ...approved }));
    if (approved && request.headers.authorization !== `Bearer ${approved.token}`) return response.writeHead(401).end();
    if (request.url.startsWith("/api/coverage")) {
      requests.push(request.url);
      const { searchParams } = new URL(request.url, "http://localhost");
      const id = searchParams.get("machineId");
      machineId ??= id;
      const reply = id === machineId ? { ...state } : { hasData: state.hasData, accountWindowEnd: null, machineWindowEnd: null, ...earlierName };
      if (!searchParams.has("detail")) delete reply.uploadsWithoutDetail;
      if (searchParams.has("allUploads") && !isOlderServer) reply.ownUploads = uploads.map(({ dailyBuckets, windowEnd, windowStart }) =>
        ({ end: windowEnd, messages: dailyBuckets.reduce((sum, { perModel }) => sum + perModel[MODEL].messageCount, 0), start: windowStart }));
      return response.end(JSON.stringify(reply));
    }
    if (request.url === "/api/ingest/detail") {
      corrections.push(JSON.parse(body));
      response.writeHead(detailStatus);
      const { uploads: ids } = corrections.at(-1);
      if (detailStatus === 200) state.uploadsWithoutDetail = state.uploadsWithoutDetail?.filter(({ id }) => ids && !ids.includes(id));
      return response.end(JSON.stringify({ correctedDays: 1 }));
    }
    // Like the real server: usage from before the last upload has to know this upload.
    const { earlier, previousBatchId } = JSON.parse(body);
    if (earlier && previousBatchId !== state.machineBatchId) {
      return response.writeHead(409).end(JSON.stringify({ error: "ingest_overlap", lastAcceptedWindowEnd: state.machineWindowEnd }));
    }
    // Another sync of this computer was faster and uploaded this. null: only the answer gets lost.
    const other = faster.shift();
    const upload = other ?? JSON.parse(body);
    uploads.push(upload);
    const batchId = `batch ${uploads.length}`;
    Object.assign(state, { hasData: true, machineBatchId: batchId },
      upload.earlier ? {} : { machineWindowEnd: upload.windowEnd, machineWindowKey: upload.windowEndKey });
    // An upload that ends with the same message is a duplicate for the server.
    const duplicate = Boolean(other) && other.windowEndKey === JSON.parse(body).windowEndKey;
    if (other === null) return response.writeHead(502).end();
    if (other && !duplicate) return response.writeHead(409).end(JSON.stringify({ error: "ingest_overlap", lastAcceptedWindowEnd: other.windowEnd }));
    response.end(JSON.stringify({ accepted: true, batchId, duplicate, messageCount: 1, newRecords: 1, updatedAt: "", userId: "test" }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); return rm(root, { recursive: true, force: true }); });
  t.mock.method(console, "log", () => {});
  const apiBase = process.env.CLAUDEUSAGE_API = "http://127.0.0.1:" + server.address().port;
  await writeConfig({ apiBase, token: "cu_live_" + randomBytes(24).toString("hex"), ...checkpoint });
  const sum = field => uploads.flatMap(({ dailyBuckets }) => dailyBuckets)
    .reduce((total, { perModel }) => total + perModel[MODEL][field], 0);
  return { corrections, faster, project, requests, sum, uploads };
}

test("a response that is added to a file after it was read is not lost", async t => {
  const { project, sum } = await computer(t, {
    "a.jsonl": line("a1", ago(HOUR)) + request(ago(5 * MINUTE)), "b.jsonl": request(ago(2 * MINUTE)) + line("b1", ago(MINUTE)) });
  await runSync({});
  assert.equal(sum("messageCount"), 1);
  // Claude Code writes the response to the first file only now. It is older than b1.
  await appendFile(join(project, "a.jsonl"), line("a2", ago(4 * MINUTE)));
  await runSync({});
  assert.deepEqual([sum("messageCount"), sum("inputTokens"), sum("outputTokens")], [3, 15, 30]);
});

for (const [name, files, messages, text] of [
  ["nothing waits when every response is complete", [request(ago(5 * MINUTE)) + line("a", ago(4 * MINUTE)),
    request(ago(2 * MINUTE)) + line("b", ago(MINUTE))], 2, /^synced/],
  ["what is newer than an open request waits", [line("a", ago(8 * MINUTE)) + request(ago(5 * MINUTE)),
    request(ago(7 * MINUTE)) + line("b", ago(6 * MINUTE)) + line("c", ago(MINUTE))], 2, /goes up with your next sync/],
  ["a session that was closed during a response holds back half an hour at most", [request(ago(50 * MINUTE)),
    request(ago(41 * MINUTE)) + line("b", ago(40 * MINUTE)) + line("c", ago(20 * MINUTE))], 1, /goes up with your next sync/],
  ["a response that the member stopped holds nothing back", [request(ago(5 * MINUTE)) + prompt(ago(4 * MINUTE), "[Request interrupted by user]"),
    request(ago(3 * MINUTE)) + line("b", ago(2 * MINUTE))], 1, /^synced/],
  ["a session that ended with /exit holds nothing back", [line("a", ago(6 * MINUTE)) +
    prompt(ago(5 * MINUTE), "<command-name>/exit</command-name>") + prompt(ago(5 * MINUTE), "<local-command-stdout>Bye!</local-command-stdout>"),
    request(ago(3 * MINUTE)) + line("b", ago(2 * MINUTE))], 2, /^synced/],
  ["a command that Claude answers is an open request", [prompt(ago(5 * MINUTE), "<command-name>/review</command-name>"),
    request(ago(3 * MINUTE)) + line("b", ago(2 * MINUTE))], 0, /can't be uploaded yet/],
  ["a log without stop reasons holds back ten minutes at most", [request(ago(40 * MINUTE)) + line("a", ago(30 * MINUTE), MODEL, null),
    request(ago(21 * MINUTE)) + line("b", ago(20 * MINUTE)) + line("c", ago(5 * MINUTE))], 2, /goes up with your next sync/],
  ["a file with responses but no known requests holds back ten minutes too", [line("a", ago(20 * MINUTE)),
    line("b", ago(5 * MINUTE))], 1, /goes up with your next sync/],
  ["a new member whose only usage has to wait is told so", [request(ago(4 * MINUTE)) + line("a", ago(3 * MINUTE), MODEL, null),
    request(ago(2 * MINUTE)) + line("b", ago(MINUTE))],
    0, /can't be uploaded yet.*in 30 minutes/],
  ["a failed request is not usage", [line("a", ago(HOUR), "<synthetic>")], 0, /no new Claude Code usage/],
]) {
  test(name, async t => {
    const { sum } = await computer(t, { "a.jsonl": files[0], "b.jsonl": files[1] ?? "" });
    await runSync({});
    assert.equal(sum("messageCount"), messages);
    // The last line before the profile address, which has an empty line above it.
    const printed = console.log.mock.calls.map(call => String(call.arguments[0])).filter(line => !line.includes("profile:"));
    assert.match(printed.at(-1), text);
  });
}

// The log goes away right after its folder was listed, and right after its dates were read. A moved log goes
// to a project that was listed before, and has older usage than the other log.
for (const [method, target] of [["readdir", "demo"], ["stat", "gone.jsonl"]]) {
  for (const [what, messages] of [["deletes", 1], ["moves", 2]]) {
    test(`a log that somebody ${what} during the sync does not stop it, and no usage is lost (after ${method})`, async t => {
      const { project, sum } = await computer(t, { "a.jsonl": line("a", ago(HOUR)), "gone.jsonl": line("b", ago(2 * HOUR)), "../a-listed/c.txt": "" });
      const gone = join(project, "gone.jsonl");
      const original = fs[method];
      const mock = t.mock.method(fs, method, async (path, options) => {
        const result = await original(path, options);
        if (basename(path) === target) await (what === "moves" ? rename(gone, join(project, "../a-listed/b.jsonl")) : rm(gone)).catch(() => {});
        return result;
      });
      syncBuiltinESMExports();
      try {
        await runSync({});
      } finally {
        mock.mock.restore();
        syncBuiltinESMExports();
      }
      assert.equal(sum("messageCount"), messages);
    });
  }
}

test("a folder or a file that can't be read stops the sync, so that its usage is not skipped", { skip: process.getuid?.() === 0 || process.platform === "win32" }, async t => {
  const { project, sum } = await computer(t, { "a.jsonl": line("a", ago(HOUR)), "../locked/b.jsonl": line("b", ago(2 * HOUR)) });
  for (const locked of [join(project, "../locked/b.jsonl"), join(project, "../locked")]) {
    await chmod(locked, 0o000);
    await assert.rejects(runSync({}), /Cannot read all Claude Code logs.*permission denied.*locked/);
    await chmod(locked, 0o700);
  }
  await runSync({});
  assert.equal(sum("messageCount"), 2);
});

// The old file holds a message that is newer than the file's last change. That
// can't happen for real; here it shows whether the file was read.
const firstSync = ago(21 * HOUR);
for (const [name, change, messages, checkpoint] of [
  ["leaves old files out when the server has everything before them", {}, 1],
  ["reads all files when the server has no data", { hasData: false }, 2],
  ["reads all files when the server's window is older", { machineWindowEnd: ago(30 * HOUR), machineWindowKey: null }, 2],
  ["reads all files when the last receipt is not in the recent ones", { machineWindowKey: hashWatermark("gone:r") }, 2],
  ["reads all files when the checkpoint's message is not in the recent ones", {}, 2,
    { lastSyncAt: firstSync, lastSyncMessageId: "first:r" }],
]) {
  test("a background sync " + name, async t => {
    const sent = ago(20 * HOUR);
    const { project, sum } = await computer(t,
      { "old.jsonl": line("first", firstSync) + line("old", ago(2 * HOUR)), "new.jsonl": line("sent", sent) + line("new", ago(HOUR)) },
      { checkpoint: { lastSyncAt: sent, lastSyncMessageId: "sent:r", ...checkpoint },
        coverage: { hasData: true, machineWindowEnd: sent, machineWindowKey: hashWatermark("sent:r"), ...change } });
    const longAgo = new Date(Date.now() - 100 * HOUR);
    await utimes(join(project, "old.jsonl"), longAgo, longAgo);
    await runSync({ recentOnly: true });
    assert.equal(sum("messageCount"), messages);
  });
}

for (const [detailStatus, requests] of [[200, 1], [404, 2]]) {
  test(`the detail of earlier uploads goes out from all files, also in the background (${detailStatus})`, async t => {
    const [first, never, other, sent] = [200, 199, 100, 20].map(hours => ago(hours * HOUR));
    const { corrections, project, sum } = await computer(t,
      { "old.jsonl": line("old", first), "new.jsonl": line("sent", sent) + line("new", ago(HOUR)),
        "old/subagents/agent-1.jsonl": line("never", never) + line("sub", other) + line("folder", ago(50 * HOUR)) },
      { checkpoint: { lastSyncAt: sent, lastSyncMessageId: "sent:r" }, detailStatus,
        coverage: { hasData: true, machineWindowEnd: sent, machineWindowKey: null, uploadsWithoutDetail: [
          // A version before 0.4.3 did not read the files of subagents.
          { start: first, end: ago(150 * HOUR), subagents: false },
          { start: ago(140 * HOUR), end: other, subagents: true },
          // From another log folder: its first and last message are not here.
          { start: ago(60 * HOUR), end: ago(40 * HOUR), subagents: true },
          { start: ago(30 * HOUR), end: sent, subagents: true },
        ] } });
    const longAgo = new Date(Date.now() - 100 * HOUR);
    await utimes(join(project, "old.jsonl"), longAgo, longAgo);
    await runSync({ recentOnly: true });
    await runSync({ recentOnly: true });
    // The newest message is not part of it either. Its own upload has the detail.
    assert.deepEqual(corrections[0].pieces, [first, other, sent].map(time =>
      // The date on this computer. The en-CA form of a date is 2026-12-20.
      ({ cacheCreate1hTokens: 100, date: new Date(time).toLocaleDateString("en-CA"), firstMessageAt: time, lastMessageAt: time, modelId: MODEL })));
    assert.equal(corrections[0].windowEnd, sent);
    assert.equal(corrections.length, requests);
    assert.deepEqual([sum("messageCount"), sum("cacheCreate1hTokens")], [1, 100]);
  });
}

test("usage that went up under an earlier name of this computer is corrected too, but only from all files", async t => {
  const [old, sent] = [ago(50 * HOUR), ago(20 * HOUR)];
  const { corrections, uploads } = await computer(t, { "a.jsonl": line("old", old) + line("sent", sent) + line("new", ago(HOUR)) },
    { checkpoint: { lastSyncAt: sent, lastSyncMessageId: "sent:r" },
      coverage: { hasData: true, machineWindowEnd: sent, machineWindowKey: hashWatermark("sent:r") },
      earlierName: { machineWindowEnd: old, uploadsWithoutDetail: [{ start: old, end: old, subagents: true }] } });
  await runSync({ recentOnly: true });
  assert.deepEqual([uploads.length, corrections.length], [1, 0]);
  await runSync({});
  assert.deepEqual([corrections[0].windowEnd, corrections[0].pieces.length], [old, 1]);
  assert.notEqual(corrections[0].machineId, uploads[0].machineId);
});

test("no price detail is sent when these logs are from another folder", async t => {
  const { corrections, sum } = await computer(t, { "a.jsonl": line("a", ago(50 * HOUR)) + line("b", ago(HOUR)) },
    { coverage: { hasData: true, machineWindowEnd: ago(40 * HOUR), machineWindowKey: null,
      uploadsWithoutDetail: [{ start: ago(60 * HOUR), end: ago(40 * HOUR), subagents: true }] } });
  await runSync({});
  assert.deepEqual([corrections.length, sum("messageCount")], [0, 1]);
});

test("a piece of price detail never crosses midnight in any time zone", () => {
  // Midnight in India is 18:30 UTC, and in Nepal 18:15 UTC.
  const row = (time, more) => ({ messageId: time, requestId: "r", model: MODEL, timestamp: `2026-12-20T${time}.000Z`,
    inputTokens: 1, outputTokens: 1, cacheCreateTokens: 5, cacheCreate1hTokens: 5, cacheReadTokens: 0, ...more });
  const rows = [row("18:14:59"), row("18:15:00"), row("18:29:59"), row("18:30:00"), row("19:00:00", { cacheCreate1hTokens: 0 })];
  assert.deepEqual(detailPieces(rows).map(piece => piece.cacheCreate1hTokens), [5, 10, 5]);
});

test("a folder without usage gives an error that names it, before any sign-in", async t => {
  const { project } = await computer(t, { "a.jsonl": '{"type":"user"}\n' });
  await rm(join(process.env.CLAUDEUSAGE_CONFIG_DIR, ".claudeusage"), { recursive: true });
  await assert.rejects(runSync({}), error =>
    error.message.includes(join(project, "..")) && error.message.includes("CLAUDE_CONFIG_DIR"));
});

test("only the uploads from this log folder are corrected, without messages that they left out", async t => {
  const times = Array.from({ length: 10 }, (_, index) => ago((100 - index) * HOUR));
  const [a, b, late, end, c, d, e, f, lone, sent] = times;
  const upload = (id, start, until, messages) => ({ end: until, id, messages, start, subagents: true });
  const { corrections, project, requests } = await computer(t, {
    "one.jsonl": line("a", a) + line("end", end) + line("c", c) + line("d", d) + line("lone", lone) + line("sent", sent),
    // The response "late" was not complete when the first upload ran.
    "two.jsonl": line("b", b) + line("late", late) + line("e", e),
  }, { checkpoint: { lastSyncAt: sent, lastSyncMessageId: "sent:r" },
    coverage: { hasData: true, machineWindowEnd: sent, machineWindowKey: null, uploadsWithoutDetail: [
      upload("left-one-out", a, end, 3),
      // The logs with its first and last message were deleted, but three of its five messages are here.
      upload("edges-gone", ago(96.5 * HOUR), f, 5),
      // One of nine messages: these are from another log folder.
      upload("other-folder", ago(92.5 * HOUR), ago(91.5 * HOUR), 9),
    ] } });
  await runSync({ recentOnly: true });
  const [{ pieces, uploads }] = corrections;
  assert.deepEqual(uploads, ["left-one-out", "edges-gone"]);
  assert.deepEqual(pieces.map(piece => piece.firstMessageAt), [a, b, end, c, d, e]);

  // The third upload stays open. The next background sync does not ask for it and leaves old files alone.
  const longAgo = new Date(Date.now() - 200 * HOUR);
  await utimes(join(project, "two.jsonl"), longAgo, longAgo);
  await chmod(join(project, "two.jsonl"), 0o000);
  await runSync({ recentOnly: true });
  await chmod(join(project, "two.jsonl"), 0o600);
  await runSync({});
  // Each sync asks once or twice, for the current id of this computer and for an earlier one.
  const asked = requests.map(url => url.includes("detail")).filter((flag, index, all) => flag !== all[index - 1]);
  assert.deepEqual([corrections.length, asked], [1, [true, false, true]]);
});

test("the price detail comes from the log folder that fits the upload exactly", async t => {
  const [start, other, end, sent] = [50, 45, 40, 9].map(hours => ago(hours * HOUR));
  const { corrections } = await computer(t, { "one.jsonl": line("start", start) + line("end", end) + line("sent", sent) },
    { checkpoint: { lastSyncAt: sent, lastSyncMessageId: "sent:r" },
      coverage: { hasData: true, machineWindowEnd: sent, machineWindowKey: hashWatermark("sent:r"),
        uploadsWithoutDetail: [{ end, id: "old", messages: 2, start, subagents: true }] } });
  // This folder is read first and has a copy of the first message.
  await writeFile(join(await secondFolder(), "two.jsonl"), line("start", start) + line("other", other));
  await runSync({});
  // Nobody synced the other folder with this account yet.
  assert.equal(corrections.length, 0);
  delete process.env.CLAUDE_CONFIG_DIR;
  await runSync({});
  assert.deepEqual(corrections[0].pieces.map(piece => piece.firstMessageAt), [start, end]);
});

test("the price detail comes from the log folder that has the start of the upload", async t => {
  const [start, other, gone, sent] = [50, 45, 40, 9].map(hours => ago(hours * HOUR));
  const { corrections } = await computer(t, { "one.jsonl": line("start", start) + line("sent", sent) },
    { checkpoint: { lastSyncAt: sent, lastSyncMessageId: "sent:r" },
      coverage: { hasData: true, machineWindowEnd: sent, machineWindowKey: hashWatermark("sent:r"),
        uploadsWithoutDetail: [{ end: gone, id: "old", messages: 2, start, subagents: true }] } });
  // This folder is read first, and with one of the two messages it would fit too.
  await writeFile(join(await secondFolder(), "two.jsonl"), line("other", other));
  await saveSyncedFolders(await readConfig(), new Map([[join(process.env.HOME, ".claude", "projects"), null]]));
  await runSync({});
  assert.deepEqual(corrections[0].pieces.map(piece => piece.firstMessageAt), [start]);
});

test("a computer that got a new id with a new name goes on from its checkpoint", async t => {
  const sent = ago(50 * HOUR);
  const { sum } = await computer(t, { "a.jsonl": line("sent", sent) + line("new", ago(HOUR)) }, { checkpoint: { lastSyncAt: sent },
    coverage: { hasData: true, otherComputers: [[{ end: sent, messages: 1, start: sent }]] } });
  await runSync({});
  assert.equal(sum("messageCount"), 1);
});

test("what another computer had not uploaded when its logs were copied goes up on its own", async t => {
  const [first, last, unsent] = [ago(50 * HOUR), ago(49 * HOUR), ago(HOUR)];
  const { project, uploads } = await computer(t, { "copied.jsonl": request(ago(51 * HOUR)) + line("a", first) + line("b", last) + line("c", unsent) },
    { coverage: { hasData: true, otherComputers: [[{ end: last, messages: 2, start: first }]] } });
  // A minute later. The time that the system keeps for the copied file does not move.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + MINUTE });
  const own = ago(MINUTE / 2);
  await writeFile(join(project, "own.jsonl"), request(ago(MINUTE)) + line("d", own));
  await runSync({});
  assert.deepEqual(uploads.map(upload => [upload.windowStart, upload.windowEnd]), [[unsent, unsent], [own, own]]);
});

// Another computer uploaded three messages between 75 and 49 hours ago. Here are two of them with a failed
// request, and a message from that time in an older file.
const leftOut = () => console.log.mock.calls.map(call => stripVTControlCharacters(call.arguments[0])).filter(text => text.startsWith("left out"));
const OWN_MODEL = "claude-opus-5-5";
const ownLine = (id, timestamp) => line(id, timestamp, OWN_MODEL).replace('"sessionId":"s"', '"sessionId":"own"');
async function computerWithFailedRequest(t, more, failedRequestsCounted) {
  const [sent, first, own, failed, last] = [80, 75, 74.95, 74, 49].map(hours => ago(hours * HOUR));
  const fixture = await computer(t, { ...more, "sent.jsonl": line("sent", sent), "own.jsonl": ownLine("own", own) },
    { checkpoint: { lastSyncAt: sent, lastSyncMessageId: "sent:r" }, coverage: { hasData: true, machineWindowEnd: sent, machineWindowKey: hashWatermark("sent:r"),
      otherComputers: [[{ end: last, failedRequestsCounted, messages: 3, start: first }]] } });
  await setTimeout(20);
  await writeFile(join(fixture.project, "copied.jsonl"), line("first", first) + line("failed", failed, "<synthetic>", "stop_sequence") + line("last", last));
  return { ...fixture, own };
}

// Versions before 0.5.0 counted failed requests, and older servers don't tell which version it was.
for (const [counted, isUploaded] of [[true, true], [false, false], [undefined, false]]) {
  test(`usage from the time of a copied upload goes up: ${isUploaded}, failed requests counted: ${counted}`, async t => {
    const { own, uploads } = await computerWithFailedRequest(t, {}, counted);
    await runSync({});
    assert.deepEqual(uploads.map(upload => [upload.windowStart, upload.windowEnd]), isUploaded ? [[own, own]] : []);
    assert.deepEqual(leftOut(), ["left out 2 messages that another computer of yours already uploaded",
      ...isUploaded ? [] : ["left out 1 message that may be on the site already: another computer of yours uploaded usage from the same time"]]);
  });
}

for (const isFaster of [false, true]) {
  test(`a message that maybe went up takes no session and no hours from the others${isFaster ? ", also after a faster sync" : ""}`, async t => {
    const [mid, before] = [77, 75.05].map(hours => ago(hours * HOUR));
    const { faster, uploads } = await computerWithFailedRequest(t,
      { "before.jsonl": ownLine("before", before), ...(isFaster && { "mid.jsonl": line("mid", mid) }) }, false);
    if (isFaster) faster.push({ dailyBuckets: [], windowEnd: mid, windowEndKey: hashWatermark("mid:r"), windowStart: mid });
    await runSync({});
    const { perModel, sessionCount } = uploads.at(-1).dailyBuckets[0];
    assert.deepEqual([uploads.at(-1).windowEnd, sessionCount, perModel[OWN_MODEL].hoursActive], [before, 1, 0]);
  });
}

test("--since does not go past a message that maybe went up", async t => {
  const sent = ago(HOUR);
  const { uploads } = await computerWithFailedRequest(t, { "new.jsonl": line("new", sent) }, false);
  const daysAgo = days => new Date(Date.now() - days * 24 * HOUR).toLocaleDateString("sv-SE");
  await assert.rejects(runSync({ since: daysAgo(1) }), /unsent records before --since/);
  assert.equal(uploads.length, 0);
  await runSync({ since: daysAgo(4) });
  assert.deepEqual(uploads.map(upload => [upload.windowStart, upload.windowEnd]), [[sent, sent]]);
});

// A normal sync could not send anything first.
test("--since does not ask for another sync when only messages that maybe went up are left", async t => {
  const newer = ago(49.5 * HOUR);
  const { uploads } = await computerWithFailedRequest(t, { "newer.jsonl": ownLine("newer", newer) }, false);
  await runSync({ since: new Date(newer).toLocaleDateString("sv-SE") });
  assert.equal(uploads.length, 0);
  assert.match(leftOut()[1], /^left out 2 messages that may be on the site already/);
});

test("--since uploads nothing when all unsent usage is older", async t => {
  const [older, failed] = [50, 1].map(hours => ago(hours * HOUR));
  const { uploads } = await computer(t, { "a.jsonl": line("older", older) + line("failed", failed, "<synthetic>", "stop_sequence") });
  await runSync({ since: new Date(failed).toLocaleDateString("sv-SE") });
  assert.equal(uploads.length, 0);
});

// The next sync is of a second log folder. Returns its project folder.
async function secondFolder() {
  process.env.CLAUDE_CONFIG_DIR = join(process.env.HOME, "work");
  const second = join(process.env.CLAUDE_CONFIG_DIR, "projects", "demo");
  await mkdir(second, { recursive: true });
  return second;
}

test("a log folder that was away for one sync brings its usage when it is back", async t => {
  const [a, old, b, c, d, e] = [20, 19, 9, 5, 4, 3].map(hours => ago(hours * HOUR));
  const { uploads } = await computer(t, { "one.jsonl": line("a", a) });
  await runSync({});
  const second = await secondFolder();
  const [work, away] = [process.env.CLAUDE_CONFIG_DIR, join(process.env.HOME, "away")];
  await writeFile(join(second, "two.jsonl"), line("b", b));
  await runSync({});
  delete process.env.CLAUDE_CONFIG_DIR;
  const one = join(process.env.HOME, ".claude", "projects", "demo", "one.jsonl");
  await rename(work, away);
  await appendFile(one, line("old", old) + line("d", d));
  // An earlier sync could not send all of this folder.
  await saveSyncedFolders(await readConfig(), new Map([[await realpath(join(process.env.HOME, ".claude", "projects")), null]]));
  await runSync({});
  await rename(away, work);
  await appendFile(join(second, "two.jsonl"), line("c", c));
  await appendFile(one, line("e", e));
  await runSync({});
  assert.deepEqual(uploads.map(upload => upload.windowStart), [a, b, old, d, c, e]);
});

test("usage of a third log folder that had to be left out goes up when its time is clear", async t => {
  const [a, b, c, d, e, f] = [20, 9, 8, 7, 6, 5].map(hours => ago(hours * HOUR));
  // This upload came from a folder that the CLI does not know: "c" can be in it.
  const { sum, uploads } = await computer(t, { "one.jsonl": line("f", f) }, { checkpoint: { lastSyncAt: d, lastSyncMessageId: "d:r" },
    coverage: { hasData: true, machineWindowEnd: d, machineWindowKey: hashWatermark("d:r") } });
  uploads.push({ dailyBuckets: [{ perModel: { [MODEL]: { messageCount: 2 } } }], windowEnd: d, windowStart: b });
  await runSync({});
  const root = process.env.HOME;
  const three = join(root, "three", "projects", "demo", "three.jsonl");
  await writeFile(join(await secondFolder(), "two.jsonl"), line("a", a) + line("c", c) + line("e", e));
  await runSync({});
  assert.equal(console.log.mock.calls.filter(call => /left out 1 older message that may be/.test(call.arguments[0])).length, 1);
  await mkdir(dirname(three), { recursive: true });
  await writeFile(three, line("b", b) + line("d", d));
  process.env.CLAUDE_CONFIG_DIR = join(root, "three");
  await runSync({});
  assert.deepEqual(uploads.slice(1).map(upload => [upload.windowStart, upload.windowEnd]), [[f, f], [a, a], [e, e], [c, c]]);
  assert.equal(sum("messageCount"), 6);
});

test("a copied message stays out of an older upload when another log folder fits the upload of the other computer", async t => {
  // All messages are newer than their files, so the CLI takes them for usage of this computer.
  const [first, theirs, own, failed, last, sent] = [1, 2, 3, 4, 5, 40].map(hours => ago(-hours * HOUR));
  // The other computer uploaded "first", "theirs" and "last".
  const { project, uploads } = await computer(t, { "older.jsonl": ownLine("theirs", theirs) + ownLine("own", own) },
    { checkpoint: { lastSyncAt: sent, lastSyncMessageId: "sent:r" }, coverage: { hasData: true, machineWindowEnd: sent, machineWindowKey: hashWatermark("sent:r"),
      otherComputers: [[{ end: last, messages: 3, start: first }]] } });
  uploads.push({ dailyBuckets: [{ perModel: { [MODEL]: { messageCount: 1 } } }], windowEnd: sent, windowStart: sent });
  await setTimeout(20);
  await writeFile(join(project, "copied.jsonl"), line("first", first) + line("failed", failed, "<synthetic>", "stop_sequence") + line("last", last));
  await writeFile(join(await secondFolder(), "two.jsonl"), line("first", first) + line("own", own) + line("last", last) + line("sent", sent));
  await saveSyncedFolders(await readConfig(), new Map([[join(process.env.HOME, ".claude", "projects"), null]]));
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 50 * HOUR });
  await runSync({});
  assert.equal(uploads.length, 1);
  assert.deepEqual(leftOut(), ["left out 1 older message that may be on the site already: an earlier upload has usage from the same time"]);
});

test("a second log folder stays known when the sync stops after the server took its usage", async t => {
  const [a, b, c, d] = [20, 9, 5, 4].map(hours => ago(hours * HOUR));
  const { faster, uploads } = await computer(t, { "one.jsonl": line("a", a) });
  await runSync({});
  const two = join(await secondFolder(), "two.jsonl");
  await writeFile(two, line("c", c));
  // The server takes the upload, and its answer gets lost.
  faster.push(null);
  await assert.rejects(runSync({}), /ingest failed: 502/);
  delete process.env.CLAUDE_CONFIG_DIR;
  await appendFile(join(process.env.HOME, ".claude", "projects", "demo", "one.jsonl"), line("b", b));
  await appendFile(two, line("d", d));
  await runSync({});
  assert.deepEqual(uploads.map(upload => upload.windowStart), [a, c, b, d]);
});

test("the list of log folders keeps what another sync adds, and another account does not get it", async t => {
  await computer(t, {});
  const [first, other] = ["cu_live_" + "1".repeat(48), "cu_live_" + "2".repeat(48)]
    .map((token, index) => ({ apiBase: "http://localhost", token, userId: `user${index}` }));
  await writeConfig(first);
  await saveSyncedFolders(first, new Map([["one", "05"]]));
  await saveSyncedFolders(first, new Map([["two", null]]));
  assert.deepEqual([...await readSyncedFolders(first)], [["one", "05"], ["two", null]]);
  // Several syncs that save at the same moment.
  const many = Array.from({ length: 20 }, (_, index) => `folder ${index}`);
  await Promise.all(many.map(folder => saveSyncedFolders(first, new Map([[folder, null]]))));
  assert.equal((await readSyncedFolders(first)).size, 22);
  // A run with the token of another account.
  assert.deepEqual([...await readSyncedFolders({ ...first, token: other.token })], []);
  await writeConfig(other);
  assert.deepEqual([...await readSyncedFolders(other)], []);
  await saveSyncedFolders(other, new Map([["four", null]]));
  // A sync of the first account can still be running.
  await saveSyncedFolders(first, new Map([["three", null]]));
  assert.deepEqual([...await readSyncedFolders(other)], [["four", null]]);
});

test("another account that signs in during a sync gets only the log folder of this run", async t => {
  const { uploads } = await computer(t, { "one.jsonl": line("a", ago(9 * HOUR)) },
    { approved: { token: "cu_live_" + "2".repeat(48), userId: "second" }, checkpoint: { userId: "first" } });
  t.mock.method(childProcess, "spawn", () => { throw new Error("no browser in tests"); });
  const second = await secondFolder();
  await writeFile(join(second, "two.jsonl"), line("b", ago(5 * HOUR)));
  await saveSyncedFolders(await readConfig(), new Map([[join(process.env.HOME, ".claude", "projects"), null], [join(second, ".."), null]]));
  await runSync({});
  assert.deepEqual(uploads.map(({ dailyBuckets }) => dailyBuckets[0].perModel[MODEL].messageCount), [1]);
  assert.equal((await readSyncedFolders(await readConfig())).size, 1);
});

for (const [name, before, hooks, expected] of [
  ["another account signs in", "first", ".claude", "sign-in"],
  ["an account signs in and nobody knows the last one", undefined, ".claude", "sign-in"],
  ["the same account signs in again", "second", ".claude", undefined],
  ["another account syncs the folder with the hooks", "first", "work", undefined],
]) {
  test(`${expected ? "auto upload pauses" : "auto upload stays on"} when ${name}, also when the upload fails`, async t => {
    const { faster } = await computer(t, {}, { approved: { token: "cu_live_" + "2".repeat(48), userId: "second" }, checkpoint: { userId: before } });
    t.mock.method(childProcess, "spawn", () => { throw new Error("no browser in tests"); });
    await writeFile(join(await secondFolder(), "two.jsonl"), line("b", ago(5 * HOUR)));
    await writeAutoState({ answer: "yes", claudeDir: join(process.env.HOME, hooks) });
    faster.push(null);
    await assert.rejects(runSync({}), /ingest failed: 502/);
    assert.equal((await readAutoState()).paused, expected);
  });
}

test("a preview of a new log folder shows its older usage, and a sync from a date says that it waits", async t => {
  const [both, a, b, c] = [21, 20, 9, 5].map(hours => ago(hours * HOUR));
  const { uploads } = await computer(t, { "one.jsonl": line("both", both) + line("b", b) });
  await runSync({});
  // Version 0.6.1 did not save which folder it read.
  await writeFile(join(await secondFolder(), "two.jsonl"), line("both", both) + line("a", a) + line("c", c));
  await rm(join(process.env.HOME, ".claudeusage", "log-folders.json"));
  const printed = () => console.log.mock.calls.map(call => call.arguments.join(" ")).join("\n");
  await runSync({ dryRun: true });
  assert.match(printed(), /records: {6}2\n {2}windowStart: {2}(.*)\n/);
  assert.equal(printed().match(/windowStart: {2}(.*)/)[1], a);
  await runSync({ since: new Date(c).toLocaleDateString("en-CA") });
  assert.match(printed(), /A sync without --since uploads it/);
  assert.deepEqual(uploads.map(upload => upload.windowStart), [both, c]);
});

test("a wrong CLAUDE_CONFIG_DIR gives an error, also when another log folder has usage", async t => {
  const { uploads } = await computer(t, { "one.jsonl": line("a", ago(5 * HOUR)) });
  await writeFile(join(await secondFolder(), "two.jsonl"), line("b", ago(4 * HOUR)));
  await runSync({});
  process.env.CLAUDE_CONFIG_DIR = join(process.env.HOME, "wrok");
  await assert.rejects(runSync({}), /No Claude Code usage found in .*wrok/);
  assert.equal(uploads.length, 1);
});

// From, to, whether the usage is older than the last upload, and the upload before it.
const order = uploads => uploads.map(upload => [upload.windowStart, upload.windowEnd, upload.earlier, upload.previousBatchId]);

test("a second log folder brings its older usage too, and each upload has usage of one folder", async t => {
  const [a, b, c, d, e, f, g, h, i] = [20, 9, 5, 4, 3, 2.5, 2, 1.5, 1].map(hours => ago(hours * HOUR));
  const { uploads } = await computer(t, { "one.jsonl": line("b", b) + line("d", d) });
  await runSync({});
  const two = join(await secondFolder(), "two.jsonl");
  const one = join(process.env.HOME, ".claude", "projects", "demo", "one.jsonl");
  await writeFile(two, line("a", a) + line("c", c) + line("e", e));
  await runSync({});
  delete process.env.CLAUDE_CONFIG_DIR;
  // One session goes on in the other folder.
  const other = text => text.replace('"sessionId":"s"', '"sessionId":"other"');
  await appendFile(one, other(line("g", g)));
  await appendFile(two, other(line("f", f)));
  await runSync({});
  // A run with its own token knows only the current folder, so it misses "h".
  await appendFile(one, line("i", i));
  await appendFile(two, line("h", h));
  await runSync({ token: "cu_live_" + "0".repeat(48) });
  await runSync({});
  const config = await readConfig();
  assert.deepEqual([config.lastSyncAt, ...(await readSyncedFolders(config)).values()], [i, i, i]);
  await runSync({});
  assert.deepEqual(order(uploads), [[b, d, undefined, undefined], [a, c, true, "batch 1"], [e, e, undefined, "batch 2"],
    [g, g, undefined, "batch 3"], [f, f, true, "batch 4"], [i, i, undefined, "batch 5"], [h, h, true, "batch 6"]]);
  // Each session counts once on each day.
  const daysOf = (...times) => new Set(times.map(time => new Date(time).toDateString())).size;
  assert.equal(uploads.flatMap(({ dailyBuckets }) => dailyBuckets).reduce((sum, day) => sum + day.sessionCount, 0),
    daysOf(a, b, c, d, e, h, i) + daysOf(f, g));
});

// Version 0.6.1 did not save which folder it read. After unlink the checkpoint is gone too.
for (const name of ["an update from 0.6.1", "unlink"]) {
  test(`after ${name}, a log folder goes up only when the member syncs it, and then all of it`, async t => {
    const [start, older, end, unsent, newer] = [20, 12, 9, 6, 5].map(hours => ago(hours * HOUR));
    const { project, uploads } = await computer(t, { "one.jsonl": line("start", start) + line("end", end) });
    await runSync({});
    await appendFile(join(project, "one.jsonl"), line("unsent", unsent));
    await deleteSyncedFolders();
    if (name === "unlink") await writeConfig({ apiBase: process.env.CLAUDEUSAGE_API, token: "cu_live_" + "a".repeat(48) });
    const second = join(await secondFolder(), "two.jsonl");
    await writeFile(second, line("older", older));
    await runSync({});
    console.log.mock.resetCalls();
    await runSync({ dryRun: true });
    assert.match(console.log.mock.calls.map(call => call.arguments.join(" ")).join("\n"), /messages: +0\n/);
    await appendFile(second, line("newer", newer));
    await runSync({});
    delete process.env.CLAUDE_CONFIG_DIR;
    await runSync({});
    assert.deepEqual(uploads.map(({ windowEnd, windowStart }) => [windowStart, windowEnd]),
      [[start, end], [older, older], [newer, newer], [unsent, unsent]]);
  });
}

for (const unreadable of [".claude", ".claude/projects"]) {
  test(`the usual log folder does not stop the sync of another one when ${unreadable} can't be read`, { skip: process.getuid?.() === 0 || process.platform === "win32" }, async t => {
    const sent = ago(9 * HOUR);
    // Claude Code deleted the log with the last uploaded message.
    const { sum } = await computer(t, { "unused.jsonl": line("a", ago(20 * HOUR)) }, { checkpoint: { lastSyncAt: sent, lastSyncMessageId: "sent:r" },
      coverage: { hasData: true, machineWindowEnd: sent, machineWindowKey: hashWatermark("sent:r") } });
    await writeFile(join(await secondFolder(), "two.jsonl"), line("b", ago(5 * HOUR)));
    const path = join(process.env.HOME, unreadable);
    await chmod(path, 0o000);
    await runSync({}).finally(() => chmod(path, 0o700));
    assert.equal(sum("messageCount"), 1);
  });
}

test("a second log folder can have a very large number of messages", async t => {
  const { sum } = await computer(t, { "one.jsonl": line("a", ago(5 * HOUR)) });
  await runSync({});
  // Many from before the last upload and many from after it. The first folder has older new usage.
  const rows = [9, 1].flatMap(hours => Array.from({ length: 130_000 }, (_, index) => line(`${hours}-${index}`, ago(hours * HOUR - index))));
  await writeFile(join(await secondFolder(), "two.jsonl"), rows.join(""));
  await appendFile(join(process.env.HOME, ".claude", "projects", "demo", "one.jsonl"), line("b", ago(4 * HOUR)));
  await runSync({});
  assert.equal(sum("messageCount"), 260_002);
});

test("a second log folder waits with its older usage for a server that lists the uploads", async t => {
  const [a, b, c] = [20, 9, 5].map(hours => ago(hours * HOUR));
  const { uploads } = await computer(t, { "one.jsonl": line("b", b) }, { isOlderServer: true });
  await runSync({});
  await writeFile(join(await secondFolder(), "two.jsonl"), line("a", a) + line("c", c));
  await runSync({});
  assert.deepEqual(order(uploads), [[b, b, undefined, undefined], [c, c, undefined, "batch 1"]]);
});

test("usage of a second log folder goes up later when a faster sync of the first folder left it out", async t => {
  const [a, b, c, d, e] = [9, 5, 2, 1, 0.5].map(hours => ago(hours * HOUR));
  const { faster, uploads } = await computer(t, { "one.jsonl": line("a", a) });
  await runSync({});
  const two = join(await secondFolder(), "two.jsonl");
  await writeFile(two, line("b", b));
  await runSync({});
  await appendFile(join(process.env.HOME, ".claude", "projects", "demo", "one.jsonl"), line("d", d) + line("e", e));
  await appendFile(two, line("c", c));
  faster.push({ dailyBuckets: [{ perModel: { [MODEL]: { messageCount: 1 } } }], windowEnd: d, windowEndKey: hashWatermark("d:r"), windowStart: d });
  await runSync({});
  await runSync({});
  assert.deepEqual(order(uploads).map(([from, , earlier]) => [from, earlier]), [[a, undefined], [b, undefined], [d, undefined], [e, undefined], [c, true]]);
});

test("usage of a second log folder does not go up again when faster syncs sent both folders", async t => {
  const [a, b, c, d] = [9, 5, 2, 1].map(hours => ago(hours * HOUR));
  const { faster, uploads } = await computer(t, { "one.jsonl": line("a", a) });
  await runSync({});
  const two = join(await secondFolder(), "two.jsonl");
  await writeFile(two, line("b", b));
  await runSync({});
  await appendFile(join(process.env.HOME, ".claude", "projects", "demo", "one.jsonl"), line("d", d));
  await appendFile(two, line("c", c));
  faster.push({ dailyBuckets: [{ perModel: { [MODEL]: { messageCount: 2 } } }], windowEnd: d, windowEndKey: hashWatermark("d:r"), windowStart: c });
  await assert.rejects(runSync({}), /another sync of this computer/);
  await runSync({});
  assert.deepEqual(order(uploads).map(([from]) => from), [a, b, c]);
});

test("a response that a second log folder still waits for goes up later", async t => {
  const [a, b, sent] = [ago(HOUR), ago(4 * MINUTE), ago(2 * MINUTE)];
  const { uploads } = await computer(t, { "one.jsonl": request(ago(3 * MINUTE)) + line("sent", sent) });
  await runSync({});
  const two = join(await secondFolder(), "two.jsonl");
  await writeFile(two, line("a", a) + request(ago(5 * MINUTE)));
  await runSync({});
  await appendFile(two, line("b", b));
  // Also when the next sync is for the first folder.
  delete process.env.CLAUDE_CONFIG_DIR;
  await runSync({});
  assert.deepEqual(order(uploads), [[sent, sent, undefined, undefined], [a, a, true, "batch 1"], [b, b, true, "batch 2"]]);
});

test("a background sync reads all files when some recent logs are a copy", async t => {
  const [sent, first, middle, last] = [ago(60 * HOUR), ago(50 * HOUR), ago(49 * HOUR), ago(48 * HOUR)];
  const { project, uploads } = await computer(t, { "sent.jsonl": line("sent", sent), "first.jsonl": line("first", first),
    "middle.jsonl": line("middle", middle).replace('"sessionId":"s"', '"sessionId":"other"'), "last.jsonl": line("last", last) },
  { checkpoint: { lastSyncAt: sent, lastSyncMessageId: "sent:r" }, coverage: { hasData: true, machineWindowEnd: sent, machineWindowKey: null,
    otherComputers: [[{ end: last, messages: 3, start: first }]] } });
  const longAgo = new Date(Date.now() - 200 * HOUR);
  await utimes(join(project, "first.jsonl"), longAgo, longAgo);
  await runSync({ recentOnly: true });
  assert.equal(uploads.length, 0);
});
