---
name: vibe-edit-product-demo
description: Edit a product walkthrough, launch video or app demo so viewers see it work before they are asked to believe it.
---

# Vibe Edit: Product Demo and Launch

Show the result, then explain it. Unlisted tools go through `vibe_read` for local reads and `vibe_call` for writes. For teaching each step, use `vibe-edit-tutorial`.

## 1. Pair each claim with proof

Read the whole transcript and list the claims. Beside each one, write the time where the footage **shows** it.

| Claim | Proof in the footage | Decision |
| --- | --- | --- |
| "Finds any receipt" | Search typed, receipt opens, 6:12 | Show it, then say it |
| "Saves hours" | None | Cut the line, or ask for a real timing |

A claim with no proof is cut, softened by the speaker's own words, or flagged. Never add a number, a review, a logo or a faked screen to fill the gap.

## 2. Put the result first

- Open on the finished result or the problem being solved, inside five seconds. The interface comes after the outcome.
- Then one line: who it is for and what it does.
- Then one real task from start to finish. One complete task beats a tour of eight features.
- Then the honest limit: price, what it needs, what it does not do. Keep it if the speaker said it.
- End on the result again and one next step.

Cut with `vibe_run_first_cut { projectId, cutLevel: "balanced" }`. Use `tight` for a short launch video. The first cut can remove silent clicks and typing, so compare `vibe_get_project { projectId, include: ["cutRanges"] }` with the screen and bring actions back using `vibe_cut_span` with `kept: true`.

## 3. Keep the screen readable

- Look at `vibe_extract_frame { projectId, atSec, maxWidth: 360 }`. If you cannot read the control being used, move closer.
- **Zoom for the click, widen for the result.** A tight zoom on a button hides the thing that changed. If both do not fit, show the whole window first and cut to the result when it appears.
- Arrive before the pointer acts. Hold one framing through related clicks. No drifting zoom while someone reads.
- Follow `vibe-edit-frame-screen`. `vibe_detect_screen_activity { projectId, versionId: "source" }` gives a starting area and the idle spans.
- For before and after, an `overlay` with `mode: "split_lr"` puts both side by side. Use it only if the change is clear at half size.
- One callout at a time, on the control it names, gone when the action is done. Leave the pointer visible.
- Cover private names, emails and keys through their last visible frame.

## 4. Keep one wait

Cut dead loading time with `vibe-edit-speed-waits`. If speed is the promise, keep **one** wait in real time with nothing removed and say so on screen. If other waits are shortened, say that too. A demo that looks faster than the product costs trust.

## 5. Music and motion

- Music is optional. Master the voice first with `vibe_lock_cut_and_master`, then add a `music` edit about 27 LU under it, or 22 to 24 for a phone video (`vibe-edit-music-duck`).
- With a track, put the one big reveal on a strong beat from `vibe_detect_beats`. Leave the clicks alone.
- Plain cuts between steps. A transition may mark the move from problem to result.
- Animated graphics explain what the screen cannot show. Plan them with `vibe-edit-graphics-plan`. Never cover the real interface with a drawing of it.

## Example

A tool that sorts receipts. The first draft opened on a logo, then "the smartest way to manage your money", then the settings page. The new one opens on a shoebox of paper beside a finished sheet with 41 rows. "This box became this list while I made tea." Then one receipt goes in, shown whole. The zoom covers the scan button, then widens as the row appears. The 9 second scan plays in full with the label "real time". "Smartest" went, since nothing proved it.

## Before you call it done

- Run `vibe-edit-final-review` checks 4 (opening), 8 (framing), 9 (motion), 10 (sound) and 11 (picture and file) on the exported file. Say "done" only when it exists and differs from the recording.
- Every number and claim on screen is said in the video or has a source.
- Every action shows its result. Every label reads at phone size.
- Overlays stay fully visible through the last frame before a cut. A `title` and a small overlay fade by default, so set `fadeSec: 0` when they end on one.
