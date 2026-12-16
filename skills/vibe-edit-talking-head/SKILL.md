---
name: vibe-edit-talking-head
description: Complete solo talking-head YouTube or explainer edit in Vibe Edit from raw footage to mastered export.
---

# Vibe Edit — Talking-Head Video

1. **Create & cut**: `vibe_create_project` -> `vibe_run_first_cut` (`balanced` for long-form, `tight` for high-tempo).
2. **Verify takes & joins**: run `vibe_audit_joins` and `vibe_check_repeats`. Swap any alternate takes with `vibe_select_take`.
3. **Lock cut & master**: run `vibe_lock_cut_and_master` with the exact mic profile (`shotgun`, `dynamic`, `wireless`, `no_mic`, `podcast`, `broadcast`) and camera-matched Log/Rec.709 color grade or preset.
4. **Camera punch-ins**: detect the speaker's eye line with `vibe_detect_faces`, then apply subtle 1.08x-1.14x punch-ins (`vibe_reframe_punch_in`) across jump cuts and key statements.
5. **Motion graphics & screen framing**: plan beats with `vibe_plan_beats`, render with `vibe_render_motion` (HyperFrames, Remotion, Three.js, Blender, or Canvas), or composite screen recordings via `vibe_compose_pip`.
6. **Verify & export**: inspect key moments with `vibe_contact_sheet` and `vibe_run_qa`, then export MP4 + FCPXML/OTIO/SRT via `vibe_export_deliverable`.
