# Vibe Edit Portable Skills

Every skill in this folder is a plain Markdown `SKILL.md` file. Copy any folder into your AI client's skills directory (Claude Code, Codex, Antigravity, Cursor, OpenCode, or Grok Build) or trigger it with `/` inside Vibe Edit Studio.

| Skill | Trigger | What it does |
| --- | --- | --- |
| [`vibe-edit`](vibe-edit/SKILL.md) | End-to-end edit | Runs the full 3-stage pipeline: single-pass first cut, 4-mic audio master + auto-Log color, motion beats, QA, and export. |
| [`vibe-edit-feedback`](vibe-edit-feedback/SKILL.md) | Revision brief | Turns timestamped feedback notes, circled frame PNGs, and Vibe Feedback briefs into single-pass edits and permanent rules. |
| [`vibe-edit-punch-in`](vibe-edit-punch-in/SKILL.md) | `/punch-in` | Adds clean 1.0x to 1.12x framing punch-ins on jump cuts and key emphasis lines. |
| [`vibe-edit-captions`](vibe-edit-captions/SKILL.md) | `/add-captions` | Generates editable `.srt` / `.vtt` tracks or burned-in captions locked inside 16:9 and 9:16 safe zones. |
| [`vibe-edit-music-duck`](vibe-edit-music-duck/SKILL.md) | `/music-under-speech` | Mixes a background music bed under locked `-16 LUFS` speech with clean FFmpeg sidechain ducking. |
| [`vibe-edit-clips`](vibe-edit-clips/SKILL.md) | `/clips` | Extracts 3 to 5 standalone 15 to 60 second vertical 9:16 shorts from a locked long-form video without touching the main edit. |
| [`vibe-edit-style-lock`](vibe-edit-style-lock/SKILL.md) | Style lock | Captures your palette, fonts, card shape, and pacing rules into a reusable `SKILL.md` + `style-tokens.json`. |
| [`vibe-edit-reverse-style`](vibe-edit-reverse-style/SKILL.md) | Reverse style | Extracts structural design tokens and pacing cadence from any reference video into an original reusable style. |

Looking for the standalone browser review tool and cross-AI feedback skill? Check out [**Vibe Feedback**](https://github.com/paytonbilodeau/vibe-feedback).
