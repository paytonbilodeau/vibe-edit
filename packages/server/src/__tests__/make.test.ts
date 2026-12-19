import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import type { JobStatus, ProjectState } from "@vibe-edit/shared";
import { createApp, createContext, type AppContext } from "../app.js";
import { EXTENSION_COMMANDS, type CliApi, type CliContext } from "../cli-ext.js";
import { commandHelp } from "../cli-help.js";
import { validateFlags } from "../cli-flags.js";
import { parseMakeArgs, runMakeCommand, type MakeIo } from "../cli-make.js";
import { createCliApi } from "../connect.js";
import type { JobContext } from "../jobs.js";
import { probeMedia } from "../media.js";
import { resolvePaths, type Paths } from "../paths.js";
import { reuseVerdict, runMake, type MakeResult, type MakeSteps } from "../wf-make.js";

process.env.VIBE_EDIT_TRANSCRIBER = "none"; // the engine cuts on sound alone in tests
process.env.VIBE_EDIT_NO_BROWSER = "1";

let tmp: string;
let paths: Paths;
let ctx: AppContext;
let src: string;

function ffmpeg(args: string[]): void {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args]);
  assert.equal(r.status, 0, r.stderr?.toString());
}

/** Speech-like bursts with a three second silence in the middle. */
function makeClip(file: string, seconds = 9): void {
  const gate = "between(t,0.4,1.6)+between(t,1.9,2.8)+between(t,5.9,7.0)+between(t,7.3,8.4)";
  ffmpeg([
    "-f", "lavfi", "-i", `testsrc2=s=320x240:r=30:d=${seconds}`,
    "-f", "lavfi", "-i", `aevalsrc='0.25*sin(2*PI*220*t)*(${gate})+0.0015*(random(0)-0.5)':s=48000:d=${seconds}`,
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", file,
  ]);
}

before(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "vibe-make-test-"));
  paths = resolvePaths({ home: path.join(tmp, "library"), userHome: path.join(tmp, "home") });
  mkdirSync(paths.userHome, { recursive: true });
  ctx = createContext(paths, 4998);
  createApp(ctx);
  src = path.join(tmp, "talk.mp4");
  makeClip(src);
});

after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

// ---------------------------------------------------------------------------- arguments and help

describe("make: arguments and help", () => {
  test("the command is registered with its flags", async () => {
    assert.ok(EXTENSION_COMMANDS.make?.usage.startsWith("make <recording>"));
    const help = commandHelp("make")!;
    for (const f of ["--out <value>", "--level <value>", "--mic <value>", "--name <value>", "--no-master", "--open", "--json"]) {
      assert.ok(help.includes(f), `${f} in help`);
    }
    await validateFlags("make", [src, "--level", "tight", "--mic", "auto", "--no-master", "--open", "--json"]);
    await assert.rejects(validateFlags("make", [src, "--fast"]), /Unknown flag --fast/);
  });

  test("defaults: balanced, auto mic, master on", () => {
    const a = parseMakeArgs(["talk.mp4"]);
    assert.equal(a.file, path.resolve("talk.mp4"));
    assert.deepEqual({ level: a.level, mic: a.mic, master: a.master, open: a.open, out: a.out, name: a.name },
      { level: "balanced", mic: "auto", master: true, open: false, out: undefined, name: undefined });
  });

  test("every flag is read", () => {
    const a = parseMakeArgs(["talk.mp4", "--out", "final.mp4", "--level", "tight", "--mic", "wireless", "--name", "Talk one", "--no-master", "--open"]);
    assert.equal(a.out, path.resolve("final.mp4"));
    assert.deepEqual({ level: a.level, mic: a.mic, master: a.master, open: a.open, name: a.name },
      { level: "tight", mic: "wireless", master: false, open: true, name: "Talk one" });
  });

  test("a missing recording, a bad level, a bad mic and a bad output name are refused with the fix", () => {
    assert.throws(() => parseMakeArgs([]), /usage: vibe-edit make <recording>/);
    assert.throws(() => parseMakeArgs(["a.mp4", "--level", "fast"]), /--level must be tight, balanced or conservative/);
    assert.throws(() => parseMakeArgs(["a.mp4", "--mic", "lapel"]), /--mic must be one of auto, no_mic, wireless/);
    assert.throws(() => parseMakeArgs(["a.mp4", "--out", "final.mov"]), /--out must end in \.mp4/);
  });
});

