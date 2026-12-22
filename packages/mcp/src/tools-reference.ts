import { z } from "zod";
import type { ToolDef } from "./tools.js";

export const REFERENCE_TOOLS: ToolDef[] = [
  {
    name: "vibe_study_reference",
    description: "Study a supplied local reference video in chat, without a project. Sample up to 24 seconds across the selected range for likely cuts, pacing, color, detail, quiet spans and level rises. Optional contact sheet. Inspect the evidence before adapting an original style with vibe_save_style_pack. No download, import or saved copy.",
    inputSchema: {
      referencePath: z.string().min(1).max(4096).describe("Absolute path to one local video the user supplied."),
      startSec: z.number().nonnegative().optional().describe("Source seconds, default 0."),
      endSec: z.number().positive().optional().describe("Source seconds, default the end of the video."),
      includeImage: z.boolean().optional().describe("Return a small JPEG contact sheet to this chat for visual review. Default false. Use only with permission to share frames."),
    },
    annotations: { title: "Study a reference video", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: (api, args) => api.request("POST", "/api/reference/study", args),
  },
];

/** The engine makes a bounded in-memory JPEG. Never open a path from the response or echo image bytes in text. */
export function referenceContent(args: Record<string, unknown>, result: unknown) {
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("Invalid reference study result.");
  const { sheetJpegBase64, ...facts } = result as Record<string, unknown>;
  const text = { type: "text" as const, text: JSON.stringify(facts) };
  if (args.includeImage !== true) return [text];
  if (typeof sheetJpegBase64 === "string" && sheetJpegBase64.length <= 2_000_000 && sheetJpegBase64.startsWith("/9j/")) {
    const jpeg = Buffer.from(sheetJpegBase64, "base64");
    if (jpeg.at(-2) === 0xff && jpeg.at(-1) === 0xd9 && jpeg.toString("base64") === sheetJpegBase64) {
      return [text, { type: "image" as const, mimeType: "image/jpeg", data: sheetJpegBase64 }];
    }
  }
  return [{ ...text, text: JSON.stringify({ ...facts, warning: "No usable reference sheet. Report visual judgments as unverified." }) }];
}
