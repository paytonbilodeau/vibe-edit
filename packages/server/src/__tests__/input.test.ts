import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { promises as fs, existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { createApp, createContext } from "../app.js";
import { sfxParams } from "../schemas-plan.js";
import { resolvePaths } from "../paths.js";
import { validateFlags } from "../cli-flags.js";
import { EXTENSION_COMMANDS } from "../cli-ext.js";

const home = mkdtempSync(path.join(os.tmpdir(), "vibe-args-"));
after(() => rmSync(home, { recursive: true, force: true }));
const paths = resolvePaths({ home, userHome: home });
const ctx = createContext(paths);
const app = createApp(ctx);
const file = path.join(paths.repoRoot, "assets/field-notes.mp4");

test("direct media commands check all inputs before any probe or engine work", async (t) => {
  const blocked = path.join(home, "blocked.mov");
  const open = fs.open;
  t.mock.method(fs, "open", async (source: string, flags: string) => {
    if (source === blocked) throw Object.assign(new Error("denied"), { code: "EPERM" });
    return open(source, flags);
  });
  for (const [cmd, ...args] of [
    ["cut", blocked], ["frame", blocked, "--at", "0"], ["grade", blocked], ["master", file, "--video", blocked],
    ["color-match", file, "--ref", blocked], ["pip", file, blocked], ["multicam", file, file, blocked],
    ["levels", blocked], ["review", blocked, "--ranges", "ranges.json"], ["compose", "plan.json", "--source", blocked],
  ]) {
    await assert.rejects(validateFlags(cmd, args), { code: "FOLDER_ACCESS" }, cmd);
  }
  await validateFlags("cut-words", ["project", blocked]);
  // On export, --source picks the result to export and is never opened as a file.
  for (const source of ["active", "plan"]) await validateFlags("export", ["project", "--source", source]);
  await validateFlags("export", ["project", "--preset", "review", "--source", "active"]);
  await assert.rejects(validateFlags("export", ["project", "--source"]), /--source needs a value/);
});

test("unknown and incomplete flags stop the command before it writes anything", async () => {
  for (const [name, command] of Object.entries(EXTENSION_COMMANDS)) {
    for (const key of command.usage.split(/  +/)[0].match(/--[a-z-]+/g) ?? []) {
      await validateFlags(name, [key, "1"]);
    }
  }
  const out = path.join(home, "out.jpg");
  for (const argv of [
    ["doctor", "--json", "--bogus-value"], ["setup-prompt", "--nope"], ["clients", "--nope"], ["narration-voices", "--nope"],
    ["diagnose", "--out"], ["frame", file, "--at", "-5", "--out", out], ["color-analyze", file, "--at", "9999"],
    ["contact-sheet", file, "--count", "0", "--out", out], ["speed-ramp", file, "--start", "7", "--end", "1", "--out", out],
  ]) {
    const r = spawnSync(process.execPath, [paths.cliPath, ...argv], { encoding: "utf8", env: { ...process.env, VIBE_EDIT_HOME: home } });
    assert.notEqual(r.status, 0, argv.join(" "));
    assert.match(r.stderr, /Accepted: .*--json|needs a value|positive integer|later than|past the end|nonnegative/);
    assert.equal(existsSync(out), false);
    assert.equal(existsSync(path.join(home, "diagnostics")), false);
  }
});

test("bad fields list accepted names and impossible times fail before a job starts", async () => {
  const { id } = await ctx.store.create({ name: "Input", sourceVideoPath: file });
  const send = async (route: string, body: unknown, pattern: RegExp) => {
    const res = await app.request(`/api/projects/${id}/${route}`, { method: "POST", body: JSON.stringify(body) });
    const result = await res.json() as { error: string };
    assert.equal(res.status, 400, route);
    assert.match(result.error, pattern);
  };
  await send("inspect/sound-picture", { atSec: 1, typo: true }, /typo.*Accepted: atSec, windowSec/);
  await send("plan/edits/review", { wrong: [] }, /wrong.*Accepted: .*editIds/);
  await send("takes/missing/select", { takeIndex: 0 }, /takeIndex.*1/);
  await send("inspect/frame", { atSec: 400 }, /atSec.*past the end/);
  await send("ops/speed-ramp", { startSec: 7, endSec: 1 }, /later than/);
  await send("inspect/sheet", { count: 0 }, /count/);
  await send("apply-cut-feedback", { timeoutMs: -1 }, /timeoutMs/);
  await send("export", { format: "srt", preset: "phone" }, /Choose MP4/);
  await send("export", { format: "mp4", preset: "review", channels: "stereo" }, /use mono/);
  assert.equal(ctx.jobs.list(id).length, 0);
});

test("the sound picker returns a file the edit plan can use", async () => {
  const res = await app.request("/api/library/sfx");
  const { sounds } = await res.json() as { sounds: { path: string }[] };
  assert.ok(sounds.length);
  for (const sound of sounds) assert.ok(existsSync(sfxParams.parse({ path: sound.path }).path));
});

test("setup rejects a misspelled option before starting a job", async () => {
  const res = await app.request("/api/setup/run", { method: "POST", body: JSON.stringify({ confrim: true }) });
  assert.equal(res.status, 400);
  assert.match((await res.json() as { error: string }).error, /confrim.*Accepted: confirm, installs/);
  assert.equal(ctx.jobs.list("setup").length, 0);
});
