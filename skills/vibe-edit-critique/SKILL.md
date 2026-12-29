---
name: vibe-edit-critique
description: Watch a draft or a finished video like a strict editor and return a short, ranked list of changes with times. Use for "what do you think", "review my video", "why is this boring" or before a creator spends time on polish.
---

# Critique a video

Find the few changes that would make the biggest difference, say where they are and say how to fix them. A long list of small faults hides the one that matters.

Use `vibe-edit-final-review` for technical delivery checks and `vibe-edit-feedback` to apply notes somebody already gave. This skill produces the notes.

## 1. Know what the video owes the viewer

1. Identify the exact file, version or mix. For a video outside the library, make a project from the local file with `vibe_create_project` and look at `versionId: "source"`. Do not recut it. A new project has no transcript, so get the timed words in a terminal with `vibe-edit transcribe <file> --out words.json` and read those wherever this skill says `vibe_get_transcript`. With no terminal, say the words were not checked.
2. Read the brief with `vibe_read` and `vibe_package_get { projectId }`. If there is none, write the promise in one line from the title, the thumbnail and the first two sentences: who it is for, what they get, how they will know they got it.
3. Read the creator's saved rules with `vibe_get_project { projectId, include: ["rules"] }`. A choice they approved is not a fault.

## 2. Go through it three times

**As a viewer.** Read the first 30 seconds with `vibe_get_transcript` and look at them with `vibe_contact_sheet { projectId, startSec: 0, endSec: 30, count: 12 }`. Answer in one breath: what is this, why should I stay, what will I see next? If an answer is missing, that is your first note.

**As an editor.** Read the whole transcript, following each `nextOffset`. Mark where the idea changes. Then make a contact sheet per section with `versionId` or `mixId`, and look closely at every graphic, join and long hold with `vibe_extract_frame`, `vibe_join_strip` and `vibe_sound_picture`. For each stretch of about 20 seconds, ask:
- What does the viewer know now that they did not know before it?
- What open question carries them into the next stretch?
- With the sound off, does the picture say something true and useful? With the picture off, does the talk still make sense?

**As the creator.** Does it still sound like them? Look for cut asides, missing qualifications, a joke with its pause removed, a claim the footage does not show.

Say which passes you could run. Sampled frames are not watching. Without audio input, mark sound notes as measured, not heard.

## 3. Rank by what the viewer loses

Work down this list. A fault near the top outranks any number near the bottom.

1. **The promise is late, missing or different** from the title and thumbnail. Move the proof up, or change the package.
2. **The viewer gets lost.** An unexplained term, a missing step, a "this" with nothing on screen, two ideas at once.
3. **Nothing new happens.** The point is made twice, the setup outlives its use, a list has equal items at equal length. Cut a whole idea before you shave pauses.
4. **Picture and words disagree.** The graphic shows a different thing, arrives after its line, or gives away the answer early.
5. **It cannot be read or followed.** Small type, short holds, motion during reading, captions over a face or a control.
6. **The sound gets in the way.** Masked words, jumps in level, effects that call attention to themselves.
7. **It looks unfinished.** Uneven margins, mixed styles, abrupt grade changes, stiff movement.

Before you blame pace, find its cause. "Slow" usually means a repeated idea or a missing question. Faster cuts on a repeated idea make a fast, repeated idea.

## 4. Write notes a person can act on

Give at most five **must fix**, five **should fix**, and name two or three things that work and must survive the next pass. Each note has five parts:

- **Time** in the file they can play, start to end.
- **What the viewer experiences**, in plain words.
- **Cause**, the actual decision behind it.
- **Fix**, one concrete change with the words, frame or duration.
- **Cost**: recut, new graphic, reshoot or a line to record.

Separate a defect from your taste. A clipped word is a defect. A colour you would not choose is taste, so label it or leave it out.

**Weak:** "The intro drags. Add some B-roll and make it pop."

**Useful:** "0:00 to 0:21, must fix. You explain why you tested three glues before we see one hold. The title promises the winner. Open on the shelf holding the weights at 4:10, say the first line over it, then go to the test. Cut 0:06 to 0:17, which returns at 1:30 in better words. Recut only."

Keep the fix honest. If the result was never filmed, ask for the shot or change the promise. Never suggest an invented result, number or reaction. Never predict views, clicks or retention.

## 5. Fix in the right order

When the creator wants the changes made, work from big to small: structure, then the cut, then pictures and graphics, then sound, then polish. Polishing a section that is about to go wastes a render. Save each note with `vibe_call` and `vibe_add_note { projectId, timestampSec, text, category }`, apply them through `vibe-edit-feedback`, and look again at each time on the new version.

Do a second critique from the start on the new version, not only at the marked times. A stronger opening can expose a weak middle. Stop when the remaining notes are taste, or when a change would trade one strength for another. Say so and hand it over.

## Before you call it done

Every note has a time that exists in that file, and you looked at the frame or the words there. The top note is the one you would make if you could only make one. If you changed the video, run `vibe-edit-final-review` on the new version.
