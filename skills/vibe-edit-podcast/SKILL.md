---
name: vibe-edit-podcast
description: Edit a podcast, interview or conversation with one camera or several. Use to find the best opening, cut without changing what people meant and keep the talk human.
---

# Vibe Edit: Podcast and Interview

People stay for the people. Remove what wastes their time and protect how they talk. Unlisted tools go through `vibe_read` for local reads and `vibe_call` for writes.

## 1. Set up the files

List every camera and microphone file. Keep the originals.

- **One camera** is a normal case. Skip to step 2.
- **Separate sound:** pass it as `audioPath` in `vibe_create_project`. A project reads one voice track. If each person has their own file, mix them into one new file with FFmpeg first.
- **Several cameras:** measure each with `vibe_sync_audio { projectId, referencePath, secondaryPath }`. To correct a camera, make a project from that camera's file, run `vibe_match_color` with the main camera as `referencePath`, render the returned look or LUT with `vibe_apply_grade`, and use that output path in `cameraPaths`. Then switch angles with `vibe-edit-multicam` **before** cutting the talk, and start a new project from that export.

**Never invent an angle.** With one camera, hold the shot. A closer crop on a real turn is fine when the recording has the pixels (`vibe-edit-punch-in`). Do not borrow a nod from another minute, repeat a listener shot or generate one.

## 2. Find the opening

Run `vibe_run_first_cut { projectId, cutLevel: "conservative" }` and wait for it, since a new project has no transcript. Then read all of `vibe_get_transcript { projectId, scope: "all" }`, passing each `nextOffset` as `offset` until it is null. `vibe_find_hooks { projectId, count: 10 }` helps, but it scores wording and cannot tell what matters. Pick 15 to 40 seconds where:

- a stranger can follow it and knows who is talking,
- something is at stake: a disagreement, a confession, a surprising result,
- the full answer still lies ahead.

Then one line on who the guest is and why they know this. Then the talk. Leave out "how are you" and microphone checks. To show a line early and again in place, add a `move` edit with `params: { mode: "copy", to: "start" }`.

## 3. Cut the conversation

Work from the first cut in step 2. Run it again with `balanced` only if both speakers are slow and you have made no other cuts.

**Cut:** logistics, a question asked three ways, a story told twice, detours that never return.

**Keep:** the silence after a hard question, someone thinking, a changed mind, the beat before a joke. The first cut shortens every pause over 1 second. Find these moments in `vibe_get_project { projectId, include: ["cutRanges"] }` and bring them back with `vibe_cut_span` and `kept: true`.

- **Meaning.** Never join an answer to another question. Keep "I think", "usually" and "not". If a cut makes someone sound surer than they were, undo it.
- **Laughter.** Let it rise and fall. Cut when the room settles.
- **Crosstalk.** Cut before the overlap or after both have finished. Keep it when it is excitement and the words do not matter. If a key word is buried, look for the place where they say it again, or caption it.
- **Small "yeah" sounds** share the track. Leave quiet ones. Chasing them damages the speaker.

## 4. Names on screen

Show each person's name at their first full line after the opening, for about 4 seconds: `{ kind: "title", srcStart, srcEnd, params: { text: "Ana Ruiz", subtext: "Repaired 300 pianos", style: "lower_third" } }`. Give the reason to listen, which is often better than a job title. Check the spelling with the creator. Keep names off faces and hands, and never show two at once unless both people are in the shot.

## 5. Sound

Compare voices with `vibe_measure_levels`. Use `vibe-edit-even-levels` if one person is much quieter. Then run `vibe_lock_cut_and_master { projectId, micProfile: "podcast" }` once. It masters to -16 LUFS with a true peak at or below -1 dBTP, in mono. Pass `targetLufs` only when a platform asks for another level. Music belongs in the opening and closing, if anywhere.

For vertical clips, follow `vibe-edit-clips`.

## Example

A 70 minute talk with a piano repairer. The first draft opened with four minutes about the weather. The new one opens at 41:10. "Have you ever ruined one?" Two silent seconds. "My mother's." Then the host's one-line introduction. The answer itself stays at minute 41. Eleven minutes of parking, repeated questions and a second version of the same story went. The two seconds stayed, though the first cut had removed them.

## Before you call it done

- Run `vibe-edit-final-review` checks 1 (joins), 2 (takes), 4 (opening), 6 (captions), 10 (sound) and 11 (picture and file) on the exported file. Say "done" only when it exists and is shorter than the recording for reasons you can list.
- Would each speaker agree that this is what they meant?
- Names, captions and overlays were timed again after the last cut change.
