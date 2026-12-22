# Sources and Deliverables

Bring footage, images, voice and references into a project, and get the edit out in the formats editors use.
Everything runs locally. Network features use public endpoints only, with no API keys.

## Project assets

Every project keeps an append-only list of assets in `project.json` (`assets`). Each asset has an absolute
`path` inside the project folder (`<project>/assets/<kind>/`), so other features can reference it by path.

| Field | Meaning |
| --- | --- |
| `id` | `a-xxxxxxxx`, never reused |
| `kind` | `video`, `audio`, `image`, `lut`, `font` or `doc` |
| `source` | `local`, `url`, `web`, `commons`, `brand-icon`, `clip`, `narration` or `generated` |
| `storage` | `copy` (a copy in the project), `link` (a symlink to the original) or `reference` (the original path, when a link is not possible) |
| `license`, `attribution`, `sourceUrl` | Kept for downloads and Commons images |
| `needsReview` | Set for clips from video pages, web captures and images without a free license |
| `durationSec`, `width`, `height`, `bytes`, `hasAudio` | From FFmpeg |

Copies use copy-on-write cloning where the file system supports it. Adding the same file twice returns the
existing asset. Removing an asset keeps the file unless `deleteFile` is set; the original of a linked file is
never deleted.

## Routes

- `GET /api/projects/:id/assets[?kind=]` -> `{ assets }`
- `POST /api/projects/:id/assets` -> `{ path, mode?: "copy" | "reference", name?, kind?, license?, attribution?, sourceUrl?, note? }` -> `201 { asset, duplicate }`
- `DELETE /api/projects/:id/assets/:assetId[?deleteFile=1]` -> `{ removed, fileDeleted }`
- `GET /api/projects/:id/assets/:assetId/file` -> the file, with byte ranges
- `POST /api/projects/:id/assets/import-url` -> `{ url, name?, maxMb? }` -> `202 { job }` (kind `import_media`)
- `POST /api/import-url` -> `{ url, name?, maxMb?, config? }` -> `202 { job }`; `job.result.projectId` is the new project
- `GET /api/projects/:id/watch-folder` and `POST /api/projects/:id/watch-folder` -> `{ action: "set" | "clear" | "status" | "scan", path?, mode?, importExisting? }`
- `POST /api/projects/:id/assets/web-capture` -> `{ url, width?, height?, scale?, fullPage?, selector?, waitMs?, name? }` -> `202 { job }`
- `GET /api/sources/commons/search?q=&limit=&type=photo|any` (or `POST` with `{ query, limit, type }`)
- `POST /api/projects/:id/assets/commons` -> `{ title, maxWidth? }` -> `201 { asset, attribution }`
- `POST /api/projects/:id/assets/brand-icon` -> `{ name?, site?, color? }` -> `201 { asset, attribution, vector, note? }`
- `POST /api/projects/:id/assets/clip` -> `{ url, startSec, endSec, maxHeight?, name? }` -> `202 { job, rightsReminder }`
- `GET /api/sources/narration/voices[?cloud=1]`
- `POST /api/projects/:id/narration` -> `{ text | scriptPath, voice?, rate?, engine?, name? }` -> `202 { job }` (kind `generate_media`)
- `GET /api/projects/:id/captions` -> `{ tracks }`
- `POST /api/projects/:id/captions/import` -> `{ path, timebase?: "source" | "output", offsetSec?, name?, language? }` -> `201 { track, skipped, warnings }`
- `POST /api/projects/:id/captions/export` -> `{ format?, startSec?, endSec?, trackId?, rebase? }` -> `{ outputPath, cues, ... }`
- `POST /api/projects/:id/export/premiere-xml` -> `{ sequenceName? }` -> `202 { job }` (kind `export_nle`)
- `POST /api/projects/:id/export/chapters` -> `{ minSec?, minCount?, maxCount? }` -> `{ chapters, chaptersText, description, chaptersPath, descriptionPath }`
- `GET|POST /api/projects/:id/export/estimate` -> `{ versionId?, sample? }` -> `{ presets, freeBytes, tooLarge, basis }`
- `POST /api/projects/:id/luts/import` -> `{ path, name? }` -> `201 { asset, cubePath, converted }`

## MCP tools

`vibe_asset_add`, `vibe_assets_list`, `vibe_asset_remove`, `vibe_import_url`, `vibe_watch_folder`,
`vibe_web_capture`, `vibe_find_images`, `vibe_asset_download`, `vibe_brand_icon`, `vibe_fetch_video_clip`, `vibe_narration_voices`,
`vibe_narration_generate`, `vibe_captions_import`, `vibe_export_captions`, `vibe_export_premiere_xml`,
`vibe_export_chapters`, `vibe_export_estimate`, `vibe_lut_import`.

## CLI

```
vibe-edit assets --project <id> [--kind video]
vibe-edit asset-add <file> --project <id> [--reference] [--name n]
vibe-edit asset-remove <assetId> --project <id> [--delete-file]
vibe-edit import-url <url> [--project <id> | --out-dir dir] [--name n] [--max-mb 2048]
vibe-edit watch-folder --project <id> [set <dir> | clear | status | scan] [--reference] [--import-existing]
vibe-edit web-capture <url> (--out file.png | --project <id>) [--width 1920] [--height 1080] [--scale 2] [--full-page] [--selector css]
vibe-edit find-images <query words> [--limit 12] [--type photo|any]
vibe-edit image-download <File:title | url> (--out-dir dir | --project <id>)
vibe-edit fetch-clip <url> --start 1:05 --end 1:20 (--out-dir dir | --project <id>)
vibe-edit narration-voices [--include-cloud]
vibe-edit narrate (--text "..." | --script file.txt) (--out file.wav | --project <id>) [--voice v] [--rate 175]
vibe-edit captions-parse <file.srt|vtt>
vibe-edit captions-import <file.srt|vtt> --project <id> [--timebase output] [--offset 1.5]
vibe-edit captions-export --project <id> [--format vtt] [--start 60] [--end 90]
vibe-edit premiere-xml (--project <id> | <source> --cut cut_result.json --out file.xml)
vibe-edit chapters (--project <id> | --words words.json [--out-dir dir])
vibe-edit export-estimate (--project <id> | <file>) [--sample]
vibe-edit lut-convert <in.3dl> [--out out.cube]
vibe-edit lut-import <file.cube|3dl> --project <id>
```

