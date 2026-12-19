import path from "node:path";
import type { JobStatus } from "@vibe-edit/shared";
import { z } from "zod";
import { JOB_HINT } from "./tools-job.js";
import type { ToolDef } from "./tools.js";

/** The short road: one tool from a recording to a finished, mastered MP4. */

const compact = (obj: Record<string, unknown>) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));

export const MAKE_TOOLS: ToolDef[] = [
  {
    name: "vibe_make",
    description:
      "Go from one recording to a finished MP4 in one background job: create or reuse its project, run the first cut, lock and master, run QA and export. " +
      "The finished job's result has outputPath, durationSec, removedSec, proposals and reviewNotes to check, and qa { passed, failed }.",
    inputSchema: {
      sourceVideoPath: z.string().min(1).describe("Absolute path to the recording"),
      level: z.enum(["tight", "balanced", "conservative"]).optional().describe("How much the first cut removes (default balanced)"),
      micProfile: z.enum(["auto", "no_mic", "wireless", "dynamic", "shotgun", "podcast", "broadcast", "off"]).optional()
        .describe("Microphone the voice was recorded with. auto (default) uses the standard profile: nothing measured identifies a microphone"),
      out: z.string().min(1).optional().describe("Absolute .mp4 path to also copy the finished video to"),
    },
    annotations: { title: "Make a finished video", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    handler: async (api, a) => {
      const source = String(a.sourceVideoPath);
      if (!path.isAbsolute(source)) throw new Error("sourceVideoPath must be an absolute path to the recording. Give the full path, starting from the drive or the root folder.");
      const out = a.out === undefined ? undefined : String(a.out);
      if (out !== undefined && !path.isAbsolute(out)) throw new Error("out must be an absolute path ending in .mp4. Give the full path, starting from the drive or the root folder.");
      if (out !== undefined && !/\.mp4$/i.test(out)) throw new Error("out must end in .mp4. Choose a name like final.mp4.");
      const r = await api.request<{ job: JobStatus; projectId: string; reused: boolean }>(
        "POST", "/api/make", compact({ sourceVideoPath: source, level: a.level, micProfile: a.micProfile, out }),
      );
      return {
        job: { id: r.job.id, kind: r.job.kind, status: r.job.status },
        projectId: r.projectId,
        reused: r.reused,
        next: `${JOB_HINT} Its result has outputPath and what to check; qa.passed false means the file is written but a check failed.`,
      };
    },
  },
];
