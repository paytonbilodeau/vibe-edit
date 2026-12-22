import { promises as fs } from "node:fs";
import path from "node:path";
import type { ProjectState } from "@vibe-edit/shared";
import { z } from "zod";
import { context, localNote, normalized, type Context, type LocalNote, type PreferenceProject } from "./preferences.js";
import type { ProjectStore } from "./store.js";

// Evidence stays beside the project, including when the library moves. No scans of media or transcripts.
const evidence = z.object({
  noteId: z.string(), before: z.string(), after: z.string(), category: z.string(), text: z.string(),
  explicit: z.boolean(), checked: z.boolean(),
});
const recap = z.object({
  versionId: z.string(), clientId: z.string().optional(), channelId: z.string().optional(),
  format: z.string().optional(), styleId: z.string().optional(), reviewedAt: z.string(),
  finished: z.boolean(), approved: z.boolean(), openNotes: z.number(), resolvedNotes: z.number(),
  keptEdits: z.number(), rejectedEdits: z.number(), evidence: z.array(evidence),
});
type Recap = z.infer<typeof recap>;
const reviews = z.object({ version: z.literal(1), reviews: z.array(recap) });
const filename = "learning.json";

async function read(store: ProjectStore, id: string): Promise<Recap[]> {
  try {
    const data = await fs.readFile(path.join(store.dir(id), filename), "utf8");
    return reviews.parse(JSON.parse(data)).reviews;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error("Cannot read learning.json. Restore it from backup to resume learning.");
  }
}

function sameContext(a: Context, b: Context) {
  return a.clientId === b.clientId && a.styleId === b.styleId && a.format === b.format && a.channelId === b.channelId;
}

/** Called under the project's write lock. A removed or promoted correction must not return as a suggestion. */
export async function discardEvidence(store: ProjectStore, id: string, noteId: string) {
  // Unreadable recaps are already excluded from suggestions. Preserve them for recovery.
  const list = await read(store, id).catch(() => []);
  if (!list.some(r => r.evidence.some(e => e.noteId === noteId))) return;
  for (const r of list) r.evidence = r.evidence.filter(e => e.noteId !== noteId);
  await store.writeSide(id, filename, { version: 1, reviews: list });
}

function evidenceFor(p: ProjectState, versionId: string) {
  const versions = new Set(["source", "v0"]);
  let cursor = p.versions.find(v => v.id === versionId);
  while (cursor && !versions.has(cursor.id)) {
    versions.add(cursor.id);
    const parent = cursor.parentId;
    cursor = p.versions.find(v => v.id === parent);
  }
  const c = context(p);
  const items: Recap["evidence"] = [];
  for (const n of p.notes as LocalNote[]) {
    if (!n.resolvedInVersion || !versions.has(n.resolvedInVersion) || n.oneOff || n.promotedToRule ||
        !n.localSource || !localNote(n, c) || !sameContext(n.localSource, c)) continue;
    const invariant = n.bikeMethod?.invariantRule.trim();
    const text = (invariant || n.text).replace(/\s+/g, " ").trim();
    if (!text || text.length > 500) continue;
    items.push({ noteId: n.id, before: n.versionId, after: n.resolvedInVersion, category: n.category, text,
      explicit: !!invariant || /\b(always|never|every time|from now on)\b/i.test(text),
      checked: n.checkedInVersion === n.resolvedInVersion });
  }
  return items;
}

type ReviewEvent = "finished" | "approved" | "resolved";

