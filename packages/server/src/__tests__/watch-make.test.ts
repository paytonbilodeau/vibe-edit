import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import type { JobStatus, ProjectState } from "@vibe-edit/shared";
import { EXTENSION_COMMANDS, type CliApi, type CliContext } from "../cli-ext.js";
import { validateFlags } from "../cli-flags.js";
import { commandHelp } from "../cli-help.js";
import type { MakeIo } from "../cli-make.js";
import { handledFile, isRecording, parseWatchArgs, runWatchCommand } from "../cli-watch.js";
import { createCliApi } from "../connect.js";
import { resolvePaths, type Paths } from "../paths.js";
import type { MakeResult } from "../wf-make.js";

process.env.VIBE_EDIT_TRANSCRIBER = "none";

let tmp: string;
let folder: string;
let paths: Paths;
let n = 0;

before(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "vibe-watch-test-"));
});
after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
beforeEach(() => {
  const root = path.join(tmp, `case-${++n}`);
  folder = path.join(root, "incoming");
  mkdirSync(folder, { recursive: true });
  paths = resolvePaths({ home: path.join(root, "library"), userHome: path.join(root, "home") });
});

interface Call { method: string; path: string; body?: Record<string, unknown> }

function result(projectId: string, over: Partial<MakeResult> = {}): MakeResult {
  return {
    projectId, reused: false, version: "v1", outputPath: null, durationSec: 6, removedSec: 3, proposals: 1, reviewNotes: [],
    speech: { timedWords: 20 }, next: [], qa: { checked: false, passed: false, failed: [] }, micProfile: null, micReason: "not mastered",
    stages: [
      { id: "project", label: "Project", index: 1, count: 2, status: "done", note: "new project", sec: 0 },
      { id: "cut", label: "Cutting", index: 2, count: 2, status: "done", sec: 2 },
    ],
    ...over,
  };
}

/** A server that finishes each make job on the first poll. `fail` names files whose job fails. */
function mock(opts: { fail?: string[]; make?: boolean; onSleep?: (count: number) => void } = {}) {
  const calls: Call[] = [];
  const events: string[] = [];
  const jobs = new Map<string, string>();
  let sleeps = 0;
  const io: MakeIo & { errLines: string[]; outLines: string[] } = {
    errLines: [], outLines: [],
    err: (l) => void io.errLines.push(l),
    out: (l) => void io.outLines.push(l),
    sleep: async () => void opts.onSleep?.(++sleeps),
    onInterrupt: () => () => undefined,
  };
  const api: CliApi = {
    async request<T>(method: string, apiPath: string, body?: unknown): Promise<T> {
      calls.push({ method, path: apiPath, body: body as Record<string, unknown> });
      if (method === "POST" && apiPath === "/api/make") {
        const file = path.basename(String((body as { sourceVideoPath: string }).sourceVideoPath));
        const id = `job-${jobs.size + 1}`;
        jobs.set(id, file);
        events.push(`start ${file}`);
        return { job: { id, status: "queued", progressPct: 0, stageLabel: "Queued" }, projectId: `p-${file}`, reused: false } as T;
      }
      const id = apiPath.split("/").pop()!;
      const file = jobs.get(id)!;
      events.push(`end ${file}`);
      const failed = opts.fail?.includes(file);
      const job: Partial<JobStatus> = failed
        ? { id, status: "failed", error: "The first cut failed: source has no audio stream to cut on", result: { projectId: `p-${file}`, reused: false, stages: [], failedStage: "cut" } }
        : { id, status: "succeeded", result: result(`p-${file}`, opts.make ? {
          outputPath: `/lib/projects/p-${file}/exports/${file}`, version: "v2", qa: { checked: true, passed: true, failed: [] },
        } : {}) };
      return { job } as T;
    },
  };
  const cli: CliContext = { paths, asJson: false, api: async () => api };
  return { cli, io, calls, events };
}

const posts = (calls: Call[]) => calls.filter((c) => c.method === "POST" && c.path === "/api/make");
const put = (name: string, bytes = 2048) => writeFileSync(path.join(folder, name), Buffer.alloc(bytes, 7));

