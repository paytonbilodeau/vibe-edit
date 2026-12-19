---
name: vibe-edit-style-lock
description: Save a tested visual style as portable tokens and a skill for your AI app.
---

# Vibe Edit: Style Locking Skill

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
   - Explicit **Never List** (for example no generic neon purple gradients, no idle bouncing icons, no text over the platform controls on 9:16).

2. **Run the Rebrand Verification Test**
   Before locking a style, choose three available templates from `vibe_list_motion_library` and try the style in Style Lab with the creator and inspect frame stills at `t = 0.0s`, `t = 50%`, and `t = 90%`:
   - Zero clipped text or overflow.
   - First frame (`t = 0.0s`) is never blank or broken.
   - Contrast ratio passes readable legibility at phone size (`>= 4.5:1` for body text).

3. **Save & Export Portable Skill**
   Call `vibe_save_style_pack` (or `POST /api/library/styles`) to write:
   - `style-tokens.json` (color, font and pacing settings).
   - `SKILL.md` (human + AI instructions including the exact tokens, approved template slugs, and Never List).

4. **Keep styles where they belong**
   `vibe_save_style_pack` saves the style in the library folder (`<home>/styles/<id>/`, with `home` from `vibe_status`), where every project can use it. Do not install a client's style as a skill in the user's AI unless they ask.

## Before you call it done

Run `vibe-edit-final-review` on the first render using this style. For a style alone, report which sample frames you verified.
