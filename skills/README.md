# Vibe Edit skills

Each folder holds one plain Markdown `SKILL.md`. A skill tells your AI how to do one editing job with Vibe Edit's MCP tools or CLI, and what to check before it calls the job done.

## Use the skills

Ask your AI to [set up Vibe Edit](../README.md). The installer requests the full collection for the current client when it supports skills. Every recipe also works from the runtime's `skills` folder. MCP clients can read `vibe_list_skills` and `vibe_get_skill { name }`. Start with a plain request. A slash command is optional.

## Updating safely

Run `vibe-edit install-skills all --target agents --dry-run` to preview changes in the shared skills folder. Omit `--dry-run` to apply them. Edited or unrecognized copies, linked folders and folders with extra files stay in place. The result names the local copies kept. Backups of replaced copies go under the library's `backups/skills/` folder.

The installer checks the last installed SHA-256 for each destination. For older installs without a receipt, `retired.json` lists known SKILL.md hashes by folder under `previous`. When retiring a skill, list its released hashes under `retired`. Only an exact match for an explicitly retired name can be removed during an all-skills install.

## Core skills

These six cover one full edit. The other recipes add specific decisions and checks.

| Skill (slash name) | What it does |
| --- | --- |
| [`vibe-edit`](vibe-edit/SKILL.md) | The whole edit loop: first look, pace, first cut, takes and fillers as proposals, exact word and span cuts, review copies, notes, lock and master, captions and music on a mix, loudness, delivery. Loads any recipe, such as `vibe-edit-short`, with `vibe_get_skill`. |
| [`vibe-edit-dialogue-pass`](vibe-edit-dialogue-pass/SKILL.md) | The cut itself: pauses, breaths, false starts, takes, fillers and every join, without clipping words. |
| [`vibe-edit-audio-cleanup`](vibe-edit-audio-cleanup/SKILL.md) | Measure, pick the mic profile, master the voice once to -16 LUFS and -1 dBTP in mono, and check the encoded file. |
| [`vibe-edit-captions`](vibe-edit-captions/SKILL.md) | Fix the transcript, then captions timed on the voice, one short line on vertical video, inside the safe zone. SRT and WebVTT files too. |
| [`vibe-edit-feedback`](vibe-edit-feedback/SKILL.md) | Turn exact or vague notes into the right change, fix the cause everywhere it appears, check each one and save only approved preferences. |
| [`vibe-edit-final-review`](vibe-edit-final-review/SKILL.md) | Twelve checks before export, each run with the tool that measures it and reported as checked, fixed or not checked. |

## Help and direction

| Skill (slash name) | What it does |
| --- | --- |
| [`vibe-edit-coach`](vibe-edit-coach/SKILL.md) | Walk a creator from "where do I start" through filming, the first edit and upload day, one step at a time. |
| [`vibe-edit-critique`](vibe-edit-critique/SKILL.md) | Watch a draft like a strict editor and return the few changes that matter most, ranked, with times and fixes. |

## Ideas and packaging

| Skill (slash name) | What it does |
| --- | --- |
| [`vibe-edit-package`](vibe-edit-package/SKILL.md) | The order of work: promise, title, image, hook and opening, before or after filming. |
| [`vibe-edit-titles`](vibe-edit-titles/SKILL.md) | Find the strongest true promise, draft from different angles and choose with a written reason. |
| [`vibe-edit-thumbnails`](vibe-edit-thumbnails/SKILL.md) | Pick the moment, stage it like a set, make it and check it at phone size. |
| [`vibe-edit-package-test`](vibe-edit-package-test/SKILL.md) | Test two different ideas fairly, read the result and keep the lesson. |

## Formats

| Skill (slash name) | What it does |
| --- | --- |
| [`vibe-edit-short`](vibe-edit-short/SKILL.md) | A standalone 9:16 short: face detection checked first, hook on the first frame, tight cuts, voice locked again after every cut change, captions over the whole short in the clear band, punch-ins that hold, a hook card and simple beat graphics, a licensed music bed, loudness and QA on the final file. |
| [`vibe-edit-talking-head`](vibe-edit-talking-head/SKILL.md) | A long talking-head video: protect the opening, compare whole takes, a second pass inside every phrase, a fast review copy, then finishing on the locked timing. |
| [`vibe-edit-tutorial`](vibe-edit-tutorial/SKILL.md) | A screen-recording tutorial: action and result on the spoken beat, waits cut or sped up, readable frames, private details checked. |
| [`vibe-edit-clips`](vibe-edit-clips/SKILL.md) | Standalone vertical clips from a finished long video, without touching the main edit. |
| [`vibe-edit-podcast`](vibe-edit-podcast/SKILL.md) | Podcasts and interviews: sync cameras and mics, match colour, switch angles, J and L cuts. |
| [`vibe-edit-product-demo`](vibe-edit-product-demo/SKILL.md) | A product demo or launch video that leads with the result. |
| [`vibe-edit-video-essay`](vibe-edit-video-essay/SKILL.md) | A narrated documentary or essay with steady pacing, a consistent grade and chapter cards. |
| [`vibe-edit-vlog`](vibe-edit-vlog/SKILL.md) | A vlog: A-roll, B-roll, natural sound and music, with colour matched across locations. |
| [`vibe-edit-commentary`](vibe-edit-commentary/SKILL.md) | A reaction or commentary video: trim watching time, balance two audio sources, picture in picture. |
| [`vibe-edit-highlight-reel`](vibe-edit-highlight-reel/SKILL.md) | A montage cut on the beat of a music track. |

