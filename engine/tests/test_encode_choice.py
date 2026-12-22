import json
import os
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from engine import common, cut_engine, encode_choice
from engine.common import EngineError


def fresh():
    """Each test starts with nothing remembered in this process."""
    encode_choice._memo.clear()
    encode_choice._failed.clear()
    encode_choice._warned.clear()


class Isolated(unittest.TestCase):
    """Saved answers go to a folder of the test's own, never to the shared temporary folder or a library."""

    PLATFORM = "macos"
    ENCODERS = {"libx264", "h264_videotoolbox"}

    def setUp(self):
        fresh()
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.addCleanup(fresh)
        self.cache = Path(self.folder.name) / encode_choice.CACHE_NAME
        env = {k: v for k, v in os.environ.items() if k not in ("VIBE_ENCODER", "VIBE_NO_HW")}
        for patcher in (patch.object(encode_choice, "cache_file", lambda: self.cache),
                        patch.object(common, "_PLATFORM", self.PLATFORM),
                        patch.object(common, "encoders", return_value=set(self.ENCODERS)),
                        patch.object(encode_choice, "_busy", return_value=False),
                        patch.dict(os.environ, env, clear=True)):
            patcher.start()
            self.addCleanup(patcher.stop)

    def saved(self):
        return json.loads(self.cache.read_text())

    def recording(self, name="take.mp4", size=2048):
        path = Path(self.folder.name) / name
        path.write_bytes(b"0" * size)
        return path


INFO = {"hasVideo": True, "videoCodec": "h264", "width": 3840, "height": 2160, "pixFmt": "yuv420p",
        "durationSec": 300.0, "fps": 30.0}


class DecideTests(Isolated):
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
        for value in ("true", "TRUE", "yes", "on"):
            with patch.dict("os.environ", {"VIBE_NO_HW": value}):
                self.assertEqual(encode_choice._mode(), "software", value)
        with patch.dict("os.environ", {"VIBE_NO_HW": "0", "VIBE_ENCODER": "Hardware"}):
            self.assertEqual(encode_choice._mode(), "hardware")
        with patch.dict("os.environ", {"VIBE_NO_HW": "", "VIBE_ENCODER": " software "}):
            self.assertEqual(encode_choice._mode(), "software")

    def test_an_unknown_value_says_so_once_and_measures(self):
        with patch.dict("os.environ", {"VIBE_ENCODER": "fastest"}), patch.object(encode_choice, "log") as said:
            self.assertEqual(encode_choice._mode(), "auto")
            self.assertEqual(encode_choice._mode(), "auto")
        self.assertEqual(said.call_count, 1)
        self.assertIn("fastest", said.call_args.args[0])
        self.assertIn("auto, software or hardware", said.call_args.args[0])


class ArgsTests(Isolated):
    ENCODERS = {"libx264", "h264_videotoolbox", "h264_nvenc"}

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

    def test_apple_constant_quality_has_no_rate_limit_and_nvenc_keeps_its_ceiling(self):
        # A rate limit on the Apple encoder is not a ceiling: it made clean footage larger and grain softer.
        apple = encode_choice.candidate_args("videotoolbox", 1920, 1080, 30.0)
        self.assertNotIn("-maxrate", apple)
        self.assertNotIn("-bufsize", apple)
        args = encode_choice.candidate_args("nvenc", 1920, 1080, 30.0)
        cap = int(args[args.index("-maxrate") + 1])
        self.assertEqual(cap, encode_choice.rate_cap(1920, 1080, 30.0))
        self.assertEqual(int(args[args.index("-bufsize") + 1]), cap * 2)
        self.assertEqual(encode_choice.rate_cap(1920, 1080, 30.0), 24_883_200)  # inside H.264 level 4
        self.assertEqual(encode_choice.rate_cap(3840, 2160, 30.0), 99_532_800)
        self.assertEqual(encode_choice.rate_cap(3840, 2160, 60.0), 120_000_000)
        self.assertEqual(encode_choice.rate_cap(640, 360, 30.0), 8_000_000)
        self.assertEqual(encode_choice.rate_cap(1920, 1080, 12.0), encode_choice.rate_cap(1920, 1080, 24.0))

    def test_software_is_used_when_hardware_is_not_wanted(self):
        with patch.object(encode_choice, "measure", side_effect=AssertionError("no test encode expected")):
            self.assertEqual(encode_choice.encoder_args(1920, 1080, 30.0, prefer_hw=False)[:2], ["-c:v", "libx264"])
            with patch.dict("os.environ", {"VIBE_NO_HW": "1"}):
                self.assertEqual(encode_choice.encoder_args(1920, 1080, 30.0)[:2], ["-c:v", "libx264"])

    def test_mpeg4_remains_the_last_resort(self):
        with patch.object(common, "encoders", return_value={"mpeg4"}):
            self.assertEqual(encode_choice.encoder_args(640, 360, 30.0)[:2], ["-c:v", "mpeg4"])


