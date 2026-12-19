/**
 * Plain readings of engine results for the Finish, Review and Edits panels.
 * Pure functions only, so they run in tests without a browser.
 */
import { EXPORT_SOURCE_CONFLICT } from "@vibe-edit/shared";

// ---------------------------------------------------------------------------- even levels

export interface LevelPhrase {
  start: number;
  end?: number;
  levelDb: number;
}
export interface LevelsReport {
  phrases: number;
  rangeP10P90Db: number;
  stdevDb?: number;
  /** The engine's own verdict. Older services leave it out. */
  even?: boolean;
  /** One line that matches the list below it. */
  message?: string;
  quietest?: LevelPhrase[];
  loudest?: LevelPhrase[];
}
export interface LevelRow extends LevelPhrase {
  kind: "quiet" | "loud";
}

/** Even levels below this spread need no fix. Matches the engine's own threshold. */
const EVEN_SPREAD_DB = 2;

/** The summary line and the rows under it, built from the same verdict so they always agree. */
export function levelRows(l: LevelsReport, perSide = 3): { summary: string; even: boolean; rows: LevelRow[] } {
  const even = l.even ?? l.rangeP10P90Db < EVEN_SPREAD_DB;
  const summary =
    l.message ||
    (!l.phrases
      ? "No spoken phrases found."
      : even
        ? `${l.phrases} phrase${l.phrases === 1 ? "" : "s"}, already even (${l.rangeP10P90Db.toFixed(1)} dB apart).`
        : `${l.phrases} phrases, ${l.rangeP10P90Db.toFixed(1)} dB apart from quiet to loud. Even levels before the master.`);
  if (even) return { summary, even, rows: [] };
  const rows: LevelRow[] = [
    ...(l.quietest ?? []).slice(0, perSide).map((p) => ({ ...p, kind: "quiet" as const })),
    ...(l.loudest ?? []).slice(0, perSide).map((p) => ({ ...p, kind: "loud" as const })),
  ];
  const seen = new Set<number>();
  return {
    summary,
    even,
    rows: rows
      .filter((r) => (seen.has(r.start) ? false : (seen.add(r.start), true)))
      .sort((a, b) => a.start - b.start),
  };
}

// ---------------------------------------------------------------------------- final renders

/**
 * Why Render final is off, or null. A final renders the cut as saved, so cut edits waiting in
 * Review are rendered or reset there first. Previews still render.
 */
export function finalBlockedBy(p: { cutsPending?: boolean }): string | null {
  return p.cutsPending
    ? "Cut edits are waiting. Use Render changes or Reset edits in Review first. Previews still work."
    : null;
}

// ---------------------------------------------------------------------------- QA reasons

/** The first QA reason in plain words, and the one thing to do about it. */
export function qaFix(reasons: readonly string[] | null | undefined): { reason: string; step: string } | null {
  const first = reasons?.find((r) => r && r.trim());
  if (!first) return null;
  // Engine reasons may start with the file name ("v4.mp4: the audio is silent"); the chip already names the version.
  const plain = first.trim().replace(/^[^\s:]+\.(?:mp4|mov|m4v|wav|mkv):\s*/i, "");
  const reason = plain.charAt(0).toUpperCase() + plain.slice(1);
  return { reason, step: qaStep(plain) };
}

function qaStep(r: string): string {
  if (/transparent|plate shows nothing/i.test(r)) return "Check the graphic files in Edits, then render again.";
  if (/picture is (?:black|one flat colour)|first frame (?:is blank|could not be read)/i.test(r))
    return "Check the overlay and graphic files in Edits, then render again.";
  if (/no audio track|audio is silent/i.test(r)) return "Check for muted audio edits in Edits, then render again.";
  if (/true peak/i.test(r)) return "Lower the music and sound effect levels in Edits, then render the final again.";
  if (/loudness/i.test(r)) return "Render the final again. It is set to the project loudness target as it renders.";
  if (/flash frame|very short shot/i.test(r)) return "Find the very short shot, lengthen or remove it, then render again.";
  if (/drift|A\/V offset/i.test(r)) return "Render the final again. If it still drifts, export from the locked master.";
  if (/safe zone/i.test(r)) return "Move those captions or titles inside the safe zone in Edits, then render again.";
  return "Open Edits, fix the edit it names, then render again.";
}

// ---------------------------------------------------------------------------- caption timing

export interface CaptionTiming {
  checkedWords: number;
  medianOffsetSec: number | null;
  over010Share: number | null;
  passed: boolean;
}

