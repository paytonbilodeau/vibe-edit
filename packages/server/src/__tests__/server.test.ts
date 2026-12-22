import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import type { FeedbackNote, JobStatus, MotionTemplate, ProjectState, StyleTokens } from "@vibe-edit/shared";
import { WebSocket } from "ws";
import { VERSION, createApp, createContext, type AppContext } from "../app.js";
import { resolvePaths, type Paths } from "../paths.js";
import { agentUnavailable, detectAgents, extractJson, pickAgent, runAgent, subscriptionEnv } from "../runners.js";
import { startServer } from "../server.js";
import { timelineRate } from "../media.js";
import { applyRangePatch, beatHeadline, beatPlanSummary, planBeatsFor } from "../workflows.js";

process.env.VIBE_EDIT_TRANSCRIBER = "none"; // engine runs acoustic-only in tests

const PNG_1PX =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

let tmp: string;
let paths: Paths;
let ctx: AppContext;
let app: ReturnType<typeof createApp>;
let src: string;
let other: string;
let projectId: string;

function ffmpeg(args: string[]): void {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args]);
  assert.equal(r.status, 0, r.stderr?.toString());
}

function makeClip(file: string, freq: number): void {
  const gate = "between(t,0.5,1.5)+between(t,2.3,3.3)+between(t,3.6,4.4)";
  ffmpeg([
    "-f", "lavfi", "-i", "testsrc2=s=320x240:r=30:d=5",
    "-f", "lavfi", "-i", `aevalsrc='0.25*sin(2*PI*${freq}*t)*(${gate})+0.0015*(random(0)-0.5)':s=48000:d=5`,
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", file,
  ]);
}

async function json<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

const req = (p: string, init?: RequestInit) => app.request(p, init);
const send = (method: string, p: string, body?: unknown) =>
  req(p, { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

before(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "vibe-server-test-"));
  paths = resolvePaths({ home: path.join(tmp, ".vibe-edit"), userHome: path.join(tmp, "home") });
  mkdirSync(paths.userHome, { recursive: true });
  ctx = createContext(paths, 4999);
  app = createApp(ctx);
  src = path.join(tmp, "talk.mp4");
  other = path.join(tmp, "other.mp4");
  makeClip(src, 220);
  makeClip(other, 330);
});

after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

