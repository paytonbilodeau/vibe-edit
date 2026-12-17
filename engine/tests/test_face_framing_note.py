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


if __name__ == "__main__":
    unittest.main()