// ---------------------------------------------------------------------------- the reuse rule

function projectLike(patch: Partial<ProjectState> = {}): ProjectState {
  const version = (id: string, stage: "first_cut" | "locked_master") => ({
    id, parentId: null, stage, title: stage, prompt: "", videoPath: `/x/${id}.mp4`, videoUrl: "", durationSec: 5, fps: 30,
    width: 320, height: 240, sha256: id, resolvesNoteIds: [], createdAt: "2026-01-01T00:00:00Z",
  });
  return {
    id: "talk-1", name: "talk", workspaceDir: "/x", sourceVideoPath: "/x/talk.mp4", sourceVideoUrl: "",
    sourceDurationSec: 9, sourceFps: 30, sourceWidth: 320, sourceHeight: 240,
    config: { micProfile: "no_mic", cutLevel: "balanced", colorGrade: "light", aspectRatio: "16:9", useAuphonicIfConfigured: false,
      preferredEngine: "hyperframes", preferredAgent: "manual", activeStyleId: "", spokenMarkers: [] },
    currentTab: "review", cutLocked: true, words: [], cutRanges: [], takeGroups: [],
    versions: [version("v1", "first_cut"), version("v2", "locked_master")], activeVersionId: "v2",
    audioMetrics: { integratedLufs: -16, truePeakDbtp: -2, sampleRate: 48000, channels: 1, profile: "no_mic", denoiser: "bypass" },
    notes: [], beats: [], rules: [], createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    ...patch,
  } as ProjectState;
}

describe("make: reuse rule", () => {
  const want = { level: "balanced" as const, mic: "auto" as const, master: true };

  test("a project the same command left behind is reused", () => {
    assert.deepEqual(reuseVerdict(projectLike(), want), { ok: true });
    assert.deepEqual(reuseVerdict(projectLike(), { ...want, mic: "no_mic" }), { ok: true });
  });

  test("a project that never got its first cut is reused", () => {
    assert.deepEqual(reuseVerdict(projectLike({ versions: [], activeVersionId: null, cutLocked: false, audioMetrics: undefined }), want), { ok: true });
  });

  test("a cut without a master is reused, with or without mastering", () => {
    const p = projectLike({ cutLocked: false, audioMetrics: undefined });
    p.versions = p.versions.slice(0, 1);
    p.activeVersionId = "v1";
    assert.equal(reuseVerdict(p, want).ok, true);
    assert.equal(reuseVerdict(p, { ...want, master: false }).ok, true);
  });

  test("later edits, other settings or a different master make a new project", () => {
    const edited: Array<[string, ProjectState, typeof want | { level: "tight"; mic: "auto"; master: boolean } | { level: "balanced"; mic: "wireless"; master: boolean }]> = [
      ["pending cut changes", projectLike({ cutsPending: true }), want],
      ["a review note", projectLike({ notes: [{ id: "n1" } as ProjectState["notes"][number]] }), want],
      ["another cut level", projectLike(), { ...want, level: "tight" }],
      ["another mic on the master", projectLike(), { ...want, mic: "wireless" }],
      ["a master when only the cut is wanted", projectLike(), { ...want, master: false }],
      ["a dismissed review item", projectLike({ reviewDismissals: [{ kind: "join", reason: "ok", at: "now" }] }), want],
    ];
    for (const [label, p, w] of edited) assert.equal(reuseVerdict(p, w).ok, false, label);
    const recut = projectLike();
    recut.versions = [recut.versions[0], { ...recut.versions[0], id: "v2" }];
    assert.equal(reuseVerdict(recut, want).ok, false, "a second cut version");
    const motion = projectLike();
    motion.versions = [...motion.versions, { ...motion.versions[1], id: "v3", stage: "final" }];
    assert.equal(reuseVerdict(motion, want).ok, false, "a final render");
    const planned = projectLike({ mixes: [{ id: "main", plan: { edits: [{ id: "e1" }] } }] as unknown as ProjectState["mixes"] });
    assert.equal(reuseVerdict(planned, want).ok, false, "an edit in the plan");
  });
});

