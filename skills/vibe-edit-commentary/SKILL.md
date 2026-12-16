---
name: vibe-edit-commentary
description: Edit a reaction or commentary video in Vibe Edit with PiP choreography, audio balancing, and punch-ins.
---

# Vibe Edit — Commentary & Reaction

1. **Trim dead watching time**: run `vibe_run_first_cut` (`balanced`) while keeping genuine reaction beats (`vibe_toggle_cut_range` to restore laughs or expressions).
2. **Choreograph PiP vs full-screen**: composite creator camera over the watched clip using `vibe_compose_pip` (`corner_br` or `split_lr`), cutting to full-screen creator for key commentary points.
3. **Balance both audio tracks**: master creator voice to `-16 LUFS` (`vibe_lock_cut_and_master`) and duck/level the watched clip underneath when the creator speaks.
4. **Verify framing**: check contact sheets (`vibe_contact_sheet`) so the PiP inset never hides subtitles or faces in the watched video.