/** Short badge text and a full sentence for the caption timing check of a render. */
export function captionTimingText(t: CaptionTiming | null | undefined): { badge: string; detail: string; passed: boolean } | null {
  if (!t || !t.checkedWords || t.medianOffsetSec === null || t.over010Share === null) return null;
  const ms = Math.round(t.medianOffsetSec * 1000);
  const offset = `${ms > 0 ? "+" : ms < 0 ? "-" : ""}${Math.abs(ms)} ms`;
  const share = `${Math.round(t.over010Share * 100)}%`;
  return {
    badge: t.passed ? `Captions on time · ${offset}` : `Captions off · ${offset}, ${share} of words`,
    detail:
      `Caption timing: median ${offset} from the voice, ${share} of ${t.checkedWords} words more than 0.10 s off. ` +
      (t.passed ? "On time." : "Late or early captions. Keep onset snapping on and set the caption offset back to 0."),
    passed: t.passed,
  };
}

/** Where a render's caption timing is kept: by the version it saved, and by its file. */
export function timingKeys(result: { versionId?: string | null; url?: string | null } | null | undefined): string[] {
  if (!result) return [];
  return [result.versionId ? "version:" + result.versionId : "", result.url ? "url:" + result.url : ""].filter(Boolean);
}

// ---------------------------------------------------------------------------- 9:16 guide

/** The engine's crop916 window (0 to 1) as percent of the frame, kept inside the frame. */
export function cropWindowPct(w: { x: number; y: number; w: number; h: number } | null | undefined) {
  if (!w || !(w.w > 0) || !(w.h > 0)) return null;
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  const width = clamp(w.w), height = clamp(w.h);
  const left = Math.min(clamp(w.x), 1 - width), top = Math.min(clamp(w.y), 1 - height);
  return { left: left * 100, top: top * 100, width: width * 100, height: height * 100 };
}

// ---------------------------------------------------------------------------- scopes

/** One engine scope grid (rows of hex digits, top row first) as numbers from 0 to 15. */
export function hexGrid(rows: readonly string[] | null | undefined): number[][] {
  if (!rows?.length) return [];
  return rows.map((row) => [...row].map((ch) => {
    const n = parseInt(ch, 16);
    return Number.isFinite(n) ? n : 0;
  }));
}

// ---------------------------------------------------------------------------- exports

export type ExportNeed = "timeline" | "captions" | "none";
export interface ExportFormat {
  value: string;
  label: string;
  group: "Timeline" | "Captions and chapters" | "Audio";
  need: ExportNeed;
  /** Button text while this format is picked. */
  action: string;
  help: string;
}

/** Shorter videos get no chapters: the default settings ask for 3 chapters of at least 10 seconds. */
export const CHAPTERS_MIN_SEC = 30;

/** Every file the Export menu offers, in the order it shows them. */
export const EXPORT_FORMATS: readonly ExportFormat[] = [
  {
    value: "premiere_xml", label: "FCPXML / XML timeline (.xml)", group: "Timeline", need: "timeline",
    action: "Export XML timeline", help: "Every cut as a linked timeline that most editing apps open, with the source media.",
  },
  {
    value: "fcpxml", label: "FCPXML (.fcpxml)", group: "Timeline", need: "timeline",
    action: "Export FCPXML", help: "The same timeline as an .fcpxml file, for apps that read that format.",
  },
  {
    value: "otio", label: "OpenTimelineIO (.otio)", group: "Timeline", need: "timeline",
    action: "Export OTIO", help: "An open timeline format that many tools and scripts read.",
  },
  {
    value: "edl", label: "EDL (.edl)", group: "Timeline", need: "timeline",
    action: "Export EDL", help: "A plain list of cuts that almost every editing app can read.",
  },
  {
    value: "srt", label: "Captions (.srt)", group: "Captions and chapters", need: "captions",
    action: "Export captions", help: "Caption file for upload next to the video.",
  },
  {
    value: "vtt", label: "Captions (.vtt)", group: "Captions and chapters", need: "captions",
    action: "Export captions", help: "Web caption file for upload next to the video.",
  },
  {
    value: "chapters", label: "Chapters (.txt)", group: "Captions and chapters", need: "captions",
    action: "Export chapters", help: "Chapter times and titles from the transcript, plus a description draft to paste.",
  },
  {
    value: "wav_stem", label: "WAV audio (.wav)", group: "Audio", need: "none",
    action: "Export WAV", help: "The mastered sound as a 48 kHz WAV file.",
  },
];

/** The request for one export: a job route for most, a direct reply for chapters. MP4 may name its source. */
export function exportRequest(format: string, source?: ExportSource): { path: string; body: Record<string, unknown>; waits: boolean } {
  if (format === "premiere_xml") return { path: "export/premiere-xml", body: {}, waits: false };
  if (format === "chapters") return { path: "export/chapters", body: {}, waits: true };
  return { path: "export", body: format === "mp4" && source ? { format, source } : { format }, waits: false };
}

