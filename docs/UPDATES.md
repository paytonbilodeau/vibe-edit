# Desktop updates

Open **Settings** in the Studio header and go to **Updates**. When a download is ready, **Update ready** opens the same settings. The **Help** menu and Settings show the installed version. Development builds also show the short commit ID.

| Channel | What the app offers |
| --- | --- |
| **Releases** (default) | A tagged release with a higher version than the installed app. |
| **Every update** | The newest development build whenever it differs from the installed app. This can move you to a lower version. |

The app checks at launch and every six hours. Turn off **Check and download on launch and every 6 hours** to check manually with **Help > Check for Updates…**. A manual check also downloads the update.

The app verifies the signature and version before showing **Update ready**. Select it to read the release notes. Choose **Restart** to install. If work is running, **Wait** keeps the download ready until you choose **Restart** again. **Restart anyway** can interrupt that work.

To return to tagged versions, select **Releases**. If the latest release has a lower version, wait for a higher one or download the [installer](https://github.com/paytonbilodeau/vibe-edit/releases/latest).

## On Mac

Mac builds are ad hoc signed. After an update, macOS may ask again for permission to access your folders. If access fails, check **System Settings > Privacy & Security > Files and Folders**. See [Open Vibe Edit on Mac](INSTALL-MAC.md) for the first launch.

## Building and checking releases

A normal local build has no update feed. Settings shows **Updates are off in this build**.

The desktop workflows add [the updater configuration](../apps/desktop/src-tauri/tauri.updates.conf.json) at build time. Tagged releases use the latest release feed. Pushes to `main` that change more than documentation and manual runs on `main` build `<package version>-edge.<run number>`. The rolling `edge` tag points to a prerelease and stays out of the latest release feed.

Both workflows build for Apple silicon and Intel Macs, Windows x64 and Linux x64. Windows uses a numeric MSI package version. The running app, server and signed update use the full version. The workflow publishes one `latest.json` per channel with a matching signature and URL for each package. Before anything is uploaded, it checks every signature against its package, the updater public key and the version.

The edge feed never moves backward. A rerun of an older run, or a commit that `main` has moved past, stops before it changes anything. To go back on purpose, run **Desktop every update** from the Actions tab with **rollback** turned on. Edge publishing uploads and checks the new packages first, then swaps `latest.json` and checks it. The previous feed stays until the new one passes, and comes back if it does not. A running edge build is never cancelled by a newer push.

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
