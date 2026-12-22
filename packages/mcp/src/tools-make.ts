import path from "node:path";
import type { JobStatus } from "@vibe-edit/shared";
import { z } from "zod";
import { JOB_HINT } from "./tools-job.js";
import type { ToolDef } from "./tools.js";

const compact = (obj: Record<string, unknown>) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));

export const MAKE_TOOLS: ToolDef[] = [
  {
    name: "vibe_make",
    description: "Cut, master and check an MP4 draft. Use absolute paths and a new output.",
    inputSchema: {
      sourceVideoPath: z.string().min(1),
      level: z.enum(["tight", "balanced", "conservative"]).optional().describe("Pause trimming, default balanced"),
      micProfile: z.enum(["auto", "no_mic", "wireless", "dynamic", "shotgun", "podcast", "broadcast", "off"]).optional()
        .describe("Auto uses the default profile without guessing the microphone"),
      out: z.string().min(1).optional().describe("New absolute .mp4 path"),
    },
    annotations: { title: "Make a draft", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    detail: ["level", "micProfile", "out"],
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
        next: `${JOB_HINT} On success, read result.outputPath, qa, speech, proposals and reviewNotes. Follow result.next to review the draft before delivery.`,
      };
    },
  },
];
