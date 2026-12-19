---
name: vibe-edit-transitions
description: Choose a transition for a change of scene, time or subject between clips.
---

# Vibe Edit: Transitions

Tools that are not in the default MCP list are called through `vibe_call { name, arguments }`.

Use straight cuts for routine pacing. Reserve transitions for real shifts in chapter, scene or perspective: a `transition` edit on a mix (`vibe_edit_add`, at a cut join) or `vibe_apply_transition` between two files.

- `dissolve` (0.35-0.6s): passage of time or gentle narrative shift.
- `dip` (0.5-0.8s): chapter break or act boundary.
- `whip` / `zoom` (0.25-0.4s): energetic topic pivot or montage hit.
- `slide` / `push` / `wipe` (0.3-0.5s): card/screen transitions.
- `blur` (0.35-0.55s): dreamy or reflective cutaway.

For mix edits use `params.type`, with `dip_black` or `dip_white` for a dip. Reserve `blur` for the two-file tool.

Keep one transition style per video. Full-frame wipes are punctuation: about one a minute at most, never on back-to-back layout changes.

## Before you call it done

Run `vibe-edit-final-review`, lines 9 (motion) and 11 (no flash frames) at least, on the final file.