class OtherPlatformTests(Isolated):
    PLATFORM = "windows"
    ENCODERS = {"libx264", "h264_nvenc", "h264_qsv"}

    def test_hardware_is_opt_in_where_it_is_not_tested(self):
        with patch.object(encode_choice, "_time_encode", side_effect=AssertionError("no test encode expected")):
            self.assertEqual(encode_choice._candidates(), [])
            self.assertEqual(encode_choice.choose(1920, 1080, "filtered"), "software")
            self.assertEqual(encode_choice.expected(1920, 1080), "software")
            self.assertEqual(encode_choice.encoder_args(1920, 1080, 30.0)[:2], ["-c:v", "libx264"])
        self.assertFalse(self.cache.exists())  # nothing saved that a later opt-in would trust

    def test_the_switch_turns_hardware_on(self):
        speeds = {"nvenc": 240.0, "qsv": 90.0, "software": 300.0}
        with patch.dict(os.environ, {"VIBE_ENCODER": "hardware"}), \
                patch.object(encode_choice, "_time_encode", side_effect=lambda cid, *a: speeds[cid]):
            self.assertEqual(encode_choice._candidates(), ["nvenc", "qsv"])
            self.assertEqual(encode_choice.choose(1920, 1080, "filtered"), "nvenc")
        fresh()
        with patch.object(encode_choice, "_time_encode", side_effect=AssertionError("no test encode expected")):
            self.assertEqual(encode_choice.choose(1920, 1080, "filtered"), "software")  # back to the default


class CacheLocationTests(unittest.TestCase):
    def test_saved_in_the_library_or_else_the_temporary_folder(self):
        with patch.dict(os.environ, {"VIBE_EDIT_HOME": "/library"}):
            self.assertEqual(encode_choice.cache_file(), Path("/library") / "cache" / encode_choice.CACHE_NAME)
        env = {k: v for k, v in os.environ.items() if k != "VIBE_EDIT_HOME"}
        with patch.dict(os.environ, env, clear=True):
            self.assertEqual(encode_choice.cache_file().parent, Path(tempfile.gettempdir()) / "vibe-edit")


