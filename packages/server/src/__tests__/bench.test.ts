import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { EXTENSION_COMMANDS } from "../cli-ext.js";
import { benchTable, engineBench, runBench, type BenchDeps, type EncoderTest } from "../cli-bench.js";
import { commandHelp } from "../cli-help.js";
import { resolvePaths } from "../paths.js";

const encoder = (width: number, height: number, over: Partial<EncoderTest> = {}): EncoderTest => ({
  width, height, fps: { videotoolbox: 400, software: 520 }, cut: "software", filtered: "videotoolbox", decode: [], busy: false, onRecording: false, ...over,
});

function fakeDeps(over: Partial<BenchDeps> = {}) {
  const calls: string[] = [];
  let clock = 0;
  const deps: BenchDeps = {
    info: async () => ({
      ffmpeg: { path: "/opt/tools/ffmpeg", version: "7.1.1" },
      speech: { backend: "mlx-whisper", model: "mlx-community/whisper-large-v3-turbo" },
    }),
    encoderTest: async (width, height, file) => {
      calls.push(`encoders ${width}x${height}${file ? ` ${path.basename(file)}` : ""}`);
      return encoder(width, height, file ? { onRecording: true, cut: "videotoolbox", decode: ["-hwaccel", "videotoolbox"] } : {});
    },
    probe: async () => ({ width: 2560, height: 1440, videoCodec: "hevc", hasVideo: true }),
    modelDownloaded: () => true,
    firstCut: async (speech) => {
      calls.push(`cut speech=${speech}`);
      return {
        sampleSec: 9.5,
        cold: { sec: 4.21, transcriber: speech ? "mlx-whisper" : "acoustic", transcriptCached: false },
        warm: { sec: 0.84, transcriber: speech ? "mlx-whisper" : "acoustic", transcriptCached: speech },
      };
    },
    now: () => (clock += 1500),
    ...over,
  };
  return { deps, calls };
}

describe("bench", () => {
  test("the command is registered with a recording as its only argument", () => {
    assert.ok(EXTENSION_COMMANDS.bench?.usage.startsWith("bench [recording]"));
    assert.match(commandHelp("bench")!, /--json/);
  });

  test("reports FFmpeg, both sizes, the speech model and a cold and warm first cut", async () => {
    const { deps, calls } = fakeDeps();
    const report = await runBench(undefined, deps);
    assert.deepEqual(calls, ["encoders 1920x1080", "encoders 3840x2160", "cut speech=true"]);
    assert.deepEqual(report.ffmpeg, { path: "/opt/tools/ffmpeg", version: "7.1.1" });
    assert.deepEqual(report.encoders.map((e) => `${e.width}x${e.height}`), ["1920x1080", "3840x2160"]);
    assert.equal(report.recording, undefined);
    assert.deepEqual(report.speech, {
      backend: "mlx-whisper", model: "mlx-community/whisper-large-v3-turbo", downloaded: true, note: "The model is downloaded.",
    });
    assert.deepEqual(report.firstCut, {
      sampleSec: 9.5, coldSec: 4.21, warmSec: 0.84, transcriber: "mlx-whisper", warmReusedTranscript: true, speech: true,
    });
    assert.equal(report.downloaded, false);
    assert.ok(report.totalSec > 0);
    const table = benchTable(report);
    assert.match(table, /FFmpeg\s+7\.1\.1\s+\/opt\/tools\/ffmpeg/);
    assert.match(table, /1920x1080\s+videotoolbox 400 fps, software 520 fps\. Cut renders use software, renders with effects use videotoolbox\./);
    assert.match(table, /Speech\s+mlx-whisper, model mlx-community\/whisper-large-v3-turbo\. The model is downloaded\./);
    assert.match(table, /First cut\s+9\.5 s sample, decisions only: 4\.2 s cold, 0\.8 s with the saved transcript \(mlx-whisper\)\./);
    assert.match(table, /Nothing was downloaded\./);
    assert.ok(!table.includes("\u2014"), "no long dashes");
  });

  test("with a recording it tests that recording and names the encoder and decoder of a cut render", async () => {
    const { deps, calls } = fakeDeps();
    const report = await runBench("/media/talk.mov", deps);
    assert.deepEqual(calls, ["encoders 1920x1080", "encoders 3840x2160", "encoders 2560x1440 talk.mov", "cut speech=true"]);
    assert.equal(report.recording?.file, "/media/talk.mov");
    assert.equal(report.recording?.encoder, "videotoolbox");
    assert.equal(report.recording?.decoder, "hardware");
    assert.match(benchTable(report), /Recording\s+talk\.mov \(hevc 2560x1440\): videotoolbox 400 fps, software 520 fps\. A cut render uses videotoolbox with hardware decode\./);
  });

  test("a missing model is said plainly and never downloaded: the cut runs on sound only", async () => {
    const { deps, calls } = fakeDeps({ modelDownloaded: () => false });
    const report = await runBench(undefined, deps);
    assert.ok(calls.includes("cut speech=false"));
    assert.equal(report.speech.downloaded, false);
    assert.match(report.speech.note, /is not downloaded\. Bench does not download it/);
    assert.match(report.speech.note, /vibe-edit sample/);
    assert.equal(report.downloaded, false);
    const table = benchTable(report);
    assert.match(table, /sound only/);
    assert.match(table, /4\.2 s cold, 0\.8 s again/);
  });

  test("sound only setups say why, and a computer with one encoder says so", async () => {
    const { deps } = fakeDeps({
      info: async () => ({
        ffmpeg: { path: "ffmpeg", version: "6.0" },
        speech: { backend: "acoustic", reason: "No speech package is installed, so cuts use sound only. Install one with: vibe-edit setup --confirm" },
      }),
      encoderTest: async (width, height) => encoder(width, height, { fps: {}, cut: "software", filtered: "software", busy: true }),
    });
    const report = await runBench(undefined, deps);
    assert.equal(report.speech.downloaded, null);
    const table = benchTable(report);
    assert.match(table, /Speech\s+No speech package is installed/);
    assert.match(table, /1920x1080\s+software encoder only/);
    assert.match(table, /busy/);
  });

  test("a recording without picture is refused with the reason", async () => {
    const { deps } = fakeDeps({ probe: async () => ({ width: 0, height: 0, hasVideo: false }) });
    await assert.rejects(runBench("/media/voice.wav", deps), /has no picture/);
  });
});