describe("projects and media", () => {
  test("timeline rates agree across slightly irregular proxies and real fractional sources", () => {
    assert.equal(timelineRate("30/1", "1072800/35761"), 30);
    assert.equal(timelineRate("30/1", "30000/1001"), 30000 / 1001);
    assert.equal(timelineRate("90000/1", "24/1"), 24);
    assert.equal(timelineRate("0/0", "0/0"), 30);
  });

  test("health", async () => {
    const res = await req("/api/health");
    assert.equal(res.status, 200);
    const { weekly, ...body } = await json<{ ok: boolean; version: string; port: number; workspaceRoot: string;
      weekly: { state: string; id: string; slot: string; due: boolean } }>(res);
    assert.equal(weekly.state, "pending");
    assert.match(weekly.id, /^vibe-edit-weekly-[a-f0-9]{24}$/);
    assert.equal(weekly.slot, "Sunday 08:00");
    assert.equal(weekly.due, true);
    assert.deepEqual(body, { ok: true, version: VERSION, port: 4999, workspaceRoot: paths.home });
  });

  test("create from local path, list, get, patch config", async () => {
    const res = await send("POST", "/api/projects", { name: "Talk", sourceVideoPath: src, config: { cutLevel: "tight" } });
    assert.equal(res.status, 201);
    const { project } = await json<{ project: ProjectState }>(res);
    projectId = project.id;
    assert.equal(project.config.cutLevel, "tight");
    assert.ok(Math.abs(project.sourceDurationSec - 5) < 0.1);
    assert.equal(project.sourceWidth, 320);
    const list = await json<{ projects: ProjectState[] }>(await req("/api/projects"));
    assert.equal(list.projects.length, 1);
    const patched = await json<{ project: ProjectState }>(await send("PATCH", `/api/projects/${projectId}/config`, { micProfile: "shotgun" }));
    assert.equal(patched.project.config.micProfile, "shotgun");
    assert.equal((await send("PATCH", `/api/projects/${projectId}/config`, { micProfile: "banana" })).status, 400);
    assert.equal((await req("/api/projects/nope")).status, 404);
    assert.equal((await send("POST", "/api/projects", { name: "x", sourceVideoPath: path.join(tmp, "missing.mp4") })).status, 400);
  });

  test("multipart upload", async () => {
    const form = new FormData();
    form.set("name", "Uploaded");
    form.set("config", JSON.stringify({ aspectRatio: "9:16" }));
    form.set("video", new Blob([readFileSync(other)], { type: "video/mp4" }), "other.mp4");
    const res = await req("/api/projects", { method: "POST", body: form });
    assert.equal(res.status, 201);
    const { project } = await json<{ project: ProjectState }>(res);
    assert.ok(project.sourceVideoPath.startsWith(path.join(paths.home, "uploads")));
    assert.equal(project.config.aspectRatio, "9:16");
    assert.equal(readFileSync(project.sourceVideoPath).length, readFileSync(other).length);
  });

  test("stream an import without buffering multipart, preserving names and bytes", async () => {
    const file = readFileSync(src);
    const input = {name: "Café 01", filename:"camera.mov", size:file.length, config:{cutLevel:"tight"}};
    const response = await req("/api/projects/upload", {
      method:"POST", body:file, headers:{
        "content-type":"application/octet-stream",
        "x-vibe-upload":encodeURIComponent(JSON.stringify(input)),
      },
    });
    assert.equal(response.status, 201);
    const {project} = await json<{project:ProjectState}>(response);
    assert.equal(project.name, input.name);
    assert.equal(project.config.cutLevel,"tight");
    assert.deepEqual(readFileSync(project.sourceVideoPath),file);
    assert.equal(path.extname(project.sourceVideoPath),".mov");
  });

  test("bad, truncated and oversized media leave no partial copy or project", async () => {
    const list = () => readdirSync(path.join(paths.home,"uploads")).sort();
    const files = list();
    const count = (await ctx.store.list()).length;
    for (const [filename,size] of [["bad.mp4",5],["short.mov",6],["large.mp4",4],["wrong.html",5]] as const) {
      const res = await req("/api/projects/upload",{method:"POST",body:"noise",headers:{
        "content-type":"application/octet-stream",
        "x-vibe-upload":encodeURIComponent(JSON.stringify({filename,size,name:"Bad"})),
      }});
      assert.ok(res.status >= 400 && res.status < 500);
      assert.deepEqual(list(),files);
    }
    const big = await req("/api/projects",{method:"POST",body:"a",headers:{"content-type":"multipart/form-data","content-length":"200000000"}});
    assert.equal(big.status,413);
    assert.equal((await ctx.store.list()).length,count);
  });

  test("byte-range streaming", async () => {
    const full = await req(`/api/projects/${projectId}/media/source`);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get("accept-ranges"), "bytes");
    const size = Number(full.headers.get("content-length"));
    await full.arrayBuffer();
    const part = await req(`/api/projects/${projectId}/media/source`, { headers: { Range: "bytes=100-199" } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get("content-range"), `bytes 100-199/${size}`);
    assert.equal((await part.arrayBuffer()).byteLength, 100);
    const suffix = await req(`/api/projects/${projectId}/media/source`, { headers: { Range: "bytes=-10" } });
    assert.equal((await suffix.arrayBuffer()).byteLength, 10);
    const bad = await req(`/api/projects/${projectId}/media/source`, { headers: { Range: `bytes=${size + 10}-` } });
    assert.equal(bad.status, 416);
    const escape = await req(`/api/projects/${projectId}/media/..%2F..%2F..%2Fetc%2Fpasswd`);
    assert.ok([403, 404].includes(escape.status));
    for (const file of ["project.json", "waveforms.json", "exports/old.mp4", "work/test.jpg"]) {
      assert.equal((await req(`/api/projects/${projectId}/media/${file}`)).status, 403);
    }
  });

  test("waveform peaks", async () => {
    const res = await req(`/api/projects/${projectId}/waveform`);
    const wave = await json<{ peaks: number[]; durationSec: number; sampleRate: number }>(res);
    assert.equal(wave.peaks.length, 1000);
    assert.equal(Math.max(...wave.peaks), 1);
    assert.ok(wave.peaks[50] < 0.05, "silence at 0.25 s should be near zero");
    assert.ok(wave.peaks[200] > 0.5, "tone at 1.0 s should be loud");
    assert.equal(wave.sampleRate, 8000);
  });
});

