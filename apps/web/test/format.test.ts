import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { categoryLabel, CUT_LEVEL_COPY, frames, frameTimecode, guideWindow, installActivity, isDropFrameRate, levelText, markTime, projectLabels, removedWordIndexes, styleSlug, versionTitle, wordIsHeard } from "../src/format.ts";
import { friendlyError } from "../src/friendly.ts";

test("frame timecode shows a one-frame nudge", () => {
  assert.equal(frameTimecode(2.6, 30), "00:02:18");
  assert.equal(frameTimecode(2.6 + 1 / 30, 30), "00:02:19");
  assert.equal(frameTimecode(61.5, 24), "01:01:12");
});

test("restored versions read plainly", () => {
  assert.equal(versionTitle({ title: "Restore of v3: Restore of v1: First cut (tight)" }), "First cut (tight) · restored");
  assert.equal(versionTitle({ title: "First cut (tight)" }), "First cut (tight)");
});

test("style names become stable skill ids", () => {
  assert.equal(styleSlug("My Bold Look"), "my-bold-look");
  assert.equal(styleSlug("  Café Noir!! "), "cafe-noir");
  assert.equal(styleSlug("***"), "my-style");
  assert.match(styleSlug("x".repeat(90)), /^x{60}$/);
});

test("duplicate project names get a date", () => {
  const labels = projectLabels([
    { id: "a", name: "Field Notes", createdAt: "2026-12-16T16:00:00Z" },
    { id: "b", name: "Field Notes", createdAt: "2026-12-16T17:30:00Z" },
    { id: "c", name: "Solo", createdAt: "2026-12-16T17:30:00Z" },
  ]);
  assert.equal(labels.get("c"), "Solo");
  assert.notEqual(labels.get("a"), labels.get("b"));
  assert.match(labels.get("a")!, /^Field Notes · /);
});

test("install progress names the current download", () => {
  assert.equal(installActivity(["Collecting torch", "  Downloading torch-2.5.1-cp312-none-macosx_11_0_arm64.whl (63.4 MB)", "     ━━━━━━━━ 10.0/63.4 MB 5.1 MB/s"]), "Downloading torch (63.4 MB)");
  assert.equal(installActivity(["Collecting markupsafe>=2.0"]), "Collecting markupsafe");
  assert.equal(installActivity([]), "");
});

test("removed words are the ones inside a cut", () => {
  const words = [{ word: "a", start: 0, end: 0.4 }, { word: "b", start: 1, end: 1.4 }, { word: "c", start: 2, end: 2.4 }];
  const ranges = [
    { id: "r1", srcStart: 0, srcEnd: 0.9, recStart: 0, duration: 0.9, kept: true },
    { id: "r2", srcStart: 0.9, srcEnd: 1.9, recStart: 0.9, duration: 1, kept: false },
    { id: "r3", srcStart: 1.9, srcEnd: 3, recStart: 0.9, duration: 1.1, kept: true },
  ];
  assert.deepEqual([...removedWordIndexes(words, ranges)], [1]);
});

test("9:16 guide on 16:9 footage is a centred window", () => {
  const w = guideWindow(1920, 1080, 9 / 16);
  assert.equal(w.top, 0);
  assert.equal(w.height, 100);
  assert.ok(Math.abs(w.width - 31.640625) < 1e-6);
  assert.ok(Math.abs(w.left - (100 - 31.640625) / 2) < 1e-6);
  assert.deepEqual(guideWindow(1080, 1920, 9 / 16), { left: 0, top: 0, width: 100, height: 100 });
  const wide = guideWindow(1080, 1920, 16 / 9);
  assert.equal(wide.width, 100);
  assert.ok(wide.height < 32);
  assert.equal(categoryLabel("ui"), "UI");
  assert.equal(categoryLabel("hook"), "Hook");
});

test("errors read as one plain step", () => {
  const folder = friendlyError("ffprobe timed out after 30000ms");
  assert.match(folder.text, /Files and Folders/);
  const perm = friendlyError("EPERM: operation not permitted, open '/Volumes/Card/a.mov'");
  assert.match(perm.text, /System Settings > Privacy & Security > Files and Folders/);
  const caps = friendlyError("engine.video_ops exited 1: ERROR this FFmpeg build lacks libass (ass/subtitles filter)");
  assert.equal(caps.action, "setup");
  assert.match(caps.text, /captions/);
  const text = friendlyError("ffmpeg ... No such filter: 'drawtext'");
  assert.match(text.text, /Titles/);
  const tool = friendlyError("spawn ffmpeg ENOENT: ffmpeg not found on PATH");
  assert.equal(tool.action, "setup");
  assert.match(tool.text, /FFmpeg/);
  const client = friendlyError("claude exited 1");
  assert.equal(client.action, "setup");
  assert.match(client.text, /signed in/);
  assert.equal(friendlyError("Keep at least one range.").text, "Keep at least one range.");
});

