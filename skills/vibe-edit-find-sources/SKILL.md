---
name: vibe-edit-find-sources
description: Verify a cited claim and show the original post, article, chart or clip when requested.
---

# Vibe Edit: Find Sources

1. **Mark the claim.** Read the surrounding lines with `vibe_get_transcript { projectId, startSec, endSec }` in the cut's seconds. Record the speaker's exact attribution, number or quotation and its cut times. If asked only to plan, leave a ranged `vibe_add_note { projectId, timestampSec, endTimestampSec, text, category: "motion" }` and stop.
2. **Start with what the creator supplied.** Check links, `vibe_list_notes`, `vibe_assets_list` and any recorded page in `vibe_extract_frame`. Reuse a clear original. If a URL is supplied, go straight to that page. Only search for a missing, specific attribution when web research is authorized and available in your AI app.
3. **Verify before use.** Compare the primary source's author or publisher, publication date and exact wording with the claim. Read the surrounding paragraph, chart units and qualifiers. Save the URL and credit with the note. If the original is inaccessible, ambiguous or contradicts the speaker, stop work on that claim. Leave the speaker on screen, flag the time and ask for the original or a correction. Never recreate a screenshot, quote or engagement count.
4. **Use cleared material.** Capture a public page with `vibe_web_capture { projectId, url }` or take the relevant seconds of a public video with `vibe_fetch_video_clip { projectId, url, startSec, endSec }`. Wait with `vibe_job { action: "wait", jobId }` for any job. For an illustration, `vibe_find_images { query }` searches Wikimedia Commons. Check its license and credit terms before `vibe_asset_download`. A related image cannot establish a claim.
5. **Check the crop.** Follow `vibe-edit-b-roll-pip` for placement. Keep attribution visible throughout the quotation. If your AI app accepts images, inspect the returned frames at entry, on the quoted words and at exit. Otherwise ask the creator to check those times on the rendered preview before approval.

Terminal equivalents include `vibe-edit fetch-clip <url> --start 12 --end 18 --project <id>` and `vibe-edit find-images <query>`.

## Before you call it done

Run `vibe-edit-final-review` on any resulting edit. For research alone, list confirmed and unresolved claims with times and sources.
