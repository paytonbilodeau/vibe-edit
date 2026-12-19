---
name: vibe-edit-split-edits
description: Join two clips so the next voice starts early or the previous voice carries over.
---

# Vibe Edit: Split Edits (J and L Cuts)

Tools that are not in the default MCP list are called through `vibe_call { name, arguments }`.

- **J-cut (`mode: "j_cut"`)**: incoming speaker's audio starts `0.3-0.8s` before the picture cuts to them (draws attention smoothly into the new angle).
- **L-cut (`mode: "l_cut"`)**: outgoing speaker's audio finishes over the incoming reaction shot or B-roll (`0.4-1.0s`).

Call `vibe_split_edit { projectId, secondClipPath, mode, offsetSec }`, then wait with `vibe_job { action: "wait", jobId }`. Check the separate export by opening its path as a new project with `vibe_create_project`. Use `vibe_sound_picture` and, if supported, `vibe_hear` on that source. Otherwise ask the creator to check the join on the returned MP4.

## Before you call it done

Run `vibe-edit-final-review`, lines 1 (joins) and 11 (sound and picture in sync) at least, on the final file.
