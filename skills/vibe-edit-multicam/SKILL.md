---
name: vibe-edit-multicam
description: Sync multiple cameras and external microphones by audio and cut between active angles in Vibe Edit.
---

# Vibe Edit — Multi-Camera Editing

1. **Measure sync**: run `vibe_sync_audio` on each secondary camera/mic against Camera A to inspect offset and clock drift (`driftMsPerMinute`).
2. **Color match angles**: run `vibe_match_color` from Camera B/C to Camera A so skin tones and exposure stay seamless across angle switches.
3. **Auto-switch angles**: run `vibe_multicam_switch` (`switchMinSec: 3.0`, `autoSync: true`) to produce an angle-switched cut over the cleanest master audio track.
4. **Polish**: inspect angle changes with `vibe_contact_sheet` and smooth key reactions with `vibe_split_edit`.
