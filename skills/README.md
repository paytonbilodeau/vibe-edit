# Vibe Edit skills

Each folder holds one plain Markdown `SKILL.md`. A skill tells your AI how to do one editing job with Vibe Edit's MCP tools or CLI, and what to check before it calls the job done.

## Install and run

- `vibe-edit setup` installs the core skills into every AI app it finds. `vibe-edit install-skills` does only that step, and `vibe-edit install-skills all` installs every skill. `--target <client>` picks one app and `--dry-run` shows the plan. See [docs/SETUP.md](../docs/SETUP.md#skills) for each app's skills folder.
- **Slash name:** in an AI app that reads skill folders, run a skill by its folder name, for example `/vibe-edit-short`. Apps that support MCP prompts list the same names as prompts from the `vibe-edit` server.
- **Any app:** the MCP tools `vibe_list_skills` and `vibe_get_skill { name }` load any skill by name.
- **Studio:** type `/` in the note box for the short commands in the last column. They queue a note that asks for that job.

Every recipe ends with `vibe-edit-final-review`, the check before export.

## Updating safely

Run `vibe-edit install-skills all --target agents --dry-run` to preview changes in the shared skills folder. Omit `--dry-run` to apply them. Edited or unrecognized copies, linked folders and folders with extra files stay in place. The result names the local copies kept. Backups of replaced copies go under the library's `backups/skills/` folder.

The installer checks the last installed SHA-256 for each destination. For older installs without a receipt, `retired.json` lists known SKILL.md hashes by folder under `previous`. When retiring a skill, list its released hashes under `retired`. Only an exact match for an explicitly retired name can be removed during an all-skills install.

## Core skills

Installed by `vibe-edit setup` and by `vibe-edit install-skills`. Together they cover one full edit.

| Skill (slash name) | What it does | Studio |
| --- | --- | --- |
| [`vibe-edit`](vibe-edit/SKILL.md) | The whole edit loop: first look, pace, first cut, takes and fillers as proposals, exact word and span cuts, review copies, notes, lock and master, captions and music on a mix, loudness, delivery. Loads any recipe, such as `vibe-edit-short`, with `vibe_get_skill`. | |
| [`vibe-edit-dialogue-pass`](vibe-edit-dialogue-pass/SKILL.md) | The cut itself: pauses, breaths, false starts, takes, fillers and every join, without clipping words. | |
| [`vibe-edit-audio-cleanup`](vibe-edit-audio-cleanup/SKILL.md) | Measure, pick the mic profile, master the voice once to -16 LUFS and -1 dBTP in mono, and check the encoded file. | `/audio-cleanup` |
| [`vibe-edit-captions`](vibe-edit-captions/SKILL.md) | Fix the transcript, then captions timed on the voice, one short line on vertical video, inside the safe zone. SRT and WebVTT files too. | `/captions`, `/fix-words` |
| [`vibe-edit-feedback`](vibe-edit-feedback/SKILL.md) | Import vibe-note files from Vibe Feedback or the Studio, apply each note with the right tool, check every noted moment and save lasting rules. | |
| [`vibe-edit-final-review`](vibe-edit-final-review/SKILL.md) | Twelve checks before export, each run with the tool that measures it and reported as checked, fixed or not checked. | |

## Formats

| Skill (slash name) | What it does | Studio |
| --- | --- | --- |
| [`vibe-edit-short`](vibe-edit-short/SKILL.md) | A standalone 9:16 short: face detection checked first, hook on the first frame, tight cuts, voice locked again after every cut change, captions over the whole short in the clear band, punch-ins that hold, a hook card and simple beat graphics, a licensed music bed, loudness and QA on the final file. | `/short` |
| [`vibe-edit-talking-head`](vibe-edit-talking-head/SKILL.md) | A long talking-head video: protect the opening, compare whole takes, a second pass inside every phrase, a fast review copy, then finishing on the locked timing. | |
| [`vibe-edit-tutorial`](vibe-edit-tutorial/SKILL.md) | A screen-recording tutorial: action and result on the spoken beat, waits cut or sped up, readable frames, private details checked. | |
| [`vibe-edit-clips`](vibe-edit-clips/SKILL.md) | Standalone vertical clips from a finished long video, without touching the main edit. | |
| [`vibe-edit-podcast`](vibe-edit-podcast/SKILL.md) | Podcasts and interviews: sync cameras and mics, match colour, switch angles, J and L cuts. | |
| [`vibe-edit-product-demo`](vibe-edit-product-demo/SKILL.md) | A product demo or launch video that leads with the result. | |
| [`vibe-edit-video-essay`](vibe-edit-video-essay/SKILL.md) | A narrated documentary or essay with steady pacing, a consistent grade and chapter cards. | |
| [`vibe-edit-vlog`](vibe-edit-vlog/SKILL.md) | A vlog: A-roll, B-roll, natural sound and music, with colour matched across locations. | |
| [`vibe-edit-commentary`](vibe-edit-commentary/SKILL.md) | A reaction or commentary video: trim watching time, balance two audio sources, picture in picture. | |
| [`vibe-edit-highlight-reel`](vibe-edit-highlight-reel/SKILL.md) | A montage cut on the beat of a music track. | |

## Cutting and pacing

| Skill (slash name) | What it does | Studio |
| --- | --- | --- |
| [`vibe-edit-tighten-pauses`](vibe-edit-tighten-pauses/SKILL.md) | Shorten the pauses in one stretch of the cut only. | `/tighten` |
| [`vibe-edit-hook-fit`](vibe-edit-hook-fit/SKILL.md) | Open on a strong hook and fit the cut to a target length by dropping whole sentences. | |
| [`vibe-edit-sponsor-segue`](vibe-edit-sponsor-segue/SKILL.md) | Find a sponsor read and land clean segues in and out. | |
| [`vibe-edit-speed-waits`](vibe-edit-speed-waits/SKILL.md) | Speed through installs, renders and loading screens while speech stays at normal speed. | `/speed-up` |
| [`vibe-edit-split-edits`](vibe-edit-split-edits/SKILL.md) | J and L cuts so a voice leads into or carries over the next shot. | `/split-edit` |
| [`vibe-edit-multicam`](vibe-edit-multicam/SKILL.md) | Sync two or more cameras by audio and switch to the active speaker. | |

## Sound and colour

| Skill (slash name) | What it does | Studio |
| --- | --- | --- |
| [`vibe-edit-even-levels`](vibe-edit-even-levels/SKILL.md) | Ride each spoken phrase toward one level, with every move in a pause, before the master. | |
| [`vibe-edit-music-duck`](vibe-edit-music-duck/SKILL.md) | A music bed and effects about 27 LU under the voice, checked on the final mix. | `/music-under-speech` |
| [`vibe-edit-color-grade`](vibe-edit-color-grade/SKILL.md) | Log conversion, scopes, Look presets, `.cube` LUTs and shot matching, with a light touch on footage that is not log. | `/match-color` |

## Framing, graphics and style

| Skill (slash name) | What it does | Studio |
| --- | --- | --- |
| [`vibe-edit-find-sources`](vibe-edit-find-sources/SKILL.md) | Check a claim against the original source and keep its attribution visible. | |
| [`vibe-edit-frame-screen`](vibe-edit-frame-screen/SKILL.md) | Frame the action and result in a screen recording at a readable size. | |
| [`vibe-edit-punch-in`](vibe-edit-punch-in/SKILL.md) | Subtle punch-ins that pivot on the eyes and land on existing cuts or strong lines. | `/punch-in` |
| [`vibe-edit-b-roll-pip`](vibe-edit-b-roll-pip/SKILL.md) | B-roll, picture in picture and split screens that cover no text, face or action. | `/b-roll` |
| [`vibe-edit-transitions`](vibe-edit-transitions/SKILL.md) | Transitions only at real shifts, with full-frame wipes kept rare. | `/transition` |
| [`vibe-edit-motion-3d`](vibe-edit-motion-3d/SKILL.md) | HTML, Three.js and Blender graphics rendered as alpha plates, previewed over the footage first. | `/motion-graphic` |
| [`vibe-edit-style-lock`](vibe-edit-style-lock/SKILL.md) | Save a visual style (palette, type, cards, pacing, never list) as style tokens and a skill. | |
| [`vibe-edit-reverse-style`](vibe-edit-reverse-style/SKILL.md) | Measure a reference video's structure and pacing and turn it into an original style. | |

## Setup

| Skill (slash name) | What it does | Studio |
| --- | --- | --- |
| [`vibe-edit-creative-stack`](vibe-edit-creative-stack/SKILL.md) | Check, install and repair the local tools, prove a renderer works, and connect an AI app. | |

Any AI can build the [Vibe Feedback](https://github.com/paytonbilodeau/vibe-feedback) review page from its repository. Export a vibe-note file from the page and load it with `vibe-edit-feedback`.
