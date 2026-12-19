import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import { BUILTIN_COMMANDS, BUILTIN_USAGE, closestNames, commandHelp, knownCommands } from "../cli-help.js";
import { validateFlags } from "../cli-flags.js";
import { compareVersions, ensureLauncher } from "../launcher.js";
import { resolvePaths, type Paths } from "../paths.js";
import { connectClient, launcherStatus, listClients, setupPrompt } from "../setup-clients.js";
import { ProjectStore } from "../store.js";
import * as SW from "../wf-setup.js";

/**
 * A new user's first run: the setup prompt names only commands that work, every command explains itself with
 * --help, setup's sample is a real project with a version, the speech model download shows progress, and two
 * Vibe Edit copies on one computer do not flag each other.
 */

process.env.VIBE_EDIT_TRANSCRIBER = "none";
const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "cli.js");
let tmp: string;
let paths: Paths;

before(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "vibe-first-run-"));
  paths = resolvePaths({ home: path.join(tmp, "Vibe Edit"), userHome: path.join(tmp, "home") });
  mkdirSync(paths.userHome, { recursive: true });
});

after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

/** Split a shell command line into words, honoring single and double quotes. */
function words(line: string): string[] {
  const out: string[] = [];
  const re = /'([^']*)'|"([^"]*)"|(\S+)/g;
  for (let m = re.exec(line); m; m = re.exec(line)) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

function runCli(args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    env: { ...process.env, VIBE_EDIT_HOME: paths.home, VIBE_EDIT_USER_HOME: paths.userHome, VIBE_EDIT_APP_DATA: path.join(tmp, "appdata") },
  });
}

