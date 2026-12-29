---
name: vibe-edit-graphics-plan
description: Decide from the script which lines get a graphic, which stay on the speaker's face, and what each graphic shows, before anything is built.
---

# Plan the graphics from the words

Finish with one table that says what appears, on which word, why, and what takes it away. Build nothing until the table holds up. Unlisted tools go through `vibe_read` for local reads and `vibe_call` for writes. Check inputs with `vibe_list_tools { name }`.

## 1. Mark every line

Settle the cut first. A plan made on a cut that still moves has to be timed twice. Read `vibe_get_transcript { projectId }` and pass each `nextOffset` as `offset` until it is null. Give every line one mark. Skip none.

**G, graphic.** The line names something the viewer has to hold in mind: a step, a term, a person, a place, an example, a list item, a number that proves something, two things compared, a question the video will answer.

**F, face.** The line argues, reacts, admits, jokes, softens or hands over to the next point. The viewer is judging whether to believe this person, and the face is the evidence. A slow push or a closer crop may fit here. A picture does not.

Test: say the line without the screen. If the listener would ask "which one?" or "what does that look like?", mark G. If they would ask "really?", mark F.

- The second and third sentences about a thing already on screen usually need nothing new. Hold what is there.
- Hands that already act out the point are the graphic. Leave them alone.
- A side comparison the video never returns to stays F.
- When a line is both, split it. "It costs four hours, and I hated every one" is G, then F.

## 2. Find the one object that comes back

Look for something in the script that can carry the whole video: a jar that fills, a route with stops, a shelf that empties, one page that gets marked up. Show it early. Return to it at each chapter in a changed state. End on it finished.

Check: list its states in order. If two neighboring states look the same, the return says nothing, so change the state or skip that visit. If the script offers no honest object, use a plain repeated layout for chapters. A forced metaphor costs more than it gives.

## 3. Set the density

- **Opening:** the densest part. Nearly every line may earn a picture, because the viewer is still deciding. Keep the promise itself on the face or on real proof.
- **Body:** bursts and rests. Two or three quick pictures, then one that stays, or plain face. A new item every three seconds for ten minutes makes everything weigh the same.
- **Payoff:** give the result at least as long as its build-up.
- **Plain face:** on a talking-head video, leave roughly a third of the body with nothing over the speaker, in stretches long enough to feel intended (4 seconds or more). Keep the speaker visible somewhere for 80 to 85% of a long presentation. Shorts can run denser. With no speaker on camera, a held picture does the same job.

These are starting points. A demonstration may hide the speaker for a minute because the hands on the object are the story. An apology may need no graphic at all.

## 4. Write the table

| Words (trigger in bold) | Time | What the viewer sees | Replaces | Removed by | Made with |
| --- | --- | --- | --- | --- | --- |

- **Words:** quote the transcript. The trigger is the exact word the picture belongs to.
- **Time:** source seconds, or plan to place it with `atWord: { phrase, occurrence }`.
- **What the viewer sees:** the settled picture in one sentence, with the exact text on it. "Animated card about pricing" fails. "The receipt, with the delivery line circled" passes.
- **Replaces:** what was on screen before. If the old item stays, name where each one sits.
- **Removed by:** the next idea, a cut, or the end of the list. "After 3 seconds" is a guess. Name an event.

Then run four checks over the whole table:

1. **One idea at a time.** Two new things that need reading never arrive together.
2. **Reading time.** After it settles, a text needs about 1 second plus a third of a second per word, and never under 1.5 seconds. If the next trigger comes sooner, cut words, merge the two rows or drop one.
3. **Variety.** No device twice in a row, and no layout that returns with only the text swapped. Shrink the rows to rough thumbnails: two that share an outline need one redesign.
4. **Honesty.** Every number, name, page and result is real and has a source. If you cannot show the proof, change the words on screen or leave the face.

## 5. Choose what to show, in this order

1. The real thing: the creator's footage, their screen, the object, the actual page or document. Capture a public page with `vibe_web_capture`. Fetch a product mark with `vibe_brand_icon`. Look for a licensed photo with `vibe_find_images`. All three go through `vibe_call`. Follow `vibe-edit-find-sources` for claims.
2. A drawing that shows the verb: flowing, blocking, splitting, growing, falling behind. Mute it. If the picture still explains the point, it earns its place.
3. The speaker's own words, cut to six or fewer over footage. A whole sentence needs a cleared picture.
4. Nothing.

Never plan these:

- One word alone on a line, or a last word that wraps by itself.
- Text that repeats what the captions say at that moment. Show the noun, the number or the picture instead.
- A stock icon beside a word that is already clear. A row of rounded boxes with an icon in each.
- An invented screenshot, post, review, chart value or logo.
- Anything over eyes, mouth, hair or working hands.
- A graphic for "so", "anyway" or "let me explain".

## 6. Fit the shape

**Landscape:** the space beside the speaker is the stage. Use the side they face or gesture to. Check their widest gesture before you place anything. Dense evidence takes the whole frame.

**Vertical:** stack. Subject in one band, graphic in another, captions in their own lane. Apps cover the top, the bottom and the right edge. On a mix with `platform: "all"`, keep everything that must be read between 14% and 73% of the height. Use the middle 80% of the width in the upper part and the middle 60% from about 43% down. Rebuild a landscape graphic for vertical. Shrinking it makes it unreadable.

**End screen:** ask whether the creator adds end cards or points at a spot. Keep that area empty for the last 20 seconds.

## 7. Choose the tool

| Need | Use |
| --- | --- |
| A name, a chapter, a short label | `title`, or `graphic` with `text` and `subtext` |
| A photo, clip or capture | `overlay`, full or `mode: "pip"` |
| Type, lists, counters, diagrams timed to words | An HTML page through `vibe_render_html_graphic` |
| A long sequence with many linked scenes | HyperFrames or Remotion, if set up. Check the Remotion license first |
| A solid object that turns, casts light or collides | Three.js in the HTML page, or `vibe_render_blender_scene` |

Take the simplest row that can show the idea. See `vibe-edit-creative-stack` before you install anything.

## Example

A baker explains flat bread in 40 seconds. Recurring object: a glass jar with a rubber band at the starting line.

| Words | Sees | Replaces | Removed by | Made with |
| --- | --- | --- | --- | --- |
| "Your **yeast** isn't dead" | Face, slight push | | cut | `zoom` |
| "it's **cold**" | Jar, dough level with the band, thermometer at 17 °C | Face | next state | HTML page |
| "Give it four **hours**" | Same jar, dough climbs past the band | Earlier state | "honestly" | same page |
| "**Honestly**, I ignored this for years" | Face | Jar | end | none |

The tempting row was a skull icon on "dead". It would show the wrong idea at the moment she denies it.

## Hand over

Save each approved row with `vibe_add_note { projectId, timestampSec, endTimestampSec, text, category: "motion" }`, in seconds of the rendered cut, so the plan stays with the project. For a planning request, stop here. To build, go to `vibe-edit-motion-craft`, then `vibe-edit-sound-design`.

## Before you call it done

Read only the "sees" column from top to bottom. It should tell the story in order. Count the F lines that got a graphic anyway and give each one a reason or remove it. Once built, run `vibe-edit-final-review` checks 4 (opening), 7 (clearance), 9 (motion) and 12 (pace).
