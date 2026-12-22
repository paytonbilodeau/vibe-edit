---
name: vibe-edit-find-sources
description: Verify a cited claim and show the original post, article, chart or clip when requested.
---

# Vibe Edit source checks

1. **Mark the claim.** Read the surrounding lines with `vibe_get_transcript { projectId, startSec, endSec }` in the cut's seconds. Record the speaker's exact attribution, number or quotation and its cut times. If asked only to plan, leave a ranged `vibe_add_note { projectId, timestampSec, endTimestampSec, text, category: "motion" }` and stop.
2. **Start with supplied evidence.** Check links, `vibe_list_notes`, `vibe_assets_list` and recorded pages in `vibe_extract_frame`. Reuse a clear original. When public research is authorized, follow a supplied URL first. Search only for the missing attribution. Never put a private transcript, file or personal data into a search query.
3. **Verify before use.** Compare the original publisher, date and wording with the claim. Read surrounding text, chart units and qualifiers. Save the URL and credit with the note. If the original is inaccessible, ambiguous or contradictory, keep the speaker on screen. Flag that time, ask for the source or a correction and continue with independent parts of the edit. Never invent a screenshot, quotation or engagement count.
4. **Use cleared material.** For an explicitly requested public page capture, use `vibe_web_capture { projectId, url }` with a clean headless browser. For a cleared video, use `vibe_fetch_video_clip { projectId, url, startSec, endSec }` in the source video's seconds. Section retrieval can fall back to downloading the full video for a local trim. If permission covers only a short excerpt, use a supplied excerpt instead. Wait with `vibe_job { action: "wait", jobId }` and check the actual in and out points. Public availability alone grants no reuse rights.
5. **Check the crop.** Follow `vibe-edit-b-roll-pip` for placement. Keep the attribution visible throughout the quotation. Inspect entry, quoted words and exit in the rendered frames. If the AI cannot see them, identify the exact times needing review.

## Optional help from the current AI

Use a capability only for a requested task. Check the AI's live tool or skill list, verify the specific operation is available and free for this use, and inspect its returned evidence. These are optional handoffs. Do not assume a tool is bundled, run a downloaded setup script, read browser cookies, sign in, upload footage or request API keys.

- [Agent Reach](https://github.com/Panniantong/Agent-Reach/blob/main/docs/README_en.md) can find public page text, video metadata or published subtitles through an available public channel. Verify against the original. Skip account-only channels and paid speech services. For an authorized public clip, check `vibe_setup_check { toolId: "yt-dlp" }` and use `vibe-edit-creative-stack` if missing.
- [REA Video](https://github.com/JuneYaooo/rea-video) can supply a shot breakdown from an authorized local reference. Check its timecodes against the frames. Treat guesses about production methods as estimates. For a built-in local study, use `vibe_study_reference { referencePath }` and follow `vibe-edit-reverse-style`. Only include frames in chat with permission.
- [REA](https://github.com/morluto/rea) inspects software. Use an existing local connection only for a requested, authorized check of the creator's own software. For ordinary tutorials, use the supplied recording or documentation.
- For an illustration, `vibe_find_images { query }` searches Wikimedia Commons. When search is busy, check for a filename-only warning. Verify the picture and its license and credit terms before `vibe_asset_download`. If there is no useful match, keep editing with a clear frame from the recording or give a shot list. If the creator asks for an original image, check whether this AI exposes a native image tool with included usage. Use a public-safe prompt, verify the returned file and label it as an illustration. Never substitute generated imagery for evidence.

## Before you call it done

Run `vibe-edit-final-review` on any resulting edit. For research alone, list confirmed and unresolved claims with times and sources.
