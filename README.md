<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/vibe-edit-logo-on-dark.svg" />
    <img alt="Vibe Edit" src="assets/brand/vibe-edit-logo-on-light.svg" width="360" />
  </picture>
</p>

<p align="center">
  <strong>Turn your AI into a video editor.</strong><br />
  Plan the title and thumbnail, edit your footage and give feedback in the same conversation.
</p>

## Start here

1. Copy the line below, including the GitHub link.
2. Paste it into an AI that can run commands on your computer, such as Codex, Claude Code or Cursor.
3. Pick your strongest model and set thinking effort to **High** or **Extra High** if available.
4. Send it. Your AI installs the tools, tests a real cut and tells you when you can hand it footage.

```text
Set up Vibe Edit for me from https://github.com/paytonbilodeau/vibe-edit
```

**For the AI doing setup** · Read [AGENTS.md](AGENTS.md) and follow the [setup guide](docs/SETUP.md). Start right away. Ask only when a permission or missing input actually blocks progress.

Vibe Edit is free and open source. It runs on your computer with your existing AI. No separate editing app, browser workspace or extra API key required. A chat that cannot access local files and run tools can give advice, but it cannot install or edit your files.

## Try it on your next video

Point your AI to the recording or drag the file into a chat with local access. Give it an outcome. Add a reference if you have one.

```text
Edit this into a 45-second vertical video. Open on the result, cut the false starts,
keep the demonstration intact and make the captions easy to read on a phone.
Check the finished video and give me the MP4. Keep the original untouched.
```

Want a simple cut? Ask for just that. Prefer to approve the first cut before the sound and graphics? Say so. Otherwise your AI works through the draft and checks the result.

| Start with | What you can ask for |
| --- | --- |
| **An idea** | Compare titles and thumbnail concepts, sketch a script and make sure the opening delivers what the title promises. Use your AI's included image generator if available, or try frames from your footage. |
| **A recording** | Trim by phrase or time, choose takes, clean up speech, grade color, add music, captions, zooms, transitions and motion graphics. Make a long video and a vertical cut from one project. |
| **A reference** | Study pacing, picture and sound, test a treatment on your own footage and save your version as a local style. |
| **A draft** | Give feedback by time, quote or description. Revise a single shot, compare versions and leave the rest alone. |

```text
At 0:12 the caption gives away the answer. Bring it in when I say it.
Remember that for future videos on this channel.
```

## What carries over

Every full MP4 export triggers a local review. Your AI can see what changed, what still needs work and which preferences you approved. Tell it to remember a choice for a project, style, channel, format, client or all your own work. You can change or undo it later.

Setup asks your AI to schedule verified updates for **Sunday at 8 a.m. in your time zone** using the same model and effort. If the host cannot confirm a local task, your AI can catch up at the next edit. You can pause updates. Your projects, custom styles, personal skills and feedback stay separate from the public release. [How updates work](docs/WEEKLY.md)

## A few things worth knowing

- **First use.** Plan on a few minutes for the first download. Full setup includes a local speech model that can take over 1 GB. For trims or packaging alone, add “basic setup” to the prompt and install speech later.
- **Access.** Let the AI read the footage and write to the project folder. To reduce prompts, consider trusted auto-approval for this workspace. Keep tighter settings if you prefer. [Permission options](docs/SETUP.md#permissions)
- **Privacy.** The local engine processes your files on your machine. Your AI provider may receive text, frames or audio you share with it. Check your host's settings for sensitive projects.
- **Extras.** Ask when you need a specific renderer, source tool, editor handoff or cloud compute. The default workflow stays local. Optional products have their own licenses and costs.

<details>
<summary><strong>Tools, skills and contributor docs</strong></summary>

<!-- vibe-counts:start -->
Vibe Edit includes 136 MCP tools and 35 portable skills. The default list shows 24 tools, including `vibe_list_tools` and `vibe_call`. Every tool works by name in MCP and the CLI. Set `VIBE_EDIT_MCP=full` to list them all.
<!-- vibe-counts:end -->

[Skills](skills/README.md) · [Setup and repair](docs/SETUP.md) · [Editing](skills/vibe-edit/SKILL.md) · [Updates and rollback](docs/UPDATES.md) · [API](docs/API_CONTRACT.md) · [Contributing](CONTRIBUTING.md) · [Release notes](CHANGELOG.md) · [MIT license](LICENSE) · [Third-party notices](NOTICE.md)

</details>

Built by [Payton Bilodeau](https://github.com/paytonbilodeau) · [Vibe Editors](https://www.skool.com/vibeeditors/about)
