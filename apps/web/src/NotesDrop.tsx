import { useEffect, useState } from "react";
import { FileJson, X } from "lucide-react";
import type { ProjectState, VersionRecord } from "@vibe-edit/shared";
import { api, useStudio } from "./studio";
import { recordTime } from "./timeline";
import { dropTarget, importSummary, markedAt, parseNotesFile, placeNote, splitByCut, versionNames } from "./notesImport";

/** Re-encode any frame picture as PNG, the only kind the notes route stores. */
async function asPng(dataUrl: string): Promise<string | undefined> {
  if (dataUrl.startsWith("data:image/png;")) return dataUrl;
  try {
    const img = new Image();
    img.src = dataUrl;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    canvas.getContext("2d")!.drawImage(img, 0, 0);
    return canvas.toDataURL("image/png");
  } catch {
    return undefined;
  }
}

const removedAt = (srcSec: number, version: VersionRecord) =>
  (version.cutMap?.removedSpans || []).some((c) => srcSec >= c.atOriginalSec && srcSec < c.atOriginalSec + c.removedSec);

/**
 * Drop a notes file (.json, vibe-note format) anywhere on the Studio to add its notes to the
 * active version. The service import route does the placing; when it is missing, the Studio
 * places each note itself, with the same name, length and other-cut checks, and posts it as a
 * normal note. While an older version is previewed, a drop is refused with the reason.
 */
export function NotesDrop() {
  const { project: p, endpoint, merge, run, previewingId } = useStudio();
  const [over, setOver] = useState(false);
  const [message, setMessage] = useState("");
  const target = p ? dropTarget(p, previewingId) : null;
  const blocked = target && "reason" in target ? target.reason : "";

  async function importFile(file: File) {
    setMessage("");
    if (!p) throw new Error("Open a project first, then drop the notes file on it.");
    if (blocked) {
      setMessage(blocked);
      return;
    }
    const version = p.versions.find((v) => v.id === p.activeVersionId);
    if (!version) throw new Error("Make the first cut first. Notes attach to a version.");
    let doc: unknown;
    try {
      doc = JSON.parse(await file.text());
    } catch {
      throw new Error("This file is not valid JSON. Export the notes again and drop the new file.");
    }
    try {
      const res = await api<{ project?: ProjectState; summary?: string; message?: string; added?: number; imported?: number }>(
        endpoint("notes/import"),
        "POST",
        doc,
      );
      if (res.project) merge(res.project);
      else merge((await api<{ project: ProjectState }>("projects/" + encodeURIComponent(p.id))).project);
      setMessage(res.summary || res.message || `Imported ${res.added ?? res.imported ?? 0} notes.`);
      return;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!/returned 40[45]\b/.test(msg)) throw e;
    }
    const parsed = parseNotesFile(doc);
    const counts = { added: 0, byQuote: 0, outOfRange: 0, skipped: parsed.skipped, resolved: parsed.resolved };
    // Name and length are checked before placing, so a note from another cut is never clamped here.
    const { mine, warnings } = splitByCut(parsed, { names: versionNames(p, version), label: version.id, durationSec: version.durationSec });
    for (const note of mine) {
      const place = placeNote(note, {
        words: p.words,
        durationSec: version.durationSec,
        toOutput: (src) => recordTime(src, version),
        isKept: (src) => !removedAt(src, version),
      });
      const png = note.frameImage ? await asPng(note.frameImage) : undefined;
      const marked = markedAt(note, place.atSec, version.durationSec);
      await api(endpoint("notes"), "POST", {
        versionId: version.id,
        tab: p.cutLocked ? "motion" : "review",
        timestampSec: place.atSec,
        ...(place.endSec !== undefined && place.endSec > place.atSec ? { endTimestampSec: place.endSec } : {}),
        ...(note.quote ? { spokenQuote: note.quote } : {}),
        text: note.text,
        category: note.category,
        marks: note.marks,
        ...(marked !== undefined ? { markedAtSec: marked } : {}),
        ...(note.sourceCut ? { sourceCut: note.sourceCut } : {}),
        ...(png ? { annotatedPngDataUrl: png } : {}),
      });
      counts.added++;
      if (place.how === "quote") counts.byQuote++;
      if (place.how === "out_of_range") counts.outOfRange++;
    }
    merge((await api<{ project: ProjectState }>("projects/" + encodeURIComponent(p.id))).project);
    setMessage([...warnings, importSummary(counts)].join(" "));
  }

  useEffect(() => {
    const isFileDrag = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].includes("Files");
    const looksJson = (e: DragEvent) =>
      [...(e.dataTransfer?.items ?? [])].some((i) => i.kind === "file" && i.type === "application/json");
    const modalOpen = () => !!document.querySelector("dialog[open]");
    let leaveTimer: ReturnType<typeof setTimeout>;
    const onOver = (e: DragEvent) => {
      if (!isFileDrag(e) || modalOpen()) return;
      // Keep the window from opening a dropped file in place of the Studio.
      e.preventDefault();
      clearTimeout(leaveTimer);
      if (looksJson(e)) setOver(true);
    };
    const onLeave = () => {
      leaveTimer = setTimeout(() => setOver(false), 80);
    };
    const onDrop = (e: DragEvent) => {
      setOver(false);
      if (!isFileDrag(e) || modalOpen()) return;
      e.preventDefault();
      const file = [...(e.dataTransfer?.files ?? [])].find((f) => /\.json$/i.test(f.name));
      if (file) void run(() => importFile(file));
    };
    window.addEventListener("dragover", onOver);
    window.addEventListener("dragleave", onLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      clearTimeout(leaveTimer);
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("dragleave", onLeave);
      window.removeEventListener("drop", onDrop);
    };
  });

  return (
    <>
      {over && (
        <div className="notes-drop" aria-hidden>
          <FileJson size={28} />
          <strong>{!p ? "Open a project to import notes" : blocked ? "Notes cannot be dropped now" : "Drop to import notes"}</strong>
          <span>{blocked || "Notes land on the active version, at the words they were written on."}</span>
        </div>
      )}
      {message && (
        <div className="notice" role="status">
          {message}
          <button aria-label="Dismiss" onClick={() => setMessage("")}>
            <X size={14} />
          </button>
        </div>
      )}
    </>
  );
}
