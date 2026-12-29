# Edit Plan and Mixes

The edit plan is one timeline of reviewable edits per mix. Agents and people add edits, review them, and render the whole plan in one ffmpeg pass. Nothing renders until you ask, and every edit can be kept, rejected or reopened.

## How it works

- **Source time.** Each edit starts at `srcStart` (and may end at `srcEnd`) in seconds of the original recording. When the cut changes, edits stay on the same words. The renderer maps them to output time through the kept cut ranges, then moves, speed changes and transitions.
- **Status.** New edits are `proposed`. Review sets them to `kept` or `rejected`, and `reopen` returns them to `proposed`. Renders use kept edits only, unless a render asks to include proposed ones.
- **Linked edits.** Edits added with `link: true` (or `linkedTo`) are reviewed together, for example a B-roll and the camera move under it.
- **Needs review.** Validation and renders flag problems (a missing file, an edit that the cut removed, overlapping zooms, a transition with no cut join nearby). Flagged edits show in the Needs review group until someone decides.
- **History.** Every plan change can be undone and redone, up to 50 steps. Render results stay current across undo.

## Edit kinds

| Kind | What it does | Main params |
| --- | --- | --- |
| `zoom` | Punch in, push or pan, with keyframes and easing | `scale` or `from`/`to`, `rampSec`, `anchor`, `panTo`, `face`, `easing`, `keyframes` |
| `overlay` | B-roll, picture in picture or split screen | `path`, `mode` (full, pip, split_lr, split_tb), `inSec`, `position`, `x`, `y`, `scale`, `radius`, `fit`, `audio`, `gainDb`, `fadeSec` |
| `graphic` | Alpha plate or simple text card over the picture | `path` (plate from HTML, Three.js, Blender, HyperFrames or Remotion renders), `htmlPath`, or `text` |
| `captions` | Styled burned captions from word timings | `font`, `size`, `color`, `highlightWords`, `position`, `maxChars`, `platform` |
| `title` | Title card or lower third | `text`, `subtext`, `style`, `position`, `durationSec` |
| `transition` | Change picture and sound at a join, or move only the sound cut | `type` (dissolve, dip_black, dip_white, push, slide, wipe, zoom, whip) with `durationSec`, or `j_cut` / `l_cut` with `offsetSec` |
| `speed` | Speed change over a range | `speed`, `audio` (pitch or mute), `rampSec` |
| `freeze` | Hold the base picture while the timeline runs | `durationSec`, `audio` (continue or silence) |
| `music` | Music bed with fades and ducking | `path`, `luUnderVoice`, `gainDb`, `fadeInSec`, `fadeOutSec`, `duck` (words, sidechain, none), `duckDb` |
| `sfx` | Sound effect at a moment | `path`, `luUnderVoice`, `gainDb`, `durationSec` |
| `move` | Move or copy a source range | `mode`, `to` (start, end, before), `toSrc` |
| `grade` | Preset, look, LUT or level, whole video or a range | `preset`, `look`, `lutPath`, `level` |
| `audio_fx` | Gain or mute over a range | `gainDb`, `mute`, `rampSec` |

For phone playback, start music 22 to 24 LU under the voice and effects 18 to 22 LU under. Omit `gainDb` and put `luUnderVoice` in the edit params. The default of 27 LU is quiet. Use `vibe_call { name: "vibe_list_sfx", arguments: {} }` to get local WAV paths.

Use `vibe_list_tools` with `name: "vibe_edit_update"` for the full parameter list.

## Timing and layers

These examples are items for the `edits` array in `vibe_edit_add`. Preview with `vibe_render_plan` and `includeProposed: true`. Check the job's `rendered`, `skipped` and `notes`, then inspect the frames and listen across each join.

### Hold a frame

```json
{"kind":"freeze","srcStart":1,"params":{"durationSec":2,"audio":"continue"}}
```

Omit `srcEnd`. The renderer maps the source instant through the cut and speed changes, then holds that frame for the requested number of output seconds. With no other edits, this example freezes the picture at 1 s and resumes on the frame at 3 s. The timeline stays the same length. A hold stops at the end of the timeline. Overlapping holds are flagged.

