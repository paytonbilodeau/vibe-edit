---
name: vibe-edit-sponsor-segue
description: Place a sponsor read between complete thoughts and preserve the required wording.
---

# Vibe Edit: Sponsor Segue

Tools that are not in the default MCP list are called through `vibe_call { name, arguments }`.

1. `vibe_find_sponsor_segments` finds reads by their cues (brought to you by, sponsored by, promo codes, discounts, links in the description) and returns the span, the brand when it is named, `segueInAt`, `returnAt` and the lines on either side.
2. Segue in on a finished thought. If the line before stops mid-idea, propose a `move` edit with `vibe_edit_add`, the source bounds of the read and `params: { mode: "move", to: "before", toSrc }` at a complete sentence. Never split a sentence to make room.
3. Mark the change: a short `transition` edit at a join (`type: "dip_black"` or `"slide"`) or a title card naming the sponsor. Keep it under a second.
4. Return on the next topic line (`lineAfter`). If it opens with "So" or "Anyway", trim that word with a range nudge so the return feels intentional.
5. Keep the read itself tight: `vibe_tighten_range` over the sponsor span, then `vibe_review_cut`.
6. If the brand asks for a disclosure, keep the line that says it. Do not remove required wording.
7. Render the cut changes with `vibe_apply_cut_feedback { projectId }`, or drop them with `vibe_call` and `vibe_reset_cuts`. A final render refuses to run while cut edits are pending. If the cut was locked, run `vibe_lock_cut_and_master` again.

## Before you call it done

Run `vibe-edit-final-review`, lines 1 (joins) and 12 (length) at least, on the final file.