describe("watch: arguments", () => {
  test("the command is registered next to watch-folder, with its flags", async () => {
    assert.ok(EXTENSION_COMMANDS.watch?.usage.startsWith("watch <folder>"));
    assert.ok(EXTENSION_COMMANDS["watch-folder"], "the project watch folder command is still there");
    const help = commandHelp("watch")!;
    for (const f of ["--level <value>", "--make", "--once", "--json"]) assert.ok(help.includes(f), f);
    await validateFlags("watch", [folder, "--level", "tight", "--make", "--once"]);
    await assert.rejects(validateFlags("watch", [folder, "--forever"]), /Unknown flag --forever/);
  });

  test("a folder is needed, it must exist, and it cannot be the library", () => {
    assert.throws(() => parseWatchArgs([], paths), /usage: vibe-edit watch <folder>/);
    assert.throws(() => parseWatchArgs([path.join(folder, "nope")], paths), /is not a folder/);
    mkdirSync(path.join(paths.home, "projects"), { recursive: true });
    assert.throws(() => parseWatchArgs([path.join(paths.home, "projects")], paths), /outside the Vibe Edit library/);
    assert.throws(() => parseWatchArgs([folder, "--level", "fast"], paths), /--level must be tight, balanced or conservative/);
    assert.deepEqual(parseWatchArgs([folder, "--make", "--once", "--level", "tight"], paths),
      { folder, level: "tight", make: true, once: true });
  });

  test("only finished video files count", () => {
    for (const name of ["talk.mp4", "Take 2.MOV", "screen.mkv", "cam.m4v"]) assert.equal(isRecording(name), true, name);
    for (const name of [".hidden.mp4", "~$talk.mp4", "talk.mp4.part", "talk.mp4.crdownload", "talk.part.mp4", "talk.tmp.mov",
      "notes.txt", "voice.wav", "frame.png", "talk.mp4.tmp"]) assert.equal(isRecording(name), false, name);
  });
});

describe("watch --once against a mocked server", () => {
  test("each new recording gets one first cut job, one at a time, and is remembered in the library", async () => {
    put("b-second.mp4");
    put("a-first.mov");
    put(".hidden.mp4");
    put("download.mp4.part");
    put("notes.txt");
    symlinkSync(path.join(folder, "a-first.mov"), path.join(folder, "link.mp4"));
    const before = readdirSync(folder).sort();
    const { cli, io, calls, events } = mock();
    const code = await runWatchCommand([folder, "--once"], cli, io);
    assert.equal(code, 0);
    assert.deepEqual(posts(calls).map((c) => c.body), [
      { sourceVideoPath: path.join(folder, "a-first.mov"), level: "balanced", through: "cut" },
      { sourceVideoPath: path.join(folder, "b-second.mp4"), level: "balanced", through: "cut" },
    ]);
    assert.deepEqual(events, ["start a-first.mov", "end a-first.mov", "start b-second.mp4", "end b-second.mp4"]);
    assert.deepEqual(readdirSync(folder).sort(), before, "nothing in the watched folder was added, moved or removed");
    const file = handledFile(paths.home);
    assert.ok(file.startsWith(paths.home) && existsSync(file));
    const saved = JSON.stringify(JSON.parse(readFileSync(file, "utf8")));
    assert.ok(saved.includes("a-first.mov") && saved.includes("p-b-second.mp4"));
    const err = io.errLines.join("\n");
    assert.match(err, /New recording: a-first\.mov/);
    assert.match(err, /First cut ready: project p-a-first\.mov/);
    assert.match(io.outLines.join("\n"), /2 recordings handled/);

    // A restart does not redo them.
    const again = mock();
    assert.equal(await runWatchCommand([folder, "--once"], again.cli, again.io), 0);
    assert.equal(posts(again.calls).length, 0);
    assert.match(again.io.errLines.join("\n"), /2 recordings here were handled before/);

    // A new file, and a changed one, are new arrivals.
    put("c-third.mp4");
    put("a-first.mov", 4096);
    const third = mock();
    await runWatchCommand([folder, "--once"], third.cli, third.io);
    assert.deepEqual(posts(third.calls).map((c) => path.basename(String(c.body!.sourceVideoPath))), ["a-first.mov", "c-third.mp4"]);
  });

  test("--make asks for the whole road and prints each finished file", async () => {
    put("talk.mp4");
    const { cli, io, calls } = mock({ make: true });
    const code = await runWatchCommand([folder, "--once", "--make", "--level", "tight"], cli, io);
    assert.equal(code, 0);
    assert.deepEqual(posts(calls)[0].body, { sourceVideoPath: path.join(folder, "talk.mp4"), level: "tight" });
    assert.ok(io.outLines.includes("/lib/projects/p-talk.mp4/exports/talk.mp4"));

    // A first cut made earlier is not the whole road: --make continues it.
    put("cut-only.mp4");
    const cut = mock();
    await runWatchCommand([folder, "--once"], cut.cli, cut.io);
    assert.deepEqual(posts(cut.calls).map((c) => path.basename(String(c.body!.sourceVideoPath))), ["cut-only.mp4"]);
    const road = mock({ make: true });
    await runWatchCommand([folder, "--once", "--make"], road.cli, road.io);
    assert.deepEqual(posts(road.calls).map((c) => path.basename(String(c.body!.sourceVideoPath))), ["cut-only.mp4"]);
  });

  test("a file that is still growing is left for later", async () => {
    put("done.mp4");
    put("recording.mp4");
    const { cli, io, calls } = mock({ onSleep: (count) => { if (count === 1) appendFileSync(path.join(folder, "recording.mp4"), Buffer.alloc(512)); } });
    const code = await runWatchCommand([folder, "--once"], cli, io);
    assert.equal(code, 0);
    assert.deepEqual(posts(calls).map((c) => path.basename(String(c.body!.sourceVideoPath))), ["done.mp4"]);
    assert.match(io.errLines.join("\n"), /recording\.mp4 is still being written/);
    const later = mock();
    await runWatchCommand([folder, "--once"], later.cli, later.io);
    assert.deepEqual(posts(later.calls).map((c) => path.basename(String(c.body!.sourceVideoPath))), ["recording.mp4"]);
  });

  test("a failed recording is reported, remembered and does not stop the queue", async () => {
    put("a-broken.mp4");
    put("b-good.mp4");
    const { cli, io, calls } = mock({ fail: ["a-broken.mp4"] });
    const code = await runWatchCommand([folder, "--once"], cli, io);
    assert.equal(code, 1);
    assert.equal(posts(calls).length, 2);
    assert.match(io.errLines.join("\n"), /a-broken\.mp4: The first cut failed: source has no audio stream/);
    const again = mock();
    assert.equal(await runWatchCommand([folder, "--once"], again.cli, again.io), 0);
    assert.equal(posts(again.calls).length, 0);
    assert.match(again.io.errLines.join("\n"), /1 failed before.*vibe-edit make/);
  });

  test("--json prints one object with a row per recording", async () => {
    put("talk.mp4");
    const { cli, io } = mock();
    await runWatchCommand([folder, "--once", "--json"], { ...cli, asJson: true }, io);
    assert.equal(io.outLines.length, 1);
    const data = JSON.parse(io.outLines[0]) as { folder: string; mode: string; results: Array<Record<string, unknown>> };
    assert.equal(data.folder, folder);
    assert.equal(data.mode, "cut");
    assert.ok(!("qaPassed" in data.results[0]));
    assert.deepEqual(data.results.map((r) => [r.file, r.status, r.projectId]), [["talk.mp4", "done", "p-talk.mp4"]]);
  });
});

