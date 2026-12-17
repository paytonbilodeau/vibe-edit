import { keptRangeForWord, type CutLevel, type CutRange, type FeedbackNote, type ProjectState, type VersionRecord, type WordTiming } from "@vibe-edit/shared";

const trueRate = (fps: number) => (Number.isFinite(fps) && fps > 0 ? fps : 30);

/** 29.97 and 59.94 fps (30000/1001 and 60000/1001) count with drop-frame labels. */
export function isDropFrameRate(fps: number): boolean {
  const nominal = Math.round(trueRate(fps) * 1.001);
  return (nominal === 30 || nominal === 60) && Math.abs(trueRate(fps) - nominal / 1.001) < 0.01;
}

/**
 * Frame-accurate time: mm:ss:ff. The frame index comes from the true rate, and the label counts
 * frames at the nominal rate (30 for 29.97). At 29.97 and 59.94 fps the label is drop-frame,
 * written mm:ss;ff: frame numbers 00 and 01 (00 to 03 at 59.94) are skipped at the start of
 * every minute except each tenth, so the label stays on the clock. 23.976 fps counts 24 a second
 * without dropping, so its label runs 0.1% behind the clock.
 */
export function frameTimecode(seconds: number, fps: number): string {
  const rate = trueRate(fps);
  const nominal = Math.max(1, Math.round(rate));
  let n = Math.round(Math.max(0, seconds || 0) * rate);
  const drop = isDropFrameRate(rate);
  if (drop) {
    const skip = nominal === 60 ? 4 : 2;
    const perMinute = nominal * 60 - skip;
    const perTen = perMinute * 10 + skip;
    const tens = Math.floor(n / perTen);
    const rest = n % perTen;
    n += 9 * skip * tens + (rest > skip ? skip * Math.floor((rest - skip) / perMinute) : 0);
  }
  const ff = n % nominal;
  const s = Math.floor(n / nominal);
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}${drop ? ";" : ":"}${String(ff).padStart(2, "0")}`;
}

/** Whole frames in a span, at the true rate. */
export function frames(seconds: number, fps: number): number {
  return Math.round(Math.max(0, seconds) * trueRate(fps));
}

/** A loudness or peak readout that never shows NaN: a missing value says why. */
export function levelText(value: number | null | undefined, unit: string, reason?: string): string {
  if (typeof value === "number" && Number.isFinite(value)) return `${value.toFixed(1)} ${unit}`;
  return reason ? `${unit} not measured: ${reason}` : `${unit} not measured`;
}

/** "Restore of v3: Restore of v1: First cut (tight)" reads as "First cut (tight) · restored". */
export function versionTitle(v: Pick<VersionRecord, "title">): string {
  const t = v.title || "";
  const stripped = t.replace(/^(?:Restore of v\d+:\s*)+/i, "");
  return stripped === t ? t : `${stripped || "Earlier version"} · restored`;
}

/** A skill-safe id from a style name: "My Bold Look" becomes "my-bold-look". */
export function styleSlug(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  return slug || "my-style";
}

/** Project names for the selector. Duplicate names get their creation date and time. */
export function projectLabels(projects: Pick<ProjectState, "id" | "name" | "createdAt">[]): Map<string, string> {
  const counts = new Map<string, number>();
  for (const p of projects) counts.set(p.name, (counts.get(p.name) ?? 0) + 1);
  const labels = new Map<string, string>();
  for (const p of projects) {
    if ((counts.get(p.name) ?? 0) < 2) {
      labels.set(p.id, p.name);
      continue;
    }
    const d = new Date(p.createdAt);
    const when = Number.isNaN(d.getTime())
      ? p.id.slice(-6)
      : d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    labels.set(p.id, `${p.name} · ${when}`);
  }
  return labels;
}

/** The newest useful line of an install log, such as "Downloading torch (78.1 MB)". */
export function installActivity(logs: string[]): string {
  for (let i = logs.length - 1; i >= 0; i--) {
    const line = logs[i].trim();
    const dl = /Downloading\s+(?:https?:\/\/\S+\/)?([A-Za-z0-9_.+-]+?)(?:-\d[\w.+-]*)?(?:\.whl|\.tar\.gz|\.zip)?\s*\(([^)]+)\)/.exec(line);
    if (dl) return `Downloading ${dl[1]} (${dl[2]})`;
    const col = /^Collecting\s+([A-Za-z0-9_.+-]+)/.exec(line);
    if (col) return `Collecting ${col[1]}`;
    if (/^Installing collected packages/i.test(line)) return "Installing packages";
    if (/^Successfully installed/i.test(line)) return "Installed";
    if (/^==> (Downloading|Pouring|Installing)/.test(line)) return line.replace(/^==>\s*/, "");
    if (line && !/^\s*[\d.]+\s*\/|━|\|/.test(line)) return line.length > 90 ? line.slice(0, 87) + "..." : line;
  }
  return "";
}

/** "1:05" from seconds. */
export function elapsed(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/**
 * Indexes of words the current cut removes: their midpoint falls in a removed range and no kept
 * range keeps enough of them to be heard (the same rule captions and exports use).
 */
export function removedWordIndexes(words: WordTiming[], ranges: CutRange[]): Set<number> {
  const removed = ranges.filter((r) => !r.kept).sort((a, b) => a.srcStart - b.srcStart);
  const kept = ranges.filter((r) => r.kept);
  const out = new Set<number>();
  let j = 0;
  words.forEach((w, i) => {
    const mid = (w.start + w.end) / 2;
    while (j < removed.length && removed[j].srcEnd <= mid) j++;
    const r = removed[j];
    if (r && r.srcStart <= mid && mid < r.srcEnd && !keptRangeForWord(kept, w)) out.add(i);
  });
  return out;
}

/** True when a word plays in the current cut (every word plays before the first cut). */
export function wordIsHeard(w: Pick<WordTiming, "start" | "end">, ranges: CutRange[]): boolean {
  if (!ranges.length) return true;
  return !!keptRangeForWord(ranges.filter((r) => r.kept), w);
}

/** Plain labels for template categories. */
export function categoryLabel(c: string): string {
  if (c.toLowerCase() === "ui") return "UI";
  return c.charAt(0).toUpperCase() + c.slice(1);
}

/**
 * The part of the frame a different output shape keeps, in percent of the source frame.
 * A 9:16 guide on 16:9 footage is a centred vertical window; a matching shape is the full frame.
 */
export function guideWindow(sourceW: number, sourceH: number, target: number): { left: number; top: number; width: number; height: number } {
  const src = sourceW > 0 && sourceH > 0 ? sourceW / sourceH : 16 / 9;
  if (Math.abs(src - target) < 0.01) return { left: 0, top: 0, width: 100, height: 100 };
  if (src > target) {
    const width = (target / src) * 100;
    return { left: (100 - width) / 2, top: 0, width, height: 100 };
  }
  const height = (src / target) * 100;
  return { left: 0, top: (100 - height) / 2, width: 100, height };
}

/** What each pacing level does, in the engine's own numbers. */
export const CUT_LEVEL_COPY: Record<CutLevel, string> = {
  tight: "Fast pace for shorts. Cuts every pause of 0.15 s or more and every breath between phrases, without clipping words.",
  balanced: "Natural pace for longer videos. Pauses under 0.3 s stay, longer ones become a short beat, most breaths go.",
  conservative: "Mistakes only. Keeps pauses under 1 s and every breath, and shortens longer silences to a short beat. " +
    "Only takes you call out, like \"cut cut\", are removed.",
};

/** The frame a note's marks belong on: where they were drawn, else where the note starts. */
export function markTime(n: Pick<FeedbackNote, "timestampSec" | "markedAtSec">): number {
  return typeof n.markedAtSec === "number" && Number.isFinite(n.markedAtSec) ? n.markedAtSec : n.timestampSec;
}
