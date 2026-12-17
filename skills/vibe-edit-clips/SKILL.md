---
name: vibe-edit-clips
description: Pull standalone vertical clips from a finished long video in Vibe Edit without touching the main edit. Each clip answers one question, opens on its hook, ends on its point, and keeps captions in the 9:16 safe zone.
---

# Vibe Edit: Clips From a Long Video

Use this when the user wants several shorts from a video that is already edited. Tools that are not in the default MCP list are called through `vibe_call { name, arguments }`.

## Pick the moments

Each clip must stand on its own:

- It answers one question fully, with no "as I said earlier" or "in this video".
- It opens on its hook: the first frame carries the first word, with no lead-in fragment.
- It ends on the word that completes the point, then an action for the viewer or a clean end.
- Start and end on clean speech edges, never inside a word.

Read the kept text with `vibe_get_transcript { projectId }` and `vibe_call` with `vibe_find_hooks { projectId }` for strong standalone lines.

## Two routes

### Quick: automatic clips

`vibe_call` with `vibe_extract_clips { projectId, count: 3, minSec: 15, maxSec: 60, aspect: "9:16" }` picks standalone moments, frames each on the face and writes matching caption files to the project's exports folder. `burnSubs: true` burns the captions in. The main edit does not change. Check each clip against the list above and drop the ones that do not stand alone.

### Full: one short per moment

For clips that need tight cuts, one-line captions, punch-ins and music, make each one with the `vibe-edit-short` skill in its own project from the same recording, so the long video's cut stays as it is.

## Check every clip

- Captions: one line of 1 to 4 words, centered, never touching the platform controls (top band, bottom band and the right-hand buttons). Picture may run under the controls; text may not.
- Loudness: -16 LUFS integrated within 1 LU and a true peak at or below -1 dBTP on each file. `vibe-edit qa <file>` checks a file in a terminal.
- No flash frame at the start or end.

## Before you call it done

Run `vibe-edit-final-review` on each clip. Lines 4 (opening), 5 (ending), 6 (captions) and 7 (safe zones) need the most care.
