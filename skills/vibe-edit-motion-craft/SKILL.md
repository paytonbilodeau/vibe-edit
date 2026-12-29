---
name: vibe-edit-motion-craft
description: Build or repair motion graphics so they land on the voice, move with weight, stay readable and survive a frame-by-frame check.
---

# Motion that reads and feels made

Start from a finished plan (`vibe-edit-graphics-plan`). Lay out every scene as a still first. Motion cannot rescue a weak still. Then time it, move it, and step through it. Times are in seconds, so they hold at any frame rate. Match the footage rate. Unlisted tools go through `vibe_read` for local reads and `vibe_call` for writes.

## 1. Time it to the voice

Work from word times: `vibe_get_transcript { projectId, format: "words" }`. If a time looks early or late, check the sound with `vibe_sound_picture`.

| What arrives | Start it |
| --- | --- |
| A sentence that builds word by word | On its first spoken word, then slightly faster than the voice, complete about half a second before the thought ends |
| A label or card | 0.1 to 0.2 s before its word |
| A list row or diagram part | About 0.3 s before its word, one row per item |
| A counter or a drawn line | About 0.5 s before, finishing on the word |
| An answer, a punchline, a strike-through | On the word or up to 0.1 s after. Never early |

- **Settle before the next change.** Finish one entrance before anything else asks for attention. If the words outrun the pictures, merge two pictures.
- **Hold to be read.** After it stops moving, a text needs about 1 second plus a third of a second per word, with a floor of 1.5 s. Three words: 2 s. Nine words: 4 s. Add a second for an unfamiliar name or two numbers to compare. If the voice leaves less, cut words. A passed QA report does not measure this, so count it from the still frame.
- **Read text stands still.** No slow drift, no creeping zoom under it. Life can come from the scene behind it.
- **End held.** Keep the last thing to read up for about a second after the last word.

## 2. Move with weight

| Move | Length | Curve |
| --- | --- | --- |
| Entrance: fast in, long settle | 0.4 to 0.65 s | `cubic-bezier(0.22, 1, 0.36, 1)` |
| Exit: gathers speed and leaves | 0.25 to 0.45 s | `cubic-bezier(0.32, 0, 0.67, 0)` |
| Travel between two held places | 0.5 to 0.8 s | `cubic-bezier(0.65, 0, 0.35, 1)` |

Keep linear for things that really are constant: a belt, a clock hand, a scroll. Built-in `zoom` accepts `ease_in`, `ease_out`, `ease_in_out`, `linear` and `hold`.

- Big things take longer than small ones. Headlines and panels stop dead. Only small light objects may overshoot, once.
- Parts do not stop together. The lead arrives, the rest follows 0.05 to 0.1 s later.
- A strong move is prepared by a small pull the other way, about a twentieth of the distance.
- A thrown object keeps its sideways speed and curves only up and down.

## 3. One camera

Hold, travel, hold. Move the frame only to show something new, and arrive before the viewer must read. Never run a zoom, a pan and a moving label together. For a trip with several stops, start the next leg just before the last one settles, or stop fully and stay. In between looks hesitant.

In one `zoom` edit, repeat a value to hold it: `keyframes: [{ at: 0, scale: 1 }, { at: 0.6, scale: 1.15 }, { at: 3.4, scale: 1.15 }, { at: 4, scale: 1 }]`. A turned or pushed camera sees past the edges, so draw the ground wider than the frame.

## 4. Carry something across

A plain cut is the default. Use a designed transition when two scenes are related and the viewer should feel how. Name the one thing that crosses:

- **Shape:** the round lid becomes the clock face, same size, same place.
- **Direction:** the old scene leaves left, the new one keeps moving left.
- **Object:** the parcel stays while the street changes behind it.
- **Light:** the lamp goes out, the window comes up.

Overlap the exit and the entrance by 0.1 to 0.3 s. Clear, blank, then build is the most common machine-made fault. If nothing crosses, cut. Full-frame color wipes mark large chapter turns, about one a minute at most.

## 5. Bodies and objects that work

Before drawing a person, write down where each arm starts, what it holds and which way the elbow points.

