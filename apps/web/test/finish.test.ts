import { test } from "node:test";
import assert from "node:assert/strict";
import { EXPORT_SOURCE_CONFLICT } from "@vibe-edit/shared";
import {
  EXPORT_FORMATS,
  EXPORT_SOURCE_CHOICES,
  asksExportSource,
  captionTimingText,
  cropWindowPct,
  exportRequest,
  finalBlockedBy,
  hexGrid,
  insetParam,
  insetState,
  levelRows,
  qaFix,
  timingKeys,
} from "../src/finish.ts";
import { friendlyError } from "../src/friendly.ts";

test("even levels: an even cut lists no quiet or loud phrases", () => {
  const out = levelRows({
    phrases: 12,
    rangeP10P90Db: 1.4,
    even: true,
    message: "12 phrases, already even (1.4 dB apart).",
    quietest: [],
    loudest: [],
  });
  assert.equal(out.summary, "12 phrases, already even (1.4 dB apart).");
  assert.equal(out.even, true);
  assert.deepEqual(out.rows, []);
});

test("even levels: an uneven cut lists quiet and loud phrases in time order", () => {
  const out = levelRows({
    phrases: 9,
    rangeP10P90Db: 6.2,
    even: false,
    message: "9 phrases, 6.2 dB apart from quiet to loud. Even levels before the master.",
    quietest: [{ start: 30, levelDb: -38 }, { start: 4, levelDb: -36 }],
    loudest: [{ start: 12, levelDb: -18 }, { start: 30, levelDb: -38 }],
  });
  assert.match(out.summary, /6\.2 dB apart/);
  assert.deepEqual(out.rows.map((r) => [r.start, r.kind]), [[4, "quiet"], [12, "loud"], [30, "quiet"]]);
});

test("even levels: older replies without the verdict still agree with their rows", () => {
  const even = levelRows({ phrases: 3, rangeP10P90Db: 1.1, quietest: [{ start: 1, levelDb: -30 }] });
  assert.equal(even.rows.length, 0);
  assert.match(even.summary, /already even/);
  const uneven = levelRows({ phrases: 3, rangeP10P90Db: 5, quietest: [{ start: 1, levelDb: -30 }] });
  assert.equal(uneven.rows.length, 1);
});

test("QA reasons drop the file name and come with one next step", () => {
  const fix = qaFix(["v4.mp4: the audio is silent for the whole video", "2 flash frames or very short shots"]);
  assert.equal(fix?.reason, "The audio is silent for the whole video");
  assert.match(fix!.step, /muted audio/);
  assert.match(qaFix(["true peak -0.2 dBTP is above -1 dBTP"])!.step, /Lower the music/);
  assert.match(qaFix(["loudness -19.0 LUFS misses the -16 LUFS target (+/-1 LU)"])!.step, /loudness target/);
  assert.match(qaFix(["3 caption or title boxes sit outside the safe zone"])!.step, /inside the safe zone/);
  assert.match(qaFix(["something new"])!.step, /Open Edits/);
  assert.equal(qaFix([]), null);
  assert.equal(qaFix(undefined), null);
});

test("caption timing reads as a short badge and a sentence", () => {
  const t = captionTimingText({ checkedWords: 120, medianOffsetSec: 0.0123, over010Share: 0.025, passed: true });
  assert.equal(t?.badge, "Captions on time · +12 ms");
  assert.match(t!.detail, /120 words/);
  assert.match(t!.detail, /On time\./);
  const late = captionTimingText({ checkedWords: 40, medianOffsetSec: -0.08, over010Share: 0.3, passed: false });
  assert.equal(late?.badge, "Captions off · -80 ms, 30% of words");
  assert.equal(late?.passed, false);
  assert.equal(captionTimingText({ checkedWords: 0, medianOffsetSec: null, over010Share: null, passed: true }), null);
  assert.equal(captionTimingText(null), null);
});

test("caption timing is kept by version and by file", () => {
  assert.deepEqual(timingKeys({ versionId: "v7", url: "/r/a.mp4" }), ["version:v7", "url:/r/a.mp4"]);
  assert.deepEqual(timingKeys({ versionId: null, url: "/r/b.mp4" }), ["url:/r/b.mp4"]);
  assert.deepEqual(timingKeys(undefined), []);
});

