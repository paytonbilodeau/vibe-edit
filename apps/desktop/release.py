"""Stage Tauri bundles and make one updater manifest after all builders finish."""
import base64
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys

TAURI = Path(__file__).parent / "src-tauri"
# Runner, bundle folder, suffix, platform in the updater manifest (DMGs are installers only).
BUNDLES = [
    ("aarch64-apple-darwin", "dmg", "_aarch64.dmg", None),
    ("x86_64-apple-darwin", "dmg", "_x64.dmg", None),
    ("aarch64-apple-darwin", "macos", "_aarch64.app.tar.gz", "darwin-aarch64"),
    ("x86_64-apple-darwin", "macos", "_x64.app.tar.gz", "darwin-x86_64"),
    ("x86_64-pc-windows-msvc", "msi", "_x64.msi", "windows-x86_64-msi"),
    ("x86_64-pc-windows-msvc", "nsis", "_x64-setup.exe", "windows-x86_64-nsis"),
    ("x86_64-unknown-linux-gnu", "appimage", "_amd64.AppImage", "linux-x86_64-appimage"),
    ("x86_64-unknown-linux-gnu", "deb", "_amd64.deb", "linux-x86_64-deb"),
    ("x86_64-unknown-linux-gnu", "rpm", "_x86_64.rpm", "linux-x86_64-rpm"),
]


def configure(version):
    # The packaged server announces this same version when other clients connect.
    package = TAURI / "runtime/package.json"
    data = json.loads(package.read_text(encoding="utf-8"))
    config = {"version": version, "build": {"beforeBuildCommand": None}}
    if "-edge." in version:
        base, run = version.split("-edge.")
        # WiX requires a numeric version. The app and signature retain the full SemVer.
        config["bundle"] = {"windows": {"wix": {"version": f"{base}.{int(run)}"}}}
    data["version"] = version
    package.write_text(json.dumps(data), encoding="utf-8")
    (TAURI / "target").mkdir(exist_ok=True)
    (TAURI / "target/ci.json").write_text(json.dumps(config), encoding="utf-8")


def collect(version, target, out):
    out.mkdir(parents=True, exist_ok=True)
    root = TAURI / "target" / target / "release/bundle"
    for runner, folder, suffix, platform in BUNDLES:
        if runner != target:
            continue
        ext = ".app.tar.gz" if folder == "macos" else Path(suffix).suffix
        files = list((root / folder).glob("*" + ext))
        if len(files) != 1:
            raise ValueError(f"Expected one {ext} in {folder}, found {len(files)}")
        dest = out / f"Vibe.Edit_{version}{suffix}"
        shutil.copyfile(files[0], dest)
        if platform:
            shutil.copyfile(str(files[0]) + ".sig", str(dest) + ".sig")


def manifest(version, repo, tag, notes, assets):
    config = json.loads((TAURI / "tauri.updates.conf.json").read_text())
    public_key = base64.b64decode(config["plugins"]["updater"]["pubkey"]).splitlines()[1]
    key_id = base64.b64decode(public_key, validate=True)[2:10]
    platforms = {}
    for _, _, suffix, platform in BUNDLES:
        path = assets / f"Vibe.Edit_{version}{suffix}"
        if not path.is_file() or not path.stat().st_size:
            raise ValueError(f"Missing bundle: {path.name}")
        if platform:
            signature = (assets / (path.name + ".sig")).read_text().strip()
            decoded = base64.b64decode(signature, validate=True).decode().splitlines()
            if len(decoded) != 4 or f"version:{version}" not in decoded[2].split("\t"):
                raise ValueError(f"Missing signature or wrong version: {path.name}")
            signed = base64.b64decode(decoded[1], validate=True)
            if len(signed) != 74 or signed[2:10] != key_id or len(base64.b64decode(decoded[3], validate=True)) != 64:
                raise ValueError(f"Wrong signing key or malformed signature: {path.name}")
            platforms[platform] = {
                "signature": signature,
                "url": f"https://github.com/{repo}/releases/download/{tag}/{path.name}",
            }
    platforms["linux-x86_64"] = platforms["linux-x86_64-appimage"]
    platforms["windows-x86_64"] = platforms["windows-x86_64-nsis"]
    return {"version": version, "notes": notes.strip(), "platforms": platforms}


def verify_upload(release, assets, tag):
    if release["tag_name"] != tag or (not release["draft"] and tag != "edge"):
        raise ValueError("Unexpected release or tag")
    if tag == "edge" and not release["prerelease"]:
        raise ValueError("Edge must be a prerelease")
    uploaded = {a["name"]: a for a in release["assets"] if a["state"] == "uploaded"}
    if not (assets / "latest.json").is_file():
        raise ValueError("Missing latest.json")
    for path in assets.iterdir():
        asset = uploaded.get(path.name)
        if not asset or not asset["size"] or asset["size"] != path.stat().st_size:
            raise ValueError(f"Missing or incomplete upload: {path.name}")
        with path.open("rb") as f:
            digest = hashlib.file_digest(f, "sha256").hexdigest()
        if asset.get("digest") and asset["digest"] != f"sha256:{digest}":
            raise ValueError(f"Upload checksum mismatch: {path.name}")


if __name__ == "__main__":
    action = sys.argv[1]
    version = os.environ["VERSION"]
    assets = Path("dist/desktop")
    if action == "configure":
        configure(version)
    elif action == "collect":
        collect(version, sys.argv[2], assets)
    elif action in ("manifest", "verify"):
        tag = os.environ["TAG"]
        expected = manifest(version, os.environ["GITHUB_REPOSITORY"], tag, Path(sys.argv[2]).read_text(), assets)
        latest = assets / "latest.json"
        if action == "manifest":
            latest.write_text(json.dumps(expected, indent=2) + "\n")
        else:
            if json.loads(latest.read_text()) != expected:
                raise ValueError("Unexpected updater manifest")
            verify_upload(json.load(sys.stdin), assets, tag)
    else:
        raise ValueError("Unknown release step")
