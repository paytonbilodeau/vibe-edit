import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, promises as fs, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, mock, test, type TestContext } from "node:test";
import { activateInstall, releaseInfo, rememberInstall, updateRelease } from "../cli-update.js";
import { ensureLauncher, launcherPath, launcherTarget } from "../launcher.js";
import { resolvePaths, type Paths } from "../paths.js";
import { installClientSkills } from "../setup-clients.js";
import { recordWeeklyCheck, weeklyStatus } from "../update-schedule.js";

const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const read = (file: string) => readFileSync(file, "utf8");
function write(file: string, text: string) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

// A tiny executable runtime. Exercise tar, the child processes, the launcher and skill writes for real.
type Fault = "wrong version" | "missing tool" | "empty sample";
function runtime(dir: string, version: string, fault?: Fault) {
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ name: "vibe-edit", type: "module", version }),
    "engine/cut_engine.py": "# sample engine\n",
    "scripts/prerequisites.json": "{}",
    "skills/vibe-edit/SKILL.md": "Edit " + version,
    "skills/vibe-edit-captions/SKILL.md": "Captions " + version,
    "packages/server/dist/cli.js": `
      import assert from "node:assert/strict";
      import { realpathSync, writeFileSync } from "node:fs";
      import path from "node:path";
      const args = process.argv.slice(2);
      if (args[0] === "--version") console.log("${fault === "wrong version" ? "0.0.1" : version}");
      else if (args[0] === "tools") {
        assert.ok(args.includes("--json"));
        const names = ["vibe_make", "vibe_import_feedback", "vibe_package_create", "vibe_get_project", "vibe_study_reference"];
        if (${fault === "missing tool"}) names.pop();
        console.log(JSON.stringify({ tools: names.map(name => ({ name })) }));
      } else {
        assert.equal(args[0], "setup");
        for (const flag of ["--basic", "--skip-installs", "--confirm", "--json"]) assert.ok(args.includes(flag));
        assert.equal(args[args.indexOf("--client") + 1], "cli");
        const home = process.env.HOME;
        assert.equal(realpathSync(home), realpathSync(process.cwd()));
        assert.equal(process.env.VIBE_EDIT_USER_HOME, home);
        assert.equal(process.env.VIBE_EDIT_NO_BROWSER, "1");
        for (const key of ["VIBE_EDIT_HOME", "VIBE_EDIT_APP_DATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) {
          assert.ok(process.env[key].startsWith(home + path.sep), key);
        }
        const outputPath = path.join(home, "sample.mp4");
        writeFileSync(outputPath, "${fault === "empty sample" ? "" : "sample"}", { flag: "wx" });
        console.log(JSON.stringify({ ok: true, basicVerified: true, sample: { outputPath } }));
      }`,
  };
  if (version === "4.10.0") files["skills/vibe-edit-new/SKILL.md"] = "New bundled skill";
  const manifest: Record<string, string> = {};
  for (const [file, content] of Object.entries(files)) {
    write(path.join(dir, file), content);
    manifest[file] = sha(content);
  }
  write(path.join(dir, "manifest.json"), JSON.stringify(manifest));
}

function bundle(dir: string) {
  return execFileSync("tar", ["-czf", "-", "."], { cwd: dir, env: { ...process.env, COPYFILE_DISABLE: "1" } });
}

const offline: typeof fetch = async () => assert.fail("Unexpected network request");
const network = mock.method(globalThis, "fetch", offline);
after(() => network.mock.restore());

function github(body = Buffer.from("unused"), tag = "v4.10.0") {
  const repo = "paytonbilodeau/vibe-edit";
  const name = "vibe-edit-runtime.tar.gz";
  const digest = sha(body);
  const asset = { name, digest: "sha256:" + digest, size: body.length };
  const latest = { tag_name: tag, draft: false, prerelease: false, assets: [asset] };
  const replies = { installer: `RELEASE="${tag}"\nARCHIVE_SHA256="${digest}"\n`, body };
  const calls: string[] = [];
  const request: typeof fetch = async (url, init) => {
    assert.equal(init?.credentials, "omit");
    switch (url) {
      case `https://api.github.com/repos/${repo}/releases/latest`:
        calls.push("latest");
        return Response.json(latest);
      case `https://raw.githubusercontent.com/${repo}/${tag}/scripts/install.sh`:
        calls.push("installer");
        return new Response(replies.installer);
      case `https://github.com/${repo}/releases/download/${tag}/${name}`:
        calls.push("archive");
        return new Response(new Uint8Array(replies.body));
      default: assert.fail("Unexpected request " + url);
    }
  };
  return { request, calls, latest, asset, digest, replies };
}

