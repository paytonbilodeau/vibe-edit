import { z } from "zod";
import { pictureOptions } from "./media.js";
import type { ToolDef } from "./tools.js";

const projectId = z.string().min(1);
const read = (title: string) => ({ title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });

export const REVIEW_TOOLS: ToolDef[] = [
  {
    name: "vibe_join_strip",
    description: "Check up to 12 joins before export in one picture with waveforms, levels, words, cut times and review verdicts.",
    inputSchema: {
      projectId, ...pictureOptions,
      count: z.number().int().min(1).max(12).default(8),
      order: z.enum(["worst", "time"]).default("worst"),
      source: z.enum(["rendered", "pending"]).default("rendered"),
    },
    annotations: read("See cut joins"),
    handler: (api, a) => api.request("POST", `/api/projects/${encodeURIComponent(String(a.projectId))}/cuts/join-strip`,
      { count: a.count, order: a.order, source: a.source }),
  },
];
