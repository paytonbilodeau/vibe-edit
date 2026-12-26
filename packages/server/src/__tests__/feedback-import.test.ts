import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { exportNotes, importFeedback } from "../feedback.js";
import { resolvePaths } from "../paths.js";
import { ProjectStore } from "../store.js";

const id = "talk";
const media = { kind: "video", name: "Talk-v1.mp4", durationSec: 10, fps: 30 };
const note = { id: "n1", atSec: 4, text: "Hold", category: "pacing", markedAtSec: 4.5, endSec: 5 };
const doc = { format: "vibe-note", version: 1, media, notes: [note] };
const picture = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

function project(t: TestContext) {
  const home = mkdtempSync(path.join(os.tmpdir(), "vibe-import-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  const store = new ProjectStore(resolvePaths({ home, userHome: home }));
  mkdirSync(store.dir(id), { recursive: true });
  writeFileSync(path.join(store.dir(id), "project.json"), JSON.stringify({
    id, name: "Talk", updatedAt: "2026-01-01", sourceDurationSec: 10, config: {}, words: [], cutRanges: [],
    versions: [{ id: "v1", title: "Original", videoPath: media.name, durationSec: 10, fps: 30, sha256: "first" }],
    activeVersionId: "v1", notes: [], rules: [],
  }));
  return store;
}

test("a retry leaves resolved and edited notes, annotations and project backups alone", async t => {
  const store = project(t);
  const row = { ...note, frameImage: picture, importKey: "untrusted", promotedToRule: true,
    rule: { promoted: true, text: "A proposal" }, marks: [{ kind: "point", points: [{ x: 0.1, y: 0.3 }] }] };
  const input = { ...doc, notes: [row, row] };
  const [first, concurrent] = await Promise.all([importFeedback(store, id, input), importFeedback(store, id, input)]);
  assert.deepEqual([first.added, first.duplicates, concurrent.added, concurrent.duplicates], [1, 1, 0, 2]);
  const [saved] = first.project.notes;
  assert.ok(saved.importKey && saved.importKey !== row.importKey);
  assert.equal(saved.id, note.id);
  assert.equal(saved.promotedToRule, undefined);
  assert.deepEqual(first.project.rules, []);
  assert.deepEqual(saved.rule, row.rule);
  await store.update(id, p => {
    p.notes[0].resolvedInVersion = "v2";
    p.notes[0].text = "Fixed";
    p.versions.push({ ...p.versions[0], id: "v2", videoPath: "Talk-v2.mp4", sha256: "shorter", durationSec: 8,
      cutMap: { removedSpans: [{ atOriginalSec: 1, outputSec: 1, removedSec: 2 }] } });
    p.activeVersionId = "v2";
  });
  const state = () => ["project.json", "project.json.bak"].map(file => readFileSync(path.join(store.dir(id), file), "utf8"));
  const before = state();
  const reopened = new ProjectStore(store.paths);
  const retry = await importFeedback(reopened, id, { ...doc,
    source: { exportedAt: "2026-01-02" }, notes: [{ ...row, rule: { text: "A proposal", promoted: true } }] });
  assert.deepEqual([retry.placed, retry.duplicates, retry.project.notes.length], [0, 1, 1]);
  assert.match(retry.summary, /already imported/);
  assert.match(retry.summary, /open cut/);
  assert.deepEqual(state(), before);
  assert.equal(readdirSync(path.join(store.dir(id), "annotations")).length, 1);
  const next = await importFeedback(reopened, id, { ...doc, notes: [row, { ...row, text: "Another change" }] });
  assert.deepEqual([next.added, next.duplicates, next.project.notes[1].timestampSec], [1, 1, 2]);
  assert.deepEqual(next.project.notes[0], retry.project.notes[0]);
});

test("reused ids keep distinct times, frames, authors, drawings, variants and review files", async t => {
  const store = project(t);
  const notes = [note, ...[
    { atSec: 4.01 }, { endSec: 5.1 }, { markedAtSec: 4.6 }, { frame: 136 }, { frameImage: picture },
    { text: "Faster" }, { quote: "here" }, { author: "Reviewer" }, { category: "motion" }, { variant: "A" },
    { variant: "B" }, { rule: { text: "Proposal" } }, { marks: [{ kind: "point", points: [{ x: 0, y: 0.1 }] }] },
  ].map(change => ({ ...note, ...change }))];
  const first = await importFeedback(store, id, { ...doc, notes });
  assert.equal(first.added, notes.length);
  assert.equal(new Set(first.project.notes.map(n => n.id)).size, notes.length);
  assert.equal(new Set(first.project.notes.map(n => n.importKey)).size, notes.length);
  assert.deepEqual((await exportNotes(store, first.project)).notes.flatMap(n => n.variant ?? []), ["A", "B"]);
  assert.equal((await importFeedback(store, id, { ...doc, notes: notes.reverse() })).duplicates, notes.length);
  for (const review of [{ media: { ...media, name: "other.mp4" } }, { compare: { name: "A.mp4" } },
    { compare: { name: "B.mp4" } }, { media: { name: "A.mp4" }, compare: media, notes: [{ ...note, sourceCut: media.name }] }]) {
    const input = { ...doc, ...review };
    assert.equal((await importFeedback(store, id, input)).added, 1);
    assert.equal((await importFeedback(store, id, input)).duplicates, 1);
  }
});

test("legacy notes survive reordering and keep comparison, invalid, resolved and missing picture reports", async t => {
  const store = project(t);
  const row = { timestampSec: 1, text: "Check this", frameImage: "frames/1.jpg",
    marks: [{ tool: "pin", points: [{ x: 0.1, y: 0.2 }] }] };
  const input = { schemaVersion: "1.2", videoName: media.name, notes: [row, row, { ...row, resolved: true },
    null, { ...row, sourceCut: "other.mp4" }, { timestampSec: 2, text: "Second" }] };
  const first = await importFeedback(store, id, input);
  assert.deepEqual([first.added, first.duplicates, first.skipped, first.resolved, first.otherCut.length], [2, 1, 1, 1, 1]);
  assert.ok(first.project.notes.every(n => n.importKey));
  const retry = await importFeedback(new ProjectStore(store.paths), id, { ...input, notes: input.notes.reverse() });
  assert.deepEqual([retry.added, retry.duplicates, retry.skipped, retry.resolved, retry.otherCut.length], [0, 3, 1, 1, 1]);
  assert.equal(retry.warnings.length, 2);
  assert.match(first.summary, /frames\/1.jpg for n1/);
  assert.match(retry.summary, /frames\/1.jpg for n5/);
  assert.match(retry.summary, /other cut/);
});

test("older imports without keys can be recognized without merging a direct source note", async t => {
  const store = project(t);
  await store.addNote(id, { versionId: "source", timestampSec: 4, text: note.text, category: "pacing", tab: "review", marks: [] });
  const input = { ...doc, notes: [{ ...note, frameImage: picture }] };
  const first = await importFeedback(store, id, input);
  assert.equal(first.added, 1);
  await store.update(id, p => {
    delete p.notes[1].importKey;
    p.notes[1].id = "n-older-collision";
    p.notes[1].resolvedInVersion = "v1";
  });
  const retry = await importFeedback(new ProjectStore(store.paths), id, input);
  assert.equal(retry.duplicates, 1);
  assert.equal(retry.project.notes.length, 2);
  assert.equal(retry.project.notes[0].importKey, undefined);
  assert.equal(retry.project.notes[1].importKey, first.project.notes[1].importKey);
  assert.equal(retry.project.notes[1].resolvedInVersion, "v1");
  assert.equal(readdirSync(path.join(store.dir(id), "annotations")).length, 1);
});

test("different source frames survive even when the open cut clamps them to the same time", async t => {
  const store = project(t);
  const frame = { ...note, atSec: 12, endSec: 13, markedAtSec: 12.5, frameImage: picture };
  const input = { ...doc, notes: [frame, { ...frame, atSec: 12.1 },
    { ...frame, frameImage: "data:image/jpeg;base64,/9j/2Q==" }] };
  const added = await importFeedback(store, id, input);
  assert.deepEqual([added.added, added.outOfRange], [3, 3]);
  assert.equal(new Set(added.project.notes.map(n => n.timestampSec)).size, 1);
  const retry = await importFeedback(store, id, { ...doc, notes: input.notes.map((n, i) => ({ ...n, id: String(i) })) });
  assert.deepEqual([retry.added, retry.outOfRange, retry.duplicates], [0, 0, 3]);
  assert.equal(readdirSync(path.join(store.dir(id), "annotations")).length, 3);
});

test("imports respect the version gate and never overwrite a local version note with the same id", async t => {
  const store = project(t);
  const local = await store.addNote(id, { versionId: "v1", tab: "review", timestampSec: 1, text: "Keep", category: "other", marks: [] });
  const input = { schemaVersion: "1", notes: [{ id: local.id, timestampSec: 1, text: "Keep" }] };
  const imported = await importFeedback(store, id, input);
  assert.equal(imported.added, 1);
  assert.deepEqual(imported.project.notes[0], local);
  assert.notEqual(imported.project.notes[1].id, local.id);
  assert.equal((await importFeedback(store, id, input)).duplicates, 1);
  await assert.rejects(importFeedback(store, id, {}), /feedback in chat.*vibe-note JSON file or its local path/);
  await assert.rejects(importFeedback(store, id, { ...doc, version: 2 }), /version 2/);
  await assert.rejects(importFeedback(store, id, { ...doc, media: { kind: "image" } }), /video/);
  await store.update(id, p => { p.activeVersionId = null; });
  await assert.rejects(importFeedback(store, id, input), /first cut/);
});

test("restoring a gap keeps a one-frame range before the join and a point on the next shot", async t => {
  const store = project(t);
  await store.update(id, p => {
    p.versions[0].durationSec = 8;
    p.versions[0].cutMap = { removedSpans: [{ atOriginalSec: 4, outputSec: 4, removedSec: 2 }] };
    p.versions.push({ ...p.versions[0], id: "v2", videoPath: "Talk-v2.mp4", durationSec: 10,
      sha256: "restored", cutMap: { removedSpans: [] } });
  });
  const input = { ...doc, media: { ...media, durationSec: 8 }, notes: [
    { id: "before", text: "Last frame", atSec: 119 / 30, endSec: 4, markedAtSec: 119 / 30, frame: 119 },
    { id: "after", text: "First frame", atSec: 4, frame: 120 },
    { id: "across", text: "Both sides", atSec: 3, endSec: 5, markedAtSec: 4, frame: 120 },
  ] };
  await importFeedback(store, id, input);
  await store.update(id, p => { p.activeVersionId = "v2"; });
  const exported = await exportNotes(store, (await store.get(id))!);
  const another = project(t);
  const restored = (await store.get(id))!;
  await another.update(id, p => { p.versions = restored.versions; p.activeVersionId = "v2"; });
  const imported = await importFeedback(another, id, input);
  const expected = [
    ["before", 3.966667, 4, 3.966667, 119],
    ["after", 6, undefined, undefined, 180],
    ["across", 3, 7, 6, 180],
  ];
  assert.deepEqual(imported.project.notes.map(n =>
    [n.id, n.timestampSec, n.endTimestampSec, n.markedAtSec, n.frame]), expected);
  assert.deepEqual(exported.notes.map(n =>
    [n.id, n.atSec, n.endSec, n.markedAtSec, n.frame]), [expected[2], expected[0], expected[1]]);
  assert.equal((await importFeedback(another, id, input)).duplicates, 3);
});

test("a restored frame uses the cut map's microsecond precision without snapping earlier marks", async t => {
  const store = project(t);
  await store.update(id, p => {
    const v = p.versions[0];
    v.durationSec = 9.166667;
    v.cutMap = { removedSpans: [{ atOriginalSec: 2.6, outputSec: 2.6, removedSec: 0.833333 }] };
    p.versions.push({ ...v, id: "v2", videoPath: "Talk-v2.mp4", durationSec: 10,
      sha256: "restored", cutMap: { removedSpans: [] } });
    p.activeVersionId = "v2";
  });
  const result = await importFeedback(store, id, { ...doc, media: { ...media, durationSec: 9.166667 },
    notes: [{ text: "Incoming", atSec: 2.6, frame: 78 }, { text: "Before the next frame", atSec: 2.633332 }] });
  assert.deepEqual(result.project.notes.map(n => [n.timestampSec, n.frame]), [[3.433333, 103], [3.466665, 103]]);
});
