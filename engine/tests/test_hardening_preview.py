"""Tests for HTML graphic layout preview, Whisper GPU/CPU recovery, and FFmpeg capability caching."""

from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from engine import common, cut_engine, motion_render, sources  # noqa: E402

HAVE_FFMPEG = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))
HAVE_PLAYWRIGHT = bool(shutil.which("node") and sources.find_playwright())


class WhisperRecoveryTests(unittest.TestCase):
    def test_faster_whisper_falls_back_from_cuda_to_cpu(self) -> None:
        calls: list[tuple[str, str]] = []

        class FakeWord:
            def __init__(self, word: str, start: float, end: float, prob: float) -> None:
                self.word = word
                self.start = start
                self.end = end
                self.probability = prob

        class FakeSeg:
            def __init__(self) -> None:
                self.words = [FakeWord("hello", 0.1, 0.4, 0.98)]

        class FakeModel:
            def __init__(self, name: str, device: str = "cpu", compute_type: str = "int8") -> None:
                calls.append((device, compute_type))
                if device == "cuda":
                    raise RuntimeError("CUDA out of memory")

            def transcribe(self, wav_path: str, word_timestamps: bool = True, vad_filter: bool = False,
                           condition_on_previous_text: bool = True):
                assert condition_on_previous_text
                return [FakeSeg()], None

        fake_mod = types.SimpleNamespace(WhisperModel=FakeModel)
        with mock.patch.dict(sys.modules, {"faster_whisper": fake_mod}), \
             mock.patch.dict(os.environ, {"VIBE_WHISPER_DEVICE": "cuda"}), \
             mock.patch.object(cut_engine, "log"):
            words = cut_engine._faster_whisper_transcribe(Path("/tmp/fake.wav"), "small")

        self.assertEqual(calls, [("cuda", "float16"), ("cuda", "int8_float16"), ("cpu", "int8")])
        self.assertEqual(len(words), 1)
        self.assertEqual(words[0]["word"], "hello")

    def test_whisper_cli_retries_single_threaded_and_cleans_partial_json(self) -> None:
        with tempfile.TemporaryDirectory() as tmpd:
            workdir = Path(tmpd)
            wav = workdir / "in.wav"
            wav.write_bytes(b"RIFF0000WAVE")
            seen_cmds: list[list[str]] = []
            json_out = workdir / "whisper.json"
            json_out.write_text("corrupt-stale-json")

            def fake_run(cmd: list[str], **_kw):
                seen_cmds.append(cmd)
                # Ensure stale or partial output was removed before every attempt.
                self.assertFalse(json_out.exists())
                if "-t" not in cmd:
                    json_out.write_text("{partial")
                    raise common.EngineError("worker crashed")
                json_out.write_text(json.dumps({
                    "transcription": [
                        {"text": " test ", "offsets": {"from": 200, "to": 500}},
                    ],
                }))
                return mock.Mock(returncode=0, stdout="", stderr="")

            with mock.patch.object(cut_engine, "ffmpeg"), \
                 mock.patch.object(cut_engine, "run", side_effect=fake_run), \
                 mock.patch.object(cut_engine, "log"):
                words = cut_engine._whisper_cli_transcribe("whisper-cli", "/models/base.bin", wav, workdir)

            self.assertEqual(len(seen_cmds), 2)
            self.assertNotIn("-mc", seen_cmds[0])  # the decoder keeps its text context
            self.assertNotIn("-t", seen_cmds[0])
            self.assertIn("-t", seen_cmds[1])
            self.assertIn("1", seen_cmds[1])
            self.assertEqual(words, [{"word": "test", "start": 0.2, "end": 0.5, "confidence": 1.0}])


class CommonCacheTests(unittest.TestCase):
    def test_encoders_and_filters_are_cached(self) -> None:
        common._cached_encoders.cache_clear()
        common._cached_filters.cache_clear()
        with mock.patch.object(common, "run") as m_run:
            m_run.return_value = mock.Mock(stdout=" V..... libx264 H.264\n A..... aac AAC\n")
            first = common.encoders()
            second = common.encoders()
            self.assertEqual(first, {"libx264", "aac"})
            self.assertEqual(second, {"libx264", "aac"})
            self.assertEqual(m_run.call_count, 1)
        common._cached_encoders.cache_clear()
        common._cached_filters.cache_clear()


