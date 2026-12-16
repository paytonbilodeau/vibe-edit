---
name: vibe-edit-hook-fit
description: Select a compelling cold-open hook and trim videos to a target runtime in Vibe Edit.
---

# Vibe Edit — Hook Selection & Fit-to-Length

- **Cold-open hook**: search the transcript (`vibe_get_transcript`) for the sharpest payoff, surprise, or emotional beat. Audition it (`vibe_extract_audio_clip`) and propose placing a 3-6 second tease ahead of the intro (never inventing claims the video does not deliver).
- **Fit target length**: list kept ranges (`vibe_get_project` with `include: ["cutRanges"]`), rank low-essential tangents and repeated explanations first, and toggle non-essential ranges off via `vibe_batch_edit_cuts` while preserving narrative transitions and verifying joins with `vibe_audit_joins`.
