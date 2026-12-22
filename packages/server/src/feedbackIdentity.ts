import { createHash } from "node:crypto";
import path from "node:path";
import type { FeedbackNote, ParsedNote, ParsedNotes, ProjectState } from "@vibe-edit/shared";
import { safeJoinReal } from "./media.js";
import { sha256File, type ProjectStore } from "./store.js";

// JSON object order (including inside a proposed rule) carries no meaning. Array order does.
function digest(fields: unknown[]) {
  const json = JSON.stringify(fields, (_, value) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  return createHash("sha256").update(json).digest("hex");
}

function details(n: ParsedNote | FeedbackNote) {
  // File-local ids can collide or change when an older export is reordered. Compare the review itself.
  const time = "timestampSec" in n ? [n.timestampSec, n.endTimestampSec, n.spokenQuote] : [n.atSec, n.endSec, n.quote];
  return [time, n.markedAtSec, n.frame, n.sourceCut, n.variant, n.author, n.category, n.text, n.rule,
    n.marks.map(m => [m.kind, m.color, m.points])];
}

function picture(ref?: string) {
  if (!ref?.startsWith("data:")) return ref;
  const comma = ref.indexOf(",");
  return [ref.slice(0, comma), createHash("sha256").update(ref.slice(comma + 1), "base64").digest("hex")];
}

/** Identify the review as received, before a recut, local edits or resolution can change it. */
export function feedbackKey(file: ParsedNotes, note: ParsedNote) {
  const media = { ...file.media, kind: "video", name: file.mediaName, durationSec: file.durationSec };
  return digest([media, file.compare, details(note), picture(note.frameImage)]);
}

/** Older projects kept the placed note and its picture, but no original key. Only match observable imports. */
export function previousImports(store: ProjectStore, project: ProjectState) {
  const older = new Map<string, FeedbackNote[]>();
  for (const n of project.notes) {
    if (n.importKey || "localSource" in n || n.versionId === "source" || n.versionId === "v0") continue;
    if (!n.reviewedMedia && n.frame === undefined && !n.compare && !n.frameImage) continue;
    const key = digest([n.reviewedMedia, n.compare, details(n)]);
    const group = older.get(key) ?? [];
    group.push(n);
    older.set(key, group);
  }
  return async (raw: ParsedNote, placed: FeedbackNote, originalFrame?: number) => {
    if (!older.size) return false;
    const atPlacement = digest([placed.reviewedMedia, placed.compare, details(placed)]);
    const atReview = digest([placed.reviewedMedia, placed.compare, details({ ...raw, frame: originalFrame })]);
    let matched = false;
    for (const key of new Set([atPlacement, atReview])) {
      for (const old of older.get(key) ?? []) {
        if (old.importKey || (old.versionId !== placed.versionId && key !== atReview)) continue;
        if (old.annotatedFramePath) {
          const image = picture(raw.frameImage);
          if (!Array.isArray(image)) continue;
          const name = encodeURIComponent(path.basename(old.annotatedFramePath));
          const file = await safeJoinReal(store.dir(project.id), `annotations/${name}`);
          if (!file || image[0] !== `data:image/${path.extname(file).slice(1)};base64` ||
              image[1] !== await sha256File(file).catch(() => null)) continue;
        } else if (old.frameImage !== raw.frameImage) continue;
        old.importKey = placed.importKey;
        matched = true;
      }
    }
    return matched;
  };
}
