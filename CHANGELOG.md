# Changelog

All notable user-facing releases of Vibe Edit are documented here.

## [4.1.1] - 2027-01-02

### Review notes

- A reviewer can mark a moment or range on a sped-up or slowed-down mix without quoting dialogue. After a trim, Vibe Edit uses the timing saved with that render to place the note on the new cut. This works for new full renders with straight or eased speed changes. Check moved, copied or overlapping shots on the original mix.

## [4.1.0] - 2026-12-29

One link now sets up the editor, teaches your AI how to use it well and helps you pick the free tools around it.

### Packaging
- **Titles, thumbnails and tests each have their own skill.** Your AI drafts from different angles, checks every claim against the footage, designs for phone size and gives a reason for its pick. Image prompts keep the real people and event, and words are drawn as type instead of painted.
- **Tests that teach something.** Compare a different promise or moment instead of a synonym, read a result without over-reading a tie, and keep a log the next video can use. There is a separate route for an old video that stalled.

### Editing and motion
- **Decide before you design.** A line-by-line graphics plan marks what needs a picture and what stays on the face. New motion and sound skills cover timing with the voice, reading time, weight, hands and contact, transitions, silence and effects with a visible cause.
- **Twenty cuts, with the reason to skip each one.** Exact calls for jump, J and L cuts, match cuts, cuts on action, whip pans, split screens, speed ramps, freezes and more.
- **New in the edit plan.** Hold a frame while the voice continues, ease into and out of a speed change, let the next voice start early or the last one run on, and compare two shots side by side or stacked. Plans that use none of these render as before.
- **Stronger recipes** for talking-head videos, podcasts, multicam, vlogs, product demos, video essays, commentary, highlight reels, clips, split edits and sponsored sections.

### Feedback and help
- **Ask "what would you change?"** The critique skill returns a few ranked notes with times, causes and fixes.
- **Say it the way you feel it.** "It drags" and "make it pop" now lead to the cause, and one note is checked everywhere it applies.
- **A coach for every step.** Get help choosing a video, filming it with the gear you own, and preparing one pack for upload day.

### Toolbox
- **The free tools I star, matched to your work.** `vibe_toolbox` and `vibe-edit toolbox` read my public GitHub stars, show what is already installed and point to the few worth adding, with license and safety notes. New stars are marked as not reviewed. Nothing installs without your yes. [How it works](docs/TOOLBOX.md)

### Setup
- Setup ends with one line you can send right away. Your AI no longer needs to ask you about models, scripts or schedules.
- 137 MCP tools (24 listed by default) and 45 skills. Skills you edited yourself stay as they are.

## [4.0.2] - 2026-12-26

- Restoring footage at a cut no longer stretches a review range that ended at that cut. A one-frame note on the last frame stays there. A mark on the next shot follows that shot, including in a mix with a saved timing map.
- Give feedback in chat or share an existing vibe-note JSON file. The import guide and error message now explain both options.

## [4.0.1] - 2026-12-22

- **Review silent cuts.** A first cut now flags removed pauses after questions and common English demonstration cues. It also highlights up to three long gaps, even without a transcript. The AI can inspect the exact source interval and restore a gesture, comparison or reveal. Draft timing stays the same until a revision.
- **Start renders sooner.** If a file blocks the encoder cache or an old lock cannot be cleared, Vibe Edit tests the encoder right away. Concurrent renders still share a speed test when the cache works.

## [4.0.0] - 2026-12-22