Commands with `--project` talk to the running local API when one answers, otherwise they run in process and wait
for the job to finish.

## Behavior notes

- **Links.** Direct http(s) files stream to disk in 1 MiB chunks with a size limit, a free-space check and a
  file signature check. Google Drive share links go through the large-file confirm page. Dropbox links are
  switched to direct download. Folder links are refused with a clear message. Video pages (YouTube, Vimeo and
  others) use yt-dlp when it is installed (`vibe-edit setup yt-dlp`). Cancelling the job stops the download and
  removes the partial file.
- **Watch folder.** One folder per project, polled every 2 s (`VIBE_WATCH_INTERVAL_MS`). Only video, audio and
  image files are picked up; subfolders, hidden files and partial downloads (`.part`, `.crdownload`, `.tmp`)
  are skipped. A file is imported once its size and modified time are unchanged across two scans. What was
  imported is kept in `<project>/watch-folder.json`, so files added while the server was off are imported when
  it starts. Folders are watched while `vibe-edit serve` runs; `scan` imports now, with or without a server,
  and never imports a file the watcher is already taking.
- **Recordings folder.** `vibe-edit watch <folder> [--level balanced] [--make] [--once]` is a different thing: it
  starts a new project with a first cut for every new video file in a folder (`--make` goes on to the mastered
  MP4), one at a time, while the command runs. `--once` handles what is there now and exits. A file is taken
  once its size and modified time are unchanged across two checks 2 s apart; hidden files, links, subfolders
  and unfinished downloads are skipped. The folder is only read. What was handled is kept in
  `<library>/watch-make.json`; a file that failed is not tried again by itself (run `vibe-edit make <file>`).
- **Web capture.** Uses Playwright or playwright-core (as `vibe-edit doctor` finds it), falling back to a local
  Chrome when Playwright's own browser is missing. Captures are limited to 8K (7680 x 4320 device pixels).
  A `.json` file next to the PNG records the URL, title and capture time.
- **Free images.** Searches Wikimedia Commons through its public API. Downloads keep the license, artist and an
  attribution line, also written to `<file>.attribution.txt`. SVG files and images wider than `maxWidth`
  download as Commons' own PNG or JPEG render. When Commons answers that search is busy, the request waits and
  tries twice more. If the text index stays busy, it checks the same site for matching filenames once.
  A warning identifies this narrower search. Empty results do not rule out other pictures.
- **Brand icons.** `vibe_brand_icon` finds a product logo as a vector on Simple Icons (CC0) by name, in its brand
  colour or the hex `color` you give. When Simple Icons has none and you pass `site`, it uses the site's own icon,
  choosing an SVG first, then the largest listed icon, then `/favicon.ico`. Site icons are marked for review, and
  icons under 128 px say so. The license and source go to `<file>.attribution.txt`. Logos are trademarks of
  their owners: use them to refer to the product.
- **Clips.** `vibe_fetch_video_clip` downloads only the requested section (yt-dlp `--download-sections`, cut at
  keyframes) and marks the asset for rights review. If the section download fails inside FFmpeg (some FFmpeg
  builds cannot open streaming links), it downloads the whole video, trims it locally, deletes the full file and
  returns `trimmedLocally: true`.
- **Narration.** Local engines first: macOS `say`, Piper (`.onnx` models in the `voices` folder of the Vibe Edit home), eSpeak NG, and
  Windows SAPI. Output is a 48 kHz, 24-bit mono WAV. ElevenLabs is used only when you pick
  `engine: "elevenlabs"` and `ELEVENLABS_API_KEY` is set in the environment; the key is never stored.
- **Captions.** SRT and WebVTT parsing handles byte-order marks, CRLF, missing blank lines, cue settings,
  styling tags and UTF-16 or Windows-1252 files. Tracks are stored in source time; files timed to the current
  cut are mapped back with `timebase: "output"`. Caption export uses a track or the transcript, for the whole
  cut or one range. Pass the output path to `vibe_burn_captions` as `srtPath`.
- **Premiere Pro XML.** xmeml version 4 with linked video and audio clip items (one audio track for mono, two
  for stereo), NTSC rate flags, and a check that clips are contiguous and in range.
- **Chapters.** Topic shifts in the transcript (TextTiling-style lexical cohesion), snapped to sentence starts.
  The first chapter is at 0:00, there are at least 3, and each is at least 10 s. Writes
  `<id>-chapters.txt` and `<id>-description.txt` to exports. Falls back to the latest caption track when the
  project has no transcript.
- **Size estimate.** Per preset: review draft, web upload, master H.264, ProRes 422 HQ, ProRes 4444 and WAV stem,
  with a free-space check. `sample` measures three short encodes of the master preset.
- **LUTs.** `.3dl` files (with or without a shaper row, 10 to 16-bit, uneven shapers resampled) are converted
  to `.cube` wherever a `.cube` is accepted, including `--lut` for grading.
