# Vibe note format (version 1)

Give feedback directly in chat with a timestamp, a quote or a description of what to change.
Use a vibe-note JSON file to move review notes between cuts or to bring in earlier feedback.

- To import video notes, share the JSON file or its local path and identify the reviewed cut. Your AI can use `vibe_import_feedback` with the project ID.
- Older Vibe Feedback exports still work. For thumbnail notes, share the image and notes in chat with the [packaging skill](../skills/vibe-edit-package/SKILL.md).

The schema is [`vibe-note.schema.json`](vibe-note.schema.json). The same schema keeps older feedback files readable.

## Export from Vibe Edit

Pass `projectId` to `vibe_export_notes` for the active cut. For a Short or another mix, add the same `mixId` used for the final render.

```sh
vibe-edit tool vibe_export_notes '{"projectId":"PROJECT","mixId":"short"}' --json
```

The HTTP equivalent is `GET /api/projects/PROJECT/notes/export?mixId=short`. Vibe Edit checks the full final and maps times to its clock. It uses the latest matching full MP4 export name when the files are identical. Otherwise it names the verified render or its download. If the plan or cut changed, render the full mix again.

Check `unmapped` for note IDs and reasons before sharing. Notes on other renders, drawings on different pictures and times that cannot be placed safely stay in the project.

## Example

```json
{
  "format": "vibe-note",
  "version": 1,
  "source": { "app": "Vibe Feedback", "appVersion": "1.1.0", "exportedAt": "2026-12-16T18:00:00Z" },
  "media": { "kind": "video", "name": "launch-short-v2.mp4", "label": "v2", "durationSec": 46.7, "width": 1080, "height": 1920, "fps": 30 },
  "goal": "Hook in two seconds, captions readable on a phone.",
  "notes": [
    {
      "id": "n1",
      "atSec": 12.4,
      "endSec": 13.1,
      "category": "caption",
      "text": "Caption covers his mouth here. Move it up.",
      "quote": "and that is the whole trick",
      "resolved": false,
      "marks": [
        { "kind": "box", "points": [{ "x": 0.1, "y": 0.62 }, { "x": 0.9, "y": 0.74 }], "color": "#FBBF24" }
      ]
    }
  ]
}
```

## Fields

**Top level**

| Field | Required | Meaning |
|---|---|---|
| `format` | yes | Always `"vibe-note"`. |
| `version` | yes | `1`. A reader refuses a higher major version and says so. |
| `source` | no | `app`, `appVersion`, `exportedAt` (ISO 8601). |
| `media` | yes | What the notes are about. |
| `compare` | no | A second file the reviewer compared against, such as v2. Same fields as `media`. |
| `goal` | no | One line on what the cut or thumbnail must do. |
| `notes` | yes | The notes, in time order for video. |

**`media`**

| Field | Meaning |
|---|---|
| `kind` | `"video"` or `"image"`. |
| `name` | File name the reviewer saw. Readers match on it and warn when it differs. |
| `label` | Optional version label, such as `v2` or `Thumbnail B`. |
| `durationSec`, `fps` | Video only. |
| `width`, `height` | Pixels. Marks use 0 to 1 coordinates, so these only help a reader warn about a different aspect ratio. |

**Each note**

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | Stable within the file. |
| `atSec` | video | Time of the note in seconds on the reviewed file. |
| `endSec` | no | End of a range note. |
| `markedAtSec` | no | Time of the frame the marks were drawn on, when it differs from `atSec` (inside a range, for example). |
| `frame` | no | Frame on screen when the note was marked: `floor((markedAtSec or atSec) * fps)`. |
| `variant` | image | Which image the note is about, when a file holds several. |
| `sourceCut` | no | The `compare.name` file, when the note's time and marks refer to it instead of `media`. |
| `category` | yes | See below. Unknown values read as `other`. |
| `text` | yes | The note, in plain words. |
| `quote` | no | The words spoken under the note, so an AI can find the spot after a recut. |
| `resolved` | no | `true` once handled. Default `false`. |
| `marks` | no | Drawings on the frame. |
| `frameImage` | no | A JPEG or WebP data URL of the marked frame, or a path relative to the JSON file. |
| `author` | no | Who wrote it. |
| `rule` | no | A proposed reusable editing rule drawn from the note. Readers may ignore it. |

**Categories**

- Video: `cut`, `pacing`, `audio`, `color`, `motion`, `caption`, `style`, `other`.
- Image: `subject`, `text`, `contrast`, `clutter`, `curiosity`, `deadzone`, `title_sync`, `other`.

**Marks**

Every mark is `{ "kind", "points", "color"? }`. Points are `{ "x", "y" }` from 0 to 1, measured from the top left of the frame.

| `kind` | `points` |
|---|---|
| `box` | Two corners. |
| `circle` | Two corners of the box the ellipse fills. |
| `arrow` | Tail, then head. |
| `point` | One point. |
| `freehand` | Two or more points along the stroke. |

## Reading rules

- Accept `pin` as `point`, and `tool` as `kind`.
- Accept the older Vibe Feedback fields `timestampSec` and `endTimestampSec` as `atSec` and `endSec`.
- Ignore fields you do not know.
- A note whose `sourceCut` names `compare.name` belongs to the second file: use its times, size and duration.
- Draw marks on the frame at `markedAtSec` when present, otherwise at `atSec`.
- Clamp coordinates to 0 to 1. Drop a mark with too few points and keep the note.
- For a 9:16 Short or any other Vibe Edit mix, put the exact file name, including `.mp4`, in `media.name`. Keep the name Vibe Edit gave the render or its review copy. That name identifies the mix on the current cut, even if the wide master differs by a few frames. Keep `atSec`, `markedAtSec` and `frame` as marked. A cut note on a pause stays on the pause after its quoted words.
- If the file cannot be matched by name or duration, import anyway and say so once.
- After a recut, use the reviewed cut’s timing map when available. A quote can help locate a point when timing is unknown. Check warnings and any notes returned in `otherCut` before applying changes.
- At a cut, a range ending at `endSec` excludes the incoming frame. A point or drawing at that same time follows the incoming frame. If the editor restores footage at the join, the range still ends before the restored footage.