// ---------------------------------------------------------------------------- stage order in the workflow

interface FakeJob { ctx: JobContext; labels: string[]; abort: (reason?: unknown) => void }

function fakeJob(projectId: string): FakeJob {
  const ctrl = new AbortController();
  const labels: string[] = [];
  const job = { id: "j1", projectId, kind: "make", status: "running", progressPct: 0, stageLabel: "", logs: [], startedAt: "" } as unknown as JobStatus;
  return {
    labels,
    abort: (reason) => ctrl.abort(reason),
    ctx: {
      job, signal: ctrl.signal, log: (line) => void job.logs.push(line),
      progress: (pct, label) => {
        job.progressPct = pct;
        if (label) { job.stageLabel = label; labels.push(label); }
      },
    },
  };
}

function fakeSteps(calls: string[], over: Partial<MakeSteps> = {}): MakeSteps {
  return {
    firstCut: async (wf, id, job) => {
      calls.push("cut");
      job.progress(50, "Listening");
      await wf.store.update(id, (p) => {
        p.versions.push({ id: "v1", parentId: null, stage: "first_cut", title: "First cut", prompt: "", videoPath: src, videoUrl: "",
          durationSec: 6, fps: 30, width: 320, height: 240, sha256: "a", resolvesNoteIds: [], createdAt: new Date().toISOString() });
        p.activeVersionId = "v1";
        p.cutRanges = [
          { id: "r1", srcStart: 0, srcEnd: 3, recStart: 0, duration: 3, kept: true, reason: "speech", proposed: true, proposal: "Filler 'um'. Kept for you to check." },
          { id: "r2", srcStart: 3, srcEnd: 6, recStart: 3, duration: 3, kept: false, reason: "silence", reviewNote: "Check this removed line." },
          { id: "r3", srcStart: 6, srcEnd: 9, recStart: 3, duration: 3, kept: true, reason: "speech" },
        ];
      });
    },
    lockCut: async (wf, id, job, body) => {
      calls.push(`master:${body.micProfile ?? "default"}`);
      job.progress(50, "Mastering sound");
      await wf.store.update(id, (p) => {
        p.versions.push({ ...p.versions[0], id: "v2", stage: "locked_master", sha256: "b" });
        p.activeVersionId = "v2";
        p.cutLocked = true;
      });
    },
    exportMp4: async (_wf, _id, job) => {
      calls.push("export");
      job.job.result = { outputPath: src, qa: { passed: true, failures: [], notes: [] } };
      return src;
    },
    ...over,
  };
}

async function newProject(name: string): Promise<ProjectState> {
  return ctx.store.create({ name, sourceVideoPath: src });
}

