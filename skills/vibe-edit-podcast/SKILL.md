---
name: vibe-edit-podcast
description: End-to-end single or multi-camera podcast and interview workflow in Vibe Edit.
---

# Vibe Edit: Podcast and Interview

Tools that are not in the default MCP list are called through `vibe_call { name, arguments }`.

1. **Sync cameras & mics**: call `vibe_sync_audio` between the primary recording and each secondary camera/mic to measure exact offset and clock drift.
2. **Match camera color**: measure every camera with `vibe_analyze_color` (`scopes: true`), then match secondary angles to Camera A using `vibe_match_color` and apply the generated `.cube` LUT.
3. **Switch angles**: run `vibe_multicam_switch` (`switchMinSec: 3.5`) for active-speaker cutting, and polish key conversational turns with J/L cuts (`vibe_split_edit`).
4. **Conversational pacing**: use `balanced` or `conservative` cut level so natural laughter, reactions, and thoughtful beats stay intact.
5. **Master loudness**: run `vibe_lock_cut_and_master` with `micProfile: "podcast"`. It masters once to -16 LUFS with a true peak at or below -1 dBTP, in mono. Pass `targetLufs` only when the user's platform asks for another level.
6. **Pull highlight clips**: follow `vibe-edit-clips` for vertical clips that stand on their own.

## Before you call it done

Run `vibe-edit-final-review` on the final file and report every line.
