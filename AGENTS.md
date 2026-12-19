# Vibe Edit: guide for AI agents

This file is for any AI app that opens this repository: one with a terminal, one that already has the `vibe_*` tools, or a chat with neither. It says how to set Vibe Edit up for the person you work for, how to edit with it, and how to change its code.

Vibe Edit is a local video editor. It cuts, masters, grades, captions and exports recordings on the person's own computer with FFmpeg. Nothing is uploaded, nothing needs an API key, and every tool setup installs is free.

## Pick your route

| You have | Do this |
| --- | --- |
| A terminal on the person's computer | [Set it up](#set-it-up), then edit through the MCP tools or the CLI |
| MCP tools named `vibe_*` already | Skip setup. Call `vibe_status`, then go to [Edit a recording](#edit-a-recording) |
| No terminal and no tools (a chat window) | You cannot run the editor from here. Give the person the install command for their computer from the [README](README.md#five-minute-setup) and guide them through it, or read a recipe in [`skills/`](skills/README.md) and use it as your method while they run the commands |

## Set it up

From a clone of this repository. It needs Git, Node.js 22.6 or newer and Python 3.10 or newer, plus FFmpeg and ffprobe on Windows and Linux.

```bash
npm install
npm run build
node packages/server/dist/cli.js setup            # a dry run: lists what it would install and connect
node packages/server/dist/cli.js setup --confirm  # only after the person agrees to that list
node packages/server/dist/cli.js doctor           # "Ready to edit", or one Fix: line with the command to run
```

Without a clone, the README has a one-line installer for macOS, Linux and Windows that puts `vibe-edit` on the PATH. The same steps are then `vibe-edit setup`, `vibe-edit setup --confirm` and `vibe-edit doctor`.

Setup connects every AI app it finds on the computer, installs the core skills and runs a real first cut on a sample project named "Setup check". It writes one `vibe-edit` MCP entry per app and backs the config file up before it changes it. To connect one app by hand, run `vibe-edit setup-mcp --client <id>`; `vibe-edit clients` lists the ids and shows which apps are connected. `vibe-edit setup-prompt` prints this whole flow as a prompt.

Rules for setup:

- Show the dry run and wait for a yes before `--confirm`.
- When a step says it needs the person, give them the exact command. Do not retry with `sudo`.
- Never edit another MCP server's entry in a config file.
- No paid services and no API keys.
- After setup, the person restarts their AI app so it loads the tools.

## Edit a recording

The method lives in the skills. Read [`skills/vibe-edit/SKILL.md`](skills/vibe-edit/SKILL.md) first, or call `vibe_get_skill { name: "vibe-edit" }`. It names the recipes for shorts, captions, audio, colour and the final review.

The short version:

1. `vibe_status`, then `vibe_create_project { name, sourceVideoPath }` with the full path to the recording.
2. `vibe_run_first_cut { projectId }` transcribes, removes pauses, breaths and false starts, and renders version 1. Repeated takes and fillers come back as proposals, not cuts.
3. `vibe_review_cut` lists problems at the joins. Fix them with `vibe_cut_words`, `vibe_cut_span` and `vibe_select_take`; `vibe_apply_cut_feedback` renders the next version.
4. `vibe_lock_cut_and_master { projectId, micProfile }` sets loudness and colour and runs QA.
5. Captions, zooms, music and graphics are proposed edits on a mix: `vibe_edit_add`, `vibe_edit_review`, then `vibe_render_plan`.
6. `vibe_run_qa`, then `vibe_export_deliverable`.

The default MCP list shows the core tools. Call any other with `vibe_call { name, arguments }` and read its inputs with `vibe_list_tools { name }`. Without MCP, every tool runs from the terminal as `vibe-edit tool <name> '<json>'`. Renders are background jobs: `vibe_job` waits for one, checks it or cancels it. `vibe_open_studio` opens the Studio so the person can watch, mark frames and leave notes.

Rules for editing:

- Work from the transcript and the review tools, then check by ear or by eye before you call an edit done. Every recipe ends with the `vibe-edit-final-review` skill.
- Never delete a project or a recording without the person's yes.
- Projects live in one library folder on the computer; `vibe_status` shows where. Change them through the tools, not by moving files.
- The recording stays on the computer. Do not upload it anywhere to work on it.

## Change the code

| Part | Where |
| --- | --- |
| Engine (Python and FFmpeg) | `engine/`, tests in `engine/tests/` |
| Local server and CLI (TypeScript) | `packages/server/` |
| MCP tools | `packages/mcp/` |
| Shared types | `packages/shared/` |
| Studio (React) | `apps/web/` |
| Desktop app (Tauri) | `apps/desktop/` |
| Skills | `skills/` |

```bash
python3 scripts/privacy_guard.py   # before every commit
npm run typecheck
npm run build
npm test                           # the Node suites, then the Python engine suite
npm run test:e2e                   # one full edit on generated media
npm run counts                     # after you add or remove a tool or a skill
```

- An engine command runs as `python3 -m engine.<module>`. Its last line on stdout is one JSON object; progress goes to stderr.
- Add a feature in its own files instead of growing the core ones: routes in a `routes-<name>.ts` listed in `packages/server/src/extensions.ts`, CLI commands in a `cli-<name>.ts` listed in `cli-ext.ts`, and MCP tools in a `tools-<name>.ts` listed in `packages/mcp/src/tools-ext.ts`.
- Tests never write into the real library. Set `VIBE_EDIT_HOME` to a temporary folder.
- Use generated test media (FFmpeg `testsrc2` and `sine`). Never commit footage, credentials or absolute paths from your computer.
- Keep every workflow local and free: no required paid service and no telemetry.
- [CONTRIBUTING.md](CONTRIBUTING.md) has the pull request checklist. [docs/API_CONTRACT.md](docs/API_CONTRACT.md) lists the HTTP routes, CLI commands and tools.