describe("make: stage order", () => {
  test("project, cut, master, export run in order and the result says what to check", async () => {
    const p = await newProject("order");
    const calls: string[] = [];
    const job = fakeJob(p.id);
    await runMake(ctx, p.id, job.ctx, { micProfile: "auto" }, { reused: false }, fakeSteps(calls));
    assert.deepEqual(calls, ["cut", "master:default", "export"]);
    const res = job.ctx.job.result as MakeResult;
    assert.equal(res.projectId, p.id);
    assert.equal(res.version, "v2");
    assert.equal(res.outputPath, src);
    assert.equal(res.durationSec, 6);
    assert.ok(Math.abs(res.removedSec - 3) < 0.1, String(res.removedSec));
    assert.equal(res.proposals, 1);
    assert.deepEqual(res.reviewNotes, [{ atSec: 3, note: "Check this removed line." }]);
    assert.deepEqual(res.qa, { passed: true, failed: [] });
    assert.equal(res.micProfile, "no_mic");
    assert.match(res.micReason, /default/);
    assert.deepEqual(res.stages.map((s) => [s.id, s.index, s.count, s.status]),
      [["project", 1, 4, "done"], ["cut", 2, 4, "done"], ["master", 3, 4, "done"], ["export", 4, 4, "done"]]);
    assert.ok(job.labels.some((l) => l.startsWith("Cutting 2 of 4")), job.labels.join(" | "));
    assert.ok(job.labels.some((l) => l.startsWith("Mastering 3 of 4")));
    assert.ok(job.labels.some((l) => l.startsWith("Exporting 4 of 4")));
  });

  test("a chosen mic goes to the master; no master means three stages", async () => {
    const p = await newProject("mic");
    const calls: string[] = [];
    await runMake(ctx, p.id, fakeJob(p.id).ctx, { micProfile: "shotgun" }, { reused: false }, fakeSteps(calls));
    assert.deepEqual(calls, ["cut", "master:shotgun", "export"]);
    const q = await newProject("cut only");
    const only: string[] = [];
    const job = fakeJob(q.id);
    await runMake(ctx, q.id, job.ctx, { master: false }, { reused: false }, fakeSteps(only));
    assert.deepEqual(only, ["cut", "export"]);
    const res = job.ctx.job.result as MakeResult;
    assert.deepEqual(res.stages.map((s) => `${s.id} ${s.index}/${s.count}`), ["project 1/3", "cut 2/3", "export 3/3"]);
    assert.equal(res.micProfile, null);
    assert.equal(res.version, "v1");
  });

  test("a failed first cut stops the road and names the stage", async () => {
    const p = await newProject("cut fails");
    const calls: string[] = [];
    const job = fakeJob(p.id);
    const steps = fakeSteps(calls, { firstCut: async () => { calls.push("cut"); throw new Error("no speech found"); } });
    await assert.rejects(runMake(ctx, p.id, job.ctx, {}, { reused: false }, steps), /The first cut failed: no speech found/);
    assert.deepEqual(calls, ["cut"]);
    const partial = job.ctx.job.result as { projectId: string; failedStage: string };
    assert.equal(partial.projectId, p.id);
    assert.equal(partial.failedStage, "cut");
  });

  test("a failed master keeps the cut and skips the export", async () => {
    const p = await newProject("master fails");
    const calls: string[] = [];
    const job = fakeJob(p.id);
    const steps = fakeSteps(calls, { lockCut: async () => { calls.push("master"); throw new Error("denoiser stopped"); } });
    await assert.rejects(runMake(ctx, p.id, job.ctx, {}, { reused: false }, steps), /Mastering failed: denoiser stopped/);
    assert.deepEqual(calls, ["cut", "master"]);
    assert.equal((job.ctx.job.result as { failedStage: string }).failedStage, "master");
    assert.equal((await ctx.store.get(p.id))!.activeVersionId, "v1");
  });

  test("a failed QA check still returns the file, with the failures listed", async () => {
    const p = await newProject("qa fails");
    const job = fakeJob(p.id);
    const steps = fakeSteps([], {
      exportMp4: async (_wf, _id, j) => {
        j.job.result = { outputPath: src, qa: { passed: false, failures: ["True peak -0.2 dBTP is above -1 dBTP"], notes: ["True peak"] } };
        j.job.exportWarning = "True peak";
        return src;
      },
    });
    await runMake(ctx, p.id, job.ctx, {}, { reused: false }, steps);
    const res = job.ctx.job.result as MakeResult;
    assert.deepEqual(res.qa, { passed: false, failed: ["True peak -0.2 dBTP is above -1 dBTP"] });
    assert.equal(res.outputPath, src);
    assert.equal(job.ctx.job.exportWarning, "True peak");
  });

  test("a cancel during the cut stops before the master", async () => {
    const p = await newProject("cancel");
    const calls: string[] = [];
    const job = fakeJob(p.id);
    const steps = fakeSteps(calls, {
      firstCut: async (_wf, _id, j) => {
        calls.push("cut");
        job.abort(new Error("Job cancelled"));
        j.signal.throwIfAborted();
      },
    });
    await assert.rejects(runMake(ctx, p.id, job.ctx, {}, { reused: false }, steps), /Job cancelled/);
    assert.deepEqual(calls, ["cut"]);
    assert.ok(await ctx.store.get(p.id), "the project is still there");
  });

  test("a reused project skips the stages it already has", async () => {
    const p = await newProject("again");
    const first: string[] = [];
    await runMake(ctx, p.id, fakeJob(p.id).ctx, {}, { reused: false }, fakeSteps(first));
    const second: string[] = [];
    const job = fakeJob(p.id);
    await runMake(ctx, p.id, job.ctx, {}, { reused: true }, fakeSteps(second));
    assert.deepEqual(second, ["export"]);
    const res = job.ctx.job.result as MakeResult;
    assert.equal(res.reused, true);
    assert.deepEqual(res.stages.map((s) => s.status), ["done", "skipped", "skipped", "done"]);
  });
});