class MeasureTests(Isolated):
    def test_measures_once_then_reads_the_saved_answer(self):
        speeds = {"videotoolbox": 52.0, "software": 80.0}
        with patch.object(encode_choice, "_time_encode", side_effect=lambda cid, *a: speeds[cid]) as timed:
            entry = encode_choice.measure(3840, 2160)
            self.assertEqual(entry["fps"], speeds)
            self.assertEqual(timed.call_count, 2)  # the bitrate form is skipped when constant quality works
            self.assertEqual(encode_choice.choose(3840, 2160, "cut"), "software")
            self.assertEqual(encode_choice.choose(3840, 2160, "filtered"), "videotoolbox")
        self.assertEqual(self.saved()["sizes"]["3840x2160"]["fps"], speeds)
        fresh()  # a new process
        with patch.object(encode_choice, "_time_encode", side_effect=AssertionError("should read the saved answer")):
            self.assertEqual(encode_choice.measure(3840, 2160)["fps"], speeds)

    def test_bitrate_form_is_tried_when_constant_quality_is_refused(self):
        speeds = {"videotoolbox": None, "videotoolbox-bitrate": 48.0, "software": 40.0}
        with patch.object(encode_choice, "_time_encode", side_effect=lambda cid, *a: speeds[cid]):
            self.assertEqual(encode_choice.choose(1920, 1080, "cut"), "videotoolbox-bitrate")

    def test_software_is_not_timed_when_no_hardware_works(self):
        with patch.object(encode_choice, "_time_encode", return_value=None) as timed:
            self.assertEqual(encode_choice.choose(1920, 1080, "cut"), "software")
        self.assertNotIn("software", [call.args[0] for call in timed.call_args_list])
        fresh()  # and broken hardware is not tested again on every render
        with patch.object(encode_choice, "_time_encode", side_effect=AssertionError("should read the saved answer")):
            self.assertEqual(encode_choice.choose(1920, 1080, "cut"), "software")

    def test_old_answers_and_another_ffmpeg_are_measured_again(self):
        with patch.object(encode_choice, "_time_encode", return_value=60.0):
            encode_choice.measure(1920, 1080)
        saved = self.saved()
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
        saved = self.saved()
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
        with patch.object(encode_choice, "_time_encode", side_effect=lambda cid, *a: speeds[cid]):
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
                patch.object(encode_choice.time, "sleep", side_effect=AssertionError("no other render to wait for")), \
                patch.object(encode_choice, "_time_encode", return_value=60.0):
            self.assertEqual(encode_choice.choose(1920, 1080, "filtered"), "videotoolbox")
        self.assertEqual(blocked.read_text(), "x")

    def test_a_directory_at_the_lock_path_is_left_alone_without_waiting(self):
        lock = self.cache.with_suffix(".lock")
        lock.mkdir()
        with patch.object(encode_choice.time, "sleep", side_effect=AssertionError("not a lock file")), \
                patch.object(encode_choice, "_time_encode", return_value=60.0):
            self.assertEqual(encode_choice.choose(1920, 1080, "filtered"), "videotoolbox")
        self.assertTrue(lock.is_dir())

    def test_an_unremovable_stale_lock_does_not_spin(self):
        lock = self.cache.with_suffix(".lock")
        lock.write_text("old")
        old = time.time() - encode_choice.LOCK_STALE_SEC - 10
        os.utime(lock, (old, old))
        with patch.object(Path, "unlink", side_effect=[PermissionError(), AssertionError("retried unlink")]), \
                patch.object(encode_choice.time, "sleep", side_effect=AssertionError("lock is stale")), \
                encode_choice._measuring():
            pass
        self.assertEqual(lock.read_text(), "old")

    def test_odd_sizes_are_tested_at_an_even_size(self):
        seen = []
        with patch.object(encode_choice, "_time_encode", side_effect=lambda cid, w, h, *a: seen.append((w, h)) or 50.0):
            encode_choice.measure(1081, 1919)
        self.assertEqual(set(seen), {(1080, 1918)})

    def test_a_damaged_file_counts_as_nothing_saved(self):
        now = time.time()
        damaged = [
            "not json",
            json.dumps([1, 2, 3]),
            json.dumps({"version": encode_choice.CACHE_VERSION, "machine": encode_choice._machine_key(),
                        "sizes": {"1920x1080": {"fps": {"videotoolbox": 60.0}, "at": "yesterday"}}}),
            json.dumps({"version": encode_choice.CACHE_VERSION, "machine": encode_choice._machine_key(),
                        "sizes": {"1920x1080": {"fps": ["videotoolbox"], "tried": "all", "at": now}}}),
            json.dumps({"version": encode_choice.CACHE_VERSION, "machine": encode_choice._machine_key(),
                        "sizes": {"1920x1080": "fast"}, "failed": {"videotoolbox": "never"}, "sources": 7}),
            json.dumps({"version": encode_choice.CACHE_VERSION, "machine": encode_choice._machine_key(),
                        "sizes": {"1920x1080": {"fps": {"videotoolbox": "quick", "software": None,
                                                        "made-up": 900}, "tried": ["videotoolbox", 4], "at": now}}}),
        ]
        for text in damaged:
            fresh()
            self.cache.write_text(text)
            with patch.object(encode_choice, "_time_encode", return_value=64.0) as timed:
                self.assertEqual(encode_choice.choose(1920, 1080, "filtered"), "videotoolbox", text)
                self.assertEqual(encode_choice.expected(1920, 1080), "videotoolbox", text)
            self.assertTrue(timed.called, text)
            self.assertEqual(self.saved()["sizes"]["1920x1080"]["fps"]["videotoolbox"], 64.0, text)

    def test_a_failed_save_leaves_no_temporary_file(self):
        with patch.object(encode_choice.os, "replace", side_effect=OSError("held open")), \
                patch.object(encode_choice, "_time_encode", return_value=60.0):
            self.assertEqual(encode_choice.choose(1920, 1080, "filtered"), "videotoolbox")
        self.assertEqual(list(Path(self.folder.name).iterdir()), [])

    def test_two_renders_keep_each_others_answers(self):
        with patch.object(encode_choice, "_time_encode", return_value=60.0):
            encode_choice.measure(1920, 1080)
            other = self.saved()
            other["sizes"]["1280x720"] = {"fps": {"videotoolbox": 99.0}, "tried": ["videotoolbox"], "at": time.time()}
            self.cache.write_text(json.dumps(other))  # another process saved while this one was measuring
            encode_choice.measure(3840, 2160)
        self.assertEqual(sorted(self.saved()["sizes"]), ["1280x720", "1920x1080", "3840x2160"])

    def test_a_saved_answer_that_missed_an_encoder_is_measured_again(self):
        self.cache.write_text(json.dumps({
            "version": encode_choice.CACHE_VERSION, "machine": encode_choice._machine_key(),
            "sizes": {"1920x1080": {"fps": {}, "tried": [], "at": time.time()}}}))
        with patch.object(encode_choice, "_time_encode", return_value=60.0) as timed:
            self.assertEqual(encode_choice.choose(1920, 1080, "filtered"), "videotoolbox")
        self.assertTrue(timed.called)

    def test_startup_time_is_subtracted_and_one_formula_scores_all_candidates(self):
        # 1 frame takes 0.5 s of startup; 101 frames take 1.5 s -> steady rate is (101-1)/(1.5-0.5) = 100 fps.
        with patch.object(encode_choice, "_test_frames", return_value=101), \
                patch.object(encode_choice, "_encode_seconds", side_effect=[0.5, 1.5]):
            self.assertEqual(encode_choice._time_encode("videotoolbox", 1920, 1080), 100.0)

        # When one encoder is too quick for the steady formula (startup > 80% of whole), every encoder uses plain rate.
        runs = {("videotoolbox", 1): 0.45, ("videotoolbox", 100): 0.50,
                ("software", 1): 0.10, ("software", 100): 1.10}
        with patch.object(encode_choice, "_test_frames", return_value=100), \
                patch.object(encode_choice, "_encode_seconds", side_effect=lambda cid, w, h, s, n: runs[(cid, n)]):
            entry = encode_choice.measure(1920, 1080)
        # Hardware plain rate: 100 / 0.50 = 200.0; software plain rate: 100 / 1.10 = 90.9 (not steady 99.0).
        self.assertEqual(entry["fps"], {"videotoolbox": 200.0, "software": 90.9})

    def test_concurrent_measure_waits_for_lock_and_reads_saved_answer(self):
        import threading
        lock = self.cache.with_suffix(".lock")
        lock.parent.mkdir(parents=True, exist_ok=True)
        lock.write_text("")

        def release():
            time.sleep(0.15)
            encode_choice._save(lambda d: d["sizes"].__setitem__("1920x1080", {
                "fps": {"videotoolbox": 88.0, "software": 60.0},
                "tried": ["videotoolbox", "videotoolbox-bitrate"],
                "at": time.time(), "busy": False,
            }))
            lock.unlink(missing_ok=True)

        worker = threading.Thread(target=release)
        worker.start()
        try:
            with patch.object(encode_choice, "_time_encode", side_effect=AssertionError("should reuse locked answer")):
                entry = encode_choice.measure(1920, 1080)
        finally:
            worker.join()
        self.assertEqual(entry["fps"]["videotoolbox"], 88.0)

    def test_stale_lock_is_cleared_before_measuring(self):
        lock = self.cache.with_suffix(".lock")
        lock.parent.mkdir(parents=True, exist_ok=True)
        lock.write_text("")
        old = time.time() - encode_choice.LOCK_STALE_SEC - 10
        os.utime(lock, (old, old))
        with patch.object(encode_choice, "_time_encode", return_value=75.0):
            entry = encode_choice.measure(1920, 1080)
        self.assertEqual(entry["fps"]["videotoolbox"], 75.0)
        self.assertFalse(lock.exists())


