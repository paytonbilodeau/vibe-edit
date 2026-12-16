import http.client
import io
import socket
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from engine import sources
from engine.common import EngineError, ffmpeg


class IconTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        offline = patch("socket.getaddrinfo", side_effect=AssertionError("Unexpected DNS request"))
        self.dns = offline.start()
        self.addCleanup(offline.stop)

    def test_only_public_web_icons(self):
        bad = ["file:///icon.png", "ftp://example.org/image", "localhost", "https://127.0.0.1",
               "https://[::1]", "http://10.2.3.4", "https://[::ffff:127.0.0.1]"]
        with patch.object(sources, "_fetch", side_effect=AssertionError("Unexpected request")):
            for url in bad:
                with self.subTest(url=url), self.assertRaises(EngineError):
                    sources.site_icon(url, self.root)

    def test_disallowed_candidates_are_not_requested(self):
        page = b'<link rel="icon" href="file:///icon"><link rel="icon" href="http://192.168.1.2/image">'
        def fetch(url, *args):
            if url == "https://example.org":
                return page, url, "text/html"
            self.assertEqual(url, "https://example.org/favicon.ico")
            return b'<svg viewBox="0 0 40 40"><path d="M0 1h5"/></svg>', url, "image/svg+xml"
        with patch.object(sources, "_fetch", side_effect=fetch):
            self.assertTrue(sources.site_icon("example.org", self.root)["vector"])

    def test_redirects_recheck_destination(self):
        for target in ["file:///image", "http://169.254.169.254", "https://[::1]/icon", "ftp://example.org/"]:
            redirect = Mock(status=302)
            redirect.getheader.return_value = target
            with self.subTest(target=target), patch.object(http.client.HTTPConnection, "request") as request, \
                    patch.object(http.client.HTTPConnection, "getresponse", return_value=redirect), \
                    patch.object(sources, "_open", side_effect=AssertionError("Unrestricted opener")):
                with self.assertRaises(EngineError):
                    sources._fetch("https://example.org/")
                self.assertEqual(request.call_count, 1)

    def test_private_dns_never_connects(self):
        self.dns.side_effect = None
        self.dns.return_value = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("192.168.1.2", 443))]
        with patch("socket.socket") as sock, patch.object(sources, "_open", side_effect=AssertionError("Unrestricted opener")):
            with self.assertRaises(EngineError):
                sources._fetch("https://example.org/")
            sock.assert_not_called()

    def test_connection_uses_checked_address(self):
        self.dns.side_effect = None
        target = ("93.184.216.34", 80)
        self.dns.return_value = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", target)]
        with patch("socket.socket") as sock:
            sock.return_value.makefile.return_value = io.BytesIO(
                b"HTTP/1.1 200 OK\r\nContent-Type: image/svg+xml\r\nContent-Length: 6\r\n\r\n<svg/>")
            self.assertEqual(sources._fetch("http://example.org/icon")[0], b"<svg/>")
            sock.return_value.connect.assert_called_once_with(target)
            self.dns.assert_called_once()

    def test_invalid_icons_fall_through(self):
        page = (b'<link rel="icon" sizes="512x512" href="/bad.png"><link rel="icon" sizes="256x256" href="/broken.png">'
                b'<link rel="icon" sizes="128x128" href="/good">')
        sample = self.root / "sample.png"
        ffmpeg(["-f", "lavfi", "-i", "color=c=blue:s=128x128", "-frames:v", "1", str(sample)])
        png = sample.read_bytes()
        responses = {"https://example.org": page, "https://example.org/bad.png": b"not available",
                     "https://example.org/broken.png": png[:33], "https://example.org/good": png}
        dest = self.root / "icons"
        with patch.object(sources, "_fetch", side_effect=lambda url, *a: (responses[url], url, "text/plain")):
            result = sources.site_icon("example.org", dest)
        self.assertEqual((result["width"], result["height"]), (128, 128))
        self.assertEqual(result["fileUrl"], "https://example.org/good")
        self.assertEqual(Path(result["path"]).read_bytes(), png)
        self.assertIn(result["fileUrl"], Path(result["attributionPath"]).read_text())
        self.assertEqual(len(list(dest.iterdir())), 2)
