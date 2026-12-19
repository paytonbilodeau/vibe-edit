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


class FaceCacheFollowsTheDetector(unittest.TestCase):
    """Stored face answers are reused only from the same working detector, and a failed look is never stored."""

    FACE = {"method": "opencv_haar", "facesDetected": 1, "recommendedAnchor": {"x": 0.6, "eyeLineY": 0.3},
            "faces": [{"x": 0.5, "y": 0.16, "w": 0.2, "h": 0.28, "centerX": 0.6, "eyeLineY": 0.3}]}
    NONE = {"method": "opencv_haar", "facesDetected": 0, "recommendedAnchor": {"x": 0.5, "eyeLineY": 0.32}}
    FAILED = {"method": "fallback", "facesDetected": 0, "recommendedAnchor": {"x": 0.5, "eyeLineY": 0.32},
              "detectorProblem": "Face detection failed on this frame (RuntimeError: detector stopped)",
              "detectorError": "RuntimeError: detector stopped"}

    def setUp(self):
        import tempfile
        from types import SimpleNamespace
        from engine import inspect_media
        self.im = inspect_media
        self.saved = dict(inspect_media._FACE_MODEL)
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        media = root / "clip.mp4"
        media.write_bytes(b"not a real video")
        (root / "cache").mkdir()
        self.ctx = SimpleNamespace(media=media, cache=root / "cache")
        self.working("4.12.0")

    def tearDown(self):
        self.im._FACE_MODEL.clear()
        self.im._FACE_MODEL.update(self.saved)
        self.tmp.cleanup()

    def working(self, version: str) -> None:
        self.im._FACE_MODEL.clear()
        self.im._FACE_MODEL.update(clf=object(), why=None, version=version)

    def broken(self) -> None:
        self.im._FACE_MODEL.clear()
        self.im._FACE_MODEL.update(clf=None, why="OpenCV 5.1.0 is installed but face detection is unavailable "
                                               "(this build has no CascadeClassifier)", version="5.1.0")

    def faces(self, *answers):
        from unittest import mock
        return mock.patch.object(self.im, "detect_faces", side_effect=list(answers))

    def test_an_answer_stored_before_a_repair_is_not_reused(self):
        import hashlib
        import json
        media = self.ctx.media
        old = hashlib.sha1(f"{media.resolve()}|{media.stat().st_mtime_ns}|1.0".encode()).hexdigest()[:16]
        (self.ctx.cache / "faces.json").write_text(json.dumps({old: None}))
        with self.faces(self.FACE):
            self.assertEqual(compose._faces(self.ctx, 1.0), (0.6, 0.3))
            self.assertEqual(compose._face_box(self.ctx, 1.0), (0.5, 0.16, 0.2, 0.28))

    def test_a_new_detector_looks_again(self):
        with self.faces(self.NONE, self.FACE) as det:
            self.assertIsNone(compose._faces(self.ctx, 1.0))
            self.assertIsNone(compose._faces(self.ctx, 1.0), "the same detector reuses its answer")
            self.assertEqual(det.call_count, 1)
            self.working("4.13.0")
            self.assertEqual(compose._faces(self.ctx, 1.0), (0.6, 0.3))

    def test_no_detector_stores_nothing(self):
        self.broken()
        with self.faces() as det:
            self.assertIsNone(compose._faces(self.ctx, 1.0))
            self.assertEqual(det.call_count, 0)
        self.assertFalse((self.ctx.cache / "faces.json").exists())
        self.working("4.12.0")
        with self.faces(self.FACE):
            self.assertEqual(compose._faces(self.ctx, 1.0), (0.6, 0.3))

    def test_a_failed_look_is_not_stored_and_its_reason_reaches_the_plan(self):
        with self.faces(self.FAILED, self.FACE):
            self.assertIsNone(compose._faces(self.ctx, 1.0))
            note = compose.face_problem_note(self.ctx)
            self.assertIn("1 of 1", note)
            self.assertIn("RuntimeError: detector stopped", note)
            self.assertIn("vibe-edit setup opencv --confirm", note)
            self.assertEqual(compose._faces(self.ctx, 1.0), (0.6, 0.3), "the next render looks again")
        self.assertIn("1 of 2", compose.face_problem_note(self.ctx))

    def test_no_problem_note_when_detection_worked(self):
        with self.faces(self.FACE):
            compose._faces(self.ctx, 1.0)
        self.assertIsNone(compose.face_problem_note(self.ctx))

    def test_a_frame_that_cannot_be_read_counts_as_a_failed_look(self):
        with self.faces(compose.EngineError("No frame could be read. Check the video file.")):
            self.assertIsNone(compose._faces(self.ctx, 1.0))
        note = compose.face_problem_note(self.ctx)
        self.assertIsNotNone(note)
        self.assertIn("1 of 1", note)
        self.assertIn("No frame could be read", note)
        self.assertIn("fixed center", note)
        self.assertFalse(json_has_cache_entries(self.ctx.cache))

    def test_a_failure_beside_a_found_face_does_not_claim_a_center_crop(self):
        with self.faces(self.FACE, self.FAILED):
            self.assertEqual(compose._faces(self.ctx, 1.0), (0.6, 0.3))
            self.assertIsNone(compose._faces(self.ctx, 3.0))
        note = compose.face_problem_note(self.ctx)
        self.assertIn("1 of 2", note)
        self.assertIn("RuntimeError: detector stopped", note)
        self.assertNotIn("center", note)
        self.assertIn("no face position", note)


@unittest.skipUnless(__import__("shutil").which("ffmpeg"), "FFmpeg is not on PATH")
class DetectionErrorInARender(unittest.TestCase):
    """A face model that loads but fails on each frame keeps the center crop and the render says why."""

    def test_render_notes_carry_the_detection_error(self):
        import tempfile
        from unittest import mock
        from engine import inspect_media
        from engine.common import ffmpeg

        class Throws:
            def detectMultiScale(self, *a, **kw):
                raise RuntimeError("detector stopped")

        saved = dict(inspect_media._FACE_MODEL)
        try:
            inspect_media._FACE_MODEL.clear()
            inspect_media._FACE_MODEL.update(clf=Throws(), why=None, version="4.12.0")
            with tempfile.TemporaryDirectory() as tmpd:
                tmp = Path(tmpd)
                src = tmp / "wide.mp4"
                ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=192x108:r=30:d=2", "-f", "lavfi", "-i",
                        "sine=f=440:r=48000:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
                        "-shortest", str(src)])
                doc = {"source": str(src), "mix": {"width": 108, "height": 192, "reframe": "face"}}
                try:
                    import cv2  # noqa: F401
                except ImportError:
                    cv2 = None
                if cv2 is None:
                    # detect_faces reads the frame with OpenCV; without it, a stand-in raises the same way.
                    with mock.patch.object(inspect_media, "detect_faces", return_value=FaceCacheFollowsTheDetector.FAILED):
                        res = compose.render_plan(doc, tmp / "out.mp4", cache=tmp / "cache")
                else:
                    res = compose.render_plan(doc, tmp / "out.mp4", cache=tmp / "cache")
                self.assertFalse(json_has_cache_entries(tmp / "cache"))
        finally:
            inspect_media._FACE_MODEL.clear()
            inspect_media._FACE_MODEL.update(saved)
        notes = " ".join(n["note"] for n in res["notes"])
        self.assertIn("RuntimeError: detector stopped", notes)
        self.assertIn("fixed center", notes)


def json_has_cache_entries(cache: Path) -> bool:
    import json
    store = cache / "faces.json"
    return store.is_file() and bool(json.loads(store.read_text()))


if __name__ == "__main__":
    unittest.main()
