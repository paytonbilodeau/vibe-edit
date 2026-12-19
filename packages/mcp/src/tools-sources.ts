import { pictureOptions } from "./media.js";
import { JOB_HINT, readJob } from "./tools-job.js";
import type { Asset, JobStatus } from "@vibe-edit/shared";
import { z } from "zod";
import type { ToolAnnotations, ToolDef } from "./tools.js";

const projectId = z.string().min(1).describe("Project id from vibe_list_projects");
const enc = encodeURIComponent;

const ann = (title: string, o: Partial<Omit<ToolAnnotations, "title">> = {}): ToolAnnotations => ({
  title, readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false, ...o,
});


const jobReply = (r: { job: JobStatus }, next = JOB_HINT) => ({ job: { id: r.job.id, kind: r.job.kind, status: r.job.status }, next });

function compact(obj: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
}

function split(a: Record<string, unknown>): [string, Record<string, unknown>] {
  const { projectId: pid, includeImage, fullSize, ...rest } = a;
  return [enc(String(pid)), compact(rest)];
}

function assetLine(a: Asset) {
  return compact({
    id: a.id, kind: a.kind, name: a.name, path: a.path, source: a.source, storage: a.storage, bytes: a.bytes,
    durationSec: a.durationSec, width: a.width, height: a.height, license: a.license, attribution: a.attribution,
    sourceUrl: a.sourceUrl, needsReview: a.needsReview, note: a.note, addedAt: a.addedAt,
  });
}

