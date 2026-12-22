"""Sources lane: links, Drive/Dropbox, yt-dlp, Commons, web capture, narration, captions, Premiere XML,
chapters, size estimates and .3dl LUTs. Network is always a local server or a fake tool.
Run: python3 -m unittest engine.tests.test_sources -v"""

from __future__ import annotations

import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import textwrap
import threading
import time
import unittest
import xml.etree.ElementTree as ET
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable
from unittest import mock
from urllib.parse import parse_qs, urlparse

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
os.environ.setdefault("VIBE_EDIT_TRANSCRIBER", "none")

from engine import color_grade, deliver, lut_io, narration, sources  # noqa: E402
from engine.common import EngineError, ffmpeg, probe  # noqa: E402

HAVE_FFMPEG = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))
HAVE_NODE = bool(shutil.which("node"))
QUIET = mock.patch.multiple(sources, progress=lambda *a, **k: None, log=lambda *a, **k: None)


def make_clip(path: Path, seconds: float = 3.0, size: str = "160x90", rate: str = "30", stereo: bool = True) -> Path:
    ffmpeg(["-f", "lavfi", "-i", f"testsrc2=s={size}:r={rate}:d={seconds}",
            "-f", "lavfi", "-i", f"sine=frequency=440:sample_rate=48000:d={seconds}",
            "-map", "0:v", "-map", "1:a", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
            "-ac", "2" if stereo else "1", "-shortest", str(path)])
    return path


def make_png(path: Path, size: str = "64x32", color: str = "red") -> Path:
    ffmpeg(["-f", "lavfi", "-i", f"color=c={color}:s={size}", "-frames:v", "1", str(path)])
    return path


class Server:
    """A local HTTP server. routes maps a path to fn(handler) -> None."""

    def __init__(self, routes: dict[str, Callable[[BaseHTTPRequestHandler], None]]):
        self.routes = routes
        self.requests: list[dict[str, Any]] = []
        outer = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a: Any) -> None:  # quiet
                pass

            def do_GET(self) -> None:  # noqa: N802
                u = urlparse(self.path)
                outer.requests.append({"path": u.path, "query": parse_qs(u.query), "headers": dict(self.headers)})
                fn = outer.routes.get(u.path)
                if fn is None:
                    self.send_error(404)
                    return
                try:
                    fn(self)
                except (BrokenPipeError, ConnectionResetError):
                    pass

            do_POST = do_GET  # noqa: N815

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.httpd.daemon_threads = True
        self.httpd.block_on_close = False  # a streaming handler may still be running at teardown
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()


def send(h: BaseHTTPRequestHandler, body: bytes, ctype: str = "application/octet-stream", code: int = 200,
         headers: dict[str, str] | None = None) -> None:
    h.send_response(code)
    h.send_header("Content-Type", ctype)
    h.send_header("Content-Length", str(len(body)))
    for k, v in (headers or {}).items():
        h.send_header(k, v)
    h.end_headers()
    h.wfile.write(body)


# --------------------------------------------------------------------------- links

class LinkTests(unittest.TestCase):
    def test_classify(self) -> None:
        c = sources.classify_url
        self.assertEqual(c("https://example.com/a/b.mp4")["via"], "direct")
        d = c("https://drive.google.com/file/d/1AbCdEfGhIjKlMnOp/view?usp=sharing")
        self.assertEqual(d["via"], "drive")
        self.assertEqual(d["url"], "https://drive.usercontent.google.com/download?id=1AbCdEfGhIjKlMnOp&export=download")
        self.assertEqual(c("https://drive.google.com/open?id=1AbCdEfGhIjKlMnOp")["fileId"], "1AbCdEfGhIjKlMnOp")
        self.assertEqual(c("https://drive.google.com/uc?id=1AbCdEfGhIjKlMnOp&export=download")["via"], "drive")
        x = c("https://www.dropbox.com/scl/fi/abc/clip.mov?rlkey=k&dl=0")
        self.assertEqual(x["via"], "dropbox")
        self.assertIn("dl=1", x["url"])
        self.assertNotIn("dl=0", x["url"])
        self.assertIn("rlkey=k", x["url"])
        self.assertEqual(c("https://www.youtube.com/watch?v=abc")["via"], "page")
        self.assertEqual(c("https://youtu.be/abc")["via"], "page")
        self.assertEqual(c("https://archive.org/download/x/file.mp4")["via"], "direct")
        for bad in ("ftp://example.com/a.mp4", "https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOp",
                    "https://docs.google.com/document/d/1AbCdEfGhIjKlMnOp/edit", "https://www.dropbox.com/sh/abc/xyz",
                    "https://www.dropbox.com/scl/fo/abc/xyz", "https://drive.google.com/file/d/short/view"):
            with self.subTest(bad=bad), self.assertRaises(EngineError):
                c(bad)

    def test_drive_confirm_page(self) -> None:
        page = """<html><body><form id="download-form" action="https://drive.usercontent.google.com/download" method="get">
            <input type="hidden" name="id" value="1AbCdEfGhIjKlMnOp"><input type="hidden" name="export" value="download">
            <input type="hidden" name="confirm" value="t"><input type="hidden" name="uuid" value="u-1">
            <input type="submit" value="Download anyway"></form></body></html>"""
        nxt = sources.drive_confirm_url(page, "https://drive.usercontent.google.com/download?id=1AbCdEfGhIjKlMnOp")
        q = parse_qs(urlparse(nxt).query)
        self.assertEqual(q["confirm"], ["t"])
        self.assertEqual(q["uuid"], ["u-1"])
        self.assertEqual(q["id"], ["1AbCdEfGhIjKlMnOp"])
        old = '<a id="uc-download-link" href="/uc?export=download&amp;confirm=AbC1&amp;id=1AbCdEfGhIjKlMnOp">Download</a>'
        self.assertEqual(sources.drive_confirm_url(old, "https://drive.google.com/uc?id=1"),
                         "https://drive.google.com/uc?export=download&confirm=AbC1&id=1AbCdEfGhIjKlMnOp")
        self.assertIsNone(sources.drive_confirm_url("<html><p>Sign in</p></html>", "https://drive.google.com/x"))
        self.assertIn("private", sources._drive_page_error("Sign in at accounts.google.com to request access"))
        self.assertIn("too often", sources._drive_page_error("Too many users have viewed or downloaded this file"))

    def test_names_times_titles(self) -> None:
        hdr = {"Content-Disposition": "attachment; filename*=UTF-8''Caf%C3%A9%20take%202.mp4"}
        self.assertEqual(sources._filename_from_headers(hdr), "Café take 2.mp4")
        self.assertEqual(sources.safe_name('a/b:c*?"<>|.mp4'), "b_c_.mp4")
        self.assertEqual(sources.parse_time("1:02:03.5"), 3723.5)
        self.assertEqual(sources.parse_time("90"), 90.0)
        with self.assertRaises(EngineError):
            sources.parse_time("1:2:3:4")
        self.assertEqual(sources.commons_title("https://commons.wikimedia.org/wiki/File:Harbor_at_night.jpg"),
                         "File:Harbor at night.jpg")
        self.assertEqual(sources.commons_title(
            "https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Harbor.jpg/640px-Harbor.jpg"), "File:Harbor.jpg")
        self.assertEqual(sources.commons_title("Image:Harbor.jpg"), "File:Harbor.jpg")
        self.assertEqual(sources.commons_title("Harbor.jpg"), "File:Harbor.jpg")


# --------------------------------------------------------------------------- downloads

