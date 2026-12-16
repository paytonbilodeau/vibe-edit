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


# Ed25519 (RFC 8032) verification, enough to check updater signatures with no extra packages.
_P = 2**255 - 19
_L = 2**252 + 27742317777372353535851937790883648493
_D = -121665 * pow(121666, _P - 2, _P) % _P
_SQRT_M1 = pow(2, (_P - 1) // 4, _P)


def _add(a, b):
    k1 = (a[1] - a[0]) * (b[1] - b[0]) % _P
    k2 = (a[1] + a[0]) * (b[1] + b[0]) % _P
    k3 = 2 * a[3] * b[3] * _D % _P
    k4 = 2 * a[2] * b[2] % _P
    e, f, g, h = k2 - k1, k4 - k3, k4 + k3, k2 + k1
    return (e * f % _P, g * h % _P, f * g % _P, e * h % _P)


def _mul(scalar, point):
    result = (0, 1, 1, 0)
    while scalar:
        if scalar & 1:
            result = _add(result, point)
        point = _add(point, point)
        scalar >>= 1
    return result


def _point(data):
    """Decode a 32-byte point, or None if it is not on the curve."""
    y = int.from_bytes(data, "little")
    sign, y = y >> 255, y & ((1 << 255) - 1)
    if y >= _P:
        return None
    x2 = (y * y - 1) * pow(_D * y * y + 1, _P - 2, _P) % _P
    if x2 == 0:
        return None if sign else (0, y, 1, 0)
    x = pow(x2, (_P + 3) // 8, _P)
    if (x * x - x2) % _P:
        x = x * _SQRT_M1 % _P
    if (x * x - x2) % _P:
        return None
    if (x & 1) != sign:
        x = _P - x
    return (x, y, 1, x * y % _P)


_BASE = _point((4 * pow(5, _P - 2, _P) % _P).to_bytes(32, "little"))


def ed25519_verify(public, message, signature):
    if len(public) != 32 or len(signature) != 64:
        return False
    key, r = _point(public), _point(signature[:32])
    s = int.from_bytes(signature[32:], "little")
    if key is None or r is None or s >= _L:
        return False
    h = int.from_bytes(hashlib.sha512(signature[:32] + public + message).digest(), "little") % _L
    left, right = _mul(s, _BASE), _add(r, _mul(h, key))
    return (left[0] * right[2] - right[0] * left[2]) % _P == 0 and (left[1] * right[2] - right[1] * left[2]) % _P == 0


def updater_key(pubkey=None):
    """Key ID and Ed25519 key from the updater configuration (a base64 minisign public key)."""
    if pubkey is None:
        config = json.loads((TAURI / "tauri.updates.conf.json").read_text())
        pubkey = config["plugins"]["updater"]["pubkey"]
    raw = base64.b64decode(base64.b64decode(pubkey).splitlines()[1], validate=True)
    if len(raw) != 42 or raw[:2] != b"Ed":
        raise ValueError("The updater public key is not an Ed25519 minisign key")
    return raw[2:10], raw[10:]


def verify_signature(path, signature, key, version):
    """Check a bundle against its .sig the way the app does: signed bytes, trusted comment, key and version."""
    key_id, public = key
    try:
        lines = base64.b64decode(signature, validate=True).decode().splitlines()
        signed = base64.b64decode(lines[1], validate=True)
        trusted = lines[2]
        comment_signature = base64.b64decode(lines[3], validate=True)
    except (ValueError, UnicodeDecodeError, IndexError):
        raise ValueError(f"Malformed signature: {path.name}") from None
    if len(signed) != 74 or signed[:2] not in (b"Ed", b"ED") or len(comment_signature) != 64 \
            or not trusted.startswith("trusted comment: "):
        raise ValueError(f"Malformed signature: {path.name}")
    if signed[2:10] != key_id:
        raise ValueError(f"Wrong signing key: {path.name}")
    trusted = trusted[len("trusted comment: "):]
    if f"version:{version}" not in trusted.split("\t"):
        raise ValueError(f"Missing signature or wrong version: {path.name}")
    data = path.read_bytes()
    # "ED" signs the BLAKE2b-512 hash of the file; the older "Ed" form signs the bytes themselves.
    message = hashlib.blake2b(data, digest_size=64).digest() if signed[:2] == b"ED" else data
    if not ed25519_verify(public, message, signed[10:]) \
            or not ed25519_verify(public, signed[10:] + trusted.encode(), comment_signature):
        raise ValueError(f"Signature does not match the bundle: {path.name}")


def manifest(version, repo, tag, notes, assets, pubkey=None):
    key = updater_key(pubkey)
    platforms = {}
    for _, _, suffix, platform in BUNDLES:
        path = assets / f"Vibe.Edit_{version}{suffix}"
        if not path.is_file() or not path.stat().st_size:
            raise ValueError(f"Missing bundle: {path.name}")
        if platform:
            signature = (assets / (path.name + ".sig")).read_text().strip()
            verify_signature(path, signature, key, version)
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
