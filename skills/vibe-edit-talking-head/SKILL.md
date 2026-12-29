---
name: vibe-edit-talking-head
description: Shape a person talking to camera into a clear argument. Use for long presentations, lessons, rambling recordings and several takes or files that make one video.
---

# Vibe Edit: Long Presentation

Choose the ideas first, then the words, then the pictures. Unlisted tools go through `vibe_read` for local reads and `vibe_call` for writes.

## 1. Know what you have

**Several files.** List each with its length, first line and last line. Propose the order from what is said. Ask one question only if the order is unclear. Join them into one new file with FFmpeg (same size, frame rate and 48 kHz sound), keep the originals, and make one project.

**Any new recording.** Run `vibe_run_first_cut { projectId, cutLevel: "balanced" }` and wait with `vibe_job`. Read `vibe_get_transcript { projectId, scope: "all" }`, passing each `nextOffset` as `offset` until it is null.

**Over 30 minutes.** Before you cut further, send the creator:

1. A chapter map: start time, what it is about, the strongest line, and keep, maybe or cut. `vibe_export_chapters` gives a draft. Correct it from the transcript.
2. Three candidate videos: start and end times, the promise in one line, the expected length and what is missing.
3. Your pick and the reason.

Cut the one they choose. If they asked for a finished video in one pass, send the map, cut your pick and continue.

## 2. Turn a ramble into an argument

Write the video in one sentence. Give every passage one label: **point, proof, example, repeat, detour.**

- For each point keep the most complete and concrete telling. Drop the others, unless one adds a counterexample or changes the stakes.
- Remove whole ideas before you shave pauses. A 40 minute recording often holds one good 9 minute video. Do not pad it back to 15.
- Keep the speaker's order. Use a `move` edit only when a later passage must come early. Check "this", "that" and "as I said" on both sides.
- Never build a sentence from pieces of different passages. Keep "usually", "for me" and clean asides that sound like them.
- Repair words and takes with `vibe-edit-dialogue-pass`. Use `vibe-edit-tighten-pauses` only where the delivery stalls. Keep the beat before a joke and after a question.

## 3. Build the opening

Show the result or the conflict the title promises, early. Answer the first doubt with a short example. Then give the first useful step. Do not introduce the video twice.

## 4. Turn the chapters

A chapter turns when the question changes. Finish the old thought, leave a small breath, then open on the new question. Change the framing there. Add a `title` only if a viewer might jump to that point or lose their place. If the next sentence already announces it, a card says it twice.

## 5. Stay on the face, or show something

Stay on the face for an opinion, an admission, a joke, a warning or a change of mind. Show something when the listener would ask "which one?" or "what does that look like?" Use the real screen for a procedure and a drawing for a relationship. No stock clip that acts out a spoken word. After a dense stretch, give the face a few quiet seconds.

Mark every line with `vibe-edit-graphics-plan` first. Place pictures with `atWord: { phrase }` in `vibe_edit_add`. Use a small `zoom` at a turning point, not at every sentence.

## 6. Finish once

Choose voice and color settings with `vibe-edit-audio-cleanup` and `vibe-edit-color-grade`. Run one `vibe_lock_cut_and_master` on the settled cut and reuse its sound for picture changes. After any later cut, lock again and time captions and graphics again.

## Example

A 43 minute recording about quitting a restaurant job. The map had seven chapters. The candidates were "How I told my boss" (6 min), "The money I got wrong" (9 min) and "Should you quit?" (11 min, no example). The pick was the money. It had real numbers at 12:20 and an admission at 31:05. Three tellings of the budget became the second one, because it included the mistake. The admission plays on the face, uncovered, with its two second pause.

## Before you call it done

- Run all of `vibe-edit-final-review`, with most care on 1 (joins), 2 (takes), 4 (opening), 5 (ending) and 12 (pace). Say "done" only when the exported file exists and differs from the recording.
- Read the kept transcript from top to bottom. Each question gets its answer, and nothing refers to a part you removed.
- Preview the opening and the hardest section with `vibe_render_plan` and `includeProposed: true`. Keep chosen layers with `vibe_edit_review`, then render the full final.
- Pictures stay fully visible through the last frame before a cut.
