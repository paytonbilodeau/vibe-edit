---
name: vibe-edit-style-lock
description: Build, test, and lock a reusable visual editing style from reference frames or Style Lab selections into a portable SKILL.md and style-tokens.json usable across Claude, Codex, Antigravity, Cursor, and Vibe Edit.
---

# Vibe Edit — Style Locking Skill

Use this skill when the user wants to capture a consistent visual identity for motion graphics, captions, cards, and pacing, and save it as a portable skill.

## Style Locking Workflow

1. **Collect Concrete Visual Tokens (No Vague Adjectives)**
   Ask or extract exact values for:
   - Palette: `bg`, `surface`, `ink`, `muted`, `accent`, `accentDeep` (exact hex codes).
   - Typography: `display`, `body`, `mono` font families and weights.
   - Card geometry: `none`, `flat`, `lifted`, `accent-line`, or `lit-edge`.
   - Background treatment: `flat`, `centre-glow`, `floor-wash`, or `grain`.
   - Face-cam slot behavior (`true` / `false`) and safe-zone margins (`16:9` vs `9:16`).
   - Pacing limits: `maxConsecutiveAnimations`, `minHoldSec`, `maxSfxPer30s`, `sfxLevelLuUnderVoice`.
   - Explicit **Never List** (e.g., no generic neon purple gradients, no idle bouncing icons, no captions below bottom 12% safe margin).

2. **Run the Rebrand Verification Test**
   Before locking a style, apply `style-tokens.json` to **3 distinct sample templates** (e.g., `stat-counter`, `split-compare`, `kinetic-quote`) and inspect frame stills at `t = 0.0s`, `t = 50%`, and `t = 90%`:
   - Zero clipped text or overflow.
   - First frame (`t = 0.0s`) is never blank or broken.
   - Contrast ratio passes readable legibility at phone size (`>= 4.5:1` for body text).

3. **Save & Export Portable Skill**
   Call `vibe_save_style_pack` (or `POST /api/library/styles`) to write:
   - `style-tokens.json` (machine-readable theme consumed directly by HyperFrames, Remotion, and Canvas templates).
   - `SKILL.md` (human + AI instructions including the exact tokens, approved template slugs, and Never List).

4. **Prevent Global Skill Pollution**
   Store project-specific or client-specific styles inside the project's `.vibe-edit/styles/<slug>/` folder unless the user explicitly asks to install them globally across all projects.
