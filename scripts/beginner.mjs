#!/usr/bin/env node
// Run after npm run bundle. All host files, projects, fixtures and scheduler receipts
// live in one throwaway home. This never registers a task or starts an editor.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const repo = fileURLToPath(new URL("..", import.meta.url));
const build = path.join(repo, "build");
const win = process.platform === "win32";
const full = process.argv.includes("--speech");
const version = JSON.parse(readFileSync(path.join(repo, "package.json"))).version;
const tmp = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ve-")));
const home = path.join(tmp, "First edit");
const at = (...paths) => path.join(home, ...paths);
const read = file => readFileSync(file, "utf8");
const hash = file => createHash("sha256").update(readFileSync(file)).digest("hex");
const write = (file, text) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};
// Windows can expose the same temp folder as a DOS alias and a long path.
// Compare actual targets, including links, using platform path semantics.
const assertInside = file => {
  const target = realpathSync.native(file);
  const rel = path.relative(tmp, target);
  assert.ok(rel && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel),
    "Expected " + path.basename(file) + " under the disposable home. Relative target: " + rel);
};
const keep = ["PATH", "LANG", "LC_ALL", "SYSTEMROOT", "SystemDrive", "WINDIR", "ComSpec", "PATHEXT", "ProgramFiles", "ProgramFiles(x86)", "PROCESSOR_ARCHITECTURE"];
const env = {
  ...Object.fromEntries(keep.filter(k => process.env[k]).map(k => [k, process.env[k]])),
  HOME: home, USERPROFILE: home, APPDATA: at("roaming"), LOCALAPPDATA: at("local"),
  TMP: at("tmp"), TEMP: at("tmp"), TMPDIR: at("tmp"), XDG_CONFIG_HOME: at(".config"),
  XDG_CACHE_HOME: at(".cache"), XDG_DATA_HOME: at(".local", "share"), VIBE_EDIT_USER_HOME: home,
  VIBE_EDIT_ARCHIVE: path.join(build, "vibe-edit-runtime.tar.gz"), VIBE_EDIT_DIR: at("engine"),
  VIBE_EDIT_SESSION: "isolated", PYTHONNOUSERSITE: "1", PIP_DISABLE_PIP_VERSION_CHECK: "1", VIBE_EDIT_NO_BROWSER: "1",
  ...(full ? {} : { VIBE_EDIT_TRANSCRIBER: "acoustic" }),
};
for (const dir of [home, env.APPDATA, env.LOCALAPPDATA, env.TMP]) mkdirSync(dir, { recursive: true });
const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { cwd: home, env, encoding: "utf8", timeout: full ? 1_800_000 : 360_000,
    maxBuffer: 8_000_000, windowsHide: true, ...opts });
  if (r.error) throw r.error;
  if (r.status !== 0) throw Error([cmd, args[0], r.status, r.stderr, r.stdout].join("\n"));
  return r.stdout.trim();
};
const install = () => JSON.parse(win
  ? run("pwsh", ["-NoProfile", "-File", path.join(build, "install.ps1"), "-Client", "codex", ...(full ? [] : ["-Basic"])])
  : run("sh", [path.join(build, "install.sh"), "--client", "codex", ...(full ? [] : ["--basic"])]));
let launcher, client;
function command(...args) {
  return win ? run(env.ComSpec, ["/d", "/c", launcher, ...args]) : run(launcher, args);
}
const cli = (...args) => JSON.parse(command(...args, "--json"));
let direct = new Set();
async function connect() {
  client = new Client({ name: "vibe-edit-journey", version: "1" });
  await client.connect(new StdioClientTransport({ env, cwd: home, stderr: "inherit",
    ...(win ? { command: env.ComSpec, args: ["/d", "/c", launcher, "mcp"] } : { command: launcher, args: ["mcp"] }) }));
  direct = new Set((await client.listTools()).tools.map(t => t.name));
  for (const name of ["vibe_make", "vibe_get_project", "vibe_import_feedback", "vibe_call"]) assert.ok(direct.has(name), name);
  assert.ok((await client.listPrompts()).prompts.some(p => p.name === "vibe-edit-package"));
}
async function call(name, args = {}) {
  const result = await client.callTool(direct.has(name) ? { name, arguments: args } :
    { name: "vibe_call", arguments: { name, arguments: args } });
  const text = result.content[0]?.text;
  if (result.isError) throw Error(name + " failed. " + text);
  return JSON.parse(text);
}
async function finish(start) {
  let { job } = start;
  const end = Date.now() + 480_000;
  while (job && Date.now() < end) {
    ({ job } = await call("vibe_job", { action: "wait", jobId: job.id, timeoutSec: 25 }));
    if (job.status === "succeeded") return job.result;
    if (["failed", "cancelled"].includes(job.status)) throw Error(JSON.stringify(job));
  }
  throw Error("The job did not finish in time");
}