@unittest.skipUnless(HAVE_FFMPEG, "ffmpeg required")
class DownloadTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.tmp = Path(tempfile.mkdtemp(prefix="vibe-src-test-"))
        cls.clip = make_clip(cls.tmp / "clip.mp4")
        cls.png = make_png(cls.tmp / "still.png")
        data = cls.clip.read_bytes()
        state = {"slow_stopped": threading.Event()}
        cls.state = state

        def slow(h: BaseHTTPRequestHandler) -> None:
            h.send_response(200)
            h.send_header("Content-Type", "video/mp4")
            h.send_header("Content-Length", str(200 * 1024 * 1024))
            h.end_headers()
            h.wfile.write(data[:65536])
            try:
                for _ in range(500):
                    h.wfile.write(b"\0" * 65536)
                    time.sleep(0.02)
            except (BrokenPipeError, ConnectionResetError):
                state["slow_stopped"].set()

        def confirm_page(h: BaseHTTPRequestHandler) -> None:
            body = (f'<!DOCTYPE html><html><form id="download-form" action="/real" method="get">'
                    f'<input type="hidden" name="id" value="xyz"><input type="hidden" name="confirm" value="t">'
                    f'</form></html>').encode()
            send(h, body, "text/html; charset=utf-8", headers={"Set-Cookie": "NID=1; Path=/"})

        def real(h: BaseHTTPRequestHandler) -> None:
            q = parse_qs(urlparse(h.path).query)
            if q.get("confirm") != ["t"]:
                send(h, b"<html>no</html>", "text/html")
                return
            send(h, data, "application/octet-stream", headers={"Content-Disposition": 'attachment; filename="Drive Take.mp4"'})

        cls.server = Server({
            "/clip.mp4": lambda h: send(h, data, "video/mp4"),
            "/dl": lambda h: send(h, data, "application/octet-stream",
                                   headers={"Content-Disposition": 'attachment; filename="My Clip.mp4"'}),
            "/still": lambda h: send(h, cls.png.read_bytes(), "image/png"),
            "/page.html": lambda h: send(h, b"<!DOCTYPE html><html><body>hello</body></html>", "text/html"),
            "/junk.mp4": lambda h: send(h, os.urandom(4096), "video/mp4"),
            "/confirm": confirm_page,
            "/real": real,
            "/slow.mp4": slow,
        })

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.close()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def setUp(self) -> None:
        self.out = Path(tempfile.mkdtemp(dir=self.tmp))
        self.env = mock.patch.dict(os.environ, {"VIBE_YTDLP": str(self.tmp / "no-such-yt-dlp")})
        self.env.start()

    def tearDown(self) -> None:
        self.env.stop()

    def dl(self, path: str, **kw: Any) -> dict[str, Any]:
        with QUIET:
            return sources.download(self.server.url + path, self.out, report=lambda *a: None, **kw)

    def test_direct_file(self) -> None:
        res = self.dl("/clip.mp4")
        self.assertEqual(res["kind"], "video")
        self.assertEqual(res["via"], "direct")
        self.assertEqual(res["bytes"], self.clip.stat().st_size)
        self.assertAlmostEqual(res["durationSec"], 3.0, delta=0.15)
        self.assertTrue(Path(res["path"]).is_file())
        self.assertFalse(res["needsReview"])
        self.assertEqual(self.server.requests[-1]["headers"].get("User-Agent"), sources.USER_AGENT)
        self.assertIn("github.com", sources.USER_AGENT)
        self.assertEqual(sorted(p.name for p in self.out.iterdir()), ["clip.mp4"], "no partial file left")

    def test_content_disposition_and_image(self) -> None:
        self.assertEqual(Path(self.dl("/dl")["path"]).name, "My Clip.mp4")
        img = self.dl("/still")
        self.assertEqual(img["kind"], "image")
        self.assertTrue(img["path"].endswith(".png"), "extension from the file signature")
        with self.assertRaises(EngineError):
            self.dl("/still", allowed={"video", "audio"})

    def test_limits_and_bad_content(self) -> None:
        with self.assertRaisesRegex(EngineError, "limit"):
            self.dl("/clip.mp4", max_bytes=1000)
        with self.assertRaisesRegex(EngineError, "web page"):
            self.dl("/page.html")
        with self.assertRaises(EngineError):
            self.dl("/junk.mp4")
        with self.assertRaisesRegex(EngineError, "404"):
            self.dl("/missing.mp4")
        self.assertEqual([p.name for p in self.out.iterdir() if not p.name.startswith(".")], [])
        self.assertEqual([p.name for p in self.out.iterdir()], [], "partial files are removed")

    def test_drive_style_confirm_flow(self) -> None:
        res = self.dl("/confirm")
        self.assertEqual(Path(res["path"]).name, "Drive Take.mp4")
        self.assertIn("/real?", res["resolvedUrl"])
        self.assertTrue(any(r["path"] == "/real" and r["query"].get("confirm") == ["t"] for r in self.server.requests))

    def test_cancel_with_sigterm_cleans_up(self) -> None:
        out = Path(tempfile.mkdtemp(dir=self.tmp))
        proc = subprocess.Popen([sys.executable, "-m", "engine.sources", "import-url", self.server.url + "/slow.mp4",
                                 "--out-dir", str(out)], cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                env={**os.environ, "PYTHONPATH": str(ROOT)})
        deadline = time.time() + 10
        while time.time() < deadline and not any(out.iterdir()):
            time.sleep(0.05)
        time.sleep(0.3)
        proc.send_signal(signal.SIGTERM)
        proc.wait(timeout=10)
        self.assertNotEqual(proc.returncode, 0)
        self.assertEqual(list(out.iterdir()), [], "the partial download is removed on cancel")


# --------------------------------------------------------------------------- yt-dlp (fake)

FAKE_YTDLP = r'''
import json, os, shutil, sys
args = sys.argv[1:]
log = os.environ["FAKE_YTDLP_LOG"]
with open(log, "a") as fh:
    fh.write(json.dumps(args) + "\n")
url = args[-1]
if "unavailable" in url:
    print("ERROR: [generic] Video unavailable", flush=True)
    sys.exit(1)
tmpl = args[args.index("-o") + 1]
dest = tmpl.replace("%(title).80B", "Demo Talk").replace("%(id)s", "abc123").replace("%(ext)s", "mp4")
if "sectionfail" in url and "--download-sections" in args:
    open(dest, "wb").write(b"partial")
    print("ERROR: ffmpeg exited with code 251", flush=True)
    sys.exit(1)
for pct in ("10.0%", "55.5%", "100.0%"):
    print("VIBE_PROGRESS " + pct, flush=True)
shutil.copy(os.environ["FAKE_YTDLP_SRC"], dest)
print("VIBE_FILE " + dest)
print("VIBE_TITLE Demo Talk")
print("VIBE_UPLOADER Someone")
print("VIBE_PAGE " + url)
print("VIBE_LICENSE NA")
print("VIBE_DURATION 3.0")
'''


