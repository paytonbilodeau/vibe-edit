"""A 9:16 face crop keeps the detected face in frame, and says so when the face cannot fit.

Run: python3 -m unittest engine.tests.test_face_crop_fit -v
"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from engine import compose  # noqa: E402


# 1280x720 covered into 1080x1920: the crop is 1080 of 3413 scaled pixels, 0.316 of the width.
CW, CH, OW, OH = 3413.333333333333, 1920.0, 1080.0, 1920.0


class FaceCropFit(unittest.TestCase):
    def test_a_face_that_fits_stays_inside_the_crop(self) -> None:
        box = (0.70, 0.20, 0.28, 0.36)
        x, y, clipped = compose.crop_origin_for_face(0.84, 0.34, box, CW, CH, OW, OH)
        self.assertFalse(clipped)
        self.assertGreaterEqual(box[0] * CW, x - 0.5)
        self.assertLessEqual((box[0] + box[2]) * CW, x + OW + 0.5)
        self.assertGreaterEqual(box[1] * CH, y - 0.5)
        self.assertLessEqual((box[1] + box[3]) * CH, y + OH + 0.5)

    def test_a_close_up_wider_than_the_crop_is_marked_clipped(self) -> None:
        box = (0.62, 0.18, 0.36, 0.42)
        x, y, clipped = compose.crop_origin_for_face(0.80, 0.34, box, CW, CH, OW, OH)
        self.assertTrue(clipped)
        self.assertGreaterEqual(x, 0.0)
        self.assertLessEqual(x + OW, CW + 0.5)
        self.assertGreaterEqual(y, 0.0)
        self.assertLessEqual(y + OH, CH + 0.5)

    def test_without_a_box_the_crop_still_centers_on_the_face(self) -> None:
        x, y, clipped = compose.crop_origin_for_face(0.80, 0.34, None, CW, CH, OW, OH)
        self.assertFalse(clipped)
        self.assertAlmostEqual(x, min(max(0.80 * CW - OW / 2.0, 0.0), CW - OW), places=3)
        self.assertAlmostEqual(y, min(max(0.34 * CH - compose.EYE_LINE * OH, 0.0), max(0.0, CH - OH)), places=3)

    def test_clip_note_names_the_time_and_the_fit_escape(self) -> None:
        note = compose.face_clip_note([1.5, 4.0])
        self.assertIsNotNone(note)
        self.assertIn("1.500", note)
        self.assertIn("4.000", note)
        self.assertIn('reframe "fit"', note)
        self.assertIsNone(compose.face_clip_note([]))


@unittest.skipUnless(__import__("shutil").which("ffmpeg"), "FFmpeg is not on PATH")
class FaceClipNoteOnRender(unittest.TestCase):
    def test_a_close_up_face_is_named_in_the_render_notes(self) -> None:
        import tempfile
        from unittest import mock
        from engine import inspect_media
        from engine.common import ffmpeg

        saved = dict(inspect_media._FACE_MODEL)
        inspect_media._FACE_MODEL.clear()
        inspect_media._FACE_MODEL.update(clf=object(), why=None, version="4.12.0")
        wide = {
            "method": "opencv_haar", "facesDetected": 1,
            "recommendedAnchor": {"x": 0.80, "eyeLineY": 0.34},
            "faces": [{"x": 0.62, "y": 0.18, "w": 0.36, "h": 0.42, "centerX": 0.80, "eyeLineY": 0.34}],
        }
        try:
            with tempfile.TemporaryDirectory() as tmpd:
                tmp = Path(tmpd)
                src = tmp / "wide.mp4"
                ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=192x108:r=30:d=2", "-f", "lavfi", "-i",
                        "sine=f=440:r=48000:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
                        "-shortest", str(src)])
                doc = {"source": str(src), "mix": {"width": 108, "height": 192, "reframe": "face"}}
                with mock.patch.object(inspect_media, "detect_faces", return_value=wide):
                    res = compose.render_plan(doc, tmp / "out.mp4", cache=tmp / "cache")
        finally:
            inspect_media._FACE_MODEL.clear()
            inspect_media._FACE_MODEL.update(saved)
        notes = " ".join(n["note"] for n in res["notes"])
        self.assertIn("larger than the crop", notes)
        self.assertIn('reframe "fit"', notes)


if __name__ == "__main__":
    unittest.main()