try {
  const other = at(".cursor", "mcp.json"), config = at(".codex", "config.toml");
  const sentinel = '{"mcpServers":{"local":{"command":"leave-this-alone"}}}\n';
  write(other, sentinel);
  write(config, "# keep this setting\n[mcp_servers.other]\ncommand = \"existing\"\n");
  const clip = at("Recording 01.mp4");
  copyFileSync(path.join(repo, "assets", full ? "setup-speech.mp4" : "field-notes.mp4"), clip);
  const original = hash(clip);
  const start = Date.now();
  const first = install();
  const seconds = (Date.now() - start) / 1000;
  assert.equal(first.ok, true);
  assert.equal(first.version, version);
  assert.equal(first.basic.basicVerified, true);
  assert.ok(first.basic.sample.cuts > 0 && first.basic.sample.inputSec > first.basic.sample.outputSec);
  assertInside(first.basic.sample.outputPath);
  if (full) {
    assert.equal(first.speech.speechVerified, true);
    assert.ok(first.speech.sample.words > 5 && first.speech.sample.cuts > 0);
  } else assert.equal(first.basic.speechVerified, false);
  launcher = first.launcher;
  assertInside(launcher);
  assertInside(first.skillsPath);
  assert.equal(command("--version"), version);
  assert.ok(cli("tools").tools.some(t => t.name === "vibe_package_get"));
  assert.match(read(config), /^# keep this setting/m);
  assert.match(read(config), /command = "existing"/);
  assert.equal(read(other), sentinel);
  assert.equal(existsSync(at(".cursor", "skills")), false);
  const personal = at(".agents", "skills", "vibe-edit-captions", "SKILL.md");
  assertInside(personal);
  write(personal, "Private caption settings\n");
  const style = at(".agents", "skills", "private-style", "SKILL.md");
  write(style, "My personal style\n");
  const connected = read(config);
  console.log("Fresh setup and cold launcher passed in " + seconds + "s.");
  const model = ["--client", "codex", "--model", "sample-model", "--effort", "xhigh"];
  const plan = cli("weekly", ...model);
  assert.equal(plan.id, first.weekly.id);
  assert.equal(plan.action, "find-or-create");
  assert.equal(plan.rrule, "FREQ=WEEKLY;BYDAY=SU;BYHOUR=8;BYMINUTE=0;BYSECOND=0");
  assert.equal(cli("weekly", "unsupported").state, "unsupported");
  // Fake host readback. No scheduler is involved.
  const { id, client: host, model: actualModel, effort, timeZone, rrule, prompt, nextAt } = plan;
  const record = { id, enabled: true, client: host, model: actualModel, effort, timeZone, rrule, prompt, nextAt };
  function verify(matches) {
    const args = ["weekly", "verify", ...model, "--json"];
    return JSON.parse(run(win ? env.ComSpec : launcher, win ? ["/d", "/c", launcher, ...args] : args, { input: JSON.stringify(matches) }));
  }
  assert.throws(() => verify([{ ...record, effort: "low" }]), /Cannot verify/);
  assert.throws(() => verify([record, record]), /Cannot verify/);
  assert.equal(verify([record]).state, "verified");
  assert.equal(cli("weekly", ...model).action, "read-back");
  assert.equal(cli("weekly", "disable").state, "disabled");

  await connect();
  const status = await call("vibe_status");
  assertInside(status.home);
  assert.equal(status.weekly.state, "disabled");
  const brief = await call("vibe_package_create", { topic: "What belongs in the cut?", titles: ["The pause worth losing", "Hear the difference"],
    proof: "A recording before and after removing dead air.", formats: ["youtube", "shorts"], hook: "Watch the pause." });
  const out = at("First draft.mp4");
  const started = await call("vibe_make", { sourceVideoPath: clip, out, level: "balanced" });
  const { projectId } = started;
  const draft = await finish(started);
  assert.equal(draft.qa.checked, true);
  assert.ok(draft.durationSec > 0 && draft.removedSec > 0);
  assert.equal(draft.learningReview.status, "recorded");
  assert.equal(draft.learningReview.approved, false);
  if (full) assert.ok(draft.speech.timedWords > 5);
  assertInside(draft.outputPath);
  assert.ok(statSync(out).size > 1000);
  assert.equal(hash(clip), original);
  const { briefId } = brief;
  let { revision } = await call("vibe_package_update", { briefId, revision: brief.revision, projectId });
  for (const atSec of [0.6, Math.min(4.2, draft.durationSec - 0.1)]) {
    const frame = await call("vibe_extract_frame", { projectId, atSec, includeImage: false });
    assertInside(frame.outputPath);
    const image = await call("vibe_package_image", { briefId, revision, format: "youtube", source: "frame", filePath: frame.outputPath });
    revision = image.revision;
  }
  const pairs = await call("vibe_package_compare", { projectId, format: "youtube" });
  assert.equal(pairs.pairs.length, 4);
  const refs = await call("vibe_study_reference", { referencePath: clip });
  assert.ok(!refs.sheetJpegBase64);
  const doc = { format: "vibe-note", version: 1, media: { kind: "video" },
    notes: [{ id: "n1", atSec: 1, text: "Give the last word room.", category: "pacing" }] };
  assert.equal((await call("vibe_import_feedback", { projectId, document: doc })).added, 1);
  assert.equal((await call("vibe_import_feedback", { projectId, document: doc })).added, 0);
  const rule = "Leave the final word on screen until it ends.";
  await call("vibe_set_preference_context", { projectId, clientId: "demo" });
  const { note } = await call("vibe_add_note", { projectId, category: "caption", timestampSec: 0.8, text: "Hold through the last word." });
  await call("vibe_promote_rule", { projectId, noteId: note.id, scope: "client", rule });
  // The requesting AI can recut in chat without invoking a second model. Keep
  // the original notes open until it has inspected the resulting version.
  const reviewed = await call("vibe_list_versions", { projectId });
  const cut = await call("vibe_get_project", { projectId, include: ["cutRanges"] });
  const gap = cut.cutRanges.find(range => !range.kept);
  assert.ok(gap, "Expected a recoverable pause in the sample.");
  await call("vibe_toggle_cut_range", { projectId, rangeId: gap.id, kept: true });
  const recut = await finish(await call("vibe_apply_cut_feedback", { projectId }));
  const current = await call("vibe_list_versions", { projectId });
  assert.equal(recut.reviewedVersionId, reviewed.activeVersionId);
  assert.equal(recut.versionId, current.activeVersionId);
  assert.notEqual(recut.versionId, reviewed.activeVersionId);
  assert.ok(recut.openNoteIds.includes(note.id));
  assertInside(recut.outputPath);
  assert.ok(statSync(recut.outputPath).size > 1000);
  assert.equal((await call("vibe_import_feedback", { projectId, document: doc })).added, 0);
  assert.equal(hash(clip), original);
  await client.close();
  client = undefined;
  console.log("Draft, packaging, reference and feedback passed. Checking reinstall and memory.");
  const again = install();
  assert.equal(again.ok, true);
  assert.equal(again.weekly.action, "skip");
  assert.equal(again.weekly.id, first.weekly.id);
  assert.equal(again.launcher, launcher);
  assert.equal(again.skillsPath, first.skillsPath);
  assert.equal(read(config), connected);
  assert.equal(read(other), sentinel);
  assert.equal(read(personal), "Private caption settings\n");
  assert.equal(read(style), "My personal style\n");
  await connect();
  assert.equal((await call("vibe_package_get", { projectId })).briefId, briefId);
  for (const clientId of ["demo", "another"]) {
    const next = (await call("vibe_create_project", { name: "Next " + clientId, sourceVideoPath: clip })).project.id;
    await call("vibe_set_preference_context", { projectId: next, clientId });
    const saved = await call("vibe_get_project", { projectId: next, include: ["rules"] });
    assert.equal(saved.rules.some(r => r.rule === rule), clientId === "demo");
  }
  assert.equal(hash(clip), original);
  console.log(JSON.stringify({ version, seconds, speech: full, originalUnchanged: true, duplicateNotes: 0,
    reviewedVersion: recut.reviewedVersionId, newVersion: recut.versionId, privateFilesPreserved: true, sameClientRecall: true, otherClientIsolated: true, weekly: "simulated",
    qa: draft.qa, outputSec: draft.durationSec, removedSec: draft.removedSec }));
  assert.equal(draft.qa.passed, true, JSON.stringify(draft.qa));
} finally {
  await client?.close();
  if (process.argv.includes("--keep")) console.log("Isolated test folder: " + tmp);
  else rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
