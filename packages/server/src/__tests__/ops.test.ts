import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import type { ProjectState } from "@vibe-edit/shared";
import { WebSocket } from "ws";
import { createApp, createContext } from "../app.js";
import { createCliApi } from "../connect.js";
import { findLiveServer, pidAlive, readServerInfo, serverInfoPath, startLiveServer, writeServerInfo } from "../live.js";
import { legacyHomeHint, migrateHome } from "../migrate.js";
import { defaultHome, resolveHome, resolvePaths } from "../paths.js";
import { startServer } from "../server.js";
import { ProjectStore } from "../store.js";
import { collectDiagnostics, shortenHome } from "../wf-ops.js";
import { zipFiles } from "../zip.js";

process.env.VIBE_EDIT_TRANSCRIBER = "none";
process.env.VIBE_EDIT_NO_BROWSER = "1";

let tmp: string;
let clip: string;

before(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "vibe-ops-test-"));
  clip = path.join(tmp, "clip.mp4");
  const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=160x120:r=30:d=2",
    "-f", "lavfi", "-i", "sine=f=220:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", clip]);
  assert.equal(r.status, 0, r.stderr?.toString());
});

after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const homeFor = (name: string) => {
  const home = path.join(tmp, name);
  mkdirSync(home, { recursive: true });
  return resolvePaths({ home, userHome: path.join(tmp, "user") });
};

describe("shared library home", () => {
  test("per-platform default folders", () => {
    assert.equal(defaultHome("darwin", {}, "/h/a"), "/h/a/Library/Application Support/Vibe Edit");
    assert.equal(defaultHome("win32", { LOCALAPPDATA: "D:\\h\\a\\AppData\\Local" }, "D:\\h\\a"), "D:\\h\\a\\AppData\\Local\\Vibe Edit");
    assert.equal(defaultHome("win32", {}, "D:\\h\\a"), "D:\\h\\a\\AppData\\Local\\Vibe Edit");
    assert.equal(defaultHome("linux", {}, "/home/a"), "/home/a/.local/share/vibe-edit");
    assert.equal(defaultHome("linux", { XDG_DATA_HOME: "/data" }, "/home/a"), "/data/vibe-edit");
  });

  test("VIBE_EDIT_HOME overrides, and the working folder never matters", () => {
    assert.equal(resolveHome({ VIBE_EDIT_HOME: path.join(tmp, "x") }), path.join(tmp, "x"));
    const cwd = process.cwd();
    process.chdir(tmp);
    try {
      assert.equal(resolveHome({}, "/h/a"), path.resolve(defaultHome(process.platform, {}, "/h/a")));
      assert.ok(!resolveHome({}, "/h/a").startsWith(tmp));
    } finally {
      process.chdir(cwd);
    }
  });
});