describe("bench: one real run", () => {
  let tmp: string;
  let previous: string | undefined;
  before(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), "vibe-bench-test-"));
    previous = process.env.VIBE_EDIT_TRANSCRIBER;
    process.env.VIBE_EDIT_TRANSCRIBER = "none"; // no model is loaded in tests
  });
  after(() => {
    if (previous === undefined) delete process.env.VIBE_EDIT_TRANSCRIBER;
    else process.env.VIBE_EDIT_TRANSCRIBER = previous;
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  test("measures this computer on the sample and a small recording in well under a minute", { timeout: 180_000 }, async () => {
    const clip = path.join(tmp, "clip.mp4");
    const made = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=4",
      "-f", "lavfi", "-i", "sine=frequency=220:duration=4", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", clip]);
    assert.equal(made.status, 0, made.stderr?.toString());
    const paths = resolvePaths({ home: path.join(tmp, "library"), userHome: path.join(tmp, "home") });
    const report = await runBench(clip, engineBench(paths));
    assert.ok(report.ffmpeg.version && report.ffmpeg.version !== "unknown", report.ffmpeg.version);
    assert.ok(path.isAbsolute(report.ffmpeg.path), report.ffmpeg.path);
    assert.deepEqual(report.encoders.map((e) => `${e.width}x${e.height}`), ["1920x1080", "3840x2160"]);
    for (const e of [...report.encoders, report.recording!]) {
      assert.ok(["software", "videotoolbox", "videotoolbox-bitrate", "nvenc", "qsv", "amf"].includes(e.cut), e.cut);
      for (const speed of Object.values(e.fps)) assert.ok(speed > 0);
    }
    assert.equal(report.recording?.width, 640);
    assert.equal(report.speech.backend, "acoustic");
    assert.ok("coldSec" in report.firstCut && report.firstCut.coldSec > 0 && report.firstCut.warmSec > 0);
    assert.ok(report.totalSec < 60, `took ${report.totalSec} s`);
    assert.equal(report.downloaded, false);
    assert.match(benchTable(report), /Nothing was downloaded\./);
  });
});
