"""Check combined delivery QA against the original independent filter passes."""

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from engine import common, qa_checks as qa


def separate_passes(clip):
    def video(chain, *extra):
        return common.ffmpeg(["-i", str(clip), "-vf", chain, *extra, "-an", "-f", "null", "-"])

    def runs(prefix):
        result = video(prefix + "scale=320:-2,blackdetect=d=0:pic_th=0.98:pix_th=0.10")
        return [tuple(map(float, values)) for values in qa._BLACK.findall(result.stderr)]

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
                self.assertEqual(qa._scan(clip, common.probe(clip), True), old)
                if sound.startswith("sine"):
                    self.assertTrue(old.black and old.white and old.cuts)
                    self.assertGreater(actual["audioMetrics"]["truePeakDbtp"], -1)
                else:
                    self.assertTrue(any("silent" in x for x in actual["blank"]))
