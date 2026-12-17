import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import type { JobStatus, ProjectState } from "@vibe-edit/shared";
import { createApp, createContext, type AppContext } from "../app.js";
import { resolvePaths, type Paths } from "../paths.js";

process.env.VIBE_EDIT_TRANSCRIBER = "none";

let tmp: string;
let paths: Paths;
let ctx: AppContext;
let app: ReturnType<typeof createApp>;
let clipA: string;
let clipB: string;
let music: string;
let projectId: string;

function ffmpeg(args: string[]): void {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args]);
  assert.equal(r.status, 0, r.stderr?.toString());
}

async function json<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

const req = (p: string, init?: RequestInit) => app.request(p, init);
const send = (method: string, p: string, body?: unknown) =>
  req(p, { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

before(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "vibe-v2-server-test-"));
  paths = resolvePaths({ home: path.join(tmp, ".vibe-edit"), userHome: path.join(tmp, "home") });
  mkdirSync(paths.userHome, { recursive: true });
  ctx = createContext(paths, 0);
  app = createApp(ctx);

  clipA = path.join(tmp, "clipA.mp4");
  clipB = path.join(tmp, "clipB.mp4");
  music = path.join(tmp, "music.wav");
  ffmpeg([
    "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=4",
    "-f", "lavfi", "-i", "aevalsrc='0.22*sin(2*PI*240*t)*(between(t,0.3,1.5)+between(t,2.2,3.4))+0.001*(random(0)-0.5)':s=48000:d=4",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", clipA,
  ]);
  ffmpeg([
    "-f", "lavfi", "-i", "color=c=0x446688:s=320x180:r=30:d=3",
    "-f", "lavfi", "-i", "sine=f=330:sample_rate=48000:duration=3",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", clipB,
  ]);
  ffmpeg([
    "-f", "lavfi", "-i", "sine=f=110:sample_rate=48000:duration=5",
    "-c:a", "pcm_s16le", music,
  ]);
});

after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

