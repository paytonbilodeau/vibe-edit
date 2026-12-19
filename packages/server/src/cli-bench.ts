import { existsSync, promises as fs, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CliCommand } from "./cli-ext.js";
import { runEngine } from "./engine.js";
import { probeMedia } from "./media.js";
import type { Paths } from "./paths.js";
import { speechModelCache } from "./wf-setup.js";

/**
 * `vibe-edit bench [recording]`: what this computer does with a video, measured in under a minute.
 * FFmpeg in use, encoder speeds at 1080p and 2160p (and on a recording when one is given), the
 * speech recognizer a first cut would use, and the time of a first cut of the built-in sample,
 * cold and again with the saved transcript. It never downloads anything.
 */

/** One answer from `python3 -m engine.encode_choice <width> <height> [recording]`. */
export interface EncoderTest {
  width: number;
  height: number;
  /** Frames per second of each encoder that works here. Empty when only the software encoder is used. */
  fps: Record<string, number>;
  /** The encoder a cut render uses, and the one a render with effects uses. */
  cut: string;
  filtered: string;
  /** Input options for decoding. Empty means software decode. */
  decode: string[];
  busy: boolean;
  onRecording: boolean;
}

interface SpeechFound { backend: string; model?: string; reason?: string }
interface CutRun { sec: number; transcriber: string; transcriptCached: boolean }

export interface BenchReport {
  ffmpeg: { path: string; version: string };
  encoders: EncoderTest[];
  recording?: EncoderTest & { file: string; videoCodec?: string; encoder: string; decoder: "hardware" | "software" };
  speech: { backend: string; model?: string; downloaded: boolean | null; note: string };
  firstCut: { sampleSec: number; coldSec: number; warmSec: number; transcriber: string; warmReusedTranscript: boolean; speech: boolean };
  totalSec: number;
  /** Always false: bench reads and measures, it never fetches a model or a tool. */
  downloaded: false;
}

/** Everything bench measures, so tests can stand in for the engine. */
export interface BenchDeps {
  info(): Promise<{ ffmpeg: { path: string; version: string }; speech: SpeechFound }>;
  encoderTest(width: number, height: number, file?: string): Promise<EncoderTest>;
  probe(file: string): Promise<{ width: number; height: number; videoCodec?: string; hasVideo: boolean }>;
  /** Is the model on disk already? Null when there is no model to speak of. */
  modelDownloaded(backend: string, model: string): boolean | null;
  /** First cut of the built-in sample without a render, twice: cold, then again. */
  firstCut(speech: boolean): Promise<{ sampleSec: number; cold: CutRun; warm: CutRun }>;
  now(): number;
}

const SIZES: Array<[number, number]> = [[1920, 1080], [3840, 2160]];
const one = (n: number) => Number(n.toFixed(2));

export async function runBench(file: string | undefined, deps: BenchDeps): Promise<BenchReport> {
  const started = deps.now();
  const info = await deps.info();
  const encoders: EncoderTest[] = [];
  // One test at a time: two encoders running together would slow each other down.
  for (const [width, height] of SIZES) encoders.push(await deps.encoderTest(width, height));
  let recording: BenchReport["recording"];
  if (file) {
    const media = await deps.probe(file);
    if (!media.hasVideo || !media.width || !media.height) {
      throw new Error(`${path.basename(file)} has no picture, so there is no encoder to test on it. Give a video file, or run vibe-edit bench alone.`);
    }
    const test = await deps.encoderTest(media.width, media.height, file);
    recording = { ...test, file, videoCodec: media.videoCodec, encoder: test.cut, decoder: test.decode.length ? "hardware" : "software" };
  }
  const { backend, model, reason } = info.speech;
  const downloaded = backend === "acoustic" || !model ? null : deps.modelDownloaded(backend, model);
  const speech: BenchReport["speech"] = {
    backend,
    ...(model ? { model } : {}),
    downloaded,
    note: downloaded === null ? (reason ?? "Cuts use sound only.")
      : downloaded ? "The model is downloaded."
        : `The model is not downloaded. Bench does not download it, so the first cut below ran on sound only. Download it with: vibe-edit sample`,
  };
  const useSpeech = downloaded === true;
  const cut = await deps.firstCut(useSpeech);
  return {
    ffmpeg: info.ffmpeg,
    encoders,
    ...(recording ? { recording } : {}),
    speech,
    firstCut: {
      sampleSec: cut.sampleSec, coldSec: one(cut.cold.sec), warmSec: one(cut.warm.sec),
      transcriber: cut.cold.transcriber, warmReusedTranscript: cut.warm.transcriptCached, speech: useSpeech,
    },
    totalSec: one((deps.now() - started) / 1000),
    downloaded: false,
  };
}

const speeds = (t: EncoderTest) => Object.entries(t.fps).map(([id, fps]) => `${id} ${Math.round(fps)} fps`).join(", ");
const busy = (t: EncoderTest) => (t.busy ? " The computer was busy during the test, so these may be low." : "");

function encoderLine(t: EncoderTest): string {
  if (!Object.keys(t.fps).length) return `software encoder only (no hardware encoder is used here).${busy(t)}`;
  return `${speeds(t)}. Cut renders use ${t.cut}, renders with effects use ${t.filtered}.${busy(t)}`;
}

