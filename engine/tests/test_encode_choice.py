import json
import os
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from engine import common, encode_choice
from engine.common import EngineError


def fresh():
    """Each test starts with nothing remembered in this process."""
    encode_choice._memo.clear()
    encode_choice._failed.clear()


class DecideTests(unittest.TestCase):
    def test_cut_render_takes_software_only_when_clearly_faster(self):
        self.assertEqual(encode_choice.decide({"videotoolbox": 50, "software": 150}, "cut"), "software")
        self.assertEqual(encode_choice.decide({"videotoolbox": 50, "software": 62.5}, "cut"), "software")
        self.assertEqual(encode_choice.decide({"videotoolbox": 50, "software": 60}, "cut"), "videotoolbox")
        self.assertEqual(encode_choice.decide({"videotoolbox": 80, "software": 40}, "cut"), "videotoolbox")

    def test_filtered_render_needs_a_wider_software_lead(self):
        # The filters share the processor with the encoder, so the test lead must be larger.
        self.assertEqual(encode_choice.decide({"videotoolbox": 50, "software": 150}, "filtered"), "software")
        self.assertEqual(encode_choice.decide({"videotoolbox": 50, "software": 87.5}, "filtered"), "software")
        self.assertEqual(encode_choice.decide({"videotoolbox": 50, "software": 80}, "filtered"), "videotoolbox")
        self.assertEqual(encode_choice.decide({"videotoolbox": 50, "software": 80}, "cut"), "software")
        self.assertEqual(encode_choice.decide({"nvenc": 300, "qsv": 120, "software": 90}, "filtered"), "nvenc")
        self.assertEqual(encode_choice.decide({"videotoolbox": 50, "software": 150}, "unknown"), "software")
        self.assertEqual(encode_choice.decide({"videotoolbox": 50, "software": 80}, "unknown"), "videotoolbox")

    def test_no_working_hardware_means_software(self):
        self.assertEqual(encode_choice.decide({}, "cut"), "software")
        self.assertEqual(encode_choice.decide({"software": 90}, "filtered"), "software")

    def test_modes_override_the_measurement(self):
        fps = {"videotoolbox": 50, "software": 150}
        self.assertEqual(encode_choice.decide(fps, "cut", "hardware"), "videotoolbox")
        self.assertEqual(encode_choice.decide(fps, "filtered", "software"), "software")

    def test_environment_selects_the_mode(self):
        with patch.dict("os.environ", {"VIBE_NO_HW": "1", "VIBE_ENCODER": "hardware"}):
            self.assertEqual(encode_choice._mode(), "software")
        with patch.dict("os.environ", {"VIBE_NO_HW": "0", "VIBE_ENCODER": "Hardware"}):
            self.assertEqual(encode_choice._mode(), "hardware")
        with patch.dict("os.environ", {"VIBE_NO_HW": "0", "VIBE_ENCODER": "fastest"}):
            self.assertEqual(encode_choice._mode(), "auto")


class ArgsTests(unittest.TestCase):
    def test_every_candidate_names_its_encoder_and_a_pixel_format(self):
        for cid, (name, _) in encode_choice.HARDWARE.items():
            args = encode_choice.candidate_args(cid, 3840, 2160, 30.0)
            self.assertEqual(args[:2], ["-c:v", name])
            self.assertIn("-pix_fmt", args)
            self.assertEqual(len(args) % 2, 0, cid)
        self.assertEqual(encode_choice.candidate_args("software", 1, 1, 1)[:2], ["-c:v", "libx264"])

    def test_apple_hardware_uses_constant_quality_and_the_bitrate_form_scales(self):
        self.assertIn("-q:v", encode_choice.candidate_args("videotoolbox", 1920, 1080, 30.0))
        self.assertNotIn("-b:v", encode_choice.candidate_args("videotoolbox", 1920, 1080, 30.0))
        small = encode_choice.candidate_args("videotoolbox-bitrate", 1280, 720, 30.0)
        large = encode_choice.candidate_args("videotoolbox-bitrate", 3840, 2160, 30.0)
        self.assertLess(int(small[small.index("-b:v") + 1]), int(large[large.index("-b:v") + 1]))

    def test_software_is_used_when_hardware_is_not_wanted(self):
        fresh()
        with patch.object(common, "encoders", return_value={"libx264", "h264_videotoolbox", "h264_nvenc"}):
            with patch.object(encode_choice, "measure", side_effect=AssertionError("no test encode expected")):
                self.assertEqual(encode_choice.encoder_args(1920, 1080, 30.0, prefer_hw=False)[:2], ["-c:v", "libx264"])
                with patch.dict("os.environ", {"VIBE_NO_HW": "1"}):
                    self.assertEqual(encode_choice.encoder_args(1920, 1080, 30.0)[:2], ["-c:v", "libx264"])

    def test_mpeg4_remains_the_last_resort(self):
        fresh()
        with patch.object(common, "encoders", return_value={"mpeg4"}):
            self.assertEqual(encode_choice.encoder_args(640, 360, 30.0)[:2], ["-c:v", "mpeg4"])