The main sound continues by default. Choose `"silence"` to mute only the main track during the hold. Captions, effects and music keep their times in both modes. Use a title over the hold to name someone. Check the return to motion for a distracting jump.

### Ease into a speed change

```json
[
  {"kind":"speed","srcStart":0,"srcEnd":1.5,"params":{"speed":2,"rampSec":0.5,"audio":"mute"}},
  {"kind":"speed","srcStart":1.5,"srcEnd":2.5,"params":{"speed":0.5,"rampSec":0.5,"audio":"mute"}},
  {"kind":"speed","srcStart":2.5,"srcEnd":4,"params":{"speed":2,"rampSec":0.5,"audio":"mute"}}
]
```

`rampSec` is the number of **source seconds per edge** from normal speed to the target and back. Each kept part of the range gets its own ramps, capped at half that part. Use adjacent ranges. A ramp that overlaps another speed change is flagged. Omit `rampSec` or set it to zero for a constant speed.

For a kept part of length `D`, speed `s` and capped ramp `r`, the output lasts `r + (D - r) / s` seconds before rounding to frames. The map eases the output seconds per source second from 1 to `1 / s` with smoothstep and mirrors the curve at the end. Picture, captions and effects use that map. The example makes 210 frames at 60 fps. Pitch mode uses short, crossfaded tempo changes. Listen for artifacts on speech at extreme speeds. Use mute for a silent insert under a separate bed.

### Move only the sound cut

```json
{"kind":"transition","srcStart":1.5,"params":{"type":"j_cut","offsetSec":0.5}}
```

Use an applied cut on the original recording **before locking**. At a cut from source 1.5 s to 2.5 s, a J-cut starts the incoming sound at source 2.0 s, half a second before its picture. An L-cut with the same offset plays outgoing sound through source 2.0 s and picks up incoming sound at 3.0 s. Both replace that half second of sound. Neither changes picture timing or shifts later speech. Captions, source gain and sound effects follow the sound cut.

Set `srcStart` at either edge of the join. The default offset is 0.5 s, up to 5 s, rounded to frames. Check the unused recording for a clean lead or tail and make sure the replaced audio contains no wanted words. The edit needs a normal-speed join, enough unused sound between the shots and at least one frame left on both sides. Another transition cannot use the same join. A locked master has discarded the gap. Validation flags the split and rendering skips it there. Render the source-based version before locking, or use a picture cutaway over continuous sound.

### Compare two shots

Use `overlay` with `mode: "split_lr"` (main left) or `"split_tb"` (main above). Set `path`, `srcStart`, `srcEnd` and optionally `inSec` for the second clip. Both pictures center-crop to fill their halves. Set `fit: "contain"` to keep the whole image with black padding. Choose `audio: "mute"` for main sound only, `"mix"` for both, or `"replace"` for the second clip's sound. Check the seam for cropped faces. Split panels hold the last frame and use straight edges. Omit inset, radius and fade options.

### Put text behind a subject

Supply a full-size text plate and a matching transparent foreground plate with the subject isolated. Use two full-frame `graphic` edits with identical timing. In one add call, give them IDs `a-word` and `b-front` so the foreground draws last when creation times match. Check the mask edges in motion. The renderer does not extract a person from footage.

## Mixes

A project starts with the `main` mix. Create more mixes for other shapes: `9:16`, `1:1`, `4:5`, `16:9` or a custom size. A new mix copies the plan of the mix it comes from (rejected edits stay behind), frames the speaker with face tracking, and uses the caption safe zone of its platform (`shorts`, `tiktok`, `reels`, `youtube`, `generic`).

## Rendering

`engine/compose.py` builds one deterministic ffmpeg graph from the plan and the source (or the locked master once the cut is locked). It writes an MP4, and a WAV for final renders. Video and audio durations match within one frame, on the frame grid of the source rate, including NTSC and variable frame rate inputs. Missing assets are skipped and flagged.

