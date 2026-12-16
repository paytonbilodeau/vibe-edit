import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from engine import common, motion_render, qa_checks


class Measurements(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)

    def test_strict_measurements(self):
        report = {"nested": [{"peak": float("-inf"), "gain": float("inf")}], "levels": [float("nan")]}
        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            common.emit(report)
        output = self.root / "report.json"
        common.write_json(output, report)
        for text in [stdout.getvalue(), output.read_text()]:
            parsed = json.loads(text, parse_constant=self.fail)
            self.assertIsNone(parsed["nested"][0]["peak"])
            self.assertIsNone(parsed["nested"][0]["gain"])
            self.assertEqual(parsed["levels"], [None])
            self.assertIn("nested[0].peak", parsed["measurementReasons"])

    def test_unavailable_loudness(self):
        for sound, reason in [("anullsrc=d=1", "silent"), ("sine=d=0.2", "short")]:
            with self.subTest(sound=sound):
                clip = self.root / "clip.mp4"
                common.ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=160x90:d=1", "-f", "lavfi", "-i", sound,
                               "-shortest", "-c:v", "libx264", "-c:a", "aac", str(clip)])
                result = qa_checks.run_qa(clip, source=clip)
                json.dumps(result, allow_nan=False)
                audio = result["audioMetrics"]
                self.assertIsNone(audio["integratedLufs"])
                self.assertIn(reason, audio["unavailableReason"])
                if reason == "silent":
                    self.assertIsNone(audio["truePeakDbtp"])
                    self.assertTrue(result["passed"], result)
                else:
                    self.assertTrue(any("short" in item for item in result["failures"]))

    def test_default_wav_keeps_stereo(self):
        src = self.root / "stereo.wav"
        common.ffmpeg(["-f", "lavfi", "-i", "aevalsrc=0.2*sin(600*t)|0.3*sin(1200*t):d=1", str(src)])
        dest = self.root / "mix.wav"
        result = motion_render.export_wav_stem(src, dest)
        self.assertEqual(common.probe(dest)["channels"], 2)
        self.assertEqual(result["channels"], 2)
        self.assertEqual(motion_render.export_wav_stem(src, dest, "mono")["channels"], 1)

    def test_short_plate_checks_every_frame(self):
        plate = self.root / "plate.mov"
        common.ffmpeg(["-f", "lavfi", "-i", "color=black@0:s=160x90:r=30:d=0.2,format=yuva444p10le",
                       "-c:v", "prores_ks", "-profile:v", "4444", str(plate)])
        self.assertEqual(len(qa_checks._frame_stats(plate, alpha=True)), 6)
        self.assertIn("transparent", " ".join(qa_checks.blank_problems(plate)))
        with patch.object(qa_checks, "_frame_stats", return_value=[]):
            self.assertTrue(qa_checks.blank_problems(plate))