class RecordingTests(Isolated):
    def test_a_render_of_a_recording_is_tested_on_that_recording(self):
        take = self.recording()
        seen = []

        def timed(cid, w, h, sample=None, timings=None):
            seen.append(sample)
            return {"videotoolbox": 70.0, "software": 60.0}[cid]

        with patch.object(encode_choice, "_time_encode", side_effect=timed), \
                patch.object(encode_choice, "_warm") as warm:
            self.assertEqual(encode_choice.choose(3840, 2160, "cut", take, INFO, ["-hwaccel", "videotoolbox"]),
                             "videotoolbox")
        self.assertEqual(warm.call_count, 1)  # the stretch is read once before anything is timed
        self.assertEqual(len(seen), 2)
        sample = seen[0]
        self.assertEqual(sample["path"], str(take))
        self.assertEqual(sample["start"], 30.0)  # a tenth of the way in, past any slate
        self.assertEqual(sample["seconds"], encode_choice.SAMPLE_SEC)
        self.assertEqual(sample["decode"], ["-hwaccel", "videotoolbox"])
        saved = self.saved()
        self.assertEqual(saved["sizes"], {})
        self.assertEqual(list(saved["sources"]), [f"3840x2160@{sample['key']}"])
        fresh()  # the next render of the same file reads the answer
        with patch.object(encode_choice, "_time_encode", side_effect=AssertionError("should read the saved answer")):
            self.assertEqual(encode_choice.choose(3840, 2160, "cut", take, INFO, ["-hwaccel", "videotoolbox"]),
                             "videotoolbox")

    def test_the_answer_serves_every_recording_of_the_same_kind(self):
        take = self.recording()
        with patch.object(encode_choice, "_time_encode", return_value=60.0) as timed, \
                patch.object(encode_choice, "_warm"):
            encode_choice.measure(3840, 2160, take, INFO)
            first = timed.call_count
            fresh()
            encode_choice.measure(3840, 2160, self.recording("next-day.mp4", 2300), INFO)  # same camera, new take
            self.assertEqual(timed.call_count, first)
            kinds = [
                (self.recording("screen.mp4", 40_000_000), INFO, []),          # far more bits for each pixel
                (take, {**INFO, "videoCodec": "hevc"}, []),
                (take, {**INFO, "pixFmt": "yuv420p10le"}, []),
                (take, {**INFO, "width": 1920, "height": 1080}, []),
                (take, {**INFO, "fps": 60.0}, []),
                (take, INFO, ["-hwaccel", "videotoolbox"]),
            ]
            for i, (src, info, decode) in enumerate(kinds, start=2):
                encode_choice.measure(3840, 2160, src, info, decode)
                self.assertEqual(timed.call_count, first * i, (src.name, info, decode))
            encode_choice.measure(1920, 1080, take, INFO)  # and each output size has its own answer
            self.assertEqual(timed.call_count, first * (len(kinds) + 2))
        names = list(self.saved()["sources"])
        self.assertEqual(len(names), len(kinds) + 2)
        self.assertIn("3840x2160@h264:3840x2160:yuv420p:30fps:r-20", names)  # readable in the saved file

    def test_an_estimate_reads_the_recordings_answer_without_a_test(self):
        take = self.recording()
        speeds = {"videotoolbox": 50.0, "software": 150.0}
        with patch.object(encode_choice, "_time_encode", side_effect=lambda cid, *a: speeds[cid]), \
                patch.object(encode_choice, "_warm"):
            encode_choice.measure(3840, 2160, take, INFO)
        fresh()
        with patch.object(encode_choice, "_time_encode", side_effect=AssertionError("must not run a test")):
            self.assertEqual(encode_choice.expected(3840, 2160, "filtered", take, INFO), "software")
            self.assertEqual(encode_choice.expected(3840, 2160, "filtered"), "videotoolbox")  # nothing saved for the size

    def test_a_short_or_missing_recording_uses_the_answer_for_its_size(self):
        take = self.recording()
        cases = [(take, {**INFO, "durationSec": 12.0}), (Path(self.folder.name) / "gone.mp4", INFO),
                 (take, {**INFO, "hasVideo": False}), (None, None)]
        with patch.object(encode_choice, "_time_encode", return_value=60.0) as timed, \
                patch.object(encode_choice, "_warm") as warm:
            for src, info in cases:
                encode_choice.measure(3840, 2160, src, info)
            self.assertEqual({call.args[3] for call in timed.call_args_list}, {None})
            self.assertEqual(timed.call_count, 2)  # one measurement serves all four
            self.assertFalse(warm.called)
        saved = self.saved()
        self.assertEqual(list(saved["sizes"]), ["3840x2160"])
        self.assertEqual(saved["sources"], {})

    def test_the_recording_is_probed_when_the_caller_has_no_details(self):
        take = self.recording()
        with patch.object(common, "probe", return_value=INFO) as probe, \
                patch.object(encode_choice, "_time_encode", return_value=60.0), patch.object(encode_choice, "_warm"):
            encode_choice.measure(3840, 2160, take)
        self.assertEqual(probe.call_count, 1)
        self.assertEqual(len(self.saved()["sources"]), 1)
        fresh()
        with patch.object(common, "probe", side_effect=EngineError("not a media file")), \
                patch.object(encode_choice, "_time_encode", return_value=60.0):
            encode_choice.measure(1920, 1080, take)  # falls back to the answer for the size
        self.assertEqual(list(self.saved()["sizes"]), ["1920x1080"])

    def test_only_the_newest_kinds_of_recording_are_kept(self):
        with patch.object(encode_choice, "KEEP_SOURCES", 3), patch.object(encode_choice, "_warm"), \
                patch.object(encode_choice, "_time_encode", return_value=60.0):
            clock = [1_800_000_000.0]
            with patch.object(encode_choice.time, "time", side_effect=lambda: clock[0]):
                for i in range(5):
                    clock[0] += 10
                    encode_choice.measure(1920, 1080, self.recording(f"take{i}.mp4"), {**INFO, "fps": 24.0 + i})
                    newest = max(self.saved()["sources"].values(), key=lambda entry: entry["at"])
                    self.assertEqual(newest["at"], clock[0])
        self.assertEqual(len(self.saved()["sources"]), 3)


