---
name: vibe-edit-vlog
description: Shape personal footage into one story with a question, a turn and an answer. Use for vlogs, travel, a day in the life and behind the scenes videos.
---

# Vibe Edit: Vlog and Lifestyle Story

People keep watching a vlog to find out how something turns out. Find that first, then cut. Unlisted tools go through `vibe_read` for local reads and `vibe_call` for writes.

## 1. Look at everything

- One project holds one source file. For many clips, list them in the order they were filmed, join them into one new file with FFmpeg (same size, frame rate and 48 kHz sound) and keep the originals.
- See the day before you cut it: `vibe_contact_sheet { projectId, versionId: "source", mode: "scene", count: 24 }`, in several time ranges if it is long.
- Run `vibe_run_first_cut { projectId, cutLevel: "balanced" }`, or `conservative` for a slow, quiet day. **It removes silence, and in a vlog the silence is often the view.** Read the removed ranges with `vibe_get_project { projectId, include: ["cutRanges"] }`. Bring back arrivals, faces and quiet work with `vibe_cut_span { projectId, srcStart, srcEnd, kept: true }`.

## 2. Write the story in three lines

- **Question:** what does this person want, or worry about, today?
- **Turn:** the moment the plan changes.
- **Answer:** what happened in the end.

A small question is fine: "Will the cake survive the bus?" If the footage holds none, build around one place or one task and keep it short. Never invent trouble or move a reaction to an event it did not belong to.

## 3. Sort every moment

| Moment | Test | What to do |
| --- | --- | --- |
| Story | It changes the answer: a choice, an obstacle, a reaction, a result | Keep it whole |
| Texture | It tells us where we are or how it felt | Best one or two per place, 2 to 4 s each |
| Filler | Remove it and nothing later is lost | Cut it: greetings, packing, the plan told twice |

Give the turn the most time. Equal time for every hour of the day makes a diary.

## 4. Cut it

- **Open on the question** or a glimpse of the trouble, inside ten seconds. Keep the answer hidden. Skip the hello.
- **New place:** one picture that says where, then a person doing something.
- **Cover a jump** with footage when it breaks one continuous thought and the footage shows what is being said. **Leave it bare** when time passed, a joke lands or the speaker changes their mind. A random sunset over a bad sentence hides nothing. Cut the sentence.
- **Reactions:** start before the face changes and stay until it settles. Keep the beat before a joke and after a question.
- Join places with a plain cut. Let the next place be heard first only when that helps (`vibe-edit-split-edits`).

## 5. Sound before music

- Give each new place a second or two of its own sound before anyone talks: a door, a train, a kitchen.
- Use music for travel and passing time. **Stop it** when somebody says something that matters, when they arrive, and at the turn. Stop on a cut or a visible action.
- No song? Finish without one. See `vibe-edit-music-duck`.

## 6. Match the days

Compare scenes with `vibe_analyze_color { projectId, atSec }`. Fix a shot that is too dark or too blue with a `grade` edit over its range. For a stubborn shot, `vibe_match_color { projectId, referencePath, atSec, refAtSec }` measures it against a good one. Let night look like night.

## Example

Moving a piano, one day, 90 minutes of clips. The first draft opened on coffee and the van, with a song from start to end. The new one opens on a tape measure: the door is 4 cm too narrow. Turn: a neighbor lifts the door off its hinges. Six silent seconds stay while they stare at the gap. Lunch and two route explanations go. Music plays only on the drive and stops when the van opens.

## Before you call it done

- Run `vibe-edit-final-review` checks 1 (joins), 3 (noise), 4 (opening), 5 (ending), 10 (sound) and 12 (pace) on the exported file. Say "done" only when that file exists, opens and is a different edit from the source.
- Tell the story in one sentence. If you need "and then" three times, cut again.
- Every caption, title and overlay was timed again after the last cut change.
