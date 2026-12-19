import { execFile } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { VibeApi } from "./client.js";

export const pictureOptions = {
  includeImage: z.boolean().optional().describe("Attach a JPEG in MCP (default true). Use false for text only."),
  fullSize: z.boolean().optional().describe("Attach the saved JPEG without resizing. Default preview fits 1024 px."),
};

const run = promisify(execFile);
const pictures = new Set(["vibe_extract_frame", "vibe_contact_sheet", "vibe_sound_picture"]);

/** Keep file attachments out of CLI and HTTP responses. Never open an arbitrary returned path. */
export async function toolContent(api: VibeApi, name: string, args: Record<string, unknown>, result: unknown) {
  const text = (value: unknown) => ({ type: "text" as const, text: JSON.stringify(value) });
  if (name === "vibe_call" || name === "vibe_read") {
    name = String(args.name);
    args = (args.arguments ?? {}) as Record<string, unknown>;
  }
  const audio = name === "vibe_hear" && args.includeAudio === true;
  if ((!audio && !pictures.has(name)) || !result || typeof result !== "object") return [text(result)];
  const { base64: _encoded, ...facts } = result as Record<string, unknown>;
  const file = facts.outputPath ?? facts.sheetPath;
  if (args.includeImage === false || typeof file !== "string") return [text(facts)];
  try {
    const resolved = await realpath(file);
    const home = (await api.connection?.())?.home;
    const id = String(args.projectId);
    if (!home || !/^[\w-]+$/.test(id) || !resolved.startsWith(path.join(await realpath(home), "projects", id, audio ? "exports" : "work") + path.sep)
        || !resolved.endsWith(audio ? ".wav" : ".jpg")) throw new Error("Invalid preview path");
    if (audio) {
      const wav = await readFile(resolved);
      if (wav.length > 1_000_000 || wav.toString("ascii", 8, 12) !== "WAVE") throw new Error("Invalid WAV");
      return [text(facts), { type: "audio" as const, mimeType: "audio/wav", data: wav.toString("base64") }];
    }
    const jpeg = args.fullSize ? await readFile(resolved) : (await run(process.env.VIBE_FFMPEG || "ffmpeg", [
      "-v", "error", "-nostdin", "-f", "mjpeg", "-i", resolved, "-frames:v", "1",
      "-vf", "scale='min(1024,iw)':'min(1024,ih)':force_original_aspect_ratio=decrease",
      "-q:v", "3", "-f", "mjpeg", "pipe:1",
    ], { encoding: "buffer", maxBuffer: 8 * 1024 * 1024, timeout: 15000 })).stdout;
    if (!jpeg.length) throw new Error("Empty preview");
    return [text(facts), { type: "image" as const, mimeType: "image/jpeg", data: jpeg.toString("base64") }];
  } catch {
    return [text({ ...facts, warning: "Could not attach the preview. Open the saved file locally." })];
  }
}
