import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from engine import review_copy
from engine.common import EngineError, ffmpeg, probe


class ReviewCopyTests(unittest.TestCase):
    def test_phone_falls_back_to_audio_and_checks_actual_bytes(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "source.mp4"
            out = Path(folder) / "phone.mp4"
            ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=320x180:d=2", "-f", "lavfi", "-i", "sine=d=2",
                    "-ac", "2", "-c:a", "aac", "-c:v", "libx264", str(source)])
            # A small budget exercises the same fallback as a long recording.
            with patch.object(review_copy, "PHONE_LIMIT", 50_000):
                result = review_copy.make_copy(source, out, "phone")
                self.assertTrue(result["audioOnly"])
                self.assertLess(out.stat().st_size, review_copy.PHONE_LIMIT)
                self.assertFalse(probe(out)["hasVideo"])
                self.assertEqual(probe(out)["channels"], 1)
            with patch.object(review_copy, "PHONE_LIMIT", 1):
                with self.assertRaisesRegex(EngineError, "shorter range"):
                    review_copy.make_copy(source, out, "phone")

    def test_unavailable_hardware_retries_with_software(self):
        with patch.object(review_copy, "encoders", return_value={"h264_nvenc", "libx264"}), \
                patch.dict("os.environ", {"VIBE_ENCODER": "hardware"}), \
                patch.object(review_copy, "ffmpeg", side_effect=[EngineError("unavailable"), None]) as run:
            review_copy._video(Path("in.mp4"), Path("out.mp4"), 1080, 10_000_000, ["-an"])
        self.assertIn("h264_nvenc", run.call_args_list[0].args[0])
        self.assertIn("libx264", run.call_args_list[1].args[0])
        self.assertIn("10000000", run.call_args_list[1].args[0])

    def test_non_macos_auto_mode_skips_hardware_encoders(self):
        with patch.object(review_copy, "encoders", return_value={"h264_nvenc", "h264_qsv", "h264_amf", "libx264"}), \
                patch.object(review_copy.common, "_PLATFORM", "windows"), \
                patch.dict("os.environ", {"VIBE_ENCODER": "auto"}, clear=False), \
                patch.object(review_copy, "ffmpeg", return_value=None) as run:
            review_copy._video(Path("in.mp4"), Path("out.mp4"), 1080, 10_000_000, ["-an"])
        self.assertEqual(run.call_count, 1)
        self.assertIn("libx264", run.call_args_list[0].args[0])
