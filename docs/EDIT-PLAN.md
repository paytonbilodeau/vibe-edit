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
| `overlay` | B-roll full frame or picture in picture | `path`, `mode`, `position`, `x`, `y`, `scale`, `radius`, `fit`, `audio`, `gainDb`, `fadeSec` |
| `graphic` | Alpha plate or simple text card over the picture | `path` (plate from HTML, Three.js, Blender, HyperFrames or Remotion renders), `htmlPath`, or `text` |
| `captions` | Styled burned captions from word timings | `font`, `size`, `color`, `highlightWords`, `position`, `maxChars`, `platform` |
| `title` | Title card or lower third | `text`, `subtext`, `style`, `position`, `durationSec` |
| `transition` | Transition at the cut join nearest `srcStart` | `type` (dissolve, dip_black, dip_white, push, slide, wipe, zoom, whip), `durationSec` |
| `speed` | Speed change over a range | `speed`, `audio` (pitch or mute) |
| `music` | Music bed with fades and ducking | `path`, `luUnderVoice`, `gainDb`, `fadeInSec`, `fadeOutSec`, `duck` (words, sidechain, none), `duckDb` |
| `sfx` | Sound effect at a moment | `path`, `luUnderVoice`, `gainDb`, `durationSec` |
| `move` | Move or copy a source range | `mode`, `to` (start, end, before), `toSrc` |
| `grade` | Preset, look, LUT or level, whole video or a range | `preset`, `look`, `lutPath`, `level` |
| `audio_fx` | Gain or mute over a range | `gainDb`, `mute`, `rampSec` |

For phone playback, start music 22 to 24 LU under the voice and effects 18 to 22 LU under. Omit `gainDb` and put `luUnderVoice` in the edit params. The default of 27 LU is quiet. Use `vibe_call { name: "vibe_list_sfx", arguments: {} }` to get local WAV paths.

`vibe_edit_add` lists every param in its schema.

## Mixes

A project starts with the `main` mix. Create more mixes for other shapes: `9:16`, `1:1`, `4:5`, `16:9` or a custom size. A new mix copies the plan of the mix it comes from (rejected edits stay behind), frames the speaker with face tracking, and uses the caption safe zone of its platform (`shorts`, `tiktok`, `reels`, `youtube`, `generic`).

## Rendering

`engine/compose.py` builds one deterministic ffmpeg graph from the plan and the source (or the locked master once the cut is locked). It writes an MP4, and a WAV for final renders. Video and audio durations match within one frame, on the frame grid of the source rate, including NTSC and variable frame rate inputs. Missing assets are skipped and flagged.

- **Preview renders** are smaller (360, 540 or 720 lines) and can cover a range, for example `2-6`.
- **Before and after** renders a short clip of one moment without and with one edit.
- **Final render** of the main mix over a locked cut is saved as the final version.
- **Exports** (`vibe_export_deliverable`) render the plan when the main mix has kept edits: MP4, SRT and VTT captions, and FCPXML or OTIO timelines. Clips and B-roll or graphic plates go on tracks; edits that the format cannot hold become markers with notes.
- **Export a Short.** Run `vibe_render_plan { projectId, mixId, mode: "final" }` without a range. Check the result, then run `vibe_export_deliverable { projectId, mixId, format: "mp4" }`. Keep the same `mixId` for `preset: "review"` or `preset: "phone"`. A later preview leaves the full final available. Render a new final if you change the cut or plan.
- **Which MP4 without a mix ID.** When both the plan and the active version changed since the plan was last rendered, an MP4 export stops and asks. Export again with `source: "active"` to keep the active version and its effects, or `source: "plan"` to render the plan from the master. The Studio shows both choices, and the CLI takes `vibe-edit export <projectId> --source active|plan`.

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

## Studio

Finish > Edits shows the plan of one mix beside its last render. Edits are grouped as Needs review, Proposed, Kept and Rejected. Each has Keep, Reject and Reopen, a jump to its time, and before and after playback. The bar switches mixes, undoes and redoes, checks the plan, and starts preview or final renders.
