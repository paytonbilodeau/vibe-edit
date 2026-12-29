---
name: vibe-edit-cuts
description: Choose between a plain cut and twenty core editing techniques, then build, check or skip each one with the exact call.
---

# Twenty cuts and when each earns its place

## Choose first

Write one sentence: "At this moment the viewer needs to ___." Feel the thought continue, see the thing, notice the turn, compare, or rest. Then go down this list and stop at the first yes.

1. Does a plain cut do it? Use the plain cut. It is right most of the time.
2. Is the trouble in the words? Fix the cut with `vibe-edit-dialogue-pass`. A technique placed over a bad join draws attention to it.
3. Does the footage already hold what the technique needs: the action from two sizes, a pan, a high frame rate? If it is missing, choose another.
4. Used in the last minute? Find a new reason or leave it out.

Take the technique away and play the moment again. If nothing is lost, leave it away.

## How to run them

Most entries give one item for the `edits` list:

`vibe_edit_add { projectId, mixId, edits: [ ... ] }`, then `vibe_render_plan { projectId, mixId, mode: "preview", includeProposed: true }`, then `vibe_job { action: "wait", jobId }`.

Edit times are source seconds. For times read off the current cut, add `timeBase: "output"`. Look at both sides of every join with `vibe_extract_frame { projectId, mixId, atSec }`. Keep what works with `vibe_edit_review`. Read `skipped` in the render result: it lists any edit that did not happen. Paths are absolute.

## Keep the thought moving

**1. Jump cut.** Remove the wait inside one shot.
- *Use:* the speaker pauses, restarts or repeats, and the camera is still.
- *Here:* `vibe_cut_span { projectId, srcStart, srcEnd, kept: false, snap: "words" }`, then `vibe_apply_cut_feedback { projectId }`.
- *Check:* first and last sounds of both words are whole. The head does not leap.
- *Skip:* the pause is a reaction, a joke landing or a hand still working.

**2. J-cut.** The next sound arrives about half a second before its picture.
- *Use:* to pull the viewer into the next place or answer.
- *Here:* at a cut you applied, **before the master is locked**, `{ kind: "transition", srcStart, params: { type: "j_cut", offsetSec: 0.5 } }`. It plays the last half second of the removed sound over the old picture, and lips stay in sync after the join. On a locked master, cover the join with a cutaway (4) that ends about 0.5 s after the new voice begins.
- *Check:* that half second is clean and replaces no word you need. If the render lists the edit as skipped, the spare sound is missing.
- *Skip:* the new sound is a mystery without its picture.

**3. L-cut.** The voice carries on for about a second over the next picture.
- *Use:* to see what the words mean, or how someone takes them.
- *Here:* the same call with `type: "l_cut"`, also before the lock. Or start a cutaway (4) before the sentence ends.
- *Check:* the old sound replaces the start of the new shot's sound. Nothing needed may sit there. For two separate files, see `vibe-edit-split-edits`.
- *Skip:* the next shot opens on someone speaking.

## Show proof

**4. Cutaway.** Show the thing just named while the voice continues.
- *Use:* the listener would ask "what does that look like?"
- *Here:* `{ kind: "overlay", srcStart, srcEnd, params: { path, mode: "full", audio: "mute" } }`. `inSec` picks the start point inside the clip.
- *Check:* it arrives with the noun and stays long enough to understand, usually 2 s or more.
- *Skip:* the face is making the argument, or the clip is only loosely related.

**5. Split screen.** Two things at once.
- *Use:* the difference is the point: before and after, or both ends of a call.
- *Here:* `{ kind: "overlay", srcStart, srcEnd, params: { path, mode: "split_lr", audio: "mute" } }`, or `"split_tb"` for vertical. The main picture takes the left or the top.
- *Check:* same scale, same moment, same light. Label the sides. Both halves crop to the centre, so look for lost faces, or add `fit: "contain"`.
- *Skip:* the change is too small to see at half size. Show them one after the other in the same position.

**6. Freeze and name.** Hold a face for about 2 s with a name.
- *Use:* a person enters who matters later.
- *Here:* `{ kind: "freeze", srcStart, params: { durationSec: 2, audio: "continue" } }` with no `srcEnd`, plus `{ kind: "title", srcStart, srcEnd, params: { text, style: "lower_third" } }` at the same times. `audio: "silence"` also stops the main sound.
- *Check:* eyes open, mouth at rest. The hold covers the picture and the video keeps its length, so the picture jumps ahead when it ends. End it on a cut.
- *Skip:* they are in the middle of a word you need to see.

## Join two places

**7. Match cut.** The same shape in the same spot on both sides.
- *Use:* the two things share an idea.
- *Here:* place the second clip as a full `overlay`, with `inSec` set to its matching frame. Prepare its framing first.
- *Check:* compare the two frames at the join: position, size, and also **direction**. A wheel rolling right followed by one rolling left reads as a mistake even when the circles line up.
- *Skip:* only the shape matches and the ideas do not.

**8. Cut on action.** Change shot size halfway through one movement.
- *Use:* a wide and a close shot of the same action.
- *Here:* full `overlay` of the close shot, `inSec` set so the hand is at the same point.
- *Check:* no part of the movement repeats or goes missing. Side and direction hold.
- *Skip:* the two takes used different hands or speeds.

