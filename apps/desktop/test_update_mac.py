"""Exercise the packaged Mac updater with a disposable key, library and copy of the app."""
import hashlib
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import platform
import plistlib
import shutil
import signal
import socket
import subprocess
import tempfile
import time
import uuid

DESKTOP = Path(__file__).resolve().parent
TAURI = DESKTOP / "src-tauri"
CLI = DESKTOP / "node_modules/.bin/tauri"
FEED = "http://127.0.0.1:4383"
OLD, NEW = "1.0.0", "1.0.1"

# Inject only into the temporary Studio. Exercise the same buttons and IPC as a user.
PROBE = """
const report = name => fetch("http://127.0.0.1:4383/" + name, {mode: "no-cors"});
const button = text => [...document.querySelectorAll("button")].find(
  b => !b.disabled && (b.title === text || b.innerText.trim() === text)
);
const wait = async condition => {
  while (!condition()) await new Promise(resolve => setTimeout(resolve, 100));
};
window.addEventListener("load", async () => {
  const build = await window.__TAURI__.core.invoke("update_settings");
  const health = await (await fetch("/api/health")).json();
  if (health.version !== build.version || health.port !== 4382) return report("wrong-server");
  if (build.version === "1.0.1") return report("relaunched");
  await wait(() => button("Settings"));
  button("Settings").click();
  await wait(() => document.body.innerText.includes("Could not download or verify"));
  await report("rejected");
  button("Check for Updates…").click();
  await wait(() => document.body.innerText.includes("Update ready") &&
                   document.body.innerText.includes("Local release notes"));
  await report("ready");
  document.querySelector("dialog [aria-label=Close]").click();
  await wait(() => !document.querySelector("dialog"));
  button("Restart").click();
});
"""


def build_pair(tmp, env):
    key = tmp / "key"
    subprocess.run([CLI, "signer", "generate", "--ci", "-w", key], cwd=DESKTOP,
                   env=env, check=True, stdout=subprocess.DEVNULL)
    runtime = tmp / "runtime"
    shutil.copytree(TAURI / "runtime", runtime)
    page = runtime / "apps/web/dist/index.html"
    page.write_text(page.read_text().replace("</head>", f"<script>{PROBE}</script></head>"))
    # LaunchServices starts the second process, so the isolation must survive a relaunch.
    plist = plistlib.loads((TAURI / "Info.plist").read_bytes())
    plist.update(LSUIElement=True, LSEnvironment={k: env[k] for k in (
        "HOME", "CFFIXED_USER_HOME", "VIBE_EDIT_HOME", "VIBE_EDIT_PORT")})
    (tmp / "Info.plist").write_bytes(plistlib.dumps(plist))
    app = json.loads((TAURI / "tauri.conf.json").read_text())["app"]
    app["windows"][0].update(visible=False, focus=False)
    config = {
        "identifier": "org.local.vibeupdate.smoke" + uuid.uuid4().hex,
        "app": app,
        "build": {"beforeBuildCommand": None},
        "bundle": {"macOS": {"infoPlist": str(tmp / "Info.plist")},
                   "resources": {"runtime/": None, str(runtime) + "/": "runtime/"}},
        "plugins": {"updater": {
            "endpoints": [FEED + "/latest.json"], "dangerousInsecureTransportProtocol": True,
            "pubkey": (tmp / "key.pub").read_text().strip(),
        }},
    }
    package = runtime / "package.json"
    output = tmp / "target/release/bundle/macos"
    for version in (OLD, NEW):
        package.write_text(json.dumps({**json.loads(package.read_text()), "version": version}))
        override = tmp / "local.json"
        override.write_text(json.dumps({**config, "version": version}))
        subprocess.run([CLI, "build", "--ci", "--bundles", "app",
                        "--config", "src-tauri/tauri.updates.conf.json", "--config", override],
                       env=dict(env, TAURI_SIGNING_PRIVATE_KEY=key.read_text(),
                                TAURI_SIGNING_PRIVATE_KEY_PASSWORD=""), cwd=DESKTOP, check=True)
        app_bundle = output / "Vibe Edit.app"
        info = plistlib.loads((app_bundle / "Contents/Info.plist").read_bytes())
        if info["LSEnvironment"] != plist["LSEnvironment"] or info["CFBundleIdentifier"] != config["identifier"]:
            raise RuntimeError("Refusing to start an unisolated bundle")
        if version == OLD:
            subprocess.run(["ditto", app_bundle, tmp / "Vibe Edit.app"], check=True)
    return output


def exercise(tmp, output, env):
    events = []
    archive = output / "Vibe Edit.app.tar.gz"
    arch = "aarch64" if platform.machine() == "arm64" else "x86_64"
    manifest = json.dumps({"version": NEW, "notes": "Local release notes", "platforms": {
        "darwin-" + arch: {"url": FEED + "/app.tar.gz", "signature": Path(str(archive) + ".sig").read_text().strip()}
    }}).encode()

    class Feed(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == "/latest.json":
                body = manifest
            elif self.path == "/app.tar.gz":
                body = archive.read_bytes() if "/rejected" in events else b"damaged"
            elif self.path in ("/rejected", "/ready", "/relaunched", "/wrong-server"):
                events.append(self.path)
                body = b""
            else:
                return self.send_error(404)
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

    app = tmp / "Vibe Edit.app"
    binary = app / "Contents/MacOS/vibe-edit-desktop"
    with HTTPServer(("127.0.0.1", 4383), Feed) as server:
        server.timeout = 0.5
        with socket.socket() as probe:
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            probe.bind(("127.0.0.1", 4382))
        old = subprocess.Popen([binary], env=env, cwd=tmp)
        try:
            deadline = time.monotonic() + 60
            while time.monotonic() < deadline and not {"/relaunched", "/wrong-server"}.intersection(events):
                server.handle_request()
            if events != ["/rejected", "/ready", "/relaunched"] or old.poll() != 0:
                raise RuntimeError(f"Update did not complete: {events}")
            expected = output / binary.relative_to(tmp)
            if hashlib.sha256(binary.read_bytes()).digest() != hashlib.sha256(expected.read_bytes()).digest():
                raise RuntimeError("Installed executable differs from the signed build")
            subprocess.run(["codesign", "--verify", "--strict", "--deep", app], check=True)
        finally:
            # The replacement app and its server are no longer children of this process.
            for row in subprocess.check_output(["ps", "-axo", "pid=,command="], text=True).splitlines():
                if str(binary) in row or str(app / "Contents/Resources/runtime/packages/server/dist/cli.js") in row:
                    try:
                        os.kill(int(row.split()[0]), signal.SIGTERM)
                    except ProcessLookupError:
                        pass
            old.wait(timeout=5)


if __name__ == "__main__":
    if platform.system() != "Darwin" or not (TAURI / "runtime/apps/web/dist/index.html").is_file():
        raise SystemExit("Run on macOS after npm run stage:desktop.")
    with tempfile.TemporaryDirectory(prefix="vibe-update-") as folder:
        temp = Path(folder).resolve()
        home = temp / "home"
        home.mkdir()
        environment = dict(os.environ, HOME=str(home), CFFIXED_USER_HOME=str(home),
                           CARGO_HOME=os.environ.get("CARGO_HOME", str(Path.home() / ".cargo")),
                           CARGO_TARGET_DIR=str(temp / "target"),
                           VIBE_EDIT_HOME=str(temp / "library"), VIBE_EDIT_PORT="4382")
        exercise(temp, build_pair(temp, environment), environment)
        print("Verified rejection, download, install, relaunch and executable checksum.")
