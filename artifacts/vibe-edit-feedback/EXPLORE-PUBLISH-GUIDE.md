# Vibe Edit Feedback: Claude Artifact & Offline Single-File App

- **Live Public Claude Artifact**: [https://claude.ai/artifact/Lz9Db9n4xAwXoZ7UF7V39a](https://claude.ai/artifact/Lz9Db9n4xAwXoZ7UF7V39a)
- **Self-Contained Offline HTML Bundle**: `index.html` (zero CDN/API requests, works offline on double-click)
- **React Source**: `VibeEditFeedback.jsx` (supports `window.claude.use("downloads")` inside Claude Desktop/App, standard downloads in browsers, and automatic clipboard/preview fallbacks in restricted shared viewers; `Hold V` uses `window.claude.use("dictation")` inside Claude and the browser's SpeechRecognition elsewhere)
- **Artifact permissions to declare**: `downloads` and `dictation`. Dictation works in Chrome and the Claude desktop app's main window, for people in the artifact owner's organization; other viewers get a message and keep typing.

Why it is separate from the full local editor:
- Browser sandboxes on `claude.ai` block `localhost` APIs and cap WASM memory, so heavy FFmpeg cutting, DeepFilterNet audio mastering, and 4K motion rendering live in the local **Vibe Edit** repo and Desktop App.
- **Vibe Edit Feedback** solves the single highest-impact workflow inside Claude itself: scrubbing any AI-edited video up to `3x`, pausing to auto-stamp timestamps or `I` / `O` ranges, quoting SRT transcripts, circling visual bugs right on the frame, toggling `9:16` / `16:9` safe-zone guides, exporting annotated PNGs, comparing v1 vs v2 with a draggable Wipe Curtain slider, side-by-side view, or `\` instant flip, dictating notes by voice (`Hold V`), and copying one clean Revision + Bike Method Learning Pass prompt tailored for Claude/Vibe Edit, Scarlet, or human editors.

## Step 1: Create the Artifact in Claude Web (`claude.ai`)

1. Open [claude.ai](https://claude.ai) and start a new chat.
2. Make sure **Artifacts** is enabled in Claude Settings -> Capabilities.
3. Paste the exact prompt below, followed by the full contents of `VibeEditFeedback.jsx`:

```text
Render the exact React component below as a single React Artifact titled "Vibe Edit Feedback". Do not remove any features, styles, or icons, and do not add external network requests.
```

## Step 2: Publish to Claude Explore

1. Verify the Artifact loads cleanly in Claude's right-hand panel.
2. Click **Try Sample Review** inside the Artifact to confirm zero-file visitors can test scrubbing, circled notes, and 1-click prompt copying immediately.
3. Click **Publish** (top-right of the Artifact panel) -> **Publish & Copy Link** -> enable listing in **Claude Explore** (when prompted for category, select **Creative / Productivity**).
4. Recommended Explore blurb:
   > Scrub AI-edited videos at up to 3x, pause to stamp exact timestamps, circle issues right on the video frame, compare v1 vs v2 side by side, and copy one clean revision + permanent rules prompt for Claude or Vibe Edit. Runs 100% locally in your browser.

## Step 3: Turn Into a Standalone Claude Desktop App

1. Open the published **Vibe Edit Feedback** Artifact inside **Claude Desktop**.
2. Click the **Install as App** (or desktop launcher) menu on the Artifact header.
3. Pin it next to **Vibe Edit.app** or your AI terminal so you can review any render in seconds and paste the generated brief straight into Claude Code, Codex, Antigravity, or Cursor.

## Step 4: Ship Updates to the Public Link

Republishing the artifact does not move the public link. Visitors (including Claude Explore) stay on the version the link is pinned to until you update it:

1. Republish the artifact with the new `index.html`.
2. Open the artifact's **Share** menu and move the shared version forward to the latest one.
3. Open the public link in a signed-out or private window to confirm visitors see the new version.