describe("notes, rules and versions", () => {
  test("note with annotation PNG, promote to rule, delete", async () => {
    const res = await send("POST", `/api/projects/${projectId}/notes`, {
      versionId: "v0", tab: "review", timestampSec: 1.25, text: "Cut is too tight here", category: "cut",
      bikeMethod: { whatFailed: "clipped word", whyItHurts: "sounds robotic", invariantRule: "Never clip the last consonant" },
      marks: [{ id: "m1", kind: "circle", color: "#ff0", points: [{ x: 0.5, y: 0.5 }] }],
      annotatedPngDataUrl: PNG_1PX,
    });
    assert.equal(res.status, 201);
    const { note } = await json<{ note: FeedbackNote }>(res);
    assert.ok(note.annotatedFramePath && existsSync(note.annotatedFramePath));
    const png = await req(note.annotatedFrameUrl!);
    assert.equal(png.headers.get("content-type"), "image/png");
    const promoted = await json<{ note: FeedbackNote; project: ProjectState }>(await send("PATCH", `/api/projects/${projectId}/notes/${note.id}`, { promotedToRule: true }));
    assert.equal(promoted.note.promotedToRule, true);
    assert.equal(promoted.project.rules[0].rule, "Never clip the last consonant");
    assert.match(readFileSync(path.join(paths.home, "rules.md"), "utf8"), /Never clip the last consonant \(from n-/);
    const notes = await json<{ notes: FeedbackNote[] }>(await req(`/api/projects/${projectId}/notes`));
    assert.equal(notes.notes.length, 1);
    assert.equal((await send("DELETE", `/api/projects/${projectId}/notes/${note.id}`)).status, 200);
    assert.ok(!existsSync(note.annotatedFramePath!));
    assert.equal((await send("POST", `/api/projects/${projectId}/notes`, { versionId: "v0", tab: "review", timestampSec: 1, text: "x", category: "cut", annotatedPngDataUrl: "data:image/png;base64,AAAA" })).status, 400);
  });

  test("content-addressed versions and non-destructive restore", async () => {
    const a = await ctx.store.addVersion(projectId, { filePath: src, stage: "first_cut", title: "A" });
    const b = await ctx.store.addVersion(projectId, { filePath: other, stage: "first_cut", title: "B" });
    assert.notEqual(a.version.sha256, b.version.sha256);
    assert.ok(a.version.videoPath.endsWith(`${a.version.sha256}.mp4`));
    const res = await send("POST", `/api/projects/${projectId}/versions/${a.version.id}/restore`);
    const { project } = await json<{ project: ProjectState }>(res);
    const restored = project.versions[project.versions.length - 1];
    assert.equal(project.activeVersionId, restored.id);
    assert.equal(restored.sha256, a.version.sha256);
    assert.equal(restored.videoPath, a.version.videoPath);
    assert.equal(restored.parentId, b.version.id);
    assert.ok(existsSync(path.join(ctx.store.dir(projectId), "versions", `${restored.id}.json`)));
    assert.match(readFileSync(path.join(ctx.store.dir(projectId), "review-decisions.md"), "utf8"), /Restored v\d+ as v\d+/);
    writeFileSync(b.version.videoPath, "tampered");
    assert.equal((await send("POST", `/api/projects/${projectId}/versions/${b.version.id}/restore`)).status, 400);
  });
});

describe("cut workflow (real engine)", () => {
  test("first cut job, range toggle", async () => {
    const res = await send("POST", `/api/projects/${projectId}/first-cut`, { config: { cutLevel: "tight" } });
    assert.equal(res.status, 202);
    const { job } = await json<{ job: JobStatus }>(res);
    const done = await ctx.jobs.wait(job.id, 120_000);
    assert.equal(done.status, "succeeded", done.error);
    const polled = await json<{ job: JobStatus }>(await req(`/api/jobs/${job.id}`));
    assert.equal(polled.job.progressPct, 100);
    const { project } = await json<{ project: ProjectState }>(await req(`/api/projects/${projectId}`));
    const active = project.versions.find((v) => v.id === project.activeVersionId)!;
    assert.equal(active.stage, "first_cut");
    assert.ok(active.cutMap && active.cutMap.removedSpans.length > 0);
    assert.ok(project.cutRanges.some((r) => !r.kept));
    assert.ok(project.joinMetrics && project.joinMetrics.joins >= 2);
    const stream = await req(active.videoUrl, { headers: { Range: "bytes=0-9" } });
    assert.equal(stream.status, 206);

    const removed = project.cutRanges.find((r) => !r.kept && r.srcStart > 0)!;
    const keptBefore = project.cutRanges.filter((r) => r.kept).reduce((s, r) => s + r.duration, 0);
    const toggled = await json<{ project: ProjectState }>(await send("PATCH", `/api/projects/${projectId}/cuts/${removed.id}`, { kept: true }));
    assert.equal(toggled.project.cutsPending, true);
    const reset = await json<{ project: ProjectState }>(await send("POST", `/api/projects/${projectId}/reset-cuts`));
    assert.deepEqual(reset.project.cutRanges, project.cutRanges);
    assert.equal(reset.project.cutsPending, false);
    assert.equal((await send("POST", `/api/projects/${projectId}/reset-cuts`)).status, 409);
    await send("PATCH", `/api/projects/${projectId}/cuts/${removed.id}`, { kept: true });
    const keptAfter = toggled.project.cutRanges.filter((r) => r.kept).reduce((s, r) => s + r.duration, 0);
    assert.ok(Math.abs(keptAfter - keptBefore - removed.duration) < 1e-6);
    assert.equal((await send("PATCH", `/api/projects/${projectId}/cuts/nope`, { kept: true })).status, 404);
  });

  test("apply cut feedback re-renders range edits in one pass", async () => {
    await send("PATCH", `/api/projects/${projectId}/config`, { preferredAgent: "manual" });
    const { job } = await json<{ job: JobStatus }>(await send("POST", `/api/projects/${projectId}/apply-cut-feedback`, {}));
    const done = await ctx.jobs.wait(job.id, 120_000);
    assert.equal(done.status, "succeeded", done.error);
    const { project } = await json<{ project: ProjectState }>(await req(`/api/projects/${projectId}`));
    const active = project.versions.find((v) => v.id === project.activeVersionId)!;
    const kept = project.cutRanges.filter((r) => r.kept).reduce((s, r) => s + r.duration, 0);
    assert.equal(project.cutsPending, false);
    assert.ok(Math.abs(active.durationSec - kept) < 0.06, `${active.durationSec} vs ${kept}`);
  });

  test("applyRangePatch keeps ranges contiguous", () => {
    const ranges = [
      { id: "a", srcStart: 0, srcEnd: 1, recStart: 0, duration: 1, kept: true },
      { id: "b", srcStart: 1, srcEnd: 2, recStart: 1, duration: 1, kept: false },
      { id: "c", srcStart: 2, srcEnd: 3, recStart: 1, duration: 1, kept: true },
    ];
    assert.throws(() => applyRangePatch(ranges, "a", { srcStart: 0.033333 }), /outer edges/);
    assert.throws(() => applyRangePatch(ranges, "c", { srcEnd: 2.966667 }), /outer edges/);
    const out = applyRangePatch(ranges, "a", { srcEnd: 1.4 });
    assert.equal(out[0].srcEnd, 1.4);
    assert.equal(out[1].srcStart, 1.4);
    assert.equal(out[2].recStart, 1.4);
  });
});

describe("library, styles and sfx", () => {
  const style: StyleTokens = {
    id: "test-mint", name: "Test Mint", mode: "dark",
    palette: { bg: "#0E1116", surface: "#161B22", ink: "#F4F1EA", muted: "#9AA3AE", accent: "#7CE0B5", accentDeep: "#2E9C74" },
    fonts: { display: "Inter Tight", body: "Inter", mono: "JetBrains Mono" },
    cardStyle: "lit-edge", backgroundTexture: "centre-glow", faceCamSlot: true,
    neverList: ["drop shadows behind text"],
    pacingRules: { maxConsecutiveAnimations: 2, minHoldSec: 1.2, maxSfxPer30s: 4, sfxLevelLuUnderVoice: [-18, -12] },
  };

  test("templates list", async () => {
    const res = await json<{ templates: MotionTemplate[] }>(await req("/api/library/templates"));
    assert.ok(Array.isArray(res.templates));
  });

  test("save style pack and export portable skill", async () => {
    assert.equal((await send("POST", "/api/library/styles", style)).status, 201);
    const list = await json<{ styles: StyleTokens[] }>(await req("/api/library/styles"));
    assert.ok(list.styles.some((s) => s.id === "test-mint"));
    const exp = await json<{ skillMarkdown: string; tokensJson: string; folderPath: string }>(await req("/api/library/styles/test-mint/export-skill"));
    assert.match(exp.skillMarkdown, /^---\nname: test-mint/);
    assert.match(exp.skillMarkdown, /drop shadows behind text/);
    assert.ok(existsSync(path.join(exp.folderPath, "SKILL.md")));
    assert.deepEqual(JSON.parse(exp.tokensJson), style);
    assert.equal((await send("POST", "/api/library/styles", { ...style, mode: "neon" })).status, 400);
  });

  test("procedural sfx are valid, gentle and cached", async () => {
    const { sounds } = await json<{ sounds: Array<{ id: string; url: string }> }>(await req("/api/library/sfx"));
    assert.deepEqual(sounds.map((s) => s.id).sort(), ["paper-slide", "pop", "soft-whoosh", "subtle-click", "subtle-tick"]);
    for (const s of sounds) {
      const res = await req(s.url);
      assert.equal(res.headers.get("content-type"), "audio/wav");
      const buf = Buffer.from(await res.arrayBuffer());
      assert.equal(buf.subarray(0, 4).toString(), "RIFF");
      let peak = 0;
      for (let i = 44; i + 1 < buf.length; i += 2) peak = Math.max(peak, Math.abs(buf.readInt16LE(i)));
      assert.ok(peak / 32768 <= 10 ** (-12 / 20) + 0.001, `${s.id} peak too hot`);
    }
    assert.ok(existsSync(path.join(paths.sfxDir, "pop.wav")));
    assert.equal((await send("PATCH", "/api/library/sfx/pop", { approved: "yes" })).status, 200);
    const again = await json<{ sounds: Array<{ id: string; approved?: string }> }>(await req("/api/library/sfx"));
    assert.equal(again.sounds.find((s) => s.id === "pop")?.approved, "yes");
  });

  test("deterministic beat planner honours pacing", () => {
    const p = {
      config: { aspectRatio: "16:9" }, cutRanges: [],
      words: [
        { word: "Stop", start: 0, end: 0.3 }, { word: "editing.", start: 0.35, end: 0.8 },
        { word: "It", start: 1.2, end: 1.3 }, { word: "saves", start: 1.35, end: 1.6 }, { word: "40%", start: 1.65, end: 2.1 }, { word: "time.", start: 2.15, end: 2.5 },
        { word: "Click", start: 3, end: 3.3 }, { word: "the", start: 3.35, end: 3.45 }, { word: "button.", start: 3.5, end: 3.9 },
        { word: "Then", start: 4.5, end: 4.7 }, { word: "export.", start: 4.75, end: 5.2 },
      ],
    } as unknown as ProjectState;
    const tpl = (slug: string, category: MotionTemplate["category"]): MotionTemplate => ({
      id: slug, slug, name: slug, category, aspects: ["16:9"], whenToUse: "", defaultDurationSec: 2, engine: "canvas", previewPath: "", propsSchema: {}, curation: "unmarked",
    });
    const beats = planBeatsFor(p, [tpl("hook-a", "hook"), tpl("stat-a", "data"), tpl("ui-a", "ui"), tpl("step-a", "process")], style);
    assert.equal(beats.length, 4);
    assert.equal(beats[0].templateSlug, "hook-a");
    assert.equal(beats[1].templateSlug, "stat-a");
    assert.equal(beats[1].props.text, "40%");
    assert.equal(beats[2].templateSlug, null, "third animation in a row breaks maxConsecutiveAnimations=2");
    assert.equal(beats[3].templateSlug, "step-a");
    assert.equal(beats[0].props.text, "Stop editing");
    const test60 = planBeatsFor({ ...p, words: [...p.words, { word: "Later.", start: 75, end: 75.5 }] } as ProjectState,
      [tpl("hook-a", "hook")], style, true);
    assert.equal(test60.length, 4, "the 60 second test stops at one minute");
    assert.match(beatPlanSummary(test60, 120, true).note ?? "", /first 60 seconds of 120/);
    assert.equal(beatPlanSummary(test60, 50, true).note, undefined);
    assert.equal(beatPlanSummary(beats, 120, false).plannedUntilSec, 120);
  });

  test("beat titles read as a line, not a cut-off phrase", () => {
    assert.equal(beatHeadline("If you're trying to get more views on your videos"), "If you're trying to get more views...");
    assert.equal(beatHeadline("So the real problem, as I see it, is pacing."), "The real problem...");
    assert.equal(beatHeadline("Stop editing."), "Stop editing");
    assert.equal(beatHeadline("And this changes everything for small channels"), "This changes everything for small channels");
    assert.equal(beatHeadline("You need to stop doing the thing that is slowing you down"), "You need to stop doing the thing...");
  });
});

describe("agents and setup", () => {
  let fakeBin: string;
  before(() => {
    fakeBin = path.join(tmp, "bin");
    mkdirSync(fakeBin, { recursive: true });
    const script = `#!/bin/sh
echo '{"type":"system","subtype":"init"}'
echo "{\\"type\\":\\"result\\",\\"result\\":\\"key=\${ANTHROPIC_API_KEY:-none} openai=\${OPENAI_API_KEY:-none} cc=\${CLAUDECODE:-none} args=$1\\"}"
`;
    writeFileSync(path.join(fakeBin, "claude"), script);
    chmodSync(path.join(fakeBin, "claude"), 0o755);
  });

  test("subscription env strips API keys", () => {
    const env = subscriptionEnv({ ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "b", GEMINI_API_KEY: "c", CLAUDECODE: "1", HOME: "/h" });
    assert.deepEqual(env, { HOME: "/h" });
  });

  test("agent detection", async () => {
    const agents = await detectAgents(paths, fakeBin);
    const claude = agents.find((a) => a.id === "claude")!;
    assert.equal(claude.detected, true);
    assert.equal(claude.cliPath, path.join(fakeBin, "claude"));
    assert.equal(agents.find((a) => a.id === "codex")!.detected, false);
    assert.equal(agents.find((a) => a.id === "manual")!.detected, true);
    const res = await json<{ agents: unknown[] }>(await req("/api/setup/agents"));
    assert.equal(res.agents.length, 6);
  });

  test("a job asks the AI that was named, and looks for one itself only when none was", { skip: process.platform === "win32" }, async () => {
    const home = mkdtempSync(path.join(tmp, "pick-home-"));
    const bin = mkdtempSync(path.join(tmp, "pick-bin-"));
    const p = { ...paths, userHome: home };
    const install = (name: string) => {
      writeFileSync(path.join(bin, name), "#!/bin/sh\n");
      chmodSync(path.join(bin, name), 0o755);
    };
    assert.equal(await pickAgent("auto", p, bin), null, "nothing installed");
    assert.equal(await pickAgent("claude", p, bin), null, "the old default with nothing installed");
    install("cursor-agent");
    assert.equal((await pickAgent("claude", p, bin))?.id, "cursor", "the old default falls back when it is not installed");
    assert.equal(await pickAgent("claude", p, bin, true), null, "named for this request, it is never swapped");
    install("claude");
    assert.deepEqual(await pickAgent("auto", p, bin), { id: "claude", name: "Claude Code", signedIn: false }, "listed by name");
    assert.equal((await pickAgent("cursor", p, bin))?.id, "cursor");
    mkdirSync(path.join(home, ".cursor"));
    assert.deepEqual(await pickAgent("auto", p, bin), { id: "cursor", name: "Cursor Agent", signedIn: true }, "signed in comes first");
    assert.deepEqual(await pickAgent("claude", p, bin), { id: "claude", name: "Claude Code", signedIn: false },
      "a named AI that is installed runs even when its sign-in was not found");
    writeFileSync(path.join(home, ".claude.json"), "{}");
    assert.equal((await pickAgent("auto", p, bin))?.id, "claude");
    assert.equal((await pickAgent("cursor", p, bin))?.id, "cursor");
    assert.equal(await pickAgent("codex", p, bin), null, "a named AI that is not installed is not replaced");
    assert.match(agentUnavailable("codex"), /^Codex CLI was not found/);
    install("grok");
    mkdirSync(path.join(home, ".grok"));
    assert.equal(await pickAgent("grok", p, bin), null, "an AI with no headless runner is not replaced either");
    assert.match(agentUnavailable("grok"), /^Grok CLI cannot run this without a window\. Choose Antigravity, Claude Code, Codex CLI or Cursor Agent\.$/);
    assert.equal(await pickAgent("manual", p, bin), null, "manual never runs an AI");
    assert.match(agentUnavailable("manual"), /copies prompts by hand/);
    assert.match(agentUnavailable("claude"), /^No AI app/);
    assert.match(agentUnavailable("claude", true), /^Claude Code was not found/);
    assert.match(agentUnavailable("auto"), /^No AI app/);
  });

  test("new projects keep the current chat in charge", async () => {
    const { DEFAULT_CONFIG } = await import("../store.js");
    assert.equal(DEFAULT_CONFIG.preferredAgent, "manual");
    assert.deepEqual((await detectAgents(paths, fakeBin)).map((a) => a.name), [
      "Antigravity", "Claude Code", "Codex CLI", "Cursor Agent", "Grok CLI", "Manual (copy prompt)",
    ]);
  });

  test("runner uses the subscription CLI without API keys", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-should-not-leak";
    process.env.CLAUDECODE = "1";
    try {
      const text = await runAgent("claude", "hello", paths, { cwd: tmp, envPath: `${fakeBin}${path.delimiter}/bin${path.delimiter}/usr/bin` });
      assert.equal(text, "key=none openai=none cc=none args=-p");
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
      delete process.env.CLAUDECODE;
    }
  });

  test("connect-mcp writes config, backs up before changes, and is idempotent", async () => {
    const first = await json<{ ok: boolean; configPath: string; backupPath?: string }>(await send("POST", "/api/setup/agents/cursor/connect-mcp"));
    assert.equal(first.ok, true);
    assert.equal(first.backupPath, undefined);
    const cfg = JSON.parse(readFileSync(first.configPath, "utf8"));
    assert.deepEqual(cfg.mcpServers["vibe-edit"].args.slice(-1), ["mcp"]);
    const second = await json<{ backupPath?: string; action: string }>(await send("POST", "/api/setup/agents/cursor/connect-mcp"));
    assert.equal(second.action, "unchanged");
    assert.equal(second.backupPath, undefined);
    cfg.mcpServers["vibe-edit"].command = "/moved/node";
    writeFileSync(first.configPath, JSON.stringify(cfg));
    const third = await json<{ ok: boolean; backupPath?: string }>(await send("POST", "/api/setup/agents/cursor/connect-mcp"));
    assert.equal(third.ok, false);
    assert.equal(third.backupPath, undefined);
    assert.equal(readFileSync(first.configPath, "utf8"), JSON.stringify(cfg));
    cfg.mcpServers["vibe-edit"] = { command: "node", args: [paths.cliPath, "mcp"] };
    writeFileSync(first.configPath, JSON.stringify(cfg));
    const upgraded = await json<{ ok: boolean; backupPath?: string }>(await send("POST", "/api/setup/agents/cursor/connect-mcp"));
    assert.equal(upgraded.ok, true);
    assert.ok(upgraded.backupPath && existsSync(upgraded.backupPath));
    assert.equal(readFileSync(upgraded.backupPath, "utf8"), JSON.stringify(cfg));

    const toml = path.join(paths.userHome, ".codex", "config.toml");
    mkdirSync(path.dirname(toml), { recursive: true });
    writeFileSync(toml, 'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "x"\n');
    await send("POST", "/api/setup/agents/codex/connect-mcp");
    await send("POST", "/api/setup/agents/codex/connect-mcp");
    const text = readFileSync(toml, "utf8");
    assert.equal(text.match(/\[mcp_servers\.vibe-edit\]/g)?.length, 1);
    assert.match(text, /\[mcp_servers\.other\]/);
    assert.match(text, /^model = "gpt-5"/);
    const bad = await json<{ ok: boolean }>(await send("POST", "/api/setup/agents/nope/connect-mcp"));
    assert.equal(bad.ok, false);
    const agents = await detectAgents(paths, fakeBin);
    assert.equal(agents.find((a) => a.id === "cursor")!.mcpConfigured, true);
  });

  test("setup tools doctor", async () => {
    const res = await json<{ tools: Array<{ id: string; installed: boolean }>; computeTips: Record<string, string> }>(await req("/api/setup/tools"));
    assert.ok(res.tools.find((t) => t.id === "ffmpeg")?.installed);
    assert.deepEqual(Object.keys(res.computeTips).sort(), ["boat", "local", "modal", "vps"]);
  });

  test("extractJson handles fenced and bare replies", () => {
    assert.deepEqual(extractJson('Sure!\n```json\n{"edits":[]}\n```'), { edits: [] });
    assert.deepEqual(extractJson('ok {"a":1} trailing'), { a: 1 });
    assert.equal(extractJson("no json"), null);
  });

  test("unknown routes and jobs", async () => {
    assert.equal((await req("/api/jobs/missing")).status, 404);
    assert.equal((await req("/api/nope")).status, 404);
    const root = await req("/");
    assert.equal(root.status, 200);
  });

  test("project exports listing, attachment download, and traversal guard", async () => {
    const expDir = path.join(ctx.store.dir(projectId), "exports");
    mkdirSync(path.join(expDir, "plates"), { recursive: true });
    writeFileSync(path.join(expDir, "captions.vtt"), "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello\n");
    writeFileSync(path.join(expDir, "plates", "p1.mov"), "fake-mov");
    const listed = await json<{ exports: Array<{ name: string; format: string; url: string }> }>(
      await req(`/api/projects/${projectId}/exports`),
    );
    assert.equal(listed.exports.length, 2);
    const vtt = listed.exports.find((e) => e.name === "captions.vtt")!;
    assert.equal(vtt.format, "vtt");
    const dl = await req(vtt.url);
    assert.equal(dl.status, 200);
    assert.match(dl.headers.get("content-type") ?? "", /text\/vtt/);
    assert.match(dl.headers.get("content-disposition") ?? "", /attachment; filename="captions\.vtt"/);
    assert.match(await dl.text(), /^WEBVTT/);
    const escape = await req(`/api/projects/${projectId}/exports/..%2Fproject.json`);
    assert.ok([403, 404].includes(escape.status));
    const badUri = await req(`/api/projects/${projectId}/exports/%E0%A4%A`);
    assert.equal(badUri.status, 403);
    // Symlink inside exports pointing outside must be blocked by canonical realpath check
    const outsideSecret = path.join(tmp, "outside-secret.txt");
    writeFileSync(outsideSecret, "do-not-serve");
    symlinkSync(outsideSecret, path.join(expDir, "leak-link.txt"));
    const symRes = await req(`/api/projects/${projectId}/exports/leak-link.txt`);
    assert.equal(symRes.status, 403);
  });

  test("the demo opens a real cut and restoring it restores the matching ranges", async () => {
    const {project: p} = await json<{project: ProjectState}>(await send("POST", "/api/projects/sample"));
    assert.equal(p.currentTab, "review");
    const cut = p.cutRanges.filter(r => !r.kept);
    assert.equal(cut.length, 2);
    await send("PATCH", `/api/projects/${p.id}/cuts/${cut[0].id}`, { kept: true });
    const {job} = await json<{job: JobStatus}>(await send("POST", `/api/projects/${p.id}/lock-cut`, {}));
    const done = await ctx.jobs.wait(job.id, 120_000);
    assert.equal(done.status, "succeeded", done.error);
    const locked = (await ctx.store.get(p.id))!;
    assert.ok(locked.versions.at(-1)!.durationSec > p.versions[0].durationSec + 0.8);
    assert.equal(locked.versions.at(-1)!.cutMap?.removedSpans.length, 1);
    const restored = await ctx.store.restore(p.id, p.activeVersionId!);
    assert.deepEqual(restored.cutRanges, p.cutRanges);
    assert.equal(restored.cutLocked, false);
  });

  test("cross-site requests cannot read project media or metadata", async () => {
    assert.equal((await req("/api/projects", { headers: { "Sec-Fetch-Site": "cross-site" }})).status, 403);
    assert.equal((await req("/api/projects")).headers.get("Cross-Origin-Resource-Policy"), "same-origin");
  });

  test("CSRF loopback origin guard and sfx id validation", async () => {
    const evil = await req(`/api/projects/${projectId}/config`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
      body: JSON.stringify({ cutLevel: "conservative" }),
    });
    assert.equal(evil.status, 403);
    const local = await req(`/api/projects/${projectId}/config`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:4173" },
      body: JSON.stringify({ cutLevel: "tight" }),
    });
    assert.equal(local.status, 200);
    const badSfx = await send("PATCH", "/api/library/sfx/__proto__", { approved: "yes" });
    assert.equal(badSfx.status, 400);
  });

  test("job cancellation aborts active work cleanly", async () => {
    let aborted = false;
    let markStarted!: () => void;
    const started = new Promise<void>((r) => (markStarted = r));
    const job = ctx.jobs.start(projectId, "export_nle", async (j) => {
      markStarted();
      await new Promise<void>((resolve) => {
        j.signal.addEventListener("abort", () => {
          aborted = true;
          resolve();
        }, { once: true });
      });
    });
    await started;
    const res = await send("POST", `/api/jobs/${job.id}/cancel`);
    assert.equal(res.status, 200);
    const body = await json<{ job: JobStatus }>(res);
    assert.equal(body.job.status, "cancelled");
    const done = await ctx.jobs.wait(job.id, 5000);
    assert.equal(done.status, "cancelled");
    assert.equal(aborted, true);
    assert.equal((await send("POST", "/api/jobs/nonexistent/cancel")).status, 404);
  });
});

describe("websocket", () => {
  test("broadcasts project updates", async () => {
    const server = await startServer({ port: 0, paths });
    try {
      const ws = new WebSocket(`${server.url.replace("http", "ws")}/ws`);
      const messages: Array<{ type: string }> = [];
      await new Promise<void>((resolve, reject) => {
        ws.on("message", (d) => {
          messages.push(JSON.parse(d.toString()));
          if (messages.length === 1) void server.ctx.store.update(projectId, (p) => void (p.currentTab = "review"));
          if (messages.some((m) => m.type === "project:update")) resolve();
        });
        ws.on("error", reject);
      });
      assert.equal(messages[0].type, "hello");
      ws.close();
      const health = await json<{ port: number }>(await fetch(`${server.url}/api/health`));
      assert.equal(health.port, server.port);
    } finally {
      await server.close();
    }
  });
});
