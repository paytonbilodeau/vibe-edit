import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

test("keep times inside or at the quote and move only the misplaced note", async () => {
  const projectId = await project();
  const document = { format: "vibe-note", version: 1, media, notes: [sample,
    { ...sample, id: "edge", atSec: 2.44 }, { ...sample, id: "late", atSec: 5, markedAtSec: 5.2 }] };
  const result = await add.handler(api, { projectId, document }) as { byQuote: number };
  const [inside, edge, moved] = (await ctx.store.get(projectId))!.notes;
  assert.deepEqual([inside.timestampSec, inside.markedAtSec, inside.frame], [2.8, 3.2, 96]);
  assert.equal(edge.timestampSec, 2.44);
  assert.equal(moved.timestampSec, 2.5);
  assert.equal(result.byQuote, 1);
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
  const fresh = await dump.handler(api, { projectId }) as { media: { name: string } };
  assert.equal(fresh.media.name, media.name);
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