test("engine failures read as their reason", () => {
  const f = friendlyError("engine.deliver exited 1: ERROR Chapters need at least 30 seconds of video; this edit is 8 s");
  assert.equal(f.text, "Chapters need at least 30 seconds of video; this edit is 8 s");
  assert.match(f.raw, /^engine\.deliver exited 1/);
});

test("a word a trim cut into still plays when 80 ms of it is kept", () => {
  const ranges = [
    { id: "r1", srcStart: 0, srcEnd: 1, recStart: 0, duration: 1, kept: false },
    { id: "r2", srcStart: 1, srcEnd: 3, recStart: 0, duration: 2, kept: true },
  ];
  const words = [
    { word: "hello", start: 0.6, end: 1.2 },
    { word: "gone", start: 0.1, end: 1.05 },
    { word: "world", start: 1.3, end: 1.7 },
  ];
  assert.deepEqual([...removedWordIndexes(words, ranges)], [1]);
  assert.deepEqual(words.map((w) => wordIsHeard(w, ranges)), [true, false, true]);
  assert.equal(wordIsHeard(words[1], []), true);
});

test("fractional rates count frames at the true rate and label them at the nominal rate", () => {
  const ntsc = 30000 / 1001;
  assert.ok(isDropFrameRate(ntsc) && isDropFrameRate(29.97) && isDropFrameRate(60000 / 1001));
  assert.ok(!isDropFrameRate(30) && !isDropFrameRate(24000 / 1001) && !isDropFrameRate(25));
  // Ten minutes of 29.97 is 17982 frames; the drop-frame label lands on the clock.
  assert.equal(frames(600, ntsc), 17982);
  assert.equal(frameTimecode(600, ntsc), "10:00;00");
  // Frame 1800 is the third frame of minute one: labels 00 and 01 are skipped.
  assert.equal(frameTimecode(1800 / ntsc, ntsc), "01:00;02");
  assert.equal(frameTimecode(1799 / ntsc, ntsc), "00:59;29");
  assert.equal(frameTimecode(1 / ntsc, 29.97), "00:00;01");
  // 59.94 drops four labels a minute.
  assert.equal(frameTimecode(3600 / (60000 / 1001), 60000 / 1001), "01:00;04");
  // 23.976 counts 24 labels a second without dropping.
  assert.equal(frameTimecode(24 / (24000 / 1001), 24000 / 1001), "00:01:00");
  assert.equal(frames(1.001, 24000 / 1001), 24);
  // Whole rates are unchanged.
  assert.equal(frameTimecode(2.6, 30), "00:02:18");
  assert.equal(frames(2, 30), 60);
});

test("loudness readouts never show NaN", () => {
  assert.equal(levelText(-16.04, "LUFS"), "-16.0 LUFS");
  assert.equal(levelText(null, "LUFS", "the track is silent"), "LUFS not measured: the track is silent");
  assert.equal(levelText(Number.NaN, "dBTP"), "dBTP not measured");
  assert.equal(levelText(undefined, "LUFS"), "LUFS not measured");
});

test("pacing copy uses the engine's numbers for each level", () => {
  const engine = readFileSync(new URL("../../../engine/cut_engine.py", import.meta.url), "utf8");
  const block = engine.slice(engine.indexOf("LEVEL_SUMMARY = {"), engine.indexOf("}", engine.indexOf("LEVEL_SUMMARY = {")));
  for (const level of ["tight", "balanced", "conservative"] as const) {
    const start = block.indexOf(`"${level}":`);
    const next = ["tight", "balanced", "conservative"].map((l) => block.indexOf(`"${l}":`)).filter((i) => i > start);
    const text = block.slice(start, next.length ? Math.min(...next) : undefined);
    const numbers = text.match(/\d+(?:\.\d+)? s\b/g) ?? [];
    assert.ok(numbers.length, level);
    for (const n of numbers) assert.ok(CUT_LEVEL_COPY[level].includes(n), `${level} copy misses ${n}`);
  }
  assert.equal(CUT_LEVEL_COPY.balanced,
    "Natural pace for longer videos. Pauses under 0.3 s stay, longer ones become a short beat, most breaths go.");
});

test("marks show on the frame they were drawn on", () => {
  assert.equal(markTime({ timestampSec: 3, markedAtSec: 3.4 }), 3.4);
  assert.equal(markTime({ timestampSec: 3 }), 3);
});
