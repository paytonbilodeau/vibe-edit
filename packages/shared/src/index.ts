export * from "./types.js";
export * from "./notesImport.js";

import type { ProjectState, FeedbackNote } from "./types.js";

/** Version restores assign a new ID to the same media. Other edits have their own clock. */
export function notesForVersion(p: ProjectState, id = p.activeVersionId, tab?: FeedbackNote["tab"]): FeedbackNote[] {
  const media = p.versions.find(v => v.id === id)?.sha256;
  const matching = new Set(p.versions.filter(v => v.id === id || (media && v.sha256 === media)).map(v => v.id));
  return p.notes.filter(n => !n.resolvedInVersion && matching.has(n.versionId) && (!tab || tab === n.tab));
}