describe("watch --once for real", () => {
  test("a recording dropped in a folder becomes a project with a first cut, once", { timeout: 240_000 }, async () => {
    const clip = path.join(folder, "talk.mp4");
    const gate = "between(t,0.4,1.6)+between(t,1.9,2.8)+between(t,5.9,7.0)";
    const made = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "testsrc2=s=320x240:r=30:d=8",
      "-f", "lavfi", "-i", `aevalsrc='0.25*sin(2*PI*220*t)*(${gate})+0.0015*(random(0)-0.5)':s=48000:d=8`,
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", clip]);
    assert.equal(made.status, 0, made.stderr?.toString());
    const api = await createCliApi(paths, { ...process.env, VIBE_EDIT_HOME: paths.home, VIBE_EDIT_URL: "", VIBE_EDIT_PORT: "1" });
    const cli: CliContext = { paths, asJson: true, api: async () => api };
    const io: MakeIo & { outLines: string[] } = {
      outLines: [], err: () => undefined, out: (l) => void io.outLines.push(l),
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 150))), onInterrupt: () => () => undefined,
    };
    assert.equal(await runWatchCommand([folder, "--once", "--json"], cli, io), 0);
    const first = JSON.parse(io.outLines[0]) as { results: Array<{ file: string; status: string; projectId: string }> };
    assert.deepEqual(first.results.map((r) => [r.file, r.status]), [["talk.mp4", "done"]]);
    const list = async () => (await api.request<{ projects: ProjectState[] }>("GET", "/api/projects")).projects;
    let projects = await list();
    assert.equal(projects.length, 1);
    assert.deepEqual(projects[0].versions.map((v) => v.stage), ["first_cut"]);
    assert.ok(projects[0].versions[0].durationSec < projects[0].sourceDurationSec - 1.5);

    io.outLines.length = 0;
    assert.equal(await runWatchCommand([folder, "--once", "--json"], cli, io), 0);
    assert.deepEqual((JSON.parse(io.outLines[0]) as { results: unknown[] }).results, []);
    assert.equal((await list()).length, 1);

    // The whole road continues in the same project.
    io.outLines.length = 0;
    const code = await runWatchCommand([folder, "--once", "--make", "--json"], cli, io);
    assert.ok(code === 0 || code === 2);
    const road = JSON.parse(io.outLines[0]) as { results: Array<{ projectId: string; outputPath: string }> };
    projects = await list();
    assert.equal(projects.length, 1);
    assert.equal(road.results[0].projectId, projects[0].id);
    assert.ok(existsSync(road.results[0].outputPath));
    assert.deepEqual(readdirSync(folder), ["talk.mp4"]);
  });
});
