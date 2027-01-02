import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { createApp, createContext, resolvePaths, VERSION } from "@vibe-edit/server";
import type { VibeApi } from "../client.js";
import { TOOLS } from "../tools.js";

const home = mkdtempSync(path.join(os.tmpdir(), "vibe-notes-"));
after(() => rmSync(home, { recursive: true, force: true }));
const paths = resolvePaths({ home, userHome: home });
const ctx = createContext(paths, 4338);
const app = createApp(ctx);
const api: VibeApi = {
  async request<T>(method: string, url: string, body?: unknown): Promise<T> {
    const res = await app.request(url, { method, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(await res.text());
    return await res.json() as T;
  },
};
const filePath = path.join(paths.repoRoot, "assets/field-notes.mp4");
const media = { kind: "video", name: "portrait.mp4", label: "Vertical", width: 1080, height: 1920, fps: 30 };
const add = TOOLS.find(t => t.name === "vibe_import_feedback")!;
const dump = TOOLS.find(t => t.name === "vibe_export_notes")!;
const sample = { id: "n3", text: "Raise this.", category: "caption", quote: "bright sky",
  atSec: 2.8, endSec: 3.5, markedAtSec: 3.2, frame: 96 };

async function project() {
  const { id } = await ctx.store.create({ name: "Talk", sourceVideoPath: filePath });
  await ctx.store.addVersion(id, { filePath, title: "Cut", stage: "first_cut" });
  await ctx.store.update(id, p => {
    p.words = ["blue", "sea", "bright", "sky."].map((word, i) => ({ word, start: 1.5 + 0.5 * i, end: 2 + 0.5 * i }));
    p.mixes = [{ id: "short", name: "Portrait", aspect: "9:16", width: 1080, height: 1920, reframe: "center",
      plan: { edits: [] }, createdAt: p.createdAt, updatedAt: p.updatedAt,
      lastRender: { path: path.join(home, media.name), url: media.name, renderedAt: p.updatedAt, mode: "final", edits: 0 } }];
  });
  return id;
}

test("keep times inside or at the quote and move only the misplaced note on another video", async () => {
  const projectId = await project();
  const document = { format: "vibe-note", version: 1, media: { ...media, name: "elsewhere.mp4" }, notes: [sample,
    { ...sample, id: "edge", atSec: 2.44 }, { ...sample, id: "late", atSec: 5, markedAtSec: 5.2 }] };
  const result = await add.handler(api, { projectId, document }) as { byQuote: number };
  const [inside, edge, moved] = (await ctx.store.get(projectId))!.notes;
  assert.deepEqual([inside.timestampSec, inside.markedAtSec, inside.frame], [2.8, 3.2, 96]);
  assert.equal(edge.timestampSec, 2.44);
  assert.equal(moved.timestampSec, 2.5);
  assert.equal(result.byQuote, 1);
});

test("a mix's own file keeps exact frames and pauses despite a different master duration", async () => {
  const projectId = await project();
  const name = "Talk-" + media.name;
  const notes = [
    { ...sample, atSec: 2.503333, markedAtSec: 2.533333, frame: 76 },
    { ...sample, id: "pause", category: "cut", atSec: 3.7, endSec: 4.1, markedAtSec: 3.9, frame: 117 },
  ];
  const report = await add.handler(api, { projectId, document: { format: "vibe-note", version: 1,
    media: { ...media, name, durationSec: 9.433333 }, notes } }) as { byQuote: number; warnings: string[] };
  assert.deepEqual(report.warnings, []);
  assert.equal(report.byQuote, 0);
  const stored = (await ctx.store.get(projectId))!.notes;
  assert.deepEqual(stored.map(n => [n.timestampSec, n.endTimestampSec, n.markedAtSec, n.frame, n.reviewedMixId]),
    notes.map(n => [n.atSec, n.endSec, n.markedAtSec, n.frame, "short"]));
});

test("a mix mark beyond the master survives when the notes omit the mix duration", async () => {
  const projectId = await project();
  const end = (await ctx.store.get(projectId))!.versions[0].durationSec;
  const note = { ...sample, atSec: end + 0.1, markedAtSec: end + 0.2, endSec: end + 0.3, frame: Math.floor((end + 0.2) * 30) };
  await add.handler(api, { projectId, document: { format: "vibe-note", version: 1, media, notes: [note] } });
  const [stored] = (await ctx.store.get(projectId))!.notes;
  assert.deepEqual([stored.timestampSec, stored.markedAtSec, stored.endTimestampSec, stored.frame],
    [note.atSec, note.markedAtSec, note.endSec, note.frame]);
});

test("a cut note on a pause stays there until another word intervenes", async () => {
  const projectId = await project();
  await ctx.store.update(projectId, p => { p.words.push({ word: "Now", start: 4, end: 4.5 }); });
  const pause = { text: "Shorten this gap", category: "cut", quote: sample.quote, atSec: 3.7 };
  await add.handler(api, { projectId, document: { format: "vibe-note", version: 1,
    media: { ...media, name: "another.mp4" }, notes: [pause, { ...pause, atSec: 4.8 }] } });
  assert.deepEqual((await ctx.store.get(projectId))!.notes.map(n => n.timestampSec), [3.7, 2.5]);
});

test("export measures the named render after a recut, including its frame rate", async () => {
  const projectId = await project();
  await add.handler(api, { projectId, document: { format: "vibe-note", version: 1, media, notes: [
    sample, { id: "pause", category: "cut", text: "Trim the pause", atSec: 3.7, endSec: 4, quote: sample.quote }] } });
  const video = path.join(ctx.store.dir(projectId), "renders", "portrait-new.mp4");
  mkdirSync(path.dirname(video), { recursive: true });
  execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=180x320:r=25:d=8.4", "-c:v", "libx264", video]);
  await ctx.store.update(projectId, p => {
    const v = p.versions[0];
    p.versions.push({ ...v, id: "v2", sha256: "recut", durationSec: 8.5,
      cutMap: { removedSpans: [{ atOriginalSec: 0, removedSec: 1, outputSec: 0 }] } });
    p.activeVersionId = "v2";
    p.mixes![0].lastRender = { path: video, url: "", renderedAt: new Date().toISOString(), mode: "final", edits: 0 };
  });
  const out = await dump.handler(api, { projectId }) as { media: typeof media & { durationSec: number }; notes: typeof sample[] };
  assert.deepEqual([out.media.name, out.media.durationSec, out.media.width, out.media.height, out.media.fps],
    ["portrait-new.mp4", 8.4, 180, 320, 25]);
  assert.deepEqual(out.notes.map(n => [n.atSec, n.endSec, n.frame]), [[1.8, 2.5, 55], [2.7, 3, 67]]);
});

test("import from a known earlier cut carries the offset into the quote and the pause after it", async () => {
  const projectId = await project();
  await ctx.store.update(projectId, p => {
    const v = p.versions[0];
    p.versions.push({ ...v, id: "v2", sha256: "recut", durationSec: v.durationSec - 1,
      cutMap: { removedSpans: [{ atOriginalSec: 0, removedSec: 1, outputSec: 0 }] } });
    p.activeVersionId = "v2";
  });
  await add.handler(api, { projectId, document: { format: "vibe-note", version: 1,
    media: { name: "Talk-v1.mp4", durationSec: 9.5, fps: 30 }, notes: [sample,
      { id: "pause", text: "Shorten this pause", category: "cut", quote: sample.quote, atSec: 3.7, endSec: 4 }] } });
  const [phrase, pause] = (await ctx.store.get(projectId))!.notes;
  assert.ok(Math.abs(phrase.timestampSec - 1.8) < 1e-9);
  assert.deepEqual([phrase.frame, pause.timestampSec, pause.endTimestampSec], [66, 2.7, 3]);
});

test("a trim inside a pause moves each note boundary and the marked frame independently", async () => {
  const projectId = await project();
  await ctx.store.update(projectId, p => {
    p.words.push({ word: "Next", start: 5.5, end: 6 });
    const v = p.versions[0];
    v.cutMap = { removedSpans: [{ atOriginalSec: 0, removedSec: 0.5, outputSec: 0 }] };
    p.versions.push({ ...v, id: "v2", sha256: "shorter", durationSec: 8,
      cutMap: { removedSpans: [...v.cutMap.removedSpans, { atOriginalSec: 3.7, removedSec: 1, outputSec: 3.2 }] } });
    p.activeVersionId = "v2";
  });
  const pause = { text: "Shorten the gap", category: "cut", quote: sample.quote, atSec: 4.5, markedAtSec: 4.5, endSec: 4.8, frame: 135 };
  await add.handler(api, { projectId, document: { format: "vibe-note", version: 1,
    media: { name: "Talk-v1.mp4", durationSec: 9, fps: 30 }, notes: [
      pause, { ...pause, atSec: 2.8 }, { ...pause, quote: undefined, atSec: 3.1 },
    ] } });
  const stored = (await ctx.store.get(projectId))!.notes;
  assert.deepEqual(stored.map(n => [n.timestampSec, n.endTimestampSec, n.markedAtSec, n.frame]),
    [[3.5, 3.8, 3.5, 105], [2.8, 3.8, 3.5, 105], [3.1, 3.8, 3.5, 105]]);
});

async function fasterMix(withMap = false) {
  const id = await project();
  await ctx.store.update(id, p => {
    p.sourceDurationSec = p.versions[0].durationSec = 10;
    p.words = ["again", "again", "lantern"].map((word, i) => ({ word, start: 4 * i, end: 4 * i + 0.5 }));
    const render = p.mixes![0].lastRender!;
    render.versionId = "v1";
    render.edits = 1;
    if (withMap) Object.assign(render, { timeline: { pieces: [
      { srcStart: 0, srcEnd: 10, outStart: 0, outEnd: 5, speed: 2 },
    ] } });
  });
  return id;
}

async function trimOpening(id: string) {
  await ctx.store.update(id, p => {
    p.versions.push({ ...p.versions[0], id: "v2", sha256: "shorter", durationSec: p.versions[0].durationSec - 1,
      cutMap: { removedSpans: [{ atOriginalSec: 0, removedSec: 1, outputSec: 0 }] } });
    p.activeVersionId = "v2";
  });
}

const fasterNotes = { format: "vibe-note", version: 1, media: { ...media, durationSec: 5 }, notes: [
  { id: "light", text: "Hold here", atSec: 4, markedAtSec: 4, frame: 120, quote: "lantern" },
  { id: "gap", text: "Shorten", atSec: 2.5 },
  { id: "repeat", text: "Check", atSec: 2, quote: "again" },
] };

test("import from a faster mix follows a unique quote and flags marks with no reliable match", async () => {
  const projectId = await fasterMix();
  await trimOpening(projectId);
  const report = await add.handler(api, { projectId, document: fasterNotes }) as {
    byQuote: number; warnings: string[]; otherCut: { id: string; sourceCut: string }[];
  };
  const stored = (await ctx.store.get(projectId))!.notes;
  assert.deepEqual(stored.map(n => [n.timestampSec, n.markedAtSec, n.frame]), [[7, 7, 210]]);
  assert.equal(report.byQuote, 1);
  assert.deepEqual(report.otherCut.map(n => [n.id, n.sourceCut]), [["gap", media.name], ["repeat", media.name]]);
  assert.match(report.warnings.join(" "), /gap.*repeat/);
});

test("export after a recut leaves unmatched marks on the faster video", async () => {
  const projectId = await fasterMix();
  await add.handler(api, { projectId, document: fasterNotes });
  await trimOpening(projectId);
  const out = await dump.handler(api, { projectId }) as {
    media: typeof media; compare: typeof media; notes: (typeof sample & { sourceCut?: string; unmapped?: boolean })[];
  };
  assert.deepEqual(out.notes.map(n => [n.id, n.sourceCut ?? out.media.name, n.atSec, n.frame]),
    [["repeat", media.name, 2, 60], ["gap", media.name, 2.5, 75], ["light", "Talk-v2.mp4", 7, 210]]);
  assert.equal(out.compare.name, media.name);
  assert.deepEqual(out.notes.filter(n => n.unmapped).map(n => n.id), ["repeat", "gap"]);
});

test("a mix without a duration still keeps separate marks off the new cut when timing is unknown", async () => {
  const projectId = await fasterMix();
  await trimOpening(projectId);
  const document = { ...fasterNotes, media, notes: [{ ...fasterNotes.notes[0], markedAtSec: 4.2, endSec: 4.5 }] };
  const report = await add.handler(api, { projectId, document }) as { added: number; otherCut: typeof sample[] };
  assert.equal(report.added, 0);
  assert.deepEqual([report.otherCut[0].markedAtSec, report.otherCut[0].endSec], [4.2, 4.5]);
});

test("notes already on the cut keep their times alongside a current faster mix", async () => {
  const projectId = await fasterMix();
  await add.handler(api, { projectId, document: { ...fasterNotes, notes: [fasterNotes.notes[0]] } });
  await add.handler(api, { projectId, document: { ...fasterNotes, media: { name: "Talk-v1.mp4", durationSec: 10 },
    notes: [{ id: "cut", text: "Wait", atSec: 8 }] } });
  const out = await dump.handler(api, { projectId }) as {
    media: typeof media; compare: typeof media; notes: (typeof sample & { sourceCut?: string })[];
  };
  assert.deepEqual([out.media.name, out.compare.name], ["Talk-v1.mp4", media.name]);
  assert.deepEqual(out.notes.map(n => [n.sourceCut ?? out.media.name, n.atSec]), [[media.name, 4], ["Talk-v1.mp4", 8]]);
});

test("a rendered speed map moves a range and its marked frame independently without a quote", async () => {
  const projectId = await fasterMix(true);
  await trimOpening(projectId);
  await add.handler(api, { projectId, document: { ...fasterNotes,
    notes: [{ text: "Check", atSec: 3.5, markedAtSec: 4, endSec: 4.5 }] } });
  const [n] = (await ctx.store.get(projectId))!.notes;
  assert.deepEqual([n.timestampSec, n.markedAtSec, n.endTimestampSec, n.frame], [6, 7, 8, 210]);
});

test("a retimed range can end exactly at the end of the shorter cut", async () => {
  const projectId = await fasterMix();
  await trimOpening(projectId);
  await ctx.store.update(projectId, p => {
    p.sourceDurationSec = p.versions[0].durationSec = 4.4;
    p.mixes![0].lastRender!.timeline = { fps: 30, pieces: [
      { srcStart: 0, srcEnd: 4.4, outStart: 0, outEnd: 2.2, speed: 2 },
    ] };
    p.versions[1].durationSec = 3.3;
    p.versions[1].cutMap = { removedSpans: [{ atOriginalSec: 0, removedSec: 1.1, outputSec: 0 }] };
  });
  await add.handler(api, { projectId, document: { ...fasterNotes, media: { ...media, durationSec: 2.2 },
    notes: [{ text: "Through the end", atSec: 1.5, endSec: 2.2 }] } });
  assert.deepEqual((await ctx.store.get(projectId))!.notes.map(n => [n.timestampSec, n.endTimestampSec]), [[1.9, 3.3]]);
});

test("a ramp mark exactly on a trim belongs to the incoming shot", async () => {
  for (const atOriginalSec of [1, 2]) {
    const projectId = await fasterMix();
    await trimOpening(projectId);
    await ctx.store.update(projectId, p => {
      p.mixes![0].lastRender!.timeline = { fps: 30, pieces: [
        { srcStart: 0, srcEnd: 4, outStart: 0, outEnd: 2.2, speed: 2, rampSec: 0.4 },
        { srcStart: 4, srcEnd: 10, outStart: 2.2, outEnd: 8.2, speed: 1 },
      ] };
      p.versions[1].cutMap = { removedSpans: [{ atOriginalSec, removedSec: 1, outputSec: atOriginalSec }] };
    });
    // Frame 33 maps to source second 2, just inside [2, 3) and just outside [1, 2).
    const report = await add.handler(api, { projectId, document: { ...fasterNotes, media: { ...media, durationSec: 8.2 },
      notes: [{ text: "On the join", atSec: 1.1, frame: 33 }] } }) as { otherCut: unknown[] };
    assert.equal(report.otherCut.length, atOriginalSec === 2 ? 1 : 0);
    assert.deepEqual((await ctx.store.get(projectId))!.notes.map(n => n.frame), atOriginalSec === 2 ? [] : [30]);
  }
});

test("retimed notes stay on the reviewed file when a trim removes their anchors or the target is another final", async () => {
  for (const final of [false, true]) {
    const projectId = await fasterMix(true);
    const document = { ...fasterNotes, notes: [
      { id: "gone", text: "Opening", atSec: 0.25, quote: "lantern" },
      { id: "range", text: "Removed", atSec: 0.1, endSec: 0.4 },
      { id: "kept", text: "First remaining frame", atSec: 0.5 },
      { id: "later", text: "Closer", atSec: 1.5 },
    ] };
    await add.handler(api, { projectId, document });
    await trimOpening(projectId);
    await ctx.store.update(projectId, p => {
      if (final) Object.assign(p.versions[1], { stage: "final", durationSec: 4.5 });
    });
    const rejected = final ? ["gone", "range", "kept", "later"] : ["gone", "range"];
    const out = await dump.handler(api, { projectId }) as { notes: (typeof sample & { sourceCut?: string; unmapped?: boolean })[] };
    assert.deepEqual(out.notes.filter(n => n.unmapped).map(n => n.id).sort(), rejected.slice().sort());
    assert.ok(out.notes.filter(n => n.unmapped).every(n => n.sourceCut === media.name));
    assert.deepEqual(out.notes.filter(n => !n.unmapped).map(n => n.atSec), final ? [] : [0, 2]);
    await ctx.store.update(projectId, p => { p.notes = []; });
    const report = await add.handler(api, { projectId, document }) as { otherCut: { id: string }[] };
    assert.deepEqual(report.otherCut.map(n => n.id), rejected);
    assert.deepEqual((await ctx.store.get(projectId))!.notes.map(n => n.frame), final ? [] : [0, 60]);
  }
});

test("a later cut preserves an exact frame and a supplied frame on a rounded timestamp", async () => {
  const projectId = await project();
  await ctx.store.update(projectId, p => {
    const v = p.versions[0];
    p.versions.push({ ...v, id: "v2", sha256: "shorter", durationSec: v.durationSec - 1,
      cutMap: { removedSpans: [{ atOriginalSec: 6, removedSec: 1, outputSec: 6 }] } });
    p.activeVersionId = "v2";
  });
  const earlier = { name: "Talk-v1.mp4", fps: 30 };
  await add.handler(api, { projectId, document: { format: "vibe-note", version: 1, media: earlier, notes: [
    { text: "Hold", atSec: 121 / 30, frame: 121 },
    { text: "Check", atSec: 4, markedAtSec: 121 / 30 },
    { text: "Lift", atSec: 4, markedAtSec: 4.033333, frame: 121 },
  ] } });
  const stored = (await ctx.store.get(projectId))!.notes;
  assert.deepEqual(stored.map(n => n.frame), [121, 121, 121]);
});

test("export computes the frame before rounding a moved mark and respects a new frame rate", async () => {
  const projectId = await project();
  await add.handler(api, { projectId, document: { format: "vibe-note", version: 1, media, notes: [
    { text: "Hold", atSec: 4, markedAtSec: 4.033333, frame: 121 },
    { text: "Check", atSec: 4.5, markedAtSec: 166 / 30, frame: 166 },
  ] } });
  await ctx.store.update(projectId, p => {
    const v = p.versions[0];
    p.mixes![0].lastRender!.versionId = v.id;
    p.versions.push({ ...v, id: "v2", sha256: "shorter", durationSec: v.durationSec - 1,
      cutMap: { removedSpans: [{ atOriginalSec: 4.5, removedSec: 1, outputSec: 4.5 }] } });
    p.activeVersionId = "v2";
  });
  const output = async () => (await dump.handler(api, { projectId }) as { notes: typeof sample[] }).notes;
  assert.deepEqual((await output()).map(n => [n.markedAtSec, n.frame]), [[4.033333, 121], [4.533333, 136]]);
  await ctx.store.update(projectId, p => { p.versions[1].fps = 25; });
  assert.deepEqual((await output()).map(n => n.frame), [100, 113]);
});

test("replacing a mix on the same cut keeps notes on the named video", async () => {
  const projectId = await project();
  const reviewed = { ...media, durationSec: 10 };
  const note = { text: "Hold here", atSec: 8, markedAtSec: 8.1, frame: 243 };
  await add.handler(api, { projectId, document: { format: "vibe-note", version: 1, media: reviewed, notes: [note] } });
  const video = path.join(ctx.store.dir(projectId), "renders", "faster.mp4");
  mkdirSync(path.dirname(video), { recursive: true });
  execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=180x320:r=25:d=5", "-c:v", "libx264", video]);
  await ctx.store.update(projectId, p => {
    p.mixes![0].lastRender = { path: video, url: "", renderedAt: p.updatedAt, versionId: p.activeVersionId!,
      mode: "final", partial: false, edits: 1 };
  });
  const out = await dump.handler(api, { projectId }) as { media: typeof reviewed; notes: typeof note[] };
  assert.deepEqual(out.media, reviewed);
  assert.deepEqual([out.notes[0].atSec, out.notes[0].markedAtSec, out.notes[0].frame], [8, 8.1, 243]);
});

test("notes on two renders of the same mix keep each video's timing on export", async () => {
  const projectId = await project();
  const normal = { ...media, durationSec: 10 };
  const fast = { ...media, name: "fast.mp4", durationSec: 5, fps: 25 };
  for (const video of [normal, fast]) {
    await ctx.store.update(projectId, p => { p.mixes![0].lastRender!.path = path.join(home, video.name); });
    const atSec = video.durationSec * 0.8;
    await add.handler(api, { projectId, document: { format: "vibe-note", version: 1, media: video,
      notes: [{ id: video.name, text: "Hold here", atSec, markedAtSec: atSec, frame: atSec * video.fps }] } });
  }
  const out = await dump.handler(api, { projectId }) as {
    media: typeof normal; compare: typeof fast; notes: (typeof sample & { sourceCut?: string })[];
  };
  assert.deepEqual([out.media, out.compare], [normal, fast]);
  assert.deepEqual(out.notes.map(n => [n.sourceCut ?? out.media.name, n.atSec, n.markedAtSec, n.frame]),
    [[fast.name, 4, 4, 100], [normal.name, 8, 8, 240]]);
  const imported = await add.handler(api, { projectId, document: out }) as { added: number; otherCut: { id: string }[] };
  assert.equal(imported.added, 1);
  assert.equal(imported.otherCut[0].id, normal.name);

  const slow = { ...media, name: "slow.mp4", durationSec: 20 };
  await ctx.store.update(projectId, p => { p.mixes![0].lastRender!.path = path.join(home, slow.name); });
  await add.handler(api, { projectId, document: { format: "vibe-note", version: 1, media: slow,
    notes: [{ text: "Watch", atSec: 16 }] } });
  const more = await dump.handler(api, { projectId }) as { unmapped: { sourceCut: string; atSec: number }[] };
  assert.deepEqual(more.unmapped.map(n => [n.sourceCut, n.atSec]), [[slow.name, 16]]);
});

test("a legacy video name still identifies a mix after a new render", async () => {
  const projectId = await project();
  await add.handler(api, { projectId, document: { schemaVersion: "1.2.0", videoName: media.name, durationSec: 10,
    notes: [{ text: "Hold here", timestampSec: 8 }] } });
  await ctx.store.update(projectId, p => { p.mixes![0].lastRender!.path = filePath; });
  const out = await dump.handler(api, { projectId }) as { media: { name: string; durationSec: number } };
  assert.deepEqual([out.media.name, out.media.durationSec], [media.name, 10]);
});

test("marks already mapped from an earlier mix stay on the new cut when that mix is replaced", async () => {
  const projectId = await project();
  await ctx.store.update(projectId, p => {
    const v = p.versions[0];
    p.mixes![0].lastRender!.versionId = v.id;
    p.versions.push({ ...v, id: "v2", sha256: "recut", durationSec: 8.5,
      cutMap: { removedSpans: [{ atOriginalSec: 0, removedSec: 1, outputSec: 0 }] } });
    p.activeVersionId = "v2";
  });
  await add.handler(api, { projectId, document: { format: "vibe-note", version: 1, media, notes: [sample] } });
  await ctx.store.update(projectId, p => {
    p.mixes![0].lastRender = { path: filePath, mode: "final", versionId: "v2", url: "", renderedAt: p.updatedAt, edits: 1 };
  });
  const out = await dump.handler(api, { projectId }) as { media: typeof media; notes: typeof sample[] };
  assert.deepEqual([out.media.name, out.notes[0].atSec, out.notes[0].markedAtSec], ["Talk-v2.mp4", 1.8, 2.2]);
});

test("round trip preserves ids, reviewed mix, app version and an independent frame copy", async () => {
  const projectId = await project();
  const bytes = Buffer.from("ffd8ffe00010ffd9", "hex");
  const image = path.join(home, "frame.jpg");
  const json = path.join(home, "feedback.json");
  writeFileSync(image, bytes);
  writeFileSync(json, JSON.stringify({ format: "vibe-note", version: 1, media, notes: [{ ...sample, frameImage: "frame.jpg" }] }));
  await add.handler(api, { projectId, path: json });
  const note = (await ctx.store.get(projectId))!.notes[0];
  assert.ok(note.annotatedFramePath && existsSync(note.annotatedFramePath));
  assert.ok(note.annotatedFramePath.startsWith(ctx.store.dir(projectId) + path.sep));
  assert.deepEqual(readFileSync(note.annotatedFramePath), bytes);
  rmSync(image);
  const out = await dump.handler(api, { projectId }) as { source: { appVersion: string }; media: typeof media; notes: { id: string; frameImage: string }[] };
  assert.equal(out.notes[0].id, sample.id);
  assert.equal(out.notes[0].frameImage, "data:image/jpeg;base64," + bytes.toString("base64"));
  assert.equal(out.source.appVersion, VERSION);
  assert.deepEqual([out.media.name, out.media.width, out.media.height], [media.name, 1080, 1920]);
});

test("a missing frame image costs only that note its picture, and export keeps the reference", async () => {
  const projectId = await project();
  const dir = mkdtempSync(path.join(home, "copied-"));
  const json = path.join(dir, "feedback.json");
  writeFileSync(json, JSON.stringify({ format: "vibe-note", version: 1, media, notes: [
    { ...sample, frameImage: "n3-frame.jpg" }, { ...sample, id: "plain", atSec: 2.6 }] }));
  const report = await add.handler(api, { projectId, path: json }) as { added: number; warnings: string[] };
  assert.equal(report.added, 2);
  assert.ok(report.warnings.some((w) => /n3-frame\.jpg/.test(w)), report.warnings.join(" "));
  const out = await dump.handler(api, { projectId }) as { notes: Array<{ id: string; frameImage?: string }> };
  assert.equal(out.notes.find((n) => n.id === sample.id)?.frameImage, "n3-frame.jpg");
});

test("before the mix is rendered again, export names the active cut, not the old render", async () => {
  const projectId = await project();
  await add.handler(api, { projectId, document: { format: "vibe-note", version: 1, media, notes: [sample] } });
  const later = new Date(Date.now() + 60_000).toISOString();
  await ctx.store.update(projectId, p => {
    const v = p.versions[0];
    p.versions.push({ ...v, id: "v2", sha256: "recut", createdAt: later });
    p.activeVersionId = "v2";
  });
  const stale = await dump.handler(api, { projectId }) as { media: { name: string } };
  assert.equal(stale.media.name, "Talk-v2.mp4");
  await ctx.store.update(projectId, p => { p.mixes![0].lastRender!.renderedAt = new Date(Date.now() + 120_000).toISOString(); });
  const fresh = await dump.handler(api, { projectId }) as { media: { name: string; durationSec?: number; fps?: number } };
  assert.equal(fresh.media.name, media.name);
  assert.equal(fresh.media.fps, media.fps);
  assert.equal(fresh.media.durationSec, undefined);
});

test("notes from an earlier cut imported later do not name the old video", async () => {
  const projectId = await project();
  const v = (await ctx.store.get(projectId))!.versions[0];
  const old = { ...media, durationSec: v.durationSec + 1 };
  await add.handler(api, { projectId, document: { format: "vibe-note", version: 1, media: old, notes: [sample] } });
  const out = await dump.handler(api, { projectId }) as { media: { name: string; durationSec: number } };
  assert.equal(out.media.durationSec, v.durationSec);
});

test("export after a recut maps notes, identifies removed words and keeps resolutions", async () => {
  const projectId = await project();
  await add.handler(api, { projectId, document: { format: "vibe-note", version: 1, media, notes: [
    sample, { id: "trim", text: "Shorten", quote: "blue sea", atSec: 1.5 }] } });
  await ctx.store.update(projectId, p => {
    const v = p.versions[0];
    p.versions.push({ ...v, id: "v2", sha256: "new", durationSec: v.durationSec - 1,
      cutMap: { removedSpans: [{ atOriginalSec: 1.5, removedSec: 1, outputSec: 1.5 }] } });
    p.activeVersionId = "v2";
    p.notes[1].resolvedInVersion = "v2";
  });
  const out = await dump.handler(api, { projectId }) as { notes: Array<{ id: string; quoteStatus: string; resolved: boolean; atSec: number; markedAtSec: number; frame: number }> };
  assert.equal(out.notes.length, 2);
  const [cut, kept] = out.notes;
  assert.deepEqual([cut.id, cut.quoteStatus, cut.resolved], ["trim", "removed", true]);
  assert.deepEqual([kept.id, kept.resolved, kept.atSec, kept.markedAtSec, kept.frame], ["n3", false, 1.8, 2.2, 66]);
});

test("notes cannot use an image link to read outside the chosen folder", async t => {
  const projectId = await project();
  const dir = mkdtempSync(path.join(home, "incoming-"));
  const json = path.join(dir, "feedback.json");
  const outside = path.join(home, "outside.jpg");
  writeFileSync(outside, Buffer.from("ffd8ff0000", "hex"));
  if (process.platform === "win32") return t.skip("File symlinks require developer mode on Windows");
  symlinkSync(outside, path.join(dir, "photo.jpg"));
  writeFileSync(json, JSON.stringify({ format: "vibe-note", version: 1, media, notes: [{ ...sample, frameImage: "photo.jpg" }] }));
  await assert.rejects(add.handler(api, { projectId, path: json }), /folder/);
  assert.equal((await ctx.store.get(projectId))!.notes.length, 0);
});

test("a clipped opening word still anchors its quote and a removed repeat stays removed", async () => {
  const projectId = await project();
  await ctx.store.update(projectId, p => {
    p.words.push({ word: "blue", start: 4, end: 4.3 }, { word: "sea", start: 4.3, end: 4.6 });
    p.versions[0].cutMap = { removedSpans: [{ atOriginalSec: 0, removedSec: 1.8, outputSec: 0 }] };
  });
  await add.handler(api, { projectId, document: { format: "vibe-note", version: 1, media, notes: [
    { id: "first", text: "Opening", quote: "blue sea", atSec: 0 },
    { id: "repeat", text: "Repeat", quote: "blue sea", atSec: 2.3 },
  ] } });
  await ctx.store.update(projectId, p => {
    const v = p.versions[0];
    p.versions.push({ ...v, id: "v2", sha256: "recut", cutMap: { removedSpans: [
      ...v.cutMap!.removedSpans, { atOriginalSec: 4, removedSec: 0.7, outputSec: 2.2 },
    ] } });
    p.activeVersionId = "v2";
  });
  const { notes } = await dump.handler(api, { projectId }) as { notes: { id: string; quoteStatus?: string; atSec: number }[] };
  assert.deepEqual(notes.map(n => [n.id, n.atSec, n.quoteStatus]), [["first", 0, undefined], ["repeat", 2.2, "removed"]]);
});

test("explicit mix export measures the current vertical final and maps the cut, range and marked frame", async () => {
  const projectId = await project();
  const mixId = "short";
  const route = `/api/projects/${projectId}`;
  const post = (part: string, body: object) => api.request<{ job: { id: string } }>("POST", route + part, body);
  const explicit = () => dump.handler(api, { projectId, mixId }) as Promise<{
    media: typeof media & { durationSec: number }; notes: (typeof sample & { resolved: boolean })[]; unmapped?: { id: string }[];
  }>;
  const cut = path.join(ctx.store.dir(projectId), "cut.mp4");
  execFileSync("ffmpeg", ["-loglevel", "error", "-ss", "1", "-i", filePath, "-t", "8.5", "-s", "320x180", cut]);
  await ctx.store.addVersion(projectId, { filePath: cut, title: "Trim", stage: "first_cut",
    cutMap: { removedSpans: [{ atOriginalSec: 0, removedSec: 1, outputSec: 0 }] },
    cut: { words: [], cutRanges: [{ id: "r1", srcStart: 1, srcEnd: 9.5, recStart: 0, duration: 8.5, kept: true }] },
  });
  await ctx.store.update(projectId, p => {
    Object.assign(p.mixes![0], { width: 180, height: 320, lastRender: undefined });
  });
  await post("/notes", { versionId: "v2", tab: "review", timestampSec: 3, endTimestampSec: 6, markedAtSec: 4.5,
    text: "Check the finish", category: "cut", marks: [] });
  await post("/plan/edits", { mixId, kind: "speed", srcStart: 2, srcEnd: 6, params: { speed: 2 }, status: "kept" });
  const { job } = await post("/plan/render", { mixId, mode: "final" });
  const done = await ctx.jobs.wait(job.id);
  assert.equal(done.status, "succeeded", done.error);
  const { exportPath, path: renderPath } = done.result as { exportPath: string; path: string };
  const before = await dump.handler(api, { projectId }) as { media: typeof media; notes: typeof sample[] };
  assert.deepEqual([before.media.name, before.media.width, before.notes[0].atSec], ["Talk-v2.mp4", 320, 3]);
  const out = await explicit();
  assert.deepEqual([out.media.name, out.media.width, out.media.height, out.media.fps],
    [path.basename(exportPath), 180, 320, 30]);
  assert.ok(Math.abs(out.media.durationSec - 6.5) < 0.04);
  assert.deepEqual(out.notes.map(n => [n.atSec, n.markedAtSec, n.endSec, n.frame]), [[2, 2.75, 4, 82]]);
  assert.equal(JSON.stringify(out).includes(home), false);
  const cli = JSON.parse(execFileSync(process.execPath, [paths.cliPath, "tool", "vibe_export_notes",
    JSON.stringify({ projectId, mixId }), "--json"], { encoding: "utf8",
    env: { ...process.env, VIBE_EDIT_SESSION: "isolated", VIBE_EDIT_HOME: home, VIBE_EDIT_USER_HOME: home } }));
  assert.deepEqual(cli.media, out.media);
  assert.deepEqual(cli.notes, out.notes);
  const delivery = await ctx.jobs.wait((await post("/export", { format: "mp4", mixId })).job.id);
  assert.equal(delivery.status, "succeeded", delivery.error);
  const delivered = (delivery.result as { outputPath: string }).outputPath;
  assert.equal((await explicit()).media.name, path.basename(delivered));
  writeFileSync(delivered, "replaced");
  await add.handler(api, { projectId, document: { ...out, notes: [{ ...sample, id: "same", atSec: 3 }] } });
  await ctx.store.update(projectId, p => {
    const m = p.mixes![0];
    m.lastFinal = m.lastRender;
    m.lastRender = { path: "preview.mp4", url: "", mode: "preview", renderedAt: p.updatedAt, edits: 1 };
    p.notes.push({ ...p.notes[1], id: "other", reviewedMixId: "wide", reviewedMedia: { kind: "video", name: filePath } });
    p.notes.push({ ...p.notes[1], id: "prior", reviewedMedia: { kind: "video", name: "earlier.mp4" } });
    p.notes.push({ ...p.notes[1], id: "private", frameImage: filePath });
    p.notes.push({ ...p.notes[0], id: "deleted", versionId: "v1", timestampSec: 0.4 });
    p.notes.push({ ...p.notes[0], id: "earlier", versionId: "v1", timestampSec: 1.5, endTimestampSec: 2,
      markedAtSec: 1 + 16 / 30, resolvedInVersion: "v2" });
  });
  const again = await explicit();
  assert.equal(again.media.name, out.media.name);
  assert.deepEqual(again.notes.map(n => n.atSec), [0.5, 2, 3]);
  assert.deepEqual([again.notes[0].endSec, again.notes[0].frame, again.notes[0].resolved], [1, 16, true]);
  assert.deepEqual(again.unmapped?.map(n => n.id), ["other", "prior", "private", "deleted"]);
  assert.equal(JSON.stringify(again).includes(filePath), false);
  await ctx.store.update(projectId, p => { p.mixes![0].lastFinal!.versionId = "v1"; });
  await assert.rejects(explicit(), /current full final/);
  await ctx.store.update(projectId, p => {
    p.mixes![0].lastFinal!.versionId = "v2";
    p.mixes![0].plan.edits[0].params.speed = 1.25;
  });
  await assert.rejects(explicit(), /current full final/);
  await ctx.store.update(projectId, p => { p.mixes![0].plan.edits[0].params.speed = 2; });
  writeFileSync(renderPath, "tampered");
  await assert.rejects(explicit(), /current full final/);
});

test("a retimed final keeps its own review ranges after a preview and a recut", async () => {
  const projectId = await project();
  const route = `/api/projects/${projectId}`;
  await ctx.store.update(projectId, p => {
    Object.assign(p.mixes![0], { width: 180, height: 320, lastRender: undefined });
  });
  await api.request("POST", route + "/plan/edits", { mixId: "short", kind: "speed", srcStart: 0, srcEnd: 4,
    params: { speed: 2 }, status: "kept" });
  const render = async (mode: string, range?: string) => {
    const { job } = await api.request<{ job: { id: string } }>("POST", route + "/plan/render", { mixId: "short", mode, range });
    const done = await ctx.jobs.wait(job.id);
    assert.equal(done.status, "succeeded", done.error);
    return done.result as { exportPath: string };
  };
  const name = path.basename((await render("final")).exportPath);
  await render("preview", "0-1");
  const mix = (await ctx.store.get(projectId))!.mixes![0];
  assert.equal(mix.lastRender!.timeline, undefined);
  assert.ok(mix.lastFinal!.timeline);
  await trimOpening(projectId);
  // Frame 31 on the 30 fps mix is frame 62 before the one-second trim.
  const document = { format: "vibe-note", version: 1, media: { kind: "video", name, fps: 30 },
    notes: [{ text: "Hold this shot", atSec: 1, markedAtSec: 1.033333, endSec: 1.5, frame: 31 },
      { text: "Just before", atSec: 1.033332 }] };
  await add.handler(api, { projectId, document: { ...document, media: { ...document.media, durationSec: 20 } } });
  assert.equal((await ctx.store.get(projectId))!.notes.length, 0);
  await add.handler(api, { projectId, document });
  await add.handler(api, { projectId, document });
  const saved = (await ctx.store.get(projectId))!.notes;
  assert.deepEqual(saved.map(n => [n.timestampSec, n.markedAtSec, n.endTimestampSec, n.frame]),
    [[1, 1.066667, 2, 32], [1.066664, undefined, undefined, 31]]);
});

test("notes follow the eased clock of a speed ramp in both directions", async () => {
  const near = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 0.002, `${actual} is not ${expected}`);
  for (const [speed, at, on] of [[2, 1.5, 1.125], [0.5, 3.4, 5.896]]) {
    const projectId = await project();
    const route = `/api/projects/${projectId}`;
    await ctx.store.update(projectId, p => {
      Object.assign(p.mixes![0], { width: 180, height: 320, lastRender: undefined });
    });
    await api.request("POST", route + "/notes", { versionId: "v1", tab: "review", timestampSec: at,
      text: "Watch the ramp", category: "cut", marks: [] });
    await api.request("POST", route + "/plan/edits", { mixId: "short", kind: "speed", srcStart: 0.5, srcEnd: 3.5,
      params: { speed, rampSec: 0.5 }, status: "kept" });
    const { job } = await api.request<{ job: { id: string } }>("POST", route + "/plan/render", { mixId: "short", mode: "final" });
    const done = await ctx.jobs.wait(job.id);
    assert.equal(done.status, "succeeded", done.error);
    const out = await dump.handler(api, { projectId, mixId: "short" }) as { notes: typeof sample[]; unmapped?: unknown[] };
    assert.equal(out.unmapped?.length ?? 0, 0);
    near(out.notes[0].atSec, on);

    // Send the same moment back from the mix after the opening is trimmed.
    await trimOpening(projectId);
    const name = path.basename((done.result as { exportPath: string }).exportPath);
    await add.handler(api, { projectId, document: { format: "vibe-note", version: 1, media: { kind: "video", name },
      notes: [{ id: "back", text: "Same moment", atSec: on }] } });
    const back = (await ctx.store.get(projectId))!.notes.find(n => n.text === "Same moment");
    assert.ok(back, "the actual render must supply the timing for a note without a quote");
    near(back.timestampSec, at - 1);
  }
});

test("an invalid or missing final never falls back to the active cut for an explicit mix", async () => {
  const projectId = await project();
  for (const suffix of ["short", "missing", "", "short&mixId=other"]) {
    const res = await app.request(`/api/projects/${projectId}/notes/export?mixId=${suffix}`);
    assert.ok(res.status >= 400 && res.status < 500);
    assert.equal((await res.text()).includes(home), false);
  }
});

test("a copied segment leaves ambiguous cut times off the mix but keeps the reviewer's own frame", async () => {
  const projectId = await project();
  const mixId = "short";
  const route = `/api/projects/${projectId}`;
  await ctx.store.update(projectId, p => {
    Object.assign(p.mixes![0], { width: 180, height: 320, lastRender: undefined });
  });
  await api.request("POST", route + "/notes", { versionId: "v1", tab: "review", timestampSec: 1.5,
    text: "Which occurrence?", category: "cut", marks: [] });
  await api.request("POST", route + "/plan/edits", { mixId, kind: "move", srcStart: 1, srcEnd: 2,
    params: { mode: "copy", to: "end" }, status: "kept" });
  const { job } = await api.request<{ job: { id: string } }>("POST", route + "/plan/render", { mixId, mode: "final" });
  const done = await ctx.jobs.wait(job.id);
  assert.equal(done.status, "succeeded", done.error);
  const name = path.basename((done.result as { exportPath: string }).exportPath);
  await add.handler(api, { projectId, document: { format: "vibe-note", version: 1, media: { kind: "video", name, fps: 30 },
    notes: [{ id: "copy", text: "Keep this one", atSec: 10, frame: 300 }] } });
  const out = await dump.handler(api, { projectId, mixId }) as { notes: typeof sample[]; unmapped: { reason: string }[] };
  assert.deepEqual(out.notes.map(n => [n.id, n.atSec, n.frame]), [["copy", 10, 300]]);
  assert.match(out.unmapped[0].reason, /copy/);
});

test("a mark at a mix join follows the incoming picture even when the range ends there", async () => {
  const projectId = await fasterMix();
  await ctx.store.update(projectId, p => {
    Object.assign(p.mixes![0].lastRender!, { timeline: { pieces: [
      { srcStart: 0, srcEnd: 4, outStart: 0, outEnd: 2, speed: 2 },
      { srcStart: 7, srcEnd: 10, outStart: 2, outEnd: 5, speed: 1 },
    ] } });
  });
  await trimOpening(projectId);
  await add.handler(api, { projectId, document: { ...fasterNotes,
    notes: [{ text: "Check the change", atSec: 1.5, endSec: 2, markedAtSec: 2, frame: 60 }] } });
  const [n] = (await ctx.store.get(projectId))!.notes;
  assert.deepEqual([n.timestampSec, n.endTimestampSec, n.markedAtSec, n.frame], [2, 3, 6, 180]);
});