test("the 9:16 crop window becomes percent of the frame and stays inside it", () => {
  assert.deepEqual(cropWindowPct({ x: 0.5, y: 0, w: 0.3164, h: 1 }), { left: 50, top: 0, width: 31.64, height: 100 });
  const edge = cropWindowPct({ x: 0.9, y: 0, w: 0.3164, h: 1 })!;
  assert.ok(Math.abs(edge.left + edge.width - 100) < 1e-9);
  assert.equal(cropWindowPct(null), null);
  assert.equal(cropWindowPct({ x: 0, y: 0, w: 0, h: 1 }), null);
});

test("scope grids read hex rows", () => {
  assert.deepEqual(hexGrid(["0f", "a1"]), [[0, 15], [10, 1]]);
  assert.deepEqual(hexGrid(undefined), []);
});

test("export menu offers the XML timeline, chapters and WAV with plain labels", () => {
  const labels = EXPORT_FORMATS.map((f) => f.label);
  assert.ok(labels.includes("FCPXML / XML timeline (.xml)"));
  assert.ok(labels.includes("Chapters (.txt)"));
  assert.ok(labels.includes("WAV audio (.wav)"));
  for (const f of EXPORT_FORMATS) assert.doesNotMatch(`${f.label} ${f.help}`, /final cut|resolve|premiere|\u2014/i);
  assert.deepEqual(exportRequest("premiere_xml"), { path: "export/premiere-xml", body: {}, waits: false });
  assert.deepEqual(exportRequest("chapters"), { path: "export/chapters", body: {}, waits: true });
  assert.deepEqual(exportRequest("edl"), { path: "export", body: { format: "edl" }, waits: false });
});

test("an MP4 export that stopped to ask offers both results and retries with the one picked", () => {
  const stopped = { kind: "export_nle", status: "failed", error: EXPORT_SOURCE_CONFLICT };
  assert.equal(asksExportSource(stopped), true);
  assert.equal(asksExportSource({ ...stopped, status: "succeeded" }), false);
  assert.equal(asksExportSource({ ...stopped, error: "Render a version before exporting MP4." }), false);
  assert.equal(asksExportSource({ ...stopped, kind: "render_plan" }), false);
  assert.equal(asksExportSource(undefined), false);
  assert.deepEqual(EXPORT_SOURCE_CHOICES.map((c) => c.source), ["active", "plan"]);
  for (const c of EXPORT_SOURCE_CHOICES) {
    assert.doesNotMatch(`${c.action} ${c.help}`, /source|"active"|"plan"/);
    assert.deepEqual(exportRequest("mp4", c.source), { path: "export", body: { format: "mp4", source: c.source }, waits: false });
  }
  assert.deepEqual(exportRequest("mp4"), { path: "export", body: { format: "mp4" }, waits: false });
  assert.deepEqual(exportRequest("srt", "plan"), { path: "export", body: { format: "srt" }, waits: false });
  const banner = friendlyError(EXPORT_SOURCE_CONFLICT);
  assert.equal(banner.raw, EXPORT_SOURCE_CONFLICT);
  assert.match(banner.text, /both changed\. Choose which one to export/);
});

test("speaker inset reads its corner and size, and keeps other settings", () => {
  assert.deepEqual(insetState(undefined, false), { on: false, position: "corner_br", scale: 0.3 });
  assert.deepEqual(insetState(true, true), { on: true, position: "corner_tr", scale: 0.3 });
  assert.deepEqual(insetState({ position: "corner_bl", scale: 0.9 }, false), { on: true, position: "corner_bl", scale: 0.6 });
  assert.deepEqual(insetState({ position: "middle" }, false).position, "corner_br");
  assert.equal(insetParam(false, "corner_tl", 0.3, { margin: 0.02 }), false);
  assert.deepEqual(insetParam(true, "corner_tl", 0.22, { margin: 0.02, radius: 0.1, position: "corner_br" }), {
    margin: 0.02,
    radius: 0.1,
    position: "corner_tl",
    scale: 0.22,
  });
});

test("render final: waits for cut edits to be rendered or reset in Review", () => {
  assert.equal(finalBlockedBy({ cutsPending: false }), null);
  assert.equal(finalBlockedBy({}), null);
  const why = finalBlockedBy({ cutsPending: true });
  assert.ok(why);
  assert.match(why, /Render changes/);
  assert.match(why, /Reset edits/);
  assert.match(why, /Review/);
});
