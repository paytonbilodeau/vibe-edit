# Vibe Edit Portable Skills

Every skill in this folder is a plain Markdown `SKILL.md` file. Install the entire library into your AI client in one command (`vibe-edit install-skills <claude|codex|antigravity|cursor|opencode|all>`) or trigger any workflow with `/` inside Vibe Edit Studio.

## Core & Full Video Workflows

| Skill | Trigger | What it does |
| --- | --- | --- |
| [`vibe-edit`](vibe-edit/SKILL.md) | End-to-end edit | Runs the full 3-stage pipeline: single-pass first cut, audio master + Log/Rec.709 color, motion beats, QA, and export. |
| [`vibe-edit-talking-head`](vibe-edit-talking-head/SKILL.md) | `/talking-head` | End-to-end solo camera-to-viewer edit: dialogue cleanup, audio master, eye-anchored punch-ins, screen demos, motion beats, and color. |
| [`vibe-edit-short`](vibe-edit-short/SKILL.md) | `/short` | Standalone 9:16 Reel, TikTok, or YouTube Short with immediate hook, tight word-safe cuts, vertical framing, and safe-zone captions. |
| [`vibe-edit-podcast`](vibe-edit-podcast/SKILL.md) | `/podcast` | Sync multi-cam podcasts/interviews, switch angles on active speaker, add J/L split edits, balance voices, and match camera color. |
| [`vibe-edit-tutorial`](vibe-edit-tutorial/SKILL.md) | `/tutorial` | Screen-recording tutorial: clean narration, speed through waits/installs, frame active panes, and composite speaker PiP. |
| [`vibe-edit-product-demo`](vibe-edit-product-demo/SKILL.md) | `/product-demo` | Benefit-first product launch demo: tight pacing, UI zoom payoffs, beat-timed reveals, motion callouts, and ducked music. |
| [`vibe-edit-video-essay`](vibe-edit-video-essay/SKILL.md) | `/video-essay` | Documentary/essay pacing with narration over score, J/L cuts, chapter cards, B-roll evidence, and cohesive filmic grade. |
| [`vibe-edit-vlog`](vibe-edit-vlog/SKILL.md) | `/vlog` | Weave A-roll, B-roll, natural sound, and music together while matching exposure and color across changing locations. |
| [`vibe-edit-commentary`](vibe-edit-commentary/SKILL.md) | `/commentary` | Trim silent watching stretches, balance creator mic against watched clip audio, and alternate PiP with full-screen reactions. |
| [`vibe-edit-highlight-reel`](vibe-edit-highlight-reel/SKILL.md) | `/highlight-reel` | Beat-synced sizzle reel or event montage: detect track BPM/downbeats, match shot color, cut on the beat, and add crisp titles. |

## Dialogue, Pacing & Revisions

| Skill | Trigger | What it does |
| --- | --- | --- |
| [`vibe-edit-dialogue-pass`](vibe-edit-dialogue-pass/SKILL.md) | `/dialogue-pass` | Word-ending-safe cleanup of pauses, false starts, reworded restarts and fillers, with the pre-export cut review. |
| [`vibe-edit-feedback`](vibe-edit-feedback/SKILL.md) | Revision brief | Turns timestamped feedback notes, circled frame PNGs, and Vibe Feedback briefs into single-pass edits and permanent rules. |
| [`vibe-edit-clips`](vibe-edit-clips/SKILL.md) | `/clips` | Extracts 3 to 5 standalone 15 to 60 second vertical 9:16 shorts from a locked long-form video without touching the main edit. |
| [`vibe-edit-multicam`](vibe-edit-multicam/SKILL.md) | `/multi-cam` | Cross-correlation audio sync across 2+ cameras, clock-drift detection, active-speaker switching, and color matching. |
| [`vibe-edit-split-edits`](vibe-edit-split-edits/SKILL.md) | `/split-edits` | J-cuts and L-cuts so the next voice leads into its shot or dialogue carries over B-roll and reactions. |
| [`vibe-edit-speed-waits`](vibe-edit-speed-waits/SKILL.md) | `/speed-through-waits` | Detects static loading/install stretches and speeds them up (4x-12x) while keeping surrounding speech at 1.0x. |
| [`vibe-edit-hook-fit`](vibe-edit-hook-fit/SKILL.md) | `/hook`, `/fit-length` | Scores cold-open hook lines and fits the cut to a target runtime by dropping whole low-value sentences. |
| [`vibe-edit-tighten-pauses`](vibe-edit-tighten-pauses/SKILL.md) | `/tighten-pauses-here` | Shortens the pauses in one stretch of the cut only, keeping word endings and onsets. |
| [`vibe-edit-sponsor-segue`](vibe-edit-sponsor-segue/SKILL.md) | `/sponsor-segue` | Finds sponsor reads and lands clean segues into and out of them. |
| [`vibe-edit-even-levels`](vibe-edit-even-levels/SKILL.md) | `/even-levels` | Rides each spoken phrase toward one level, with every move in a pause, before the master. |
| [`vibe-edit-final-review`](vibe-edit-final-review/SKILL.md) | `/final-review` | Pre-export pass over joins, endings, pauses, levels, picture, captions and QA. |

