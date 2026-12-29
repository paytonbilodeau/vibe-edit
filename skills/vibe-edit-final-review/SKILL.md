---
name: vibe-edit-final-review
description: Check the exact draft or export for editorial mistakes, missing layers and technical faults.
---

# Vibe Edit final checks

Run the checks that apply to the brief. For a review alone, inspect and report. For an edit, repair defects within scope and continue to a local draft unless a checkpoint was requested. Keep the original and previously accepted versions. Check inputs with `vibe_list_tools { name }`. For unlisted tools use `vibe_read { name, arguments }` for local reads and `vibe_call { name, arguments }` for edits.

## Identify the file

- When editing a mix, read `vibe_plan_get`. Validate with `vibe_plan_validate`. Inspect `problems` and `engineError`. Preview uncertain changes with `vibe_render_plan` and `includeProposed: true`. Keep chosen draft edits with `vibe_edit_review { projectId, mixId, editIds, decision: "keep" }`. Check linked edits first. Leave unrelated proposals alone.
- Reuse an up-to-date full render. If the brief needs a new one, render `vibe_render_plan { projectId, mixId, mode: "final" }` without a range. Wait for each job with `vibe_job { action: "wait", jobId }` until finished. Confirm success, then read `rendered`, `skipped`, `omittedProposed`, `notes` and `qa`. Reconcile intended layer IDs with the result. A finished job can still fail QA.
- Match `lastRender.path` to the intended file. A later preview can replace it as the inspection target. For the latest render use `vibe_extract_frame` and `vibe_sound_picture` with `mixId` and mix seconds. Omit `versionId` there. For a saved version use its actual ID with `vibe_run_qa` and, where supported, `vibe_hear { projectId, versionId, atSec, includeAudio: true }`. For a file-only mix inspect that file directly or mark listening unverified. The dialogue cut cannot stand in for a mix.

## Twelve checks

1. **Joins.** Read `vibe_review_cut` and `vibe_audit_joins`. Compare flagged joins with original speech and adjacent picture frames. Restore lost consonants, starts, breaths that carry meaning and interrupted gestures.
2. **Takes.** Read `vibe_get_transcript { projectId }` using each `nextOffset` as `offset` until null. Compare `vibe_check_repeats` with the source. Keep intentional emphasis. Check that no retake lost a reason or exception.
3. **Noise.** Check isolated clicks, abrupt room changes and any missing demonstration sound.
4. **Opening.** Compare frame zero and the first complete words with the title. Confirm the promised subject is identifiable and the first sound survives.
5. **Ending.** Hear the last word through its release where possible. Inspect the last visible action and both track ends. Confirm the promised answer and required close survive.
6. **Captions.** Check `vibe_check_transcript`, timing coverage, names, numbers and the shortest visible words. A passing median can hide a single unreadable negative.
7. **Clearance.** On vertical mixes check `safeZonesChecked` and `safeZoneViolations`. Inspect moving text and imported artwork separately. Layout checks cannot see every pixel or collision.
8. **Framing.** Compare eye height and hand position through reframes. Inspect overlapping cards inside every punch-in, including the entrance and return.
9. **Motion.** Confirm each layer actually appears on cue, remains readable and clears the next action. A graphic that ends at a cut stays fully visible through the last frame before it. A half-finished exit there looks like a glitch. Compare figures and outcomes to evidence. Inspect the fastest frames for flashes and clipping.
10. **Sound.** Check `qa.audioMetrics` against the chosen target, normally -16 LUFS within 1 LU and peak at or below -1 dBTP. For phone mixes, 22 to 24 LU under speech for music and 18 to 22 LU for effects are starting points. Listen for local masking and pumping when possible.
11. **Picture and file.** Verify dimensions, frame rate, channels, color continuity, blank or flash frames and `lipSyncMaxDriftFrames` within one frame. Track timing cannot prove mouth sync. Compare mouth movements or impacts with the sound near both ends.
12. **Pace.** Measure actual duration. Retain holds needed to read, react or see a result. Confirm nothing later depends on discarded setup.

## Hand back the draft

Say it is finished only when the export exists, opens, has the length the edit implies and differs from the source as asked. A returned copy of the original is a failure, whatever the job said.

During an edit, dismiss only a verified false alarm. After listening, use `vibe_dismiss_review_item` with a reason and the join's `atSec` or the repeat's `secondSrcStart` as `atSec`. For a verified transcript false alarm use `vibe_fix_transcript` with `op: "dismiss"`, the reported `index`, `kind` and a reason. Recheck affected moments on the new version after repairs.

When an export is needed, use the selected mix via `vibe_export_deliverable { projectId, format: "mp4", mixId }`. For the active version alone use `source: "active"` without `mixId`. Confirm `result.outputPath`, warnings and actual output properties. Recheck any compressed copy separately. An `audioOnly` result cannot serve as a video.

Give the local path, key editorial choices and any unresolved issue with its time. Distinguish measured checks, sampled playback and full playback. Label missing evidence and failed checks explicitly. Keep a flawed result marked as a draft.
