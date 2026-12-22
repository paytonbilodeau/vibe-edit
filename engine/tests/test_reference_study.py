"""A few generated color frames, known sound changes and a mocked long reference."""
from __future__ import annotations

import base64
import json
import shutil
import subprocess
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from engine import reference_study as ref
from engine.common import EngineError, ffmpeg

HAVE_MEDIA = shutil.which(ref.FFMPEG) and shutil.which(ref.FFPROBE)


class ReferenceStudyTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.source = Path(tmp.name) / "private title.mkv"
        self.source.write_bytes(b"dummy")

    def test_local_regular_video_only(self):
        folder = self.source.parent / "folder.mp4"
        folder.mkdir()
        empty = folder / "empty.mov"
        empty.touch()
        with patch.object(ref, "_probe") as probe:
            for name in ("https://example.invalid/clip.mp4", "//host/share/file.mp4", "clip.mp4",
                         "file:" + str(self.source), str(folder), str(empty), str(folder / ".." / self.source.name),
                         str(self.source) + ":file.mp4", str(self.source.with_suffix(".m3u8"))):
                with self.subTest(name=name), self.assertRaises(EngineError):
                    ref.study(name)
            probe.assert_not_called()

    def test_link_is_not_the_supplied_file(self):
        link = self.source.with_name("alias.mov")
        try:
            link.symlink_to(self.source)
        except OSError:
            self.skipTest("symlinks unavailable")
        with self.assertRaises(EngineError):
            ref._local_file(str(link))

    def test_cover_art_cannot_stand_in_for_video(self):
        info = {"streams": [{"codec_type": "audio"}, {"codec_type": "video", "width": 42, "height": 42,
                                                         "disposition": {"attached_pic": 1}}]}
        with patch.object(ref, "_run", return_value=json.dumps(info).encode()):
            with self.assertRaisesRegex(EngineError, "video track"):
                ref.study(str(self.source))

    def test_rejects_invalid_bounds_before_decoding(self):
        with patch.object(ref, "_probe", return_value={"duration": 5}), patch.object(ref, "_window") as decode:
            for a, b in ((-1, 1), (1, 1), (2, 1), (0, 6), (0, 0.05), (float("nan"), 2)):
                with self.assertRaises(EngineError):
                    ref.study(str(self.source), a, b)
            decode.assert_not_called()

    def test_bounded_windows_do_not_create_cuts_or_intervals_across_gaps(self):
        info = {"duration": 7200, "aspect": 1, "offset": 0, "video": 0, "audio": None}
        # One change within each sample. A large visual jump across two samples must not count.
        frame = bytes(36 * 24 * 3)
        def sample(command, deadline):
            half = int(command[command.index("-frames:v") + 1]) // 2
            return frame * half + bytes([255]) * len(frame) * half

        with patch.object(ref, "_probe", return_value=info), patch.object(ref, "sheet_cell", return_value=(36, 24)), \
                patch.object(ref, "_run", side_effect=sample) as decode:
            report = ref.study(str(self.source))
        self.assertEqual(decode.call_count, 5)
        self.assertEqual(report["sampling"]["sampledSec"], 24)
        self.assertEqual(report["sampling"]["unobservedSec"], 7176)
        self.assertEqual(report["pacing"], {"candidateCount": 5, "completeIntervals": 0, "medianBetweenCutsSec": None})
        self.assertEqual(report["windows"][0]["startSec"], 0)
        self.assertEqual(report["windows"][-1]["endSec"], 7200)
        self.assertEqual(report["windows"][2]["cutCandidates"][0]["atSec"], 3600)
        self.assertEqual(sum(len(w["visuals"]) for w in report["windows"]), 12)
        self.assertTrue(all(w["sound"]["status"] == "no_track" for w in report["windows"]))
        self.assertNotIn("sheetJpegBase64", report)
        for call in decode.call_args_list:
            command = call.args[0]
            self.assertEqual(command[command.index("-protocol_whitelist") + 1], "file")
            self.assertIn(command[command.index("-frames:v") + 1], ("32", "64"))
            self.assertNotIn("concat", command[command.index("-format_whitelist") + 1])
            self.assertEqual(command[-1], "pipe:1")

    def test_graphic_change_has_a_time_even_when_too_small_to_be_a_cut(self):
        black = bytes(36 * 24 * 3)
        band = bytes([255]) * (36 * 3) + black[36 * 3:]
        result = ref._picture(black * 4 + band * 4, (36, 24), 10, 2, None)
        self.assertEqual(result["cutCandidates"], [])
        self.assertEqual(result["largestOtherChange"]["atSec"], 10.5)
        self.assertGreater(result["visuals"][-1]["edgePct3x3"][1], 0)

    def test_steady_motion_and_digital_silence(self):
        self.assertFalse(ref._cuts([0.2] * 10, 0))
        self.assertFalse(ref._cuts([0] * 10, 0))
        self.assertEqual(ref._sound(b"", 4)["status"], "no_samples")
        silent = ref._sound(bytes(ref.SAMPLE_RATE * 2), 4)
        self.assertEqual(silent["quietSpansSec"], [[4, 5]])
        self.assertEqual(silent["levelRises"], [])
        json.dumps(silent, allow_nan=False)

    def test_timeout_and_decode_errors_do_not_echo_input_or_stderr(self):
        name = str(self.source)
        with patch.object(subprocess, "run", side_effect=subprocess.TimeoutExpired([name], 1)) as run:
            with self.assertRaisesRegex(EngineError, "timed out") as exc:
                ref.study(name)
        self.assertNotIn(name, str(exc.exception))
        self.assertLessEqual(run.call_args.kwargs["timeout"], 20)
        with patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 1, b"", name.encode())):
            with self.assertRaises(EngineError) as exc:
                ref._run([ref.FFPROBE, name], time.monotonic() + 60)
        self.assertNotIn(name, str(exc.exception))

    @unittest.skipUnless(HAVE_MEDIA, "FFmpeg and ffprobe required")
    def test_local_manifest_disguised_as_video_is_rejected(self):
        self.source.write_text("ffconcat version 1.0\nfile 'another.mp4'\n")
        with self.assertRaises(EngineError):
            ref.study(str(self.source))

    @unittest.skipUnless(HAVE_MEDIA, "FFmpeg and ffprobe required")
    def test_real_seconds_colors_quiet_and_optional_jpeg(self):
        # 24 tiny frames and 3 seconds of audio. The middle half-second is exactly silent.
        ffmpeg(["-v", "error", "-f", "lavfi", "-i", "color=red:s=96x54:r=8:d=1",
                "-f", "lavfi", "-i", "color=white:s=96x54:r=8:d=1",
                "-f", "lavfi", "-i", "color=blue:s=96x54:r=8:d=1",
                "-f", "lavfi", "-i", r"aevalsrc=0.25*sin(2*PI*400*t)*(1-between(t\,1\,1.5)):s=8000:d=3",
                "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]", "-map", "[v]", "-map", "3:a",
                "-c:v", "ffv1", "-c:a", "pcm_s16le", "-metadata", "title=untrusted title", str(self.source)])
        original = self.source.read_bytes()
        report = ref.study(str(self.source), include_image=True)
        self.assertNotIn("private title", json.dumps(report))
        self.assertNotIn("untrusted title", json.dumps(report))
        self.assertTrue(base64.b64decode(report["sheetJpegBase64"]).startswith(b"\xff\xd8\xff"))
        self.assertEqual(report["pacing"]["medianBetweenCutsSec"], 1.0)
        window = report["windows"][0]
        self.assertEqual([c["atSec"] for c in window["cutCandidates"]], [1.0, 2.0])
        self.assertEqual(window["sound"]["quietSpansSec"], [[1.0, 1.5]])
        self.assertEqual(window["sound"]["levelRises"][0]["atSec"], 1.5)
        self.assertLess(window["visuals"][0]["meanLuma255"], 65)
        self.assertGreater(window["visuals"][5]["meanLuma255"], 240)
        self.assertGreater(int(window["visuals"][-1]["swatches"][0]["hex"][-2:], 16), 240)
        cropped = ref.study(str(self.source), 1.25, 2.75)
        self.assertEqual(cropped["windows"][0]["cutCandidates"][0]["atSec"], 2.0)
        self.assertNotIn("sheetJpegBase64", cropped)
        self.assertEqual(list(self.source.parent.iterdir()), [self.source])
        self.assertEqual(self.source.read_bytes(), original)


if __name__ == "__main__":
    unittest.main()
