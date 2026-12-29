---
name: vibe-edit-sponsor-segue
description: Place a sponsor read where it interrupts least, keep the disclosure and the brand's required words, and return to the topic cleanly.
---

# Vibe Edit: Sponsor Segue

A good read is honest, short and easy to come back from. Unlisted tools go through `vibe_read` for local reads and `vibe_call` for writes.

## 1. Get the requirements

Look in the project notes, then ask one question: "Can you send me the brand's required lines, link or code, and any rule about length or position?" Copy the required words exactly. Without them, keep every word of the read and say which rules you could not check.

## 2. Keep the disclosure plain

- Viewers should hear and see that it is paid **before or as** the read begins. "This part is sponsored by Example Tea" works. "Thanks to our friends" does not.
- A line in the description alone is not enough. Remind the creator to turn on the platform's paid promotion setting. Rules differ by country, so the final wording is theirs.
- Never cut, speed up, cover or lower a disclosure to save time.
- Never add a claim, a price or a personal result. "It helped me sleep" stays only if the speaker said it.

## 3. Find the read and its place

`vibe_find_sponsor_segments { projectId }` returns each read's `start`, `end`, `brand`, `segueInAt`, `returnAt`, `lineBefore` and `lineAfter`. It searches for English phrases such as "brought to you by". It misses reads without them and can catch "thanks to my sister", so read the text.

**Good place:** after the video has given its first real value, on a finished thought, just before a new question.

**Bad place:** between a question and its answer, between a setup and its proof, inside an emotional moment, or in the first 30 seconds unless the agreement says so.

If the line before stops in the middle of an idea, move the read: `{ kind: "move", srcStart, srcEnd, params: { mode: "move", to: "before", toSrc } }`, with `toSrc` at the start of a sentence. Never split a sentence to make room.

## 4. Cut it

- Tighten dead air with `vibe_tighten_range { projectId, startSec, endSec, maxPauseSec: 0.3, apply: false }`. Read the preview, then apply. Leave the required words whole.
- Show the real product being used while it is described. No stock smiles.
- Return on the next topic line. If it opens with "So" or "Anyway", trim that word. If viewers may have lost the thread, keep a short reminder the speaker already said.

**Do you need a card?** A small label with "Sponsor" and the name through the read helps viewers and covers the disclosure on screen. A full card earns its place when the read was filmed somewhere else, or when a code must be copied. It is noise when the speaker has just said the name and the product is in the shot. Mark the change with a plain cut or one short `transition` (`dip_black` or `slide`), under a second.

## 5. Render

Apply cuts with `vibe_apply_cut_feedback { projectId }`, or drop them with `vibe_reset_cuts`. A final render refuses to run while cuts are pending. If the cut was locked, run `vibe_lock_cut_and_master` again. Then time captions and graphics again after the read, since everything behind it may have moved.

## Example

A video about sharpening knives. The read sat between "which stone is best?" and the answer, so viewers felt held back. It moved to after the first knife slices a tomato. "That is the cheap stone. This part is sponsored by Example Tea." A small label stays for the 38 second read, and the code is shown for 5 seconds. It returns on "Now the expensive one." The required line, "steep for four minutes", stayed whole. A spinning logo card came out.

## Before you call it done

- Run `vibe-edit-final-review` checks 1 (joins), 2 (takes), 6 (captions) and 12 (pace) on the exported file. Tell the creator the start, the length and the disclosure words. Say "done" only when the file exists.
- Compare the read with the brand's required lines, word by word. List anything missing.
- Watch from 10 seconds before the read to 10 seconds after. Does the video start again at once?