/** The report as a plain table for a person. */
export function benchTable(r: BenchReport): string {
  const rows: Array<[string, string]> = [["FFmpeg", `${r.ffmpeg.version}  ${r.ffmpeg.path}`]];
  r.encoders.forEach((t, i) => rows.push([i ? "" : "Encoders", `${t.width}x${t.height}  ${encoderLine(t)}`]));
  if (r.recording) {
    const t = r.recording;
    const what = `${path.basename(t.file)} (${[t.videoCodec, `${t.width}x${t.height}`].filter(Boolean).join(" ")})`;
    const measured = Object.keys(t.fps).length ? `${speeds(t)}. ` : "";
    rows.push(["Recording", `${what}: ${measured}A cut render uses ${t.encoder} with ${t.decoder} decode.${busy(t)}`]);
  }
  rows.push(["Speech", r.speech.downloaded === null ? r.speech.note : `${r.speech.backend}, model ${r.speech.model}. ${r.speech.note}`]);
  const c = r.firstCut;
  const again = c.warmReusedTranscript ? "with the saved transcript" : "again";
  rows.push(["First cut", `${c.sampleSec.toFixed(1)} s sample, decisions only: ${c.coldSec.toFixed(1)} s cold, ${c.warmSec.toFixed(1)} s ${again} `
    + `(${c.transcriber === "acoustic" ? "sound only" : c.transcriber}).`]);
  const width = Math.max(...rows.map(([label]) => label.length)) + 2;
  return ["Vibe Edit bench: this computer", "", ...rows.map(([label, text]) => `${label.padEnd(width)}${text}`), "",
    `Finished in ${r.totalSec.toFixed(1)} s. Nothing was downloaded.`].join("\n");
}

function modelOnDisk(backend: string, model: string): boolean {
  if (backend === "whisper-cli") return existsSync(model);
  // A model given as a local folder needs no download.
  if (path.isAbsolute(model) && existsSync(model)) return statSync(model).isDirectory();
  const repo = model.includes("/") ? model : backend === "faster-whisper" ? `Systran/faster-whisper-${model}` : model;
  return speechModelCache({ ...process.env, VIBE_EDIT_TRANSCRIBER: "auto", VIBE_WHISPER_MODEL: repo })?.complete ?? false;
}

/** The real measurements, run through the engine. */
export function engineBench(paths: Paths): BenchDeps {
  return {
    info: () => runEngine(paths, "bench", ["info"]),
    encoderTest: (width, height, file) => runEngine<EncoderTest>(paths, "encode_choice", [String(width), String(height), ...(file ? [file] : [])]),
    probe: async (file) => {
      // The engine's own probe: the size and codec a render of this recording works with.
      const m = await runEngine<{ width?: number; height?: number; videoCodec?: string; hasVideo?: boolean }>(paths, "bench", ["probe", file]);
      return { width: m.width ?? 0, height: m.height ?? 0, videoCodec: m.videoCodec ?? undefined, hasVideo: !!m.hasVideo };
    },
    modelDownloaded: modelOnDisk,
    firstCut: async (speech) => {
      const sample = path.join(paths.repoRoot, "assets", "field-notes.mp4");
      if (!existsSync(sample)) throw new Error("The built-in sample video is missing. Reinstall Vibe Edit.");
      // A library of its own: the first run finds no saved transcript, and nothing is left in the real one.
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vibe-bench-"));
      try {
        const file = path.join(dir, "sample.mp4");
        await fs.copyFile(sample, file);
        const env = {
          VIBE_EDIT_HOME: path.join(dir, "library"),
          // The model loads from disk only. With no speech the cut is planned on sound alone.
          HF_HUB_OFFLINE: "1",
          ...(speech ? {} : { VIBE_EDIT_TRANSCRIBER: "none" }),
        };
        const once = async (name: string): Promise<CutRun> => {
          const t0 = performance.now();
          const res = await runEngine<{ transcriber?: string; transcriptCached?: boolean }>(
            paths, "cut_engine", ["cut", file, "--level", "balanced", "--out", path.join(dir, name), "--no-render"], undefined, env);
          return { sec: (performance.now() - t0) / 1000, transcriber: res.transcriber ?? "acoustic", transcriptCached: !!res.transcriptCached };
        };
        const cold = await once("cold");
        const warm = await once("warm");
        return { sampleSec: (await probeMedia(file)).durationSec, cold, warm };
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
    now: () => Date.now(),
  };
}

export const BENCH_COMMANDS: Record<string, CliCommand> = {
  bench: {
    usage: "bench [recording] [--json]   measure this computer: FFmpeg, encoder speeds, the speech model and a first cut of the sample (downloads nothing)",
    async run(rest, ctx) {
      const file = rest.find((a) => !a.startsWith("-"));
      if (file && !existsSync(file)) throw new Error(`The recording does not exist: ${path.resolve(file)}. Check the path, or run vibe-edit bench alone.`);
      if (!ctx.asJson) process.stderr.write("Measuring encoders and a first cut of the sample. This takes under a minute.\n");
      const report = await runBench(file ? path.resolve(file) : undefined, engineBench(ctx.paths));
      console.log(ctx.asJson ? JSON.stringify(report, null, 2) : benchTable(report));
    },
  },
};
