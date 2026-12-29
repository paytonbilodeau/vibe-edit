---
name: vibe-edit-creative-stack
description: Repair a Vibe Edit setup, connect one more AI app or add one named local tool. For a first install from the GitHub link, follow the repository's AGENTS.md and its release installer.
---

# Repair and extend a setup

This is for an engine that is already here. For the line "Set up Vibe Edit for me", use the release installer in the repository's `AGENTS.md` with full setup, including speech.

Start with the requested edit. If the engine already works, skip setup. Get the core edit working first. Then use `vibe-edit-toolbox` to suggest the free tools that fit this creator. Keep projects local. No API key, paid service, browser window or desktop editor is needed for the core workflow.

## Check and repair this computer

1. Use `vibe_setup_check` or `vibe-edit doctor --json` to check prerequisites. For a single tool, pass `toolId`. The full report with `detail: true` includes paths, licenses and plans. Missing optional tools do not block a cut.
2. Preview `vibe_setup_install { toolId: "setup" }` or `vibe-edit setup --dry-run`. Without a `client`, it leaves every AI app's configuration alone and works through the CLI. Setup checks FFmpeg and Node, prepares private Python packages for speech and face framing, and runs a sample cut. Speech verification can download model weights. Only when the creator asked for a light setup, use `basic: true` or `--basic` in both steps to skip those downloads.
3. If the creator already authorized setup and the plan fits that permission, proceed with `confirm: true` or `--confirm`. Ask only about a missing permission or a choice that changes the outcome. Never change approval settings, request passwords, retry with sudo, install into system Python or replace another project's environment.
4. Wait for each job with `vibe_job { action: "wait", jobId }` until it finishes. Check the actual result. `basicVerified` confirms a sample cut. `speechVerified` confirms the sample transcript. A doctor check alone proves neither. If blocked, report the specific step, any `needsUser` or `userCommand`, and what still works.

## Connect only the requested client

The CLI works without a client configuration change. For an authorized connection, select the client ID from `vibe-edit clients` and pass `client` to setup or `--client <id>` on the CLI. For an existing installation, preview `vibe_connect_agent { target, dryRun: true }`. Use the same target and `repair: true` for a stale entry. Check the backup and changed paths. Report any restart the client needs, then verify `vibe_status` from that client when available. Never connect every detected app by default.

## Add a requested tool

Preview `vibe_setup_install { toolId }` or `vibe-edit setup <id> --dry-run`. Inspect the destination, dependencies and license. Confirm only the selected tool within existing authority, then recheck its row. An `inactive` result means the current engine cannot use it yet. Prefer a new engine invocation over rewriting shell settings.

- For cleared public video, use [yt-dlp](https://github.com/yt-dlp/yt-dlp) with ID `yt-dlp`. The private package includes its JavaScript support. Some sites restrict access. Use a supplied file if access fails.
- For HTML animation, [HyperFrames](https://github.com/heygen-com/hyperframes) uses ID `hyperframes`, Node.js 22.19 or newer and FFmpeg. Use local rendering. The private install includes GSAP for the starter.
- For React animation, check the [Remotion 4 license](https://github.com/remotion-dev/remotion/blob/main/LICENSE.md) before using `remotion`. Free use covers individuals, nonprofits, companies with up to three employees and noncommercial evaluation. If eligibility is unclear, use the built-in canvas or HyperFrames. Never purchase a license.
- For requested HTML or Three.js rendering, check `playwright` and, for 3D, `threejs`. Playwright may download Chromium. Blender, Resolve and CUDA are separate options. A download link alone does not establish installation or scripting access.

Only render when requested. For a renderer test, use `vibe_scaffold_starter { template }` in a fresh directory, then `vibe_render_starter { dir }` with the returned folder. Remotion installs matching local dependencies in that starter on first render. A headless render may need browser components. Check the returned duration, dimensions and alpha. HyperFrames produces an opaque MP4 starter. Other starters target a transparent MOV. Inspect the frames before using any result.

For a deeper reference breakdown, source search or image generation, see [additional tool checks](https://github.com/paytonbilodeau/vibe-edit/blob/main/docs/SETUP.md#additional-research-and-reference-tools). Keep each optional integration separate. A failure there should leave the core edit ready.

## Before you call it done

Report the verified sample, selected client and any remaining blocker. Run `vibe-edit-final-review` on a resulting edit.
