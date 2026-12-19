---
name: vibe-edit-multicam
description: Sync a conversation recorded on multiple cameras and review the automatic angle switches.
---

# Vibe Edit: Multi-Camera Editing

1. **Map the room.** Identify the wide shot, each close-up and which voice each microphone favors. Camera 0 is the project source. List only the additional files in `cameraPaths`. Choose the cleanest track that contains the whole conversation as `masterIndex`. Keep scratch audio for sync, then mute it in the output by using only that master.
2. **Prove sync first.** Use `vibe_sync_audio { projectId, referencePath, secondaryPath }` against the chosen master. Check `synced`, `offsetSec` and `driftMsPerMinute`. Stop on a missing common sound or drift that would pull lips a frame out of sync. Get aligned files before switching. Compare each angle under matching light with `vibe_analyze_color`.
3. **Make a first pass.** Use `vibe_multicam_switch { projectId, cameraPaths, masterIndex, switchMinSec: 4, autoSync: true }` and wait with `vibe_job { action: "wait", jobId }`. Read `switches` and `offsetsSec`. The automatic choice follows audio energy. It cannot identify a wide shot or force a particular angle at a given time.
4. **Review the conversation.** Open wide for orientation. Stay on a speaker through a thought, usually 4 to 12 s. Never accept a shot under 1 s, including a short tail. Ignore a quick “yes” unless the reaction changes the meaning. Go wide for crosstalk, shared laughter and resets. Flag exceptions by time and desired angle for manual correction. Increase the minimum if the whole sequence cuts too often.
5. **Verify the exported MP4.** If images are supported, inspect `vibe-edit contact-sheet <file> --mode scene --out angles.jpg` and frames around switches. Ask the creator to check the returned file for lip sync near the start, middle and end, consistent room sound and any unseen changes.

## Before you call it done

Run `vibe-edit-final-review` on the switched file, especially framing, audio and sync.