class CacheLocationTests(unittest.TestCase):
    def test_saved_in_the_library_or_else_the_temporary_folder(self):
        with patch.dict(os.environ, {"VIBE_EDIT_HOME": "/library"}):
            self.assertEqual(encode_choice.cache_file(), Path("/library") / "cache" / encode_choice.CACHE_NAME)
        env = {k: v for k, v in os.environ.items() if k != "VIBE_EDIT_HOME"}
        with patch.dict(os.environ, env, clear=True):
            self.assertEqual(encode_choice.cache_file().parent, Path(tempfile.gettempdir()) / "vibe-edit")


class MeasureTests(unittest.TestCase):
    def setUp(self):
        fresh()
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.cache = Path(self.folder.name) / encode_choice.CACHE_NAME
        for target, value in ((encode_choice, {"cache_file": lambda: self.cache}),):
            for name, replacement in value.items():
                patcher = patch.object(target, name, replacement)
                patcher.start()
                self.addCleanup(patcher.stop)
        patcher = patch.object(common, "_PLATFORM", "macos")
        patcher.start()
        self.addCleanup(patcher.stop)
        patcher = patch.object(common, "encoders", return_value={"libx264", "h264_videotoolbox"})
        patcher.start()
        self.addCleanup(patcher.stop)
        patcher = patch.object(encode_choice, "_busy", return_value=False)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_measures_once_then_reads_the_saved_answer(self):
        speeds = {"videotoolbox": 52.0, "software": 80.0}
        with patch.object(encode_choice, "_time_encode", side_effect=lambda cid, w, h: speeds[cid]) as timed:
            entry = encode_choice.measure(3840, 2160)
            self.assertEqual(entry["fps"], speeds)
            self.assertEqual(timed.call_count, 2)  # the bitrate form is skipped when constant quality works
            self.assertEqual(encode_choice.choose(3840, 2160, "cut"), "software")
            self.assertEqual(encode_choice.choose(3840, 2160, "filtered"), "videotoolbox")
        saved = json.loads(self.cache.read_text())
        self.assertEqual(saved["sizes"]["3840x2160"]["fps"], speeds)
        fresh()  # a new process
        with patch.object(encode_choice, "_time_encode", side_effect=AssertionError("should read the saved answer")):
            self.assertEqual(encode_choice.measure(3840, 2160)["fps"], speeds)

    def test_bitrate_form_is_tried_when_constant_quality_is_refused(self):
        speeds = {"videotoolbox": None, "videotoolbox-bitrate": 48.0, "software": 40.0}
        with patch.object(encode_choice, "_time_encode", side_effect=lambda cid, w, h: speeds[cid]):
            self.assertEqual(encode_choice.choose(1920, 1080, "cut"), "videotoolbox-bitrate")

    def test_software_is_not_timed_when_no_hardware_works(self):
        with patch.object(encode_choice, "_time_encode", return_value=None) as timed:
            self.assertEqual(encode_choice.choose(1920, 1080, "cut"), "software")
        self.assertNotIn("software", [call.args[0] for call in timed.call_args_list])

    def test_old_answers_and_another_ffmpeg_are_measured_again(self):
        with patch.object(encode_choice, "_time_encode", return_value=60.0):
            encode_choice.measure(1920, 1080)
        saved = json.loads(self.cache.read_text())
        saved["sizes"]["1920x1080"]["at"] = time.time() - encode_choice.KEEP_SEC - 5
        self.cache.write_text(json.dumps(saved))
        fresh()
        with patch.object(encode_choice, "_time_encode", return_value=70.0) as timed:
            self.assertEqual(encode_choice.measure(1920, 1080)["fps"]["videotoolbox"], 70.0)
            self.assertTrue(timed.called)
        fresh()
        with patch.object(encode_choice, "_machine_key", return_value="another ffmpeg"), \
                patch.object(encode_choice, "_time_encode", return_value=80.0) as timed:
            self.assertEqual(encode_choice.measure(1920, 1080)["fps"]["videotoolbox"], 80.0)
            self.assertTrue(timed.called)

    def test_an_answer_measured_on_a_busy_computer_expires_in_a_day(self):
        with patch.object(encode_choice, "_busy", return_value=True), \
                patch.object(encode_choice, "_time_encode", return_value=60.0):
            self.assertTrue(encode_choice.measure(1280, 720)["busy"])
        saved = json.loads(self.cache.read_text())
        saved["sizes"]["1280x720"]["at"] = time.time() - encode_choice.KEEP_BUSY_SEC - 5
        self.cache.write_text(json.dumps(saved))
        fresh()
        with patch.object(encode_choice, "_time_encode", return_value=90.0) as timed:
            encode_choice.measure(1280, 720)
            self.assertTrue(timed.called)

    def test_expected_reads_the_saved_answer_without_a_test(self):
        with patch.object(encode_choice, "_time_encode", side_effect=AssertionError("must not run a test")):
            self.assertEqual(encode_choice.expected(1920, 1080), "videotoolbox")  # nothing saved: first working hardware
        speeds = {"videotoolbox": 50.0, "software": 150.0}
        with patch.object(encode_choice, "_time_encode", side_effect=lambda cid, w, h: speeds[cid]):
            encode_choice.measure(1920, 1080)
        fresh()
        with patch.object(encode_choice, "_time_encode", side_effect=AssertionError("must not run a test")):
            self.assertEqual(encode_choice.expected(1920, 1080, "filtered"), "software")
            self.assertEqual(encode_choice.expected(1921, 1081, "cut"), "software")  # odd sizes share the even entry
            with patch.dict(os.environ, {"VIBE_ENCODER": "hardware"}):
                self.assertEqual(encode_choice.expected(1920, 1080), "videotoolbox")
            with patch.dict(os.environ, {"VIBE_NO_HW": "1"}):
                self.assertEqual(encode_choice.expected(1920, 1080), "software")

    def test_an_unwritable_folder_does_not_stop_a_render(self):
        blocked = Path(self.folder.name) / "file-not-folder"
        blocked.write_text("x")
        with patch.object(encode_choice, "cache_file", lambda: blocked / encode_choice.CACHE_NAME), \
                patch.object(encode_choice, "_time_encode", return_value=60.0):
            self.assertEqual(encode_choice.choose(1920, 1080, "filtered"), "videotoolbox")

    def test_odd_sizes_are_tested_at_an_even_size(self):
        seen = []
        with patch.object(encode_choice, "_time_encode", side_effect=lambda cid, w, h: seen.append((w, h)) or 50.0):
            encode_choice.measure(1081, 1919)
        self.assertEqual(set(seen), {(1080, 1918)})