## Sound & Color

| Skill | Trigger | What it does |
| --- | --- | --- |
| [`vibe-edit-audio-cleanup`](vibe-edit-audio-cleanup/SKILL.md) | `/clean-up-audio` | Free local dialogue cleanup: auto 50/60 Hz hum notch, de-click, measured neural denoise, mic EQ, de-esser, and exact verified LUFS. |
| [`vibe-edit-music-duck`](vibe-edit-music-duck/SKILL.md) | `/music-under-speech` | Mixes a background music bed under locked speech with automatic speech-timed envelope ducking. |
| [`vibe-edit-color-grade`](vibe-edit-color-grade/SKILL.md) | `/color-match` | Mathematical Log-to-Rec.709 (15 curves), HDR tonemap, digital scopes, Look presets, `.cube` LUT export, and shot matching. |

## Framing, Captions, Motion, 3D & Creative Stack

| Skill | Trigger | What it does |
| --- | --- | --- |
| [`vibe-edit-punch-in`](vibe-edit-punch-in/SKILL.md) | `/punch-in` | Eye-anchored 1.0x to 1.15x framing punch-ins on jump cuts and key emphasis lines. |
| [`vibe-edit-b-roll-pip`](vibe-edit-b-roll-pip/SKILL.md) | `/b-roll` | B-roll placement, corner speaker PiP insets, and 16:9 / 9:16 split screens verified clear of on-screen text. |
| [`vibe-edit-captions`](vibe-edit-captions/SKILL.md) | `/add-captions` | Editable `.srt` / `.vtt` tracks and safe-zone-verified burned captions (`clean`, `bold_pop`, `minimal`, `highlight`). |
| [`vibe-edit-transitions`](vibe-edit-transitions/SKILL.md) | `/transitions` | Purposeful dissolves, dips, slides, pushes, wipes, whips, optical blurs, and zooms at chapter shifts. |
| [`vibe-edit-style-lock`](vibe-edit-style-lock/SKILL.md) | Style lock | Captures your palette, fonts, card shape, and pacing rules into a reusable `SKILL.md` + `style-tokens.json`. |
| [`vibe-edit-reverse-style`](vibe-edit-reverse-style/SKILL.md) | Reverse style | Extracts original structural design tokens and pacing cadence from reference clips into a reusable style. |
| [`vibe-edit-motion-3d`](vibe-edit-motion-3d/SKILL.md) | `/motion-3d` | Renders deterministic HTML/CSS/Three.js WebGL and headless Blender 3D scenes to transparent ProRes 4444 alpha plates. |
| [`vibe-edit-creative-stack`](vibe-edit-creative-stack/SKILL.md) | `/setup-stack` | Checks, installs, and scaffolds Remotion, HyperFrames, Three.js, Blender, Playwright, FFmpeg, Whisper, OpenCV & Resolve handoff. |

Looking for the standalone browser review tool and cross-AI feedback skill? Check out [**Vibe Feedback**](https://github.com/paytonbilodeau/vibe-feedback).
