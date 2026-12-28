import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";

import { installedVersion, removeApp } from "../dist/auto/app-copy.js";
import { isDue, runGap } from "../dist/auto/schedule.js";
import { isForOtherAccount } from "../dist/auto/state.js";
import { readConfig, writeConfig } from "../dist/auth/config.js";
import { pausedLine, turnAutoOn } from "../dist/commands/auto.js";
import { runUnlink } from "../dist/commands/unlink.js";

const HOUR = 3_600_000;
// A new day makes an upload due earlier. Here it is always about 11 o'clock, so that no test meets it.
const ahead = 11 - new Date().getUTCHours();
process.env.TZ = `Etc/GMT${ahead > 0 ? "-" : "+"}${Math.abs(ahead)}`;
const CLI = new URL("../bin/cli.js", import.meta.url).pathname;
const NOW = Date.parse("2026-12-23T12:00:00.000Z");
const at = (hours, from = Date.now()) => new Date(from + hours * HOUR).toISOString();

test("a background upload starts only when it is due", () => {
  const due = (event, state) => isDue(state, event, NOW);
  const stopped = (ranAt, nextAt) => ({ lastGoodAt: at(-13, NOW), lastRun: { at: at(ranAt, NOW), result: "unfinished" }, nextAt: at(nextAt, NOW) });
  assert.deepEqual({
    "never ran": [due("end", {}), due("start", {})],
    "ran 5 hours ago": [due("end", { nextAt: at(1, NOW), lastGoodAt: at(-5, NOW) }), due("start", { nextAt: at(1, NOW), lastGoodAt: at(-5, NOW) })],
    "ran 7 hours ago": [due("end", { nextAt: at(-1, NOW), lastGoodAt: at(-7, NOW) }), due("start", { nextAt: at(-1, NOW), lastGoodAt: at(-7, NOW) })],
    "ran 21 hours ago": [due("end", { nextAt: at(-15, NOW), lastGoodAt: at(-21, NOW) }), due("start", { nextAt: at(-15, NOW), lastGoodAt: at(-21, NOW) })],
    "needs a sign-in": [due("end", { nextAt: at(-9, NOW), paused: "sign-in" }), due("start", { paused: "sign-in" })],
    "the clock was a year ahead": [due("end", { nextAt: at(9_000, NOW), lastGoodAt: at(8_994, NOW) }), due("start", { nextAt: at(9_000, NOW), lastGoodAt: at(8_994, NOW) })],
    "stopped, before its pause is over": [due("end", stopped(-0.2, 0.05)), due("start", stopped(-0.2, 0.05))],
    "stopped an hour ago": [due("end", stopped(-1, -0.75)), due("start", stopped(-1, -0.75))],
    "stopped 7 hours ago": [due("end", stopped(-7, -6.75)), due("start", stopped(-7, -6.75))],
    "stopped with a clock a year ahead": [due("end", stopped(9_000, 9_000.25)), due("start", stopped(9_000, 9_000.25))],
  }, {
    "never ran": [true, true],
    "ran 5 hours ago": [false, false],
    "ran 7 hours ago": [true, false],
    "ran 21 hours ago": [true, true],
    "needs a sign-in": [false, false],
    "the clock was a year ahead": [true, true],
    "stopped, before its pause is over": [false, false],
    "stopped an hour ago": [false, true],
    "stopped 7 hours ago": [true, true],
    "stopped with a clock a year ahead": [true, true],
  });
});

test("the next upload waits 6 hours, or until the next day, or an hour during a battle", () => {
  const morning = new Date(2026, 11, 23, 10, 0);
  const evening = new Date(2026, 11, 23, 21, 30);
  assert.deepEqual([runGap(0, morning), runGap(0, evening), runGap(1, morning), runGap(1, evening)].map((ms) => ms / HOUR), [6, 2.5, 1, 1]);
});

