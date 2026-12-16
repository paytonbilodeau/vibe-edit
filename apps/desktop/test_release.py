"""Check both feeds and fail closed on a partial build or upload."""
import base64
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import release


class DesktopRelease(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.assets = Path(folder.name)
        self.version = "3.1.0-edge.12"
        config = json.loads((release.TAURI / "tauri.updates.conf.json").read_text())
        public = base64.b64decode(config["plugins"]["updater"]["pubkey"]).splitlines()[1]
        key_id = base64.b64decode(public)[2:10]
        # Only fixture metadata. The app verifies the cryptographic signature on download.
        payload = base64.b64encode(b"ED" + key_id + bytes(64))
        comment = f"trusted comment: timestamp:1\tversion:{self.version}".encode()
        sig = base64.b64encode(b"\n".join([b"untrusted comment: fixture", payload, comment, base64.b64encode(bytes(64))]))
        for _, _, suffix, platform in release.BUNDLES:
            name = f"Vibe.Edit_{self.version}{suffix}"
            (self.assets / name).write_bytes(b"bundle")
            if platform:
                (self.assets / (name + ".sig")).write_bytes(sig)

    def manifest(self, tag="edge"):
        return release.manifest(self.version, "example/editor", tag, "Release notes", self.assets)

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

    def test_missing_or_wrong_signature(self):
        sig = next(self.assets.glob("*.sig"))
        data = base64.b64decode(sig.read_bytes())
        sig.write_bytes(base64.b64encode(data.replace(b"edge.12", b"edge.10")))
        with self.assertRaisesRegex(ValueError, "wrong version"):
            self.manifest()
        sig.write_bytes(b"")
        with self.assertRaises(ValueError):
            self.manifest()
        sig.unlink()
        with self.assertRaises(FileNotFoundError):
            self.manifest()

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
