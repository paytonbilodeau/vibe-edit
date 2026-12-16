---
name: vibe-edit-split-edits
description: Create natural J-cuts and L-cuts between dialogue, interviews, and B-roll in Vibe Edit.
---

# Vibe Edit — Split Edits (J & L Cuts)

- **J-cut (`mode: "j_cut"`)**: incoming speaker's audio starts `0.3-0.8s` before the picture cuts to them (draws attention smoothly into the new angle).
- **L-cut (`mode: "l_cut"`)**: outgoing speaker's audio finishes over the incoming reaction shot or B-roll (`0.4-1.0s`).
Call `vibe_split_edit` with the two clips, `mode`, and `offsetSec`, then check the join with `vibe_sound_picture`.
