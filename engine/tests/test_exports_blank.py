"""Exports keep the asked channel count, and graphics never ship blank."""

from __future__ import annotations

import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from engine import motion_render, video_ops  # noqa: E402
from engine.common import EngineError, ffmpeg, filters, probe  # noqa: E402

HAVE_FFMPEG = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))


@unittest.skipUnless(HAVE_FFMPEG, "FFmpeg not installed")
class ExportChannelTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.tmp = Path(tempfile.mkdtemp(prefix="vibe-export-test-"))
        cls.mono = cls.tmp / "mono.mp4"
        ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=160x90:r=30:d=1", "-f", "lavfi", "-i", "sine=f=300:r=48000:d=1",
                "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(cls.mono)])

    @classmethod
    def tearDownClass(cls) -> None:
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_stereo_on_request_and_picture_untouched(self) -> None:
        out = self.tmp / "stereo.mp4"
        video_ops.set_channels(self.mono, out, "stereo")
        info = probe(out)
        self.assertEqual(info["channels"], 2)
        self.assertEqual(info["videoCodec"], probe(self.mono)["videoCodec"])
        same = self.tmp / "same.mp4"
        video_ops.set_channels(self.mono, same, "mono")
        self.assertEqual(probe(same)["channels"], 1)

    def test_wav_stem_is_mono_unless_asked(self) -> None:
        self.assertEqual(motion_render.export_wav_stem(self.mono, self.tmp / "a.wav")["channels"], 1)
        self.assertEqual(probe(self.tmp / "a.wav")["channels"], 1)
        motion_render.export_wav_stem(self.mono, self.tmp / "b.wav", "stereo")
        self.assertEqual(probe(self.tmp / "b.wav")["channels"], 2)


@unittest.skipUnless(HAVE_FFMPEG, "FFmpeg not installed")
class NeverBlankGraphicTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="vibe-blank-test-"))

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_text_card_without_drawtext_fails_instead_of_rendering_blank(self) -> None:
        with mock.patch.object(motion_render, "filters", return_value={"scale", "fade"}):
            with self.assertRaises(EngineError) as cm:
                motion_render.canvas_card({"id": "b1", "text": "Hello"}, {}, 160, 90, 30, 10, self.tmp / "c.mp4")
        self.assertIn("vibe-edit setup", str(cm.exception))

    def test_transparent_plate_fails_the_export(self) -> None:
        def clear_card(scene, style, w, h, fps, frames, out, alpha=False):  # type: ignore[no-untyped-def]
            ffmpeg(["-f", "lavfi", "-i", f"color=black@0.0:s={w}x{h}:r={fps}:d={frames / fps},format=yuva444p10le",
                    "-frames:v", str(frames), "-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuva444p10le", str(out)])
            return out

        doc = {"width": 160, "height": 90, "fps": 30, "scenes": [{"id": "b1", "start": 0, "end": 0.5, "text": "Hi"}]}
        with mock.patch.object(motion_render, "canvas_card", side_effect=clear_card):
            with self.assertRaises(EngineError) as cm:
                motion_render.export_alpha_plates(doc, self.tmp / "plates")
        self.assertIn("fully transparent", str(cm.exception))

    @unittest.skipUnless("drawtext" in filters(), "this FFmpeg has no drawtext")
    def test_text_plate_is_visible(self) -> None:
        doc = {"width": 160, "height": 90, "fps": 30, "scenes": [{"id": "b1", "start": 0, "end": 0.5, "text": "Hi"}]}
        res = motion_render.export_alpha_plates(doc, self.tmp / "plates")
        self.assertEqual(len(res["plates"]), 1)


if __name__ == "__main__":
    unittest.main()