export const SOURCES_TOOLS: ToolDef[] = [
  // ------------------------------------------------------------------ project assets
  {
    name: "vibe_asset_add",
    description: "Add a local file (video, audio, image, LUT, font or document) to the project's assets. copy puts a copy in the project folder; reference links to the original. A .3dl LUT is converted to .cube.",
    inputSchema: {
      projectId,
      path: z.string().min(1).describe("Absolute path to the file"),
      mode: z.enum(["copy", "reference"]).default("copy"),
      name: z.string().max(160).optional(),
      kind: z.enum(["video", "audio", "image", "lut", "font", "doc"]).optional().describe("Override the detected kind"),
      license: z.string().max(200).optional(),
      attribution: z.string().max(1000).optional(),
      sourceUrl: z.string().max(4000).optional(),
      note: z.string().max(1000).optional(),
    },
    annotations: ann("Add asset"),
    handler: async (api, a) => {
      const [pid, body] = split(a);
      return api.request("POST", `/api/projects/${pid}/assets`, body);
    },
  },
  {
    name: "vibe_assets_list",
    description: "List the project's assets (path, kind, size, duration, license, attribution, needsReview) plus imported caption tracks and the watch folder.",
    inputSchema: { projectId, kind: z.enum(["video", "audio", "image", "lut", "font", "doc"]).optional() },
    annotations: ann("List assets", { readOnlyHint: true, idempotentHint: true }),
    handler: async (api, a) => {
      const pid = enc(String(a.projectId));
      const q = a.kind ? `?kind=${enc(String(a.kind))}` : "";
      const [{ assets }, { tracks }, watch] = await Promise.all([
        api.request<{ assets: Asset[] }>("GET", `/api/projects/${pid}/assets${q}`),
        api.request<{ tracks: unknown[] }>("GET", `/api/projects/${pid}/captions`),
        api.request<{ config: unknown }>("GET", `/api/projects/${pid}/watch-folder`),
      ]);
      return { count: assets.length, assets: assets.map(assetLine), captionTracks: tracks, watchFolder: watch.config ?? null };
    },
  },
  {
    name: "vibe_asset_remove",
    description: "Remove an asset from the project. With deleteFile true, also delete its copy inside the project folder (never the original of a referenced file).",
    inputSchema: { projectId, assetId: z.string().min(1), deleteFile: z.boolean().default(false) },
    annotations: ann("Remove asset", { destructiveHint: true }),
    handler: async (api, a) =>
      api.request("DELETE", `/api/projects/${enc(String(a.projectId))}/assets/${enc(String(a.assetId))}${a.deleteFile ? "?deleteFile=1" : ""}`),
  },

  // ------------------------------------------------------------------ links, folders and the web
  {
    name: "vibe_import_url",
    description: "Download media from a link: direct http(s) files, Google Drive and Dropbox share links, or public video pages (needs yt-dlp). With projectId the file becomes an asset; without it a new project is created from the video. Runs in the background; pass jobId alone to check a job.",
    inputSchema: {
      url: z.string().min(8).max(4000).optional(),
      projectId: z.string().min(1).optional().describe("Add to this project; omit to create a new project"),
      name: z.string().max(160).optional(),
      maxMb: z.number().positive().max(512 * 1024).optional().describe("Refuse files larger than this"),
      jobId: z.string().optional().describe("Check a running import instead of starting one"),
    },
    annotations: ann("Import from link", { openWorldHint: true }),
    handler: async (api, a) => {
      if (a.jobId) {
        return { job: await readJob(api, String(a.jobId)) };
      }
      if (!a.url) throw new Error("Give url to start an import, or jobId to check one.");
      const body = compact({ url: a.url, name: a.name, maxMb: a.maxMb });
      if (a.projectId) {
        return jobReply(await api.request("POST", `/api/projects/${enc(String(a.projectId))}/assets/import-url`, body));
      }
      return jobReply(await api.request("POST", "/api/import-url", body),
        JOB_HINT + " The result has the new projectId.");
    },
  },
  {
    name: "vibe_watch_folder",
    description: "Watch one folder per project: new video, audio and image files are added as assets once their size stops changing. Subfolders are skipped. Actions: set, clear, status, scan (import now).",
    inputSchema: {
      projectId,
      action: z.enum(["set", "clear", "status", "scan"]).default("status"),
      path: z.string().min(1).optional().describe("Folder to watch (for set)"),
      mode: z.enum(["copy", "reference"]).default("copy"),
      importExisting: z.boolean().default(false).describe("Also import files already in the folder"),
    },
    annotations: ann("Watch folder", { idempotentHint: true }),
    handler: async (api, a) => {
      const [pid, body] = split(a);
      return api.request("POST", `/api/projects/${pid}/watch-folder`, body);
    },
  },
  {
    name: "vibe_web_capture",
    description: "Screenshot a web page as a PNG asset (up to 8K with device scale), the full page or one CSS selector. Saves url, title and capture time. Needs Playwright or a local Chrome.",
    inputSchema: {
      projectId,
      url: z.string().min(5).max(4000),
      width: z.number().int().min(200).max(7680).default(1920),
      height: z.number().int().min(200).max(4320).default(1080),
      scale: z.number().min(0.5).max(8).default(1).describe("Device scale factor; 2 gives a 4K capture of a 1920 wide page"),
      fullPage: z.boolean().default(false),
      selector: z.string().max(500).optional(),
      waitMs: z.number().int().min(0).max(30000).default(500),
      name: z.string().max(160).optional(),
    },
    annotations: ann("Capture web page", { openWorldHint: true }),
    handler: async (api, a) => {
      const [pid, body] = split(a);
      return jobReply(await api.request("POST", `/api/projects/${pid}/assets/web-capture`, body));
    },
  },
  {
    name: "vibe_find_images",
    description: "Search Wikimedia Commons for free images. Returns title, thumbnail, full URL, size, license, artist and whether attribution is required. Save one with vibe_asset_download.",
    inputSchema: {
      query: z.string().min(1).max(300),
      limit: z.number().int().min(1).max(50).default(12),
      type: z.enum(["photo", "any"]).default("photo"),
    },
    annotations: ann("Find free images", { readOnlyHint: true, idempotentHint: true, openWorldHint: true }),
    handler: async (api, a) => api.request("POST", "/api/sources/commons/search", compact(a)),
  },
  {
    name: "vibe_asset_download",
    description: "Download a Wikimedia Commons image (by title or URL from vibe_find_images) into the project's assets with its license and attribution line.",
    inputSchema: {
      ...pictureOptions,
      projectId,
      title: z.string().min(3).max(1000).describe("File title (File:Name.jpg) or its Commons URL"),
      maxWidth: z.number().int().min(320).max(8192).default(3840),
    },
    annotations: ann("Download free image", { openWorldHint: true }),
    handler: async (api, a) => {
      const [pid, body] = split(a);
      return api.request("POST", `/api/projects/${pid}/assets/commons`, body);
    },
  },
  {
    name: "vibe_brand_icon",
    description: "Add a product logo to the project's assets. Looks up the vector logo on Simple Icons (CC0) by product name, then falls back to the site's own icon (an SVG when it has one) when you pass site. Records the license and source; site icons are marked for review and small ones say so.",
    inputSchema: {
      ...pictureOptions,
      projectId,
      name: z.string().max(120).default("").describe("Product name or Simple Icons slug, such as Node.js or nodedotjs"),
      site: z.string().min(3).max(2000).optional().describe("The product's site, used when Simple Icons has no icon"),
      color: z.string().regex(/^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/).optional().describe("Hex fill colour; the brand colour by default"),
    },
    annotations: ann("Add brand icon", { openWorldHint: true }),
    handler: async (api, a) => {
      const [pid, body] = split(a);
      return api.request("POST", `/api/projects/${pid}/assets/brand-icon`, body);
    },
  },
  {
    name: "vibe_fetch_video_clip",
    description: "Download only a section (startSec to endSec) of a public video page with yt-dlp as an asset. Records the source URL and marks it for rights review.",
    inputSchema: {
      projectId,
      url: z.string().min(8).max(4000),
      startSec: z.number().min(0),
      endSec: z.number().positive(),
      maxHeight: z.number().int().min(144).max(4320).default(1080),
      name: z.string().max(160).optional(),
    },
    annotations: ann("Fetch video clip", { openWorldHint: true }),
    handler: async (api, a) => {
      const [pid, body] = split(a);
      const r = await api.request<{ job: JobStatus; rightsReminder?: string }>("POST", `/api/projects/${pid}/assets/clip`, body);
      return { ...jobReply(r), rightsReminder: r.rightsReminder };
    },
  },

  // ------------------------------------------------------------------ narration
  {
    name: "vibe_narration_voices",
    description: "List text-to-speech voices on this computer (macOS say, Piper, espeak-ng, Windows SAPI). ElevenLabs voices are listed only when includeCloud is true and ELEVENLABS_API_KEY is set; that request goes to the cloud service with your key, so run it with vibe_call.",
    inputSchema: { includeCloud: z.boolean().default(false).describe("True also asks the cloud voice service. Needs vibe_call.") },
    annotations: ann("List narration voices", { readOnlyHint: true, idempotentHint: true, openWorldHint: true }),
    openWorldWhen: (a) => Boolean(a.includeCloud),
    handler: async (api, a) => api.request("GET", `/api/sources/narration/voices${a.includeCloud ? "?cloud=1" : ""}`),
  },
  {
    name: "vibe_narration_generate",
    description: "Generate narration from text or a script file as a 48 kHz WAV asset. Uses a local voice by default; engine elevenlabs needs your own ELEVENLABS_API_KEY.",
    inputSchema: {
      projectId,
      text: z.string().min(1).max(60000).optional(),
      scriptPath: z.string().min(1).optional().describe("Absolute path to a .txt or .md script"),
      voice: z.string().max(200).optional().describe("Voice name or id from vibe_narration_voices"),
      rate: z.number().min(80).max(400).optional().describe("Words per minute"),
      engine: z.enum(["auto", "say", "espeak", "piper", "sapi", "elevenlabs"]).default("auto"),
      name: z.string().max(120).optional(),
    },
    annotations: ann("Generate narration"),
    handler: async (api, a) => {
      const [pid, body] = split(a);
      return jobReply(await api.request("POST", `/api/projects/${pid}/narration`, body));
    },
  },

  // ------------------------------------------------------------------ captions
  {
    name: "vibe_captions_import",
    description: "Import an .srt or .vtt file as a caption track stored in source time. Use timebase output when the file was timed to the current cut.",
    inputSchema: {
      projectId,
      path: z.string().min(1),
      name: z.string().max(160).optional(),
      timebase: z.enum(["source", "output"]).default("source"),
      offsetSec: z.number().min(-36000).max(36000).optional().describe("Shift every cue by this many seconds"),
      language: z.string().max(20).optional(),
    },
    annotations: ann("Import captions"),
    handler: async (api, a) => {
      const [pid, body] = split(a);
      return api.request("POST", `/api/projects/${pid}/captions/import`, body);
    },
  },
  {
    name: "vibe_export_captions",
    description: "Write SRT or WebVTT captions for the cut, optionally for one output time range (startSec to endSec). Uses an imported caption track or the transcript. Pass outputPath to vibe_burn_captions as srtPath to burn them in.",
    inputSchema: {
      projectId,
      format: z.enum(["srt", "vtt"]).default("srt"),
      startSec: z.number().min(0).optional(),
      endSec: z.number().positive().optional(),
      trackId: z.string().optional().describe("Caption track id from vibe_assets_list; omit to use the transcript"),
      rebase: z.boolean().default(true).describe("Start the range at 00:00"),
      lineStyle: z.enum(["standard", "shorts"]).optional()
        .describe("shorts: one line of 1 to 4 words for vertical video (default for a 9:16 project)"),
    },
    annotations: ann("Export captions", { idempotentHint: true }),
    handler: async (api, a) => {
      const [pid, body] = split(a);
      return api.request("POST", `/api/projects/${pid}/captions/export`, body);
    },
  },

  // ------------------------------------------------------------------ exports and LUTs
  {
    name: "vibe_export_premiere_xml",
    description: "Export the cut as a Premiere Pro XML (xmeml v4) timeline with linked video and audio clips that point at the source file.",
    inputSchema: { projectId, sequenceName: z.string().max(160).optional() },
    annotations: ann("Export Premiere XML"),
    handler: async (api, a) => {
      const [pid, body] = split(a);
      return jobReply(await api.request("POST", `/api/projects/${pid}/export/premiere-xml`, body));
    },
  },
  {
    name: "vibe_export_chapters",
    description: "Make YouTube chapters from the transcript by topic shifts (first at 0:00, at least 3, each at least 10 s) and a description draft. Writes both as .txt files in exports.",
    inputSchema: {
      projectId,
      minSec: z.number().min(5).max(600).default(10),
      minCount: z.number().int().min(1).max(20).default(3),
      maxCount: z.number().int().min(1).max(50).optional(),
    },
    annotations: ann("Export chapters"),
    handler: async (api, a) => {
      const [pid, body] = split(a);
      return api.request("POST", `/api/projects/${pid}/export/chapters`, body);
    },
  },
  {
    name: "vibe_export_estimate",
    description: "Estimate file size and bitrate for each export preset (draft, web upload, master, ProRes, WAV) before rendering, with a free-space check.",
    inputSchema: {
      projectId,
      versionId: z.string().optional(),
      sample: z.boolean().default(false).describe("Encode three 2 second samples for a measured estimate"),
    },
    annotations: ann("Estimate export size", { readOnlyHint: true, idempotentHint: true }),
    handler: async (api, a) => {
      const [pid, body] = split(a);
      return api.request("POST", `/api/projects/${pid}/export/estimate`, body);
    },
  },
  {
    name: "vibe_lut_import",
    description: "Import a .cube or .3dl LUT into the project's assets. A .3dl is converted to .cube; use the returned cubePath anywhere a .cube LUT is accepted.",
    inputSchema: { projectId, path: z.string().min(1), name: z.string().max(160).optional() },
    annotations: ann("Import LUT"),
    handler: async (api, a) => {
      const [pid, body] = split(a);
      return api.request("POST", `/api/projects/${pid}/luts/import`, body);
    },
  },
];
