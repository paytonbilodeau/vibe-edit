"""Stage Tauri bundles, make one updater manifest after all builders finish, and publish it."""
import base64
import contextlib
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tempfile

TAURI = Path(__file__).parent / "src-tauri"
EDGE_TAG = "refs/tags/edge"
FEED_REF = "refs/heads/desktop-edge-feed"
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


def configure(version, repo=None):
    # The packaged server announces this same version when other clients connect.
    package = TAURI / "runtime/package.json"
    data = json.loads(package.read_text(encoding="utf-8"))
    config = {"version": version, "build": {"beforeBuildCommand": None}}
    if repo:
        # Both kinds of signed builds let users switch channels.
        config["plugins"] = {"updater": {"endpoints": [
            f"https://github.com/{repo}/releases/latest/download/latest.json",
            f"https://raw.githubusercontent.com/{repo}/{FEED_REF}/latest.json",
        ]}}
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


def file_digest(path):
    with path.open("rb") as f:
        return "sha256:" + hashlib.file_digest(f, "sha256").hexdigest()


def asset_digest(asset, download):
    if asset.get("digest"):
        return asset["digest"]
    if not download:
        raise ValueError(f"Missing checksum: {asset['name']}")
    return "sha256:" + hashlib.sha256(download(asset["id"])).hexdigest()


def verify_files(release, paths, download=None):
    """Check every upload, including files for which GitHub did not return a digest."""
    uploaded = {a["name"]: a for a in release["assets"] if a["state"] == "uploaded"}
    for path in paths:
        asset = uploaded.get(path.name)
        if not asset or not asset["size"] or asset["size"] != path.stat().st_size:
            raise ValueError(f"Missing or incomplete upload: {path.name}")
        if asset_digest(asset, download) != file_digest(path):
            raise ValueError(f"Upload checksum mismatch: {path.name}")


def verify_upload(release, assets, tag, download=None):
    if release["tag_name"] != tag or (not release["draft"] and tag != "edge"):
        raise ValueError("Unexpected release or tag")
    if tag == "edge" and not release["prerelease"]:
        raise ValueError("Edge must be a prerelease")
    if not (assets / "latest.json").is_file():
        raise ValueError("Missing latest.json")
    verify_files(release, list(assets.iterdir()), download)


def git(*args, data=None):
    return subprocess.run(["git", *args], input=data, capture_output=True, check=True).stdout


def is_ancestor(sha, main):
    return git("merge-base", sha, main).decode().strip() == sha


def choose_revision(current, rollback, revision, ancestor=is_ancestor):
    if not rollback:
        if revision:
            raise ValueError("Turn on rollback to select a revision.")
        return current
    if not re.fullmatch("[0-9a-f]{40}", revision) or revision == current or not ancestor(revision, current):
        raise ValueError("For rollback, enter the full SHA of a prior commit on main.")
    return revision