// ---------------------------------------------------------------------------- the command against a mocked API

interface Call { method: string; path: string; body?: unknown }

const RESULT: MakeResult = {
  projectId: "talk-1", reused: false, version: "v2", outputPath: "/lib/projects/talk-1/exports/talk.mp4", durationSec: 6, removedSec: 3,
  proposals: 2, reviewNotes: [{ atSec: 3, note: "Check this removed line." }], qa: { passed: true, failed: [] },
  micProfile: "no_mic", micReason: "default profile", stages: [
    { id: "project", label: "Project", index: 1, count: 4, status: "done", sec: 0 },
    { id: "cut", label: "Cutting", index: 2, count: 4, status: "done", sec: 4 },
    { id: "master", label: "Mastering", index: 3, count: 4, status: "done", sec: 5 },
    { id: "export", label: "Exporting", index: 4, count: 4, status: "done", sec: 1 },
  ],
};

function mockCli(jobs: Array<Partial<JobStatus>>, opts: { liveUrl?: string; json?: boolean } = {}) {
  const calls: Call[] = [];
  let poll = 0;
  let interrupt: (() => void) | undefined;
  const io: MakeIo & { errLines: string[]; outLines: string[]; opened: string[]; press: () => void } = {
    errLines: [], outLines: [], opened: [],
    err: (line) => void io.errLines.push(line),
    out: (line) => void io.outLines.push(line),
    open: (url) => { io.opened.push(url); return true; },
    sleep: async () => undefined,
    onInterrupt: (fn) => { interrupt = fn; return () => { interrupt = undefined; }; },
    press: () => interrupt?.(),
  };
  const api: CliApi = {
    async request<T>(method: string, apiPath: string, body?: unknown): Promise<T> {
      calls.push({ method, path: apiPath, body });
      if (method === "POST" && apiPath === "/api/make") {
        return { job: { id: "j1", status: "queued", progressPct: 0, stageLabel: "Queued" }, projectId: "talk-1", reused: false } as T;
      }
      if (apiPath === "/api/jobs/j1/cancel") return { job: { id: "j1", status: "cancelled" } } as T;
      const next = jobs[Math.min(poll++, jobs.length - 1)];
      return { job: { id: "j1", projectId: "talk-1", kind: "make", logs: [], ...next } } as T;
    },
    connection: async (o) => ({
      url: opts.liveUrl ?? (o?.live ? "http://127.0.0.1:4555" : null), source: opts.liveUrl ? "server.json" : "in-process", home: "/lib",
    }),
  };
  const cli: CliContext = { paths: {} as Paths, asJson: !!opts.json, api: async () => api };
  return { cli, io, calls };
}

const running = (stages: MakeResult["stages"]): Partial<JobStatus> =>
  ({ status: "running", progressPct: 40, stageLabel: "x", result: { projectId: "talk-1", reused: false, stages } });

