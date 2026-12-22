import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { ProjectState, VersionRecord } from "@vibe-edit/shared";
import { runEngine, type EngineProgress } from "./engine.js";
import { probeMedia } from "./media.js";
import { sha256File, sourceChanged, SOURCE_CHANGED } from "./store.js";
import { ensureDiskSpace, workDir, type Ctx } from "./workflows.js";

type Cut = Pick<ProjectState, "words" | "cutRanges" | "takeGroups" | "joinMetrics" | "language" | "languageDetected">
  & NonNullable<VersionRecord["cutMap"]> & {
    outputPath: string;
    outputWavPath?: string;
    transcriber: string;
    transcriptCached?: boolean;
    transcriberReason?: string;
  };

const title = "Setup sample";

/** The spoken fixture says "Watch what happens when I stop talking. The long pause is gone. You can hear every word." */
export function verifiesSpeech(result: Pick<Cut, "words" | "transcriber" | "transcriptCached">): boolean {
  if (result.transcriptCached || !["mlx-whisper", "faster-whisper", "whisper-cli", "command"].includes(result.transcriber)) return false;
  const heard = new Set(result.words.flatMap(({ word }) => word.toLowerCase().match(/[a-z]+/g) ?? []));
  return ["watch", "happens", "stop", "talking", "long", "pause", "gone", "hear", "every", "word"]
    .filter((keyword) => heard.has(keyword)).length >= 4;
}

/** Only reuse a scratch project that still contains the setup versions alone. */
export function isSetupSample(p: ProjectState, file: string): boolean {
  return path.resolve(p.sourceVideoPath) === file && !p.cutLocked && !p.cutsPending
    && !p.notes.length && !p.assets?.length && !p.mixes?.length && !p.captionTracks?.length && !p.reviewDismissals?.length
    && p.versions.every((v) => v.title === title && v.stage === "first_cut");
}

/** Never change a running server's transcriber. A speech check must bypass saved transcripts. */
export async function renderSetupSample(ctx: Ctx, source: ProjectState, basic: boolean,
  onLine?: (line: string, progress?: EngineProgress) => void, signal?: AbortSignal) {
  const { id, sourceVideoPath } = source;
  await ensureDiskSpace(ctx.store.dir(id));
  const dir = await workDir(ctx, id, "setup");
  try {
    const result = await runEngine<Cut>(ctx.paths, "cut_engine", ["cut", sourceVideoPath, "--level", "balanced",
      "--out", dir, "--fresh-transcript"], onLine, basic ? { VIBE_EDIT_TRANSCRIBER: "acoustic" } : {}, signal);
    const { outputPath, outputWavPath, removedSpans, words, cutRanges, takeGroups, joinMetrics } = result;
    const info = await probeMedia(outputPath);
    if (!info.hasVideo || !info.hasAudio || !(info.durationSec > 0) || !cutRanges.some((r) => r.kept)) {
      throw new Error("The sample output needs playable picture, sound and a nonempty timeline.");
    }
    if (!cutRanges.some((r) => !r.kept) || info.durationSec >= source.sourceDurationSec) {
      throw new Error("The sample did not remove a pause.");
    }
    const stem = outputWavPath ? path.join(ctx.store.dir(id), "versions", "objects", `stem-${randomUUID()}.wav`) : undefined;
    signal?.throwIfAborted();
    const { version } = await ctx.store.addVersion(id, {
      source, filePath: outputPath, move: true, stage: "first_cut", title, stem,
      cutMap: { removedSpans }, cut: { words, cutRanges, takeGroups, joinMetrics },
      onCommit: async (p) => {
        if (!isSetupSample(p, sourceVideoPath) || await sourceChanged(p)) throw new Error(SOURCE_CHANGED);
        p.language = result.language;
        p.languageDetected = result.languageDetected;
        if (outputWavPath && stem) await fs.rename(outputWavPath, stem);
      },
    });
    if (await sha256File(version.videoPath) !== version.sha256) throw new Error("The saved sample failed its checksum.");
    return { version, result };
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
