---
name: vibe-edit-multicam
description: Sync a conversation filmed on two or more cameras, make a first pass of angle switches and correct it by hand. Use only when real extra camera files exist.
---

# Vibe Edit: Multi-Camera Editing

Show the person the viewer needs to see at that moment. Often that is the speaker. Sometimes it is the person listening. Unlisted tools go through `vibe_read` for local reads and `vibe_call` for writes.

**One camera file? Stop here.** Use `vibe-edit-podcast` and hold the shot. Never make a second angle from another moment of the talk.

## 1. Map the room

Note which file is the wide shot, which are the close shots and which voice each microphone hears best. The project source is camera 0. List only the other files in `cameraPaths`. Set `masterIndex` to the camera with the cleanest sound of the **whole** conversation. Its sound, length and frame size become the output.

## 2. Prove the sync

Run `vibe_sync_audio { projectId, referencePath, secondaryPath }` for each camera against the master. Check `synced`, `offsetSec` and `driftMsPerMinute`. A drift of 15 ms per minute is almost half a second wrong after half an hour. Stop on missing common sound or drift that would pull lips a frame out, and get aligned files. Then compare the angles in the same light with `vibe_analyze_color`. Correct a camera that differs before you switch: to correct a camera, make a project from that camera's file, run `vibe_match_color` with the main camera as `referencePath`, render the returned look or LUT with `vibe_apply_grade`, and use that output path in `cameraPaths`.

## 3. Make the first pass

`vibe_multicam_switch { projectId, cameraPaths, masterIndex, switchMinSec: 4, autoSync: true }`, then `vibe_job { action: "wait", jobId }`. Read `switches` and `offsetsSec`.

Know what it does. It divides time into blocks of `switchMinSec` and shows the camera whose own sound is loudest in each. So:

- Switches can land inside a sentence.
- One loud microphone can win every block. If `switches` has one entry, that is why.
- It cannot tell a wide shot from a close one, and it never chooses a listener.

## 4. Correct it by hand

Go through `switches` beside the transcript and list the changes.

| Moment | Show |
| --- | --- |
| The opening, a new topic, people moving | Wide |
| A thought being developed | The speaker, usually 4 to 12 s, longer when they hold you |
| A hard question | The person being asked, as it lands |
| Doubt, a smile, tears, a held laugh | The listener, for 2 to 4 s, then back before the next key line |
| Crosstalk or shared laughter | Wide |
| A confession, a number, the end of a joke | Stay. Do not cut away |

Ignore a quick "yes". Never leave a shot under 1 s, including a short tail. Change angle in the breath between phrases, or just after the new voice begins.

To force an angle, open the switched export as a new project and add the camera you want over it:

`{ kind: "overlay", srcStart, srcEnd, params: { path, mode: "full", audio: "mute", inSec } }`, where `inSec` is `srcStart` minus that camera's value in `offsetsSec`.

No wide shot? For crosstalk or shared laughter, use `mode: "split_lr"` to show both people, and check that neither face is cropped.

Do this **before** you cut the dialogue. An overlay plays straight through a cut, and the lips drift. Check three with `vibe_sound_picture`. Keep them with `vibe_edit_review`, render `vibe_render_plan` with `mode: "final"`, and start the dialogue edit in a new project from that file.

If most switches need fixing, raise `switchMinSec` and run it again, or start from the wide shot and add only the angles you want.

## Example

Two hosts and a wide shot. The automatic pass gave 31 switches, nine of them on "right" and "mm-hm". Those came out. At 12:40 one host says, "I nearly sold the shop." The pass stayed there. A 3 second overlay of the partner, who did not know, went in after the sentence ended. The picture now shows what the line cost.

## Before you call it done

- Run `vibe-edit-final-review` checks 8 (framing), 10 (sound) and 11 (picture and file) on the switched file. Say "done" only when it exists and you list any angle you could not confirm.
- Look at `vibe-edit contact-sheet <file> --mode scene --out angles.jpg` and at frames on both sides of each corrected switch.
- Check lips near the start, the middle and the end. If you cannot play video, give the creator those three times.
- Room sound does not change when the picture does.