async function installation(t: TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), "vibe update "));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const releases = path.join(root, "releases");
  const home = path.join(root, "Vibe Edit"), userHome = path.join(root, "creator");
  const paths = (digest: string) => resolvePaths({ repoRoot: path.join(releases, digest), home, userHome });
  const current = paths(sha("installed"));
  runtime(current.repoRoot, "4.9.0");
  await ensureLauncher(current);
  await rememberInstall(current);
  const receipt = path.join(home, "installed-release.json");
  const stage = path.join(root, "stage");
  function candidate(fault?: Fault) {
    runtime(stage, "4.10.0", fault);
    return github(bundle(stage));
  }
  return { current, paths, releases, receipt, stage, candidate };
}

function state(p: Paths) {
  return {
    launcher: read(launcherPath(p)),
    install: read(path.join(p.home, "installed-release.json")),
    weekly: read(path.join(p.home, "weekly-update.json")),
  };
}

test("apply and offline rollback refresh only registered clients and keep creator edits", async t => {
  const { current, paths, receipt, candidate, releases } = await installation(t);
  const clients = ["codex", "cursor"];
  for (const target of clients) {
    assert.ok((await installClientSkills(current, { target, set: "all" })).ok);
    await rememberInstall(current, target);
  }
  await rememberInstall(current, "codex");
  await rememberInstall(current, "detected");
  const { destinations } = JSON.parse(read(receipt));
  assert.deepEqual(Object.keys(destinations), clients);
  assert.deepEqual(JSON.parse(read(receipt)).clients, clients);

  const home = current.userHome;
  const edited = path.join(home, ".agents/skills/vibe-edit-captions/SKILL.md");
  const config = path.join(home, ".cursor/mcp.json");
  const other = path.join(home, ".gemini/settings.json");
  const project = path.join(current.projectsDir, "draft/notes.txt");
  write(edited, "Use my caption style");
  write(config, '{"mcpServers":{"other":{"command":"local"}}}\n');
  write(other, "{}");
  write(project, "Unfinished cut");
  const untouched = [edited, config, other, project];
  const preserved = untouched.map(read);
  const source = candidate();
  const next = paths(source.digest);
  const check = async (active: Paths, previous: Paths, version: string) => {
    assert.equal(await launcherTarget(launcherPath(current)), active.cliPath);
    assert.deepEqual(JSON.parse(read(receipt)), {
      schema: 1, clients, destinations, active: active.repoRoot, previous: previous.repoRoot,
      ...(version === "4.10.0" ? { additions: { codex: ["vibe-edit-new"], cursor: ["vibe-edit-new"] } } : {}),
      previousManifest: sha(read(path.join(previous.repoRoot, "manifest.json"))),
    });
    for (const dir of [".agents", ".cursor"]) {
      assert.equal(read(path.join(home, dir, "skills/vibe-edit/SKILL.md")), "Edit " + version);
    }
    assert.equal(read(path.join(home, ".cursor/skills/vibe-edit-captions/SKILL.md")), "Captions " + version);
    assert.deepEqual(untouched.map(read), preserved);
    assert.ok(!existsSync(path.join(home, ".gemini/skills")));
    assert.equal(readdirSync(releases).length, 2);
  };

  const applied = await updateRelease(current, "apply", source.request);
  assert.deepEqual(source.calls, ["latest", "installer", "archive"]);
  assert.equal(applied.status, "updated");
  assert.equal(applied.current, "4.10.0");
  assert.ok(applied.recorded);
  assert.ok("skills" in applied && applied.skills);
  const codex = applied.skills.find(s => s.client === "codex")!;
  assert.deepEqual(codex.kept, ["vibe-edit-captions"]);
  assert.deepEqual(codex.updated, ["vibe-edit"]);
  assert.equal(read(path.join(codex.backups[0], "SKILL.md")), "Edit 4.9.0");
  await check(next, current, "4.10.0");
  const newSkill = path.join(home, ".agents/skills/vibe-edit-new/SKILL.md");
  const changedSkill = path.join(home, ".cursor/skills/vibe-edit-new/SKILL.md");
  assert.equal(read(newSkill), "New bundled skill");
  write(changedSkill, "My own changes");
  await rememberInstall(next, "cursor"); // Re-running setup must not discard rollback history.
  const restored = await updateRelease(next, "rollback", offline);
  assert.equal(restored.status, "restored");
  assert.equal(restored.current, "4.9.0");
  await check(current, next, "4.9.0");
  assert.equal(existsSync(newSkill), false);
  assert.equal(read(changedSkill), "My own changes");
});

