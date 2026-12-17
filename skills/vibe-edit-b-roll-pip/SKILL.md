---
name: vibe-edit-b-roll-pip
description: Composite B-roll, screen demos, and picture-in-picture speaker insets in Vibe Edit without blocking key on-screen content.
---

# Vibe Edit: B-Roll and Picture in Picture

Tools that are not in the default MCP list are called through `vibe_call { name, arguments }`.

1. **Audit what the screen shows**: run `vibe_contact_sheet` or `vibe_detect_screen_activity` on your B-roll or screen capture so you know which corners hold important labels or faces.
2. **Choose layout**: on a mix, an `overlay` edit with `vibe_edit_add` (`params: { path, mode: "pip", position: "corner_br" }`, or `mode: "full"` with `speakerInset: true` to keep the speaker in a corner). For a one-off file, `vibe_compose_pip` with `layout` `corner_br`, `corner_bl`, `corner_tr`, `corner_tl`, `split_lr` (16:9) or `split_tb` (9:16).
3. **Verify clearance**: extract a frame (`vibe_extract_frame`) during the composite. The inset covers no text, no face and no part of the action, and on 9:16 it stays inside the safe zone.

## Before you call it done

Run `vibe-edit-final-review`, lines 8 (framing) and 9 (graphics) at least, on the final file.
