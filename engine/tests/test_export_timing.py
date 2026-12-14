"""Test source and sequence frame counts with six-decimal cut coordinates."""
from fractions import Fraction
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from xml.etree import ElementTree as ET

from engine import motion_render as m
from engine.common import timeline_rate


class FrameTimingTest(unittest.TestCase):
    def test_proxy_clock_and_legacy_ranges(self):
        def clock(r, a):
            return timeline_rate({"r_frame_rate": r, "avg_frame_rate": a})
        self.assertEqual(clock("30/1", "1072800/35761"), "30/1")
        self.assertEqual(clock("30/1", "30000/1001"), "30000/1001")
        self.assertEqual(clock("90000/1", "24/1"), "24/1")
        self.assertEqual(clock("0/0", "0/0"), "30/1")
        rate = Fraction(30)
        clips = [{"srcStart": 5.633491, "srcEnd": 23.667328},
                 {"srcStart": 23.733997, "srcEnd": 31.500881}]
        spans = [m._clip_frames(r, rate, 36000) for r in clips]
        self.assertEqual(spans, [(169, 710), (712, 945)])

    def test_caption_boundaries_and_unsorted_imports(self):
        def span(start, end, rec):
            return dict(srcStart=start, srcEnd=end, duration=end-start, recStart=rec, kept=True)
        words = [dict(start=t, end=t, word=str(t)) for t in (5, 1, 2, 4, 0, 6)]
        cut = dict(words=words, cutRanges=[span(1, 2, 0), span(4, 6, 1)])
        self.assertEqual([w["start"] for w in m.output_words(cut)], [2, 0, 1])
        cut["cutRanges"].insert(0, span(4, 5, 8))
        self.assertEqual([w["start"] for w in m.output_words(cut)], [2, 0, 8])
        self.assertEqual(m.output_words(dict(words=words, cutRanges=[])), [])

    def test_round_trip(self):
        for rate in [Fraction(30), Fraction(24000, 1001), Fraction(30000, 1001), Fraction(60)]:
            for n in [1, 1088, 1093, 1945, 72001]:
                for how in ["floor", "ceil"]:
                    self.assertEqual(m._frames(round(float(n / rate), 6), rate, how), n)

    def test_adjacent_export_boundaries(self):
        info = {"fps": 30.0, "hasVideo": True, "hasAudio": True, "durationSec": 64.833333}
        doc = {"cutRanges": [
            {"id": "first", "kept": True, "srcStart": 0, "srcEnd": 36.266667},
            {"id": "second", "kept": True, "srcStart": 36.433333, "srcEnd": 64.833333},
        ]}
        with TemporaryDirectory() as d, patch.object(m, "probe", return_value=info):
            src, xml, otio = (Path(d) / name for name in ["source.mp4", "cut.fcpxml", "cut.otio"])
            verified = m.export_fcpxml(doc, src, xml)["verification"]
            self.assertTrue(verified["ok"])
            self.assertAlmostEqual(verified["durationSec"] * 30, 1940)
            m.export_otio(doc, src, otio)
            clips = json.loads(otio.read_text())["tracks"]["children"][0]["children"]
            self.assertEqual(sum(c["source_range"]["duration"]["value"] for c in clips), 1940)
            self.assertEqual(clips[-1]["media_references"]["DEFAULT_MEDIA"]["available_range"]["duration"]["value"], 1945)
            tree = ET.parse(xml)
            tree.findall(".//spine/asset-clip")[-1].set("start", "60s")
            tree.write(xml)
            self.assertFalse(m.verify_fcpxml(xml)["ok"])
