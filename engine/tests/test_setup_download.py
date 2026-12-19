"""Exercise the real install path against a local archive server, with no system installs."""

import hashlib
import io
import json
import os
import tempfile
import threading
import unittest
import zipfile
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest.mock import patch

from engine import setup_tools as st


def archive(name, program):
    data = io.BytesIO()
    with zipfile.ZipFile(data, "w") as z:
        z.writestr(name, "#!/bin/sh\n" + program)
        z.writestr("../unexpected", "ignore")
    return data.getvalue()


@unittest.skipIf(os.name == "nt", "the fake executables use sh")
class DownloadTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.sx = st.System({"PATH": str(self.root), "VIBE_EDIT_APP_DATA": temp.name})
        self.sx.os = "macos"
        self.sx.arch = "arm64"
        self.sx.fresh = lambda: self.sx
        self.sx.home = temp.name
        self.pin = self.root / "toolchain.json"
        self.files = {
            "/ffmpeg": archive("ffmpeg", "echo 'ffmpeg version 9.0.2\n .. ass V->V\n .. subtitles V->V\n .. drawtext V->V'"),
            "/ffprobe": archive("ffprobe", "echo 'ffprobe version 9.0.2'"),
        }
        self.requests = []
        self.truncate = False
        self.ignore_range = False
        case = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                header = self.headers.get("Range")
                case.requests.append((self.path, header))
                if self.path not in case.files:
                    self.send_error(404)
                    return
                data = case.files[self.path]
                start = int(header[6:-1]) if header and not case.ignore_range else 0
                self.send_response(206 if start else 200)
                if start:
                    self.send_header("Content-Range", f"bytes {start}-{len(data)-1}/{len(data)}")
                self.send_header("Content-Length", str(len(data) - start))
                self.end_headers()
                self.wfile.write(data[:23] if case.truncate and len(case.requests) == 1 else data[start:])

            def log_message(self, *args):
                pass

        server = HTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.server_close)
        thread = threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        self.base = f"http://127.0.0.1:{server.server_port}"
        for mock in (patch.object(st, "_ffmpeg_candidates", return_value=[]),
                     patch.object(st, "FULL_FFMPEG_DIRS", ()), patch.object(st, "_progress"),
                     patch.dict(os.environ, {"no_proxy": "127.0.0.1"})):
            mock.start()
            self.addCleanup(mock.stop)

    def install(self, confirm=True, bad_hash=False, mirror=False):
        specs = [st.MediaArchive(self.base + name, len(data), hashlib.sha256(data).hexdigest())
                 for name, data in self.files.items()]
        if bad_hash:
            specs[1] = specs[1]._replace(sha256="0" * 64)
        if mirror:
            specs[0] = specs[0]._replace(url=self.base + "/missing", mirror=specs[0].url)
        with patch.dict(st.MEDIA_ARCHIVES, {("macos", "arm64"): specs}):
            return st.install("ffmpeg", confirm=confirm, sx=self.sx)

    def test_preview_then_install_and_keep_existing_pair(self):
        preview = self.install(False)
        self.assertTrue(preview["dryRun"])
        self.assertIn(self.base, " ".join(preview["notes"]))
        self.assertEqual(self.requests, [])
        self.assertEqual(list(self.root.iterdir()), [])
        result = self.install()
        self.assertTrue(result["ok"], result["message"])
        pair = json.loads(self.pin.read_text())
        self.assertEqual(st.verify_tool("ffprobe", self.sx)["path"], pair["ffprobe"])
        self.assertEqual(st.verify_tool("ffmpeg", self.sx)["path"], pair["ffmpeg"])
        self.assertFalse((self.root / "tools" / "unexpected").exists())
        self.assertTrue(self.install()["skipped"])
        self.assertEqual(len(self.requests), 2)

    def test_wrong_hash_does_not_pin_or_leave_files(self):
        result = self.install(bad_hash=True)
        self.assertFalse(result["ok"])
        self.assertIn("SHA-256", result["message"])
        self.assertFalse(self.pin.exists())
        self.assertEqual(list((self.root / "tools").iterdir()), [])

    def test_truncated_download_resumes(self):
        self.truncate = True
        self.assertTrue(self.install()["ok"])
        self.assertEqual(self.requests[1], ("/ffmpeg", "bytes=23-"))

    def test_range_ignored_restarts_instead_of_appending(self):
        self.truncate = self.ignore_range = True
        self.assertTrue(self.install()["ok"])
        self.assertEqual(self.requests[1], ("/ffmpeg", "bytes=23-"))

    def test_mirror_is_verified(self):
        self.assertTrue(self.install(mirror=True)["ok"])
        self.assertEqual(self.requests[:2], [("/missing", None), ("/ffmpeg", None)])

    def test_missing_filters_refused(self):
        self.files["/ffmpeg"] = archive("ffmpeg", "echo ' .. scale V->V'")
        result = self.install()
        self.assertFalse(result["ok"])
        self.assertIn("drawtext", result["message"])
        self.assertFalse(self.pin.exists())

    def test_broken_probe_preserves_prior_pin(self):
        self.pin.write_text("{}")
        self.files["/ffprobe"] = archive("ffprobe", "exit 1")
        result = self.install()
        self.assertFalse(result["ok"])
        self.assertIn("failed to run", result["message"])
        self.assertEqual(self.pin.read_text(), "{}")
