"""Check combined delivery QA against the original independent filter passes."""

import re
import subprocess
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

from engine import common, qa_checks as qa

# The released checks read each blackdetect log line; with one detector per run that works on any version.
BLACK_LOG = re.compile(r"black_start:([\d.]+)\s+black_end:([\d.]+)\s+black_duration:([\d.]+)")


def separate_passes(clip):
    def video(chain, *extra):
        return common.ffmpeg(["-i", str(clip), "-vf", chain, *extra, "-an", "-f", "null", "-"])

    def runs(prefix):
        result = video(prefix + "scale=320:-2,blackdetect=d=0:pic_th=0.98:pix_th=0.10")
        return [tuple(map(float, values)) for values in BLACK_LOG.findall(result.stderr)]

    scenes = video("scale=320:-2,select='gt(scene,0.35)',metadata=print:file=-")
    first = video("signalstats,metadata=print:file=-", "-frames:v", "1")
    audio = common.measure_loudness(clip)
    return qa._Scan(black=runs(""), white=runs("negate,"),
                    cuts=sorted({round(float(t), 3) for t in qa._PTS.findall(scenes.stdout)}),
                    first=qa._first_blank(clip, first.stdout), frames=qa._frame_stats(clip),
                    peak=qa.peak_db(clip), loudness=(audio["integratedLufs"], audio["truePeakDbtp"]))


class ScanTests(unittest.TestCase):
    def test_same_findings_in_one_decode(self):
        clips = [
            ("testsrc2=s=320x180:r=25:d=2,drawbox=color=black:t=fill:enable='between(t,0.5,0.7)',"
             "drawbox=color=white:t=fill:enable='between(t,1,1.2)',tpad=stop_mode=clone:stop_duration=1",
             "sine=d=3,volume=20"),
            ("color=black:s=320x180:d=1", "anullsrc=d=1"),
        ]
        for picture, sound in clips:
            with self.subTest(sound=sound), tempfile.TemporaryDirectory() as tmp:
                clip = Path(tmp) / "sample.mp4"
                common.ffmpeg(["-f", "lavfi", "-i", picture, "-f", "lavfi", "-i", sound,
                               "-c:v", "libx264", "-c:a", "aac", str(clip)])
                old = separate_passes(clip)
                with patch.object(qa, "_scan", return_value=old):
                    expected = qa.run_qa(clip)
                with patch.object(qa, "ffmpeg", wraps=common.ffmpeg) as run:
                    actual = qa.run_qa(clip)
                run.assert_called_once()
                self.assertEqual(run.call_args.args[0].count("-i"), 1)
                for report in (actual, expected):
                    del report["checkedAt"]
                self.assertEqual(actual, expected)
                info = common.probe(clip)
                scan = qa._scan(clip, info, True)
                self.assertEqual(replace(scan, black=[], white=[]), replace(old, black=[], white=[]))
                self.same_runs(scan.black, old.black, qa._picture_end(info))
                self.same_runs(scan.white, old.white, qa._picture_end(info))
                if sound.startswith("sine"):
                    self.assertTrue(old.black and old.white and old.cuts)
                    self.assertGreater(actual["audioMetrics"]["truePeakDbtp"], -1)
                else:
                    self.assertTrue(any("silent" in x for x in actual["blank"]))

    def same_runs(self, runs, released, end):
        self.assertEqual(len(runs), len(released))
        for (start, stop, length), (start0, stop0, length0) in zip(runs, released):
            self.assertAlmostEqual(start, start0, places=5)
            if stop == end and stop0 < end:
                # The released pass ended a run still open at the last frame where that frame starts.
                self.assertLess(end - stop0, 0.1)
                self.assertAlmostEqual(length, end - start, places=5)
            else:
                self.assertAlmostEqual(stop, stop0, places=5)
                self.assertAlmostEqual(length, length0, places=5)


FLASHES = ("testsrc2=s=320x180:r=30:d=3,drawbox=color=black:t=fill:enable='between(n,30,33)',"
           "drawbox=color=white:t=fill:enable='between(n,60,63)'")