class GitHub:
    """Release assets are immutable while in use. Publish the feed and source tag together."""

    def __init__(self, repo, tag):
        self.repo, self.tag = repo, tag

    def _gh(self, *args):
        return subprocess.run(["gh", *args], check=True, capture_output=True).stdout

    def releases(self):
        data = self._gh("api", "--paginate", "--slurp", f"repos/{self.repo}/releases?per_page=100")
        return [item for page in json.loads(data) for item in page]

    def create(self, sha, version, notes):
        if self.tag == "edge":
            self._gh("release", "create", self.tag, "--draft", "--prerelease", "--latest=false", "--target", sha,
                     "--title", f"Vibe Edit {version}", "--notes-file", str(notes))
        else:
            self._gh("release", "create", self.tag, "--draft", "--verify-tag", "--generate-notes",
                     "--title", f"Vibe Edit {self.tag}")

    def stable_sha(self):
        return self._gh("api", f"repos/{self.repo}/commits/{self.tag}", "--jq", ".sha").decode().strip()

    def publish_draft(self):
        self._gh("release", "edit", self.tag, "--draft=false", "--latest")

    def latest_id(self):
        return json.loads(self._gh("api", f"repos/{self.repo}/releases/latest"))["id"]

    def release(self):
        number = self._gh("release", "view", self.tag, "--json", "databaseId", "--jq", ".databaseId").decode().strip()
        return json.loads(self._gh("api", f"repos/{self.repo}/releases/{number}"))

    def upload(self, path):
        self._gh("release", "upload", self.tag, str(path))

    def download(self, asset_id):
        return self._gh("api", "-H", "Accept: application/octet-stream", f"repos/{self.repo}/releases/assets/{asset_id}")

    def rename(self, asset_id, name):
        self._gh("api", "--method", "PATCH", f"repos/{self.repo}/releases/assets/{asset_id}", "-f", f"name={name}", "--silent")

    def delete(self, asset_id):
        self._gh("api", "--method", "DELETE", f"repos/{self.repo}/releases/assets/{asset_id}", "--silent")

    def refs(self):
        # A successful empty listing means no such ref. A failed read is never absence.
        lines = git("ls-remote", "--refs", "origin", EDGE_TAG, FEED_REF).decode().splitlines()
        refs = {name: sha for sha, name in (line.split() for line in lines)}
        return refs.get(EDGE_TAG), refs.get(FEED_REF)

    def eligible(self, sha, rollback):
        git("fetch", "--quiet", "--no-tags", "origin", "refs/heads/main")
        main = git("rev-parse", "FETCH_HEAD").decode().strip()
        if not is_ancestor(sha, main):
            return False
        if rollback:
            return sha != main
        # A documentation-only push did not start a replacement build.
        return not git("rev-list", "-1", "--first-parent", f"{sha}..{main}", "--",
                       ".", ":(exclude)docs/**", ":(exclude)*.md").strip()

    def prepare_feed(self, parent, data, source):
        entries = []
        for name, content in [("latest.json", data), ("source.json", json.dumps(source).encode())]:
            blob = git("hash-object", "-w", "--stdin", data=content).decode().strip()
            entries.append(f"100644 blob {blob}\t{name}\n")
        tree = git("mktree", data="".join(entries).encode()).decode().strip()
        parents = ["-p", parent] if parent else []
        return git("-c", "user.name=Desktop updates", "-c", "user.email=", "commit-tree", tree, *parents,
                   "-m", f"Vibe Edit {json.loads(data)['version']}").decode().strip()

    def read_feed(self, tip):
        if subprocess.run(["git", "cat-file", "-e", tip], capture_output=True).returncode:
            git("fetch", "--quiet", "--no-tags", "origin", tip)
        return git("show", f"{tip}:latest.json"), json.loads(git("show", f"{tip}:source.json"))

    def switch(self, before, after):
        # GitHub replaces a release asset by deleting it first. A Git ref has no such gap.
        # Leases keep both promotion and recovery from overwriting another publisher.
        git("push", "--atomic", f"--force-with-lease={EDGE_TAG}:{before[0] or ''}",
            f"--force-with-lease={FEED_REF}:{before[1] or ''}", "origin",
            f"{after[0] or ''}:{EDGE_TAG}", f"{after[1] or ''}:{FEED_REF}")

    def compare(self, base, head):
        return self._gh("api", f"repos/{self.repo}/compare/{base}...{head}", "--jq", ".status").decode().strip()

    def finish(self, version, sha, notes):
        self._gh("release", "edit", self.tag, "--title", f"Vibe Edit {version}", "--notes-file", str(notes),
                 "--target", sha, "--prerelease", "--latest=false", "--draft=false")


