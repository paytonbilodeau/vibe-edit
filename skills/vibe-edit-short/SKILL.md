---
name: vibe-edit-short
description: Edit a vertical 9:16 Reel, TikTok, or YouTube Short in Vibe Edit with tight articulation-safe pacing, eye-anchored vertical framing, and safe-zone verified captions.
---

# Vibe Edit — Make a Short (9:16)

1. **Tight word-safe cut**: run `vibe_run_first_cut` with `cutLevel: "tight"` (keeps articulation tails & stop-consonant releases intact while trimming dead air, breaths, retakes, and isolated fillers).
2. **Front-load the hook**: inspect opening 3 seconds with `vibe_contact_sheet` and ensure the first frame is bright, sharp, and mid-action (no blank lead-in).
3. **Master audio & color**: `vibe_lock_cut_and_master` with `broadcast` or the actual mic profile and clean Rec.709 / Look preset.
4. **Reframe to 9:16**: if filmed horizontally, run `vibe_reframe_punch_in` (`aspect: "9:16"`) anchored to the detected eye line (`vibe_detect_faces`).
5. **Safe-zone captions & music bed**: export SRT (`vibe_export_deliverable`), burn safe-zone captions (`vibe_burn_captions` with `safeZone: true`), and optionally duck a quiet music bed (`vibe_duck_music`, `musicGainDb: -22`).
6. **Verify**: inspect frames with `vibe_contact_sheet` and `vibe_run_qa` before exporting.
