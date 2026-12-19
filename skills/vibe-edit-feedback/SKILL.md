---
name: vibe-edit-feedback
description: Apply review notes to a cut or mix and verify each correction before resolving it.
---

# Vibe Edit: Apply Review Notes

Use this when the user hands back notes: a vibe-note JSON file from [Vibe Feedback](https://github.com/paytonbilodeau/vibe-feedback), notes left in the Studio, or a pasted list. Any AI can build the review page from that repository. Tools that are not in the default MCP list are called through `vibe_call { name, arguments }`.

## 1. Bring the notes in

- **A vibe-note file:** `vibe_import_feedback { projectId, path }` (or `document` with the JSON itself). Each note lands on the active cut at its time when the notes match this cut. After a recut, or when its time falls past the end, it follows the words it quotes. Read the reply: `placed`, `byQuote`, `outOfRange`, `skipped` and `warnings`. A warning that the notes name another cut or another length means the reviewer watched a different version; say so before you change anything.
- **Studio notes:** `vibe_call` with `vibe_list_notes { projectId, unresolvedOnly: true }`.
- **A pasted list:** add each note with `vibe_call` and `vibe_add_note { projectId, timestampSec, text, category }` so it can be resolved later.
- To send notes back out: `vibe_call` with `vibe_export_notes { projectId }` returns the same format (see step 5).

## 2. Read every note

For each note, write down:

- The time or range and any spoken quote. Keep the reviewed file name in `media.name`. For a 9:16 mix, that name identifies the render. Use the marked time even when the quote describes words before a pause. After a recut, check where the words moved.
- The kind of change: `cut`, `pacing`, `audio`, `color`, `motion`, `caption`, `style` or `other`.
- Any drawing on the frame (box, circle, arrow, pin or freehand, in 0 to 1 coordinates). Look at that frame with `vibe_call` and `vibe_extract_frame { projectId, atSec }` before you change it.
- Whether the note says it should always apply.

If a note is unclear, ask one question instead of guessing.

## 3. Apply each kind with its tool

| Note asks for | Tool |
| --- | --- |
| Cut or restore words | `vibe_cut_words { projectId, phrase }`, `keep: true` to restore |
| Cut or restore a span | `vibe_cut_span { projectId, srcStart, srcEnd, kept, snap: "words" }` |
| A different take | `vibe_select_take { projectId, groupId, takeIndex }` |
| Tighter pauses in one part | `vibe_call` with `vibe_tighten_range { projectId, startSec, endSec }` |
| A word or caption spelled wrong | `vibe_call` with `vibe_fix_transcript` |
| Caption, zoom, music, title or graphic | `vibe_edit_add`, or change an edit with `vibe_call` and `vibe_edit_update` |
| Level or noise | `vibe-edit-audio-cleanup` skill (only before the master, or by locking again) |
| Colour | `vibe_call` with `vibe_apply_grade` or `vibe_match_color` |

Notes use output time; cut tools use source time. For dialogue use `vibe_map_time { projectId, cutSec }` before edits. A mix with speed changes or moved clips needs its own timing check. Preview multiple removals with `vibe_cut_batch { projectId, cuts, dryRun: true }` and verify every join before saving with `dryRun: false`. Or pass `timeBase: "output"` to `vibe_edit_add`.

Change only what the notes ask for. Never drop spoken words the user asked to keep.

## 4. Render once

- Cut changes: `vibe_apply_cut_feedback { projectId }` renders every pending cut edit as one new version. Leave out `noteIds`: with note ids it hands the notes to the AI app set up in the Studio instead of using the edits you made.
- Mix changes: `vibe_render_plan { projectId, mixId, mode: "preview" }`, and `mode: "final"` when approved.
- **A cut note ends the lock.** If the cut was locked, applying any cut change (words, a span, a take, tighter pauses) makes a new version that is not locked. Run `vibe_lock_cut_and_master { projectId, micProfile }` again once the user approves the new cut, before any final mix render or export. Without it the final uses the unmastered cut.

## 5. Check every noted moment

- Look again at each noted time on the new version (`vibe_call` with `vibe_extract_frame` or `vibe_sound_picture`; pass `mixId` to look at the latest render of a mix). If your AI app cannot show images, ask the creator to check the marked review MP4 before resolving the note. Confirm the change is there and nothing new broke near it: no clipped word, no flash frame, no caption moved into the face.
- `vibe_review_cut { projectId }` after any cut change.
- Resolve only notes whose changes you verified: `vibe_call` with `vibe_resolve_note { projectId, noteId }`. Tell the user which notes you changed, which you could not, and why.
- Export the notes after applying them: `vibe_call` with `vibe_export_notes { projectId }` returns every note with its resolution, placed on the active cut, in the same vibe-note format. Give that file to the user for the reviewer, so they can check each change at the right moment.

## 6. Save lasting rules

For a note the user says should always apply, `vibe_call` with `vibe_promote_rule { projectId, noteId, rule }`. Write the rule as one testable sentence after what failed and why it hurt. Saved rules come back in `vibe_get_project { projectId, include: ["rules"] }` and apply to every later edit. Never delete an older rule unless the user replaces it.

## Before you call it done

Run `vibe-edit-final-review` on the new version. For a mix, make the review copy with `vibe_export_deliverable { projectId, format: "mp4", mixId, preset: "review" }` after the full final render. Omit `mixId` for the main cut.
