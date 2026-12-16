---
name: vibe-edit-reverse-style
description: Reverse-engineer the structural motion, palette, typography, card geometry, and pacing rhythm of any reference video into a reusable Vibe Edit style-tokens.json and portable SKILL.md using free local tools and your existing AI subscription.
---

# Vibe Edit: Turn a Reference Video Into a Style

Use this skill when the user shares a reference video clip, URL, or set of reference frames and says "make my motion graphics look like this", "reverse this editing style", or "turn this reference into a Vibe Edit style".

## Boundary Rule
Extract **structural design tokens and pacing mechanics** (color palette, typography roles, card shape, background texture, hold timing, beat cadence, and Never List). Never copy copyrighted artwork, proprietary logos, verbatim scripts, or third-party trademarks.

## Step 1: Sample Clean Evidence Locally (FFmpeg)
If given a local video file, extract deterministic keyframes and pacing diagnostics before describing anything from memory:

```bash
mkdir -p .vibe-edit/reverse-study
# 1. Sample 1 frame every 2 seconds into a contact sheet (max 24 frames)
ffmpeg -y -i "$REF_VIDEO" -vf "fps=0.5,scale=640:-2,tile=4x6" -frames:v 1 .vibe-edit/reverse-study/contact-sheet.png
# 2. Extract 6 high-detail individual stills across intro, mid, and data beats
ffmpeg -y -i "$REF_VIDEO" -vf "select='eq(pict_type\,I)',scale=1280:-2" -vsync vfr -frames:v 6 .vibe-edit/reverse-study/key-%02d.png
# 3. Measure cut rhythm / scene changes
ffmpeg -i "$REF_VIDEO" -filter:v "select='gt(scene,0.35)',showinfo" -f null - 2>&1 | grep pts_time | head -n 40
```

## Step 2: Measure Six Structural Axes
Inspect the extracted frames and measure concrete values:
1. **Color Palette (`palette`)**: Exact 6 hex codes (`bg`, `surface`, `ink`, `muted`, `accent`, `accentDeep`) and mode (`dark` or `light`).
2. **Typography (`fonts`)**: Display, body, and mono font pairings (clean web-safe / open-source equivalents).
3. **Card & Surface Geometry (`cardStyle`, `backgroundTexture`)**:
   - `cardStyle`: `none` | `flat` | `lifted` | `accent-line` | `lit-edge`
   - `backgroundTexture`: `flat` | `centre-glow` | `floor-wash` | `grain`
4. **Layout & Speaker Presence (`faceCamSlot`)**: Does the speaker remain visible in a corner/split slot during graphics (`true`) or cut away to full-frame plates (`false`)?
5. **Pacing & Sound Rules (`pacingRules`)**:
   - `maxConsecutiveAnimations` (recommended `2` so viewers get A-roll breathing room)
   - `minHoldSec` (minimum readable hold before exiting)
   - `maxSfxPer30s` and `sfxLevelLuUnderVoice` (effects sit about 27 LU under the voice by default, for example `[-28, -25]`)
6. **Never List (`neverList`)**: Explicit anti-patterns that break the reference look (for example no neon drop shadows, no idle floating bounce, no text over the platform controls).

## Step 3: Output Validated `style-tokens.json`
Return strict JSON matching the Vibe Edit `StyleTokens` schema so the user can drop it directly into **Style Lab -> Import Style JSON** or save it via `vibe_save_style_pack`:

```json
{
  "id": "custom-reversed-style",
  "name": "Descriptive Original Style Name",
  "mode": "dark",
  "palette": {
    "bg": "#0B0C0C",
    "surface": "#151817",
    "ink": "#F2F0EF",
    "muted": "#9CA8A1",
    "accent": "#F2B84B",
    "accentDeep": "#8A5A12"
  },
  "fonts": {
    "display": "Instrument Sans, Arial, sans-serif",
    "body": "Inter, Arial, sans-serif",
    "mono": "JetBrains Mono, monospace"
  },
  "cardStyle": "lit-edge",
  "backgroundTexture": "centre-glow",
  "faceCamSlot": true,
  "neverList": [
    "No idle floating bounce on text cards",
    "No text over the platform controls on 9:16",
    "No more than 2 consecutive motion plates without A-roll"
  ],
  "pacingRules": {
    "maxConsecutiveAnimations": 2,
    "minHoldSec": 1.6,
    "maxSfxPer30s": 2,
    "sfxLevelLuUnderVoice": [-28, -25]
  }
}
```

## Step 4: Verify Across 3 Templates Before Locking
Load the JSON in Vibe Edit **Style Lab**, inspect 3 distinct templates (`opening-statement`, `bar-study`, `split-verdict`) at `t = 0.0s`, `t = 1.5s`, and `t = 3.5s`, confirm contrast and safe zones, and click **Lock Style into Portable SKILL.md**.
