import type { ParsedNote, ParsedNotes, ProjectState, VersionRecord } from "@vibe-edit/shared";

export { parseNotesFile, placeNote, findQuote, importSummary, type ParsedNote, type ParsedNotes, type Placement } from "@vibe-edit/shared";

/** The names a notes file may use for a version: its export name, its file name and its title. */
export function versionNames(p: Pick<ProjectState, "name">, v: Pick<VersionRecord, "id" | "videoPath" | "title">): string[] {
  return [`${p.name}-${v.id}.mp4`, v.videoPath.split(/[\\/]/).pop() ?? "", v.title].filter(Boolean);
}

/**
 * Split a notes file into the notes for the open cut and the notes for another cut, with the
 * warnings to show before any note is placed: a different file name, or a different length,
 * which would otherwise push notes to the last frame without a word.
 */
export function splitByCut(parsed: ParsedNotes, open: { names: string[]; label: string; durationSec: number }) {
  const names = new Set(open.names);
  const compared = !!parsed.compare?.name && names.has(parsed.compare.name) && !names.has(parsed.mediaName ?? "");
  const name = compared ? parsed.compare?.name : parsed.mediaName;
  const duration = compared ? parsed.compare?.durationSec : parsed.durationSec;
  const warnings: string[] = [];
  if (name && !names.has(name)) warnings.push(`These notes name ${name}. The open cut is ${open.label}.`);
  if (duration !== undefined && Math.abs(duration - open.durationSec) > 0.05) {
    warnings.push(`The notes cover ${duration}s. This cut lasts ${open.durationSec}s.`);
  }
  const mine: ParsedNote[] = [];
  const otherCut: ParsedNote[] = [];
  for (const n of parsed.notes) {
    // Notes written on the other side of a comparison keep their own clock: never place them here.
    if (compared ? n.sourceCut !== name : n.sourceCut && n.sourceCut !== parsed.mediaName) {
      otherCut.push({ ...n, sourceCut: n.sourceCut ?? parsed.mediaName });
    } else mine.push(n);
  }
  if (otherCut.length) {
    const cuts = [...new Set(otherCut.map((n) => n.sourceCut).filter(Boolean))];
    warnings.push(`${otherCut.length} for the other cut${cuts.length ? ` (${cuts.join(", ")})` : ""}, left out.`);
  }
  return { mine, otherCut, warnings };
}

/** The time a note's marks were drawn on, moved with the note when it was placed. */
export function markedAt(n: Pick<ParsedNote, "atSec" | "markedAtSec">, placedAtSec: number, durationSec: number): number | undefined {
  if (n.markedAtSec === undefined) return undefined;
  return Math.max(0, Math.min(durationSec, n.markedAtSec + placedAtSec - n.atSec));
}

/** One line for an edit that changes the active version while an older one is on screen. */
export function previewReason(shownId: string, activeId: string, what: string): string {
  return `Previewing ${shownId}. ${what} the active version ${activeId}. Go back to ${activeId} first.`;
}

export function levelsLock(shownId: string, activeId: string): string | undefined {
  return shownId === activeId ? undefined : `Previewing ${shownId}. Return to ${activeId} for Even levels.`;
}

/** Which version a dropped notes file attaches to, or why it cannot attach right now. */
export function dropTarget(
  p: Pick<ProjectState, "activeVersionId" | "versions">,
  previewingId: string | null,
): { versionId: string } | { reason: string } {
  const active = p.versions.find((v) => v.id === p.activeVersionId);
  if (!active) return { reason: "Make the first cut first. Notes attach to a version." };
  if (previewingId && previewingId !== active.id) return { reason: previewReason(previewingId, active.id, "Dropped notes go to") };
  return { versionId: active.id };
}