def prepare_release(gh, version, sha, notes, rollback):
    # Only a successful listing can establish absence. A failed lookup is not an empty feed.
    records = gh.releases()
    matches = [item for item in records if item["tag_name"] == gh.tag]
    if len(matches) > 1:
        raise ValueError("More than one release uses this tag. Check the drafts.")
    if gh.tag == "edge":
        if not gh.eligible(sha, rollback):
            raise ValueError("Choose a current main build or an approved rollback.")
        if not matches and gh.refs() != (None, None):
            raise ValueError("The edge release is missing. Check the existing feed and tag.")
    else:
        check_stable_order(gh, version, sha, records)
    if not matches:
        gh.create(sha, version, notes)
    if gh.tag != "edge":
        draft = gh.release()
        if not draft["draft"] or draft["prerelease"] or draft["tag_name"] != gh.tag:
            raise ValueError("Expected a draft for this release tag.")
        notes.write_text(draft["body"] or "")


def check_stable_order(gh, version, sha, records):
    if gh.tag != "v" + version or not re.fullmatch(r"\d+\.\d+\.\d+", version) or gh.stable_sha() != sha:
        raise ValueError("The release tag does not match this build.")
    candidate = tuple(map(int, version.split(".")))
    for record in records:
        if record["draft"] or record["prerelease"]:
            continue
        tag = record["tag_name"]
        if not re.fullmatch(r"v\d+\.\d+\.\d+", tag) or tuple(map(int, tag[1:].split("."))) >= candidate:
            raise ValueError(f"Releases already serves {tag}. Check the release version.")


def upload_missing(gh, release, paths):
    # Reuse verified files on retry. A lost reply is safe only if the upload can be read back.
    existing = asset_ids(release)
    for path in paths:
        if path.name not in existing:
            try:
                gh.upload(path)
            except (subprocess.CalledProcessError, OSError, ValueError):
                verify_files(gh.release(), [path], gh.download)


def publish_stable(gh, version, sha, assets):
    check_stable_order(gh, version, sha, gh.releases())
    draft = gh.release()
    if draft["tag_name"] != gh.tag or not draft["draft"] or draft["prerelease"]:
        raise ValueError("Expected an unpublished release draft.")
    upload_missing(gh, draft, sorted(assets.iterdir()))
    staged = gh.release()
    verify_upload(staged, assets, gh.tag, gh.download)
    if staged["id"] != draft["id"] or staged["prerelease"]:
        raise ValueError("The release draft changed during upload.")
    check_stable_order(gh, version, sha, gh.releases())
    try:
        gh.publish_draft()
    except (subprocess.CalledProcessError, OSError):
        pass
    published = gh.release()
    if (published["id"] != draft["id"] or published["draft"] or published["prerelease"]
            or published["tag_name"] != gh.tag or gh.stable_sha() != sha or gh.latest_id() != draft["id"]
            or asset_ids(published) != asset_ids(staged)):
        raise ValueError("Could not confirm the latest release. Check its tag and draft status.")
    verify_files(published, assets.iterdir(), gh.download)


def edge_generation(version):
    match = re.fullmatch(r"\d+\.\d+\.\d+-edge\.(\d+)", version or "")
    return int(match[1]) if match else None


def check_edge_order(live_version, live_sha, version, sha, compare, rollback=False):
    """Refuse to move the edge feed backward: a rerun of an older run, or a commit main has moved past."""
    if edge_generation(version) is None:
        raise ValueError(f"Not an edge version: {version}")
    if live_version is None:
        return
    live = edge_generation(live_version)
    if live is None or not live_sha:
        raise ValueError("The published edge version or tag is missing. Check the edge release.")
    if edge_generation(version) <= live:
        raise ValueError(f"Edge already serves {live_version}, so {version} would move it backward. "
                         "Run the Desktop every update workflow again instead of rerunning an older run.")
    if live_sha and live_sha != sha and not rollback:
        status = compare(live_sha, sha)
        if status != "ahead":
            raise ValueError(f"This commit is {status} compared with the published edge build. "
                             "To go back on purpose, run Desktop every update with rollback turned on.")


@contextlib.contextmanager
def uninterrupted():
    """Finish a short feed change even if the run is cancelled. The runner sends SIGINT, then SIGTERM."""
    previous = {sig: signal.signal(sig, signal.SIG_IGN) for sig in (signal.SIGINT, signal.SIGTERM)}
    try:
        yield
    finally:
        for sig, handler in previous.items():
            signal.signal(sig, handler)


