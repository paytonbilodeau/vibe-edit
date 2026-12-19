---
name: vibe-edit-dialogue-pass
description: Trim pauses, compare takes and check speech at every join before locking dialogue.
---

# Vibe Edit: Dialogue Pass

Use this for the cut itself: pauses, breaths, false starts, retakes, fillers and joins. Tools that are not in the default MCP list are called through `vibe_call { name, arguments }`.

## What the cutter already does

- Finds the edges of speech from sustained sound measured against the recording's own room tone, never from one loud sample or from transcript word times. Word times only locate words; the sound decides the edge.
- Keeps word endings, stop releases and soft starts. Splits only at measured pauses and joins tiny gaps instead of cutting the picture for a few hundredths of a second.
- Only when configured, removes a spoken restart marker together with the failed attempt, and keeps the redo.
- Removes a false start that broke off before a complete take, when clear. Check repeated words against the meaning and protect parallel lines. Investigate speech flagged as missing from the transcript.
- Lists a complete line said twice, look-alike takes and isolated fillers as proposals. They stay in the cut until someone decides.

## Steps

1. **Pace.** `vibe_run_first_cut { projectId, cutLevel }`:
   - `tight`: cuts every pause of 0.15 s or more and every breath between phrases. Use it for shorts and for any stretch where the face is on screen and the user wants a fast pace.
   - `balanced`: pauses under 0.3 s stay, longer ones become a short beat, most breaths go. Use it for long videos and narration.
   - `conservative`: mistakes only; pauses under 1 s and every breath stay.
2. **Protect what must stay.** Before you approve anything, find the hook line, its setup and its payoff in `vibe_get_transcript { projectId, scope: "all" }` (pass each `nextOffset` as `offset` until it is null), plus any line or sound the user asked to keep. Check after every step that they are still in the cut.
3. **Takes.** `vibe_get_project { projectId, include: ["takeGroups", "cutRanges"] }`. Compare whole takes for meaning and tone. The latest clean, complete take usually wins. Switch with `vibe_select_take { projectId, groupId, takeIndex }`. Never join the first half of an abandoned take to the end of a later one when a complete take exists.
4. **Proposals.** `vibe_review_cut { projectId }` lists each proposal with its range. Keep the speaker's own clean asides even when they are not in a script; flag a doubtful one with its time instead of cutting it. Cut a filler the user wants gone with `vibe_cut_span { projectId, srcStart, srcEnd, kept: false, snap: "words" }`.
5. **Several cuts.** Preview up to 100 removals with `vibe_cut_batch { projectId, cuts, dryRun: true }`. Check the removed words and both sides of each join. For a repeated phrase, check `srcStart` and `cutSec` in the result name the copy you mean: `occurrence` counts copies in the recording, including ones already cut. Fix failures, preview again, then save the accepted list with `dryRun: false`. For one phrase, `vibe_cut_words { projectId, phrase }` cuts a phrase as spoken, even inside one kept range. Add `occurrence` or `nearSec` when the phrase is said more than once, or use `startWord` and `endWord` from the source transcript. `keep: true` puts words back.
6. **A section that drags.** `vibe_call` with `vibe_tighten_range { projectId, startSec, endSec, apply: false }` previews the pauses it would cut in that source range and the seconds saved. Apply it, or pass `maxPauseSec` to shorten pauses to a length instead.
7. **Joins.** Run `vibe_review_cut` again. Resolve every `fix` item. Move a clipped edge to a quiet frame. If none exists, follow the steps below. Check every `check` item. Use `vibe_call` with `vibe_audit_joins { projectId }` for the level at each edge and `vibe_get_project` for `joinMetrics`. On camera, aim for a median join near 0.05 s and no join over 0.10 s unless the pause is chosen.
8. **Leftovers.** `vibe_call` with `vibe_check_repeats { projectId }` catches repeated phrases and stray short clips. Read the kept text for a 3-word phrase said twice within about 10 s. Merge or drop any piece of a few frames.
9. **Render.** Before rendering, use `vibe_call` with `vibe_version_diff` to check what changed. Use `source: "pending"` with `vibe_join_strip` and `vibe_hear` to see and hear joins on the current cut clock. Use `vibe_apply_cut_feedback { projectId }`, then `vibe_job { action: "wait", jobId }` until complete. Map source flags via `vibe_map_time { projectId, sourceSec }` to rendered cut seconds. If your AI app accepts audio, check each join with `vibe_hear { projectId, atSec, includeAudio: true }`. Otherwise report the edge levels and ask the creator to check those times on `vibe_export_deliverable { projectId, format: "mp4", preset: "review" }`.

## Where cuts inside speech need care

When there is no quiet frame, try keeping or dropping the next whole word. Confirm by audio or creator review. If it sounds clean, dismiss only that join: `vibe_call` with `vibe_dismiss_review_item { projectId, kind: "join", atSec, reason }`, using the item's `atSec` from `vibe_review_cut` and what you heard as the reason. Confirm the dismissal with `vibe_review_cut`. Check the join again if you change the cut there.

## Before you call it done

Run `vibe-edit-final-review`, lines 1 to 5 and 12 at least, before `vibe_lock_cut_and_master`.