describe("live attach", () => {
  test("server.json is written on start, found by clients, and removed on close", async () => {
    const paths = homeFor("live-a");
    const server = await startServer({ port: 0, paths });
    try {
      const info = await readServerInfo(paths.home);
      assert.equal(info?.port, server.port);
      assert.equal(info?.pid, process.pid);
      const found = await findLiveServer(paths.home, {});
      assert.equal(found?.source, "server.json");
      assert.equal(found?.url, `http://127.0.0.1:${server.port}`);
      const api = await createCliApi(paths, {});
      assert.equal((await api.connection()).url, found?.url);
      assert.equal(api.waitForJob, undefined);
      // Another library never attaches to this server, even on the fallback port.
      const other = homeFor("live-b");
      assert.equal(await findLiveServer(other.home, { VIBE_EDIT_PORT: String(server.port) }), null);
    } finally {
      await server.close();
    }
    assert.equal(existsSync(serverInfoPath(paths.home)), false);
  });

  test("stale server.json (dead pid) is ignored and the CLI runs in-process", async () => {
    const paths = homeFor("live-stale");
    const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid!;
    assert.equal(pidAlive(dead), false);
    await writeServerInfo(paths.home, { port: 9, pid: dead, version: "x", startedAt: "x" });
    assert.equal(await findLiveServer(paths.home, { VIBE_EDIT_PORT: "9" }), null);
    const api = await createCliApi(paths, { VIBE_EDIT_PORT: "9" });
    assert.equal((await api.connection()).source, "in-process");
    assert.equal(typeof api.waitForJob, "function");
  });

  test("the default port is used only when it serves the same library", async () => {
    const paths = homeFor("live-port");
    const server = await startServer({ port: 0, paths, announce: false });
    try {
      assert.equal(existsSync(serverInfoPath(paths.home)), false);
      const found = await findLiveServer(paths.home, { VIBE_EDIT_PORT: String(server.port) });
      assert.equal(found?.source, "default-port");
    } finally {
      await server.close();
    }
  });

  test("closing the server cancels its running jobs, so their engine processes stop with it", async () => {
    const paths = homeFor("close-cancels");
    const server = await startServer({ port: 0, paths, announce: false });
    let aborted = false;
    const job = server.ctx.jobs.start("project-1", "video_op", (jc) => new Promise<void>((resolve) => {
      jc.signal.addEventListener("abort", () => { aborted = true; resolve(); }, { once: true });
    }));
    for (let i = 0; i < 50 && server.ctx.jobs.get(job.id)?.status !== "running"; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(server.ctx.jobs.get(job.id)?.status, "running");
    await server.close();
    assert.equal(aborted, true, "the job's abort signal fired");
    assert.equal(server.ctx.jobs.get(job.id)?.status, "cancelled");
  });

  test("auto-start runs the server for the given library, not the working folder", async () => {
    const paths = homeFor("live-start");
    const started = await startLiveServer(paths.home, { port: 0, env: { ...process.env, VIBE_EDIT_URL: "" } });
    const info = await readServerInfo(paths.home);
    try {
      assert.equal(started.source, "started");
      assert.ok(info && info.pid !== process.pid && pidAlive(info.pid));
      const health = (await (await fetch(`${started.url}/api/health`)).json()) as { workspaceRoot: string };
      assert.equal(path.resolve(health.workspaceRoot), path.resolve(paths.home));
    } finally {
      if (info) process.kill(info.pid, "SIGTERM");
    }
    for (let i = 0; i < 50 && info && pidAlive(info.pid); i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(existsSync(serverInfoPath(paths.home)), false, "clean exit removes server.json");
  });
});

describe("live refresh across processes", () => {
  test("a server picks up projects another process changes, creates and deletes", async () => {
    const paths = homeFor("refresh");
    const server = await startServer({ port: 0, paths, watchMs: 100 });
    const ws = new WebSocket(`${server.url.replace("http", "ws")}/ws`);
    const messages: Array<{ type: string; project?: ProjectState; id?: string }> = [];
    ws.on("message", (d) => messages.push(JSON.parse(d.toString())));
    await new Promise((r) => ws.once("open", r));
    const waitFor = async (pred: () => boolean) => {
      for (let i = 0; i < 60 && !pred(); i++) await new Promise((r) => setTimeout(r, 50));
      assert.ok(pred());
    };
    try {
      // A second store on the same folder stands in for the CLI or another server.
      const other = new ProjectStore(paths);
      const p = await other.create({ name: "External", sourceVideoPath: clip });
      await waitFor(() => messages.some((m) => m.type === "project:update" && m.project?.id === p.id));
      await server.ctx.store.get(p.id);
      await other.update(p.id, (x) => void (x.name = "Renamed elsewhere"));
      await waitFor(() => messages.some((m) => m.project?.name === "Renamed elsewhere"));
      // The server's own writes start from the newest copy on disk, so nothing is lost.
      await server.ctx.store.update(p.id, (x) => void (x.currentTab = "review"));
      const onDisk = JSON.parse(readFileSync(path.join(paths.projectsDir, p.id, "project.json"), "utf8")) as ProjectState;
      assert.equal(onDisk.name, "Renamed elsewhere");
      assert.equal(onDisk.currentTab, "review");
      await other.delete(p.id);
      await waitFor(() => messages.some((m) => m.type === "project:delete" && m.id === p.id));
    } finally {
      ws.close();
      await server.close();
    }
  });

  test("deleting through the API broadcasts project:delete", async () => {
    const paths = homeFor("delete-ws");
    const server = await startServer({ port: 0, paths });
    const ws = new WebSocket(`${server.url.replace("http", "ws")}/ws`);
    const messages: Array<{ type: string; id?: string }> = [];
    ws.on("message", (d) => messages.push(JSON.parse(d.toString())));
    await new Promise((r) => ws.once("open", r));
    try {
      const p = await server.ctx.store.create({ name: "Gone", sourceVideoPath: clip });
      const res = await fetch(`${server.url}/api/projects/${p.id}`, { method: "DELETE" });
      assert.equal(res.status, 200);
      for (let i = 0; i < 40 && !messages.some((m) => m.type === "project:delete"); i++) await new Promise((r) => setTimeout(r, 25));
      assert.ok(messages.some((m) => m.type === "project:delete" && m.id === p.id));
    } finally {
      ws.close();
      await server.close();
    }
  });
});

describe("migrate", () => {
  async function oldLibrary(name: string) {
    const paths = homeFor(name);
    const uploads = path.join(paths.home, "uploads");
    mkdirSync(uploads, { recursive: true });
    const upload = path.join(uploads, "u1.mp4");
    writeFileSync(upload, readFileSync(clip));
    const store = new ProjectStore(paths);
    const a = await store.create({ name: "Alpha", sourceVideoPath: upload });
    const b = await store.create({ name: "Beta", sourceVideoPath: clip });
    await store.writeSide(a.id, "stems.json", { v1: path.join(paths.projectsDir, a.id, "work", "stem.wav") });
    mkdirSync(path.join(paths.home, "styles"), { recursive: true });
    writeFileSync(path.join(paths.home, "styles", "mine.json"), "{}");
    writeFileSync(path.join(paths.home, "rules.md"), "# Vibe Edit rules\n\n- 2026-01-01: Keep breaths short\n");
    return { paths, a, b, upload };
  }

  test("moves projects, rewrites stored paths, brings uploads, styles and rules, skips collisions", async () => {
    const { paths: old, a, b, upload } = await oldLibrary("old-1");
    const dest = homeFor("new-1");
    // An existing project with the same id stays untouched.
    mkdirSync(path.join(dest.projectsDir, b.id), { recursive: true });
    writeFileSync(path.join(dest.projectsDir, b.id, "project.json"), JSON.stringify({ id: b.id, keep: true }));

    const dry = await migrateHome(old.home, dest.home, { dryRun: true });
    assert.deepEqual(dry.migrated, [a.id]);
    assert.ok(existsSync(path.join(old.projectsDir, a.id)), "dry run changes nothing");

    const report = await migrateHome(old.home, dest.home);
    assert.equal(report.status, "migrated");
    assert.deepEqual(report.migrated, [a.id]);
    assert.deepEqual(report.skipped.map((s) => s.id), [b.id]);
    assert.equal(report.referencedFiles, 1);
    assert.deepEqual(report.styles, ["mine.json"]);
    assert.equal(report.rulesMerged, 1);
    assert.equal(existsSync(path.join(old.projectsDir, a.id)), false);
    assert.equal(existsSync(upload), false);

    const moved = await new ProjectStore(dest).get(a.id);
    assert.equal(moved?.workspaceDir, path.join(dest.projectsDir, a.id));
    assert.equal(moved?.sourceVideoPath, path.join(dest.home, "uploads", "u1.mp4"));
    assert.ok(existsSync(moved!.sourceVideoPath));
    const stems = JSON.parse(readFileSync(path.join(dest.projectsDir, a.id, "stems.json"), "utf8")) as Record<string, string>;
    assert.equal(stems.v1, path.join(dest.projectsDir, a.id, "work", "stem.wav"));
    assert.equal(JSON.parse(readFileSync(path.join(dest.projectsDir, b.id, "project.json"), "utf8")).keep, true);
    assert.match(readFileSync(path.join(dest.home, "rules.md"), "utf8"), /Keep breaths short/);
  });

  test("copy keeps the old library; --if-empty leaves projects when the library has some", async () => {
    const { paths: old, a } = await oldLibrary("old-2");
    const dest = homeFor("new-2");
    const copied = await migrateHome(old.projectsDir, dest.home, { copy: true });
    assert.equal(copied.mode, "copy");
    assert.ok(existsSync(path.join(old.projectsDir, a.id, "project.json")));
    assert.ok(existsSync(path.join(dest.projectsDir, a.id, "project.json")));
    const again = await migrateHome(old.home, dest.home, { ifEmpty: true });
    assert.equal(again.status, "skipped");
    assert.match(again.reason ?? "", /already has/);
    await assert.rejects(migrateHome(dest.home, dest.home), /already the current library/);
  });

  test("hint for projects left in the old working-folder default", async () => {
    const work = path.join(tmp, "work-folder");
    const legacy = homeFor("work-folder/.vibe-edit");
    await new ProjectStore(legacy).create({ name: "Old", sourceVideoPath: clip });
    assert.match((await legacyHomeHint(path.join(tmp, "elsewhere"), work)) ?? "", /vibe-edit migrate --from/);
    assert.equal(await legacyHomeHint(legacy.home, work), null);
  });

  test("CLI migrate command reports JSON", () => {
    const old = path.join(tmp, "old-cli");
    const store = new ProjectStore(resolvePaths({ home: old }));
    return store.create({ name: "Cli", sourceVideoPath: clip }).then(() => {
      const home = path.join(tmp, "new-cli");
      const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "cli.js");
      const r = spawnSync(process.execPath, [cli, "migrate", "--from", old, "--json"], { env: { ...process.env, VIBE_EDIT_HOME: home }, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      const report = JSON.parse(r.stdout) as { status: string; migrated: string[] };
      assert.equal(report.status, "migrated");
      assert.equal(report.migrated.length, 1);
    });
  });
});

describe("diagnostics", () => {
  test("zip writer output opens with a standard unzip", () => {
    const file = path.join(tmp, "t.zip");
    writeFileSync(file, zipFiles([{ name: "a.txt", data: "hello" }, { name: "dir/b.json", data: JSON.stringify({ x: 1 }) }]));
    const r = spawnSync("python3", ["-c", "import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); print(z.testzip()); print(z.read('a.txt').decode()); print(sorted(z.namelist()))", file], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim().split("\n").join("|"), "None|hello|['a.txt', 'dir/b.json']");
  });

  test("home paths are shortened to ~", () => {
    assert.deepEqual(shortenHome({ a: "/h/x/Library/f", b: ["/h/x"], c: 3 }, ["/h/x"]), { a: "~/Library/f", b: ["~"], c: 3 });
  });

  test("POST /api/diagnostics writes a report without media, transcripts or names", async () => {
    const paths = resolvePaths({ home: path.join(tmp, "diag", "home"), userHome: path.join(tmp, "diag") });
    const ctx = createContext(paths, 0);
    const app = createApp(ctx);
    mkdirSync(path.join(paths.home, "logs"), { recursive: true });
    writeFileSync(path.join(paths.home, "logs", "desktop-server.log"), "EADDRINUSE\nconfidential");
    const p = await ctx.store.create({ name: "Secret Client Name", sourceVideoPath: clip });
    await ctx.store.update(p.id, (x) => void (x.words = [{ word: "confidential", start: 0, end: 0.5 }]));
    const job = ctx.jobs.start(p.id, "video_op", async () => {
      throw new Error(`engine failed reading ${path.join(tmp, "diag", "x.mp4")}`);
    });
    await ctx.jobs.wait(job.id);
    const res = await app.request("/api/diagnostics", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(res.status, 201);
    const out = (await res.json()) as { path: string; files: string[]; summary: { projectCount: number; failedJobs: number } };
    assert.ok(out.path.startsWith(path.join(paths.home, "diagnostics")));
    assert.deepEqual(out.files, ["README.txt", "summary.json", "tools.json", "jobs.json", "errors.txt"]);
    assert.equal(out.summary.projectCount, 1);
    assert.equal(out.summary.failedJobs, 1);
    const dump = spawnSync("python3", ["-c", "import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); print('\\n'.join(z.read(n).decode() for n in z.namelist()))", out.path], { encoding: "utf8" });
    assert.equal(dump.status, 0, dump.stderr);
    assert.doesNotMatch(dump.stdout, /Secret Client Name|secret-client-name|confidential/);
    assert.match(dump.stdout, /project-1/);
    assert.match(dump.stdout, /EADDRINUSE/);
    assert.ok(!dump.stdout.includes(path.join(tmp, "diag")), "user home is written as ~");
    assert.match(dump.stdout, /engine failed reading ~\/x\.mp4/);
    assert.match(dump.stdout, /"ffmpeg"/);
    assert.ok(existsSync(path.join(paths.home, "logs", "jobs.jsonl")), "finished jobs are kept on disk");
    const bad = await app.request("/api/diagnostics", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ outPath: path.join(tmp, "x.txt") }) });
    assert.equal(bad.status, 400);
  });

  test("a finished job is in the history before its waiter resumes, and nothing writes after", async () => {
    const paths = resolvePaths({ home: path.join(tmp, "hist", "home"), userHome: path.join(tmp, "hist") });
    const ctx = createContext(paths, 0);
    createApp(ctx);
    const job = ctx.jobs.start("project-1", "video_op", async () => undefined);
    await ctx.jobs.wait(job.id);
    const lines = readFileSync(path.join(paths.home, "logs", "jobs.jsonl"), "utf8").trim().split("\n");
    assert.equal(JSON.parse(lines[lines.length - 1]).id, job.id);
    // A library removed right after a job ends stays removed: no history write is still pending.
    rmSync(paths.home, { recursive: true, force: true });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(existsSync(paths.home), false);
  });

  test("a library outside the home folder and key-like settings are hidden", async () => {
    const paths = resolvePaths({ home: path.join(tmp, "diag2", "lib"), userHome: path.join(tmp, "diag2", "user") });
    process.env.VIBE_EDIT_TEST_TOKEN = "tok-12345";
    try {
      const out = await collectDiagnostics(createContext(paths, 0));
      const dump = spawnSync("python3", ["-c", "import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); print('\\n'.join(z.read(n).decode() for n in z.namelist()))", out.path], { encoding: "utf8" });
      assert.equal(dump.status, 0, dump.stderr);
      assert.ok(!dump.stdout.includes(path.join(tmp, "diag2")), "library path is hidden");
      assert.match(dump.stdout, /"library": "<library>"/);
      assert.doesNotMatch(dump.stdout, /tok-12345/);
      assert.match(dump.stdout, /"VIBE_EDIT_TEST_TOKEN": "<set>"/);
    } finally {
      delete process.env.VIBE_EDIT_TEST_TOKEN;
    }
  });
});
