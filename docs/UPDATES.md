# Updates and recovery

The official [stable release](https://github.com/paytonbilodeau/vibe-edit/releases/latest) is the source for normal installations. The AI that performs setup should [schedule updates](WEEKLY.md) when its host supports local tasks. The editor also works offline once the required files are installed.

## Check, apply or roll back

Use the stable launcher from the setup result. Run one command at a time when the library is idle.

```sh
vibe-edit update --json
vibe-edit update --apply --json
vibe-edit update --rollback --json
```

The first command checks the latest release. The second installs a newer verified release. The third returns to the previous verified copy without a download. Run rollback only when a previous version is needed. Pause automatic updates first if you want to stay on that version.

The updater requires an official stable tag, a matching tagged installer, the release asset size and SHA-256, and an intact file manifest. When a required private Python or FFmpeg build changes, the updater prepares the pinned replacement alongside the old one. It tests the candidate's version, tools and a real sample cut in a temporary library. Only then can it refresh recognized skills and switch the launcher. Check `status`, `current`, the launcher version and the installed skill report. Reconnect MCP after current work finishes. A running agent may still have an older tool list.

A failed download, mismatched hash, interrupted verification or offline host leaves the active editor available. For a damaged or customized runtime, preserve that folder and run [verified setup](SETUP.md) again. An installer does not repair a personal skill by overwriting it. Use the new bundled version alongside your own copy to compare changes. Never merge a public recipe into private files without permission.

## Your library

The launcher and the engine live separately. The stable command lives in `bin` under the library. The installer can also provide `~/.local/bin/vibe-edit` on macOS and Linux.

| Platform | Default library |
| --- | --- |
| macOS | `~/Library/Application Support/Vibe Edit` |
| Windows | `%LOCALAPPDATA%\Vibe Edit` |
| Linux | `$XDG_DATA_HOME/vibe-edit` or `~/.local/share/vibe-edit` |

Use `vibe_status` to confirm the actual home. An existing `VIBE_EDIT_HOME` overrides the default. Back up this folder and your original media before moving a library. The engine can refer to files outside it.

Projects, briefs, notes, saved styles, learned rules and custom packs stay local. Public changes flow into the engine and its recognized skills. Personal preferences are applied on top when the AI reads the project. The update command refreshes skill folders only for registered clients and backs up replaced copies under `backups/skills`. User-edited or unrecognized copies stay put. Switching versions does not undo edits to footage or preferences.

## Coming from an earlier version

Keep existing files and old commands until the new sample works. Run the [one-line setup prompt](../README.md#start-here). Check that the launcher sees the same library and projects. If the old location differs, first inspect `vibe-edit migrate --help` and use a dry run with a separate backup. A clean setup should never require deleting a project. Older standalone review and thumbnail files still work independently. Bring previous video notes into chat as a vibe-note file.
