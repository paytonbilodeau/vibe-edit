import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, promises as fs, readFileSync, readdirSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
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
import { checkOutputPath, prepareMake, reuseVerdict, runMake, type MakeResult, type MakeSteps } from "../wf-make.js";

process.env.VIBE_EDIT_TRANSCRIBER = "none"; // the engine cuts on sound alone in tests

let tmp: string;
let paths: Paths;
let ctx: AppContext;
let src: string;

function ffmpeg(args: string[]): void {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args]);
  assert.equal(r.status, 0, r.stderr?.toString());
}

/** Speech-like bursts with a three second silence in the middle. */
function makeClip(file: string, picture = "testsrc2"): void {
  const seconds = 9;
  const gate = "between(t,0.4,1.6)+between(t,1.9,2.8)+between(t,5.9,7.0)+between(t,7.3,8.4)";
  ffmpeg([
    "-f", "lavfi", "-i", `${picture}=s=320x240:r=30:d=${seconds}`,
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
    for (const f of ["--out <value>", "--level <value>", "--mic <value>", "--name <value>", "--no-master", "--json"]) {
      assert.ok(help.includes(f), `${f} in help`);
    }
    await validateFlags("make", [src, "--level", "tight", "--mic", "auto", "--no-master", "--json"]);
    await assert.rejects(validateFlags("make", [src, "--open"]), /Unknown flag --open/);
    await assert.rejects(validateFlags("make", [src, "--fast"]), /Unknown flag --fast/);
  });

  test("defaults: balanced, auto mic, master on", () => {
    const a = parseMakeArgs(["talk.mp4"]);
    assert.equal(a.file, path.resolve("talk.mp4"));
    assert.deepEqual({ level: a.level, mic: a.mic, master: a.master, out: a.out, name: a.name },
      { level: "balanced", mic: "auto", master: true, out: undefined, name: undefined });
  });

  test("every flag is read", () => {
    const a = parseMakeArgs(["talk.mp4", "--out", "final.mp4", "--level", "tight", "--mic", "wireless", "--name", "Talk one", "--no-master"]);
    assert.equal(a.out, path.resolve("final.mp4"));
    assert.deepEqual({ level: a.level, mic: a.mic, master: a.master, name: a.name },
      { level: "tight", mic: "wireless", master: false, name: "Talk one" });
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
  return (await prepareMake(ctx, { name, sourceVideoPath: src })).project;
}

describe("make: only resume untouched make projects", () => {
  test("manual projects, new preferences and context stay separate, even for the same recording", async () => {
    const input = { name: "separate", sourceVideoPath: src };
    const manual = await ctx.store.create(input);
    const first = await prepareMake(ctx, input);
    assert.notEqual(first.project.id, manual.id);
    assert.equal(first.reused, false);
    assert.equal((await prepareMake(ctx, input)).project.id, first.project.id);
    await ctx.store.promoteRule(first.project.id, "Keep the first pause", undefined, "project");
    const next = await prepareMake(ctx, input);
    assert.equal(next.reused, false);
    await ctx.store.update(next.project.id, p => { Object.assign(p, { preferenceContext: { clientId: "local" } }); });
    assert.equal((await prepareMake(ctx, input)).reused, false);
    assert.equal((await ctx.store.get(manual.id))!.versions.length, 0);
  });

  test("changed or linked review logs are never appended to on retry", async () => {
    const input = { name: "review log", sourceVideoPath: src };
    const first = await prepareMake(ctx, input);
    const log = path.join(first.project.workspaceDir, "review-decisions.md");
    appendFileSync(log, "Keep this sentence.\n");
    const second = await prepareMake(ctx, input);
    assert.equal(second.reused, false);
    const other = path.join(tmp, "linked.md");
    linkSync(path.join(second.project.workspaceDir, "review-decisions.md"), other);
    const before = readFileSync(other);
    assert.equal((await prepareMake(ctx, input)).reused, false);
    assert.deepEqual(readFileSync(other), before);
  });

  test("an edit made while queued stops the job before it can cut", async () => {
    const p = await newProject("queued");
    await ctx.store.update(p.id, current => { current.config.colorGrade = "heavy"; });
    const calls: string[] = [];
    await assert.rejects(runMake(ctx, p.id, fakeJob(p.id).ctx, {}, { reused: false }, fakeSteps(calls)), /changed/i);
    assert.deepEqual(calls, []);
  });

  test("the master can be retried after a successful cut", async () => {
    const input = { name: "retry", sourceVideoPath: src };
    const p = await newProject(input.name);
    const steps = fakeSteps([], { lockCut: async () => { throw new Error("stopped"); } });
    await assert.rejects(runMake(ctx, p.id, fakeJob(p.id).ctx, {}, { reused: false }, steps), /stopped/);
    const retry = await prepareMake(ctx, input);
    assert.equal(retry.project.id, p.id);
    const calls: string[] = [];
    await runMake(ctx, p.id, fakeJob(p.id).ctx, {}, retry, fakeSteps(calls));
    assert.deepEqual(calls, ["master:default", "export"]);
  });
});

describe("make: output safety", () => {
  test("refuse existing files and dangling links before starting work", async () => {
    const out = path.join(tmp, "previous.mp4");
    writeFileSync(out, "existing video");
    await assert.rejects(prepareMake(ctx, { sourceVideoPath: src, out }), /already exists/);
    const { cli, io, calls } = mockCli([]);
    await assert.rejects(runMakeCommand([src, "--out", out], cli, io), /already exists/);
    assert.deepEqual(calls, []);
    if (process.platform !== "win32") {
      const link = path.join(tmp, "dangling.mp4");
      symlinkSync(path.join(tmp, "missing-file.mp4"), link);
      await assert.rejects(checkOutputPath(link, src), /already exists/);
    }
  });

  test("delivery without hard links preserves every byte", async t => {
    const out = path.join(tmp, "portable.mp4");
    const run = await prepareMake(ctx, { name: "portable", sourceVideoPath: src, out });
    const job = fakeJob(run.project.id);
    const media = path.join(tmp, "large.mp4");
    writeFileSync(media, Buffer.concat([Buffer.alloc(2 ** 21, 17), readFileSync(src)]));
    t.mock.method(fs, "link", async () => { throw Object.assign(new Error("No links"), { code: "ENOTSUP" }); });
    await runMake(ctx, run.project.id, job.ctx, { out }, run, fakeSteps([], { exportMp4: async () => media }));
    assert.equal((job.ctx.job.result as MakeResult).outputPath, out);
    assert.ok(readFileSync(out).equals(readFileSync(media)));
    assert.deepEqual(readdirSync(tmp).filter(f => f.startsWith(".vibe-make-")), []);
  });

  test("delivery without hard links refuses a name taken after validation", async t => {
    const out = path.join(tmp, "portable-race.mp4");
    const run = await prepareMake(ctx, { name: "portable race", sourceVideoPath: src, out });
    t.mock.method(fs, "link", async () => {
      writeFileSync(out, "another writer", { flag: "wx" });
      throw Object.assign(new Error("No links"), { code: "EPERM" });
    });
    await assert.rejects(runMake(ctx, run.project.id, fakeJob(run.project.id).ctx, { out }, run, fakeSteps([])), /already exists.*project copy/);
    assert.equal(readFileSync(out, "utf8"), "another writer");
  });

  test("a link I/O error stops delivery and preserves the project copy", async t => {
    const out = path.join(tmp, "io-error.mp4");
    const run = await prepareMake(ctx, { name: "io error", sourceVideoPath: src, out });
    const original = readFileSync(src);
    const link = fs.link;
    t.mock.method(fs, "link", async (from: string, to: string) => {
      if (to === out) throw Object.assign(new Error("Disk error"), { code: "EIO" });
      return link(from, to);
    });
    await assert.rejects(runMake(ctx, run.project.id, fakeJob(run.project.id).ctx, { out }, run, fakeSteps([])), /EIO.*project copy/);
    assert.equal(existsSync(out), false);
    assert.ok(readFileSync(src).equals(original));
    assert.deepEqual(readdirSync(tmp).filter(f => f.startsWith(".vibe-make-")), []);
  });

  for (const fault of ["cancel", "replace", "corrupt"] as const) {
    test(`delivery without hard links cleans up only its own file on ${fault}`, async t => {
      const out = path.join(tmp, fault + ".mp4");
      const run = await prepareMake(ctx, { name: "portable " + fault, sourceVideoPath: src, out });
      const job = fakeJob(run.project.id);
      const open = fs.open;
      t.mock.method(fs, "link", async () => { throw Object.assign(new Error("No links"), { code: "EOPNOTSUPP" }); });
      t.mock.method(fs, "open", async (file: string, flags: string | number, mode?: number) => {
        const handle = await open(file, flags, mode);
        if (file === out) {
          const write = handle.writeFile.bind(handle);
          t.mock.method(handle, "writeFile", async (...args: Parameters<typeof write>) => {
            await write(...args);
            if (fault === "corrupt") {
              const byte = readFileSync(src)[0] ^ 0xff;
              await handle.write(Buffer.from([byte]), 0, 1, 0);
            } else {
              if (fault === "replace") {
                await fs.rename(out, out + ".moved");
                writeFileSync(out, "replacement", { flag: "wx" });
              }
              job.abort(new Error("Job cancelled"));
            }
          });
        }
        return handle;
      });
      await assert.rejects(runMake(ctx, run.project.id, job.ctx, { out }, run, fakeSteps([])),
        fault === "corrupt" ? /checksum|verification/i : /Job cancelled/);
      if (fault === "replace") assert.equal(readFileSync(out, "utf8"), "replacement");
      else assert.equal(existsSync(out), false);
      assert.deepEqual(readdirSync(tmp).filter(f => f.startsWith(".vibe-make-")), []);
    });
  }

  test("another writer wins between validation and publication", async () => {
    const out = path.join(tmp, "race.mp4");
    const run = await prepareMake(ctx, { name: "race", sourceVideoPath: src, out });
    const steps = fakeSteps([], { exportMp4: async () => { writeFileSync(out, "another writer"); return src; } });
    await assert.rejects(runMake(ctx, run.project.id, fakeJob(run.project.id).ctx, { out }, run, steps), /already exists/);
    assert.equal(readFileSync(out, "utf8"), "another writer");
    assert.deepEqual(readdirSync(tmp).filter(f => f.startsWith(".vibe-make-")), []);
  });
});

describe("make: stage order", () => {
  test("a silent action split by a breath gets one source window, even without an export", async () => {
    const p = await newProject("picture");
    const job = fakeJob(p.id);
    const steps = fakeSteps([]);
    await runMake(ctx, p.id, job.ctx, { through: "cut" }, { reused: false }, {
      ...steps, firstCut: async (wf, id, j) => {
        await steps.firstCut(wf, id, j);
        await wf.store.update(id, (current) => {
          const gap = current.cutRanges[1];
          Object.assign(gap, { srcEnd: 4, duration: 1, decisionId: "d-gap", reviewNote: "Check the source picture." });
          current.cutRanges.splice(2, 0,
            { ...gap, id: "b", srcStart: 4, srcEnd: 5, reason: "breath", reviewNote: undefined },
            { ...gap, id: "s", srcStart: 5, srcEnd: 6, reviewNote: undefined });
        });
      },
    });
    const result = job.ctx.job.result as MakeResult;
    assert.deepEqual(result.reviewNotes, [{ atSec: 3, endSec: 6, note: "Check the source picture." }]);
    assert.match(result.next.join(" "), /vibe_contact_sheet/);
  });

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
    assert.match(res.next.join(" "), /vibe_toggle_cut_range/);
    assert.doesNotMatch(res.next.join(" "), /vibe_select_take/);
    assert.deepEqual(res.reviewNotes, [{ atSec: 3, endSec: 6, note: "Check this removed line." }]);
    assert.match(res.next.join(" "), /vibe_contact_sheet.*versionId "source".*vibe_cut_span/);
    assert.deepEqual(res.qa, { checked: true, passed: true, failed: [] });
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
    assert.match(res.qa.notes?.join(" ") ?? "", /skipped for this unmastered cut/);
  });

  test("make preserves the checks and skipped reasons once, even with an unmastered cut", async () => {
    const p = await newProject("partial QA");
    const job = fakeJob(p.id);
    const checked = ["flash frames", "join edges in sound"];
    const skipped = ["loudness and true peak: no measured master for this export.", "caption and title safe zones: no verified layout."];
    const warning = "Not checked: " + skipped.join(" ");
    const steps = fakeSteps([], { exportMp4: async (_wf, _id, j) => {
      j.job.result = { qa: { checked, skipped, passed: true, notes: [warning, warning] } };
      return src;
    } });
    await runMake(ctx, p.id, job.ctx, { master: false }, { reused: false }, steps);
    const result = job.ctx.job.result as MakeResult;
    assert.deepEqual(result.qa, { checked: true, checks: checked, skipped, passed: true, failed: [], notes: [warning] });
    assert.match(result.next[0], /skipped/i);
    assert.match(job.labels.at(-1)!, /skipped/i);
  });

  test("make never labels a report with every check skipped as a pass", async () => {
    const p = await newProject("skipped QA");
    const job = fakeJob(p.id);
    const skipped = ["join edges: audio analysis unavailable."];
    const steps = fakeSteps([], { exportMp4: async (_wf, _id, j) => {
      j.job.result = { qa: { checked: [], skipped, passed: true, notes: [] } };
      return src;
    } });
    await runMake(ctx, p.id, job.ctx, {}, { reused: false }, steps);
    const result = job.ctx.job.result as MakeResult;
    assert.deepEqual(result.qa, { checked: false, checks: [], skipped, passed: false, failed: [], notes: ["Not checked: " + skipped[0]] });
    assert.match(result.next[0], /skipped/i);
    assert.match(job.labels.at(-1)!, /skipped/i);
  });

  test("a failure takes priority over skipped checks without turning the warning into a failure", async () => {
    const p = await newProject("partial failure");
    const job = fakeJob(p.id);
    const skipped = ["caption and title safe zones: no verified layout."];
    const warning = "Not checked: " + skipped[0];
    const steps = fakeSteps([], { exportMp4: async (_wf, _id, j) => {
      j.job.result = { qa: { checked: ["blank picture"], skipped, passed: false, notes: ["Black frame", warning] } };
      return src;
    } });
    await runMake(ctx, p.id, job.ctx, {}, { reused: false }, steps);
    const result = job.ctx.job.result as MakeResult;
    assert.deepEqual(result.qa.failed, ["Black frame"]);
    assert.deepEqual(result.qa.notes, [warning]);
    assert.match(job.labels.at(-1)!, /needs a fix/i);
  });

  test("a missing report never becomes a pass, including cut-only jobs", async () => {
    for (const through of ["cut", "export"] as const) {
      const p = await newProject("missing " + through);
      const job = fakeJob(p.id);
      await runMake(ctx, p.id, job.ctx, { through }, { reused: false }, fakeSteps([], { exportMp4: async () => src }));
      const result = job.ctx.job.result as MakeResult;
      assert.deepEqual(result.qa, { checked: false, passed: false, failed: [] });
      assert.match(result.next.join(" "), through === "cut" ? /first cut/i : /vibe_run_qa/);
    }
  });

  test("one take decision can span multiple ranges or be listed only on a group", async () => {
    const p = await newProject("decisions");
    const job = fakeJob(p.id);
    const original = fakeSteps([]);
    await runMake(ctx, p.id, job.ctx, {}, { reused: false }, { ...original, firstCut: async (wf, id, j) => {
      await original.firstCut(wf, id, j);
      await wf.store.update(id, current => {
        current.takeGroups = ["a", "b", "c"].map(id => ({ id, proposed: true, takes: [] }));
        for (const r of current.cutRanges) if (r.kept) Object.assign(r, { proposed: true, takeGroupId: "a" });
        current.words = [{ word: "hello", start: 0, end: 1 }];
      });
    } });
    const result = job.ctx.job.result as MakeResult;
    assert.equal(result.proposals, 3);
    assert.equal(result.speech.timedWords, 1);
    assert.match(result.next.join(" "), /vibe_select_take/);
    assert.match(result.next.join(" "), /vibe_review_cut/);
    assert.match(result.next.join(" "), /rules/);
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
    assert.deepEqual(res.qa, { checked: true, passed: false, failed: ["True peak -0.2 dBTP is above -1 dBTP"], notes: ["True peak"] });
    assert.match(res.next.join(" "), /needs fixes/);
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
  proposals: 2, reviewNotes: [{ atSec: 3, note: "Check this removed line." }], qa: { checked: true, passed: true, failed: [] },
  speech: { timedWords: 20 }, next: [], micProfile: "no_mic", micReason: "default profile", stages: [
    { id: "project", label: "Project", index: 1, count: 4, status: "done", sec: 0 },
    { id: "cut", label: "Cutting", index: 2, count: 4, status: "done", sec: 4 },
    { id: "master", label: "Mastering", index: 3, count: 4, status: "done", sec: 5 },
    { id: "export", label: "Exporting", index: 4, count: 4, status: "done", sec: 1 },
  ],
};

function mockCli(jobs: Array<Partial<JobStatus>>, opts: { json?: boolean } = {}) {
  const calls: Call[] = [];
  let poll = 0;
  let interrupt: (() => void) | undefined;
  const io: MakeIo & { errLines: string[]; outLines: string[]; press: () => void } = {
    errLines: [], outLines: [],
    err: (line) => void io.errLines.push(line),
    out: (line) => void io.outLines.push(line),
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
    assert.match(out, /vibe_get_project.*rules/);
    assert.equal(io.outLines.at(-1), RESULT.outputPath);
  });

  test("--json prints one object with the agreed fields and nothing else on stdout", async () => {
    const { cli, io } = mockCli([{ status: "succeeded", result: RESULT }], { json: true });
    const code = await runMakeCommand([src, "--json"], cli, io);
    assert.equal(code, 0);
    assert.equal(io.outLines.length, 1);
    const data = JSON.parse(io.outLines[0]) as Record<string, unknown>;
    for (const key of ["projectId", "version", "outputPath", "durationSec", "removedSec", "proposals", "reviewNotes", "qa"]) {
      assert.ok(key in data, key);
    }
    assert.ok(!("studioUrl" in data));
    assert.deepEqual(data.qa, { checked: true, passed: true, failed: [] });
  });

  test("a failed QA check exits 2 with the file still named", async () => {
    const failed = { ...RESULT, qa: { checked: true, passed: false, failed: ["True peak -0.2 dBTP is above -1 dBTP"] } };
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

  test("a technically clean draft still points to a cut review", async () => {
    const { cli, io } = mockCli([{ status: "succeeded", result: { ...RESULT, proposals: 0, reviewNotes: [] } }]);
    await runMakeCommand([src], cli, io);
    assert.match(io.outLines.join("\n"), /vibe-edit review talk-1/);
    assert.doesNotMatch(io.outLines.join("\n"), /Studio|https?:/);
  });
});

// ---------------------------------------------------------------------------- one real run

describe("make: a real recording", () => {
  test("a blank picture is saved with a failed check and no successful learning review", { timeout: 120_000 }, async () => {
    const blank = path.join(tmp, "blank.mp4");
    makeClip(blank, "color");
    const run = await prepareMake(ctx, { sourceVideoPath: blank });
    const job = fakeJob(run.project.id);
    await runMake(ctx, run.project.id, job.ctx, {}, run);
    const result = job.ctx.job.result as MakeResult;
    assert.ok(result.outputPath && existsSync(result.outputPath));
    assert.equal(result.qa.checked, true);
    assert.equal(result.qa.passed, false);
    assert.match(result.qa.failed.join(" "), /blank|black/i);
    assert.equal(result.learningReview, undefined);
  });

  test("one command gives a mastered MP4 that is shorter than the recording, and a second run reuses the project", { timeout: 240_000 }, async () => {
    const home = path.join(tmp, "real-library");
    const real = resolvePaths({ home, userHome: path.join(tmp, "home") });
    const api = await createCliApi(real, { ...process.env, VIBE_EDIT_HOME: home, VIBE_EDIT_URL: "", VIBE_EDIT_PORT: "1" });
    const cli: CliContext = { paths: real, asJson: true, api: async () => api };
    const io: MakeIo & { outLines: string[] } = {
      outLines: [], err: () => undefined, out: (l) => void io.outLines.push(l),
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 200))), onInterrupt: () => () => undefined,
    };
    const out = path.join(tmp, "final.mp4");
    const code = await runMakeCommand([src, "--out", out, "--json"], cli, io);
    const data = JSON.parse(io.outLines[0]) as MakeResult;
    assert.ok(code === 0 || code === 2, `exit ${code}`);
    assert.equal(code === 0, data.qa.passed);
    assert.equal(data.outputPath, out);
    assert.equal(data.speech.timedWords, 0);
    assert.equal(data.speech.transcriber, "acoustic");
    assert.match(data.next.join(" "), /no timed words/i);
    assert.equal(data.qa.checked, true);
    if (data.qa.passed) assert.equal(data.learningReview?.status, "recorded");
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
    assert.equal(again.speech.timedWords, 0);
    assert.match(again.next.join(" "), /no timed words/i);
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
    assert.ok(tight.qa.checks?.includes("flash frames"));
    assert.match(tight.qa.skipped?.join(" ") ?? "", /loudness.*safe zones/i);
    assert.equal(tight.qa.notes?.filter(n => /loudness/i.test(n)).length, 1);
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