**9. Invisible cut.** Hide the join in a wall, a back or darkness.
- *Use:* two takes should feel like one.
- *Here:* `vibe_cut_span` from the first fully covered frame to the matching covered frame, then `vibe_apply_cut_feedback`.
- *Check:* the tool cannot find the frames for you. Step through both sides. Brightness, blur and room sound continue.
- *Skip:* neither shot is fully covered.

**10. Whip pan.** One swing carries into another.
- *Use:* both shots were filmed swinging the same way.
- *Here:* at a cut join, `{ kind: "transition", srcStart, params: { type: "whip", direction: "left", durationSec: 0.25 } }`.
- *Check:* the tool adds a blur. It cannot create a camera move. It also shortens the video by the overlap, so recheck later cues.
- *Skip:* the cameras stood still.

**11. Cross-cutting.** Two places at the same time.
- *Use:* they are heading for one meeting point.
- *Here:* several full `overlay` edits of the second place, each shorter, `inSec` moving forward each time.
- *Check:* the viewer knows where they are within half a second. Time moves forward in both.
- *Skip:* the two lines never meet.

## Hit a moment

**12. Punch-in.** Jump closer on the key word.
- *Use:* a turn, a confession, the number that changes everything.
- *Here:* `{ kind: "zoom", srcStart, srcEnd, params: { scale: 1.2, rampSec: 0, anchor: { x, y } } }` with the anchor on the eyes. Up to 1.5 for a hard hit.
- *Check:* source width divided by output width is the largest scale that stays sharp. 4K footage in a 1080p video allows 2. Leave on a cut or phrase end.
- *Skip:* the hands are doing the telling.

**13. Smash cut.** Quiet held, then a hard cut to loud.
- *Use:* the second shot contradicts or explodes the first.
- *Here:* `{ kind: "audio_fx", srcStart: 1, srcEnd: 2, params: { mute: true } }` with `{ kind: "overlay", srcStart: 2, srcEnd: 4, params: { path, mode: "full", audio: "replace" } }`.
- *Check:* picture and sound change on one frame. The loud side is safe on headphones.
- *Skip:* the quiet part is under a second. There is nothing to break.

**14. Silent beat.** About half a second of quiet before the big moment.
- *Use:* the viewer already waits for the answer.
- *Here:* `{ kind: "audio_fx", srcStart, srcEnd, params: { gainDb: -18 } }` in a gap between words. Use `mute: true` only if the picture explains the silence.
- *Check:* it can read as a broken file. Hold on a look or a stopped action and leave some room tone. Music and effects play on, so end the bed there yourself.
- *Skip:* an ordinary talking shot, or a second one in the same video.

**15. Text behind the subject.** A short word, three or four letters, behind the head.
- *Use:* one name or number the whole section turns on.
- *Here:* two full `graphic` edits with the same times, `id: "a-word"` for the word and `id: "b-front"` for the subject cut-out with transparency, so the subject draws last. Vibe Edit has no person cut-out tool. Bring a tracked alpha plate from another program.
- *Check:* the word still reads with its middle hidden. Hair edges are clean on every frame.
- *Skip:* you have no clean cut-out for a moving person.

## Change the energy

**16. Montage.** About four moments, same framing, one track.
- *Use:* time or effort passes and the detail does not matter.
- *Here:* `overlay` edits back to back, plus one `{ kind: "music", srcStart, srcEnd, params: { path, gainDb: -9, duck: "none" } }` across them.
- *Check:* each shot adds a step and the last one lands. The original sound stays in, so mute it with `audio_fx` if it distracts.
- *Skip:* a step needs explaining.

**17. Cut to the beat.**
- *Use:* music leads and nobody is speaking.
- *Here:* `vibe_read` with `vibe_detect_beats { projectId, audioPath }`. Beat times count from the start of the file, so add the time where the music edit begins.
- *Check:* change pictures on chosen beats. Every beat turns into a machine.
- *Skip:* it would cut a word or an action short.

**18. Speed ramp.** Fast, slow at the peak, fast.
- *Use:* a real physical peak: a jump, a pour, a strike.
- *Here:* three touching `speed` edits, for example `speed: 2`, `0.5`, `2`, each with `rampSec: 0.5, audio: "mute"`. `rampSec` eases both edges, counted in source seconds. Leave it out for a sudden step.
- *Check:* half speed needs footage at 60 fps or more. Later cues have moved.
- *Skip:* anyone is speaking.

**19. Sound layers.** Room, touch, move.
- *Use:* the shot looks thin or a contact needs weight.
- *Here:* follow `vibe-edit-sound-design`.
- *Check:* each sound has a visible cause and no word is covered.
- *Skip:* the voice is still uneven.

**20. Color.** Correct first, then add mood.
- *Use:* a change of time, place or feeling.
- *Here:* `vibe_read` with `vibe_analyze_color { projectId, atSec }`, then `{ kind: "grade", srcStart, srcEnd, params: { look: { exposure: 0.25 } } }`, using the exposure the reading calls for. Add mood as a second `grade` with a `preset`.
- *Check:* skin looks like skin. Bright areas keep detail. Neighboring shots match.
- *Skip:* the footage already looks right.

## Example

"I tightened it for an hour. It was the wrong bolt." First idea: whip pan, speed ramp and a boom. The need: feel the turn. Final: plain shot of the tightening, silent beat on the stopped hand, plain cut to the face. One technique did it.

## Before you call it done

Name the reason for each technique still in the video. Run `vibe-edit-final-review` checks 1 (joins), 8 (framing), 10 (sound), 11 (picture and file) and 12 (pace). Tell the creator which joins you saw as frames and which sounds nobody has heard.
