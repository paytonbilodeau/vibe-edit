import { EXPORT_SOURCE_CONFLICT } from "@vibe-edit/shared";

/**
 * Turn engine and system errors into one plain sentence with one next step.
 * Anything not recognised passes through unchanged.
 */
export interface FriendlyError {
  text: string;
  /** "setup" offers an Open Setup button next to the message. */
  action?: "setup";
  /** The original message, for the details line. */
  raw: string;
}

const PROTECTED = /(Operation not permitted|EPERM|EACCES|permission denied|not permitted to read|ffprobe timed out|timed out after \d+ ?ms)/i;
const FOLDER = /\/(Desktop|Documents|Downloads)\b|\/Volumes\//i;

export function friendlyError(message: string): FriendlyError {
  const raw = String(message ?? "").trim();
  // Engine failures arrive as "engine.deliver exited 1: ERROR <reason>"; the reason is the useful part.
  const m = raw.replace(/\s+/g, " ").replace(/^engine\.[\w.]+ exited \d+:\s*(?:ERROR:?\s+)?/i, "");
  if (!m) return { text: "Something went wrong. Try again.", raw };

  if (m.includes(EXPORT_SOURCE_CONFLICT))
    return { text: "The edit plan and the active version both changed. Choose which one to export under Export.", raw };
  // Already plain (server lanes now send these): keep them.
  if (/System Settings/i.test(m) && /Files and Folders|Full Disk Access/i.test(m)) return { text: m, raw };

  if (PROTECTED.test(m) && (FOLDER.test(m) || /ffprobe timed out|timed out after/i.test(m)))
    return {
      text:
        "Vibe Edit can't read this file yet. If it is in Desktop, Documents, Downloads or an external drive, allow access in System Settings > Privacy & Security > Files and Folders, or move the file to Movies and try again.",
      raw,
    };
  if (/No such filter: '?(ass|subtitles)'?|lacks libass|without libass/i.test(m))
    return {
      text: "Burned captions need an FFmpeg build with caption support (libass). Open Setup to install it.",
      action: "setup",
      raw,
    };
  if (/No such filter: '?drawtext'?|lacks drawtext|libfreetype/i.test(m))
    return {
      text: "Titles and text need an FFmpeg build with text support (drawtext). Open Setup to install it.",
      action: "setup",
      raw,
    };
  const missing = /\b(ffmpeg|ffprobe|whisper|mlx[_-]whisper|faster[_-]whisper|blender|hyperframes|playwright|python3?)\b[^.]*\b(not found|not installed|missing|ENOENT)\b/i.exec(m) ||
    /\bENOENT\b[^.]*\b(ffmpeg|ffprobe|python3?|blender)\b/i.exec(m);
  if (missing) {
    const tool = (missing[1].match(/ffmpeg|ffprobe|whisper|mlx[_-]whisper|faster[_-]whisper|blender|hyperframes|playwright|python3?/i) ?? missing[2]?.match(/ffmpeg|ffprobe|python3?|blender/i))?.[0] ?? "a tool";
    const name = /whisper/i.test(tool) ? "a speech model" : /python/i.test(tool) ? "the Vibe Edit Python environment" : tool.replace(/^ffmpeg$/i, "FFmpeg").replace(/^ffprobe$/i, "FFprobe").replace(/^blender$/i, "Blender").replace(/^hyperframes$/i, "HyperFrames").replace(/^playwright$/i, "Playwright");
    return { text: `This needs ${name}, which is not installed. Open Setup to install it.`, action: "setup", raw };
  }
  if (/^(claude|codex|antigravity|cursor|grok) exited \d+|ACP process exited early|has no headless runner/i.test(m))
    return {
      text:
        "Your AI client stopped before it applied the notes. Open it once to check you are signed in, or pick another client in Setup > AI clients, then try again.",
      action: "setup",
      raw,
    };
  if (/Local service returned 5\d\d|Failed to fetch|NetworkError|ECONNREFUSED/i.test(m))
    return { text: "The Vibe Edit service is not answering. Restart Vibe Edit, then try again.", raw };
  return { text: m, raw };
}

/** What each background job is called in the Studio, for the notice shown when it ends on another tab. */
const JOB_NAMES: Record<string, string> = {
  first_cut: "First cut",
  apply_cut_feedback: "Cut render",
  master_audio_color: "Sound and color master",
  plan_beats: "Beat plan",
  render_motion: "Motion render",
  render_plan: "Edit render",
  export_nle: "Export",
  setup_tool: "Setup install",
  agent_run: "Assistant run",
  video_op: "Video effect",
  color_op: "Color grade",
  audio_op: "Sound pass",
  inspect: "Check",
  import_media: "Import",
  generate_media: "Media",
  analysis: "Analysis",
  make: "Full edit",
};

export function jobNotice(kind: string, status: string): string {
  return (JOB_NAMES[kind] ?? "Job") + (status === "failed" ? " failed." : " done.");
}
