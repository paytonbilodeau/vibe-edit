import { referenceContent } from "./tools-reference.js";
import { execFile } from "node:child_process";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { mediaTool } from "@vibe-edit/server/live";
import { z } from "zod";
import type { VibeApi } from "./client.js";

/** A larger saved image goes out as the preview: base64 of a 4K frame or a big download floods a reply. */
export const FULL_SIZE_MAX_BYTES = 4 * 1024 * 1024;

export const pictureOptions = {
  includeImage: z.boolean().optional().describe("Attach a JPEG in MCP (default true). Use false for text only."),
  fullSize: z.boolean().optional().describe("Attach the saved image unresized when it is 4 MB or less. Default preview fits 1024 px."),
};

const run = promisify(execFile);
const pictures = new Set(["vibe_extract_frame", "vibe_contact_sheet", "vibe_sound_picture", "vibe_join_strip"]);

interface PictureResult {
  asset?: { kind: string; path: string };
  outputPath?: string;
  sheetPath?: string;
  contactSheetPath?: string;
}

function pictureFile(name: string, args: Record<string, unknown>, result: PictureResult) {
  const id = String(args.projectId);
  if (pictures.has(name)) return { id, folder: "work", file: result.outputPath ?? result.sheetPath };
  if (name === "vibe_hear" && args.includeAudio) return { id, folder: "exports", file: result.outputPath };
  if (name === "vibe_asset_download" || name === "vibe_brand_icon") return { id, folder: "assets", file: result.asset?.path };
  if (name !== "vibe_job" || !["wait", "status"].includes(String(args.action))) return;
  const { job } = result as { job?: { projectId: string; status: string; result?: PictureResult } };
  if (job?.status !== "succeeded" || !job.result) return;
  if (job.result.asset?.kind === "image") return { id: job.projectId, folder: "assets", file: job.result.asset.path };
  return { id: job.projectId, folder: "work", file: job.result.contactSheetPath ?? job.result.outputPath };
}

/** Keep file attachments out of CLI and HTTP responses. Never open an arbitrary returned path. */
export async function toolContent(api: VibeApi, name: string, args: Record<string, unknown>, result: unknown) {
  const text = (value: unknown) => ({ type: "text" as const, text: JSON.stringify(value) });
  if (name === "vibe_call" || name === "vibe_read") {
    name = String(args.name);
    args = (args.arguments ?? {}) as Record<string, unknown>;
  }
  if (name === "vibe_study_reference") return referenceContent(args, result);
  const audio = name === "vibe_hear" && args.includeAudio === true;
  if (!result || typeof result !== "object") return [text(result)];
  const attachment = pictureFile(name, args, result);
  if (!attachment) return [text(result)];
  const { base64: _encoded, ...facts } = result as Record<string, unknown>;
  const { file, id, folder } = attachment;
  if (args.includeImage === false || typeof file !== "string") return [text(facts)];
  const ext = path.extname(file).toLowerCase();
  const png = ext === ".png";
  if (audio ? ext !== ".wav" : ![".jpg", ".jpeg", ".png", ".webp"].includes(ext)) return [text(facts)];
  try {
    const resolved = await realpath(file);
    const home = (await api.connection?.())?.home;
    if (!home || !/^[\w-]+$/.test(id) || !resolved.startsWith(path.join(await realpath(home), "projects", id, folder) + path.sep)
        || path.extname(resolved).toLowerCase() !== ext) throw new Error("Invalid preview path");
    if (audio) {
      const wav = await readFile(resolved);
      if (wav.length > 1_000_000 || wav.toString("ascii", 8, 12) !== "WAVE") throw new Error("Invalid WAV");
      return [text(facts), { type: "audio" as const, mimeType: "audio/wav", data: wav.toString("base64") }];
    }
    let note: string | undefined;
    if (args.fullSize) {
      const { size } = await stat(resolved);
      if (size <= FULL_SIZE_MAX_BYTES) {
        const mimeType = png ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
        return [text(facts), { type: "image" as const, mimeType, data: await readFile(resolved, "base64") }];
      }
      note = `The saved image is ${(size / 1048576).toFixed(1)} MB, over the 4 MB limit for an attached image, so this is the 1024 px preview. Open the saved file for full size.`;
    }
    // The same FFmpeg the server runs: an app started outside a terminal may have none on its PATH.
    const jpeg = (await run(mediaTool("ffmpeg"), [
      "-v", "error", "-nostdin", "-f", png ? "png_pipe" : ext === ".webp" ? "webp_pipe" : "mjpeg", "-i", resolved, "-frames:v", "1",
      "-vf", "scale='min(1024,iw)':'min(1024,ih)':force_original_aspect_ratio=decrease",
      "-q:v", "3", "-f", "mjpeg", "pipe:1",
    ], { encoding: "buffer", maxBuffer: 8 * 1024 * 1024, timeout: 15000 })).stdout;
    if (!jpeg.length) throw new Error("Empty preview");
    return [text(note ? { ...facts, note } : facts), { type: "image" as const, mimeType: "image/jpeg", data: jpeg.toString("base64") }];
  } catch {
    return [text({ ...facts, warning: "Could not attach the preview. Open the saved file locally." })];
  }
}