test("checking a newer version leaves it due, equal and older tags never download or downgrade", async t => {
  const { current, releases } = await installation(t);
  const old = new Date("2020-01-01T00:00:00Z");
  for (const [action, latest, status] of [
    ["check", "4.10.0", "available"], ["check", "4.9.0", "current"], ["apply", "4.9.0", "current"], ["apply", "4.8.1", "current"],
  ] as const) {
    await recordWeeklyCheck(current, old);
    const before = state(current);
    const source = github(undefined, "v" + latest);
    const result = await updateRelease(current, action, source.request);
    assert.deepEqual(result, { ok: true, current: "4.9.0", latest, status, recorded: status === "current" });
    assert.deepEqual(source.calls, ["latest", "installer"]);
    assert.equal(weeklyStatus(current).lastCheckedAt === old.toISOString(), status === "available");
    const after = state(current);
    assert.equal(after.install, before.install);
    assert.equal(after.launcher, before.launcher);
    assert.deepEqual(readdirSync(releases), [path.basename(current.repoRoot)]);
  }
});

test("stable release metadata must agree with the installer in that exact tag", async () => {
  for (const change of [{ draft: true }, { prerelease: true }, { tag_name: "v4.10.0-rc.1" }, { tag_name: "main" }]) {
    const source = github();
    Object.assign(source.latest, change);
    await assert.rejects(releaseInfo(source.request), /stable/);
    assert.deepEqual(source.calls, ["latest"]);
  }
  for (const change of [{ name: "source.zip" }, { digest: "a".repeat(64) }, { size: 0 }, { size: 64 * 1024 * 1024 + 1 }]) {
    const source = github();
    Object.assign(source.asset, change);
    await assert.rejects(releaseInfo(source.request), /runtime or its checksum/);
    assert.deepEqual(source.calls, ["latest"]);
  }
  for (const wrong of ["tag", "pin"]) {
    const source = github();
    source.replies.installer = wrong === "tag"
      ? source.replies.installer.replace("v4.10.0", "v4.9.0")
      : source.replies.installer.replace(source.digest, "0".repeat(64));
    await assert.rejects(releaseInfo(source.request), /disagree/);
  }
});

test("failed, redirected, oversized, truncated and altered responses leave the installation alone", async t => {
  const { current, releases, candidate } = await installation(t);
  const before = state(current);
  const outside = Object.defineProperty(new Response("{}"), "url", { value: "https://example.invalid/release" });
  await assert.rejects(updateRelease(current, "apply", async () => new Response(null, { status: 503 })), /503/);
  await assert.rejects(updateRelease(current, "apply", async () => outside), /Unrecognized release host/);
  const source = candidate();
  const body = source.replies.body;
  source.replies.body = Buffer.concat([body, Buffer.from("!")]);
  await assert.rejects(updateRelease(current, "apply", source.request), /larger than expected/);
  source.replies.body = body.subarray(0, -1);
  await assert.rejects(updateRelease(current, "apply", source.request), /checksum mismatch/);
  source.replies.body = Buffer.from(body);
  source.replies.body[0] ^= 1;
  await assert.rejects(updateRelease(current, "apply", source.request), /checksum mismatch/);
  assert.deepEqual(state(current), before);
  assert.deepEqual(readdirSync(releases), [path.basename(current.repoRoot)]);
});

test("a stale launcher, an unrecognized client or a modified active runtime stops before download", async t => {
  const { current, receipt } = await installation(t);
  const original = state(current);
  const stop = async (message: RegExp) => {
    const source = github();
    const before = state(current);
    await assert.rejects(updateRelease(current, "apply", source.request), message);
    assert.deepEqual(source.calls, ["latest", "installer"]);
    assert.deepEqual(state(current), before);
  };
  write(launcherPath(current), "another command");
  await stop(/current Vibe Edit launcher/);
  write(launcherPath(current), original.launcher);
  write(receipt, JSON.stringify({ ...JSON.parse(original.install), clients: ["all"] }));
  await stop(/Invalid installation receipt/);
  write(receipt, original.install);
  const changed = path.join(current.skillsDir, "vibe-edit/SKILL.md");
  write(changed, "My own recipe");
  await stop(/modified or incomplete/);
  assert.equal(read(changed), "My own recipe");
});

