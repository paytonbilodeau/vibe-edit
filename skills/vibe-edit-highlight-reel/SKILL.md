---
name: vibe-edit-highlight-reel
description: Build a beat-synced highlight reel or montage in Vibe Edit using automatic beat detection, transitions, and color matching.
---

# Vibe Edit — Highlight Reel & Recap

1. **Map the music**: run `vibe_detect_beats` on the soundtrack to get exact BPM, beat timestamps, downbeats, and energy peaks.
2. **Match color across shots**: analyze hero shots (`vibe_analyze_color`) and match secondary shots (`vibe_match_color`) for a cohesive look.
3. **Cut on the beat**: align clip durations and transitions (`vibe_apply_transition`: `whip`, `zoom`, `dissolve`) directly to beat/downbeat timestamps.
4. **Mix soundbites over music**: duck music under featured soundbites via `vibe_duck_music` (`depthDb: -16`, `fadeDown: 0.25`, `fadeUp: 0.6`).