def unnamed_detector_log(text):
    """FFmpeg before 8.1 logs every blackdetect as [blackdetect @ 0x...], without the instance name."""
    return re.sub(r"\[(?:Parsed_)?blackdetect(?:_\d+)?@\w+ @", "[blackdetect @", text)


class OlderFFmpegTests(unittest.TestCase):
    def test_flashes_found_when_the_detector_log_has_no_instance_name(self):
        def older(args, **kw):
            proc = common.ffmpeg(args, **kw)
            return subprocess.CompletedProcess(proc.args, proc.returncode, proc.stdout, unnamed_detector_log(proc.stderr or ""))

        with tempfile.TemporaryDirectory() as tmp:
            clip = Path(tmp) / "flashes.mp4"
            common.ffmpeg(["-f", "lavfi", "-i", FLASHES, "-f", "lavfi", "-i", "sine=d=3",
                           "-c:v", "libx264", "-c:a", "aac", "-shortest", str(clip)])
            with patch.object(qa, "ffmpeg", side_effect=older):
                report = qa.run_qa(clip, check_loudness=False)
        kinds = sorted(f["reason"] for f in report["flashFrames"] if "flash" in f["reason"])
        self.assertEqual(kinds, ["black flash frame", "white flash frame"])
        self.assertFalse(report["passed"])

    def test_separate_passes_when_this_ffmpeg_refuses_the_combined_graph(self):
        real = common.ffmpeg

        def refuses(args, **kw):
            if "-filter_complex" in args:
                raise common.EngineError("command failed (134): ffmpeg ... Assertion best_input >= 0 failed")
            return real(args, **kw)

        with tempfile.TemporaryDirectory() as tmp:
            clip = Path(tmp) / "flashes.mp4"
            common.ffmpeg(["-f", "lavfi", "-i", FLASHES, "-f", "lavfi", "-i", "sine=d=3",
                           "-c:v", "libx264", "-c:a", "aac", "-shortest", str(clip)])
            expected = qa.run_qa(clip)
            with patch.object(qa, "ffmpeg", side_effect=refuses), patch.object(common, "ffmpeg", side_effect=refuses):
                fallback = qa.run_qa(clip)
        for report in (expected, fallback):
            del report["checkedAt"]
        self.assertEqual(fallback, expected)
        self.assertEqual(len([f for f in fallback["flashFrames"] if "flash" in f["reason"]]), 2)

    def test_runs_from_frame_metadata(self):
        text = "\n".join([
            "frame:30   pts:1000000 pts_time:1",
            "lavfi.black_start=1",
            "frame:34   pts:1133333 pts_time:1.13333",
            "lavfi.black_end=1.13333",
            "frame:90   pts:3000000 pts_time:3",
            "lavfi.black_start=3",
            "frame:91   pts:3016667 pts_time:3.01667",
            "lavfi.black_end=3.01667",
            "frame:200  pts:6400000 pts_time:6.4",
            "lavfi.black_start=6.4",
        ])
        self.assertEqual(qa._runs(text, 6.5), [(1.0, 1.133333, 0.133333), (3.0, 3.016667, 0.016667),
                                               (6.4, 6.5, 0.1)])
        self.assertEqual(qa._runs("", 6.5), [])

    def test_a_one_frame_flash_at_60_fps_is_flagged(self):
        with tempfile.TemporaryDirectory() as tmp:
            clip = Path(tmp) / "one.mp4"
            common.ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=320x180:r=60:d=3,drawbox=color=black:t=fill:enable='eq(n,90)'",
                           "-c:v", "libx264", str(clip)])
            report = qa.run_qa(clip, check_loudness=False)
        self.assertEqual([(f["timestampSec"], f["durationSec"]) for f in report["flashFrames"]], [(1.5, 0.017)])

    def test_graph_paths_are_escaped(self):
        self.assertEqual(qa._graph_path(Path("C:\\Users\\a b\\it's\\black.txt")),
                         "'C\\:/Users/a b/it\\'\\''s/black.txt'")
