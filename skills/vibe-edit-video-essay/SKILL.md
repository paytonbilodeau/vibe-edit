---
name: vibe-edit-video-essay
description: Edit a narrated essay or documentary so each claim has evidence and each section moves the argument. Use when narration leads over archive, interviews, images or drawings.
---

# Vibe Edit: Documentary and Video Essay

The narration makes an argument. Every picture either proves it, explains it or gives the viewer time to feel it. Unlisted tools go through `vibe_read` for local reads and `vibe_call` for writes.

## 1. Map the argument

Read all of `vibe_get_transcript { projectId, scope: "all" }`, following each `nextOffset`. Write one row per section:

| Section | What it claims | What it needs | Leads to |
| --- | --- | --- | --- |

Join the rows with "but" or "so". If only "and then" fits, that section is a list item: move it, merge it or cut it. Mark where the essay answers its best objection. If it never does, tell the creator.

## 2. Give each claim the right evidence

| The line says | Show |
| --- | --- |
| This happened | The original footage, photo or page, with its date |
| Someone said it | Their own voice or the exact words in context |
| It grew, fell or differs | A plain chart with units and source |
| It works like this | A drawing that shows the mechanism |
| I think, I felt, I was wrong | The narrator's face, a place, or a held image |

- Name a stand-in as a stand-in. Footage of another year, city or person must not pass as the real one.
- Skip literal pictures. A pile of coins on the word "money" tells nobody anything.
- Let one good image stay for 6 to 10 seconds and direct the eye inside it. Five weak ones in that time say you had nothing.
- Follow `vibe-edit-find-sources` to check a claim, and `vibe-edit-graphics-plan` before you draw.

## 3. Archive and rights

Keep a list with every borrowed item: owner, link, license, time used. `vibe_find_images` returns license and credit terms, and `vibe_asset_download` saves them with the file. Being online does not make something free to use. Fair use and similar rules depend on the country and the case, so state the facts and leave the decision to the creator. Use the shortest part that carries the point. If an item is not cleared, draw it, describe it or stay on the narrator.

## 4. Cut for thought

- Use `vibe_run_first_cut { projectId, cutLevel: "balanced" }`, or `conservative` when the pauses are deliberate.
- **Keep silence** after a question, a loss, a hard number and before the answer. One or two seconds is long. Keep room tone or a natural sound under it, so it does not read as a fault.
- Music has a job in some sections and none in others. End it before the most serious line. Start a score about 27 LU under the voice with `vibe-edit-music-duck`.
- Plain cuts inside a section. A short dissolve can show passing time. Interview into picture works well as an L-cut (`vibe-edit-split-edits`).

## 5. Chapter cards

Use a card when the subject, period or place changes and a viewer who looked away would be lost. Skip it when the next line already announces the change, when sections run under about 90 seconds, or when the card only says "Part 2". Name the idea: "The bridge nobody checked". Two to three seconds, then straight into a picture.

## 6. One look

Archive should look like archive. Match the footage you control with `vibe_match_color` and grade lightly. `film_matte` and `warm_editorial` are available presets. Neither one is a default, and a warm tint on evidence can change what it says.

## Example

An essay says a town's river moved because of one mill. The first draft ran drone shots under every line. New map: the claim, then the 1911 survey map held for eight seconds while the old line is traced, **but** a flood came the same year, **so** the flood record is shown and answered. The narrator's admission, "I had this backwards for a year", stays on their face in silence. Two chapter cards became none, because the maps already showed the dates.

## Before you call it done

- Run `vibe-edit-final-review` checks 2 (takes), 4 (opening), 5 (ending), 9 (motion), 10 (sound) and 12 (pace) on the exported file. Say "done" only when it exists and plays.
- Read only the claims in order. The argument stands without the pictures.
- Every number on screen is in the narration or has a source. Every borrowed item is on the rights list, and you handed over that list.
