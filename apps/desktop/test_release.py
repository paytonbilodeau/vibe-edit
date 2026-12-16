"""Check both feeds and fail closed on a partial build, a bad signature or an upload problem."""
import base64
import hashlib
import json
import os
from pathlib import Path
import shutil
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
        assets = [{"name": p.name, "state": "uploaded", "size": p.stat().st_size} for p in self.assets.iterdir()]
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


if __name__ == "__main__":
    unittest.main()
