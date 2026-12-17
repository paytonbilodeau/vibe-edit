# Desktop updates

Open **Settings** in the Studio header and go to **Updates**. When a download is ready, **Update ready** opens the same settings. The **Help** menu and Settings show the installed version. Development builds also show the short commit ID.

| Channel | What the app offers |
| --- | --- |
| **Releases** (default) | A tagged release with a higher version than the installed app. |
| **Every update** | The newest development build whenever it differs from the installed app. This can move you to a lower version. |

The app checks at launch and every six hours. Turn off **Check and download on launch and every 6 hours** to check manually with **Help > Check for Updates…**. A manual check also downloads the update.

The app verifies the signature and version before showing **Update ready**. Select it to read the release notes. Choose **Restart** to install. If work is running, **Wait** keeps the download ready until you choose **Restart** again. **Restart anyway** can interrupt that work.

After any update, of the desktop app or of a terminal install, quit and reopen your AI apps (Claude, Codex, Cursor and the others). They keep running the previous Vibe Edit tools from memory until they restart. If the tools still do not load, run `vibe-edit setup-mcp --repair`, then restart the app again.

To return to tagged versions, select **Releases**. If the latest release has a lower version, wait for a higher one or download the [installer](https://github.com/paytonbilodeau/vibe-edit/releases/latest).

## On Mac

Mac builds are ad hoc signed. After an update, macOS may ask again for permission to access your folders. If access fails, check **System Settings > Privacy & Security > Files and Folders**. See [Open Vibe Edit on Mac](INSTALL-MAC.md) for the first launch.

## Building and checking releases

A normal local build has no update feed. Settings shows **Updates are off in this build**.

The desktop workflows add [the updater configuration](../apps/desktop/src-tauri/tauri.updates.conf.json) at build time. Tagged releases use the latest release feed. Pushes to `main` that change more than documentation and manual runs on `main` build `<package version>-edge.<run number>`. The rolling `edge` tag points to a prerelease and stays out of the latest release feed.

Both workflows build for Apple silicon and Intel Macs, Windows x64 and Linux x64. Windows uses a numeric MSI package version. The running app, server and signed update use the full version. The workflow publishes one `latest.json` per channel with a matching signature and URL for each package. Before anything is uploaded, it checks every signature against its package, the updater public key and the version.

**Releases** uses the latest published release on GitHub. An older or repeated version cannot replace it. The workflow verifies the tag and every upload before publishing the draft. If GitHub omits a checksum, the workflow downloads the file and checks its SHA-256 hash.

**Every update** uses `latest.json` on the `desktop-edge-feed` branch. The workflows set this endpoint in the generated build configuration for both channels. If you have a development build that still reads the old `edge/latest.json` release asset, install a current signed build once to switch endpoints.

Each run uploads the packages and a versioned manifest to the `edge` prerelease. On the first run, the workflow publishes the verified draft before exposing the feed. On later runs, it moves the feed branch and the `edge` tag together in one atomic Git push. The previous packages stay available for downloads already in progress. The publisher checks the resulting tag, feed and file IDs even if it loses the response. A newer push waits for a running build.

An older run cannot replace a published update. A normal run also stops if another eligible commit has reached `main`. If the first release is still a draft after a failed edit, rerun the failed job for that same run and commit. The publisher checks the staged files before finishing the draft.

### Roll back Every update

1. Copy the full 40-character SHA of an earlier commit on `main` that supports desktop updates.
2. In **Actions**, open **Desktop every update** and choose **Run workflow** on `main`.
3. Turn on **rollback**, paste the SHA into **revision**, and start a new run.

The workflow checks that the commit is an ancestor of `main`. It uses that revision for the app, release notes and tag, with a fresh run number. Rerunning the original build keeps its old number and cannot replace a newer update. Rollback leaves **Releases** unchanged.

### Local checks

Run the publishing checks from the repository root and the native tests from the desktop crate.

```sh
python3 apps/desktop/test_release.py
cd apps/desktop/src-tauri
cargo check --locked
cargo test --locked --lib
```

For a full Mac update check, install the root dependencies, then run these commands from the repository root. Leave loopback ports 4382 and 4383 free. The check builds two versions with a temporary signing key, rejects a damaged download, updates a temporary copy and checks the relaunched executable. It does not need a release or a production signing key.

```sh
npm --prefix apps/desktop install
npm --prefix apps/desktop run build:frontend
python3 apps/desktop/test_update_mac.py
```