async function record(store: ProjectStore, id: string, versionId: string, event: ReviewEvent) {
  return store.withProjectLock(id, async p => {
    if ((p.activeVersionId ?? "source") !== versionId || p.cutsPending) {
      if (event === "approved") throw new Error("Review the current version before approving it.");
      return { status: "skipped" as const, versionId, warning: "The active edit changed before review." };
    }
    const list = await read(store, id);
    const c = context(p);
    const prior = list.find(r => r.versionId === versionId && sameContext(c, r));
    const edits = p.mixes?.flatMap(m => m.plan.edits) ?? [];
    const resolvedNotes = p.notes.filter(n => n.resolvedInVersion).length;
    const next = recap.parse({
      versionId, ...c, reviewedAt: prior?.reviewedAt ?? new Date().toISOString(),
      finished: event === "finished" || !!prior?.finished, approved: event === "approved" || !!prior?.approved,
      openNotes: p.notes.length - resolvedNotes, resolvedNotes,
      keptEdits: edits.filter(e => e.status === "kept").length, rejectedEdits: edits.filter(e => e.status === "rejected").length,
      evidence: evidenceFor(p, versionId),
    });
    const summary = { versionId, approved: next.approved, openNotes: next.openNotes, resolvedNotes,
      keptEdits: next.keptEdits, rejectedEdits: next.rejectedEdits, observations: next.evidence.length };
    // Compare the serialized shape so optional context fields round-trip without creating another review.
    if (JSON.stringify(prior) === JSON.stringify(next)) return { status: "unchanged" as const, ...summary };
    next.reviewedAt = new Date().toISOString();
    await store.writeSide(id, filename, { version: 1, reviews: [next, ...list.filter(r => r !== prior)].slice(0, 50) });
    return { status: "recorded" as const, ...summary };
  });
}

/** Post-export review is best effort. A completed render is never proof of creator approval. */
export async function recordEditReview(store: ProjectStore, id: string, versionId: string, event: "finished" | "resolved" = "finished") {
  try { return await record(store, id, versionId, event); }
  catch {
    return { status: "failed" as const, versionId, warning: "Could not save this review. Check the project's learning.json." };
  }
}

export async function approveReview(store: ProjectStore, id: string, versionId: string) {
  return record(store, id, versionId, "approved");
}

/** Only a requested learning read looks across projects. Unrelated scopes never enter the response. */
export async function learningReview(store: ProjectStore, p: PreferenceProject) {
  const c = context(p);
  const groups = new Map<string, Map<string, Recap["evidence"][number] & { projectId: string }>>();
  const known = new Set(p.rules.map(r => normalized(r.rule)));
  let latest;
  let warning = p.preferenceWarning;
  const dirs = await fs.readdir(store.paths.projectsDir, { withFileTypes: true });
  for (const dir of dirs) {
    if (!dir.isDirectory() || !/^[\w-]+$/.test(dir.name)) continue;
    let list;
    try { list = await read(store, dir.name); }
    catch {
      if (dir.name === p.id) warning = "Cannot read this project's learning.json.";
      continue;
    }
    for (const r of list) {
      if (!sameContext(c, r)) continue;
      if (dir.name === p.id && r.versionId === (p.activeVersionId ?? "source")) {
        const { evidence, ...summary } = r;
        latest = summary;
      }
      for (const e of r.evidence) {
        if (!e.checked && !r.approved && !r.finished) continue;
        const key = normalized(e.text);
        if (known.has(key)) continue;
        const group = groups.get(key) ?? new Map();
        // Re-exporting the same fix, even in a different version, is one observation.
        const source = dir.name + "/" + e.noteId;
        if (!group.has(source)) group.set(source, { ...e, projectId: dir.name });
        groups.set(key, group);
      }
    }
  }
  const suggestions = [];
  for (const group of groups.values()) {
    const examples = [...group.values()];
    const e = examples.find(item => item.projectId === p.id) ?? examples[0];
    if (examples.length < 2 && !examples.some(item => item.explicit)) continue;
    suggestions.push({ rule: e.text, scope: c.styleId ? "style" : c.channelId ? "channel" : "format",
      observations: group.size, reason: group.size > 1 ? "repeated correction" : "standing language",
      sourceProjectId: e.projectId, sourceNoteId: e.noteId, before: e.before, after: e.after, category: e.category });
  }
  return { context: c, latest, suggestions: suggestions.sort((a, b) => b.observations - a.observations).slice(0, 5),
    requiresConfirmation: true, inactiveRules: p.inactiveRules ?? [], warning };
}
