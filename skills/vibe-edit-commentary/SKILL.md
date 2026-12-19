---
name: vibe-edit-commentary
description: Edit a reaction video so viewers can follow the original clip and the speaker's response.
---

# Vibe Edit: Commentary and Reaction

Tools that are not in the default MCP list are called through `vibe_call { name, arguments }`.

1. **Trim dead watching time**: run `vibe_run_first_cut` (`balanced`) while keeping genuine reaction beats (`vibe_toggle_cut_range` to restore laughs or expressions).
2. **Prepare the reaction.** Check the clip times against the kept words. Lock approved dialogue with `vibe_lock_cut_and_master`. Keep the creator full screen when the clip adds nothing.
3. **Place the clip.** Add an `overlay` with `vibe_edit_add` over the matching source range. Use `mode: "full"` and `speakerInset: true`. Keep the clip muted during commentary or choose `audio: "mix"` and lower `gainDb` if the original sound matters. Preview with `vibe_render_plan` and `includeProposed: true`.
4. **Verify the mix.** Inspect `vibe_contact_sheet` with the preview `mixId` if images are supported. Ask the creator to check the preview MP4 for obscured subtitles, reactions and competing voices. Keep approved edits with `vibe_edit_review` and render the final mix.

## Before you call it done

Run `vibe-edit-final-review` on the final file and report every line.
