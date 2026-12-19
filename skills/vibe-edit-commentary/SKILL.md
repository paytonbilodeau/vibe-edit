---
name: vibe-edit-commentary
description: Edit a reaction video so viewers can follow the original clip and the speaker's response.
---

# Vibe Edit: Commentary and Reaction

Tools that are not in the default MCP list are called through `vibe_call { name, arguments }`.

1. **Trim dead watching time**: run `vibe_run_first_cut` (`balanced`) while keeping genuine reaction beats (`vibe_toggle_cut_range` to restore laughs or expressions).
2. **Choreograph PiP vs full-screen**: composite creator camera over the watched clip using `vibe_compose_pip` (`corner_br` or `split_lr`), cutting to full-screen creator for key commentary points.
3. **Balance both audio tracks**: master the creator's voice once with `vibe_lock_cut_and_master` (-16 LUFS, true peak at or below -1 dBTP), and keep the watched clip under the voice whenever the creator speaks.
4. **Verify framing**: check the exported video with `vibe-edit contact-sheet <file> --out sheet.jpg` if images are supported, or ask the creator to check the export, so the PiP inset never hides subtitles or faces in the watched video.

## Before you call it done

Run `vibe-edit-final-review` on the final file and report every line.