class RefusedEncoderTests(Isolated):
    def test_a_refused_encoder_is_left_out_now_and_for_a_day(self):
        speeds = {"videotoolbox": 90.0, "videotoolbox-bitrate": 80.0, "software": 60.0}
        with patch.object(encode_choice, "_time_encode", side_effect=lambda cid, *a: speeds[cid]):
            self.assertEqual(encode_choice.choose(1920, 1080, "filtered"), "videotoolbox")
            args = ["-i", "in.mp4", *encode_choice.candidate_args("videotoolbox", 1920, 1080, 30.0), "out.mp4"]
            encode_choice.note_failure(args)
            # same run: the saved speeds still list the refused encoder, and it is not chosen
            self.assertEqual(encode_choice.choose(1920, 1080, "filtered"), "software")
            self.assertEqual(encode_choice.expected(1920, 1080), "software")
            fresh()  # a new process
            self.assertEqual(encode_choice._candidates(), ["videotoolbox-bitrate"])
            self.assertEqual(encode_choice.choose(1920, 1080, "filtered"), "software")
            saved = self.saved()
            saved["failed"]["videotoolbox"] = time.time() - encode_choice.KEEP_BUSY_SEC - 5
            self.cache.write_text(json.dumps(saved))
            fresh()  # a day later it is offered again
            self.assertEqual(encode_choice.choose(1920, 1080, "filtered"), "videotoolbox")

    def test_error_text_that_names_an_encoder_failure(self):
        name = "h264_videotoolbox"
        refused = [
            "[h264_videotoolbox @ 0x7f8] Error: cannot create compression session: -12908",
            "[vost#0:0/h264_videotoolbox @ 0x6000] Error while opening encoder - maybe incorrect parameters such as "
            "bit_rate, rate, width or height.",
            "[vost#0:0/h264_videotoolbox @ 0x6000] Could not open encoder before EOF",
            "Error initializing output stream 0:0 -- Error while opening encoder for output stream #0:0",
            "[h264_videotoolbox @ 0x7f8] Error encoding frame: -12912",
            "[h264_videotoolbox @ 0x7f8] -q:v qscale not available for encoder. Use -b:v bitrate instead.",
        ]
        for text in refused:
            self.assertTrue(encode_choice.encoder_refused("command failed (1): ffmpeg ...\n" + text, name), text)
        self.assertTrue(encode_choice.encoder_refused("[h264_nvenc @ 0x1] No capable devices found", "h264_nvenc"))

    def test_error_text_that_a_second_run_cannot_cure(self):
        name = "h264_videotoolbox"
        other = [
            "in.mp4: No such file or directory",
            "[mp4 @ 0x7f8] Error writing trailer of out.mp4: No space left on device",
            "[AVFilterGraph @ 0x1] No such filter: 'subtitles'",
            "[h264_videotoolbox @ 0x7f8] Color range not set for yuv420p. Using MPEG range.\nExiting normally, "
            "received signal 15.",
            "[h264_videotoolbox @ 0x7f8] Error encoding frame: -12912\nExiting normally, received signal 2.",
            "[aost#0:1/aac_at @ 0x6000] Error while opening encoder - maybe incorrect parameters",
            "[h264_videotoolbox @ 0x7f8] Color range not set for yuv420p. Using MPEG range.\nConversion failed!",
            "",
        ]
        for text in other:
            self.assertFalse(encode_choice.encoder_refused("command failed (1): ffmpeg ...\n" + text, name), text)