// A linked computer with one new record and auto upload on. The server answers coverage and
// uploads with the given functions and keeps what it was asked.
async function linkedComputer(t, { coverage, ingest } = {}) {
  const root = await mkdtemp(join(tmpdir(), "auto-home-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const claude = join(root, "claude");
  for (const name of ["CLAUDEUSAGE_CONFIG_DIR", "HOME", "USERPROFILE"]) process.env[name] = root;
  process.env.CLAUDE_CONFIG_DIR = claude;
  await mkdir(join(claude, "projects", "demo"), { recursive: true });
  const usage = (id, hours) => JSON.stringify({ timestamp: at(hours), messageId: id, model: "claude-sonnet-4-6", usage: { input_tokens: 3 } });
  await writeFile(join(claude, "projects", "demo", "a.jsonl"), usage("one", -1));
  const requests = [];
  const uploads = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push(request.url.split("?")[0]);
    if (request.method === "POST") uploads.push(JSON.parse(body));
    const answer = request.method === "POST" ? ingest : coverage;
    const [status, reply, headers] = await (answer?.() ?? [200, request.method === "POST"
      ? { accepted: true, messageCount: 1, newRecords: 1, updatedAt: at(0), userId: "test" }
      : { accountWindowEnd: null, hasData: false, machineWindowEnd: null, plan: { allowed: true, trial: false, until: null } }]);
    response.writeHead(status, headers);
    response.end(JSON.stringify(reply));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const apiBase = `http://127.0.0.1:${server.address().port}`;
  await writeConfig({ apiBase, token: `cu_live_${randomBytes(24).toString("hex")}`, username: "member" });
  await turnAutoOn();
  const files = { config: join(root, ".claudeusage", "config.json"), lock: join(root, ".claudeusage", "auto.lock"),
    settings: join(claude, "settings.json"), state: join(root, ".claudeusage", "auto.json") };
  const readState = async () => JSON.parse(await readFile(files.state, "utf8"));
  return { apiBase, claude, files, readState, requests, server, uploads, usage };
}

// Runs the hook as Claude Code does: the command from the settings file, in a project folder. The
// project's environment names another server, which must never get the token, and its PATH has no
// Node, as in a session that the desktop app started.
async function endSession({ claude, files }, nodeFolder = dirname(process.execPath), event = "SessionEnd") {
  const { hooks } = JSON.parse(await readFile(files.settings, "utf8"));
  const [{ args, command }] = hooks[event][0].hooks;
  // An empty home folder: a bug here must not reach the real sign-in of whoever runs this test.
  const home = join(claude, "home");
  await mkdir(home, { recursive: true });
  const env = { ...process.env, CLAUDEUSAGE_API: "http://127.0.0.1:9", HOME: home, USERPROFILE: home };
  if (process.platform !== "win32") env.PATH = "/nowhere";
  delete env.CLAUDEUSAGE_CONFIG_DIR;
  const hook = spawnSync(command, args.map((arg) => arg === dirname(process.execPath) ? nodeFolder : arg), { cwd: claude, encoding: "utf8", env });
  assert.deepEqual([hook.status, hook.stdout, hook.stderr], [0, "", ""]);
}

async function finished({ files, readState }) {
  for (let tries = 0; tries < 400; tries += 1) {
    await wait(50);
    const { lastRun } = await readState();
    if (lastRun && lastRun.result !== "unfinished" && !(await exists(files.lock))) return readState();
  }
  throw new Error("The background run did not finish.");
}

const exists = (path) => access(path).then(() => true, () => false);

test("the end of a session uploads new usage without a word, and the next one waits", async (t) => {
  const computer = await linkedComputer(t);
  // The answer comes at the very end, as with `claude -p`.
  await writeFile(join(computer.claude, "projects", "demo", "a.jsonl"), [{ timestamp: at(-0.001), type: "user" },
    { timestamp: at(0), message: { id: "one", model: "claude-sonnet-4-6", stop_reason: "end_turn", usage: { input_tokens: 3 } } }]
    .map((line) => JSON.stringify(line)).join("\n"));
  await endSession(computer);
  const { lastRun, nextAt, paused } = await finished(computer);
  assert.deepEqual([lastRun.result, paused], ["uploaded", undefined]);
  assert.ok(Math.abs(Date.parse(nextAt) - Date.now() - 6 * HOUR) < 60_000);
  assert.deepEqual(computer.uploads.map((upload) => upload.trigger), ["auto"]);
  const asked = computer.requests.length;
  await endSession(computer);
  await wait(500);
  assert.equal(computer.requests.length, asked);
});

test("a live battle makes the next upload due after an hour, and a sync by hand tells about the arena", async (t) => {
  let arena = { live: [at(40), at(90)], news: 1, offers: 1 };
  const computer = await linkedComputer(t, { coverage: () => [200,
    { accountWindowEnd: null, hasData: false, machineWindowEnd: null, plan: { allowed: true, trial: false, until: null }, arena }] });
  const hoursToNext = async () => Math.round((Date.parse((await computer.readState()).nextAt) - Date.now()) / HOUR);
  await endSession(computer);
  await finished(computer);
  assert.equal(await hoursToNext(), 1);

  process.env.CLAUDEUSAGE_API = computer.apiBase;
  t.after(() => { delete process.env.CLAUDEUSAGE_API; });
  const sync = async () => (await promisify(execFile)(process.execPath, [CLI])).stdout;
  assert.match(await sync(), /arena: 1 open battle offer, 2 live battles, 1 new answer or result, https:\/\/www\.claudeusage\.com\/arena\n/);
  assert.equal(await hoursToNext(), 1);
  arena = { live: [], news: 0, offers: 0 };
  assert.doesNotMatch(await sync(), /arena/);
  assert.equal(await hoursToNext(), 6);
});

test("without a Claude Code folder, auto on says what to do and saves nothing", async (t) => {
  const { claude, files } = await linkedComputer(t);
  await rm(claude, { recursive: true });
  await rm(files.state);
  await assert.rejects(turnAutoOn(), /There is no folder .*claude\. Start Claude Code once/);
  assert.equal(await exists(files.state), false);
});

test("a hook without Node or without our files does not fail", { skip: process.platform === "win32" }, async (t) => {
  const computer = await linkedComputer(t);
  await endSession(computer, "/nowhere");
  await rm(join(dirname(computer.files.state), "app"), { recursive: true });
  await endSession(computer);
  await wait(500);
  assert.deepEqual(computer.requests, []);
});

test("a broken status file costs one early upload, not one at every session end", async (t) => {
  const computer = await linkedComputer(t);
  await writeFile(computer.files.state, '{"answer":"y');
  await endSession(computer);
  for (let tries = 0; tries < 400 && !computer.uploads.length; tries += 1) await wait(50);
  await wait(500);
  const { answer, nextAt } = await computer.readState();
  assert.equal(answer, "yes");
  assert.ok(Math.abs(Date.parse(nextAt) - Date.now() - 6 * HOUR) < 60_000);
});

const noPlan = { hasData: true, accountWindowEnd: null, machineWindowEnd: null, plan: { allowed: false, trial: false, until: null } };
for (const [name, answers, result, paused, hours, uploads] of [
  ["rejected token", { coverage: () => [401, {}] }, "sign-in", "sign-in", 0, 0],
  ["no plan", { coverage: () => [200, noPlan] }, "plan", "plan", 24, 0],
  ["no plan, on a server that says it only to the upload", { coverage: () => [200, { ...noPlan, hasData: false, plan: undefined }],
    ingest: () => [403, { error: "billing_required", detail: "Open billing." }] }, "plan", "plan", 24, 1],
  ["too many requests", { coverage: () => [429, {}, { "retry-after": "7200" }] }, "busy", undefined, 2, 0],
  ["server error", { ingest: () => [500, {}] }, "failed", undefined, 6, 1],
]) {
  test(`a background run that cannot upload stops in silence: ${name}`, async (t) => {
    const computer = await linkedComputer(t, answers);
    await endSession(computer);
    const state = await finished(computer);
    assert.deepEqual([state.lastRun.result, state.paused], [result, paused]);
    assert.ok(Math.abs(Date.parse(state.nextAt) - Date.now() - hours * HOUR) < 60_000);
    assert.equal(computer.uploads.length, uploads);
    // A sign-in would start here, and open the browser.
    assert.equal(computer.requests.includes("/api/cli/auth/start"), false);
  });
}

test("no internet is tried again after an hour, and nothing new does not hide a missing plan", async (t) => {
  const window = { hasData: true, accountWindowEnd: at(0), machineWindowEnd: at(0) };
  const computer = await linkedComputer(t, { coverage: () => [200, window] });
  await writeFile(computer.files.state, JSON.stringify({ ...await computer.readState(), paused: "plan" }));
  await endSession(computer);
  const quiet = await finished(computer);
  assert.deepEqual([quiet.lastRun.result, quiet.paused], ["nothing-new", "plan"]);

  computer.server.closeAllConnections();
  await new Promise((resolve) => computer.server.close(resolve));
  await writeFile(computer.files.state, JSON.stringify({ answer: "yes", claudeDir: computer.claude }));
  await endSession(computer);
  const offline = await finished(computer);
  assert.equal(offline.lastRun.result, "offline");
  assert.ok(Math.abs(Date.parse(offline.nextAt) - Date.now() - HOUR) < 60_000);
});

test("after a run that was stopped, the next session start uploads, and the session end does not try", { timeout: 30_000 }, async (t) => {
  let asked;
  let isSilent = true;
  const computer = await linkedComputer(t, { coverage: () => { asked?.(); return isSilent ? new Promise(() => {}) : undefined; } });
  const stopRunAt = async (event) => {
    const firstQuestion = new Promise((resolve) => { asked = resolve; });
    const run = spawn(process.execPath, [join(dirname(computer.files.state), "app", "dist", "auto", "run.js"), event], { stdio: "ignore" });
    await firstQuestion;
    run.kill("SIGKILL");
    await once(run, "exit");
    const { lastRun, nextAt } = await computer.readState();
    assert.equal(lastRun.result, "unfinished");
    return Math.round((Date.parse(nextAt) - Date.now()) / 60_000);
  };
  // The last good upload is not old, so without the stopped run a session start would do nothing.
  const passTime = async (lastRun) => {
    await writeFile(computer.files.lock, "");
    await utimes(computer.files.lock, new Date(at(-1)), new Date(at(-1)));
    await writeFile(computer.files.state, JSON.stringify({ answer: "yes", claudeDir: computer.claude, lastGoodAt: at(-7), lastRun, nextAt: at(-0.01) }));
  };
  assert.equal(await stopRunAt("start"), 60);
  await passTime();
  assert.equal(await stopRunAt("end"), 15);
  await passTime({ at: at(-1), result: "unfinished" });
  isSilent = false;
  const { length } = computer.requests;
  await endSession(computer);
  await wait(500);
  assert.equal(computer.requests.length, length);
  await endSession(computer, dirname(process.execPath), "SessionStart");
  assert.equal((await finished(computer)).lastRun.result, "uploaded");
  // Without a stopped run, the session end is the one that uploads.
  await passTime();
  await endSession(computer);
  await finished(computer);
});

// The silent request itself ends after 30 seconds. The run must not wait for it, nor for a disk that does
// not answer. When all four file threads of Node wait for that disk, nothing can be saved either.
for (const [name, blockedThreads, expected] of [
  ["says so and frees its lock", 0, ["failed", "it took longer than 10 minutes", 360, false]],
  ["ends when one file step never does", 1, ["failed", "it took longer than 10 minutes", 360, false]],
  ["ends when the disk does not answer at all", 4, ["unfinished", undefined, 15, true]],
]) {
  const options = { skip: process.platform === "win32" && blockedThreads > 0, timeout: 20_000 };
  test(`a run that takes longer than 10 minutes ${name}`, options, async (t) => {
    const computer = await linkedComputer(t, { coverage: () => new Promise(() => {}) });
    // Nobody writes to this pipe, so opening it never ends.
    const pipe = join(computer.claude, "pipe");
    if (blockedThreads) spawnSync("mkfifo", [pipe]);
    // Makes the 10 minutes of the run one second, and the 11 minutes four. The threads get busy with the
    // first request, because before it the run saves that it began.
    const preload = `import { open } from "node:fs"; import { syncBuiltinESMExports } from "node:module"; import timers from "node:timers/promises";
      const [ask, wait, later] = [fetch, timers.setTimeout, setTimeout];
      timers.setTimeout = (ms, ...rest) => wait(ms === 600_000 ? 1_000 : ms, ...rest);
      syncBuiltinESMExports();
      globalThis.setTimeout = (run, ms, ...rest) => later(run, ms === 660_000 ? 4_000 : ms, ...rest);
      globalThis.fetch = (...request) => {
        for (let i = 0; i < ${blockedThreads}; i += 1) open(${JSON.stringify(pipe)}, () => {});
        return ask(...request);
      };`;
    const run = spawn(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(preload)}`,
      join(dirname(computer.files.state), "app", "dist", "auto", "run.js"), "end"], { stdio: "ignore" });
    t.after(() => run.kill("SIGKILL"));
    await once(run, "exit");
    const { lastRun, nextAt } = await computer.readState();
    const minutes = Math.round((Date.parse(nextAt) - Date.now()) / 60_000);
    assert.deepEqual([lastRun.result, lastRun.detail, minutes, await exists(computer.files.lock)], expected);
  });
}

test("unlink during a background run is final", async (t) => {
  let answer;
  const asked = new Promise((resolve) => { answer = resolve; });
  let release;
  const computer = await linkedComputer(t, { ingest: () => { answer(); return new Promise((resolve) => { release = resolve; }); } });
  t.mock.method(console, "log", () => {});
  await endSession(computer);
  await asked;
  await runUnlink();
  release([200, { accepted: true, messageCount: 1, newRecords: 1, updatedAt: at(0), userId: "test" }]);
  await wait(1_000);
  const folders = join(computer.files.config, "..", "log-folders.json");
  assert.deepEqual(await Promise.all([computer.files.config, computer.files.state, folders].map(exists)), [false, false, false]);
  assert.deepEqual(JSON.parse(await readFile(computer.files.settings, "utf8")), {});
});

test("the saved sign-in is never half written, and a broken one is not taken for a missing one", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  process.env.CLAUDEUSAGE_CONFIG_DIR = root;
  assert.equal(await readConfig(), null);
  const config = { apiBase: "https://claudeusage.com", token: `cu_live_${"0".repeat(48)}`, username: "member".repeat(500) };
  await writeConfig(config);
  let writing = true;
  const writer = (async () => { for (let i = 0; i < 200; i += 1) await writeConfig(config); writing = false; })();
  while (writing) assert.equal((await readConfig()).apiBase, "https://www.claudeusage.com");
  await writer;
  const file = join(root, ".claudeusage", "config.json");
  if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600);
  await writeFile(file, '{"apiBase"');
  await assert.rejects(readConfig(), /unlink/);
});

test("status tells an upload apart from the newest message and sees what still waits", async (t) => {
  const computer = await linkedComputer(t);
  const status = async () => (await promisify(execFile)(process.execPath, [CLI, "status"])).stdout;
  assert.match(await status(), /Last upload +never\nOn this computer +newer usage waits/);
  const config = await readConfig();
  await writeConfig({ ...config, lastSyncAt: at(-1), lastUploadAt: at(-0.1) });
  // The second line belongs to the uploaded message, only its time is later.
  await writeFile(join(computer.claude, "projects", "demo", "a.jsonl"), `${computer.usage("one", -1.01)}\n${computer.usage("one", -0.9)}`);
  assert.match(await status(), /Last upload +6 minutes ago .*\nOn this computer +no newer usage\nAuto upload +on, .*\n.*\nPlan +active\n\nNothing to do/);
  const newLog = join(computer.claude, "projects", "demo", "b.jsonl");
  await writeFile(newLog, computer.usage("failed", -0.5).replace('"input_tokens":3', '"input_tokens":0'));
  assert.match(await status(), /On this computer +no newer usage\n/);
  await writeFile(newLog, computer.usage("two", 0));
  assert.match(await status(), /only usage from the last 30 minutes waits for the next upload\n[^]*\nNothing to do/);
  await writeFile(newLog, computer.usage("two", -0.5));
  await rm(computer.files.settings);
  computer.server.closeAllConnections();
  await new Promise((resolve) => computer.server.close(resolve));
  const offline = await status();
  assert.match(offline, /newer usage waits for upload\nAuto upload +off\nPlan +could not check \(no connection to the site\)\n\nRun npx claudeusage-sync\. /);
  assert.doesNotMatch(offline, /cu_live_/);
});

test("a second log folder has older usage that waits, and the hooks stay in the first one", async (t) => {
  const computer = await linkedComputer(t);
  process.env.CLAUDEUSAGE_API = computer.apiBase;
  t.after(() => { delete process.env.CLAUDEUSAGE_API; });
  const run = async (...args) => (await promisify(execFile)(process.execPath, [CLI, ...args])).stdout;
  await run();
  const second = process.env.CLAUDE_CONFIG_DIR = join(computer.claude, "..", "second");
  await mkdir(join(second, "projects", "demo"), { recursive: true });
  await writeFile(join(second, "projects", "demo", "b.jsonl"), computer.usage("two", -30));
  assert.match(await run("status"), /newer usage waits for upload\nAuto upload +on, /);
  // A sync by hand replaces the older copy that the hooks start.
  const copy = join(computer.files.config, "..", "app", "package.json");
  await writeFile(copy, JSON.stringify({ ...JSON.parse(await readFile(copy, "utf8")), version: "0.6.0" }));
  assert.match(await run(), /auto upload now runs version/);
  assert.equal(await exists(join(second, "settings.json")), false);
});

test("auto upload belongs to the account that turned it on", async (t) => {
  let ingest;
  const computer = await linkedComputer(t, { ingest: () => ingest?.() });
  process.env.CLAUDEUSAGE_API = computer.apiBase;
  t.after(() => { delete process.env.CLAUDEUSAGE_API; });
  const run = async (...args) => (await promisify(execFile)(process.execPath, [CLI, ...args])).stdout;
  const first = { ...await readConfig(), userId: "first" };
  await writeConfig(first);
  await run("auto", "on");
  // Another account signs in, for example with an older version, which does not pause.
  await writeConfig({ ...first, token: `cu_live_${"2".repeat(48)}`, userId: "second" });
  await endSession(computer);
  assert.equal((await finished(computer)).paused, "sign-in");
  assert.equal(computer.uploads.length, 0);
  // Its sync of another log folder does not change that.
  const second = process.env.CLAUDE_CONFIG_DIR = join(computer.claude, "..", "second");
  await mkdir(join(second, "projects", "demo"), { recursive: true });
  await writeFile(join(second, "projects", "demo", "b.jsonl"), computer.usage("two", -2));
  assert.match(await run(), /Auto upload is paused\. It starts again when you sync .*claude by hand: CLAUDE_CONFIG_DIR=/);
  assert.match(await run("status"), /Auto upload is paused\. It starts again when you sync/);
  const paused = await computer.readState();
  // Versions before 0.6.2 did not save the account, so nobody knows whose the folder with the hooks is.
  // It pauses before the upload, which can fail.
  await writeFile(computer.files.state, JSON.stringify({ ...paused, paused: undefined, userId: undefined }));
  ingest = () => [502, {}];
  await assert.rejects(run(), /ingest failed/);
  assert.equal((await computer.readState()).paused, "sign-in");
  ingest = undefined;
  await run();
  assert.equal((await computer.readState()).paused, "sign-in");
  // A sync by hand of the folder with the hooks is a yes, and so is `auto on`.
  process.env.CLAUDE_CONFIG_DIR = computer.claude;
  for (const args of [[], ["auto", "on"]]) {
    await writeFile(computer.files.state, JSON.stringify(paused));
    await run(...args);
    const state = await computer.readState();
    assert.deepEqual([paused.paused, state.paused, state.userId], ["sign-in", undefined, "second"]);
  }
  // Another account signs in while this folder uploads.
  await writeFile(join(computer.claude, "projects", "demo", "c.jsonl"), computer.usage("three", -0.6));
  ingest = async () => {
    await writeConfig(first);
    return [200, { accepted: true, messageCount: 1, newRecords: 1, updatedAt: at(0), userId: "test" }];
  };
  await run();
  const { paused: reason, userId } = await computer.readState();
  assert.deepEqual([reason, userId], ["sign-in", "second"]);
});

test("the text about the pause names the folder when a plain command would sync another one", () => {
  const usual = join(homedir(), ".claude");
  const command = (dir, current) => {
    if (current) process.env.CLAUDE_CONFIG_DIR = current;
    else delete process.env.CLAUDE_CONFIG_DIR;
    return pausedLine("sign-in", dir).split(" by hand: ")[1];
  };
  assert.deepEqual([command(usual), command(usual, "/work"), command("/work")],
    ["npx claudeusage-sync", `CLAUDE_CONFIG_DIR="${usual}" npx claudeusage-sync`, 'CLAUDE_CONFIG_DIR="/work" npx claudeusage-sync']);
});

test("auto upload stops only when both accounts are known and differ", () => {
  // The account in auto.json, then the one that is signed in.
  const accounts = [[undefined, "b"], ["a", undefined], ["a", "a"], ["a", "b"], ["", "b"]];
  assert.deepEqual(accounts.map(([userId, now]) => isForOtherAccount({ userId }, { userId: now })), [false, false, false, true, true]);
});

test("a sync does not turn auto upload on again after a no", async (t) => {
  const computer = await linkedComputer(t);
  // `auto off` could not take the hooks out of a broken settings file. Later the member repaired it.
  await removeApp();
  await writeFile(computer.files.state, JSON.stringify({ answer: "no" }));
  process.env.CLAUDEUSAGE_API = computer.apiBase;
  t.after(() => { delete process.env.CLAUDEUSAGE_API; });
  await promisify(execFile)(process.execPath, [CLI]);
  assert.equal(computer.uploads.length, 1);
  assert.equal(installedVersion(), undefined);
  assert.equal((await computer.readState()).answer, "no");
});

test("a sync without a terminal asks nothing and changes no settings", async (t) => {
  const computer = await linkedComputer(t);
  await rm(computer.files.settings);
  await rm(computer.files.state);
  process.env.CLAUDEUSAGE_API = computer.apiBase;
  t.after(() => { delete process.env.CLAUDEUSAGE_API; });
  const { stdout } = await promisify(execFile)(process.execPath, [CLI]);
  assert.match(stdout, /synced 1 day-buckets/);
  assert.doesNotMatch(stdout, /auto upload/i);
  assert.equal(await exists(computer.files.settings), false);
  assert.deepEqual(computer.uploads.map((upload) => upload.trigger), ["manual"]);
});