describe("make: the command", () => {
  test("sends one request, prints one line per stage and ends with the file path", async () => {
    const stages = RESULT.stages;
    const { cli, io, calls } = mockCli([
      running([{ ...stages[0] }, { ...stages[1], status: "running" }]),
      running([stages[0], stages[1], { ...stages[2], status: "running" }]),
      { status: "succeeded", progressPct: 100, stageLabel: "Done", result: RESULT },
    ]);
    const code = await runMakeCommand([src, "--level", "tight", "--mic", "wireless", "--name", "Talk"], cli, io);
    assert.equal(code, 0);
    assert.deepEqual(calls[0], { method: "POST", path: "/api/make", body: { sourceVideoPath: src, level: "tight", micProfile: "wireless", name: "Talk", master: true } });
    const err = io.errLines.join("\n");
    for (const line of ["Project 1 of 4", "Cutting 2 of 4", "Mastering 3 of 4", "Exporting 4 of 4"]) {
      assert.equal(io.errLines.filter((l) => l.startsWith(line)).length, 1, `${line} once in:\n${err}`);
    }
    const out = io.outLines.join("\n");
    assert.match(out, /2 proposals left in the cut/);
    assert.match(out, /1 review note/);
    assert.match(out, /vibe-edit review talk-1/);
    assert.equal(io.outLines.at(-1), RESULT.outputPath);
  });

  test("--json prints one object with the agreed fields and nothing else on stdout", async () => {
    const { cli, io } = mockCli([{ status: "succeeded", result: RESULT }], { json: true, liveUrl: "http://127.0.0.1:4173" });
    const code = await runMakeCommand([src, "--json"], cli, io);
    assert.equal(code, 0);
    assert.equal(io.outLines.length, 1);
    const data = JSON.parse(io.outLines[0]) as Record<string, unknown>;
    for (const key of ["projectId", "version", "outputPath", "durationSec", "removedSec", "proposals", "reviewNotes", "qa", "studioUrl"]) {
      assert.ok(key in data, key);
    }
    assert.equal(data.studioUrl, "http://127.0.0.1:4173/?project=talk-1");
    assert.deepEqual(data.qa, { passed: true, failed: [] });
  });

  test("a failed QA check exits 2 with the file still named", async () => {
    const failed = { ...RESULT, qa: { passed: false, failed: ["True peak -0.2 dBTP is above -1 dBTP"] } };
    const { cli, io } = mockCli([{ status: "succeeded", result: failed }]);
    const code = await runMakeCommand([src], cli, io);
    assert.equal(code, 2);
    assert.match(io.outLines.join("\n"), /QA check failed: True peak -0\.2 dBTP is above -1 dBTP/);
    assert.equal(io.outLines.at(-1), RESULT.outputPath);
  });

  test("a failed first cut or master exits 1 and says what is left", async () => {
    for (const [stage, error] of [["cut", "The first cut failed: no speech found"], ["master", "Mastering failed: denoiser stopped"]]) {
      const { cli, io } = mockCli([{ status: "failed", error, result: { projectId: "talk-1", reused: false, stages: [], failedStage: stage } }]);
      const code = await runMakeCommand([src], cli, io);
      assert.equal(code, 1, stage);
      const err = io.errLines.join("\n");
      assert.ok(err.includes(error), err);
      assert.match(err, /talk-1/);
      assert.equal(io.outLines.length, 0);
    }
  });

  test("Ctrl+C cancels the job through the cancel route and keeps the project", async () => {
    const stages = RESULT.stages;
    const m = mockCli([
      running([stages[0], { ...stages[1], status: "running" }]),
      { status: "cancelled", stageLabel: "Stopped", result: { projectId: "talk-1", reused: false, stages: [] } },
    ]);
    const original = m.io.sleep;
    let slept = 0;
    m.io.sleep = async (ms) => { if (++slept === 1) m.io.press(); return original(ms); };
    const code = await runMakeCommand([src], m.cli, m.io);
    assert.equal(code, 130);
    assert.ok(m.calls.some((c) => c.method === "POST" && c.path === "/api/jobs/j1/cancel"), "cancel route called");
    assert.match(m.io.errLines.join("\n"), /Stopped\. Project talk-1 is kept/);
  });

  test("--open opens the Studio on the project through the given opener", async () => {
    const { cli, io } = mockCli([{ status: "succeeded", result: RESULT }]);
    const code = await runMakeCommand([src, "--open"], cli, io);
    assert.equal(code, 0);
    assert.deepEqual(io.opened, ["http://127.0.0.1:4555/?project=talk-1"]);
  });

  test("without --open nothing is opened and no server is started", async () => {
    const { cli, io } = mockCli([{ status: "succeeded", result: RESULT }]);
    await runMakeCommand([src], cli, io);
    assert.deepEqual(io.opened, []);
    assert.match(io.outLines.join("\n"), /vibe_open_studio/);
  });
});