@unittest.skipUnless(HAVE_FFMPEG, "ffmpeg required")
class YtdlpTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.tmp = Path(tempfile.mkdtemp(prefix="vibe-ytdlp-test-"))
        cls.clip = make_clip(cls.tmp / "src.mp4")
        cls.fake = cls.tmp / "yt-dlp"
        cls.fake.write_text(f"#!{sys.executable}\n" + FAKE_YTDLP)
        cls.fake.chmod(0o755)

    @classmethod
    def tearDownClass(cls) -> None:
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def setUp(self) -> None:
        self.log = self.tmp / f"log-{self.id().rsplit('.', 1)[-1]}.jsonl"
        self.out = Path(tempfile.mkdtemp(dir=self.tmp))
        self.env = mock.patch.dict(os.environ, {"VIBE_YTDLP": str(self.fake), "FAKE_YTDLP_LOG": str(self.log),
                                                "FAKE_YTDLP_SRC": str(self.clip)})
        self.env.start()

    def tearDown(self) -> None:
        self.env.stop()

    def args(self) -> list[str]:
        return json.loads(self.log.read_text().splitlines()[-1])

    def test_page_import(self) -> None:
        with QUIET:
            res = sources.download("https://www.youtube.com/watch?v=abc123", self.out, report=lambda *a: None)
        self.assertEqual(res["via"], "page")
        self.assertEqual(res["title"], "Demo Talk")
        self.assertTrue(res["needsReview"])
        self.assertIn("rights", res["rightsNote"])
        self.assertIsNone(res["license"], "NA is dropped")
        self.assertEqual(Path(res["path"]).name, "Demo Talk [abc123].mp4")
        a = self.args()
        self.assertIn("--no-playlist", a)
        self.assertIn("--max-filesize", a)

    def test_clip_sections_and_warning(self) -> None:
        with QUIET:
            res = sources.fetch_clip("https://vimeo.com/123", 61, 63.5, self.out)
        a = self.args()
        self.assertEqual(a[a.index("--download-sections") + 1], "*61.000-63.500")
        self.assertIn("--force-keyframes-at-cuts", a)
        self.assertEqual(res["startSec"], 61)
        self.assertTrue(res["needsReview"])
        self.assertNotIn("warning", res, "3 s file for a 2.5 s request is within tolerance")
        with QUIET:
            res = sources.fetch_clip("https://vimeo.com/123", 0, 20, self.out)
        self.assertIn("warning", res)
        with self.assertRaises(EngineError):
            sources.fetch_clip("https://vimeo.com/123", 5, 4, self.out)
        with self.assertRaises(EngineError):
            sources.fetch_clip("https://vimeo.com/123", 0, 3600, self.out)

    def test_clip_falls_back_to_local_trim(self) -> None:
        with QUIET:
            res = sources.fetch_clip("https://vimeo.com/sectionfail", 0.5, 2.0, self.out)
        self.assertTrue(res["trimmedLocally"])
        self.assertAlmostEqual(res["durationSec"], 1.5, delta=0.15)
        self.assertTrue(res["needsReview"])
        self.assertEqual(res["sourceUrl"], "https://vimeo.com/sectionfail")
        self.assertNotIn("warning", res)
        self.assertEqual([p.name for p in self.out.iterdir()], [Path(res["path"]).name],
                         "the partial section file and the full download are removed")
        a = self.args()
        self.assertNotIn("--download-sections", a, "the second call downloads the whole video")
        with QUIET, self.assertRaisesRegex(EngineError, "starts at 9.0 s"):
            sources.fetch_clip("https://vimeo.com/sectionfail", 9, 10, self.out)

    def test_failure_message(self) -> None:
        with QUIET, self.assertRaisesRegex(EngineError, "Video unavailable"):
            sources.ytdlp_download("https://vimeo.com/unavailable", self.out, report=lambda *a: None)

    def test_missing_ytdlp(self) -> None:
        with mock.patch.dict(os.environ, {"VIBE_YTDLP": str(self.tmp / "nope")}), QUIET, \
                self.assertRaisesRegex(EngineError, "yt-dlp is not installed"):
            sources.ytdlp_download("https://vimeo.com/1", self.out, report=lambda *a: None)


# --------------------------------------------------------------------------- Wikimedia Commons (mocked API)

def _commons_page(title: str, index: int, url: str, thumb: str, license_name: str = "CC BY-SA 4.0",
                  mime: str = "image/png", width: int = 64) -> dict[str, Any]:
    return {"title": title, "index": index, "imageinfo": [{
        "url": url, "descriptionurl": f"https://commons.wikimedia.org/wiki/{title.replace(' ', '_')}",
        "thumburl": thumb, "thumbwidth": 32, "thumbheight": 16, "width": width, "height": 32, "size": 1234, "mime": mime,
        "extmetadata": {
            "LicenseShortName": {"value": license_name},
            "Artist": {"value": '<a href="//commons.wikimedia.org/wiki/User:Ann">Ann Example</a>'},
            "AttributionRequired": {"value": "true"},
            "ObjectName": {"value": title.split(":", 1)[1].rsplit(".", 1)[0]},
            "LicenseUrl": {"value": "https://creativecommons.org/licenses/by-sa/4.0"},
            "ImageDescription": {"value": "<p>A <b>harbor</b> at night</p>"},
        }}]}


@unittest.skipUnless(HAVE_FFMPEG, "ffmpeg required")
class CommonsTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.tmp = Path(tempfile.mkdtemp(prefix="vibe-commons-test-"))
        png = make_png(cls.tmp / "h.png").read_bytes()

        cls.busy = 0

        def api(h: BaseHTTPRequestHandler) -> None:
            q = parse_qs(urlparse(h.path).query)
            base = cls.server.url
            if cls.busy > 0:
                cls.busy -= 1
                send(h, json.dumps({"error": {"code": "search-error", "info": "Search is currently too busy. "
                                              "Please try again later."}}).encode(), "application/json")
                return
            if "generator" in q:
                pages = [_commons_page("File:Second.png", 2, f"{base}/img/Second.png", f"{base}/img/thumb.png"),
                         _commons_page("File:Harbor.png", 1, f"{base}/img/Harbor.png", f"{base}/img/thumb.png"),
                         {"title": "File:NoInfo.png", "index": 3}]
                data = {"query": {"pages": pages}}
            elif q.get("titles") == ["File:Missing.png"]:
                data = {"query": {"pages": [{"title": "File:Missing.png", "missing": True}]}}
            elif q.get("titles") == ["File:Logo.svg"]:
                data = {"query": {"pages": [_commons_page("File:Logo.svg", 1, f"{base}/img/Logo.svg",
                                                          f"{base}/img/thumb.png", "Public domain", "image/svg+xml")]}}
            else:
                data = {"query": {"pages": [_commons_page("File:Harbor.png", 1, f"{base}/img/Harbor.png",
                                                          f"{base}/img/thumb.png", "All rights reserved")]}}
            send(h, json.dumps(data).encode(), "application/json")

        cls.server = Server({"/w/api.php": api, "/img/Harbor.png": lambda h: send(h, png, "image/png"),
                             "/img/thumb.png": lambda h: send(h, png, "image/png"),
                             "/img/Logo.svg": lambda h: send(h, b"<svg/>", "image/svg+xml")})
        cls.env = mock.patch.dict(os.environ, {"VIBE_COMMONS_API": cls.server.url + "/w/api.php",
                                               "VIBE_COMMONS_RETRY_SEC": "0.01"})
        cls.env.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.env.stop()
        cls.server.close()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_search(self) -> None:
        res = sources.commons_search("harbor at night", limit=5)
        self.assertEqual([r["title"] for r in res["results"]], ["File:Harbor.png", "File:Second.png"])
        first = res["results"][0]
        self.assertEqual(first["license"], "CC BY-SA 4.0")
        self.assertEqual(first["artist"], "Ann Example")
        self.assertTrue(first["attributionRequired"])
        self.assertTrue(first["freeLicense"])
        self.assertEqual(first["description"], "A harbor at night")
        self.assertIn("Ann Example", first["attribution"])
        self.assertIn("via Wikimedia Commons", first["attribution"])
        q = self.server.requests[-1]["query"]
        self.assertEqual(q["gsrsearch"], ["harbor at night filetype:bitmap"])
        self.assertEqual(q["gsrnamespace"], ["6"])
        self.assertEqual(self.server.requests[-1]["headers"]["User-Agent"], sources.USER_AGENT)
        sources.commons_search("logo", kind="any")
        self.assertEqual(self.server.requests[-1]["query"]["gsrsearch"], ["logo"])

    def test_busy_search_retries(self) -> None:
        type(self).busy = 2
        res = sources.commons_search("harbor at night", limit=5)
        self.assertEqual(len(res["results"]), 2, "two busy answers, then results")
        type(self).busy = 5
        with self.assertRaisesRegex(EngineError, "too busy"):
            sources.commons_search("harbor at night", limit=5)
        type(self).busy = 0

    def test_busy_search_uses_licensed_filename_matches_only(self) -> None:
        busy = {"error": {"code": "cirrussearch-too-busy-error", "info": "Search is currently too busy."}}
        pages = [_commons_page("File:" + name, i, "https://example.org/image", "https://example.org/thumb")
                 for i, name in enumerate(("Harbor_at_night.png", "Harbor in daylight.png", "Harbor at night.pdf"))]
        pages[-1]["imageinfo"][0]["mime"] = "application/pdf"
        with mock.patch.object(sources, "get_json", side_effect=[busy] * 3 + [{"query": {"pages": pages}}]) as fetch:
            reply = sources.commons_search("harbor at night", limit=3)
        self.assertEqual(reply["searchMode"], "filename")
        self.assertEqual(reply["count"], 1)
        self.assertEqual(reply["results"][0]["title"], "File:Harbor_at_night.png")
        self.assertIn("Ann Example", reply["results"][0]["attribution"])
        self.assertEqual(reply["results"][0]["license"], "CC BY-SA 4.0")
        self.assertEqual(fetch.call_count, 4)
        endpoint, params = fetch.call_args.args
        self.assertEqual(endpoint, fetch.call_args_list[0].args[0])
        self.assertEqual(params["gaiprefix"], "Harbor at night")
        self.assertEqual(params["gailimit"], "3")
        self.assertFalse(any(k.startswith("gsr") for k in params))

    def test_search_never_falls_back_for_permission_or_lag_errors(self) -> None:
        for code, calls in (("permissiondenied", 1), ("maxlag", 3)):
            with mock.patch.object(sources, "get_json", return_value={"error": {"code": code, "info": code}}) as fetch:
                with self.assertRaisesRegex(EngineError, code):
                    sources.commons_search("harbor at night")
                self.assertEqual(fetch.call_count, calls)

    def test_download_with_attribution(self) -> None:
        out = Path(tempfile.mkdtemp(dir=self.tmp))
        with QUIET:
            res = sources.commons_download("https://commons.wikimedia.org/wiki/File:Harbor.png", out, max_width=3840)
        self.assertTrue(Path(res["path"]).is_file())
        side = Path(res["attributionPath"]).read_text()
        self.assertIn("All rights reserved", side)
        self.assertTrue(res["needsReview"], "a non-free license needs review")
        self.assertEqual(res["fileUrl"], self.server.url + "/img/Harbor.png")
        with QUIET:
            svg = sources.commons_download("File:Logo.svg", out)
        self.assertEqual(svg["fileUrl"], self.server.url + "/img/thumb.png", "SVG files download as a PNG render")
        self.assertFalse(svg["needsReview"])
        with QUIET, self.assertRaisesRegex(EngineError, "not found"):
            sources.commons_download("File:Missing.png", out)


