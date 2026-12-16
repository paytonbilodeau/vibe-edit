---
name: vibe-edit-speed-waits
description: Speed through slow installs, builds, renders, and loading screens in Vibe Edit while keeping narration at normal speed.
---

# Vibe Edit — Speed Through Waits

1. Run `vibe_detect_screen_activity` to identify `staticWaitSpans` (`>= 2.5s` without screen changes).
2. Confirm no important spoken explanation happens inside that span via `vibe_get_transcript`.
3. Call `vibe_speed_ramp` (`startSec`, `endSec`, `speed: 5.0`, `muteFast: true`) to breeze through the wait while keeping A/V locked in sync.