def asset_ids(release):
    return {a["name"]: a["id"] for a in release["assets"] if a["state"] == "uploaded" and a["size"]}


def legacy_feed(gh, release):
    """Recover an interrupted two-rename publication by the prior release title and asset ID."""
    ids = asset_ids(release)
    version = release["name"].removeprefix("Vibe Edit ")
    saved = ids.get("latest.json") or ids.get(f"latest-{version}.json")
    if saved is None or edge_generation(version) is None:
        raise ValueError("The public edge feed is missing. Restore its last verified manifest.")
    data = gh.download(saved)
    feed = json.loads(data)
    if (feed["version"] != version or "commit" in feed or not feed.get("platforms")
            or any(p["url"].split("/")[-1] not in ids for p in feed["platforms"].values())):
        raise ValueError("The edge feed is missing or does not match the published release.")
    if "latest.json" in ids:
        return data, saved
    try:
        gh.rename(saved, "latest.json")
    except (subprocess.CalledProcessError, OSError, ValueError):
        # The rename may have succeeded even if the response was lost.
        pass
    restored = gh.release()
    if restored["id"] != release["id"] or asset_ids(restored).get("latest.json") != saved or gh.download(saved) != data:
        raise ValueError("Could not restore the previous edge manifest. Check the release assets.")
    return data, saved


def edge_state(gh):
    release = gh.release()
    if release["tag_name"] != "edge" or not release["prerelease"]:
        raise ValueError("Edge must be a prerelease")
    tag, tip = gh.refs()
    ids = asset_ids(release)
    if not tag and (tip or not release["draft"]):
        raise ValueError("Missing edge tag. Check the published build.")
    # A first publication makes the files public before the first feed ref exists.
    # Its receipt also lets a later run finish that step after an interruption.
    version = release["name"].removeprefix("Vibe Edit ")
    receipt = ids.get(f"first-{version}.json") if not release["draft"] else None
    if tip or receipt:
        if tip:
            data, source = gh.read_feed(tip)
        else:
            source = json.loads(gh.download(receipt))
            data = gh.download(source["assets"][f"latest-{version}.json"])
        saved = source["assets"]
        if source["sha"] != tag or source["release"] != release["id"] or any(ids.get(k) != v for k, v in saved.items()):
            raise ValueError("The edge tag or files changed. Check the published build.")
        name = f"latest-{json.loads(data)['version']}.json"
        if gh.download(saved[name]) != data:
            raise ValueError("The published edge manifest does not match its upload.")
    elif not release["draft"] or "latest.json" in ids:
        data, original = legacy_feed(gh, release)
        saved = {"latest.json": original}
    else:
        return release, (tag, tip), None, {}
    feed = json.loads(data)
    if not feed.get("platforms") or not edge_generation(feed["version"]) or not tag or feed.get("commit", tag) != tag:
        raise ValueError("Check the published edge version and source tag.")
    for platform in feed["platforms"].values():
        name = platform["url"].split("/")[-1]
        if name not in ids or ((tip or receipt) and name not in saved):
            raise ValueError(f"Missing edge package: {name}")
        saved[name] = ids[name]
    if not tip and receipt:
        tip = gh.prepare_feed(None, data, source)
        confirm_switch(gh, (tag, None), (tag, tip))
        if gh.read_feed(tip) != (data, source):
            raise ValueError("Could not verify the first edge feed. Check its commit.")
    return release, (tag, tip), data, saved


def confirm_switch(gh, before, after):
    """A failed push may have updated both refs. Never replay it on an unknown state."""
    try:
        gh.switch(before, after)
    except (subprocess.CalledProcessError, OSError, ValueError):
        pass
    try:
        actual = gh.refs()
    except (subprocess.CalledProcessError, OSError):
        # Retry only the read after a possible write. Order checks fail on the first error.
        actual = gh.refs()
    if actual != after:
        raise ValueError("The edge feed or tag did not switch. Check both refs.")


