---
name: vibe-edit-speed-waits
description: Speed through slow installs, builds, renders and loading screens in Vibe Edit while every spoken explanation stays at normal speed.
---

# Vibe Edit: Speed Through Waits

Tools that are not in the default MCP list are called through `vibe_call { name, arguments }`.

1. `vibe_call` with `vibe_detect_screen_activity { projectId, versionId: "source" }` lists idle spans of 2.5 s or more in source seconds (`staticWaitSpans`).
2. Read the words over each span with `vibe_get_transcript { projectId, scope: "all", startSec, endSec }`. Never speed through an explanation; cut around it instead.
3. A wait that shows progress: add a `speed` edit with `vibe_edit_add` (`srcStart`, `srcEnd`, `params: { speed: 6, audio: "mute" }`) and render the mix. A wait that adds nothing: cut it with `vibe_cut_span { projectId, srcStart, srcEnd, kept: false, snap: "words" }`.
4. One-off file: `vibe_call` with `vibe_speed_ramp { projectId, startSec, endSec, speed: 6 }` works in the active version's seconds. Its sound is muted unless `keepAudio: true`.
5. Cuts from step 3 are pending until rendered: run `vibe_apply_cut_feedback { projectId }` (or drop them with `vibe_call` and `vibe_reset_cuts`). A final render refuses to run while cut edits are pending. If the cut was locked, run `vibe_lock_cut_and_master` again.
6. Watch the result once: the action and its result are still readable, and no speech was sped up.

## Before you call it done

Run `vibe-edit-final-review`, lines 11 (picture) and 12 (length) at least, on the final file.