// ---------------------------------------------------------------------------- one real run

describe("make: a real recording", () => {
  test("one command gives a mastered MP4 that is shorter than the recording, and a second run reuses the project", { timeout: 240_000 }, async () => {
    const home = path.join(tmp, "real-library");
    const real = resolvePaths({ home, userHome: path.join(tmp, "home") });
    const api = await createCliApi(real, { ...process.env, VIBE_EDIT_HOME: home, VIBE_EDIT_URL: "", VIBE_EDIT_PORT: "1" });
    const cli: CliContext = { paths: real, asJson: true, api: async () => api };
    const io: MakeIo & { outLines: string[] } = {
      outLines: [], err: () => undefined, out: (l) => void io.outLines.push(l), open: () => false,
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 200))), onInterrupt: () => () => undefined,
    };
    const out = path.join(tmp, "final.mp4");
    const code = await runMakeCommand([src, "--out", out, "--json"], cli, io);
    const data = JSON.parse(io.outLines[0]) as MakeResult & { studioUrl: string | null };
    assert.ok(code === 0 || code === 2, `exit ${code}`);
    assert.equal(code === 0, data.qa.passed);
    assert.equal(data.outputPath, out);
    assert.ok(existsSync(out) && statSync(out).size > 10_000);
    const info = await probeMedia(out);
    const source = await probeMedia(src);
    assert.ok(info.hasVideo && info.hasAudio, "video and audio");
    assert.ok(info.durationSec < source.durationSec - 2, `${info.durationSec} is shorter than ${source.durationSec}`);
    assert.ok(Math.abs(data.durationSec - info.durationSec) < 0.2);
    assert.ok(data.removedSec > 2);
    assert.equal(data.micProfile, "no_mic");
    assert.deepEqual(data.stages.map((s) => s.status), ["done", "done", "done", "done"]);
    assert.ok(existsSync(src), "the recording is untouched");

    // The same command again: same project, nothing cut or mastered twice.
    io.outLines.length = 0;
    await runMakeCommand([src, "--json"], cli, io);
    const again = JSON.parse(io.outLines[0]) as MakeResult;
    assert.equal(again.projectId, data.projectId);
    assert.equal(again.reused, true);
    assert.deepEqual(again.stages.map((s) => s.status), ["done", "skipped", "skipped", "done"]);
    assert.ok(again.outputPath!.startsWith(path.join(home, "projects", data.projectId, "exports")));
    const list = await api.request<{ projects: ProjectState[] }>("GET", "/api/projects");
    assert.equal(list.projects.length, 1);

    // Another level is another edit: a new project.
    io.outLines.length = 0;
    await runMakeCommand([src, "--level", "tight", "--no-master", "--json"], cli, io);
    const tight = JSON.parse(io.outLines[0]) as MakeResult;
    assert.notEqual(tight.projectId, data.projectId);
    assert.deepEqual(tight.stages.map((s) => s.id), ["project", "cut", "export"]);
  });

  test("the recording itself is never the output file", async () => {
    const { cli, io } = mockCli([{ status: "succeeded", result: RESULT }]);
    const home = path.join(tmp, "guard-library");
    const real = resolvePaths({ home, userHome: path.join(tmp, "home") });
    const api = await createCliApi(real, { ...process.env, VIBE_EDIT_HOME: home, VIBE_EDIT_URL: "", VIBE_EDIT_PORT: "1" });
    await assert.rejects(runMakeCommand([src, "--out", src], { ...cli, paths: real, api: async () => api }, io), /--out points at the recording/);
    await assert.rejects(runMakeCommand([path.join(tmp, "missing.mp4")], { ...cli, paths: real, api: async () => api }, io), /does not exist/);
  });
});