describe("setup prompt", () => {
  test("every command it prints exists and its options parse", async () => {
    const prompt = setupPrompt(paths);
    const lines = [...prompt.matchAll(/`([^`]+)`/g)].map((m) => m[1]).filter((c) => c.includes("vibe-edit") || c.includes("cli.js"));
    assert.ok(lines.length >= 7, prompt);
    const known = new Set(knownCommands());
    for (const line of lines) {
      const argv = words(line);
      const at = argv.findIndex((w) => w.endsWith("cli.js") || /vibe-edit(\.cmd)?$/.test(w));
      const [cmd, ...rest] = argv.slice(at + 1);
      assert.ok(known.has(cmd), `${cmd} in: ${line}`);
      const args = rest.map((a) => (a.startsWith("<") ? "placeholder" : a));
      await validateFlags(cmd, args);
      if (cmd === "tool") {
        assert.match(rest[0], /^vibe_[a-z_]+$/, line);
        if (rest[1]) assert.doesNotThrow(() => JSON.parse(rest[1].replace(/<[^>]+>/g, "x")), line);
      }
    }
    for (const gone of ["vibe-edit new", "vibe-edit cut <project"]) assert.ok(!prompt.includes(gone), gone);
  });
});

describe("command help", () => {
  test("every command has usage and options", () => {
    for (const cmd of knownCommands()) {
      const text = commandHelp(cmd);
      assert.ok(text, cmd);
      assert.match(text, /^Usage\n {2}vibe-edit /, cmd);
      assert.match(text, /--help, -h/, cmd);
    }
    for (const cmd of BUILTIN_COMMANDS) assert.match(BUILTIN_USAGE, new RegExp(`vibe-edit ${cmd}(\\s|$)`, "m"), cmd);
    assert.match(commandHelp("setup-mcp")!, /--client <value>/);
    assert.match(commandHelp("setup-mcp")!, /--repair/);
    assert.match(commandHelp("export")!, /save MP4/);
    assert.equal(commandHelp("nope"), null);
  });

  test("--help and -h work on subcommands through the real CLI", () => {
    for (const args of [["setup-mcp", "--help"], ["setup-mcp", "-h"], ["cut", "--help"], ["doctor", "-h"], ["help", "sample"], ["tool", "--help"]]) {
      const r = runCli(args);
      assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
      assert.match(r.stdout, /^Usage/, args.join(" "));
    }
  });

  test("help -h and help --help print the general help", () => {
    for (const args of [["help", "-h"], ["help", "--help"]]) {
      const r = runCli(args);
      assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
      assert.match(r.stdout, /vibe-edit setup/, args.join(" "));
    }
  });

  test("a mistyped tool name names the closest ones", () => {
    const r = runCli(["tool", "vibe_cut_word"]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Unknown tool vibe_cut_word\. Did you mean vibe_cut_words/);
  });

  test("a mistyped command names the closest ones", () => {
    assert.deepEqual(closestNames("setp", knownCommands()).slice(0, 1), ["setup"]);
    assert.ok(closestNames("setup-mpc", knownCommands()).includes("setup-mcp"));
    assert.deepEqual(closestNames("zzzzzzzz", knownCommands()), []);
    const r = runCli(["setp"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /Unknown command: setp\. Did you mean setup/);
  });
});

describe("setup sample", () => {
  test("makes a Setup check project with a version, and a second run reuses it", async () => {
    const store = new ProjectStore(paths);
    const first = await SW.sampleCheck(paths, undefined, undefined, { store });
    assert.ok(first.ok, first.message);
    assert.ok(first.projectId && first.versionId, first.message);
    assert.match(first.message, /Setup check/);
    const listed = await new ProjectStore(paths).list();
    const sample = listed.find((p) => p.id === first.projectId);
    assert.equal(sample?.name, SW.SAMPLE_PROJECT_NAME);
    assert.equal(sample?.versions.length, 1);
    const again = await SW.sampleCheck(paths, undefined, undefined, { store });
    assert.ok(again.ok, again.message);
    assert.equal(again.projectId, first.projectId);
    const all = await new ProjectStore(paths).list();
    assert.equal(all.filter((p) => p.name === SW.SAMPLE_PROJECT_NAME).length, 1);
    assert.equal(all.find((p) => p.id === first.projectId)?.versions.length, 2);
  });

  test("a Setup check project with an unrendered edit is left alone", async () => {
    const store = new ProjectStore(paths);
    const first = await SW.sampleCheck(paths, undefined, undefined, { store });
    assert.ok(first.ok && first.projectId, first.message);
    const p = await store.update(first.projectId!, (x) => { x.cutsPending = true; });
    const before = p.versions.length;
    const again = await SW.sampleCheck(paths, undefined, undefined, { store });
    assert.ok(again.ok, again.message);
    assert.notEqual(again.projectId, first.projectId);
    const kept = await new ProjectStore(paths).get(first.projectId!);
    assert.equal(kept?.cutsPending, true);
    assert.equal(kept?.versions.length, before);
  });
});

describe("speech model download", () => {
  test("knows the model and cache folder each platform downloads", () => {
    const env = { HF_HOME: path.join(tmp, "hf") };
    const mac = SW.speechModelCache(env, "darwin", "arm64", tmp)!;
    assert.equal(mac.repo, "mlx-community/whisper-large-v3-turbo");
    assert.equal(mac.dir, path.join(tmp, "hf", "hub", "models--mlx-community--whisper-large-v3-turbo"));
    assert.equal(mac.approxMb, 1600);
    assert.equal(mac.complete, false);
    assert.equal(SW.speechModelCache({}, "linux", "x64", tmp)!.dir,
      path.join(tmp, ".cache", "huggingface", "hub", "models--Systran--faster-whisper-small"));
    assert.equal(SW.speechModelCache({ VIBE_EDIT_TRANSCRIBER: "none" }, "darwin", "arm64", tmp), null);
    mkdirSync(path.join(mac.dir, "snapshots", "abc"), { recursive: true });
    writeFileSync(path.join(mac.dir, "snapshots", "abc", "config.json"), "{}");
    assert.equal(SW.speechModelCache(env, "darwin", "arm64", tmp)!.complete, false, "metadata alone is not a model");
    writeFileSync(path.join(mac.dir, "snapshots", "abc", "weights.safetensors"), "weights");
    assert.equal(SW.speechModelCache(env, "darwin", "arm64", tmp)!.complete, true);
    mkdirSync(path.join(mac.dir, "blobs"));
    writeFileSync(path.join(mac.dir, "blobs", "weights.incomplete"), "part");
    assert.equal(SW.speechModelCache(env, "darwin", "arm64", tmp)!.complete, false);
  });

  test("reports megabytes while the download grows", async () => {
    const dir = path.join(tmp, "model-dl");
    mkdirSync(path.join(dir, "blobs"), { recursive: true });
    const seen: string[] = [];
    const stop = SW.watchDownload({ repo: "x/y", dir, approxMb: 4, complete: false }, (label) => seen.push(label), 10);
    writeFileSync(path.join(dir, "blobs", "a.incomplete"), Buffer.alloc(2_000_000));
    await new Promise((r) => setTimeout(r, 60));
    writeFileSync(path.join(dir, "blobs", "a.incomplete"), Buffer.alloc(3_000_000));
    await new Promise((r) => setTimeout(r, 60));
    stop();
    assert.ok(seen.includes("Downloading the speech model: 2 of about 4 MB"), seen.join(" | "));
    assert.ok(seen.includes("Downloading the speech model: 3 of about 4 MB"), seen.join(" | "));
  });
});

describe("two Vibe Edit copies", () => {
  const mine = JSON.parse(readFileSync(path.join(resolvePaths().repoRoot, "package.json"), "utf8")).version as string;

  function fakeCopy(version: string): string {
    const root = mkdtempSync(path.join(tmp, "copy-"));
    mkdirSync(path.join(root, "engine"), { recursive: true });
    mkdirSync(path.join(root, "packages", "server", "dist"), { recursive: true });
    writeFileSync(path.join(root, "engine", "cut_engine.py"), "");
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "vibe-edit", version }));
    const file = path.join(root, "packages", "server", "dist", "cli.js");
    writeFileSync(file, "");
    return file;
  }

  test("versions sort releases after their edge builds", () => {
    assert.equal(compareVersions("3.2.0", "3.2.0"), 0);
    assert.equal(compareVersions("3.2.1", "3.2.0"), 1);
    assert.equal(compareVersions("3.2.0-edge.1", "3.2.0"), -1);
    assert.equal(compareVersions("3.2.0-edge.10", "3.2.0-edge.9"), 1);
    assert.equal(compareVersions("3.10.0", "3.9.9"), 1);
  });

  test("a launcher that runs a same or newer copy is fine; an older one needs repair", { skip: process.platform === "win32" && "POSIX launcher" }, async () => {
    const p = resolvePaths({ home: path.join(tmp, "two-copies"), userHome: path.join(tmp, "two-home") });
    mkdirSync(p.userHome, { recursive: true });
    const env = { platform: "linux" as const, envPath: "" };
    await connectClient("cursor", p, { skills: false, env });
    for (const [version, ok] of [[mine, true], ["99.0.0", true], ["0.1.0", false]] as const) {
      const other = fakeCopy(version);
      await ensureLauncher({ home: p.home, cliPath: other }, { platform: "linux" });
      const status = await launcherStatus(p, "linux");
      assert.equal(status.current, false);
      assert.equal(status.otherCopy?.usable, ok, version);
      const cursor = (await listClients(p, env)).find((c) => c.id === "cursor")!;
      assert.equal(cursor.current, ok, `${version}: ${cursor.problem}`);
      if (ok) assert.match(status.info!, new RegExp(`\\(${version.replace(/\./g, "\\.")}\\)`));
      else assert.match(cursor.problem!, /older Vibe Edit copy \(0\.1\.0\)/);
    }
  });
});

test("a face-following mix warns when face detection is missing, checked once a minute", async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "vibe-face-warn-"));
  try {
    const p = resolvePaths({ home });
    let calls = 0;
    const row = (status: SW.SetupToolRow["status"]) => async () => { calls++; return { status } as SW.SetupToolRow; };
    assert.equal(await SW.faceFramingWarning(p, row("missing"), 1_000), SW.FACE_FRAMING_WARNING);
    assert.match(SW.FACE_FRAMING_WARNING, /center only.*vibe-edit setup opencv --confirm/);
    assert.equal(await SW.faceFramingWarning(p, row("ok"), 30_000), SW.FACE_FRAMING_WARNING, "cached for a minute");
    assert.equal(calls, 1);
    assert.equal(await SW.faceFramingWarning(p, row("ok"), 62_000), null);
    assert.equal(calls, 2);
    const other = resolvePaths({ home: path.join(home, "other") });
    assert.equal(await SW.faceFramingWarning(other, async () => { throw new Error("no engine"); }, 1_000), null, "a failed check never blocks");
    const broken = resolvePaths({ home: path.join(home, "broken") });
    const warning = await SW.faceFramingWarning(broken, row("broken"), 1_000);
    assert.equal(warning, SW.FACE_DETECTION_BROKEN_WARNING, "an OpenCV that cannot find faces is not called missing");
    assert.match(warning!, /installed but face detection is unavailable.*vibe-edit setup opencv --confirm/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
