import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { streamAllRecords } from "../dist/parse/jsonl.js";
import { dedupe } from "../dist/parse/dedupe.js";

test("path-shaped model names are redacted without losing usage", async () => {
  const root = await mkdtemp(join(tmpdir(), "claudeusage-parser-"));
  try {
    await mkdir(join(root, "project"));
    await writeFile(join(root, "project", "session.jsonl"), JSON.stringify({
      timestamp: "2026-09-27T00:00:00Z", sessionId: "session",
      message: { id: "message", model: "C:\\Users\\private\\models\\local.gguf",
        usage: { input_tokens: 120, output_tokens: 32, cache_read_input_tokens: 900, cache_creation_input_tokens: 80 } },
    }) + "\n");
    const records = [];
    for await (const record of streamAllRecords(root)) records.push(record);
    assert.equal(records.length, 1);
    assert.equal(records[0].model, "local-model");
    assert.equal(records[0].inputTokens, 120);
    assert.equal(records[0].outputTokens, 32);
    assert.equal(records[0].cacheReadTokens, 900);
    assert.equal(records[0].cacheCreateTokens, 80);
    assert.equal(JSON.stringify(records).includes("private"), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

function message(id, output = 4) {
  return JSON.stringify({
    timestamp: "2026-09-27T00:00:00Z",
    message: { id, model: "claude-sonnet-4", usage: { output_tokens: output } },
  }) + "\n";
}

test("sync and doctor scan parent and subagent transcripts and skip tool results", async (t) => {
  const config = await mkdtemp(join(tmpdir(), "claudeusage-transcripts-"));
  t.after(() => rm(config, { recursive: true, force: true }));
  const projects = join(config, "projects");
  const project = join(projects, "project");
  const agents = join(project, "session", "subagents");
  const results = join(project, "session", "tool-results");
  await mkdir(agents, { recursive: true });
  await mkdir(results);
  await writeFile(join(project, "session.jsonl"), message("parent") + message("shared", 1));
  await writeFile(join(agents, "agent-one.jsonl"), message("child") + message("shared", 8));
  await writeFile(join(agents, "agent-empty.jsonl"), "");
  await writeFile(join(results, "tool.jsonl"), message("tool-result"));
  const records = [];
  for await (const record of streamAllRecords(projects)) records.push(record);
  assert.deepEqual(dedupe(records).map((record) => [record.messageId, record.outputTokens]), [
    ["child", 4], ["parent", 4], ["shared", 8],
  ]);

  const cli = fileURLToPath(new URL("../bin/cli.js", import.meta.url));
  const report = execFileSync(process.execPath, [cli, "doctor"], {
    encoding: "utf8",
    env: { ...process.env, CLAUDE_CONFIG_DIR: config, CLAUDEUSAGE_CONFIG_DIR: config },
  });
  assert.match(report, /JSONL files scanned:\s+3\b/);
  assert.match(report, /usage records:\s+4\b/);
  assert.match(report, /after dedupe:\s+3\b/);
});

test("discovery skips linked files and directories", { skip: process.platform === "win32" }, async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), "claudeusage-symlinks-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const projects = join(tmp, "projects");
  const project = join(projects, "project");
  const session = join(project, "session");
  const other = join(tmp, "other");
  await mkdir(session, { recursive: true });
  await mkdir(other);
  const outsideLog = join(other, "agent-outside.jsonl");
  await writeFile(outsideLog, message("outside"));
  await symlink(other, join(projects, "linked-project"));
  await symlink(outsideLog, join(project, "linked.jsonl"));
  await symlink(other, join(session, "subagents"));
  const records = [];
  for await (const record of streamAllRecords(projects)) records.push(record);
  assert.deepEqual(records, []);
});
