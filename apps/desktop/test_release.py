"""Check both feeds and fail closed on a partial build, a bad signature or an upload problem."""
import base64
import contextlib
import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import release

CLI = Path(__file__).resolve().parent / "node_modules/.bin/tauri"


def _compress(point):
    zinv = pow(point[2], release._P - 2, release._P)
    x, y = point[0] * zinv % release._P, point[1] * zinv % release._P
    return (y | ((x & 1) << 255)).to_bytes(32, "little")


class TestKey:
    """A disposable signing key made for one test. Never the release key."""

    def __init__(self, key_id=None):
        try:
            from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
            from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
        except ImportError:
            # RFC 8032 signing. test_rfc8032_vectors checks the verifier this relies on.
            secret = hashlib.sha512(os.urandom(32)).digest()
            scalar = int.from_bytes(secret[:32], "little") & ((1 << 254) - 8) | (1 << 254)
            self.public = _compress(release._mul(scalar, release._BASE))

            def sign(message):
                r = int.from_bytes(hashlib.sha512(secret[32:] + message).digest(), "little") % release._L
                point = _compress(release._mul(r, release._BASE))
                h = int.from_bytes(hashlib.sha512(point + self.public + message).digest(), "little") % release._L
                return point + ((r + h * scalar) % release._L).to_bytes(32, "little")

            self.sign = sign
        else:
            private = Ed25519PrivateKey.generate()
            self.public = private.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
            self.sign = private.sign
        self.key_id = key_id or os.urandom(8)

    @property
    def pubkey(self):
        """The public key in the form the updater configuration stores it."""
        line = base64.b64encode(b"Ed" + self.key_id + self.public)
        return base64.b64encode(b"untrusted comment: minisign public key\n" + line + b"\n").decode()

    def signature(self, data, version, prehashed=True):
        """A .sig file as the Tauri bundler writes it."""
        message = hashlib.blake2b(data, digest_size=64).digest() if prehashed else data
        signed = self.sign(message)
        trusted = f"timestamp:1700000000\tfile:bundle\tversion:{version}"
        text = "\n".join([
            "untrusted comment: signature from a test key",
            base64.b64encode((b"ED" if prehashed else b"Ed") + self.key_id + signed).decode(),
            f"trusted comment: {trusted}",
            base64.b64encode(self.sign(signed + trusted.encode())).decode(),
        ]) + "\n"
        return base64.b64encode(text.encode())


def retag(signature, old, new):
    """Edit the trusted comment of a .sig without signing it again."""
    return base64.b64encode(base64.b64decode(signature).replace(old.encode(), new.encode()))