class HtmlPreviewTests(unittest.TestCase):
    def test_sample_times_clamps_deduplicates_and_sorts(self) -> None:
        times = motion_render._sample_times(3.0, 30.0, [5.0, 0.5, 0.5, -1.0, 1.5])
        self.assertEqual(times, [0.0, 0.5, 1.5, round(89 / 30.0, 4)])

        default_times = motion_render._sample_times(4.0, 30.0, None)
        self.assertEqual(len(default_times), 3)
        self.assertEqual(default_times, sorted(default_times))

    def test_preview_reports_issues_from_driver_report(self) -> None:
        with tempfile.TemporaryDirectory() as tmpd:
            tmp = Path(tmpd)
            html_file = tmp / "scene.html"
            html_file.write_text("<html><body>hello</body></html>")
            out_dir = tmp / "out"

            def fake_run(cmd: list[str], **_kw):
                report_path = Path(cmd[-1])
                sample_png = out_dir / "check_000.png"
                sample_png.write_bytes(b"\x89PNG\r\n\x1a\n")
                report_path.write_text(json.dumps({
                    "samples": [{
                        "index": 0,
                        "timeSec": 0.5,
                        "path": str(sample_png),
                        "rootWidth": 1280,
                        "rootHeight": 720,
                        "scrollWidth": 1600,
                        "scrollHeight": 720,
                        "overflowX": True,
                        "overflowY": False,
                        "clippedElements": [{"element": "#headline", "left": 900, "top": 40, "right": 1520, "bottom": 120}],
                        "brokenImages": ["missing.png"],
                        "loadedFonts": ["Inter"],
                        "missingFonts": ["BrandFont"],
                        "hasVisibleContent": True,
                    }],
                    "pageErrors": ["ReferenceError: foo is not defined"],
                    "consoleErrors": [],
                }))
                return mock.Mock(returncode=0, stdout="", stderr="")

            with mock.patch.object(motion_render, "which", return_value="/usr/bin/node"), \
                 mock.patch.object(motion_render, "run", side_effect=fake_run), \
                 mock.patch.object(motion_render, "_composite_preview_strip", return_value=(out_dir / "preview-sheet.jpg", [])):
                res = motion_render.preview_html_graphic(
                    html_file, out_dir, width=1280, height=720, fps=30.0, duration_sec=2.0, check_times=[0.5],
                )

            self.assertFalse(res["ok"])
            self.assertTrue(any("overflows viewport" in x for x in res["issues"]))
            self.assertTrue(any("clipped outside frame" in x for x in res["issues"]))
            self.assertTrue(any("broken image" in x for x in res["issues"]))
            self.assertTrue(any("missing font" in x for x in res["issues"]))
            self.assertTrue(any("pageerror" in x for x in res["issues"]))

    @unittest.skipUnless(HAVE_FFMPEG and HAVE_PLAYWRIGHT, "requires ffmpeg and Playwright")
    def test_live_html_preview_clean_and_overflow_with_footage(self) -> None:
        with tempfile.TemporaryDirectory() as tmpd:
            tmp = Path(tmpd)
            vid = tmp / "bg.mp4"
            common.ffmpeg([
                "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=2",
                "-c:v", "libx264", "-pix_fmt", "yuv420p", str(vid),
            ])
            clean_html = tmp / "clean.html"
            clean_html.write_text(
                "<!doctype html><html><body style='margin:0;width:640px;height:360px;overflow:hidden;background:transparent'>"
                "<div id='badge' style='position:absolute;left:40px;top:40px;padding:12px 20px;background:#0f172a;color:#7ce0b5;font:700 24px sans-serif'>Clean</div>"
                "<script>window.vibeSeek = (t) => { document.getElementById('badge').style.opacity = String(0.5 + 0.5 * Math.min(1, t)); };</script>"
                "</body></html>"
            )
            res = motion_render.preview_html_graphic(
                clean_html, tmp / "clean-out", width=640, height=360, fps=30.0, duration_sec=2.0,
                check_times=[0.2, 1.0], over_video=vid, over_sec=0.0,
            )
            self.assertTrue(res["ok"], f"expected clean layout, got issues={res['issues']}")
            self.assertTrue(res["contactSheetPath"] and Path(res["contactSheetPath"]).is_file())
            self.assertEqual(len(res["compositePaths"]), 2)

            bad_html = tmp / "overflow.html"
            bad_html.write_text(
                "<!doctype html><html><body style='margin:0'>"
                "<div id='wide' style='position:absolute;left:500px;top:40px;width:400px;height:80px;background:#fff'>Clipped headline</div>"
                "</body></html>"
            )
            bad = motion_render.preview_html_graphic(
                bad_html, tmp / "bad-out", width=640, height=360, fps=30.0, duration_sec=1.0, check_times=[0.2],
            )
            self.assertFalse(bad["ok"])
            self.assertTrue(any("clipped" in x or "overflows" in x for x in bad["issues"]))

    @unittest.skipUnless(HAVE_FFMPEG and HAVE_PLAYWRIGHT, "requires ffmpeg and Playwright")
    def test_live_preview_ignores_hidden_and_container_clipped_elements(self) -> None:
        with tempfile.TemporaryDirectory() as tmpd:
            tmp = Path(tmpd)
            html = tmp / "hidden.html"
            html.write_text(
                "<!doctype html><html><body style='margin:0;width:640px;height:360px;overflow:hidden'>"
                "<div id='card' style='position:absolute;left:40px;top:40px;width:300px;height:120px;background:#0f172a'>"
                # waiting to slide in: inside a parent at opacity 0 that also hides its overflow
                "<div style='opacity:0;overflow:hidden;width:300px;height:60px'>"
                "<span id='later' style='position:absolute;left:700px;top:0;width:200px'>Later line</span></div>"
                # masked by its parent: the part outside the card is never painted
                "<div style='position:absolute;left:0;top:60px;width:300px;height:60px;overflow:hidden'>"
                "<span id='masked' style='position:absolute;left:250px;width:600px;color:#fff'>Masked ticker text</span></div>"
                "</div></body></html>"
            )
            res = motion_render.preview_html_graphic(html, tmp / "out", width=640, height=360, fps=30.0,
                                                     duration_sec=1.0, check_times=[0.2])
            self.assertTrue(res["ok"], res["issues"])

            # A positioned child escapes an overflow parent that is not its containing block: still clipped.
            escaped = tmp / "escaped.html"
            escaped.write_text(
                "<!doctype html><html><body style='margin:0'>"
                "<div style='position:absolute;left:40px;top:40px;width:300px;height:80px'>"
                "<div style='overflow:hidden;width:100px;height:40px'>"
                "<span id='escapes' style='position:absolute;left:500px;width:300px;color:#fff'>Off the edge</span>"
                "</div></div></body></html>"
            )
            bad = motion_render.preview_html_graphic(escaped, tmp / "out2", width=640, height=360, fps=30.0,
                                                     duration_sec=1.0, check_times=[0.2])
            self.assertTrue(any("clipped" in x and "#escapes" in x for x in bad["issues"]), bad["issues"])

            placeholder = tmp / "placeholder.html"
            placeholder.write_text(
                "<!doctype html><html><body style='margin:0;width:640px;height:360px;overflow:hidden'>"
                "<h1 id='k' style='position:absolute;left:40px;top:40px;color:#fff;font:700 24px sans-serif'>{{kicker}}<br><span>Sub</span></h1>"
                "</body></html>"
            )
            ph = motion_render.preview_html_graphic(placeholder, tmp / "out3", width=640, height=360, fps=30.0,
                                                    duration_sec=1.0, check_times=[0.2])
            self.assertFalse(ph["ok"])
            self.assertTrue(any("unfilled placeholder" in x and "{{kicker}}" in x for x in ph["issues"]), ph["issues"])

    def test_layer_gain_rejects_conflicting_gain_and_lu_under_voice(self) -> None:
        from engine import compose
        with self.assertRaisesRegex(common.EngineError, "luUnderVoice or gainDb"):
            compose._layer_gain(None, {"gainDb": -10, "luUnderVoice": 24}, Path("dummy.wav"), -18.0)  # type: ignore[arg-type]

    def test_html_driver_disables_disk_cache_and_handles_crash(self) -> None:
        self.assertIn("--disk-cache-size=0", motion_render._HTML_CAPTURE_DRIVER)
        self.assertIn("page.on('crash'", motion_render._HTML_CAPTURE_DRIVER)


if __name__ == "__main__":
    unittest.main()