export type ExportSource = "active" | "plan";

/** What an MP4 export can use when both the edit plan and the active version changed, in plain words. */
export const EXPORT_SOURCE_CHOICES: readonly { source: ExportSource; action: string; help: string }[] = [
  {
    source: "active",
    action: "Export the active version",
    help: "Keeps the grade, captions and other effects added after the plan.",
  },
  {
    source: "plan",
    action: "Export the edit plan",
    help: "Renders the plan again from the master. Effects added outside the plan are left out.",
  },
];

/** True when this project's last export stopped to ask which result to use. */
export function asksExportSource(
  job: { kind?: string; status?: string; error?: string | null } | undefined,
): boolean {
  return job?.kind === "export_nle" && job.status === "failed" && !!job.error?.includes(EXPORT_SOURCE_CONFLICT);
}

// ---------------------------------------------------------------------------- speaker inset

export type InsetCorner = "corner_tr" | "corner_tl" | "corner_br" | "corner_bl";
export const INSET_CORNERS: readonly (readonly [InsetCorner, string])[] = [
  ["corner_tl", "Top left"],
  ["corner_tr", "Top right"],
  ["corner_bl", "Bottom left"],
  ["corner_br", "Bottom right"],
];
export const INSET_SIZES: readonly (readonly [number, string])[] = [
  [0.22, "Small"],
  [0.3, "Medium"],
  [0.4, "Large"],
];

/** What an overlay's speakerInset param means on screen. Vertical mixes default to the top right, clear of captions. */
export function insetState(value: unknown, vertical: boolean): { on: boolean; position: InsetCorner; scale: number } {
  const spec = value === true ? {} : value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  const fallback: InsetCorner = vertical ? "corner_tr" : "corner_br";
  const position = INSET_CORNERS.some(([c]) => c === spec?.position) ? (spec!.position as InsetCorner) : fallback;
  const raw = typeof spec?.scale === "number" ? spec.scale : 0.3;
  return { on: spec !== null, position, scale: Math.min(0.6, Math.max(0.1, raw)) };
}

/** The speakerInset param to save. Margin and corner radius set by an AI client are kept. */
export function insetParam(on: boolean, position: InsetCorner, scale: number, previous: unknown): false | Record<string, unknown> {
  if (!on) return false;
  const keep = previous && typeof previous === "object" ? (previous as Record<string, unknown>) : {};
  return { ...keep, position, scale };
}

/** One reading of a job's progress: when it was seen (seconds) and the percent shown. */
export interface ProgressSample { at: number; percent: number }

/** A step larger than this is a move to the next stage, not a measure of how fast the work is going. */
const STAGE_JUMP = 5;
const PROGRESS_READINGS = 12;

/** Keep the recent readings that moved with the work. A stage change starts them again. */
export function trackProgress(kept: ProgressSample[], at: number, percent: number): ProgressSample[] {
  const last = kept.at(-1);
  if (last?.percent === percent) return kept;
  if (!last || percent < last.percent || percent - last.percent > STAGE_JUMP) return [{ at, percent }];
  return [...kept, { at, percent }].slice(-PROGRESS_READINGS);
}

/** Time left, from progress that is moving. Empty while a stage reports no progress of its own. */
export function exportRemaining(kept: readonly ProgressSample[], now: number): string {
  const first = kept[0], last = kept.at(-1);
  if (!first || !last || kept.length < 3 || last.percent >= 100) return "";
  const span = last.at - first.at, moved = last.percent - first.percent;
  if (!(span >= 3) || !(moved > 0)) return "";
  const waited = now - last.at;
  // No new reading for much longer than usual: the pace is no longer known.
  if (!(waited >= 0) || waited > Math.max(10, 3 * span / (kept.length - 1))) return "";
  const remaining = (100 - last.percent) * span / moved - waited;
  if (remaining < 45) return "Less than a minute left";
  return `About ${Math.round(remaining / 60)} min left`;
}

/**
 * True when Export MP4 is sure to copy the active version's file: the main mix has no kept edit
 * and the active version was not rendered from the main mix. Any other case may render again.
 */
export function exportCopiesActive(
  p: { mixes?: { id: string; plan: { edits: { status: string }[] } }[] },
  active: object,
): boolean {
  const main = p.mixes?.find((m) => m.id === "main");
  // The server marks a version rendered from an edit plan with the mix it came from.
  const from = (active as { renderedPlan?: { mixId?: string } }).renderedPlan?.mixId;
  return !main?.plan.edits.some((e) => e.status === "kept") && from !== "main";
}
