"""Render notes say when face framing falls back to a fixed center crop."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from engine import compose  # noqa: E402


def zoom(**params):
    return {"id": "z", "kind": "zoom", "srcStart": 1.0, "srcEnd": 3.0, "params": params}


class FaceFallbackNote(unittest.TestCase):
    def test_crop_and_face_punch_ins_without_a_detector_are_named(self):
        note = compose.face_fallback_note("face", True, [zoom(scale=1.15, face=True), zoom(scale=1.12)], has_detector=False)
        self.assertIn("center only", note)
        self.assertIn("the crop and 2 punch-ins", note)
        self.assertIn("vibe-edit setup opencv --confirm", note)

    def test_one_punch_in_on_a_landscape_mix(self):
        note = compose.face_fallback_note("face", False, [zoom(scale=1.1)], has_detector=False)
        self.assertIn("so 1 punch-in uses a fixed center", note)
        self.assertNotIn("the crop", note)

    def test_no_note_when_detection_works_or_nothing_follows_the_face(self):
        self.assertIsNone(compose.face_fallback_note("face", True, [zoom(scale=1.15)], has_detector=True))
        self.assertIsNone(compose.face_fallback_note("center", True, [], has_detector=False))
        self.assertIsNone(compose.face_fallback_note("fit", False, [zoom(scale=1.1, anchor={"x": 0.5, "y": 0.4})], has_detector=False))
        self.assertIn("the crop uses", compose.face_fallback_note("face", True, [], has_detector=False))


class DetectorProblemIsReported(unittest.TestCase):
    """An OpenCV that imports but cannot find faces keeps the center fallback and says why."""

    BROKEN = "OpenCV 5.1.0 is installed but face detection is unavailable (this build has no CascadeClassifier)"

    def setUp(self):
        from engine import inspect_media
        self.im = inspect_media
        self.saved = dict(inspect_media._FACE_MODEL)
        inspect_media._FACE_MODEL.clear()
        inspect_media._FACE_MODEL.update(clf=None, why=self.BROKEN)

    def tearDown(self):
        self.im._FACE_MODEL.clear()
        self.im._FACE_MODEL.update(self.saved)

    def test_plan_note_names_the_broken_install(self):
        note = compose.face_fallback_note("face", True, [zoom(scale=1.15, face=True)])
        self.assertIn("OpenCV is installed but face detection is unavailable", note)
        self.assertNotIn("not installed", note)
        self.assertIn("vibe-edit setup opencv --confirm", note)

    def test_detect_faces_puts_the_reason_in_the_note(self):
        import shutil
        import subprocess
        import tempfile
        if not shutil.which("ffmpeg"):
            self.skipTest("FFmpeg is not on PATH")
        with tempfile.TemporaryDirectory() as tmp:
            clip = Path(tmp) / "clip.mp4"
            subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=1",
                            "-pix_fmt", "yuv420p", str(clip)], check=True)
            res = self.im.detect_faces(clip, 0.5)
        self.assertEqual(res["method"], "fallback")
        self.assertEqual(res["recommendedAnchor"], {"x": 0.5, "eyeLineY": 0.32})
        self.assertEqual(res["detectorProblem"], self.BROKEN)
        self.assertIn("no CascadeClassifier", res["note"])
        self.assertIn("vibe-edit setup opencv --confirm", res["note"])


if __name__ == "__main__":
    unittest.main()