class DesktopRelease(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.assets = Path(folder.name)
        self.version = "3.1.0-edge.12"
        self.key = TestKey()
        for _, _, suffix, platform in release.BUNDLES:
            name = f"Vibe.Edit_{self.version}{suffix}"
            (self.assets / name).write_bytes(f"bundle {suffix}".encode())
            if platform:
                self.sign(name)

    def sign(self, name, version=None, key=None, prehashed=True):
        data = (self.assets / name).read_bytes()
        sig = (key or self.key).signature(data, version or self.version, prehashed)
        (self.assets / (name + ".sig")).write_bytes(sig)

    def manifest(self, tag="edge"):
        return release.manifest(self.version, "example/editor", tag, "Release notes", self.assets, self.key.pubkey)

    def signed_names(self):
        return [f"Vibe.Edit_{self.version}{suffix}" for _, _, suffix, platform in release.BUNDLES if platform]

    def test_rfc8032_vectors(self):
        vectors = [
            ("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a", "",
             "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b"),
            ("3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c", "72",
             "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00"),
        ]
        for public, message, signature in vectors:
            public, message, signature = bytes.fromhex(public), bytes.fromhex(message), bytes.fromhex(signature)
            self.assertTrue(release.ed25519_verify(public, message, signature))
            self.assertFalse(release.ed25519_verify(public, message + b"x", signature))
            self.assertFalse(release.ed25519_verify(public, message, signature[:-1] + bytes([signature[-1] ^ 1])))
        key = TestKey()
        self.assertTrue(release.ed25519_verify(key.public, b"bundle", key.sign(b"bundle")))
        self.assertFalse(release.ed25519_verify(TestKey().public, b"bundle", key.sign(b"bundle")))

    def test_configured_updater_key_is_ed25519(self):
        key_id, public = release.updater_key()
        self.assertEqual((len(key_id), len(public)), (8, 32))

    def test_platforms_and_release_notes(self):
        for tag in ["edge", "v3.1.0"]:
            data = self.manifest(tag)
            self.assertEqual(data["notes"], "Release notes")
            self.assertEqual(data["version"], self.version)
            builds = data["platforms"]
            self.assertEqual(len(builds), 9)
            self.assertNotEqual(builds["darwin-aarch64"]["url"], builds["darwin-x86_64"]["url"])
            for platform, build in builds.items():
                self.assertIn(f"/download/{tag}/", build["url"])
                self.assertTrue(build["signature"])
                self.assertTrue((self.assets / build["url"].split("/")[-1]).is_file())

    def test_legacy_signatures_still_verify(self):
        for name in self.signed_names():
            self.sign(name, prehashed=False)
        self.assertEqual(len(self.manifest()["platforms"]), 9)

    def test_swapped_signatures_fail(self):
        first, second = self.signed_names()[:2]
        a, b = (self.assets / (first + ".sig")), (self.assets / (second + ".sig"))
        a_bytes = a.read_bytes()
        a.write_bytes(b.read_bytes())
        b.write_bytes(a_bytes)
        with self.assertRaisesRegex(ValueError, "does not match"):
            self.manifest()

    def test_changed_bundle_bytes_fail(self):
        bundle = self.assets / self.signed_names()[-1]
        bundle.write_bytes(bundle.read_bytes() + b"!")
        with self.assertRaisesRegex(ValueError, "does not match"):
            self.manifest()

    def test_mismatched_signed_version_fails(self):
        name = self.signed_names()[0]
        self.sign(name, version="3.1.0-edge.10")
        with self.assertRaisesRegex(ValueError, "wrong version"):
            self.manifest()
        sig = self.assets / (name + ".sig")
        sig.write_bytes(retag(sig.read_bytes(), "edge.10", "edge.12"))
        with self.assertRaisesRegex(ValueError, "does not match"):
            self.manifest()

    def test_other_keys_fail(self):
        name = self.signed_names()[0]
        self.sign(name, key=TestKey(self.key.key_id))
        with self.assertRaisesRegex(ValueError, "does not match"):
            self.manifest()
        self.sign(name, key=TestKey())
        with self.assertRaisesRegex(ValueError, "Wrong signing key"):
            self.manifest()

    def test_missing_or_malformed_signature(self):
        sig = next(self.assets.glob("*.sig"))
        sig.write_bytes(b"")
        with self.assertRaisesRegex(ValueError, "Malformed"):
            self.manifest()
        sig.write_bytes(base64.b64encode(b"untrusted comment: x\nnot base64\n"))
        with self.assertRaisesRegex(ValueError, "Malformed"):
            self.manifest()
        sig.unlink()
        with self.assertRaises(FileNotFoundError):
            self.manifest()

    @unittest.skipUnless(CLI.is_file() and shutil.which("node"), "the Tauri CLI is not installed")
    def test_signatures_from_the_tauri_cli(self):
        key = self.assets / "test.key"
        subprocess.run([CLI, "signer", "generate", "--ci", "-w", key], check=True, capture_output=True)
        env = dict(os.environ, TAURI_SIGNING_PRIVATE_KEY=key.read_text(), TAURI_SIGNING_PRIVATE_KEY_PASSWORD="")
        for name in self.signed_names():
            subprocess.run([CLI, "signer", "sign", "--app-version", self.version, self.assets / name],
                           env=env, check=True, capture_output=True)
        pubkey = (self.assets / "test.key.pub").read_text().strip()
        key.unlink()
        (self.assets / "test.key.pub").unlink()
        data = release.manifest(self.version, "example/editor", "edge", "Notes", self.assets, pubkey)
        self.assertEqual(len(data["platforms"]), 9)
        bundle = self.assets / self.signed_names()[0]
        bundle.write_bytes(bundle.read_bytes() + b"!")
        with self.assertRaisesRegex(ValueError, "does not match"):
            release.manifest(self.version, "example/editor", "edge", "Notes", self.assets, pubkey)

    def test_publish_requires_manifest_and_all_uploaded_signatures(self):
        (self.assets / "latest.json").write_text(json.dumps(self.manifest()))
        assets = [{"name": p.name, "state": "uploaded", "size": p.stat().st_size,
                   "digest": "sha256:" + hashlib.sha256(p.read_bytes()).hexdigest()} for p in self.assets.iterdir()]
        info = {"tag_name": "edge", "draft": False, "prerelease": True, "assets": assets}
        release.verify_upload(info, self.assets, "edge")
        for item in assets:
            with self.subTest(item["name"]), self.assertRaises(ValueError):
                release.verify_upload({**info, "assets": [a for a in assets if a != item]}, self.assets, "edge")
        with self.assertRaises(ValueError):
            release.verify_upload({**info, "prerelease": False}, self.assets, "edge")

    def test_edge_version_matches_runtime_and_wix_is_numeric(self):
        with patch.object(release, "TAURI", self.assets):
            (self.assets / "runtime").mkdir()
            pkg = self.assets / "runtime/package.json"
            pkg.write_text('{"version":"3.1.0"}')
            release.configure(self.version)
            config = json.loads((self.assets / "target/ci.json").read_text())
            self.assertEqual(config["version"], self.version)
            self.assertEqual(json.loads(pkg.read_text())["version"], self.version)
            self.assertEqual(config["bundle"]["windows"]["wix"]["version"], "3.1.0.12")


class FakeGitHub:
    """An edge release in memory. Records what clients would read after every change."""

    def __init__(self, version=None, sha=None):
        self.assets, self.next_id, self.tag, self.draft = {}, 1, sha, version is None
        self.status, self.finished, self.feeds = "ahead", None, []
        self.tip, self.commits, self.main = None, {}, None
        self.title = f"Vibe Edit {version}" if version else "Draft"
        self.on_switch = None
        if version:
            for name in [f"Vibe.Edit_{version}.dmg", f"Vibe.Edit_{version}.tar.gz"]:
                self.put(name, name.encode())
            self.put("latest.json", json.dumps({"version": version, "platforms": {
                "darwin": {"url": f"https://example.invalid/edge/Vibe.Edit_{version}.tar.gz"}}}).encode())
        self.feeds.clear()

    def put(self, name, data):
        for asset_id, asset in list(self.assets.items()):
            if asset["name"] == name:
                del self.assets[asset_id]
        self.assets[self.next_id] = {"id": self.next_id, "name": name, "state": "uploaded", "size": len(data),
                                     "digest": "sha256:" + hashlib.sha256(data).hexdigest(), "data": data}
        self.next_id += 1
        self.record()

    def record(self):
        names = {a["name"]: a for a in self.assets.values()}
        feed = self.feed()
        if not feed:
            self.feeds.append(None)
            return
        data = json.loads(feed["data"])
        files = [b["url"].split("/")[-1] for b in data["platforms"].values()]
        self.feeds.append((data["version"], all(f in names for f in files)))

    def release(self):
        assets = [{k: v for k, v in a.items() if k != "data"} for a in self.assets.values()]
        return {"id": 42, "name": self.title, "tag_name": "edge", "draft": self.draft, "prerelease": True, "assets": assets}

    def upload(self, path):
        self.put(path.name, path.read_bytes())

    def download(self, asset_id):
        return self.assets[asset_id]["data"]

    def rename(self, asset_id, name):
        if any(a["name"] == name for a in self.assets.values()):
            raise ValueError("name taken")
        self.assets[asset_id]["name"] = name
        self.record()

    def delete(self, asset_id):
        del self.assets[asset_id]
        self.record()

    def tag_sha(self):
        return self.tag

    def refs(self):
        return self.tag_sha(), self.tip

    def eligible(self, sha, rollback):
        return rollback or self.main is None or sha == self.main

    def prepare_feed(self, parent, data, source):
        tip = f"commit-{len(self.commits)}"
        self.commits[tip] = (data, source)
        return tip

    def read_feed(self, tip):
        return self.commits[tip]

    def switch(self, before, after):
        if self.refs() != before:
            raise ValueError("Feed changed")
        self.tag, self.tip = after
        self.record()
        if self.on_switch:
            self.on_switch()

    def feed(self):
        if self.tip:
            return {"data": self.commits[self.tip][0]}
        return next((a for a in self.assets.values() if a["name"] == "latest.json"), None)

    def compare(self, base, head):
        return self.status

    def finish(self, version, sha, notes):
        if self.draft and not self.tag:
            self.tag = sha
        self.draft, self.finished = False, (version, sha)
        self.title = f"Vibe Edit {version}"

    def names(self):
        return sorted(a["name"] for a in self.assets.values())

    def live(self):
        feed = self.feed()
        return json.loads(feed["data"])["version"] if feed else None


class EdgePublishing(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.assets = Path(folder.name)

    def build(self, version):
        for f in self.assets.iterdir():
            f.unlink()
        for suffix in [".dmg", ".tar.gz"]:
            (self.assets / f"Vibe.Edit_{version}{suffix}").write_bytes(f"Vibe.Edit_{version}{suffix}".encode())
        (self.assets / "latest.json").write_text(json.dumps({"version": version, "platforms": {
            "darwin": {"url": f"https://example.invalid/edge/Vibe.Edit_{version}.tar.gz"}}}))

    def publish(self, gh, version, sha, rollback=False):
        self.build(version)
        manifest = self.assets / "latest.json"
        manifest.write_text(json.dumps(dict(json.loads(manifest.read_text()), commit=sha)))
        release.publish_edge(gh, version, sha, self.assets / "notes", self.assets, rollback)

    def test_new_build_replaces_the_feed_without_a_gap_or_a_dangling_file(self):
        gh = FakeGitHub("3.1.0-edge.10", "a")
        self.publish(gh, "3.1.0-edge.11", "b")
        self.assertEqual(gh.live(), "3.1.0-edge.11")
        self.assertEqual(gh.tag, "b")
        self.assertEqual(gh.finished, ("3.1.0-edge.11", "b"))
        self.assertIn("latest-3.1.0-edge.11.json", gh.names())
        self.assertIn("Vibe.Edit_3.1.0-edge.10.tar.gz", gh.names())
        self.assertNotIn(None, gh.feeds)
        self.assertTrue(all(complete for _, complete in gh.feeds))
        old_until = max(i for i, f in enumerate(gh.feeds) if f and f[0] == "3.1.0-edge.10")
        self.assertTrue(all(f is None or f[0] == "3.1.0-edge.11" for f in gh.feeds[old_until + 1:]))

    def test_first_edge_build_is_published(self):
        gh = FakeGitHub()
        self.publish(gh, "3.1.0-edge.1", "a")
        self.assertEqual((gh.live(), gh.tag, gh.draft), ("3.1.0-edge.1", "a", False))

    def test_rerunning_an_older_run_cannot_move_the_feed_backward(self):
        for version in ["3.1.0-edge.9", "3.1.0-edge.10"]:
            gh = FakeGitHub("3.1.0-edge.10", "b")
            before = gh.names()
            with self.subTest(version), self.assertRaisesRegex(ValueError, "backward"):
                self.publish(gh, version, "a")
            self.assertEqual((gh.names(), gh.live(), gh.tag, gh.finished), (before, "3.1.0-edge.10", "b", None))

    def test_an_older_commit_needs_an_explicit_rollback(self):
        gh = FakeGitHub("3.1.0-edge.10", "b")
        gh.status = "behind"
        with self.assertRaisesRegex(ValueError, "rollback"):
            self.publish(gh, "3.1.0-edge.11", "a")
        self.assertEqual((gh.live(), gh.tag), ("3.1.0-edge.10", "b"))
        self.publish(gh, "3.1.0-edge.11", "a", rollback=True)
        self.assertEqual((gh.live(), gh.tag), ("3.1.0-edge.11", "a"))

    def test_a_newer_build_published_meanwhile_wins(self):
        gh = FakeGitHub("3.1.0-edge.10", "a")
        upload = gh.upload

        def race(path):
            upload(path)
            if path.name.startswith("latest-"):
                gh.title = "Vibe Edit 3.1.0-edge.12"
                gh.put("Vibe.Edit_3.1.0-edge.12.tar.gz", b"new")
                gh.put("latest.json", json.dumps({"version": "3.1.0-edge.12", "platforms": {
                    "darwin": {"url": "https://example.invalid/edge/Vibe.Edit_3.1.0-edge.12.tar.gz"}}}).encode())
        gh.upload = race
        with self.assertRaisesRegex(ValueError, "backward"):
            self.publish(gh, "3.1.0-edge.11", "b")
        self.assertEqual(gh.live(), "3.1.0-edge.12")

    def test_a_bad_upload_leaves_the_old_feed_and_files(self):
        gh = FakeGitHub("3.1.0-edge.10", "a")
        upload = gh.upload
        gh.upload = lambda path: gh.put(path.name, path.read_bytes() + b"x") if path.suffix == ".dmg" else upload(path)
        with self.assertRaisesRegex(ValueError, "Missing or incomplete|checksum"):
            self.publish(gh, "3.1.0-edge.11", "b")
        self.assertEqual((gh.live(), gh.tag), ("3.1.0-edge.10", "a"))
        self.assertIn("Vibe.Edit_3.1.0-edge.10.tar.gz", gh.names())
        self.assertTrue(all(f is None or f[1] for f in gh.feeds))

    def test_a_feed_that_does_not_verify_is_rolled_back(self):
        gh = FakeGitHub("3.1.0-edge.10", "a")
        download = gh.download
        gh.download = lambda asset_id: b'{"version": "garbled"}' if gh.tag == "b" else download(asset_id)
        with self.assertRaisesRegex(ValueError, "previous feed is live again"):
            self.publish(gh, "3.1.0-edge.11", "b")
        self.assertEqual((gh.live(), gh.tag, gh.finished), ("3.1.0-edge.10", "a", None))
        self.assertIn("Vibe.Edit_3.1.0-edge.10.tar.gz", gh.names())

    def test_cancelling_during_the_swap_does_not_stop_it(self):
        gh = FakeGitHub("3.1.0-edge.10", "a")
        gh.on_switch = lambda: os.kill(os.getpid(), signal.SIGINT)
        self.publish(gh, "3.1.0-edge.11", "b")
        self.assertEqual((gh.live(), gh.tag), ("3.1.0-edge.11", "b"))


    def test_interrupted_rename_is_repaired_before_rejecting_an_older_run(self):
        gh = FakeGitHub("3.1.0-edge.10", "b")
        old_id = gh.next_id - 1
        gh.rename(old_id, "latest-3.1.0-edge.10.json")
        gh.put("latest-3.1.0-edge.11.json", b'{"version":"3.1.0-edge.11"}')
        rename = gh.rename

        def lost_reply(asset_id, name):
            rename(asset_id, name)
            raise subprocess.CalledProcessError(1, "rename")
        gh.rename = lost_reply
        with self.assertRaisesRegex(ValueError, "backward"):
            self.publish(gh, "3.1.0-edge.9", "a")
        self.assertEqual(gh.assets[old_id]["name"], "latest.json")
        self.assertEqual((gh.live(), gh.tag), ("3.1.0-edge.10", "b"))

    def test_missing_public_state_and_failed_tag_reads_stop_publication(self):
        for missing in ("manifest", "tag", "read", "second read"):
            gh = FakeGitHub("3.1.0-edge.10", "a")
            if missing == "manifest":
                gh.delete(gh.next_id - 1)
            elif missing == "tag":
                gh.tag = None
            else:
                reads = iter(["a", None, "a"] if missing == "second read" else [None, None, "a"])
                gh.tag_sha = lambda: next(reads, "a")
            with self.subTest(missing), self.assertRaises(ValueError):
                self.publish(gh, "3.1.0-edge.11", "b")
            self.assertIsNone(gh.finished)
            self.assertIsNone(gh.tip)

    def test_stale_main_stops_before_and_after_upload(self):
        for before in (True, False):
            gh = FakeGitHub("3.1.0-edge.10", "a")
            gh.main = "c" if before else "b"
            upload = gh.upload

            def advance(path):
                upload(path)
                gh.main = "c"
            gh.upload = advance
            with self.subTest(before), self.assertRaisesRegex(ValueError, "main"):
                self.publish(gh, "3.1.0-edge.11", "b")
            self.assertEqual((gh.live(), gh.tag), ("3.1.0-edge.10", "a"))

    def test_digestless_equal_size_corruption_is_rejected_on_both_channels(self):
        gh = FakeGitHub("3.1.0-edge.10", "a")
        upload = gh.upload

        def corrupt(path):
            upload(path)
            if path.suffix == ".dmg":
                item = gh.assets[gh.next_id - 1]
                item["data"] = b"x" * item["size"]
                del item["digest"]
        gh.upload = corrupt
        with self.assertRaisesRegex(ValueError, "checksum"):
            self.publish(gh, "3.1.0-edge.11", "b")
        self.assertEqual((gh.live(), gh.tag), ("3.1.0-edge.10", "a"))
        for f in self.assets.iterdir():
            if f.suffix != ".dmg":
                upload(f)
        stable = dict(gh.release(), draft=True, tag_name="v3.1.0", prerelease=False)
        with self.assertRaisesRegex(ValueError, "checksum"):
            release.verify_upload(stable, self.assets, "v3.1.0", gh.download)

    def test_lost_switch_and_final_edit_replies_are_checked_by_id(self):
        gh = FakeGitHub("3.1.0-edge.10", "a")
        finish = gh.finish

        def lost_reply():
            raise subprocess.CalledProcessError(1, "reply lost")

        def edit(*args):
            finish(*args)
            lost_reply()
        gh.on_switch, gh.finish = lost_reply, edit
        self.publish(gh, "3.1.0-edge.11", "b")
        self.assertEqual((gh.live(), gh.tag, gh.draft), ("3.1.0-edge.11", "b", False))
        self.assertNotIn(None, gh.feeds)

    def test_interrupted_switch_leaves_prior_generation_intact_for_retry(self):
        gh = FakeGitHub("3.1.0-edge.10", "a")
        self.publish(gh, "3.1.0-edge.11", "b")
        before = gh.refs()
        with patch.object(gh, "switch", side_effect=subprocess.CalledProcessError(1, "push")):
            with self.assertRaises(ValueError):
                self.publish(gh, "3.1.0-edge.12", "c")
        self.assertEqual(gh.refs(), before)
        self.publish(gh, "3.1.0-edge.12", "c")
        self.assertNotIn(None, gh.feeds)
        self.assertIn("Vibe.Edit_3.1.0-edge.11.tar.gz", gh.names())
        self.assertEqual((gh.live(), gh.tag), ("3.1.0-edge.12", "c"))

    def test_replaced_asset_id_after_switch_cannot_report_success(self):
        gh = FakeGitHub("3.1.0-edge.10", "a")

        def replace():
            name = "latest-3.1.0-edge.11.json"
            gh.put(name, (self.assets / "latest.json").read_bytes())
        gh.on_switch = replace
        with self.assertRaises(ValueError):
            self.publish(gh, "3.1.0-edge.11", "b")
        self.assertEqual((gh.live(), gh.tag, gh.finished), ("3.1.0-edge.10", "a", None))

    def test_failed_final_edit_resumes_only_the_same_verified_draft(self):
        gh = FakeGitHub()
        version = "3.1.0-edge.12"
        with patch.object(gh, "finish", side_effect=subprocess.CalledProcessError(1, "edit")):
            with self.assertRaises((ValueError, subprocess.CalledProcessError)):
                self.publish(gh, version, "a")
        self.assertTrue(gh.draft)
        self.assertIsNone(gh.tip, "The public feed must not point to files on a private draft")
        ids = set(gh.assets)
        with self.assertRaises(ValueError):
            self.publish(gh, version, "b")
        self.publish(gh, version, "a")
        self.assertEqual(set(gh.assets), ids)
        self.assertEqual((gh.live(), gh.tag, gh.draft), (version, "a", False))
        with self.assertRaisesRegex(ValueError, "backward"):
            self.publish(gh, version, "a")

    def test_rollback_requires_a_prior_main_commit_and_a_fresh_generation(self):
        current, old = "b" * 40, "a" * 40
        ancestor = lambda sha, main: sha == old and main == current
        for revision in ["", "main", "-x", old[:7], current, "c" * 40]:
            with self.subTest(revision), self.assertRaises(ValueError):
                release.choose_revision(current, True, revision, ancestor)
        with self.assertRaises(ValueError):
            release.choose_revision(current, False, old, ancestor)
        selected = release.choose_revision(current, True, old, ancestor)
        self.assertEqual(selected, old)
        gh = FakeGitHub("3.1.0-edge.10", current)
        with self.assertRaisesRegex(ValueError, "backward"):
            self.publish(gh, "3.1.0-edge.10", selected, rollback=True)
        self.publish(gh, "3.1.0-edge.11", selected, rollback=True)
        self.assertEqual((gh.live(), gh.tag), ("3.1.0-edge.11", old))


    def test_generated_build_config_uses_the_atomic_feed_on_both_channels(self):
        with patch.object(release, "TAURI", self.assets):
            (self.assets / "runtime").mkdir()
            (self.assets / "runtime/package.json").write_text("{}")
            for version in ["3.2.0", "3.2.0-edge.20"]:
                release.configure(version, "example/editor")
                config = json.loads((self.assets / "target/ci.json").read_text())
                self.assertEqual(config["plugins"]["updater"]["endpoints"], [
                    "https://github.com/example/editor/releases/latest/download/latest.json",
                    "https://raw.githubusercontent.com/example/editor/refs/heads/desktop-edge-feed/latest.json",
                ])

    def test_committed_updater_config_names_the_same_feeds_as_signed_builds(self):
        committed = json.loads((release.TAURI / "tauri.updates.conf.json").read_text(encoding="utf-8"))
        with patch.object(release, "TAURI", self.assets):
            (self.assets / "runtime").mkdir()
            (self.assets / "runtime/package.json").write_text("{}")
            release.configure("3.2.0", "paytonbilodeau/vibe-edit")
            generated = json.loads((self.assets / "target/ci.json").read_text())
        self.assertEqual(committed["plugins"]["updater"]["endpoints"], generated["plugins"]["updater"]["endpoints"])

    def test_atomic_git_push_refuses_a_stale_lease_without_moving_either_ref(self):
        # Isolate all refs and credentials. This transport can only reach a local directory.
        env = {"PATH": os.environ["PATH"], "HOME": str(self.assets), "GIT_ALLOW_PROTOCOL": "file",
               "GIT_CONFIG_NOSYSTEM": "1"}
        with patch.dict(os.environ, env, clear=True), contextlib.chdir(self.assets):
            git = release.git
            git("init", "--bare", "-q", "remote")
            git("init", "-q", "local")
            with contextlib.chdir("local"):
                git("remote", "add", "origin", str(self.assets / "remote"))
                gh = release.GitHub("example/editor", "edge")
                first = gh.prepare_feed(None, b'{"version":"3.1.0-edge.1"}', {})
                second = gh.prepare_feed(first, b'{"version":"3.1.0-edge.2"}', {})
                third = gh.prepare_feed(second, b'{"version":"3.1.0-edge.3"}', {})
                git("push", "-q", "origin", f"{second}:refs/heads/main")
                self.assertTrue(gh.eligible(second, False))
                self.assertTrue(gh.eligible(first, True))
                self.assertFalse(gh.eligible(first, False))
                self.assertFalse(gh.eligible(third, True))
                self.assertEqual(release.choose_revision(second, True, first), first)
                gh.switch((None, None), (first, second))
                self.assertEqual(gh.refs(), (first, second))
                self.assertEqual(json.loads(gh.read_feed(second)[0])["version"], "3.1.0-edge.2")
                with self.assertRaises(subprocess.CalledProcessError):
                    gh.switch((first, first), (second, third))
                self.assertEqual(gh.refs(), (first, second))
                gh.switch((first, second), (second, third))
                self.assertEqual(gh.refs(), (second, third))

    def test_lost_upload_responses_are_reconciled_without_replacing_assets(self):
        gh = FakeGitHub("3.1.0-edge.10", "a")
        upload = gh.upload

        def lose_reply(path):
            upload(path)
            raise subprocess.CalledProcessError(1, "upload")
        gh.upload = lose_reply
        self.publish(gh, "3.1.0-edge.11", "b")
        self.assertEqual((gh.live(), gh.tag), ("3.1.0-edge.11", "b"))
        self.assertNotIn(None, gh.feeds)

    def test_invalid_live_manifest_cannot_be_treated_as_no_release(self):
        for payload in [b"truncated", b'{"version":"3.1.0-edge.10","platforms":{}}']:
            gh = FakeGitHub("3.1.0-edge.10", "a")
            gh.assets[gh.next_id - 1]["data"] = payload
            with self.subTest(payload), self.assertRaises(ValueError):
                self.publish(gh, "3.1.0-edge.11", "b")
            self.assertEqual((gh.tag, gh.tip, gh.finished), ("a", None, None))

    def test_obsolete_file_cleanup_loses_reply_without_replaying_a_publish(self):
        gh = FakeGitHub()
        self.publish(gh, "3.1.0-edge.10", "a")
        self.publish(gh, "3.1.0-edge.11", "b")
        delete = gh.delete

        def lose_reply(asset_id):
            delete(asset_id)
            raise subprocess.CalledProcessError(1, "delete")
        gh.delete = lose_reply
        self.publish(gh, "3.1.0-edge.12", "c")
        self.assertEqual((gh.live(), gh.tag), ("3.1.0-edge.12", "c"))
        self.assertIn("Vibe.Edit_3.1.0-edge.11.tar.gz", gh.names())
        self.assertNotIn("Vibe.Edit_3.1.0-edge.10.tar.gz", gh.names())

    def test_preparation_cannot_create_a_draft_on_failed_reads(self):
        gh = release.GitHub("example/editor", "edge")
        for failed in ["releases", "refs"]:
            with self.subTest(failed), patch.object(gh, "eligible", return_value=True), \
                    patch.object(gh, "releases", return_value=[]), patch.object(gh, "create") as create, \
                    patch.object(gh, failed, side_effect=subprocess.CalledProcessError(1, failed)):
                with self.assertRaises(subprocess.CalledProcessError):
                    release.prepare_release(gh, "3.1.0-edge.11", "b", None, False)
                create.assert_not_called()

    def test_legacy_draft_keeps_the_same_files_and_publishes_on_retry(self):
        version = "3.1.0-edge.11"
        gh = FakeGitHub(version, "b")
        gh.draft = True
        original = set(gh.assets)
        with self.assertRaises(ValueError):
            self.publish(gh, version, "c")
        self.publish(gh, version, "b")
        self.assertFalse(gh.draft)
        self.assertTrue(original.issubset(gh.assets))
        self.assertEqual((gh.live(), gh.tag), (version, "b"))

    def test_unavailable_tag_read_after_a_lost_push_reply_is_rechecked(self):
        gh = FakeGitHub("3.1.0-edge.10", "a")
        tag = gh.tag_sha

        def lost_reply():
            def unavailable():
                gh.tag_sha = tag
                raise subprocess.CalledProcessError(1, "read")
            gh.tag_sha = unavailable
            raise subprocess.CalledProcessError(1, "push")
        gh.on_switch = lost_reply
        self.publish(gh, "3.1.0-edge.11", "b")
        self.assertEqual((gh.live(), gh.tag), ("3.1.0-edge.11", "b"))
        self.assertNotIn(None, gh.feeds)

    def test_first_push_interrupted_after_publication_recovers_the_verified_build(self):
        gh = FakeGitHub()
        with patch.object(gh, "switch", side_effect=subprocess.CalledProcessError(1, "push")):
            with self.assertRaises(ValueError):
                self.publish(gh, "3.1.0-edge.12", "a")
        self.assertFalse(gh.draft)
        with self.assertRaisesRegex(ValueError, "backward"):
            self.publish(gh, "3.1.0-edge.11", "a")
        self.assertEqual((gh.live(), gh.tag), ("3.1.0-edge.12", "a"))

    def test_draft_retry_rejects_a_replaced_archive(self):
        gh = FakeGitHub()
        version = "3.1.0-edge.12"
        with patch.object(gh, "finish", side_effect=subprocess.CalledProcessError(1, "edit")):
            with self.assertRaises(ValueError):
                self.publish(gh, version, "a")
        archive = f"Vibe.Edit_{version}.tar.gz"
        gh.put(archive, (self.assets / archive).read_bytes())
        with self.assertRaises(ValueError):
            self.publish(gh, version, "a")
        self.assertTrue(gh.draft)

    def test_mismatched_public_tag_or_missing_feed_is_not_first_publication(self):
        for missing in ["tag", "feed"]:
            gh = FakeGitHub("3.1.0-edge.10", "a")
            self.publish(gh, "3.1.0-edge.11", "b")
            if missing == "tag":
                gh.tag = "a"
            else:
                gh.tip = None
            with self.subTest(missing), self.assertRaises(ValueError):
                self.publish(gh, "3.1.0-edge.12", "c")

    def test_failed_recovery_never_claims_the_old_feed_is_live(self):
        gh = FakeGitHub("3.1.0-edge.10", "a")
        download, switch = gh.download, gh.switch
        gh.download = lambda aid: b"damaged" if gh.tag == "b" else download(aid)

        def fail_restore(before, after):
            if after[0] == "a":
                raise subprocess.CalledProcessError(1, "restore")
            switch(before, after)
        gh.switch = fail_restore
        with self.assertRaisesRegex(ValueError, "did not switch"):
            self.publish(gh, "3.1.0-edge.11", "b")
        self.assertEqual((gh.live(), gh.tag, gh.finished), ("3.1.0-edge.11", "b", None))
        self.assertNotIn(None, gh.feeds)

    def test_lost_restore_reply_checks_the_previous_feed_and_tag(self):
        gh = FakeGitHub("3.1.0-edge.10", "a")
        download, switch = gh.download, gh.switch
        gh.download = lambda aid: b"damaged" if gh.tag == "b" else download(aid)

        def lose_restore_reply(before, after):
            switch(before, after)
            if after[0] == "a":
                raise subprocess.CalledProcessError(1, "restore")
        gh.switch = lose_restore_reply
        with self.assertRaisesRegex(ValueError, "previous feed is live again"):
            self.publish(gh, "3.1.0-edge.11", "b")
        self.assertEqual((gh.live(), gh.tag), ("3.1.0-edge.10", "a"))

    def test_tagged_release_checks_order_tag_and_final_edit(self):
        self.build("3.2.0")
        gh = FakeGitHub()
        gh.tag = "v3.2.0"
        gh.stable_sha = lambda: "a"
        gh.latest_id = lambda: 42
        info = gh.release
        gh.release = lambda: dict(info(), tag_name=gh.tag, prerelease=False)
        prior = {"tag_name": "v3.3.0", "draft": False, "prerelease": False}
        gh.releases = lambda: [prior, gh.release()]
        with self.assertRaisesRegex(ValueError, "already serves"):
            release.publish_stable(gh, "3.2.0", "a", self.assets)
        prior["tag_name"] = "v3.1.0"
        with self.assertRaisesRegex(ValueError, "tag"):
            release.publish_stable(gh, "3.2.0", "b", self.assets)
        self.assertFalse(gh.assets)

        def edit():
            raise subprocess.CalledProcessError(1, "edit")
        gh.publish_draft = edit
        with self.assertRaisesRegex(ValueError, "draft"):
            release.publish_stable(gh, "3.2.0", "a", self.assets)
        self.assertTrue(gh.draft)
        ids = set(gh.assets)

        def lost_reply():
            gh.draft = False
            edit()
        gh.publish_draft = lost_reply
        release.publish_stable(gh, "3.2.0", "a", self.assets)
        self.assertEqual(set(gh.assets), ids)
        self.assertFalse(gh.draft)
        with self.assertRaisesRegex(ValueError, "already serves"):
            release.publish_stable(gh, "3.2.0", "a", self.assets)


if __name__ == "__main__":
    unittest.main()
