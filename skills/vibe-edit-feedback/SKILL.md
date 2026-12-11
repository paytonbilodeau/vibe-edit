---
name: vibe-edit-feedback
description: Process timestamped video review notes, circled frame annotations, and Bike Method rules from Vibe Edit Studio or the Vibe Edit Feedback Claude Artifact into deterministic single-pass revisions and permanent editing rules.
---

# Vibe Edit — Timestamped Feedback & Learning Pass Skill

Use this skill whenever the user pastes a **Video Revision Brief** from the **Vibe Edit Feedback** Claude Artifact or queues notes inside Vibe Edit Studio (Tab 2 or Tab 3).

## Execution Protocol

1. **Parse Every Note Precisely**
   For each numbered feedback item, extract:
   - Exact timestamp or range (`MM:SS.d`) and optional spoken quote.
   - Category (`cut`, `pacing`, `audio`, `color`, `motion`, `caption`, `style`, `other`).
   - Normalized screen coordinates `[0..1]` (`circle`, `box`, `arrow`, `pin`, `freehand`) and any attached annotated frame PNG.
   - Whether `promotedToRule` / Bike Method fields are present.

2. **Separate Cut Changes From Motion Changes**
   - If notes request restoring a trimmed breath, removing a mistake, or tightening a pause, apply them cleanly to the cut list (`cutRanges`) and re-render via **single-pass FFmpeg** (never concatenate already-encoded segments in multiple passes).
   - If notes target a motion graphic or caption overlay, isolate and patch only the affected beat(s) (`beatId`) and re-composite only the changed slice(s) instead of re-rendering the entire video from scratch.

3. **Verify Before Handing Back**
   - Capture an updated still frame at every timestamp mentioned in the feedback brief.
   - Confirm each circled defect is visually resolved and no regression (flash frame, caption clip, audio jump) was introduced.
   - Create a new immutable version (`vN`) and mark resolved notes with `resolvedInVersion`.

4. **Run the Bike Method Learning Pass**
   For every note marked as a permanent rule:
   - Record:
     - **Date**: `YYYY-MM-DD`
     - **Observed Failure**: What broke in the render.
     - **Viewer Impact**: Why it hurt watchability or clarity.
     - **Invariant Rule**: One concrete, testable rule to prevent recurrence.
   - Append to `.vibe-edit/rules.md` (or the user's style `SKILL.md`) without deleting previous dated rules unless explicitly superseded.
