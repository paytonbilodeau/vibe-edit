---
name: vibe-edit-b-roll-pip
description: Composite B-roll, screen demos, and picture-in-picture speaker insets in Vibe Edit without blocking key on-screen content.
---

# Vibe Edit — B-Roll & Picture-in-Picture

1. **Audit what the screen shows**: run `vibe_contact_sheet` or `vibe_detect_screen_activity` on your B-roll or screen capture so you know which corners hold important labels or faces.
2. **Choose layout**: use `vibe_compose_pip` with `corner_br`, `corner_bl`, `corner_tr`, `corner_tl`, `split_lr` (16:9), or `split_tb` (9:16).
3. **Verify clearance**: extract a frame (`vibe_extract_frame`) during the composite to verify zero text or graphic overlap.