# --------------------------------------------------------------------------- web capture (fake Playwright module)

FAKE_PLAYWRIGHT = r'''
const fs = require('fs');
const log = (o) => fs.appendFileSync(process.env.FAKE_PW_LOG, JSON.stringify(o) + '\n');
exports.chromium = {
  launch: async (opts) => ({
    newContext: async (ctx) => {
      log({ ctx });
      let current = 'about:blank';
      const shot = async (o) => { log({ shot: o }); fs.copyFileSync(process.env.FAKE_PW_PNG, o.path); };
      return { newPage: async () => ({
        goto: async (u) => { current = u; return { status: () => 200 }; },
        url: () => current,
        waitForTimeout: async () => {},
        title: async () => 'Fake Page Title',
        screenshot: shot,
        locator: (sel) => ({ first: () => ({ waitFor: async () => log({ selector: sel }), screenshot: shot }) }),
      }) };
    },
    close: async () => {},
  }),
};
'''


@unittest.skipUnless(HAVE_FFMPEG and HAVE_NODE, "ffmpeg and node required")
class WebCaptureTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="vibe-capture-test-"))
        pw = self.tmp / "fake-playwright"
        pw.mkdir()
        (pw / "package.json").write_text(json.dumps({"name": "playwright-core", "version": "0.0.0", "main": "index.js"}))
        (pw / "index.js").write_text(FAKE_PLAYWRIGHT)
        self.log = self.tmp / "pw.jsonl"
        self.env = mock.patch.dict(os.environ, {"VIBE_PLAYWRIGHT_DIR": str(pw), "FAKE_PW_LOG": str(self.log),
                                                "FAKE_PW_PNG": str(make_png(self.tmp / "shot.png", "400x300"))})
        self.env.start()

    def tearDown(self) -> None:
        self.env.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def entries(self) -> list[dict[str, Any]]:
        return [json.loads(x) for x in self.log.read_text().splitlines()]

    def test_capture_and_metadata(self) -> None:
        out = self.tmp / "cap.png"
        with QUIET:
            res = sources.capture_web("https://example.org/page", out, width=1920, height=1080, scale=2, full_page=True)
        self.assertEqual((res["width"], res["height"]), (400, 300))
        self.assertEqual(res["title"], "Fake Page Title")
        meta = json.loads(Path(res["metadataPath"]).read_text())
        self.assertEqual(meta["url"], "https://example.org/page")
        self.assertTrue(meta["capturedAt"])
        self.assertEqual(meta["deviceScale"], 2)
        log = self.entries()
        self.assertEqual(log[0]["ctx"], {"viewport": {"width": 1920, "height": 1080}, "deviceScaleFactor": 2})
        self.assertTrue(log[1]["shot"]["fullPage"])

    def test_selector(self) -> None:
        with QUIET:
            sources.capture_web("https://example.org", self.tmp / "el.png", selector="#chart")
        self.assertIn({"selector": "#chart"}, self.entries())

    def test_limits(self) -> None:
        for kw in ({"width": 3840, "scale": 4}, {"width": 100}, {"scale": 9}, {"height": 1080, "scale": 4.5}):
            with self.subTest(kw=kw), self.assertRaises(EngineError):
                sources.capture_web("https://example.org", self.tmp / "x.png", **kw)
        with self.assertRaises(EngineError):
            sources.capture_web("javascript:alert(1)", self.tmp / "x.png")
        # 8K exactly is allowed: 3840 x 2160 at scale 2.
        with QUIET:
            sources.capture_web("https://example.org", self.tmp / "8k.png", width=3840, height=2160, scale=2)


# --------------------------------------------------------------------------- narration

FAKE_SAY = r'''
import json, os, subprocess, sys
args = sys.argv[1:]
with open(os.environ["FAKE_SAY_LOG"], "a") as fh:
    fh.write(json.dumps(args) + "\n")
if args[:2] == ["-v", "?"]:
    print("Albert              en_US    # Hello! My name is Albert.")
    print("Eddy (English (UK)) en_GB    # Hello! My name is Eddy.")
    print("Majed ar_001    # Arabic sample")
    sys.exit(0)
out = args[args.index("-o") + 1]
words = len(open(args[args.index("-f") + 1]).read().split())
subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", f"sine=frequency=220:sample_rate=22050:d={max(0.5, words * 0.3)}",
                out], check=True)
'''


