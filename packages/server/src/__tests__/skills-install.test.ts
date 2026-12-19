import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, symlinkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { installSkillSet } from "../skills-install.js";
import { resolvePaths } from "../paths.js";
import { installClientSkills } from "../setup-clients.js";

test("skill installs skip identical copies and describe upgrades without guessing who changed them", async t => {
  const home = mkdtempSync(path.join(os.tmpdir(), "vibe-skills-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const paths = resolvePaths({ home, userHome: path.join(home, "folder".repeat(15)) });
  paths.skillsDir = path.join(home, "bundled");
  const skill = path.join(paths.skillsDir, "vibe-edit", "SKILL.md");
  mkdirSync(path.dirname(skill), { recursive: true });
  writeFileSync(skill, "First edition");
  const install = () => installClientSkills(paths, { target: "agents" });
  await install();
  const same = await install();
  assert.deepEqual(same.results[0].unchanged, ["vibe-edit"]);
  assert.deepEqual(same.results[0].backups, []);
  assert.doesNotMatch(same.message, /saved/i);
  writeFileSync(skill, "Second edition");
  const next = await install();
  assert.doesNotMatch(next.message, /edited/i);
  const [backup] = next.results[0].backups;
  assert.equal(readFileSync(path.join(backup, "SKILL.md"), "utf8"), "First edition");
  const label = next.paths[0].replace(/[\\/:]+/g, "_").replace(/^_+/, "");
  assert.equal(path.basename(path.dirname(backup)), label.slice(0, 80));
});

function fixture(t: TestContext) {
  const home = mkdtempSync(path.join(os.tmpdir(), "vibe-skill-history-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const paths = resolvePaths({ home, userHome: home });
  paths.skillsDir = path.join(home, "bundle");
  const dir = path.join(home, ".agents", "skills");
  const put = (root: string, name: string, content: string) => {
    const folder = path.join(root, name);
    mkdirSync(folder, { recursive: true });
    const file = path.join(folder, "SKILL.md");
    writeFileSync(file, content);
    return file;
  };
  const manifest = path.join(paths.skillsDir, "retired.json");
  const install = (dryRun = false) => installSkillSet(paths, dir, { set: "all", dryRun });
  put(paths.skillsDir, "vibe-edit", "current");
  return { paths, dir, put, manifest, install };
}

test("an edited skill stays in place through upgrades and dry runs and the CLI result names it", async t => {
  const { paths, dir, put, install } = fixture(t);
  await install();
  const file = put(dir, "vibe-edit", "current plus local edits");
  put(paths.skillsDir, "vibe-edit", "next");
  for (const dryRun of [true, false, false]) {
    const result = await installClientSkills(paths, { target: "agents", dryRun });
    assert.equal(result.installedCount, 0);
    assert.match(result.message, /keep|kept/i);
    assert.match(result.message, /vibe-edit/);
    assert.deepEqual(result.results[0].kept, ["vibe-edit"]);
    assert.equal(result.results[0].changed, false);
    assert.deepEqual(result.results[0].backups, []);
    assert.equal(readFileSync(file, "utf8"), "current plus local edits");
  }
});

test("pre-receipt upgrades and retirements require an exact hash for that name and no extra files", async t => {
  const { dir, put, manifest, install } = fixture(t);
  const hash = createHash("sha256").update("original").digest("hex");
  const current = put(dir, "vibe-edit", "original");
  const original = put(dir, "vibe-edit-old", "original");
  const custom = put(dir, "vibe-edit-custom", "different");
  const extra = put(dir, "vibe-edit-extra", "original");
  const note = path.join(path.dirname(extra), "notes.md");
  writeFileSync(note, "notes");
  writeFileSync(manifest, JSON.stringify({
    previous: { "vibe-edit": [hash] },
    retired: { "vibe-edit-old": [hash], "vibe-edit-custom": [hash], "vibe-edit-extra": [hash] },
  }));
  for (const dryRun of [true, false]) {
    const result = await install(dryRun);
    assert.deepEqual(result.updated, ["vibe-edit"]);
    assert.deepEqual(result.retired, ["vibe-edit-old"]);
    assert.deepEqual(result.kept, ["vibe-edit-custom", "vibe-edit-extra"]);
    assert.equal(result.backups.length, dryRun ? 0 : 2);
    for (const backup of result.backups) assert.equal(readFileSync(path.join(backup, "SKILL.md"), "utf8"), "original");
    assert.equal(existsSync(original), dryRun);
    assert.equal(readFileSync(current, "utf8"), dryRun ? "original" : "current");
    assert.equal(readFileSync(custom, "utf8"), "different");
    assert.equal(readFileSync(extra, "utf8"), "original");
    assert.equal(readFileSync(note, "utf8"), "notes");
  }
  assert.equal((await install()).changed, false);
});

test("unknown and linked copies are never adopted or replaced", { skip: process.platform === "win32" }, async t => {
  const { paths, dir, put, install } = fixture(t);
  const custom = put(dir, "vibe-edit", "unknown");
  const target = put(paths.home, "outside", "older");
  put(paths.skillsDir, "vibe-edit-linked", "new");
  symlinkSync(path.dirname(target), path.join(dir, "vibe-edit-linked"));
  const result = await install();
  assert.deepEqual(result.kept, ["vibe-edit", "vibe-edit-linked"]);
  assert.equal(readFileSync(custom, "utf8"), "unknown");
  assert.equal(readFileSync(target, "utf8"), "older");
  assert.equal(result.changed, false);
});

test("retirement names cannot leave the skill folder", async t => {
  const { dir, manifest, install } = fixture(t);
  writeFileSync(manifest, JSON.stringify({ previous: {}, retired: { "../other": [] } }));
  await assert.rejects(install(), /Invalid skill history/);
  assert.equal(existsSync(dir), false);
});
