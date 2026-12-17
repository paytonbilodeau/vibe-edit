import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from engine import inspect_media
from engine.common import EngineError, FFMPEG, ffmpeg


class FrameOutput(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.src = Path(folder.name) / "clip.mp4"
        self.out = self.src.with_suffix(".jpg")
        ffmpeg(["-f", "lavfi", "-i", "color=black:s=64x48:r=25:d=1", "-f", "lavfi", "-i", "sine=d=3",
                "-vf", "drawbox=c=white:t=fill:enable='eq(n,24)'", str(self.src)])

    def test_protect_recording(self):
        original = self.src.read_bytes()
        for name, link in (("hard", os.link), ("sym", os.symlink), ("clip", None)):
            with self.subTest(name=name):
                dest = self.src.with_name(name + ".mp4")
                if link:
                    link(self.src, dest)
                with self.assertRaisesRegex(EngineError, "different"):
                    inspect_media.extract_frame(self.src, 0, dest)
                self.assertTrue(self.src.samefile(dest))
                self.assertEqual(original, self.src.read_bytes())

    def test_preserve_existing_still(self):
        self.out.write_bytes(b"previous")
        with self.assertRaises(EngineError):
            inspect_media.extract_frame(self.src, 0, self.out, crop=(75, 0, 10, 100))
        self.assertEqual(self.out.read_bytes(), b"previous")
        with patch.object(inspect_media, "ffmpeg", side_effect=EngineError("decode failed")):
            with self.assertRaises(EngineError):
                inspect_media.extract_frame(self.src, 0, self.out)
        self.assertEqual(self.out.read_bytes(), b"previous")
        self.assertEqual(set(self.src.parent.iterdir()), {self.src, self.out})

    def test_last_video_frame(self):
        for at in (0.96, 0.99, 2, 5):
            with self.subTest(at=at):
                result = inspect_media.extract_frame(self.src, at, self.out)
                self.assertAlmostEqual(result["timestampSec"], 0.96)
                pixel = subprocess.check_output([FFMPEG, "-v", "error", "-i", str(self.out),
                                                 "-vf", "scale=1:1", "-pix_fmt", "gray", "-f", "rawvideo", "-"])
                self.assertGreater(pixel[0], 240)

    def test_scene_sampling_prefers_cuts_and_explains_uniform_fallback(self):
        src = self.src.with_name("scene.mp4")
        ffmpeg(["-f", "lavfi", "-i", "color=black:s=160x90:r=25:d=2",
                "-vf", "drawbox=c=white:t=fill:enable='gte(t,0.8)'", str(src)])
        shot = inspect_media.contact_sheet(src, self.out, start=0.2, count=1, mode="scene")
        self.assertEqual(shot["mode"], "scene")
        self.assertEqual(shot["timestamps"], [0.8])
        flat = inspect_media.contact_sheet(src, self.out, start=1, count=3, mode="scene")
        self.assertEqual(flat["mode"], "uniform")
        self.assertIn("even", flat["note"])
        self.assertEqual(flat["timestamps"], [1, 1.47, 1.94])