@unittest.skipUnless(HAVE_FFMPEG, "ffmpeg required")
class NarrationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="vibe-narr-test-"))
        fake = self.tmp / "say"
        fake.write_text(f"#!{sys.executable}\n" + FAKE_SAY)
        fake.chmod(0o755)
        self.log = self.tmp / "say.jsonl"
        env = {"VIBE_SAY": str(fake), "FAKE_SAY_LOG": str(self.log), "VIBE_ESPEAK_NG": str(self.tmp / "none"),
               "VIBE_ESPEAK": str(self.tmp / "none"), "VIBE_PIPER": str(self.tmp / "none"),
               "VIBE_POWERSHELL": str(self.tmp / "none")}
        self.env = mock.patch.dict(os.environ, env)
        self.env.start()
        os.environ.pop("ELEVENLABS_API_KEY", None)
        self.quiet = mock.patch.multiple(narration, progress=lambda *a, **k: None)
        self.quiet.start()

    def tearDown(self) -> None:
        self.quiet.stop()
        self.env.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_parsers(self) -> None:
        say = narration.parse_say_voices("Albert              en_US    # Hello! My name is Albert.\n"
                                         "Eddy (English (UK)) en_GB    # Hello! My name is Eddy.\n"
                                         "Majed ar_001    # sample\nnot a voice line\n")
        self.assertEqual([v["name"] for v in say], ["Albert", "Eddy (English (UK))", "Majed"])
        self.assertEqual(say[1]["language"], "en-GB")
        esp = narration.parse_espeak_voices("Pty Language       Age/Gender VoiceName          File          Other Languages\n"
                                            " 5  en-gb           --/M      English_(Great_Britain) gmw/en\n"
                                            " 2  es              --/F      Spanish_(Spain)    roa/es\n")
        self.assertEqual([(v["id"], v["gender"]) for v in esp], [("en-gb", "male"), ("es", "female")])
        sapi = narration.parse_sapi_voices("Microsoft David Desktop|en-US|Male\nMicrosoft Zira Desktop|en-US|Female\n")
        self.assertEqual(sapi[1], {"id": "Microsoft Zira Desktop", "name": "Microsoft Zira Desktop", "language": "en-US",
                                   "engine": "sapi", "gender": "female"})

    def test_rates_and_script_cleanup(self) -> None:
        self.assertEqual(narration._rate("say", 180), "180")
        self.assertEqual(narration._rate("piper", 170), "1.000")
        self.assertEqual(narration._rate("sapi", 330), "10")
        self.assertEqual(narration._rate("elevenlabs", 400), "1.20")
        with self.assertRaises(EngineError):
            narration._rate("say", 20)
        md = "# Title\n\n- First **point** with [a link](https://x.y)\n[music swells]\nLast line.\n"
        self.assertEqual(narration.clean_script(md, markdown=True), "Title\n\nFirst point with a link\n\nLast line.")

    def test_powershell_override_is_final(self) -> None:
        # A pwsh on PATH (as on Linux CI runners) must not stand in for a VIBE_POWERSHELL that points nowhere.
        bindir = self.tmp / "bin"
        bindir.mkdir()
        pwsh = bindir / "pwsh"
        pwsh.write_text("#!/bin/sh\nexit 0\n")
        pwsh.chmod(0o755)
        with mock.patch.dict(os.environ, {"PATH": f"{bindir}{os.pathsep}{os.environ.get('PATH', '')}"}):
            self.assertIsNone(narration.powershell_bin())
            self.assertNotIn("sapi", narration.available_engines())
            os.environ.pop("VIBE_POWERSHELL")
            with mock.patch.object(narration.sys, "platform", "linux"):
                self.assertIsNone(narration.powershell_bin())

    def test_voices_local_only_without_key(self) -> None:
        res = narration.list_voices(include_cloud=True)
        self.assertEqual(res["engines"], ["say"])
        self.assertEqual(len(res["voices"]), 3)
        self.assertFalse(res["cloud"]["elevenlabs"]["configured"])
        self.assertFalse(any(v.get("cloud") for v in res["voices"]))

    def test_generate_with_say(self) -> None:
        out = self.tmp / "n.wav"
        res = narration.generate("One two three four five six.", out, voice="Albert", rate=190)
        info = probe(out)
        self.assertEqual(info.get("sampleRate"), 48000)
        self.assertEqual(info.get("channels"), 1)
        self.assertGreater(res["durationSec"], 1.0)
        self.assertEqual(res["engine"], "say")
        self.assertFalse(res["cloud"])
        args = json.loads(self.log.read_text().splitlines()[-1])
        self.assertEqual(args[args.index("-v") + 1], "Albert")
        self.assertEqual(args[args.index("-r") + 1], "190")
        with self.assertRaises(EngineError):
            narration.generate("   ", out)
        with self.assertRaisesRegex(EngineError, "ELEVENLABS_API_KEY"):
            narration.generate("hello", out, engine="elevenlabs", voice="v1")

    def test_elevenlabs_bring_your_own_key(self) -> None:
        wav = self.tmp / "tone.wav"
        ffmpeg(["-f", "lavfi", "-i", "sine=frequency=300:sample_rate=44100:d=1", str(wav)])
        seen: list[dict[str, Any]] = []

        def tts(h: BaseHTTPRequestHandler) -> None:
            length = int(h.headers.get("Content-Length") or 0)
            seen.append({"key": h.headers.get("xi-api-key"), "body": json.loads(h.rfile.read(length) or b"{}")})
            send(h, wav.read_bytes(), "audio/mpeg")

        def voices(h: BaseHTTPRequestHandler) -> None:
            seen.append({"key": h.headers.get("xi-api-key")})
            send(h, json.dumps({"voices": [{"voice_id": "v1", "name": "Rachel", "labels": {"language": "en"}}]}).encode(),
                 "application/json")

        server = Server({"/v1/text-to-speech/v1": tts, "/v1/voices": voices})
        try:
            with mock.patch.dict(os.environ, {"ELEVENLABS_API_KEY": "test-key-123", "VIBE_ELEVENLABS_API": server.url + "/v1"}):
                listed = narration.list_voices(include_cloud=True)
                self.assertIn("v1", [v["id"] for v in listed["voices"] if v.get("cloud")])
                self.assertNotIn("elevenlabs", [v["engine"] for v in narration.list_voices()["voices"]])
                res = narration.generate("Hello there.", self.tmp / "c.wav", voice="v1", rate=170, engine="elevenlabs")
            self.assertTrue(res["cloud"])
            self.assertNotIn("test-key-123", json.dumps(res))
            self.assertTrue(all(s["key"] == "test-key-123" for s in seen))
            self.assertEqual(seen[-1]["body"]["voice_settings"], {"speed": 1.0})
            self.assertEqual(probe(self.tmp / "c.wav").get("sampleRate"), 48000)
        finally:
            server.close()


# --------------------------------------------------------------------------- captions

CUT = {"cutRanges": [
    {"id": "r1", "srcStart": 0.0, "srcEnd": 2.0, "recStart": 0.0, "duration": 2.0, "kept": True},
    {"id": "r2", "srcStart": 2.0, "srcEnd": 4.0, "recStart": 2.0, "duration": 2.0, "kept": False},
    {"id": "r3", "srcStart": 4.0, "srcEnd": 8.0, "recStart": 2.0, "duration": 4.0, "kept": True},
]}


