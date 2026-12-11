---
name: vibe-edit-captions
description: Generate accurate, readable SRT and WebVTT caption tracks or burned-in styled captions aligned to retained speech with strict 16:9 and 9:16 safe-zone margins.
---

# Vibe Edit — Captions Skill (`/add-captions`)

Use this skill when the user asks to generate, restyle, or burn captions onto a locked cut.

## Rules
1. **Export clean editable sidecar tracks first**:
   - Call `vibe_export_deliverable` with `format: "srt"` or `format: "vtt"` so captions stay editable in YouTube Studio, DaVinci Resolve, Final Cut Pro, or Premiere Pro.
2. **Readable phrasing**:
   - Limit each cue to `4–6` words (`<= 2.5s` duration) and break naturally on punctuation or clause pauses.
   - Never leave orphan single words alone on screen unless intentional for emphasis.
3. **Strict safe-zone placement**:
   - `16:9`: centered horizontally, baseline at `88%` frame height with generous subtle dark backdrop pill or clean shadow.
   - `9:16`: keep ALL caption text above the bottom `20%` (clears TikTok/Reels/Shorts UI descriptions) and clear of the right `14%` action rail.
4. **Match active StyleTokens**:
   - Read the project's active style (`palette.ink`, `palette.accent`, `fonts.display`) before burning styled captions.
   - Run `python3 -m engine.qa_checks` with the caption layout boxes to confirm zero safe-zone violations.
