import { z } from "zod";
import type { ToolDef } from "./tools.js";

export const OPS_TOOLS: ToolDef[] = [
  {
    name: "vibe_diagnostics",
    description:
      "Write a problem report zip when something fails or the user wants to report a bug: Vibe Edit version, OS, tool versions (FFmpeg, Python, Whisper backends), " +
      "setup check, and recent job logs and errors. No media, transcripts or project names; the home folder is shown as ~. Saved under <home>/diagnostics/ unless outPath is given.",
    inputSchema: {
      outPath: z.string().min(1).optional().describe("Absolute path ending in .zip (optional)"),
    },
    annotations: { title: "Collect diagnostics", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    handler: async (api, a) => api.request("POST", "/api/diagnostics", a.outPath ? { outPath: a.outPath } : {}),
  },
];