class DecoderTests(Isolated):
    INFO = {"hasVideo": True, "videoCodec": "hevc", "width": 1728, "height": 3072, "pixFmt": "yuv420p10le",
            "durationSec": 60.0}

    def setUp(self):
        super().setUp()
        patcher = patch.object(encode_choice, "_warm")
        self.warm = patcher.start()
        self.addCleanup(patcher.stop)

    def test_hardware_decode_only_when_measured_faster(self):
        with patch.object(encode_choice, "_time_decode", side_effect=lambda src, start, extra: 1.0 if extra else 2.0):
            self.assertEqual(encode_choice.decoder_args("in.mov", self.INFO), ["-hwaccel", "videotoolbox"])
        self.assertEqual(self.warm.call_count, 1)  # the stretch is read once before either decoder is timed
        fresh()
        h264 = {**self.INFO, "videoCodec": "h264", "pixFmt": "yuv420p"}
        with patch.object(encode_choice, "_time_decode", side_effect=lambda src, start, extra: 2.0 if extra else 0.4):
            self.assertEqual(encode_choice.decoder_args("in.mp4", h264), [])
        fresh()  # a new process reads both saved answers without another test
        with patch.object(encode_choice, "_time_decode", side_effect=AssertionError("should read the saved answer")):
            self.assertEqual(encode_choice.decoder_args("other.mov", self.INFO), ["-hwaccel", "videotoolbox"])
            self.assertEqual(encode_choice.decoder_args("other.mp4", h264), [])

    def test_a_close_result_is_timed_again_in_the_other_order(self):
        order = []
        # First pass: software looks 1.3 times slower. Second pass, hardware first: they are level.
        times = {"software": [1.3, 1.0], "hardware": [1.0, 1.0]}

        def timed(src, start, extra):
            kind = "hardware" if extra else "software"
            order.append(kind)
            return times[kind].pop(0)

        with patch.object(encode_choice, "_time_decode", side_effect=timed):
            self.assertEqual(encode_choice.decoder_args("in.mov", self.INFO), [])
        self.assertEqual(order, ["software", "hardware", "hardware", "software"])

    def test_a_clear_result_is_timed_once(self):
        with patch.object(encode_choice, "_time_decode",
                          side_effect=lambda src, start, extra: 1.0 if extra else 3.0) as timed:
            self.assertEqual(encode_choice.decoder_args("in.mov", self.INFO), ["-hwaccel", "videotoolbox"])
        self.assertEqual(timed.call_count, 2)

    def test_a_failed_hardware_test_keeps_software_decode(self):
        with patch.object(encode_choice, "_time_decode", side_effect=lambda src, start, extra: None if extra else 1.0):
            self.assertEqual(encode_choice.decoder_args("in.mov", self.INFO), [])

    def test_a_damaged_answer_is_measured_again(self):
        name = "hevc:1728x3072:yuv420p10le"
        self.cache.write_text(json.dumps({"version": encode_choice.CACHE_VERSION,
                                          "machine": encode_choice._machine_key(),
                                          "decoders": {name: {"hardware": True, "at": "yesterday"}}}))
        with patch.object(encode_choice, "_time_decode",
                          side_effect=lambda src, start, extra: 3.0 if extra else 1.0) as timed:
            self.assertEqual(encode_choice.decoder_args("in.mov", self.INFO), [])
        self.assertTrue(timed.called)

    def test_other_platforms_and_software_mode_are_untouched(self):
        with patch.object(encode_choice, "_time_decode", side_effect=AssertionError("no test expected")):
            with patch.object(common, "_PLATFORM", "windows"):
                self.assertEqual(encode_choice.decoder_args("in.mov", self.INFO), [])
            with patch.dict("os.environ", {"VIBE_NO_HW": "1"}):
                self.assertEqual(encode_choice.decoder_args("in.mov", self.INFO), [])
            self.assertEqual(encode_choice.decoder_args("in.wav", {"hasVideo": False}), [])