describe("v2 pro editing server suite", () => {
  test("create project, take selection, batch cut edit, transcript fix, and join audit", async () => {
    const created = await json<{ project: ProjectState }>(
      await send("POST", "/api/projects", {
        name: "V2 Suite",
        sourceVideoPath: clipA,
        config: { cutLevel: "tight", micProfile: "podcast", colorGrade: "normal", colorPreset: "warm_editorial" },
      }),
    );
    projectId = created.project.id;
    assert.equal(created.project.config.micProfile, "podcast");
    assert.equal(created.project.config.colorPreset, "warm_editorial");

    // Seed words + take group to verify take selection & transcript fix endpoints cleanly
    await ctx.store.update(projectId, (p) => {
      p.words = [
        { word: "Welcom", start: 0.3, end: 0.6 },
        { word: "back", start: 0.65, end: 0.9 },
        { word: "everyone", start: 0.95, end: 1.35 },
        { word: "Welcome", start: 2.2, end: 2.5 },
        { word: "back", start: 2.55, end: 2.85 },
        { word: "everyone", start: 2.9, end: 3.3 },
      ];
      p.cutRanges = [
        { id: "r0000", srcStart: 0.0, srcEnd: 0.3, recStart: 0.0, duration: 0.3, kept: false, reason: "silence" },
        { id: "r0001", srcStart: 0.3, srcEnd: 1.5, recStart: 0.0, duration: 1.2, kept: false, reason: "retake", takeGroupId: "tg001", takeIndex: 1, takeCount: 2, takeScore: 60 },
        { id: "r0002", srcStart: 1.5, srcEnd: 2.2, recStart: 0.0, duration: 0.7, kept: false, reason: "silence" },
        { id: "r0003", srcStart: 2.2, srcEnd: 3.4, recStart: 0.0, duration: 1.2, kept: true, reason: "speech", takeGroupId: "tg001", takeIndex: 2, takeCount: 2, takeScore: 88 },
        { id: "r0004", srcStart: 3.4, srcEnd: 4.0, recStart: 1.2, duration: 0.6, kept: false, reason: "silence" },
      ];
      p.takeGroups = [{
        id: "tg001",
        selectedIndex: 2,
        takes: [
          { takeIndex: 1, start: 0.3, end: 1.5, wordCount: 3, score: 60, selected: false, text: "Welcom back everyone" },
          { takeIndex: 2, start: 2.2, end: 3.4, wordCount: 3, score: 88, selected: true, text: "Welcome back everyone" },
        ],
      }];
    });

    const fixed = await json<{ changed: number; project: ProjectState }>(
      await send("PATCH", `/api/projects/${projectId}/transcript`, { replacements: [{ find: "Welcom", replace: "Welcome" }] }),
    );
    assert.equal(fixed.changed, 1);
    assert.equal(fixed.project.words[0].word, "Welcome");

    // Swap from Take 2 to Take 1
    const swapped = await json<{ project: ProjectState }>(
      await send("POST", `/api/projects/${projectId}/takes/tg001/select`, { takeIndex: 1 }),
    );
    assert.equal(swapped.project.takeGroups?.[0].selectedIndex, 1);
    assert.equal(swapped.project.cutRanges.find((r) => r.id === "r0001")?.kept, true);
    assert.equal(swapped.project.cutRanges.find((r) => r.id === "r0003")?.kept, false);

    // Batch edit back
    const batch = await json<{ editedCount: number; project: ProjectState }>(
      await send("POST", `/api/projects/${projectId}/cuts/batch`, {
        edits: [{ rangeId: "r0003", kept: true }],
      }),
    );
    assert.equal(batch.editedCount, 1);

    const audit = await json<{ joinsTotal: number }>(await send("POST", `/api/projects/${projectId}/audit-joins`, {}));
    assert.equal(audit.joinsTotal, 1);

    // The repeat check reports a phrase of three or more words said again.
    const rep = await json<{ repeats: unknown[] }>(await send("POST", `/api/projects/${projectId}/check-repeats`, {}));
    assert.equal(rep.repeats.length, 1);
  });

  test("color scopes, LUT creation, shot match, and audio/inspection routes", async () => {
    const analysis = await json<{ scopes: { histogram: { luma: number[] } }; skin: { chroma: number } }>(
      await send("POST", `/api/projects/${projectId}/color/analyze`, { scopes: true, skin: true }),
    );
    assert.equal(analysis.scopes.histogram.luma.length, 16);

    const lut = await json<{ lutPath: string }>(
      await send("POST", `/api/projects/${projectId}/color/create-lut`, { name: "Warm Studio", preset: "warm_editorial", fromLog: "slog3" }),
    );
    assert.ok(existsSync(lut.lutPath));

    const matched = await json<{ look: Record<string, number>; lutPath: string }>(
      await send("POST", `/api/projects/${projectId}/color/match`, { referencePath: clipB, saveLut: true }),
    );
    assert.ok(existsSync(matched.lutPath));

    const loud = await json<{ integratedLufs: number }>(await send("POST", `/api/projects/${projectId}/audio/loudness`, {}));
    assert.ok(Number.isFinite(loud.integratedLufs));

    const sheet = await json<{ outputPath: string; timestamps: number[] }>(
      await send("POST", `/api/projects/${projectId}/inspect/sheet`, { count: 4, columns: 2 }),
    );
    assert.ok(existsSync(sheet.outputPath));
    assert.equal(sheet.timestamps.length, 4);

    const frame = await json<{ outputPath: string }>(
      await send("POST", `/api/projects/${projectId}/inspect/frame`, { atSec: 1.0, crop: [10, 10, 90, 90] }),
    );
    assert.ok(existsSync(frame.outputPath));

    const sp = await json<{ sheetPath: string; audioStripDbfs: string }>(
      await send("POST", `/api/projects/${projectId}/inspect/sound-picture`, { atSec: 1.0, count: 4 }),
    );
    assert.ok(existsSync(sp.sheetPath));
    assert.ok(sp.audioStripDbfs.includes("|"));

    const faces = await json<{ recommendedAnchor: { x: number; y: number } }>(
      await send("POST", `/api/projects/${projectId}/inspect/faces`, { atSec: 1.0 }),
    );
    assert.ok(faces.recommendedAnchor.x > 0);

    const lip = await json<{ inSync: boolean }>(await send("POST", `/api/projects/${projectId}/inspect/lip-sync`, {}));
    assert.equal(typeof lip.inSync, "boolean");

    const duckRes = await json<{ job: JobStatus }>(
      await send("POST", `/api/projects/${projectId}/audio/duck`, { musicPath: music }),
    );
    const duckDone = await ctx.jobs.wait(duckRes.job.id, 60_000);
    assert.equal(duckDone.status, "succeeded", duckDone.error);
    assert.ok(existsSync((duckDone.result as { outputPath: string }).outputPath));

    const punchRes = await json<{ job: JobStatus }>(
      await send("POST", `/api/projects/${projectId}/ops/punch-in`, { aspect: "9:16", zoom: 1.15 }),
    );
    const punchDone = await ctx.jobs.wait(punchRes.job.id, 60_000);
    assert.equal(punchDone.status, "succeeded", punchDone.error);
    assert.ok(existsSync((punchDone.result as { outputPath: string }).outputPath));
  });

  test("creative stack tools, scaffolds, skills listing & installation, and EDL export", async () => {
    const tools = await json<{ tools: unknown[]; categories: unknown[]; aiPrompts: Record<string, string> }>(
      await req("/api/setup/tools"),
    );
    assert.ok(tools.tools.length >= 16);
    assert.equal(tools.categories.length, 4);
    assert.ok(tools.aiPrompts.full_stack);

    const sc = await json<{ ok: boolean; outDir: string; files: string[] }>(
      await send("POST", "/api/setup/scaffold", { template: "threejs", outDir: path.join(tmp, "three-demo") }),
    );
    assert.equal(sc.ok, true);
    assert.ok(existsSync(sc.files[0]));

    const skills = await json<{ skills: Array<{ name: string }> }>(await req("/api/skills"));
    assert.ok(skills.skills.length >= 25);
    const one = await json<{ skill: { name: string; content: string } }>(await req("/api/skills/vibe-edit-creative-stack"));
    assert.match(one.skill.content, /Remotion/);

    const inst = await json<{ ok: boolean; installedCount: number }>(await send("POST", "/api/setup/skills/claude/install", { skills: "all" }));
    assert.equal(inst.ok, true);
    assert.equal(inst.installedCount, skills.skills.length);
    assert.ok(existsSync(path.join(paths.userHome, ".claude", "skills", "vibe-edit-dialogue-pass", "SKILL.md")));

    // Reset pending cuts so EDL export is allowed
    await send("POST", `/api/projects/${projectId}/reset-cuts`, {});
    const edlRes = await json<{ job: JobStatus }>(await send("POST", `/api/projects/${projectId}/export`, { format: "edl" }));
    const edlDone = await ctx.jobs.wait(edlRes.job.id, 30_000);
    assert.equal(edlDone.status, "succeeded", edlDone.error);
  });
});
