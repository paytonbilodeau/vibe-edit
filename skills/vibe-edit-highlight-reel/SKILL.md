---
name: vibe-edit-highlight-reel
description: Cut an event recap or montage around changes in a music track.
---

# Vibe Edit: Highlight Reel and Recap

Tools that are not in the default MCP list are called through `vibe_call { name, arguments }`.

1. **Map the music**: run `vibe_detect_beats` on the soundtrack to estimate BPM, beat timestamps, downbeats, and energy peaks.
2. **Match color across shots**: analyze hero shots (`vibe_analyze_color`) and match secondary shots (`vibe_match_color`) for a cohesive look.
3. **Cut on the beat**: choose shot lengths that land on the beat, allowing for overlap. Between two prepared files, use transitions (`vibe_apply_transition`: `whip`, `zoom`, `dissolve`) and check the result against the beat map.
4. **Mix soundbites over music**: duck music under featured soundbites via `vibe_duck_music { projectId, musicPath, depthDb: -18, fadeDownSec: 0.3, fadeUpSec: 0.8, minGapSec: 2 }`.

## Before you call it done

Run `vibe-edit-final-review`, lines 9 (motion) and 10 (audio) at least, on the final file.
