---
name: vibe-edit-split-edits
description: Create natural J-cuts and L-cuts between dialogue, interviews, and B-roll in Vibe Edit.
---

# Vibe Edit: Split Edits (J and L Cuts)

Tools that are not in the default MCP list are called through `vibe_call { name, arguments }`.

- **J-cut (`mode: "j_cut"`)**: incoming speaker's audio starts `0.3-0.8s` before the picture cuts to them (draws attention smoothly into the new angle).
- **L-cut (`mode: "l_cut"`)**: outgoing speaker's audio finishes over the incoming reaction shot or B-roll (`0.4-1.0s`).

Call `vibe_split_edit { projectId, secondClipPath, mode, offsetSec }`, then check the join with `vibe_sound_picture { projectId, atSec }`.

## Before you call it done

Run `vibe-edit-final-review`, lines 1 (joins) and 11 (sound and picture in sync) at least, on the final file.