def finish_edge(gh, version, sha, notes, release_id):
    try:
        gh.finish(version, sha, notes)
    except (subprocess.CalledProcessError, OSError, ValueError):
        pass
    published = gh.release()
    if (published["id"] != release_id or published["draft"] or not published["prerelease"]
            or published["name"] != f"Vibe Edit {version}"):
        raise ValueError("The release edit did not finish. Check the release before retrying.")


def publish_edge(gh, version, sha, notes, assets, rollback=False):
    manifest_file = assets / "latest.json"
    data = manifest_file.read_bytes()
    expected = json.loads(data)
    if expected["version"] != version or edge_generation(version) is None or expected.get("commit", sha) != sha:
        raise ValueError("latest.json does not match this build")
    files = sorted(p for p in assets.iterdir() if p.name != "latest.json")
    prefixes = (f"Vibe.Edit_{version}_", f"Vibe.Edit_{version}.")
    packages = {p.name for p in files}
    if (not expected["platforms"] or any(not name.startswith(prefixes) for name in packages)
            or any(p["url"].split("/")[-1] not in packages for p in expected["platforms"].values())):
        raise ValueError("A package does not match this build. Check the desktop artifacts.")

    release, before, previous, prior_ids = edge_state(gh)
    current = json.loads(previous)["version"] if previous else None
    resume = release["draft"] and current == version and before[0] == sha
    if not resume:
        check_edge_order(current, before[0], version, sha, gh.compare, rollback)
    if not gh.eligible(sha, rollback):
        raise ValueError("This build is no longer current on main. Run Desktop every update again.")

    with tempfile.TemporaryDirectory() as tmp:
        staged = Path(tmp) / f"latest-{version}.json"
        staged.write_bytes(data)
        paths = files + [staged]
        if not resume:
            upload_missing(gh, release, paths)
        elif not before[1]:
            # An older draft has latest.json but no versioned copy or feed branch yet.
            if dict(json.loads(previous), commit=sha) != dict(expected, commit=sha):
                raise ValueError("The draft manifest does not match this build.")
            upload_missing(gh, release, [staged])
        fresh, refs, live, ids = edge_state(gh)
        if not resume:
            check_edge_order(json.loads(live)["version"] if live else None, refs[0], version, sha, gh.compare, rollback)
        if (refs, live, ids, fresh["id"], fresh["draft"]) != (before, previous, prior_ids, release["id"], release["draft"]):
            raise ValueError("The edge release changed during upload. Check the published build.")
        verify_files(fresh, paths, gh.download)
        uploaded = asset_ids(fresh)
        candidate = {p.name: uploaded[p.name] for p in paths}
        if resume and before[1] and (data != previous or candidate != prior_ids):
            raise ValueError("This draft belongs to another build. Check its files.")
        if not gh.eligible(sha, rollback):
            raise ValueError("Another commit reached main. Run Desktop every update again.")
        source = {"sha": sha, "release": release["id"], "assets": candidate}
        if fresh["draft"] and not before[1]:
            # Never expose private draft URLs through the public feed. Bind the first
            # edit to this exact run, tag and set of IDs so a retry cannot substitute files.
            if before[0] and before[0] != sha:
                raise ValueError("The draft points at another commit. Check the edge tag.")
            receipt = Path(tmp) / f"first-{version}.json"
            receipt.write_text(json.dumps(source, sort_keys=True))
            upload_missing(gh, fresh, [receipt])
            ready = gh.release()
            verify_files(ready, [receipt], gh.download)
            if not ready["draft"] or ready["id"] != release["id"] or not gh.eligible(sha, rollback):
                raise ValueError("The draft or main changed. Check the selected build.")
            with uninterrupted():
                finish_edge(gh, version, sha, notes, release["id"])
                actual, refs, feed, ids = edge_state(gh)
                if refs[0] != sha or not refs[1] or feed != data or ids != candidate:
                    raise ValueError("Could not confirm the first edge feed. Check its tag and files.")
                verify_files(actual, paths, gh.download)
            return

        after = before if resume else (sha, gh.prepare_feed(before[1], data, source))

        def verify():
            actual, refs, feed, ids = edge_state(gh)
            if actual["id"] != release["id"] or (refs, feed, ids) != (after, data, candidate):
                raise ValueError("The published edge feed changed. Check its files and tag.")
            verify_files(actual, paths, gh.download)
            return actual

        with uninterrupted():
            if not resume:
                confirm_switch(gh, before, after)
            try:
                verify()
            except (subprocess.CalledProcessError, OSError, ValueError, KeyError) as error:
                if resume:
                    raise
                confirm_switch(gh, after, before)
                restored, refs, feed, ids = edge_state(gh)
                if not restored["draft"] and (refs, feed, ids) == (before, previous, prior_ids):
                    raise ValueError("The new edge feed did not verify. The previous feed is live again.") from error
                raise ValueError("The new edge feed did not verify. Check the draft and tag.") from error

            finish_edge(gh, version, sha, notes, release["id"])
            verify()

        # Leave the previous complete generation available to clients that just read it.
        keep = set(candidate.values()) | set(prior_ids.values())
        legacy = asset_ids(release).get("latest.json")
        if legacy:
            legacy_feed_data = json.loads(gh.download(legacy))
            keep.update(uploaded[p["url"].split("/")[-1]] for p in legacy_feed_data["platforms"].values())
        for asset in release["assets"]:
            name = asset["name"]
            if asset["id"] in keep or not name.startswith(("Vibe.Edit_", "latest-", "first-")):
                continue
            match = re.search(r"-edge\.(\d+)[_.]", name)
            if match and current and int(match[1]) < edge_generation(current):
                try:
                    gh.delete(asset["id"])
                except (subprocess.CalledProcessError, OSError):
                    if any(a["id"] == asset["id"] for a in gh.release()["assets"]):
                        print(f"Kept an older release file: {name}. Check release storage.", file=sys.stderr)