class DecoderTests(unittest.TestCase):
    INFO = {"hasVideo": True, "videoCodec": "hevc", "width": 1728, "height": 3072, "pixFmt": "yuv420p10le",
            "durationSec": 60.0}

    def setUp(self):
        fresh()
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        cache = Path(self.folder.name) / encode_choice.CACHE_NAME
        for target, name, value in ((encode_choice, "cache_file", lambda: cache), (common, "_PLATFORM", "macos"),
                                    (encode_choice, "_busy", lambda: False)):
            patcher = patch.object(target, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_hardware_decode_only_when_measured_faster(self):
        with patch.object(encode_choice, "_time_decode", side_effect=lambda src, start, extra: 1.0 if extra else 1.5):
            self.assertEqual(encode_choice.decoder_args("in.mov", self.INFO), ["-hwaccel", "videotoolbox"])
        fresh()
        h264 = {**self.INFO, "videoCodec": "h264", "pixFmt": "yuv420p"}
        with patch.object(encode_choice, "_time_decode", side_effect=lambda src, start, extra: 2.0 if extra else 0.4):
            self.assertEqual(encode_choice.decoder_args("in.mp4", h264), [])
        fresh()  # a new process reads both saved answers without another test
        with patch.object(encode_choice, "_time_decode", side_effect=AssertionError("should read the saved answer")):
            self.assertEqual(encode_choice.decoder_args("other.mov", self.INFO), ["-hwaccel", "videotoolbox"])
            self.assertEqual(encode_choice.decoder_args("other.mp4", h264), [])

    def test_a_failed_hardware_test_keeps_software_decode(self):
        with patch.object(encode_choice, "_time_decode", side_effect=lambda src, start, extra: None if extra else 1.0):
            self.assertEqual(encode_choice.decoder_args("in.mov", self.INFO), [])

    def test_other_platforms_and_software_mode_are_untouched(self):
        with patch.object(encode_choice, "_time_decode", side_effect=AssertionError("no test expected")):
            with patch.object(common, "_PLATFORM", "windows"):
                self.assertEqual(encode_choice.decoder_args("in.mov", self.INFO), [])
            with patch.dict("os.environ", {"VIBE_NO_HW": "1"}):
                self.assertEqual(encode_choice.decoder_args("in.mov", self.INFO), [])
            self.assertEqual(encode_choice.decoder_args("in.wav", {"hasVideo": False}), [])


class FallbackTests(unittest.TestCase):
    def setUp(self):
        fresh()
        patcher = patch.object(common, "encoders", return_value={"libx264", "h264_videotoolbox", "h264_nvenc"})
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_swaps_only_settings_written_here(self):
        for cid in encode_choice.HARDWARE:
            args = ["-i", "in.mp4", "-map", "[vout]", *encode_choice.candidate_args(cid, 3840, 2160, 60.0),
                    "-r", "30/1", "-movflags", "+faststart", "out.mp4"]
            swapped = encode_choice.software_fallback(args)
            self.assertEqual(swapped, ["-i", "in.mp4", "-map", "[vout]", *encode_choice.software_args(),
                                       "-r", "30/1", "-movflags", "+faststart", "out.mp4"], cid)

    def test_leaves_a_command_with_its_own_bitrate_alone(self):
        # a review copy sets a strict size limit; the software settings here would drop it
        args = ["-i", "in.mp4", "-c:v", "h264_videotoolbox", "-pix_fmt", "yuv420p", "-b:v", "2000000",
                "-maxrate", "2000000", "-bufsize", "4000000", "out.mp4"]
        self.assertIsNone(encode_choice.software_fallback(args))
        self.assertIsNone(encode_choice.software_fallback(["-i", "in.mp4", *encode_choice.software_args(), "out.mp4"]))

    def test_ffmpeg_runs_a_refused_render_again_on_software(self):
        args = ["-i", "in.mp4", *encode_choice.candidate_args("videotoolbox", 1920, 1080, 30.0), "out.mp4"]
        calls = []

        def fake_run(cmd, **kw):
            calls.append(cmd)
            if "h264_videotoolbox" in cmd:
                raise EngineError("command failed (1): ffmpeg ...\nError while opening encoder")
            return "ok"

        with patch.object(common, "run", side_effect=fake_run):
            self.assertEqual(common.ffmpeg(args), "ok")
        self.assertEqual(len(calls), 2)
        self.assertIn("libx264", calls[1])
        self.assertNotIn("h264_videotoolbox", calls[1])
        # the encoder is not offered again in this run
        with patch.object(common, "_PLATFORM", "macos"):
            self.assertEqual(encode_choice._candidates(), [])

    def test_first_error_is_reported_when_both_attempts_fail(self):
        args = ["-i", "missing.mp4", *encode_choice.candidate_args("nvenc", 1920, 1080, 30.0), "out.mp4"]

        def fake_run(cmd, **kw):
            raise EngineError("command failed (1): ffmpeg ...\n" + ("first" if "h264_nvenc" in cmd else "second"))

        with patch.object(common, "run", side_effect=fake_run):
            with self.assertRaisesRegex(EngineError, "first"):
                common.ffmpeg(args)

    def test_timeouts_and_plain_commands_are_not_retried(self):
        hardware = ["-i", "in.mp4", *encode_choice.candidate_args("videotoolbox", 1920, 1080, 30.0), "out.mp4"]
        with patch.object(common, "run", side_effect=EngineError("command timed out after 5s: ffmpeg")) as run:
            with self.assertRaises(EngineError):
                common.ffmpeg(hardware)
            self.assertEqual(run.call_count, 1)
        with patch.object(common, "run", side_effect=EngineError("command failed (1): ffmpeg")) as run:
            with self.assertRaises(EngineError):
                common.ffmpeg(["-i", "in.mp4", *encode_choice.software_args(), "out.mp4"])
            self.assertEqual(run.call_count, 1)


class RealEncodeTests(unittest.TestCase):
    def test_the_software_encoder_reports_a_speed(self):
        if "libx264" not in common.encoders():
            self.skipTest("this FFmpeg has no libx264")
        speed = encode_choice._time_encode("software", 320, 180)
        self.assertIsNotNone(speed)
        self.assertGreater(speed, 1)

    def test_a_missing_encoder_reports_none(self):
        with patch.object(encode_choice, "candidate_args", return_value=["-c:v", "no_such_encoder"]):
            self.assertIsNone(encode_choice._time_encode("nvenc", 320, 180))


if __name__ == "__main__":
    unittest.main()
