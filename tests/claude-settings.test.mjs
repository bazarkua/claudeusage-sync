import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { addHooks, hasHooks, removeHooks } from "../dist/auto/claude-settings.js";

async function folder(t) {
  // A space and a % must survive the way into the hook command and back.
  const dir = await mkdtemp(join(tmpdir(), "claude 100% "));
  process.env.CLAUDEUSAGE_CONFIG_DIR = dir;
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, file: join(dir, "settings.json") };
}

const other = { type: "command", command: "say done" };
const originals = {
  "no hooks, tabs": '{\n\t"model": "opus",\n\t"permissions": {\n\t\t"allow": [\n\t\t\t"Bash(ls:*)"\n\t\t]\n\t}\n}',
  "hooks of the member, Windows line ends": JSON.stringify({
    env: { A: "1" }, hooks: { SessionEnd: [{ hooks: [other] }], Stop: [{ matcher: "", hooks: [other] }] }, cleanupPeriodDays: 90,
  }, null, 4).replaceAll("\n", "\r\n") + "\r\n",
  // A list on one line, a number with more digits than JavaScript keeps, keys that are there twice, and an empty list.
  "an unusual look": '{\n  "allow": ["a", "b"], "id": 12345678901234567890,\n  "id": 12345678901234567891,\n  "hooks": {},\n  "hooks": {"SessionEnd": [ ], "Stop":[]}}',
  "one line": '{"model":"opus"}',
  "nothing": "{}",
};
for (const [name, original] of Object.entries(originals)) {
  test(`hooks go in once and come out without a trace: ${name}`, async (t) => {
    const { dir, file } = await folder(t);
    await writeFile(file, original);
    await chmod(file, 0o664);
    await addHooks(dir);
    const once = await readFile(file, "utf8");
    assert.equal(await hasHooks(dir), true);
    const { args, async: background, command } = JSON.parse(once).hooks.SessionEnd.at(-1).hooks[0];
    assert.deepEqual([command, background], [process.platform === "win32" ? "node" : "/bin/sh", true]);
    // Windows cannot import a plain path such as C:\Users, so the hook needs an address.
    assert.match(args.at(-2), /^file:\/\/\/.*claude%20100%25%20.*\/\.claudeusage\/app\/dist\/auto\/hook\.js$/);
    assert.deepEqual(Object.keys(JSON.parse(once)).filter((key) => key !== "hooks"),
      Object.keys(JSON.parse(original)).filter((key) => key !== "hooks"));
    await addHooks(dir);
    assert.equal(await readFile(file, "utf8"), once);
    await removeHooks(dir);
    assert.equal(await readFile(file, "utf8"), original);
    assert.equal(await hasHooks(dir), false);
    if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o664);
  });
}

test("a hook that the member put next to ours stays when ours goes", async (t) => {
  const { dir, file } = await folder(t);
  await addHooks(dir);
  const settings = JSON.parse(await readFile(file, "utf8"));
  settings.hooks.SessionEnd[0].hooks.push(other);
  await writeFile(file, JSON.stringify(settings));
  await removeHooks(dir);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { hooks: { SessionEnd: [{ hooks: [other] }] } });
});

test("a linked settings file stays a link", { skip: process.platform === "win32" }, async (t) => {
  const { dir, file } = await folder(t);
  await mkdir(join(dir, "dotfiles"));
  await writeFile(join(dir, "dotfiles", "claude.json"), "{}");
  await symlink(join("dotfiles", "claude.json"), file);
  await addHooks(dir);
  assert.equal((await lstat(file)).isSymbolicLink(), true);
  assert.equal("hooks" in JSON.parse(await readFile(join(dir, "dotfiles", "claude.json"), "utf8")), true);
});

for (const broken of ['{ "model": "opus", }', Buffer.from('{"model":"\xe9"}', "latin1"), "[]", '{"hooks":[]}', '{"hooks":{"SessionStart":{}}}']) {
  test(`settings that we do not understand stay as they are: ${broken}`, async (t) => {
    const { dir, file } = await folder(t);
    await writeFile(file, broken);
    await assert.rejects(addHooks(dir), /settings\.json/);
    assert.deepEqual(await readFile(file), Buffer.from(broken));
  });
}