if __name__ == "__main__":
    action = sys.argv[1]
    rollback = os.environ.get("ROLLBACK") == "true"
    if action == "revision":
        head = git("rev-parse", "HEAD").decode().strip()
        print(choose_revision(head, rollback, os.environ.get("REVISION", "")))
        sys.exit()
    version = os.environ["VERSION"]
    assets = Path("dist/desktop")
    if action == "configure":
        configure(version, os.environ.get("GITHUB_REPOSITORY"))
    elif action == "collect":
        collect(version, sys.argv[2], assets)
    elif action in ("prepare", "publish-edge", "publish-stable"):
        gh = GitHub(os.environ["GITHUB_REPOSITORY"], os.environ["TAG"])
        revision, notes = os.environ["REVISION"], Path(sys.argv[2])
        if action == "prepare":
            prepare_release(gh, version, revision, notes, rollback)
        elif action == "publish-edge":
            publish_edge(gh, version, revision, notes, assets, rollback)
        else:
            publish_stable(gh, version, revision, assets)
    elif action in ("manifest", "verify"):
        tag = os.environ["TAG"]
        expected = manifest(version, os.environ["GITHUB_REPOSITORY"], tag, Path(sys.argv[2]).read_text(), assets)
        if tag == "edge" and os.environ.get("REVISION"):
            expected["commit"] = os.environ["REVISION"]
        latest = assets / "latest.json"
        if action == "manifest":
            latest.write_text(json.dumps(expected, indent=2) + "\n")
        else:
            if json.loads(latest.read_text()) != expected:
                raise ValueError("Unexpected updater manifest")
            verify_upload(json.load(sys.stdin), assets, tag, GitHub(os.environ["GITHUB_REPOSITORY"], tag).download)
    else:
        raise ValueError("Unknown release step")