## Cutting and pacing

| Skill (slash name) | What it does |
| --- | --- |
| [`vibe-edit-cuts`](vibe-edit-cuts/SKILL.md) | Twenty core cuts and techniques: when each earns its place, the exact call and when to skip it. |
| [`vibe-edit-tighten-pauses`](vibe-edit-tighten-pauses/SKILL.md) | Shorten the pauses in one stretch of the cut only. |
| [`vibe-edit-hook-fit`](vibe-edit-hook-fit/SKILL.md) | Open on a strong hook and fit the cut to a target length by dropping whole sentences. |
| [`vibe-edit-sponsor-segue`](vibe-edit-sponsor-segue/SKILL.md) | Find a sponsor read and land clean segues in and out. |
| [`vibe-edit-speed-waits`](vibe-edit-speed-waits/SKILL.md) | Speed through installs, renders and loading screens while speech stays at normal speed. |
| [`vibe-edit-split-edits`](vibe-edit-split-edits/SKILL.md) | J and L cuts so a voice leads into or carries over the next shot. |
| [`vibe-edit-multicam`](vibe-edit-multicam/SKILL.md) | Sync two or more cameras by audio and switch to the active speaker. |

## Sound and colour

| Skill (slash name) | What it does |
| --- | --- |
| [`vibe-edit-even-levels`](vibe-edit-even-levels/SKILL.md) | Ride each spoken phrase toward one level, with every move in a pause, before the master. |
| [`vibe-edit-sound-design`](vibe-edit-sound-design/SKILL.md) | Effects, room sound and silence placed on what the viewer sees, without covering a word. |
| [`vibe-edit-music-duck`](vibe-edit-music-duck/SKILL.md) | A music bed 22 to 24 LU and effects 18 to 22 LU under the voice for phone viewing, checked on the final mix. |
| [`vibe-edit-color-grade`](vibe-edit-color-grade/SKILL.md) | Log conversion, scopes, Look presets, `.cube` LUTs and shot matching, with a light touch on footage that is not log. |

## Framing, graphics and style

| Skill (slash name) | What it does |
| --- | --- |
| [`vibe-edit-graphics-plan`](vibe-edit-graphics-plan/SKILL.md) | Mark the script line by line: what gets a graphic, what stays on the face, what removes it. |
| [`vibe-edit-motion-craft`](vibe-edit-motion-craft/SKILL.md) | Timing, easing, holds, transitions, camera, drawn people and the frame-by-frame check. |
| [`vibe-edit-find-sources`](vibe-edit-find-sources/SKILL.md) | Check a claim against the original source and keep its attribution visible. |
| [`vibe-edit-frame-screen`](vibe-edit-frame-screen/SKILL.md) | Frame the action and result in a screen recording at a readable size. |
| [`vibe-edit-punch-in`](vibe-edit-punch-in/SKILL.md) | Subtle punch-ins that pivot on the eyes and land on existing cuts or strong lines. |
| [`vibe-edit-b-roll-pip`](vibe-edit-b-roll-pip/SKILL.md) | B-roll, picture in picture and split screens that cover no text, face or action. |
| [`vibe-edit-transitions`](vibe-edit-transitions/SKILL.md) | Transitions only at real shifts, with full-frame wipes kept rare. |
| [`vibe-edit-motion-3d`](vibe-edit-motion-3d/SKILL.md) | HTML, Three.js and Blender graphics rendered as alpha plates, previewed over the footage first. |
| [`vibe-edit-style-lock`](vibe-edit-style-lock/SKILL.md) | Save a visual style (palette, type, cards, pacing, never list) as style tokens and a skill. |
| [`vibe-edit-reverse-style`](vibe-edit-reverse-style/SKILL.md) | Measure a reference video's structure and pacing and turn it into an original style. |

## Setup

| Skill (slash name) | What it does |
| --- | --- |
| [`vibe-edit-toolbox`](vibe-edit-toolbox/SKILL.md) | Look through the free tools the maker stars on GitHub, pick the ones that fit and set them up safely. |
| [`vibe-edit-creative-stack`](vibe-edit-creative-stack/SKILL.md) | Check, install and repair the local tools, prove a renderer works, and connect an AI app. |

For revisions, stay in the same chat. Try “At 0:12, keep the pause before the reveal.” For older notes, share the JSON file and name the cut you reviewed.