class CaptionTests(unittest.TestCase):
    def test_srt_messy(self) -> None:
        text = ("﻿1\r\n00:00:01,000 --> 00:00:02,500 X1:100 X2:200\r\n<i>Hello</i> {\\an8}there\r\n"
                "2\r\n00:00:03,000 --> 00:00:04,000\r\nNo blank line before\r\n\r\n"
                "3\r\n00:00:05.000 --> 00:00:05.000\r\nzero length\r\n\r\n"
                "4\r\n0:00:06,5 --> 0:00:07,25\r\nShort &amp; sweet\r\n")
        res = deliver.parse_captions(text)
        self.assertEqual(res["format"], "srt")
        self.assertEqual([c["text"] for c in res["cues"]], ["Hello there", "No blank line before", "Short & sweet"])
        self.assertEqual(res["cues"][2]["start"], 6.5)
        self.assertEqual(res["cues"][2]["end"], 7.25)
        self.assertEqual(res["skipped"], 1)

    def test_vtt(self) -> None:
        text = textwrap.dedent("""\
            WEBVTT - demo
            Kind: captions

            NOTE a comment
            that spans lines

            STYLE
            ::cue { color: yellow }

            intro
            00:01.000 --> 00:02.000 align:start position:10%
            <v Speaker>First <00:01.500><c>line</c>

            00:00:02.500 --> 00:00:04.000
            Second
            line
            """)
        res = deliver.parse_captions(text)
        self.assertEqual(res["format"], "vtt")
        self.assertEqual([c["text"] for c in res["cues"]], ["First line", "Second\nline"])
        with self.assertRaises(EngineError):
            deliver.parse_captions("WEBVTT\n\nnothing here\n")

    def test_decode(self) -> None:
        self.assertEqual(deliver.decode_text("1\n00:00:01,000 --> 00:00:02,000\nCafé\n".encode("utf-16")).splitlines()[2], "Café")
        self.assertEqual(deliver.decode_text("Café".encode("cp1252")), "Café")

    def test_time_mapping(self) -> None:
        src = [{"start": 1.0, "end": 5.0, "text": "spans the removed part"}, {"start": 2.2, "end": 3.0, "text": "removed"},
               {"start": 6.0, "end": 7.0, "text": "late"}]
        out = deliver.cues_to_output(src, CUT)
        self.assertEqual([(c["start"], c["end"], c["text"]) for c in out],
                         [(1.0, 3.0, "spans the removed part"), (4.0, 5.0, "late")])
        back = deliver.cues_to_source([{"start": 1.5, "end": 2.5, "text": "across the join"}], CUT)
        self.assertEqual([(c["start"], c["end"]) for c in back], [(1.5, 2.0), (4.0, 4.5)])

    def test_export_then_import_keeps_one_cue_at_a_join(self) -> None:
        # A cue across the join is split in two on import; the next export joins the halves again.
        exported = [{"start": 1.5, "end": 2.5, "text": "across the join"}, {"start": 3.0, "end": 3.5, "text": "next"}]
        imported = deliver.cues_to_source(exported, CUT)
        self.assertEqual(len(imported), 3)
        again = deliver.cues_to_output(imported, CUT)
        self.assertEqual([(c["start"], c["end"], c["text"]) for c in again],
                         [(1.5, 2.5, "across the join"), (3.0, 3.5, "next")])
        # The same text said twice with a real gap stays two cues.
        twice = deliver.merge_split_cues([{"start": 0.0, "end": 0.5, "text": "go"}, {"start": 1.0, "end": 1.4, "text": "go"}])
        self.assertEqual(len(twice), 2)

    def test_short_lines_export(self) -> None:
        words = [{"word": w, "start": i * 0.3, "end": i * 0.3 + 0.25} for i, w in
                 enumerate("this is a much longer sentence that would never fit on one short line.".split())]
        with tempfile.TemporaryDirectory() as d:
            out = Path(d) / "s.srt"
            res = deliver.export_captions({"words": words}, out, "srt", short_lines=True)
            cues = deliver.parse_captions(out.read_text())["cues"]
            self.assertEqual(res["cues"], len(cues))
            for c in cues:
                self.assertNotIn("\n", c["text"])
                self.assertLessEqual(len(c["text"].split()), 4)
                self.assertGreaterEqual(len(c["text"].split()), 2, c["text"])
            self.assertEqual(sum(len(c["text"].split()) for c in cues), len(words))

    def test_range_export(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            out = Path(d) / "r.srt"
            res = deliver.export_captions({**CUT, "cues": [{"start": 0.5, "end": 1.8, "text": "A"},
                                                           {"start": 4.5, "end": 6.0, "text": "B"}]},
                                          out, "srt", start=2.0, end=3.5)
            self.assertEqual(res["cues"], 1)
            self.assertIn("00:00:00,500 --> 00:00:01,500\nB", out.read_text())
            words = [{"word": w, "start": i * 0.4, "end": i * 0.4 + 0.3} for i, w in enumerate("one two three four.".split())]
            vtt = Path(d) / "w.vtt"
            deliver.export_captions({"words": words}, vtt, "vtt")
            self.assertTrue(vtt.read_text().startswith("WEBVTT"))
            with self.assertRaises(EngineError):
                deliver.export_captions({"words": words}, vtt, "vtt", start=30, end=40)


# --------------------------------------------------------------------------- LUTs

def _swap_3dl(n: int = 5, bits: int = 10, header: bool = True) -> str:
    top = 2 ** bits - 1
    grid = [round(i * top / (n - 1)) for i in range(n)]
    lines = ["# channel swap: out = (g, b, r)"]
    if header:
        lines.append("3DMESH")
        lines.append(f"Mesh {n.bit_length() - 1} {bits}")
    lines.append(" ".join(str(g) for g in grid))
    for r in grid:
        for g in grid:
            for b in grid:  # blue changes fastest in .3dl
                lines.append(f"{g} {b} {r}")
    return "\n".join(lines) + "\n"


class LutTests(unittest.TestCase):
    def test_parse_swap(self) -> None:
        parsed = lut_io.parse_3dl(_swap_3dl())
        self.assertEqual(parsed["size"], 5)
        t = parsed["table"]
        n = 5
        # .cube order: red fastest. Entry for (r=1, g=0, b=0) -> (g, b, r) = (0, 0, 1)
        r, g, b = 4, 0, 0
        self.assertEqual(tuple(round(x, 3) for x in t[r + g * n + b * n * n]), (0.0, 0.0, 1.0))
        r, g, b = 0, 2, 4
        self.assertEqual(tuple(round(x, 3) for x in t[r + g * n + b * n * n]), (0.5, 1.0, 0.0))
        self.assertFalse(parsed["resampled"])

    def test_uneven_shaper_is_resampled(self) -> None:
        grid = [0, 100, 300, 1023]
        lines = [" ".join(map(str, grid))]
        for r in grid:
            for g in grid:
                for b in grid:
                    lines.append(f"{r} {g} {b}")  # identity on an uneven grid
        parsed = lut_io.parse_3dl("\n".join(lines))
        self.assertTrue(parsed["resampled"])
        mid = parsed["table"][2 + 2 * parsed["size"] + 2 * parsed["size"] ** 2]
        expect = 2 / (parsed["size"] - 1)
        for v in mid:
            self.assertAlmostEqual(v, expect, delta=0.02)

    def test_cube_checks_and_convert(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            src = Path(d) / "swap.3dl"
            src.write_text(_swap_3dl(17, 12))
            res = lut_io.convert_3dl(src, Path(d) / "swap.cube")
            self.assertEqual(res["size"], 17)
            self.assertEqual(res["outputBits"], 12)
            self.assertEqual(lut_io.check(Path(d) / "swap.cube")["size"], 17)
            bad = Path(d) / "one.cube"
            bad.write_text("LUT_1D_SIZE 2\n0 0 0\n1 1 1\n")
            with self.assertRaises(EngineError):
                lut_io.check(bad)
            short = Path(d) / "short.cube"
            short.write_text("LUT_3D_SIZE 2\n0 0 0\n1 1 1\n")
            with self.assertRaises(EngineError):
                lut_io.check(short)
            with self.assertRaises(EngineError):
                lut_io.parse_3dl("0 1023\n1 2 3\n")

    @unittest.skipUnless(HAVE_FFMPEG, "ffmpeg required")
    def test_grade_accepts_3dl(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            src = Path(d) / "swap.3dl"
            src.write_text(_swap_3dl(17, 12))
            stage = Path(d) / "stage"
            staged = color_grade.prepare_lut(str(src), stage)
            self.assertEqual(staged.name, "staged-lut.cube")
            self.assertEqual(sorted(p.name for p in stage.iterdir()), ["staged-lut.cube"])
            frame = Path(d) / "c.png"
            ffmpeg(["-f", "lavfi", "-i", "color=c=0xC04020:s=16x16", "-vf", f"lut3d=file={staged}",
                    "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", str(frame.with_suffix(".rgb"))])
            rgb = frame.with_suffix(".rgb").read_bytes()[:3]
            self.assertAlmostEqual(rgb[0], 0x40, delta=4)  # out red = in green
            self.assertAlmostEqual(rgb[1], 0x20, delta=4)  # out green = in blue
            self.assertAlmostEqual(rgb[2], 0xC0, delta=4)  # out blue = in red


# --------------------------------------------------------------------------- Premiere XML

@unittest.skipUnless(HAVE_FFMPEG, "ffmpeg required")
class PremiereTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.tmp = Path(tempfile.mkdtemp(prefix="vibe-xml-test-"))
        cls.stereo = make_clip(cls.tmp / "talk 30.mp4", seconds=8, rate="30")
        cls.ntsc = make_clip(cls.tmp / "talk ntsc.mp4", seconds=8, rate="30000/1001", stereo=False)
        cls.wav = cls.tmp / "voice.wav"
        ffmpeg(["-f", "lavfi", "-i", "sine=frequency=200:sample_rate=48000:d=8", "-ac", "1", str(cls.wav)])

    @classmethod
    def tearDownClass(cls) -> None:
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def export(self, src: Path, name: str = "Seq") -> tuple[dict[str, Any], ET.Element]:
        out = self.tmp / f"{src.stem}.xml"
        res = deliver.export_premiere_xml(CUT, src, out, name)
        return res, ET.parse(out).getroot()

    def test_stereo_30fps(self) -> None:
        res, root = self.export(self.stereo, "Talk\x07 <cut>")
        self.assertTrue(res["verification"]["ok"], res["verification"])
        self.assertEqual(root.tag, "xmeml")
        self.assertEqual(root.get("version"), "4")
        seq = root.find("sequence")
        self.assertEqual(seq.findtext("name"), "Talk <cut>")
        self.assertEqual(seq.findtext("rate/timebase"), "30")
        self.assertEqual(seq.findtext("rate/ntsc"), "FALSE")
        self.assertEqual(int(seq.findtext("duration")), 180)
        vclips = seq.findall("media/video/track/clipitem")
        atracks = seq.findall("media/audio/track")
        self.assertEqual(len(vclips), 2)
        self.assertEqual(len(atracks), 2)
        self.assertEqual([(c.findtext("start"), c.findtext("end"), c.findtext("in"), c.findtext("out")) for c in vclips],
                         [("0", "60", "0", "60"), ("60", "180", "120", "240")])
        self.assertEqual(len(vclips[0].findall("link")), 3, "video linked to both audio channels")
        full_files = [f for f in root.iter("file") if f.find("pathurl") is not None]
        self.assertEqual(len(full_files), 1, "the file is described once and referenced after")
        self.assertTrue(full_files[0].findtext("pathurl").startswith("file://localhost/"))
        self.assertIn("talk%2030.mp4", full_files[0].findtext("pathurl"))

    def test_ntsc_mono(self) -> None:
        res, root = self.export(self.ntsc)
        self.assertTrue(res["verification"]["ok"], res["verification"])
        seq = root.find("sequence")
        self.assertEqual(seq.findtext("rate/ntsc"), "TRUE")
        self.assertEqual(seq.findtext("rate/timebase"), "30")
        self.assertEqual(len(seq.findall("media/audio/track")), 1)

    def test_bad_cut_file(self) -> None:
        out = self.tmp / "bad.xml"
        for bad in ({"cutRanges": [{"start": 0, "end": 2, "kept": True}]}, {"segments": []}, []):
            with self.assertRaisesRegex(EngineError, "cutRanges with srcStart"):
                deliver.export_premiere_xml(bad, self.stereo, out)
        with self.assertRaisesRegex(EngineError, "Keep at least one range"):
            deliver.export_premiere_xml({"cutRanges": [{"srcStart": 0, "srcEnd": 2, "kept": False}]}, self.stereo, out)
        self.assertFalse(out.exists())

    def test_audio_only(self) -> None:
        res, root = self.export(self.wav)
        self.assertTrue(res["verification"]["ok"], res["verification"])
        self.assertEqual(root.findall("sequence/media/video/track/clipitem"), [])
        self.assertEqual(len(root.findall("sequence/media/audio/track/clipitem")), 2)

    def test_verify_catches_gaps(self) -> None:
        _, root = self.export(self.stereo)
        clip = root.find("sequence/media/video/track/clipitem")
        clip.find("end").text = "50"
        bad = self.tmp / "bad.xml"
        ET.ElementTree(root).write(bad)
        self.assertFalse(deliver.verify_premiere_xml(bad)["ok"])


# --------------------------------------------------------------------------- chapters and estimates

TOPICS = [
    "The camera lens and the sensor decide how sharp the image looks. A wide lens shows more of the room. "
    "The sensor size changes the depth of field. Pick a lens with a fast aperture for low light.",
    "Good audio matters more than the picture. Put the microphone close to your mouth. A lavalier microphone "
    "hides on your shirt. Record a test clip and listen with headphones before you start.",
    "Lighting shapes the face. Use a large softbox as the key light. Add a fill light on the other side. "
    "A back light separates you from the wall behind you.",
    "Editing the timeline is where the story forms. Cut the pauses and the repeated takes. Add transitions "
    "only where the topic changes. Export with the right bitrate for the platform.",
]


def topic_words(seconds_per_topic: float = 55.0) -> tuple[list[dict[str, Any]], list[float]]:
    words: list[dict[str, Any]] = []
    starts = []
    t = 0.0
    for text in TOPICS:
        starts.append(t)
        tokens = text.split()
        reps = int(seconds_per_topic / (len(tokens) * 0.35)) + 1
        end = t + seconds_per_topic
        for _ in range(reps):
            for tok in tokens:
                if t >= end:
                    break
                words.append({"word": tok, "start": round(t, 3), "end": round(t + 0.3, 3)})
                t += 0.35
        t = end
    return words, starts


class ChapterTests(unittest.TestCase):
    def test_topic_boundaries(self) -> None:
        words, truth = topic_words()
        res = deliver.chapters_from_words(words)
        ch = res["chapters"]
        self.assertGreaterEqual(len(ch), 3)
        self.assertEqual(ch[0]["startSec"], 0.0)
        self.assertEqual(ch[0]["timestamp"], "0:00")
        for a, b in zip(ch, ch[1:]):
            self.assertGreaterEqual(b["startSec"] - a["startSec"], 10.0)
        for boundary in truth[1:]:
            self.assertTrue(any(abs(c["startSec"] - boundary) <= 12 for c in ch), (boundary, [c["startSec"] for c in ch]))
        text = deliver.description_draft(words, ch)
        self.assertIn("Chapters\n0:00", text)

    def test_short_and_stamps(self) -> None:
        words, _ = topic_words(6.0)
        with self.assertRaisesRegex(EngineError, "30 seconds"):
            deliver.chapters_from_words(words)
        self.assertEqual(deliver.stamp(0), "0:00")
        self.assertEqual(deliver.stamp(75.4), "1:15")
        self.assertEqual(deliver.stamp(3725), "1:02:05")

    def test_flat_transcript_still_gets_chapters(self) -> None:
        words = [{"word": w, "start": i * 0.4, "end": i * 0.4 + 0.3}
                 for i, w in enumerate(("same words again and again. " * 120).split())]
        res = deliver.chapters_from_words(words)
        self.assertGreaterEqual(len(res["chapters"]), 3)
        self.assertEqual(res["chapters"][0]["startSec"], 0.0)


class EstimateTests(unittest.TestCase):
    def test_presets(self) -> None:
        res = deliver.estimate(60.0, 1920, 1080, 29.97, free_bytes=500 * 1024 ** 2)
        by = {p["id"]: p for p in res["presets"]}
        self.assertEqual(set(by), {"draft_720p", "web_upload", "master_h264", "prores_422_hq", "prores_4444", "wav_stem"})
        self.assertAlmostEqual(by["prores_422_hq"]["videoKbps"], 220_000, delta=1000)
        self.assertAlmostEqual(by["wav_stem"]["bytes"], 1152 * 1000 / 8 * 60 * 1.01, delta=10)
        self.assertEqual(by["web_upload"]["videoKbps"], 8000)
        self.assertIn("prores_422_hq", res["tooLarge"])
        self.assertNotIn("wav_stem", res["tooLarge"])
        uhd = {p["id"]: p for p in deliver.estimate(10.0, 3840, 2160, 60)["presets"]}
        self.assertEqual(uhd["web_upload"]["videoKbps"], 60000)
        self.assertEqual((uhd["draft_720p"]["width"], uhd["draft_720p"]["height"]), (1280, 720))
        with self.assertRaises(EngineError):
            deliver.estimate(0, 1920, 1080, 30)

    def test_master_size_follows_the_encoder_this_computer_uses(self) -> None:
        def master(encoder: str, width: int, height: int, fps: float = 30.0) -> dict:
            with mock.patch.object(deliver.encode_choice, "expected", return_value=encoder):
                presets = deliver.estimate(100.0, width, height, fps, has_audio=False)["presets"]
            return next(p for p in presets if p["id"] == "master_h264")

        # Rates measured on talking-head recordings with these settings: software 3.3 Mbps at
        # 1080p and 9.4 at 2160p, Apple hardware 4.7 and 10.9. The estimate stays within a quarter.
        self.assertAlmostEqual(master("software", 1920, 1080)["videoKbps"], 3270, delta=3270 * 0.25)
        self.assertAlmostEqual(master("software", 3840, 2160)["videoKbps"], 9360, delta=9360 * 0.25)
        self.assertAlmostEqual(master("videotoolbox", 1920, 1080)["videoKbps"], 4690, delta=4690 * 0.25)
        self.assertAlmostEqual(master("videotoolbox", 3840, 2160)["videoKbps"], 10870, delta=10870 * 0.25)
        # An unmeasured hardware encoder is estimated above software, never below.
        self.assertGreater(master("nvenc", 1920, 1080)["videoKbps"], master("software", 1920, 1080)["videoKbps"])
        self.assertEqual(master("software", 1920, 1080)["method"], "typical rate for this encoder")
        # A 100 second 2160p master is about 110 MB, not the 600 MB the old hardware figure gave.
        self.assertLess(master("software", 3840, 2160)["bytes"], 160e6)
        self.assertAlmostEqual(master("software", 1920, 1080, 60.0)["videoKbps"],
                               2 * master("software", 1920, 1080, 30.0)["videoKbps"], delta=2)


@unittest.skipUnless(HAVE_FFMPEG, "ffmpeg required")
class ProbeTests(unittest.TestCase):
    def test_sniff_and_probe(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            clip = make_clip(Path(d) / "c.mp4")
            info = sources.probe_asset(clip)
            self.assertEqual((info["kind"], info["width"], info["height"], info["hasAudio"]), ("video", 160, 90, True))
            wav = Path(d) / "a.wav"
            ffmpeg(["-f", "lavfi", "-i", "anoisesrc=d=1:r=48000", str(wav)])
            self.assertEqual(sources.probe_asset(wav)["kind"], "audio")
            fake = Path(d) / "page.mp4"
            fake.write_text("<!doctype html><html></html>")
            with self.assertRaises(EngineError):
                sources.probe_asset(fake)
            (Path(d) / "empty.mov").write_bytes(b"")
            with self.assertRaises(EngineError):
                sources.probe_asset(Path(d) / "empty.mov")
            renamed = Path(d) / "x.bin"
            shutil.copy(make_png(Path(d) / "x.png"), renamed)
            self.assertEqual(sources.sniff(renamed), ("image", ".png"))
            lut = Path(d) / "l.cube"
            lut.write_text("LUT_3D_SIZE 2\n" + "0 0 0\n" * 8)
            self.assertEqual(sources.probe_asset(lut)["kind"], "lut")


@unittest.skipUnless(HAVE_FFMPEG, "ffmpeg required")
class BrandIconTests(unittest.TestCase):
    SVG = b'<svg role="img" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M0 0h24v24H0z"/></svg>'

    @classmethod
    def setUpClass(cls) -> None:
        cls.tmp = Path(tempfile.mkdtemp(prefix="vibe-brand-test-"))
        small = make_png(cls.tmp / "small.png", "32x32").read_bytes()
        big = make_png(cls.tmp / "big.png", "192x192").read_bytes()
        page = (b'<html><head><link rel="icon" href="/favicon-32.png" sizes="32x32">'
                b'<link rel="apple-touch-icon" href="/touch.png" sizes="192x192">'
                b'<link rel="icon" type="image/svg+xml" href="/logo.svg"></head></html>')
        plain = b'<html><head><link rel="shortcut icon" href="/favicon-32.png"></head></html>'
        fixtures = {
            "/nodedotjs/3c873a": (cls.SVG, "image/svg+xml"),
            "/vector/": (page, "text/html"),
            "/logo.svg": (cls.SVG, "image/svg+xml"),
            "/touch.png": (big, "image/png"),
            "/favicon-32.png": (small, "image/png"),
            "/plain/": (plain, "text/html"),
        }

        def fetch(url, *args):
            item = fixtures.get(urlparse(url).path)
            if not item:
                raise EngineError("No icon")
            return item[0], url, item[1]

        cls.site = "https://example.org"
        icons = mock.patch.object(sources, "_fetch", side_effect=fetch)
        icons.start()
        cls.addClassCleanup(icons.stop)

    @classmethod
    def tearDownClass(cls) -> None:
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_slug_rules(self) -> None:
        self.assertEqual(sources.simple_icons_slug("Node.js"), "nodedotjs")
        self.assertEqual(sources.simple_icons_slug("C++"), "cplusplus")
        self.assertEqual(sources.simple_icons_slug("  Ark & Co. "), "arkandcodot")

    def test_vector_from_simple_icons_with_license(self) -> None:
        res = sources.brand_icon("Node.js", self.tmp / "a", color="#3c873a")
        self.assertEqual(res["source"], "simple-icons")
        self.assertTrue(res["vector"])
        self.assertEqual(res["license"], "CC0-1.0")
        svg = Path(res["path"]).read_text()
        self.assertIn('fill="#3c873a"', svg)
        self.assertIn("CC0-1.0", Path(res["attributionPath"]).read_text())
        self.assertFalse(res["needsReview"])

    def test_falls_back_to_the_sites_vector_icon(self) -> None:
        res = sources.brand_icon("Unknown Brand", self.tmp / "b", site=f"{self.site}/vector/")
        self.assertEqual(res["source"], "site-icon")
        self.assertTrue(res["vector"], res)
        self.assertTrue(res["path"].endswith(".svg"))
        self.assertTrue(res["needsReview"])

    def test_small_site_icon_is_flagged(self) -> None:
        res = sources.brand_icon("Unknown Brand", self.tmp / "c", site=f"{self.site}/plain/")
        self.assertFalse(res["vector"])
        self.assertTrue(res["lowResolution"])
        self.assertIn("32x32", res["note"])

    def test_no_icon_and_no_site_says_what_to_do(self) -> None:
        with self.assertRaises(EngineError) as ctx:
            sources.brand_icon("Unknown Brand", self.tmp / "d")
        self.assertIn("site", str(ctx.exception))
        with self.assertRaises(EngineError):
            sources.brand_icon("Node.js", self.tmp / "e", color="green")


if __name__ == "__main__":
    unittest.main()
