---
name: vibe-edit-hook-fit
description: Select a truthful opening and title, then fit the duration without losing the payoff.
---

# Vibe Edit opening and length

Read `vibe_get_transcript { projectId, scope: "all" }` through the last `nextOffset`, passing each as `offset` until null. Mark the promise, the evidence that answers it and any condition that limits it. Include required closing steps.

## Test the first impression

- Compare the current opening with `vibe_find_hooks { projectId, count: 3 }`. Prefer the first complete line that makes an unfamiliar viewer want the answer. Resolve “it” or “this” in the picture. Preserve a chosen opener.
- Pair one concise title with a real frame and an audible claim. If the footage shows a failed repair, “Why the seal still leaks” fits an explained failure. “How to fix any leak” does not. Keep a working title separate from captions and only draw a `title` when it adds context.
- If a later line works better, test a `move` edit via `vibe_edit_add`, with source bounds and `params: { mode: "move", to: "start" }`. Use `"copy"` only when the return adds context. Preview both joins with `vibe_render_plan` and `includeProposed: true`. Check that moving the line keeps questions with their answers and avoids a duplicate reveal. Keep the stronger version with `vibe_edit_review`.

## Fit a real limit

Preview `vibe_fit_length { projectId, targetSec, keepFirst, keepLast, apply: false }`. Protection counts are sentences. Budget separately for copied material and retiming. Compare each proposed loss with the marked spans. Dropping a qualifier can reverse a claim.

Use `apply: true` only if every proposed removal works. Otherwise preview selective drops with `vibe_cut_batch` before saving. Render pending changes with `vibe_apply_cut_feedback`, wait with `vibe_job` and recheck the opening, setup and close. Revalidate motion anchors after cuts.

## Before you call it done

Use `vibe-edit-final-review` on the actual duration including the intro. If a hard limit still fails, flag the overrun and the specific tradeoff in the draft.
