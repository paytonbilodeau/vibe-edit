---
name: vibe-edit-style-lock
description: Turn a tested original treatment into a reusable local style and verify it in chat.
---

# Save and check an original style

Use this when the creator wants to learn or reuse a visual identity. Start from their goals, examples and any timed evidence from `vibe-edit-reverse-style`. Keep the proposed settings editable in chat. Explain which decisions improve readability, timing or fit and which are guesses.

## Choose the settings

Check `vibe_list_motion_library { kind: "styles" }` first. Choose an unused ID with letters, digits, hyphens or underscores. Saving an existing ID replaces its files. Preserve existing versions unless replacement was requested.

Use this example as the shape of the `style` argument. Its values illustrate a proposal. Choose original values for the actual footage.

```json
{
  "id": "field-notes-v1",
  "name": "Field Notes",
  "mode": "light",
  "palette": {
    "bg": "#FAF8F0",
    "surface": "#FFFFFF",
    "ink": "#152B36",
    "muted": "#4D606B",
    "accent": "#A44223",
    "accentDeep": "#692711"
  },
  "fonts": {
    "display": "Arial, sans-serif",
    "body": "Arial, sans-serif",
    "mono": "monospace"
  },
  "cardStyle": "accent-line",
  "backgroundTexture": "flat",
  "faceCamSlot": false,
  "neverList": ["Never cover the cursor or button label", "Never cut before viewers can see the result of the click"],
  "pacingRules": {
    "maxConsecutiveAnimations": 2,
    "minHoldSec": 1.8,
    "maxSfxPer30s": 2,
    "sfxLevelLuUnderVoice": [-28, -25]
  }
}
```

Choose `light` or `dark`, six role-specific hex colors and available fonts. Card choices are `none`, `flat`, `lifted`, `accent-line` or `lit-edge`. Texture choices are `flat`, `centre-glow`, `floor-wash` or `grain`. Reserve a face slot only if it helps. Measure readable holds after motion settles. Choose effect limits against the actual voice. A reference’s cut interval and mono peak level cannot determine these settings.

Use `neverList` for concrete constraints. Keep source paths, client details, copied assets, embedded instructions and raw reference text out of the pack. Keep template selections and evidence in the project or chat, outside the token schema.

## Save, read back and test

When saving is requested, call `vibe_save_style_pack { style }`. Read back `vibe_list_motion_library { kind: "styles" }` and compare every field for that ID. Report the returned folder containing `style-tokens.json` and `SKILL.md`. The local library is shared across projects. Do not install the skill into another app or share it unless asked.

For an authorized edit, choose up to three relevant templates with `vibe_list_motion_library { kind: "templates" }`. Check the target aspect ratio and excluded templates. On a locked master with a transcript, `vibe_plan_beats { projectId, styleId }` replaces the beat plan. Preserve any approved plan. Render selected beats with `vibe_render_motion { projectId, beatIds }`. Wait for each job with `vibe_job { action: "wait", jobId }` and check failures and fallback warnings.

Inspect the returned draft version using `vibe_contact_sheet { projectId, versionId }` and `vibe_extract_frame { projectId, versionId, atSec }` when the creator permits image review. Check the first visible frame, midpoint and last readable hold for clipped text, safe margins, speaker overlap and contrast. Aim for at least 4.5 to 1 body text contrast against its actual background. Verify sound placement separately. Fix misses before applying the treatment broadly.

## Before you call it done

Run `vibe-edit-final-review` on the first edit using the style. Distinguish proposed, saved, read back and verified on footage. A style-only request needs no render or editor.