- Arms start at the shoulder, never the chest. Two bones, fixed lengths, for the whole shot. Out of reach means the body moves. The arm never stretches.
- The hand stays on what it holds, turned with it. Count hands in every shot.
- Work goes plan, load, carry, land: the eyes find the box, the knees bend, the weight shifts, the box arrives and the body recovers.
- A planted foot does not slide. Opposite arm and leg swing. The resting arm breathes.
- Cover the hand and the prop with your finger. The arm should still make sense.

Objects fall, tip and stop as their weight says. A tool changes only what it has touched. Rigid things turn or slide out and are never squashed flat. An arrow needs a full head, with one barb on each side, set from the direction of the line's end.

## 6. Type, depth, light

- **Landscape, 1080 high:** headlines 65 to 130 px, labels 38 to 54, nothing essential under 27. **Vertical, 1080 wide:** headlines 80 or more, labels 48 or more.
- Break lines by meaning. Never leave one word alone on a line. Keep a number with its unit.
- Two type sizes and one accent color per scene. The accent always means the same thing.
- One light direction. Shadows take a dark tint of the ground. Things that touch share a contact shadow.
- Get depth from overlap, size and focus. Glow belongs to things that give off light.
- Hold the look steady (type, palette, light, curves). Vary staging, scale and the way things arrive.

## 7. Render the same frame every time

An HTML page must draw any moment from the time it is given, in `window.vibeSeek(sec)`. No clocks, no running CSS animations, no unseeded random numbers. Frame 90 rendered alone must equal frame 90 in the full render. Load fonts before drawing.

1. Check the stills: `vibe_render_html_graphic { projectId, htmlPath, width, height, fps, durationSec, previewOnly: true, checkTimes: [0.2, 1, 2.5], overSec }`. `overSec` puts the samples over the footage at that second. Read the clipping report.
2. Render it, wait with `vibe_job`, then add the file as a `graphic` with `vibe_edit_add` and `params: { path, mode: "full" }`. A full-frame plate gets no automatic fade, and it disappears when the file ends. Draw the exit into it and make it as long as its slot.

## 8. Look at every frame that moves

Render with `vibe_render_plan { projectId, mixId, mode: "preview", includeProposed: true }`. If you render only a `range`, times in the checks below count from the start of that range.

1. **Settled scenes.** `vibe_extract_frame { projectId, mixId, atSec }` once per scene, after it settles. Look at them side by side. Two scenes with the same outline need one redesign.
2. **Each transition.** `vibe_contact_sheet { projectId, mixId, startSec, endSec, count: 24, columns: 6 }` over about 0.8 s shows nearly every frame at 30 fps. Follow one edge through it.
3. **Phone size.** The same settled frames with `maxWidth: 360`. Read every word without zooming in.
4. **Muted, normal speed.** Ask the creator if you cannot watch playback, and say so.

| You see | Do this |
| --- | --- |
| An empty frame between scenes | Start the entrance before the exit ends |
| Speed drops just before a cut | Use the exit curve and let the cut take it at full speed |
| A corner of the next scene peeks in | Start it fully outside the frame |
| An object steps or shakes in slow motion | Move it with a transform in fractions of a pixel |
| Doubled edges on fast movement | Shorten the distance, add real motion blur, or cut |
| A whole scene is frozen for seconds | Give it one slow true motion: steam, a hand, a light |
| A label sits on the face as the camera moves | Clear the label first, then move |
| Light flickers more than three times a second | Take flashes out. It can harm viewers |

Repair, render and look again. Expect about three rounds.

## Example

"The valve sticks, so the tank never empties." First try: the word STUCK bounces in, then a tank fades up. Better: the tank is on screen already. On "sticks" the valve handle turns a quarter and stops hard. The water line sinks, slows and halts above the bottom. On "never" a short mark is drawn at that level. It holds for two seconds. No headline was needed.

## Before you call it done

Confirm each edit ID is in `rendered` in the job result. Run `vibe-edit-final-review` checks 7 (clearance), 8 (framing), 9 (motion) and 11 (picture and file). Report any transition you did not step through.