- **One setup in your AI.** The release installer verifies a portable runtime, configures the selected host and tests an actual cut. Full setup also checks local speech. Starting Vibe Edit prints help. The separate desktop and browser workspaces have been retired.
- **From idea to review.** Keep a title, proof, hook, script, thumbnail versions and marks with the edit. Study a supplied reference, create a draft and accept timed feedback in chat. Reimporting identical feedback keeps a single note.
- **Private learning.** Full video exports trigger local review. Approved preferences carry across the right projects and can be edited or undone. Public skill upgrades preserve customized copies.
- **Sunday updates.** Supported hosts can schedule updates with the setup model at 8 a.m. local time. If unavailable, the AI can check on next use. Release checks, a sample test and rollback protect working installations.
- **Migration.** Use [setup](docs/SETUP.md) and keep the [existing library](docs/UPDATES.md#coming-from-an-earlier-version). The previous Studio-opening tool and the make command's open flag are retired. Use `vibe_make` and give feedback in chat.

## [3.4.0] - 2026-12-19

### Sectioned cut renders
- **Small recuts render in seconds.** Cut renders now split constant-rate 8-bit H.264 and HEVC MP4/MOV recordings (including clips with leading MP4 edit-list pre-roll) into verified closed-GOP picture sections cached under the library, render sound in a single pass with join fades, and stream-copy unchanged sections on revisions. On a five-minute 4K recording on a 14-core Apple laptop, a one-word recut dropped from 35.6 seconds to 4.6 seconds (reusing 8 of 9 sections) and a warm rerender took 2.3 seconds with identical frame counts and audio.
- **Strict verification and automatic fallback.** Every cached section is checked by packet count and every join is checked for frame count, duration and monotonic timestamps. Whenever anything cannot be verified, Vibe Edit renders the whole cut automatically. Configure with `VIBE_EDIT_SECTIONS=auto|on|off` and `VIBE_EDIT_SECTION_CACHE_GB`.

### One command to a finished video
- **`vibe-edit make recording.mp4`** takes a recording from import through first cut, audio and color mastering, QA and MP4 export in one background job (`--out`, `--level`, `--mic`, `--no-master`, `--json`), reusing the project and skipping completed stages on reruns. Ctrl+C cancels cleanly and running the command again continues where it stopped.
- **`vibe-edit bench`** measures encoder speeds, reports the active speech model and times a sample first cut on your computer without downloading models.
- **`vibe-edit watch <folder>`** gives every new recording in a folder a first cut (or a finished MP4 with `--make`), leaves the source folder untouched and remembers handled files across restarts.
- **One agent tool for the full run:** `vibe_make` exposes the same end-to-end job through `vibe_call`.

### Restart-safe jobs and heavy-job queue
- **Jobs survive a restart.** Job history is saved atomically in `<home>/jobs.json` (capped at 200 entries and 14 days). Finished renders keep their results after a restart (flagging missing output files if moved or deleted), and jobs interrupted by a crash or restart return `failed` with `interrupted: true` and a clear message instead of 404.
- **One queue for heavy renders.** Video encodes and speech jobs run first come, first served (`VIBE_EDIT_MAX_HEAVY_JOBS`, default 1, up to 4) while light inspection and analysis jobs start immediately. Waiting jobs report their `queuePosition` and can be cancelled before they start.
- **Clear restart reporting.** `vibe-edit doctor` and `vibe_status` report jobs interrupted by a recent restart.

### Check a cut before rendering
- **Hear pending edits without rendering.** `vibe_hear` accepts `source: "pending"` to build a mono WAV clip straight from the original recording through the pending cut ranges with join fades and join offsets in the reply.
- **Inspect many joins in one picture.** `vibe_join_strip` renders up to 12 joins (worst first or in timeline order) with waveforms, words and review verdicts in one image, plus matching text rows.
- **Compare two cuts.** `vibe_version_diff` compares any two saved versions (or active vs pending edits) by removed/restored seconds, words and changed take picks.
- **Export several mixes in one job.** `vibe_export_deliverable` accepts `mixIds` to export multiple confirmed mix finals in sequence with per-file QA and partial-success reporting.

### Speech recognition, languages and microphones
- **Language support.** Set `language` (`auto` or a language code such as `es`, `fr`, `de`, `pt`, `ja`) on project creation, project config or `vibe-edit cut --language`. Non-English cuts keep pauses, breaths and repeated takes while switching off English filler, marker and restart rules with a clear note.
- **Bring your own recognizer.** Set `VIBE_EDIT_TRANSCRIBER=command` and `VIBE_EDIT_TRANSCRIBER_COMMAND` to run any local speech-to-text command returning timed JSON words without a shell. Documented with an example script in `docs/SETUP.md`.
- **Resumable long-recording transcripts.** Recordings over 20 minutes transcribe in ~5-minute blocks split at quiet moments with 8-second overlaps, word-level seam deduplication and per-block caching so cancelled or interrupted runs resume from completed blocks.
- **Pick an audio track or sync an external microphone.** `vibe_create_project` and `POST /api/projects` accept `audioTrack` (select one audio stream cleanly) or `audioPath` (measure sync offset and drift, refuse mismatched or drifting files, and align the separate microphone while keeping camera audio for reference).
- **`vibe-edit transcribe <file>`** prints timed words JSON without creating a project or cut.
- 125 MCP tools (24 listed by default), 34 skills.

## [3.3.0] - 2026-12-19

### Speed
- **Faster first cuts.** Each computer now times its hardware and software encoders on two seconds of the recording it is about to render and uses the faster one, and chooses hardware or software decoding the same way. The answer is remembered per kind of recording under an exclusive lock so concurrent renders do not skew each other. On a 14-core Apple laptop the first cut of a five-minute 4K recording went from 116 seconds to 67, and the file came out 40% smaller at the same measured quality. `VIBE_ENCODER=auto|software|hardware` overrides the choice; `python3 -m engine.encode_choice <width> <height> <recording>` shows what a render would use. On Windows and Linux hardware encoders (including review copies) are opt-in via `VIBE_ENCODER=hardware`.
- **A hardware encoder that refuses a job no longer fails the render.** The render runs once more on the software encoder and that hardware encoder is left out for a day. Other failures (including audio stream open errors) are reported as they are with no second run, and when both attempts fail the hardware failure lines are preserved.
- **Changing the pace does not transcribe again.** The transcript, sound levels and face measurements are saved per recording and reused by recuts, reviews, previews and export checks.
- **Faster lock, final and export.** Picture and sound are checked in one pass, the grade and the voice master run together, and an unchanged final exports without repeating its checks. On a 60-second 1080p clip, lock plus final plus MP4 export went from 32 seconds to 19, and exporting an unchanged final from 4.9 seconds to 0.1.
- The picture is copied, not encoded again, when only the sound changed and the frame timing matches. Motion slices that do not depend on each other render two at a time on the software encoder.
- Master size estimates follow the measured encoder rates.

### Cuts
- **Keep intentional repetitions and parallel lines.** Parallel clauses and clear pairs stay in the cut instead of being trimmed as mistakes.
- **Spoken markers hold up better.** Configured markers ("cut cut", "full stop restart") catch common recognizer variants such as plural forms, short connecting words, triple markers and split punctuation while leaving conversational uses of the words alone. A sentence that breaks off before a marker goes with the failed take, and the search back uses pauses and the redo opening so a missing full stop cannot erase an earlier good sentence. Multi-word restart phrases ("let me redo that", "let me start over" and similar) stay active with strict context checks; single-word cues ("cut", "again") and paired "command ... command" instructions are now opt-in.
- **Cleaner breath and word edges.** Frame snapping keeps removed sound out without clipping the start or end of the adjacent kept word. Quiet inhales next to words trim cleanly at tight pace without leaving a pause behind or cutting soft trailing syllables.
- **Cleaner missed-speech recovery and noise handling.** Rereads of unexplained sound start after the previous word's measured audio ends, require higher word confidence and filter stock hallucination phrases. Short knocks, clicks, room noise and post-marker reset noises no longer stay as missed-speech warnings; long stretches of digital silence no longer skew room-tone detection; and many unheard-sound warnings fold into one summary note with timestamps.
- **Reliable transcripts and caches.** Delayed audio tracks and timestamp gaps down to 10 ms stay aligned on the picture clock during analysis, level riding and music ducking. Fallback transcripts are not pinned over the first-choice recognizer, `--fresh-transcript` forces a fresh read, and unused transcript and level cache files prune automatically.

### Finals and checks
- **Flash checks work on every FFmpeg.** The black and white flash checks read frame data instead of the log, so they flag a one-frame flash on FFmpeg 6 and 7 as well as 8 and 9, and the final check no longer stops on FFmpeg 7.
- **Loudness lands on target.** The mix is corrected before the MP4 is encoded, and a final that still misses its target by more than 1 LU gets one more sound-only correction.
- **GIF and animated WebP overlays play.** On FFmpeg before 8, an animated WebP layer is skipped with a clear reason and the fix, instead of hanging the render.
- Export checks, lock checks and reused final checks compare against the same source, so they agree. Recutting a video with no sound saves the new version.
- Lossless cut stems are kept while finished work folders are removed. Cancelling a job cleans its temporary files on macOS and Linux; on Windows they are reclaimed at the next start.
- LUT paths that contain an apostrophe work.

### Tools for your AI
- **See and hear the edit.** Frames and contact sheets attach as images in AI apps that accept them, and `vibe_hear` returns a short clip of a join or a span. A full-size image over 4 MB attaches as a preview with a note.
- **Try cuts before saving them.** `vibe_cut_batch` previews up to 100 removals in order and saves the valid ones together. A failed item suggests a cut edge only when it named a place.
- **One tool for jobs.** `vibe_job` waits for a job, checks it, cancels it or lists jobs. Poll replies carry the start and finish times and the last three log lines.
- **Transcripts an AI can work from.** `vibe_get_transcript` returns timed phrases with each cut join marked, page by page; the word format carries the page text too. `vibe_map_time` maps a moment between the recording and the current cut.
- **Repeated phrases.** A word cut says which copy it picked (word numbers and times), and `occurrenceIn: "kept"` counts only the copies still in the cut.
- **Clearer replies.** Time mapping and listening say when unrendered cuts put them on different clocks. A timeout says whether the call was a job. A render lists the proposed edits it left out. `vibe_delete_project` without `confirm` shows what would be removed.
- **A smaller default list.** The 24 default tools now take 18.6 KB of listing, down from 30.3 KB, and every input keeps a type so strict AI apps read it correctly. The help for rarely used inputs is one `vibe_list_tools { name }` call away.
- Changed replies to know about: `vibe_get_project { projectId, jobId }` returns only the job; `vibe_cut_words` refuses a call that mixes a phrase with word numbers; `includeBase64: true` returns an image block.

### Studio
- **See a cut change at once.** Review plays your pending edits straight from the original recording, so you hear a change before any render. Before and After switch without reloading, and the preview skips removed speech in a background tab too.
- **Undo and redo that are exact.** Undo, redo and Cmd/Ctrl+Z bring the cut back exactly as it was, for cuts, footage you put back and frame nudges. If the cut changed somewhere else, your click is not applied and the Studio shows the latest cut. An undo that can no longer run says so and points to Reset edits.
- **Follow the words.** The transcript follows playback inside its panel, and the keyboard moves word by word. Scrubbing lands on the frame you point at, and the waveform zooms for detailed edits and snaps hand edits to video frames.
- **Honest export numbers.** Export shows a file size only when the MP4 is a copy of the current version and time left only while progress is moving. Finished jobs get a plain notice, such as "Cut render done."
- Notes on speech you put back wait until you render the change. Every saved version is listed and you keep your place when you switch versions. Failed cancels and waveform loads can be retried. The Studio reloads projects when the connection returns. Screen readers no longer hear the waveform time on every frame.

### Setup
- **A Mac needs no Homebrew.** Setup downloads FFmpeg and ffprobe 9.0.2 when none is installed and checks each download against a pinned SHA-256 before using it. Windows x64 setup does the same; the Windows installer script still asks for FFmpeg first.
- `vibe-edit doctor` and setup print one clear next step when something is missing, show what is already installed, and say when the sample cut could not use speech recognition. Running the installer again reuses the existing build.
- The installer keeps the working launcher when an upgrade fails.

### Skills
- New recipes for checking sources and for framing screen recordings. Better guidance for B-roll, opening hooks, trimming to length, multicam, captions, audio and colour.
- Skills say how to review an edit in an AI app that cannot take images or audio.
- **Your edits to a skill are kept.** An upgrade replaces only a copy it recognises as an earlier release, and saves that copy first. A check now fails the build when a skill names a tool, command or flag that does not exist.

### Reliability
- A damaged project file is recovered from its previous save. A recording that changed since import is flagged before a cut.
- Rotated phone video imports the right way up. Accented captions and emoji survive on Windows.
- The same render cannot be started twice, and different mix previews can run together.
- The desktop app restarts its local server after a crash and asks before quitting during an edit. **Show in folder** works for exports in the browser and the desktop app.

### Any AI app
- **No favourite AI.** New projects no longer name one AI app for applying notes. An explicitly named app is used as requested; otherwise the first signed-in app that can run in the background is asked, and the agent list is ordered by name.
- **`AGENTS.md`.** One guide at the top of the repo tells any AI app how to set Vibe Edit up, how to run an edit and how to change the code.
- The README no longer links to pages hosted by one AI provider. Vibe Feedback and Vibe Package run from their own repos in any AI app.
- 122 MCP tools, 34 skills.

## [3.2.3] - 2026-12-19

### Edit plan, framing and graphics
- **Word-anchored plan edits.** `vibe_edit_add` and `POST /api/projects/:id/plan/edits` now accept `atWord` (`{ phrase, occurrence?, nearSec?, startWord?, endWord?, span? }`) so zooms, graphics, titles, music and effects can attach straight to spoken words. Anchors clamp words whose labels start in leading silence into kept footage, reject cut-away words clearly and handle adjacent overlapping transcript labels cleanly.
- **9:16 face crops stay on the full detected face.** When a detected face box fits inside a vertical crop window, the crop shifts to keep the whole box in frame instead of clipping an edge. When a close-up face is wider than the crop, the crop stays centered and the render notes list the sample times and note that reframe `fit` keeps the full picture. Older anchor-only face caches are looked up again automatically.
- **Clear audio gain validation.** Music and sound-effect edits now refuse conflicting `gainDb` and `luUnderVoice` settings together in both API validation and the render engine before FFmpeg inputs are added.
- **Hardened HTML and Three.js graphics rendering.** Browser rendering and web captures disable Chromium disk and GPU shader caches for clean temp-directory teardown, handle renderer crashes right away, retry transient screenshot drops once, verify non-empty PNG frames before FFmpeg encoding and detect visible unfilled `{{placeholder}}` text across direct DOM text nodes.

### Cuts, exports and Studio player
- **Fresh join checks across cut edits and exports.** Stale `joinMetrics` clear on pending cut edits and restore on `reset-cuts`, and MP4 exports re-check join dismissals under the project lock before writing finals so mid-export dismissal changes cannot commit stale QA results. Overlapping word-cut errors now include millisecond timestamps.
- **Slow-motion audition and non-Latin keyboard shortcuts.** The Studio player adds `0.25x` and `0.5x` playback speeds for checking tight word-edge cuts, and maps physical key codes (`Space`, `ArrowLeft`, `ArrowRight`, `KeyJ`, `KeyK`, `KeyL`, `Backslash`) for non-ASCII keyboard layouts without interfering with alternate Latin layouts or `Shift+\`.

## [3.2.2] - 2026-12-17

### Setup and doctor
- **Face detection is checked for real.** The doctor runs a face detect instead of trusting the installed version. An OpenCV without the face model shows as needing repair, and setup puts OpenCV 4 back. When detection fails or a sampled frame cannot be read, the render notes say on how many frames and why, and say the crop was centered only when no face was found. Face framing looks again after OpenCV is repaired or upgraded instead of reusing an old miss. If the doctor flags it after updating, run `vibe-edit setup opencv --confirm`. Its preview lists the same steps and Python as the real run and says when OpenCV already works, and a Python you set with `VIBE_EDIT_PYTHON` keeps its contrib or window build.
- Setup previews of other tools skip checks that cannot change their steps. Setup skips skills that already match and names backups as previous copies.

### Cuts and review
- **Dismiss what you checked by ear.** New `vibe_dismiss_review_item` dismisses a join from `vibe_review_cut` or a repeat from `vibe_check_repeats`, with a reason. A dismissal holds only for that exact join, or for the same words (compared as the repeat check compares them) at the same two places. QA, the lock and exports honor it, and check again after a dismiss or an undo. A join that leaves the cut loses its dismissal. `undo: true` reverses it.
- The repeat check reports phrases of three or more words said again within about 10 seconds.
- Tighten puts every edge on a frame. A pause whose cut would land in sound is left alone and listed as `trim_skipped`. A tighten with no end time covers the rest of the recording.
- Word cuts follow the measured sound when the word labels are slightly off, never past the middle of a word being cut. The cut takes the middle of every word it names; a word that would still count as kept is listed as `word_still_kept` to play. A kept piece of 1 s or less left with no voice and no words is cut; one that still plays a word, even part of one, is listed as `silent_piece` to play.
- Cut replies judge the edges that exist after a cut joins the one next to it. An edge at the start or end of the recording, with no footage beside it, is not judged as a join, and keeping a span back judges only edges that join other kept footage. Snapping to words never moves an edge to a louder frame than the time you gave.

### Captions
- **Caption size means pixels of a 1080p frame on every mix.** Size, outline and shadow scale with the frame, so a size that reads well on a 1080p Short reads the same on a 4K one. Burned captions read `fontSize` the same way. Default sizes are unchanged; a hand-set size on a 4K mix now renders twice as large as before.
- Two caption lines never share a frame at a line change. Cues timed to start together show one after another in order, each from its own frame; when too few frames remain, those cues share one caption.
- The transcript check covers every word the captions show. It flags kept words with no voice under them (`silent_word`) and words a cut edge splits while the voice runs across it (`cut_edge_word`). Touching kept ranges count as one piece, and words with no length are checked as the captions show them. A dismissed `silent_word` or `cut_edge_word` is checked again when the cut beside it changes. Final QA counts these, including in proposed captions the render includes, so a final can fail QA on words it used to miss.

### Notes, exports and media
- Feedback on a Short stays on the exact marked frame, including on longer mixes and after pauses that follow quoted words. After a recut, a note's start, end and marked frame each follow the cut, using the reviewed video's own timing or a unique quote; a mark that cannot be placed reliably stays on its original video and is flagged. Notes made on different renders keep their own times. Exported notes describe the video that was reviewed, even after a newer render of the mix.
- **Finals match the cut.** A final render refuses to run while cut edits are pending; apply them with `vibe_apply_cut_feedback` or discard them with `vibe_reset_cuts`. Previews still render with pending edits, and the Studio's Render final waits and points to Render changes or Reset edits in Review.
- `vibe_export_deliverable` exports a chosen mix, such as a vertical Short, with `mixId`: it copies that mix's latest confirmed full final. A preview rendered later no longer replaces it. A render from an older version whose length cannot be confirmed asks for one fresh full final and gives the exact call.
- New `vibe_list_sfx` lists the built-in sound effects with their file paths and lengths.
- Rendered graphics are named after their label or HTML file, and HTML graphics accept a label.
- Contact sheet cells keep the video's shape, including very wide, very tall and non-square-pixel video. Scene sheets report `sceneChanges` and `fillFrames` and say how the fill frames were chosen.

### Skills and docs
- The Short recipe covers exporting the vertical mix, cards placed off the face, caption sizing, punch-ins and audio levels for phone speakers. The core, dialogue pass, tighten and final review recipes name the dismiss call and the new review kinds.
- 117 MCP tools.

## [3.2.1] - 2026-12-17

### Cuts and the final check
- **A changed cut cannot ship without its master.** A final render refuses to run when the cut changed after the lock and says to run `vibe_lock_cut_and_master` again. QA fails a stereo final made from a mono master unless stereo was asked for.
- **Joins are judged by their sound.** The join check measures the sound at each cut edge against the room tone and the speech. A word label that runs past a quiet cut is a note, not a failure. A cut inside sound still fails and is listed first. A re-cut measures its joins again.
- **Word cuts land in the quiet.** `vibe_cut_words` puts each edge on the quietest frame between the words and says how quiet each edge is. `vibe_cut_span` does the same with `snap: "words"`; by default it keeps your times on whole frames, as the Studio and CLI do. A one-frame span is accepted, and span times the tools report can be passed back without moving a frame.
- **Short replies.** In AI apps, cut, tighten and fit tools reply with what changed, the new length, problems near the cut and the next step. A tighten preview lists what would change. `vibe_get_project` still shows the whole project.
- Kept pieces under 80 ms left between cuts go with the next cut unless a word sits in them, and `vibe_review_cut` lists any that remain.
- **Takes.** New `vibe_reject_take` keeps every take of a group that is not one line said twice. Take proposals skip lines that only sound alike. In the closing they skip a call to action that is only loosely alike or starts with a different verb ("Use the template", "Download the template").
- `vibe_fit_length` protects the closing call to action from its first step to the end, including steps said just before the last part of the talk.
- `vibe_run_qa` runs the same checks as the lock and lists any it skipped.

### Notes, captions and review
- Review notes survive recuts with their ids, resolutions, marked frames, images and the mix they were made on. On the same cut a note keeps its time and marked frame when they fall at its quoted words. `vibe_export_notes` includes notes from earlier versions and says when their words were cut. Until a mix is rendered again after a cut change, the export names the active cut instead of the old render.
- A missing frame image no longer stops a notes import: that note keeps the file name and the import says which image was not included. Exports keep frame image references.
- **Caption placement.** `offsetY` moves captions up or down inside the safe zone, so a talking-head Short can keep them clear of the face, hands and mic. `firstCueAtZero` shows the opening caption from the first frame.
- Caption timing checks cover every word and report measured onsets and transcript times separately.
- The transcript check catches likely ghost words and split words such as "open -source", leaves product names in a list alone, clears a low-confidence flag after a manual fix, and lets you dismiss a warning you have checked.
- `vibe_contact_sheet`, `vibe_extract_frame` and `vibe_sound_picture` read the latest render of a mix with `mixId`, so a 9:16 Short can be reviewed as it ships. Scene sampling says when it falls back to even spacing.

### Setup and doctor
- Setup installs face detection (OpenCV) with the core set. The doctor says when 9:16 framing is center only, and a face-following mix or render warns when face detection is missing.
- Setup and the doctor save the verified caption-capable FFmpeg, so the app, the CLI and every AI app run the same one.
- Setup makes a real "Setup check" sample project and shows the speech model download in MB. A Setup check project with an unrendered edit or a locked cut is left alone, and setup makes a new one. `vibe-edit sample` makes the sample project.
- `vibe-edit setup-prompt` names only commands that exist.
- Every command accepts `--help` and `-h`, and a mistyped command or tool name suggests the closest ones.
- The doctor accepts a launcher that runs another Vibe Edit copy of the same or newer version, such as the desktop app, and names that copy.
- The MCP server reports its build version and describes the current editing flow.

### Skills and docs
- Music and effect edits accept `luUnderVoice`, the level under the voice in LU (6 to 40), as the recipes set it.
- The core skill routes to every recipe. The shorts, feedback and final review recipes cover locking again after a cut change, caption placement, visible punch-ins that hold, a hook card, a music bed you have the rights to, closing a take proposal and checked false alarms.
- The update guide says to restart your AI apps after an update so they load the new copy. The README explains that the Studio opens in your browser at a local address and that there is no hosted website to upload to.

## [3.2.0] - 2026-12-16

### Changes in behavior
- **A shorter tool list by default.** The MCP server lists the core editing tools plus `vibe_list_tools` and `vibe_call`. Every other tool still works: call it through `vibe_call`, or by name from the CLI. Set `VIBE_EDIT_MCP=full` to list every tool as before.
- **Unknown options are refused.** Tool inputs are checked strictly. A misspelled or extra key returns an error that lists the accepted keys, instead of being ignored. Impossible times are refused before any work starts.
- **Local requests only.** The server answers only requests addressed to `127.0.0.1`, `localhost` or `[::1]`, and only from local pages or the desktop app.
- **Node.js 22.6 or newer** is required by the installers, the launcher, the CLI and the desktop app.

### Editing quality
- **Pacing levels you can tell apart.** Tight cuts every pause of 0.15 s or more and the breaths between phrases. Balanced keeps pauses under 0.3 s and turns longer ones into a short beat. Conservative removes only mistakes and keeps breaths. Each level's description now matches what the engine does.
- **Takes and fillers wait for you.** False starts and stutters are still removed. A complete line said twice and isolated fillers stay in the cut as proposals for you to approve or reject.
- **Cut exact words or any span.** `vibe_cut_words` cuts a phrase as spoken, even inside one kept range, and `vibe_cut_span` cuts or restores any source span. Both are in the CLI as `cut-words` and `cut-span`. Span edits snap to source frames and the quiet between words.
- **Joins inside sound fail the final check.** A cut that starts or ends inside a word or a sound now fails the final check and flags the export. Air at a join does not.
- **A clearer cut review.** Join audits flag only real problems and rank them. The review lists short wordless pieces, sounds the transcript has no words for, and a complete line that is said twice.
- **Framing.** The face crop follows a speaker who really moves. Punch-in strength follows the frame and lands on cuts. Portrait and landscape clips join with matching pixel shapes. B-roll can keep the speaker in a corner inset inside the safe zone.
- **Finals are checked before they ship.** Every final carries a QA result. A failing final is saved and marked with what to fix. QA also fails a file that would ship blank or silent.
- **One-frame edits keep exactly one frame.** A cut or edit one frame long stays one frame long after its times are stored and read back.
- Word and span edits stay on source frames, and an edit that changes nothing leaves a locked cut locked. Join checks run again whenever the words or cuts change.
- Sentence trims can be reversed, and a trim leaves room before the next line only where the transcript has a gap, so speech at a cut edge stays in.
- **Graphics stay inside the safe zone.** A speaker inset too large for the safe zone shrinks to the largest size that fits, and the result says so. The lower third sits slightly higher, so its box ends on the safe-zone edge.

### Captions
- Captions start on the spoken sound and stop at every cut join. Only words a cut clipped leave the captions. A word kept by exactly the minimum overlap at a join keeps its caption, the same way the cut keeps the word.
- Vertical videos get one-line captions centered in measured 9:16 safe zones. New settings cover word count, offset, margins and snapping to word onsets.
- Final renders check caption timing against the voice and list caption problems with a one-line fix each. Caption files survive a round trip through SRT and VTT.
- When the FFmpeg build cannot draw captions, the result says so and names the fix.

### Audio
- **One loudness target.** Finals land at -16 LUFS integrated with a true peak at or below -1 dBTP, measured on the encoded mix and corrected after music and effects are added. The QA check uses the project's own target.
- **Mono speech stays mono** through the mix and every export.
- **Music and effects sit under the voice.** With no level set, they default to 27 LU under the voice without ducking. Short effects are measured over a loudness window with a peak ceiling.
- Speech detection handles quiet recordings and recordings with no pauses. Stereo WAV files keep their channels.
- Even levels saves a new version, and its summary lists the phrases it moved.

### Exports
- **MP4 export asks which result to use.** An MP4 export keeps effects added after the edit plan, such as a grade or burned captions. When both the plan and the active version changed since the plan was last rendered, it stops and asks. Choose `source: "active"` to keep the active version and its effects, or `source: "plan"` to render the plan from the master. The Studio shows both choices in plain words, and the CLI takes `vibe-edit export <projectId> --source active|plan`.
- `preset: "review"` (or `vibe-edit export <projectId> --preset review`) makes a fast mono review copy. `preset: "phone"` keeps a copy under 30 MB.
- MP4 export uses the saved active version when the main mix has no kept edits of its own, such as a vertical version made from its own mix.
- MP4 exports notice a replaced overlay, graphic, audio or LUT file even when its name, size and modification time stay the same, and a file replaced during the render stops the export instead of shipping the old picture.
- An overlay that cannot be read only blocks the exports that use it. The saved video, audio stems and captions still export.
- Render cache pruning keeps the caches a running render is using, the caches touched within the last hour and the four most recent older sets of inputs per project.
- Exports return their file path. The FCPXML export is named by its format and still opens in DaVinci Resolve and Final Cut Pro.

### Studio
- A simpler review flow: one Run button, grouped cuts, span edits and safe previews of older versions.
- Finish shows plain export names, more scopes, music and speaker inset pickers, caption timing and what to fix on a final.
- Frame labels read correctly at fractional frame rates, loudness readouts never show a blank number, and the pacing text uses the engine's numbers.
- Setup shows its plan before it installs, and one background install keeps its progress while you switch projects.

### Setup
- **One command.** `vibe-edit setup` installs the free core (an FFmpeg that draws captions, a managed Python 3.12 or 3.11 and the speech model for this computer), connects the AI apps it finds, installs the core skills and runs a first cut on the sample. It shows the plan and asks first; `--confirm` skips the question.
- **Ready means ready.** The doctor says ready only with a speech model and an FFmpeg that can draw captions. When something is missing it prints one `Fix:` line with the command.
- Setup never installs into an active Python virtual environment, and misspelled setup options are refused.
- The installers stop with the exact command to run when Git, Node.js, Python, FFmpeg or ffprobe is missing.
- **Setup reports every failure.** Full setup lists each AI app it could not connect and each skill folder it could not update, with the skill that stopped it, and its result is not ok when one fails. Cancel stops before the next file, skill or launcher change, lists what finished (the launcher too), and stops every installer setup started. On Windows it ends each installer's whole process tree.
- The Windows installer stops on any failed Git, npm, Node.js or FFmpeg command. It checks that the new build runs and matches the downloaded version before it writes the `vibe-edit` command or changes PATH.
- On macOS, a file in a protected folder fails within two seconds with the setting to turn on, instead of waiting on a timeout. The CLI waits for that check to finish before it exits.
- `vibe-edit serve` opens the Studio that is already running instead of failing on a busy port. `vibe-edit` with only flags does the same, and `-y` works like `--yes`.

### AI connections
- **A launcher that survives Node updates.** Every AI app entry runs one launcher in the Vibe Edit home `bin/` folder, which finds Node each time it starts.
- **Repair.** The doctor marks an entry that will not start and prints `Repair: vibe-edit setup-mcp --repair`, which rewrites every stale `vibe-edit` entry after a backup and leaves other servers alone. Add `--client <id>` to repair only that app.
- **Your settings stay as written.** An unreadable or malformed config stops the change and is reported with its path, including a config in an older location and a file that is not UTF-8. Backups keep the exact bytes of the file and get their name only once complete. Writes to one file run one at a time and start over if another program changed it. A switched-off entry is switched on and checked, and results leave out env values.
- **Another program's save is kept.** If an app saves its config at the moment Vibe Edit swaps in the change, the result reports the conflict and the backup. When two saves collide, one stays in the config and the other is kept as a named copy listed in the result. A config file another program creates at the same moment is never replaced, including on drives without hard links. If the replaced file cannot be read back, the result says whether the config holds the change, with the real error and both saved copies.
- **One owner per lock.** Only one process at a time owns a setup lock, including threads of the same process, and a lock left by a closed process is cleared by one process at a time. A lock held by a running Vibe Edit process is never taken over, however old, and a lock that could not be removed after a finished change is reported without hiding the change.
- TOML configs are read in full: quoted keys, comments inside arrays and look-alike text in strings stay as written. An inline or dotted `vibe-edit` entry is reported with the fix, not rewritten. Dates and times that cannot exist, such as February 30, are refused and the file is left alone.
- Skill updates install beside the current copy and then swap in. If the swap fails, the installed copy comes back and the error names the backup. Two updates of the same skill run one after the other, each backup gets its own folder, and the old copy is deleted only after its backup matches it. Backups keep links exactly as written, and a changed link counts as a change.
- Config locations were checked for every supported client, and `vibe-edit install-skills` adds the six core skills. `install-skills all` adds every skill.
- The skills now carry a full edit loop, a twelve-point final review mapped to the tools, and recipes for shorts, talking-head videos and tutorials that end at that review.

### Desktop updates
- The desktop app checks for signed updates at launch and every six hours, verifies each download, and asks before a restart would interrupt running work. Choose **Releases** (default) or **Every update** in Settings. See [docs/UPDATES.md](docs/UPDATES.md).
- **Clean shutdown.** Quitting or updating the desktop app shuts its server down cleanly and stops every AI worker and engine process it started, including checks that ran outside a job. A cancelled job waits until every process its engine started has stopped. While the server shuts down it refuses new jobs and new engine work with a clear message and lets requests in progress finish. Helpers an engine leaves running when it exits, fails or is stopped are stopped too, and setup reports each installer it starts so quitting stops it even if setup stops responding. A server that has not stopped after 10 seconds is ended, and the workers it listed are asked to stop and forced after six more seconds. Settings the app gives its server stay out of the environment of AI apps and other child processes.
- **Each window stops only its own work.** Closing one Vibe Edit window no longer stops work in another window that uses a different library.
- **Restart for an update checks every running job** on the server, from any client, and asks again for work that starts while you confirm. If running work could not be checked, it says so and asks first, and **Restart anyway** installs the update.
- Cancelling setup just as an installer starts no longer hangs. On Windows, a stop that taskkill refuses is forced, and a failure is logged with the next step.
- **The Every update feed never moves backward** unless a rollback is run on purpose. New packages are checked before the feed changes, and the feed and its source tag move together, so the feed is never missing. Downloads of the previous build stay available.
- **Rollback takes a commit.** Run the Every update workflow with rollback on and the full SHA of an earlier `main` commit. That build ships with a fresh update number.
- Both update channels check every uploaded file, downloading and hashing it when GitHub gives no checksum. A first publish that stopped partway resumes from the same checked files.
- **Release checks verify signatures.** Each updater signature is checked against its bundle, the configured key and the release version before upload.

### Notes import
- Review notes use the shared vibe-note format. Drop a notes `.json` file on the Studio, or call `vibe_import_feedback { projectId, path }`. Notes on the same cut keep their time and marked frame. After a recut, a note follows its quoted words. Notes from a file that names no video keep any time inside the cut and follow their quoted words when the time falls past it.
- `vibe_export_notes` returns the active version's notes in the same format, with drawings and marked frames.
- Comparison notes and marked frames survive export and reimport. Exported notes use the version's own clock, and a comparison stays only when it names a different cut.

## [3.1.0] - 2026-12-16

### Check a graphic before rendering it
- **Layout preview:** `vibe_render_html_graphic` takes `previewOnly: true` to capture a few sample frames in seconds without encoding the video (`checkTimes`, by default at 15%, 50% and 85% of the graphic). It reports content that overflows the frame, elements clipped at the edge, broken images, missing fonts, empty frames, and page or console errors, and saves a contact strip.
- **On the real footage:** With `overSec`, the samples are placed over the project's video at that second, so placement can be checked against the shot before a full render. The motion and 3D skill now runs this preview first.
- **Clean failures:** A failed or cancelled HTML or Blender render removes its partial output. The browser always closes and releases its video decoders, even when a render fails.

### Transcription
- **GPU when available:** faster-whisper uses a supported NVIDIA GPU when one is present and falls back to the CPU automatically if the GPU fails to start or fails mid-run. `VIBE_WHISPER_DEVICE` (`auto`, `cuda` or `cpu`) overrides the choice.
- **whisper.cpp recovery:** Stale output is cleared before each run, and a crash is retried once on a single thread.

### Frame-accurate transitions
- Transitions, punch-ins, J and L cuts, multicam slices, edit-plan pieces and motion plates keep their frame rate and their last frame on FFmpeg 7.1. The rate is set after the last timestamp change, and scaling happens after the rate is set.

### Safety and reliability
- **Imported web files cannot run in Studio:** Imported HTML, SVG, XML and script files are served as downloads under a strict sandbox policy.
- **Stopping stops everything:** On macOS and Linux, cancelling a job stops its whole process tree (FFmpeg, Chromium, Blender), not only the engine. Stopping `vibe-edit serve` cancels its running jobs, so no render keeps running after the server exits.
- **Job history is written first:** A finished job is on disk in the job history before anything waiting on it continues.
- Concurrent waveform requests for the same project share one decode.
- The desktop app reads the server health check as JSON and waits up to 10 seconds for a cold start.

## [3.0.0] - 2026-12-16

### Cutting that keeps every word
- **Cuts follow the real sound:** Each word's end grows to its measured decay. Stop consonants keep their release even after a short closure tick, and soft onsets (`h`, `f`, `s`, `w`) are kept. Breaths are not mistaken for releases.
- **Sentence ends get room:** After a sentence ends, the cut keeps a short tail of air (0.12 s Tight, 0.18 s Balanced, 0.25 s Conservative), so joins no longer sound rushed.
- **Pauses are cut after padding:** Long pauses are measured and shortened after word padding is applied, with their own tail margin, so the Tight level trims air without clipping endings.
- **Redo removal:** When a spoken retake marker (such as "cut cut") follows a short fragment and the next sentence rewords the previous one, the whole first attempt is removed, not just the fragment.
- **Measured against 1.5.2 and 2.0.0:** On five real recordings at Tight, clipped word endings fell from 6, 9, 7, 10 and 3 (1.5.2) and 0, 1, 1, 3 and 0 (2.0.0) to at most 1 per recording, and in the final blind listening round the new cuts were preferred in all three pairs.

### Cut review, tighten, fit, hooks and sponsors
- `vibe_review_cut` checks the current cut before export: joins inside running speech, the same word on both sides of a join, a dropped final line, a mid-sentence ending, long kept pauses and tiny kept pieces, each with a source time, severity and plain message.
- `vibe_tighten_range` shortens pauses in a chosen range only. `vibe_fit_length` reaches a target length by dropping whole low-value sentences while protecting the opening and closing lines.
- `vibe_find_hooks` ranks cold-open lines from later in the video, and `vibe_find_sponsor_segments` finds sponsor reads with where to segue in and where to return.
- Studio's new **Checks** panel runs all of these and seeks to each flagged moment. New skills: `/final-review`, `/tighten-pauses`, `/sponsor-segue`.

### Audio
- **Even levels:** Each spoken phrase rides toward one level (median-referenced, limited to plus or minus 6 dB, with a dead band) with gain moves placed in the pauses and a limiter on the output. Video is copied untouched. `vibe_measure_levels` reports the spread first. Available in Studio Checks, MCP, CLI (`levels`, `even-levels`) and the new `/even-levels` skill.
- **Mono stays mono:** Transitions, J and L cuts, and picture in picture keep a mono dialogue track mono.

### One library, live in Studio
- Studio, the desktop app, the CLI and every MCP client share one library folder. A running server announces itself in `server.json`, and edits made by any AI appear in the open Studio within a second or two.
- `vibe-edit migrate` brings projects from older per-folder libraries. `vibe-edit diagnose` writes a problem report with no media or transcripts.
- Each bundled skill is also an MCP prompt.

### Sources, imports and deliverables
- Project assets (copy, link or reference), link import, watch folders, caption import (SRT and VTT), web page capture (headless Chrome when Playwright is not installed), openly licensed image search with attribution, local narration voices, and clip fetches from public video pages, all marked for review where the license needs a look.
- New exports: Premiere XML, chapters with a description block, size estimates and `.3dl` LUTs.

### Edit plan and mixes
- One reviewable timeline of edits per mix: zooms, B-roll, graphics, captions, titles, transitions, speed, music and sound effects, pinned to source words so they survive cut changes.
- Keep, reject or reopen each edit, preview before and after, undo and redo up to 50 steps, validate, and render the whole plan in one pass. Separate mixes for 16:9, 9:16 and other formats.
- Studio's **Edits** view in Finish reviews the plan.

### Setup
- Per-platform detection grouped by Core, Speech and audio, Motion and 3D, Framing and sources, and AI clients, with versions and what each tool unlocks.
- Installs are dry runs until confirmed. Steps that need a password hand back the exact command. Large apps link to their official downloads.
- One-command starters for HTML, Three.js, Blender, HyperFrames and Remotion each render a 3 second test plate. `connect` adds the MCP server to Claude Code, Claude Desktop, Codex, Antigravity, Gemini CLI, Cursor, OpenCode, Grok, VS Code, Windsurf and Zed, with a backup of any changed config.

### Tools and tests
- 106 MCP tools (from 66) with read-only, destructive and open-world annotations on every tool, and 32 skills.
- `scripts/smoke_all_tools.mjs` calls every MCP tool against a real project (99 pass, the rest need optional tools or `--network`).

## [2.0.0] - 2026-12-15

### Articulation-Safe Cutting & Automatic Best-Take Picker
- **Fixed tight cut clipping:** Upgraded the `tight` cut profile to protect trailing word endings, fricatives (`/s/`, `/f/`, `/sh/`, `/th/`), soft onsets (`/h/`, `/f/`, `/s/`, `/w/`), and stop-consonant release bursts (`/t/`, `/k/`, `/p/`, `/d/`, `/b/`, `/g/`) by scanning past 40-75 ms stop closures against room-tone-adaptive thresholds.
- **Automatic multi-take detection & best-take scoring:** Groups consecutive retakes and false starts, picks the cleanest complete take using completeness, pacing, energy stability, and filler penalties (while preserving intentional rhetorical repetition), and lets you swap takes in 1 click inside Studio Review, MCP (`vibe_select_take`), or CLI.
- **Join audit & repeat checker:** Added `audit_joins` (real source RMS strips per cut join) and `check_repeats` (remaining duplicate phrases, long pauses, or short kept slivers), plus configurable half-sine join crossfades (`--fade-ms`).

### Color Grading, Camera Log Math & Digital Scopes
- **15 mathematical camera Log curves & gamut matrices:** Supports Sony S-Log / S-Log2 / S-Log3, Apple Log, Panasonic V-Log, Canon C-Log / C-Log2 / C-Log3, Nikon N-Log, Fujifilm F-Log / F-Log2, ARRI LogC3 / LogC4, and DJI D-Log / D-Log M compiled into tetrahedral 33x33x33 `.cube` LUTs.
- **Parametric Look engine & 7 curated presets:** `clean_rec709`, `warm_editorial`, `crisp_studio`, `film_matte`, `teal_orange`, `moody_dark`, and `high_contrast_mono`, plus custom `.cube` LUT compilation (`create-lut`) and shot-to-shot reference color matching (`color-match`).
- **Digital color scopes:** Measures luma quantiles, black/white clipping percentages, RGB tone casts, skin-tone vector angle and coherence, plus Waveform, RGB Parade, Vectorscope, and Histogram scopes in Studio, MCP, and CLI.

### Audio Pro Suite
- **6 microphone profiles + hum notch:** Added `podcast` and `broadcast` mastering profiles alongside `no_mic`, `wireless`, `dynamic`, and `shotgun`, automatic 50/60 Hz mains hum Goertzel detection + surgical notch filtering, optional `--declick` and `--dereverb`, and configurable target LUFS.
- **Sync, ducking, beats & loudness audit:** Added 50 Hz cross-correlation audio sync with clock-drift measurement, speech-driven music ducking (`duck`), tempo/beat/downbeat detection (`beats`), and loudest/quietest speech moment loudness auditing (`loudness`).

### AI Visual Inspection, Video Ops & 3D Graphics
- **AI visual inspection tools:** Contact sheets (`uniform`, `scene`, `activity` with automatic Log/HDR preview), single frame/crop extraction, paired sound + picture strips, eye-line face detection, screen-activity wait detection, and lip-sync drift checks.
- **Video operations & repurposing:** Eye-line-anchored punch-in and aspect reframing (`16:9`, `9:16`, `1:1`, `4:5`, `WxH`), PiP and split-screen compositing, 8 transition styles, speed ramps, J-cut / L-cut split edits, audio-synced active-speaker multicam switching, safe-zone burned captions, standalone Shorts clip extraction, and CMX 3600 EDL export.
- **HTML / Three.js & Blender 3D renderers:** Deterministic frame-by-frame Playwright/Chromium renderer (`window.vibeSeek(sec)`) for HTML/Canvas/Three.js ProRes 4444 alpha plates, plus headless Blender CLI rendering for `.blend` files and Python `bpy` scripts.

### 65 MCP Tools, Complete CLI, Creative Stack Setup & 28 Portable Skills
- **65 MCP tools & full CLI:** Expanded `@vibe-edit/mcp` from 18 to 65 annotated tools, and upgraded `vibe-edit` CLI with direct commands (`cut`, `audit`, `master`, `grade`, `color-analyze`, `color-match`, `create-lut`, `sync`, `duck`, `beats`, `loudness`, `contact-sheet`, `frame`, `punch-in`, `pip`, `transition`, `speed-ramp`, `split-edit`, `multicam`, `captions`, `clips`, `render-html`, `render-blender`, `qa`, `doctor`, `setup`, `scaffold`, `skills`, `install-skills`, `connect-mcp`) plus `vibe-edit tool <name> '<json>'` to call any MCP tool from the terminal.
- **Creative Stack setup drawer & scaffolders:** Detect, install safely without sudo, and scaffold starters for FFmpeg, Python 3, Node.js, Whisper, Silero VAD, DeepFilterNet3, Earshot, HyperFrames, Remotion, Three.js, Blender, Playwright, Chromium, OpenCV, Pillow, yt-dlp, and DaVinci Resolve.
- **28 portable workflow skills:** Shipped 28 skills in `skills/` with one-click installation to Claude, Codex, Antigravity, Cursor, OpenCode, `~/.agents`, or all clients, plus Grok CLI MCP configuration.

## [1.5.2] - 2026-12-14

- Save an unchanged master without repeating picture and sound checks. Exports verify the staged file against the version checksum, retain warnings and run fresh checks if the audio profile changes.
- Speed up SRT and VTT exports on long timelines while preserving word order and overlapping cuts.

## [1.5.1] - 2026-12-12

- Use the same frame rate from planning through export when proxy timestamps vary slightly. Avoid adding a frame at every cut when opening earlier projects.

## [1.5.0] - 2026-12-12

- Choose one video to start. Stream large local imports with progress and cancellation, or open an existing path in place.
- Find the next transcript match with Enter. Reduce invented closing lines in MLX Whisper and keep uncertain speech when the audio supports it.
- Scope notes to matching media and restore the correct master, graphics and metrics from history.
- See exports beside the player. Save checked files atomically, reject empty captions and distinguish unavailable safe-zone checks.
- Preserve frame counts across rounding, mastering and timeline exports. Protect outer trim edges.
- Restrict the preview route to project media and give desktop launches their own server.

## [1.4.1] - 2026-12-12

- Seal the full macOS application bundle with an ad hoc signature, including the local Studio runtime.
- Verify the signature and bundled server on both Mac architectures during release.

## [1.4.0] - 2026-12-12

- Open Field Notes to try two real edits with original music and timed titles.
- Find a phrase in context. Audition the original audio, jump to the edit and see exactly which gaps came out.
- Render or reset pending trims. Mastering includes range changes and new versions restore the matching cut list.
- Desktop installers now include the Studio server, Python engine, sample and runtime packages. Node.js 20+, Python 3, FFmpeg and ffprobe are required.
- Block cross-site API reads, isolate uploaded files and pin CI actions.

## [1.3.1] - 2026-12-12

### Desktop Packaging Fix
- **Tauri build command isolation:** Fixed `beforeBuildCommand` and `beforeDevCommand` in `apps/desktop/src-tauri/tauri.conf.json` to invoke dedicated `build:frontend` and `dev:frontend` scripts targeting the workspace root, eliminating recursive `tauri build` invocations during desktop bundling across macOS, Windows, and Linux.
- **Linux AppImage runner safety:** Set `APPIMAGE_EXTRACT_AND_RUN=1` in the desktop release workflow for reliable headless Linux bundling.

## [1.3.0] - 2026-12-12

First tagged desktop and Studio release of Vibe Edit.

### Audio & Color Engine
- **Measured pre-leveling audio mastering:** Measures full-band room tone and `>4 kHz` hiss before loudness leveling, projects post-gain noise floors, automatically bypasses clean studio mics, caps noise reduction below speech, and verifies finished mix LUFS, noise floor, hiss floor, and SNR.
- **HDR-to-Rec.709 tonemapping:** Automatically tonemaps PQ (`smpte2084`) and HLG (`arib-std-b67`) footage to Rec.709 before applying the look, with a source badge (`PQ to Rec.709` or `HLG to Rec.709`) in Studio when active.
- **Strict `.cube` LUT validation:** Refuses `--lut` unless `--level heavy`, validates suffix, size cap, and LUT headers, and stages LUT bytes cleanly outside caller paths.
- **Reliable re-render & encoding:** Drops sub-frame kept slivers before single-pass concat so tiny spans cannot fail exports, adds subprocess timeouts, and automatically falls back from hardware encoding to CPU `libx264` on encode failure.

### Studio & Tauri 2 Desktop App
- **Zoomable Review waveform:** Added `1x / 2x / 4x / 8x` zoom controls and `Cmd/Ctrl + wheel` playhead-centered zoom, and fixed canvas/observer re-creation during playback.
- **Inline revision strip:** Added compact Tab 2 version switching (`v1..vN`) with `-% trimmed` deltas, one-click restore, and locked-master LUFS/SNR readout.
- **App-wide interface zoom:** Added persistent `85%-125%` UI zoom (`Cmd/Ctrl + = / - / 0`), documented in the `?` shortcuts modal and wired to the native macOS `View` menu (`Zoom In`, `Zoom Out`, `Actual Size`).
- **Live job cancellation:** Added `POST /api/jobs/:jobId/cancel` and a Studio `Cancel` control with clean subprocess teardown.
- **Desktop server verification:** Tauri desktop shell now verifies `GET /api/health` returns Vibe Edit JSON before attaching to an existing local port.

### Security & Stability
- **Path & origin hardening:** Enforced canonical `realpath` symlink-escape checks and malformed-URI rejection across media, export, static, and SFX routes; added loopback `Origin` CSRF checks on state-changing `/api/*` endpoints and WebSocket `/ws` upgrades; blocked prototype-pollution keys on SFX lookups.
- **Resource guards:** Added a `250 MB` free disk-space pre-flight check before heavy renders and capped completed-job history retention.
