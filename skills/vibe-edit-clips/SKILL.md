---
name: vibe-edit-clips
description: Find the strongest 15 to 60 second standalone moments in a locked long-form Vibe Edit video and export vertical 9:16 short-form clips with safe-zone-verified captions, without modifying the main edit.
---

# Vibe Edit — Short-Form Clips Skill (`/clips`)

Use this skill when the user asks to pull Shorts, Reels, or TikTok clips from an already-edited long-form video.

## Rules
1. **Never alter the main edit.** Read the locked master video and its word-level transcript (`vibe_get_project`), then write extracted clips to `.vibe-edit/projects/<id>/exports/clips/`.
2. **Select 3 to 5 self-contained moments (15–60s each)**:
   - Strong opening hook in the first 2 seconds (no throat-clearing or "so basically...").
   - One clear payoff or takeaway before the clip ends.
   - Start and end strictly on clean speech boundaries (never mid-word).
3. **Frame cleanly for `9:16` (`1080x1920`)**:
   - Use stable subject-centered crop (`crop=ih*9/16:ih:(iw-ih*9/16)/2:0,scale=1080:1920`) unless the source requires a gentle keyframed pan. Avoid jittery frame-by-frame face tracking.
4. **Safe-zone caption & loudness verification**:
   - Export matched `.srt` / `.vtt` captions per clip via `vibe_export_deliverable`.
   - Keep burned captions inside the `9:16` safe zone (above bottom `20%`, below top `10%`, inside right `14%` platform icon rail).
   - Verify each clip stays at `-16.0 +/- 1.0 LUFS` and `<= -1.0 dBTP` with zero flash frames.
