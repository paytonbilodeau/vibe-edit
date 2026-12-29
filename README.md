<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/vibe-edit-logo-on-dark.svg" />
    <img alt="Vibe Edit" src="assets/brand/vibe-edit-logo-on-light.svg" width="360" />
  </picture>
</p>

<p align="center">
  <strong>Give your AI one link. Get a video editor.</strong><br />
  It sets itself up, plans the title and thumbnail, edits your footage, makes the graphics and takes your feedback, all in one chat.
</p>

## Start here

1. Open an AI app that can run commands on your computer, such as Codex, Claude Code or Cursor.
2. Paste this line and send it.

```text
Set up Vibe Edit for me from https://github.com/paytonbilodeau/vibe-edit
```

3. Leave the chat open while it works. Your AI installs the tools, tests a real cut, suggests free extras that fit your videos and gives you the next line to send.

Chats in a web browser or on a phone, such as ChatGPT or Claude on the web, can give advice but cannot install Vibe Edit or edit files on your computer.

**For the AI doing setup** · Read [AGENTS.md](AGENTS.md) and follow the [setup guide](docs/SETUP.md). If this page looks empty to you, read the [raw file](https://raw.githubusercontent.com/paytonbilodeau/vibe-edit/main/AGENTS.md). Start right away. Ask only when a permission or missing input actually blocks progress.

Vibe Edit is free and open source. It runs on your computer with your existing AI. No separate editing app, browser workspace or extra API key required.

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
| **Nothing yet** | "Help me pick a video and tell me how to film it." Your AI walks you through the idea, the proof, the shot list, the light and the sound with the gear you own. |
| **An idea** | Titles and thumbnail concepts built from different angles, a reason for the pick, a hook and a script whose first shot delivers what the title promised. Use your AI's included image generator if available, or frames from your footage. |
| **A recording** | Trim by phrase or time, choose takes, clean up speech, grade color, add music, captions, zooms and transitions. Make a long video and a vertical cut from one project. |
| **A script that needs graphics** | A line-by-line plan of what gets a graphic and what stays on your face. Then animation that lands with your voice, holds long enough to read and moves with weight. |
| **A reference** | Study pacing, picture and sound, test a treatment on your own footage and save your version as a local style. |
| **A draft** | "What would you change?" returns the few notes that matter, with times. Or give your own notes by time, quote or feeling. "It drags in the middle" is enough. |
| **A video that stalled** | Compare the promise, the picture and the opening, plan a fair test and keep the lesson for the next one. |

```text
At 0:12 the caption gives away the answer. Bring it in when I say it.
Remember that for future videos on this channel.
```

## What your AI learns to do

Installing tools is the easy half. Vibe Edit also teaches your AI the judgment: when a cut earns its place, which line deserves a graphic, how long text needs to stay, why one thumbnail beats another, how to hear "make it pop" and find the real problem. Each lesson is a short [skill](skills/README.md) with steps, checks and reasons to break the rule.

It also looks through the free tools I star on GitHub, the ones I use around Vibe Edit, and offers to set up those that suit your work: animation engines, 3D, reference study and research. You say yes once. [How the toolbox works](docs/TOOLBOX.md)

## What carries over

Every full MP4 export triggers a local review. Your AI can see what changed, what still needs work and which preferences you approved. Tell it to remember a choice for a project, style, channel, format, client or all your own work. You can change or undo it later.

Setup asks your AI to schedule verified updates for **Sunday at 8 a.m. in your time zone** using the same model and effort. If the host cannot confirm a local task, your AI can catch up at the next edit. You can pause updates. Your projects, custom styles, personal skills and feedback stay separate from the public release. [How updates work](docs/WEEKLY.md)

## A few things worth knowing

- **First use.** The first download includes a local speech model, about 1.6 GB on an Apple silicon Mac and about 0.5 GB on other computers, so it can take a while on a slow connection. It only happens once. For trims or packaging alone, add “basic setup” to the line and get speech later.
- **Access.** Your AI needs to read your footage and write to its project folder. [Permission options](docs/SETUP.md#permissions)
- **Model and effort.** Use the best model your plan includes, with thinking effort on high if there is a setting for it. Taste shows up in the edit.
- **Privacy.** The local engine processes your files on your machine. Your AI provider may receive text, frames or audio you share with it. Check your host's settings for sensitive projects.
- **Extras.** Toolbox tools are free and optional. Your AI names each one before it installs anything. Each project has its own license, and some limit company use. Editor handoff and cloud compute are there when you ask.

<details>
<summary><strong>Tools, skills and contributor docs</strong></summary>

<!-- vibe-counts:start -->
Vibe Edit includes 137 MCP tools and 45 portable skills. The default list shows 24 tools, including `vibe_list_tools` and `vibe_call`. Every tool works by name in MCP and the CLI. Set `VIBE_EDIT_MCP=full` to list them all.
<!-- vibe-counts:end -->

[Skills](skills/README.md) · [Setup and repair](docs/SETUP.md) · [Editing](skills/vibe-edit/SKILL.md) · [Updates and rollback](docs/UPDATES.md) · [API](docs/API_CONTRACT.md) · [Contributing](CONTRIBUTING.md) · [Release notes](CHANGELOG.md) · [MIT license](LICENSE) · [Third-party notices](NOTICE.md)

</details>

## Want my own styles too?

Vibe Edit is the free, evergreen version, and it will take you a long way by itself. The [Vibe Editors Pack](https://www.skool.com/vibeeditors/about) goes further: it adds the AI skills and editing styles I use on my own videos, sets them up for you, and comes with the community, where you get help and feedback.

Built by [Payton Bilodeau](https://github.com/paytonbilodeau) · [Vibe Editors](https://www.skool.com/vibeeditors/about)
