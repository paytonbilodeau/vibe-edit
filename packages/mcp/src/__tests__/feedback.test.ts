import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { createApp, createContext, resolvePaths } from "@vibe-edit/server";
import { TOOL_NAMES } from "../index.js";

const home = mkdtempSync(path.join(os.tmpdir(), "vibe-notes-"));
after(() => rmSync(home, { recursive: true, force: true }));
const paths = resolvePaths({ home, userHome: home });
const ctx = createContext(paths);
const app = createApp(ctx);
const fixture = (name: string) => path.join(paths.repoRoot, "packages/mcp/src/__tests__/fixtures", name + ".json");
const sourceVideoPath = path.join(paths.repoRoot, "assets/field-notes.mp4");

test("project names keep dots inside the base name", async () => {
  for (const name of ["Clip7.mp4", "v1.2 cut.mov", "Cut 1.2"]) {
    const p = await ctx.store.create({ name, sourceVideoPath });
    assert.equal(p.name, name.replace(/\.(mp4|mov)$/, ""));
  }
});

test("import and export work through the built tool registry, CLI and Studio route", async () => {
  assert.ok(TOOL_NAMES.includes("vibe_import_feedback"));
  assert.ok(TOOL_NAMES.includes("vibe_export_notes"));
  const { id } = await ctx.store.create({ name: "Talk", sourceVideoPath });
  await ctx.store.addVersion(id, { filePath: sourceVideoPath, title: "Cut", stage: "first_cut",
    cutMap: { removedSpans: [{ atOriginalSec: 1, removedSec: 1, outputSec: 1 }] } });
  await ctx.store.update(id, p => {
    p.words = [{ word: "Start", start: 5, end: 5.3 }, { word: "here.", start: 5.3, end: 5.7 }];
  });
  const doc = JSON.parse(readFileSync(fixture("notes"), "utf8"));
  const post = async () => {
    const res = await app.request(`/api/projects/${id}/notes/import`, { method: "POST", body: JSON.stringify(doc) });
    assert.equal(res.status, 200);
    return JSON.parse(await res.text());
  };
  const r = await post();
  assert.deepEqual([r.placed, r.byQuote, r.outOfRange, r.resolved], [2, 1, 1, 1]);
  assert.match(r.summary, /old.mp4.*4s.*other cut.*Imported/);
  assert.equal(r.otherCut[0].markedAtSec, 7);
  assert.equal(r.otherCut[0].sourceCut, "other.mp4");
  const n = r.project.notes[0];
  assert.deepEqual([n.timestampSec, n.endTimestampSec, n.markedAtSec], [4, 5, 4.5]);
  assert.equal(n.marks[0].points[0].x, 0);
  assert.equal((await app.request(n.annotatedFrameUrl)).status, 200);
  assert.ok(r.project.notes[1].timestampSec < 9.5);
  const cli = (name: string, data = {}) => JSON.parse(execFileSync(process.execPath,
    [paths.cliPath, "tool", name, JSON.stringify({ projectId: id, ...data })], { encoding: "utf8",
      env: { ...process.env, VIBE_EDIT_HOME: home, VIBE_EDIT_URL: "http://127.0.0.1:4398" } }));
  const legacy = cli("vibe_import_feedback", { path: fixture("legacy") });
  assert.equal(legacy.added, 1);
  const out = cli("vibe_export_notes");
  assert.equal(out.format, "vibe-note");
  assert.deepEqual(out.compare, doc.compare);
  assert.equal(out.notes.length, 3);
  assert.deepEqual([out.notes[0].atSec, out.notes[0].endSec], [1.5, 2.5]);
  assert.equal(out.notes[1].frameImage, doc.notes[0].frameImage);
  assert.deepEqual(out.notes[1].rule, doc.notes[0].rule);
  assert.equal(out.notes[1].markedAtSec, 4.5);
  const marks = [{ id: "m1", kind: "point", points: [{ x: 0.2, y: 0.3 }], color: "#ABC" }];
  cli("vibe_add_note", { timestampSec: 2, endTimestampSec: 3, markedAtSec: 2.4, marks, category: "cut", text: "Start sooner" });
  const marked = cli("vibe_export_notes").notes.find((row: { text: string }) => row.text === "Start sooner");
  assert.equal(marked.markedAtSec, 2.4);
  assert.deepEqual(marked.marks[0].points, marks[0].points);
  doc.compare.name = doc.notes[1].sourceCut = "Talk-v1.mp4";
  const matching = await post();
  assert.equal(matching.placed, 1);
  const second = matching.project.notes.at(-1);
  assert.deepEqual([second.sourceCut, second.timestampSec, second.markedAtSec], ["Talk-v1.mp4", 6, 7]);
});
