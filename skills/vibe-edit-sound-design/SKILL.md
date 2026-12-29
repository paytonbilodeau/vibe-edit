---
name: vibe-edit-sound-design
description: Place effects, room sound, silence and music around a finished voice so each sound has a cause and no word is covered.
---

# Sound design

The voice comes first. Every other sound supports a word, a picture or a feeling, and can be named by what causes it. Work after the cut is locked and mastered with `vibe_lock_cut_and_master`. Unlisted tools go through `vibe_read` for local reads and `vibe_call` for writes.

## 1. Settle the voice

Effects cannot rescue a voice that jumps in level or hums. Run `vibe-edit-audio-cleanup` and `vibe-edit-even-levels` first if they are needed. Repair dialogue before you decorate it.

## 2. List the events

Watch the picture and write one row for each thing a viewer would expect to hear: a lid closes, a page lands, a door swings, a sketch line is drawn, a camera swings across. Give the exact time of **contact** or **fastest movement**. Leave the sound column empty until the list is complete.

Then cut the list. Keep the events that carry meaning and let the rest stay silent. Three or four in a 30 second short is plenty to start. Long talking videos need fewer. If two events fall within half a second, score the more important one.

## 3. Choose by material

Ask what is touching what, how big it is and how hard it hits. Card on wood, cloth over cloth, a switch, a heavy drawer. Small things are shorter, higher and quieter than large ones.

- **Room:** the air of the place. Low, steady and continuous under a scene. Changing it tells the viewer the place changed.
- **Touch:** contacts. A click, a tap, a page, a knock.
- **Move:** air and travel. A cloth sweep, a slide, a rise into a reveal.

A big moment can take one of each: a sweep in, a knock on contact, a short tail in the room. An ordinary moment takes one sound.

`vibe_list_sfx` returns five built-in WAVs with their paths. Use the creator's own recordings or cleared files for the rest. The camera sound from the shot itself is often the best effect you have, and it is free. Write down the source and license of anything imported with `vibe_asset_add`.

- Never use the same file twice in a row. A move that happens three times needs three related sounds, or one sound on the last.
- Leave out bells, dings and chimes unless a real bell is in the picture or the creator asks. Use pops sparingly.
- A sound with only deep bass disappears on a phone. Give it a knock, a rustle or a click as well.

## 4. Land it on the frame

An `sfx` edit starts the **file** at `srcStart`. The part the ear notices often comes later. Put the loudest instant on the event:

`srcStart = event time - time from the start of the file to its loudest point`

| Built-in | Loudest point |
| --- | --- |
| `subtle-click`, `subtle-tick`, `pop` | at the start |
| `paper-slide` | about 0.04 s in |
| `soft-whoosh` | about 0.3 s in |

A page lands at 14.20 s in the source, and the paper slide peaks 0.04 s in. Start it at 14.16. A camera swing that is fastest at 21.00 needs the whoosh at 20.70. `atWord` starts the file on the word, so use it only for sounds that peak at once.

- Hits: within one frame of the contact. Late reads worse than early.
- Sweeps and rises: they begin before the movement and peak at its fastest frame or at the cut.
- When a graphic appears a little before its word, put the hit on the word it marks.
- Let the tail ring out. Set `durationSec` only to shorten a file, and never inside its audible tail.

Add with `vibe_edit_add { projectId, mixId, edits: [{ kind: "sfx", srcStart: 14.16, params: { path, luUnderVoice: 20 } }] }`. Pass `timeBase: "output"` when you measured the time on the current cut.

## 5. Set the levels

| Layer | Start here, under the voice | Change it when |
| --- | --- | --- |
| Effects, phone viewing | 18 to 22 LU | It covers a consonant, or you cannot find it on a phone |
| Effects, quiet long videos | 22 to 27 LU | The scene has gaps where they stand out |
| Music, phone viewing | 22 to 24 LU | A busy track needs more room |
| Finished mix | -16 LUFS, peak at or below -1 dBTP | The destination states another target |

Set `luUnderVoice` in `params` and leave out `gainDb`. Without either, a layer sits at 27 LU, which is quiet. When a hit is buried by a word, raising it only crowds the word. Choose a brighter sound, or move the visible event into the gap after the word. A hit that stands alone in a pause needs less level.

## 6. Use silence on purpose

Quiet before a reveal makes it larger. Quiet after a hard line lets it land. Two rules keep it from sounding like a fault:

- **Leave the room in.** Total digital silence sounds like a dropout. Let the room tone run and drop the other layers.
- **Show a reason.** The picture must hold on something that deserves it: a look, a stopped machine, an open box.

`audio_fx` with `mute` or `gainDb` changes the dialogue track only. Music and effects carry on over it. To clear the bed, end one `music` edit before the pause and start another after it. Keep the pause near half a second and raise it only if the picture carries it.

## 7. Music needs a job

Ask what the music does that the voice and picture do not. Good answers: it carries a montage, sets a time or place, or gives a short a pulse. "It felt empty" usually means the pacing needs work. Long talking videos often need none, so ask first.

In a short, start the bed after the hook, on the cut that ends it, so the first line stands alone. Fade it out before the final words finish or end it on a cut. For ducking, follow `vibe-edit-music-duck`. To cut on a beat, read `vibe_detect_beats { projectId, audioPath }` and compare a few reported beats with the sound before trusting the rest.

## 8. Check mono

Many phones and speakers play one channel. Render a check copy with `vibe_render_plan { projectId, mixId, mode: "preview", channels: "mono" }`. A wide effect that vanishes or turns hollow in mono needs a different file. Keep a single microphone in the center.

## What to say when you cannot hear

`vibe_sound_picture { projectId, mixId, atSec, windowSec: 1 }` shows frames above a level strip, so you can check that a rise sits on the contact. Loudness and peak numbers are measurements too. None of them tells you a sound is pleasant, fits the material or leaves a word clear.

If your app accepts audio and the mix has a saved version, use `vibe_hear { projectId, versionId, atSec, includeAudio: true }`. Otherwise say so plainly: "Timing and levels are measured. Nobody has listened yet. Please check 0:14, 0:21 and 0:33 on a phone speaker." Name the moments. Never write that a mix "sounds good" from numbers.

## Example

A 25 second repair short. The list had eleven events. Four stayed: the panel snapping shut (recorded on camera), a cloth sweep as the view swings to the bench, half a second of bare room before the test, and the motor starting. No music, because the motor is the payoff and a bed would hide its first turn.

## Before you call it done

- Run `vibe-edit-final-review` checks 3 (noise), 10 (sound) and 11 (picture and file). List the moments nobody has heard.
- Every effect has a visible or spoken cause. Delete one with none.
- No file repeats back to back. No tail is chopped at a cut.
- After the final render, read the measured loudness and peak in the job result.