test("a valid archive checksum cannot excuse a missing, changed or unlisted staged file", async t => {
  const { current, releases, stage } = await installation(t);
  const before = state(current);
  for (const change of ["missing", "changed", "extra"]) {
    runtime(stage, "4.10.0");
    const file = path.join(stage, "skills/vibe-edit/SKILL.md");
    if (change === "missing") rmSync(file);
    if (change === "changed") write(file, "Wrong edition");
    if (change === "extra") write(path.join(stage, "engine/unlisted.py"), "# extra");
    const source = github(bundle(stage));
    await assert.rejects(updateRelease(current, "apply", source.request), /modified or incomplete/);
    assert.deepEqual(source.calls, ["latest", "installer", "archive"]);
    assert.deepEqual(state(current), before);
    assert.deepEqual(readdirSync(releases), [path.basename(current.repoRoot)]);
  }
});

test("an existing release directory is verified independently and preserved when changed", async t => {
  const { current, candidate, paths } = await installation(t);
  const source = candidate();
  const cached = paths(source.digest);
  runtime(cached.repoRoot, "4.10.0");
  const extra = path.join(cached.engineDir, "local.py");
  write(extra, "# keep this");
  const before = state(current);
  await assert.rejects(updateRelease(current, "apply", source.request), /modified or incomplete/);
  assert.equal(read(extra), "# keep this");
  assert.deepEqual(state(current), before);
});

test("a launcher replaced during download stays untouched even when the new runtime passes", async t => {
  const { current, candidate } = await installation(t);
  await rememberInstall(current, "cursor");
  const source = candidate();
  const before = state(current);
  const request: typeof fetch = async (url, init) => {
    const response = await source.request(url, init);
    if (source.calls.at(-1) === "archive") write(launcherPath(current), "another installation");
    return response;
  };
  await assert.rejects(updateRelease(current, "apply", request), /active installation changed/);
  assert.deepEqual(state(current), { ...before, launcher: "another installation" });
  assert.ok(!existsSync(path.join(current.userHome, ".cursor")));
});

for (const [fault, message] of [
  ["wrong version", /wrong version/], ["missing tool", /Missing vibe_study_reference/], ["empty sample", /local sample/],
] as const) {
  test(`candidate reporting ${fault} cannot switch launcher or install skills`, async t => {
    const { current, candidate, releases } = await installation(t);
    await rememberInstall(current, "cursor");
    const before = state(current);
    await assert.rejects(updateRelease(current, "apply", candidate(fault).request), message);
    assert.deepEqual(state(current), before);
    assert.ok(!existsSync(path.join(current.userHome, ".cursor")));
    assert.ok(!readdirSync(releases).some(name => name.startsWith(".candidate-")));
  });
}

test("a receipt write failure after the switch restores the old launcher and managed skills", async t => {
  const { current, receipt, candidate, paths } = await installation(t);
  assert.ok((await installClientSkills(current, { target: "cursor", set: "all" })).ok);
  await rememberInstall(current, "cursor");
  const skill = path.join(current.userHome, ".cursor/skills/vibe-edit/SKILL.md");
  const before = state(current);
  const source = candidate();
  const rename = fs.rename;
  t.mock.method(fs, "rename", async (from: string, to: string) => {
    if (to !== receipt) return rename(from, to);
    assert.equal(await launcherTarget(launcherPath(current)), paths(source.digest).cliPath);
    assert.equal(read(skill), "Edit 4.10.0");
    throw Error("Simulated receipt write failure");
  });
  await assert.rejects(updateRelease(current, "apply", source.request), /Simulated receipt write failure/);
  assert.deepEqual(state(current), before);
  assert.equal(read(skill), "Edit 4.9.0");
  assert.equal(existsSync(path.join(current.userHome, ".cursor/skills/vibe-edit-new")), false);
  assert.ok(!readdirSync(current.home).some(name => name.startsWith(".installed-release.json")));
});

