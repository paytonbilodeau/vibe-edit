---
name: vibe-edit-split-edits
description: Let the next voice start early or the last voice carry over at a cut. Use for J-cuts and L-cuts in conversations, interviews and changes of place.
---

# Vibe Edit: Split Edits (J and L Cuts)

In a plain cut, picture and sound change together. In a split edit, one of them goes first. Most joins should stay plain. Unlisted tools go through `vibe_read` for local reads and `vibe_call` for writes.

## 1. Does this join need one?

| Cut | What happens | Use it when |
| --- | --- | --- |
| J-cut | The next sound starts 0.3 to 0.8 s before its picture | An answer lands while we still see the person who asked. A new place pulls us in |
| L-cut | The old voice runs 0.4 to 1.0 s over the next picture | We want to see how someone takes the words, or the thing they describe |

Skip it when:

- **The same face is on both sides.** Lips move without their words, and it looks like a sync fault.
- The viewer has not met the new voice yet and cannot tell who is talking.
- The early sound covers the last word, or two voices overlap.
- You used one at the last join. As a habit it turns into fog.

## 2. Pick the route

**A. Cover the join. Works at any time and keeps lips in sync.** Use it when you have a listener shot or footage to lay over a continuous voice. Add a full `overlay` with `audio: "mute"`:

- For a J-cut, end the overlay about half a second **after** the new voice begins.
- For an L-cut, start it about half a second **before** the old line ends.

A listener shot must come from that same moment. A nod borrowed from another answer is a false reaction. After a lock, match the overlay's color yourself, since the lock grades only the main recording.

**B. Split the sound in the plan. Before the cut is locked.** Render the cut with `vibe_apply_cut_feedback`, then add this at a join between two shots of the same recording:

`{ kind: "transition", srcStart, params: { type: "j_cut", offsetSec: 0.5 } }`, or `type: "l_cut"`.

The extra sound comes from **the part you cut out between the two shots**, so place the cut edges for it first with `vibe_cut_span`:

- J-cut: start the second shot's picture half a second after its voice begins. Let the first shot's picture run half a second past its last word, because that stretch of its sound is replaced.
- L-cut: leave the first shot half a second before its sentence ends. Give the second shot a quiet start, because its first half second of sound is replaced.

`vibe_review_cut` may flag the trimmed words. Accept that at this join only after the preview has them whole. Length and lip sync stay the same. It needs enough removed recording between the shots, both at normal speed and in their original order. A lock makes a mastered file with no spare sound, so the split is then skipped. If the voice needs cleaning, use route A after the lock.

**C. Join two separate files. Writes a new file.** `vibe_split_edit { projectId, secondClipPath, mode: "j_cut", offsetSec: 0.5 }`, then `vibe_job { action: "wait", jobId }`.

- `j_cut` moves the second clip's sound earlier for its **whole length** and trims the end of its picture. Never use it when lips are visible.
- `l_cut` drops the start of the second clip's sound. Nothing needed may sit there.
- Both clips need sound. The offset stops at 40% of the shorter clip.
- The result is outside your project. Its cuts, captions and plan do not follow. To keep editing, open the returned path with `vibe_create_project`. Do this step before captions and graphics.

## 3. Check the join

Preview with `vibe_render_plan { projectId, mode: "preview", includeProposed: true }`. Read `skipped` in the result for a split that did not happen. Look at `vibe_sound_picture { projectId, mixId: "main", atSec, windowSec: 2 }`: the level change and the picture change should sit apart by the amount you chose. Use `vibe_hear` if your app accepts audio. If not, give the creator the exact time to listen to. Then time captions and graphics again near the join.

## Example

An interviewer asks a baker, "Would you do it again?" With a plain cut, the answer felt like a new topic. Now her "No" is heard over the interviewer's face, and the picture reaches her for "but I would do it sooner." Route A did it: the interviewer's camera covers the join until 0.4 s after "No" begins. A second split two lines later came out, because viewers had to work out who was speaking.

## Before you call it done

- Run `vibe-edit-final-review` checks 1 (joins), 3 (noise) and 11 (picture and file) on the final file. Say "done" only when that file exists and holds the split.
- Name what each split lets the viewer see or hear. No reason, plain cut.