- **Preview renders** are smaller (360, 540 or 720 lines) and can cover a range, for example `2-6`.
- **Before and after** renders a short clip of one moment without and with one edit.
- **Final render** of the main mix over a locked cut is saved as the final version.
- **Exports** (`vibe_export_deliverable`) render the plan when the main mix has kept edits: MP4, SRT and VTT captions, and FCPXML or OTIO timelines. Clips and B-roll or graphic plates go on tracks; edits that the format cannot hold become markers with notes.
- **Interchange.** Check the rendered MP4 for the exact look. FCPXML marks speed and split sound edits. OTIO uses separate picture and sound ranges for split edits and marks eased changes over a constant speed of the same duration. Holds are markers. Rebuild split-screen framing in the destination editor.
- **Export a Short.** Run `vibe_render_plan { projectId, mixId, mode: "final" }` without a range. Check the result, then run `vibe_export_deliverable { projectId, mixId, format: "mp4" }`. Keep the same `mixId` for `preset: "review"` or `preset: "phone"`. A later preview leaves the full final available. Render a new final if you change the cut or plan.
- **Which MP4 without a mix ID.** When both the plan and the active version changed since the plan was last rendered, an MP4 export stops and asks. Export again with `source: "active"` to keep the active version and its effects, or `source: "plan"` to render the plan from the master. Use `vibe-edit export <projectId> --source active|plan`.

## HTTP routes

All under `/api/projects/:id`.

- `GET /plan?mixId=` -> `{ mixId, mix, mixes, media, history }`
- `GET /plan/edits?mixId=&filter=all|proposed|kept|rejected|needs_review` -> `{ edits }`
- `POST /plan/edits` -> `{ mixId?, timeBase?: "source"|"output", link?, edits: [...] }` or one edit -> `201 { added }`
- `PATCH /plan/edits/:editId` -> `{ srcStart?, srcEnd?, params?, replaceParams?, label?, reason?, reviewNote? }` -> `{ edit }`
- `POST /plan/edits/review` -> `{ editIds, decision: "keep"|"reject"|"reopen", note? }` -> `{ changed, edits }`
- `POST /plan/edits/:editId/preview` -> `{ mixId?, padSec?, previewHeight? }` -> `202 { job }`
- `POST /plan/render` -> `{ mixId?, mode: "preview"|"final", range?, includeProposed?, previewHeight?, saveVersion? }` -> `202 { job }`
- `POST /plan/validate` -> `{ mixId? }` -> `{ checked, problems, timeline }`
- `POST /plan/undo`, `POST /plan/redo` -> `{ mixes, history }`
- `GET /mixes`, `POST /mixes`, `PATCH /mixes/:mixId`, `DELETE /mixes/:mixId`
- `GET /renders/*` -> plan renders and before and after clips (MP4 and WAV only)

## MCP tools

`vibe_plan_get`, `vibe_edit_add`, `vibe_edit_update`, `vibe_edit_review`, `vibe_edits_list`, `vibe_render_plan`, `vibe_preview_edit`, `vibe_mix_create`, `vibe_mix_list`, `vibe_mix_update`, `vibe_mix_delete`, `vibe_plan_validate`, `vibe_plan_undo`, `vibe_plan_redo`.

`vibe_reframe_punch_in`, `vibe_compose_pip`, `vibe_speed_ramp`, `vibe_burn_captions` and `vibe_duck_music` accept `asPlanEdit: true` to add a proposed plan edit instead of rendering a new file.

## CLI

```bash
vibe-edit plan <projectId> [--mix id]
vibe-edit plan validate|undo|redo <projectId>
vibe-edit edit add <projectId> zoom --start 12.4 --end 15 --params '{"from":1,"to":1.2}'
vibe-edit edit keep|reject|reopen <projectId> <editId...> [--note text]
vibe-edit edit list <projectId> [--filter needs_review]
vibe-edit edit preview <projectId> <editId>
vibe-edit render <projectId> [--mix id] [--preview] [--range 10-20]
vibe-edit compose plan.json --source talk.mp4 --out out.mp4 [--wav out.wav]
vibe-edit mix create <projectId> --name Short --aspect 9:16
```
