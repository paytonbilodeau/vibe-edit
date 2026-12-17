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

    def test_scene_sampling_says_how_many_frames_are_spaced_evenly(self):
        src = self.src.with_name("scene.mp4")
        ffmpeg(["-f", "lavfi", "-i", "color=black:s=160x90:r=25:d=2",
                "-vf", "drawbox=c=white:t=fill:enable='gte(t,0.8)'", str(src)])
        sheet = inspect_media.contact_sheet(src, self.out, start=0.2, count=3, mode="scene")
        self.assertEqual(sheet["mode"], "scene")
        self.assertEqual(sheet["sceneChanges"], 1)
        self.assertEqual(sheet["fillFrames"], 2)
        self.assertEqual(sheet["timestamps"], [0.2, 0.8, 1.94])
        self.assertIn("1 of the 3 frames is a scene change; the other 2 are the start and end of the range.",
                      sheet["note"])

    def test_scene_sheet_counts_are_explicit_even_at_zero(self):
        src = self.src.with_name("scene.mp4")
        ffmpeg(["-f", "lavfi", "-i", "color=black:s=160x90:r=25:d=2",
                "-vf", "drawbox=c=white:t=fill:enable='gte(t,0.8)'", str(src)])
        flat = inspect_media.contact_sheet(src, self.out, start=1, count=3, mode="scene")
        self.assertEqual((flat["sceneChanges"], flat["fillFrames"]), (0, 3))
        only = inspect_media.contact_sheet(src, self.out, start=0.2, count=1, mode="scene")
        self.assertEqual((only["sceneChanges"], only["fillFrames"]), (1, 0))
        self.assertNotIn("note", only)
        plain = inspect_media.contact_sheet(src, self.out, count=2)
        self.assertNotIn("sceneChanges", plain)

    def test_scene_sheet_describes_the_gap_filling(self):
        src = self.src.with_name("long.mp4")
        ffmpeg(["-f", "lavfi", "-i", "color=black:s=160x90:r=25:d=10.06",
                "-vf", "drawbox=c=white:t=fill:enable='gte(t,1)'", str(src)])
        sheet = inspect_media.contact_sheet(src, self.out, count=5, mode="scene")
        times = sheet["timestamps"]
        self.assertEqual(times[:2], [0, 1])
        self.assertEqual(len(times), 5)
        self.assertAlmostEqual(times[3], (1 + times[4]) / 2, delta=0.002)
        self.assertAlmostEqual(times[2], (1 + times[3]) / 2, delta=0.002)
        self.assertEqual((sheet["sceneChanges"], sheet["fillFrames"]), (1, 4))
        self.assertIn("the other 4 are the start and end of the range and 2 frames in the middle of the widest gaps",
                      sheet["note"])
        self.assertNotIn("even", sheet["note"])

    def test_sheet_cells_take_the_shape_of_the_video(self):
        tall = self.src.with_name("tall.mp4")
        ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=90x160:r=25:d=1", str(tall)])
        sheet = inspect_media.contact_sheet(tall, self.out, count=3, columns=3)
        self.assertEqual(sheet["cell"], {"width": 180, "height": 320})
        size = subprocess.check_output([FFMPEG.replace("ffmpeg", "ffprobe"), "-v", "error", "-select_streams", "v:0",
                                        "-show_entries", "stream=width,height", "-of", "csv=p=0", str(self.out)], text=True)
        # Three 180x320 frames side by side, each with a 24 px label strip, 2 px apart.
        self.assertEqual(tuple(int(v) for v in size.strip().split(",")), (3 * 180 + 2 * 2, 320 + 24))
        self.assertEqual(inspect_media.contact_sheet(self.src, self.out, count=2)["cell"], {"width": 320, "height": 240})
        self.assertEqual(inspect_media.sheet_cell(16 / 9), (320, 180))

    def test_very_wide_or_tall_cells_keep_the_video_shape(self):
        self.assertEqual(inspect_media.sheet_cell(4.0), (384, 96))
        self.assertEqual(inspect_media.sheet_cell(0.25), (96, 384))
        for aspect in (4.0, 32 / 9, 0.25, 9 / 32, 10.0, 0.1, 2.39, 1.0):
            w, h = inspect_media.sheet_cell(aspect)
            self.assertAlmostEqual(w / h, aspect, delta=aspect * 0.02, msg=(aspect, w, h))
            self.assertEqual((w % 2, h % 2), (0, 0))
            self.assertLessEqual(max(w, h), 2 * inspect_media.SHEET_CELL_LONG)

    def test_non_square_pixels_fill_the_cell(self):
        wide = self.src.with_name("anamorphic.mp4")
        # 240x180 stored, shown 16:9 through a 4:3 pixel aspect.
        ffmpeg(["-f", "lavfi", "-i", "color=white:s=240x180:r=25:d=1", "-vf", "setsar=4/3", "-pix_fmt", "yuv420p",
                str(wide)])
        sheet = inspect_media.contact_sheet(wide, self.out, count=1)
        self.assertEqual(sheet["cell"], {"width": 320, "height": 180})
        row = subprocess.check_output([FFMPEG, "-v", "error", "-i", str(self.out), "-vf",
                                       "crop=320:180:0:0,scale=8:1,format=gray", "-f", "rawvideo", "-"])
        self.assertGreater(min(row), 200, list(row))