test("rollback requires the recorded previous manifest and the original file bytes, entirely offline", async t => {
  const { current, paths, candidate } = await installation(t);
  await assert.rejects(updateRelease(current, "rollback", offline), /no verified previous/);
  const source = candidate();
  await updateRelease(current, "apply", source.request);
  const next = paths(source.digest);
  const before = state(next);
  const file = "skills/vibe-edit/SKILL.md";
  write(path.join(current.repoRoot, file), "Local change");
  await assert.rejects(updateRelease(next, "rollback", offline), /modified or incomplete/);
  const manifest = path.join(current.repoRoot, "manifest.json");
  write(manifest, JSON.stringify({ ...JSON.parse(read(manifest)), [file]: sha("Local change") }));
  await assert.rejects(updateRelease(next, "rollback", offline), /previous release manifest changed/);
  assert.deepEqual(state(next), before);
});


function putRuntimeFile(dir: string, file: string, content: string) {
  const manifest = path.join(dir, "manifest.json");
  write(path.join(dir, file), content);
  write(manifest, JSON.stringify({ ...JSON.parse(read(manifest)), [file]: sha(content) }));
}

test("a new private Python pin must work before switching a working installation", async t => {
  const { current, stage, paths, releases } = await installation(t);
  const platform = process.platform + "-" + process.arch;
  const pins = (key: string) => JSON.stringify({ [platform]: { python: { sha256: sha(key) } } });
  const bin = (key: string) => path.join(path.dirname(releases), "tools", "python-" + sha(key).slice(0, 16), ...(process.platform === "win32" ? [] : ["bin"]));
  putRuntimeFile(current.repoRoot, "scripts/prerequisites.json", pins("old"));
  mkdirSync(bin("old"), { recursive: true });
  await ensureLauncher(current);
  const before = state(current);
  assert.ok(before.launcher.includes(bin("old")));
  runtime(stage, "4.10.0");
  putRuntimeFile(stage, "scripts/prerequisites.json", pins("new"));
  putRuntimeFile(stage, "scripts/bootstrap.mjs", "throw Error('private runtime unavailable');");
  await assert.rejects(updateRelease(current, "apply", github(bundle(stage)).request), /private runtime unavailable/);
  assert.deepEqual(state(current), before);
  // Model a completed, verified dependency download without network access.
  putRuntimeFile(stage, "scripts/bootstrap.mjs", [
    'import assert from "node:assert/strict"; import { mkdirSync } from "node:fs";',
    'assert.deepEqual(process.argv.slice(5), ["--prepare-private", "python"]);',
    'mkdirSync(' + JSON.stringify(bin("new")) + ', { recursive: true });',
  ].join("\n"));
  const source = github(bundle(stage));
  await updateRelease(current, "apply", source.request);
  assert.ok(read(launcherPath(current)).includes(bin("new")));
  await updateRelease(paths(source.digest), "rollback", offline);
  assert.equal(read(launcherPath(current)), before.launcher);
});

test("refresh skips a profile replaced by a link and leaves the replacement untouched", async t => {
  const { current, candidate } = await installation(t);
  assert.ok((await installClientSkills(current, { target: "cursor", set: "all" })).ok);
  await rememberInstall(current, "cursor");
  const folder = path.join(current.userHome, ".cursor");
  const moved = path.join(current.userHome, "other-profile");
  await fs.rename(folder, folder + "-old");
  await fs.mkdir(path.join(moved, "skills"), { recursive: true });
  await fs.symlink(moved, folder, "junction");
  const result = await updateRelease(current, "apply", candidate().request);
  assert.ok("skills" in result && result.skills && result.skills.some(s => "skipped" in s && s.client === "cursor"));
  assert.deepEqual(readdirSync(path.join(moved, "skills")), []);
});

test("setup records new skills on a second version and rollback keeps personal edits", async t => {
  const { current, paths } = await installation(t);
  assert.ok((await installClientSkills(current, { target: "codex", set: "all" })).ok);
  await rememberInstall(current, "codex");
  const next = paths(sha("reinstall"));
  runtime(next.repoRoot, "4.10.0");
  await ensureLauncher(next);
  const { results: [skills] } = await installClientSkills(next, { target: "codex", set: "all" });
  await activateInstall(next, () => ({ client: "codex", dir: skills.dir, installed: skills.installed }));
  assert.deepEqual(skills.installed, ["vibe-edit-new"]);
  const dir = path.join(current.userHome, ".agents", "skills");
  const personal = path.join(dir, "vibe-edit-captions", "SKILL.md");
  write(personal, "Private changes");
  await updateRelease(next, "rollback", offline);
  assert.equal(read(personal), "Private changes");
  assert.ok(!existsSync(path.join(dir, "vibe-edit-new")));
  assert.equal(read(path.join(dir, "vibe-edit/SKILL.md")), "Edit 4.9.0");
});