class FallbackTests(Isolated):
    ENCODERS = {"libx264", "h264_videotoolbox", "h264_nvenc", "h264_qsv", "h264_amf"}
    REFUSED = "command failed (1): ffmpeg ...\n[h264_videotoolbox @ 0x1] Error: cannot create compression session"

    def hardware(self, cid="videotoolbox"):
        return ["-i", "in.mp4", *encode_choice.candidate_args(cid, 1920, 1080, 30.0), "out.mp4"]

    def test_swaps_only_settings_written_here(self):
        for cid in encode_choice.HARDWARE:
            for size in ((3840, 2160, 60.0), (640, 360, 24.0)):
                args = ["-i", "in.mp4", "-map", "[vout]", *encode_choice.candidate_args(cid, *size),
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
        self.assertIsNone(encode_choice.retry_args(args, self.REFUSED))

    def test_a_build_without_the_software_encoder_falls_back_to_the_plain_one(self):
        with patch.object(common, "encoders", return_value={"h264_videotoolbox", "mpeg4"}):
            self.assertEqual(encode_choice.software_fallback(self.hardware()),
                             ["-i", "in.mp4", *encode_choice.plain_args(), "out.mp4"])

    def test_ffmpeg_runs_a_refused_render_again_on_software(self):
        calls = []

        def fake_run(cmd, **kw):
            calls.append(cmd)
            if "h264_videotoolbox" in cmd:
                raise EngineError(self.REFUSED)
            return "ok"

        with patch.object(common, "run", side_effect=fake_run):
            self.assertEqual(common.ffmpeg(self.hardware()), "ok")
        self.assertEqual(len(calls), 2)
        self.assertIn("libx264", calls[1])
        self.assertNotIn("h264_videotoolbox", calls[1])
        # the encoder is not offered again in this run, and the bitrate form of it stays available
        self.assertEqual(encode_choice._candidates(), ["videotoolbox-bitrate"])
        self.assertIn("videotoolbox", self.saved()["failed"])

    def test_both_errors_are_reported_when_both_attempts_fail(self):
        # Put the actual encoder line well before a long trailing footer (>600 chars) so truncation cannot hide it.
        long_hw_error = (
            "command failed (1): ffmpeg ...\n"
            "[h264_videotoolbox @ 0x1] Error setting bitrate property: -12900\n"
            + ("trailing frame log line\n" * 40)
        )

        def fake_run(cmd, **kw):
            if "h264_videotoolbox" in cmd:
                raise EngineError(long_hw_error)
            raise EngineError("command failed (1): ffmpeg ...\nout.mp4: Permission denied")

        with patch.object(common, "run", side_effect=fake_run):
            with self.assertRaises(EngineError) as caught:
                common.ffmpeg(self.hardware())
        message = str(caught.exception)
        self.assertTrue(message.startswith("command failed (1): ffmpeg ...\nout.mp4: Permission denied"))
        self.assertIn("Error setting bitrate property: -12900", message)

    def test_ffmpeg6_audio_open_error_is_not_treated_as_hardware_video_refusal(self):
        audio_err = (
            "command failed (1): ffmpeg ...\n"
            "Error initializing output stream 0:1 -- Error while opening encoder for output stream #0:1 - "
            "maybe incorrect parameters such as bit_rate, rate, width or height"
        )
        wav_err = (
            "command failed (1): ffmpeg ...\n"
            "Error initializing output stream 1:0 -- Error while opening encoder for output stream #1:0"
        )
        video_err = (
            "command failed (1): ffmpeg ...\n"
            "Error initializing output stream 0:0 -- Error while opening encoder for output stream #0:0 - "
            "maybe incorrect parameters"
        )
        self.assertFalse(encode_choice.encoder_refused(audio_err, "h264_videotoolbox"))
        self.assertFalse(encode_choice.encoder_refused(wav_err, "h264_videotoolbox"))
        self.assertTrue(encode_choice.encoder_refused(video_err, "h264_videotoolbox"))

    def test_only_an_encoder_failure_earns_a_second_run(self):
        failures = [
            "command timed out after 5s: ffmpeg",
            "command failed (1): ffmpeg ...\nin.mp4: No such file or directory",
            "command failed (1): ffmpeg ...\n[mp4 @ 0x1] Error writing trailer: No space left on device",
            "command failed (255): ffmpeg ...\nExiting normally, received signal 15.",
            "command failed (1): ffmpeg ...\n[AVFilterGraph @ 0x1] No such filter: 'subtitles'",
        ]
        for message in failures:
            fresh()
            with patch.object(common, "run", side_effect=EngineError(message)) as run:
                with self.assertRaises(EngineError) as caught:
                    common.ffmpeg(self.hardware())
                self.assertEqual(run.call_count, 1, message)
                self.assertEqual(str(caught.exception), message)
            self.assertEqual(encode_choice._candidates(), ["videotoolbox", "videotoolbox-bitrate"], message)
        self.assertFalse(self.cache.exists())  # nothing was marked as refused
        with patch.object(common, "run", side_effect=EngineError(self.REFUSED.replace("videotoolbox", "x"))) as run:
            with self.assertRaises(EngineError):
                common.ffmpeg(["-i", "in.mp4", *encode_choice.software_args(), "out.mp4"])
            self.assertEqual(run.call_count, 1)


class RenderWiringTests(Isolated):
    def test_cut_render_puts_decode_options_before_the_input_and_tests_on_the_recording(self):
        info = {**INFO, "hasAudio": False, "fpsRational": "30/1"}
        seen = {}

        def encoder(width, height, fps, **kw):
            seen.update(kw, size=(width, height))
            return encode_choice.software_args()

        with patch.object(encode_choice, "decoder_args", return_value=["-hwaccel", "videotoolbox"]), \
                patch.object(cut_engine, "video_encoder_args", side_effect=encoder), \
                patch.object(cut_engine, "ffmpeg") as ran:
            cut_engine.render(Path("take.mp4"), [{"srcStart": 0.0, "srcEnd": 2.0, "kept": True}],
                              Path(self.folder.name) / "out.mp4", info)
        args = ran.call_args.args[0]
        self.assertEqual(args[:4], ["-hwaccel", "videotoolbox", "-i", "take.mp4"])
        self.assertEqual(seen["size"], (3840, 2160))
        self.assertEqual(seen["workload"], "cut")
        self.assertEqual(seen["src"], Path("take.mp4"))
        self.assertIs(seen["info"], info)
        self.assertEqual(seen["decode"], ["-hwaccel", "videotoolbox"])

    def test_a_refused_compose_render_is_not_run_a_third_time(self):
        from engine import compose
        calls = []

        def fake_run(cmd, **kw):
            calls.append(cmd)
            raise EngineError("command failed (1): ffmpeg ...\n[h264_videotoolbox @ 0x1] Error encoding frame: -12912"
                              if "h264_videotoolbox" in cmd else "command failed (1): ffmpeg ...\nPermission denied")

        built = []

        def build(prefer_hw):
            built.append(prefer_hw)
            return ["-i", "in.mp4", *encode_choice.candidate_args("videotoolbox", 1920, 1080, 30.0), "out.mp4"]

        with patch.object(common, "run", side_effect=fake_run):
            with self.assertRaises(EngineError):
                compose._ffmpeg_with_fallback(build)
        self.assertEqual(len(calls), 2)
        self.assertEqual(built, [True])


class RealEncodeTests(Isolated):
    """Runs FFmpeg itself, with whatever encoders this computer has."""

    def setUp(self):
        self.real = common.encoders()
        super().setUp()
        for patcher in (patch.object(common, "encoders", return_value=set(self.real)),
                        patch.object(common, "_PLATFORM", "macos" if os.uname().sysname == "Darwin" else "linux")
                        if hasattr(os, "uname") else patch.object(common, "_PLATFORM", "windows")):
            patcher.start()
            self.addCleanup(patcher.stop)

    def clip(self, seconds=1, size="320x180"):
        path = Path(self.folder.name) / "clip.mp4"
        common.ffmpeg(["-f", "lavfi", "-i", f"testsrc2=size={size}:rate=30:duration={seconds}",
                       "-c:v", "libx264" if "libx264" in self.real else "mpeg4", "-pix_fmt", "yuv420p", str(path)])
        return path

    def test_the_software_encoder_reports_a_speed(self):
        if "libx264" not in self.real:
            self.skipTest("this FFmpeg has no libx264")
        speed = encode_choice._time_encode("software", 320, 180)
        self.assertIsNotNone(speed)
        self.assertGreater(speed, 1)

    def test_a_missing_encoder_reports_none(self):
        with patch.object(encode_choice, "candidate_args", return_value=["-c:v", "no_such_encoder"]):
            self.assertIsNone(encode_choice._time_encode("nvenc", 320, 180))

    def test_a_stretch_of_a_recording_reports_a_speed_at_another_size(self):
        if "libx264" not in self.real:
            self.skipTest("this FFmpeg has no libx264")
        clip = self.clip(seconds=25)
        info = common.probe(clip)
        sample = encode_choice._sample(clip, info, [])
        self.assertIsNotNone(sample)
        self.assertAlmostEqual(sample["start"], 2.5, delta=0.1)
        encode_choice._warm(sample["path"], sample["start"], sample["seconds"])
        self.assertGreater(encode_choice._time_encode("software", 320, 180, sample), 1)
        self.assertGreater(encode_choice._time_encode("software", 160, 90, sample), 1)

    def test_every_hardware_encoder_this_computer_offers_makes_a_playable_file(self):
        with patch.dict(os.environ, {"VIBE_ENCODER": "hardware"}):
            offered = encode_choice._candidates()
        if not offered:
            self.skipTest("this computer has no hardware H.264 encoder in FFmpeg")
        made = 0
        for cid in offered:
            out = Path(self.folder.name) / f"{cid}.mp4"
            args = ["-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=1",
                    *encode_choice.candidate_args(cid, 1280, 720, 30.0), str(out)]
            try:
                common.run([common.FFMPEG, "-hide_banner", "-nostdin", "-y", *args])
            except EngineError as exc:
                # A listed encoder may have no device behind it (a server, a virtual machine). Then
                # the error must read as an encoder failure, so a real render would move to software.
                name = encode_choice.HARDWARE[cid][0]
                self.assertTrue(encode_choice.encoder_refused(str(exc), name), f"{cid}: {exc}")
                continue
            info = common.probe(out)
            self.assertEqual(info["videoCodec"], "h264", cid)
            self.assertEqual((info["width"], info["height"]), (1280, 720), cid)
            self.assertAlmostEqual(info["durationSec"], 1.0, delta=0.15, msg=cid)
            made += 1
        if not made:
            self.skipTest("no hardware encoder has a device here")


if __name__ == "__main__":
    unittest.main()
