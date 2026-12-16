"""Caption lines with multi-word tokens, caption offset, kept words at trimmed joins, preview caption scale, QA target notes."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from engine import compose  # noqa: E402


def words(texts, step=0.3):
    return [{"word": t, "start": i * step, "end": i * step + 0.25} for i, t in enumerate(texts)]


class CaptionLines(unittest.TestCase):
    def test_counts_follow_words_not_spaces(self):
        cues = compose.build_cues(words(["New York", "is", "set", "up", "on", "his", "laptop"]), 13, 2)
        for cue in cues:
            self.assertEqual(sum(cue["counts"]), len(cue["words"]))
        first = cues[0]
        self.assertEqual(first["lines"][0], "New York is")
        self.assertEqual(first["counts"][0], 2)

    def test_offset_delays_and_keeps_order(self):
        ws = words(["a", "b", "c"])
        out = compose.offset_words(ws, 0.1)
        self.assertAlmostEqual(out[0]["start"], 0.1)
        self.assertTrue(all(out[i]["start"] < out[i + 1]["start"] for i in range(len(out) - 1)))
        self.assertTrue(all(w["start"] < w["end"] for w in out))
        self.assertIs(compose.offset_words(ws, 0.0), ws)


class TrimmedWordMapping(unittest.TestCase):
    def _ctx(self, pieces):
        tl = SimpleNamespace()
        tl.pieces = [SimpleNamespace(src0=a, src1=b) for a, b in pieces]
        tl.sec = lambda f: f
        tl.out_frames = lambda p, t: t - p.src0
        return tl

    def test_word_with_early_whisper_start_is_kept(self):
        # "If" is timed 152.32-152.84 but spoken from 152.76; the piece starts at 152.70.
        tl = self._ctx([(152.70, 157.10)])
        out = compose.Timeline.words(tl, [{"word": "If", "start": 152.32, "end": 152.84}])
        self.assertEqual([w["word"] for w in out], ["If"])

    def test_exactly_80_ms_survives_in_both_plan_and_delivery(self):
        tl = self._ctx([(0.8, 2.0)])
        kept = [{"srcStart": 0.8, "srcEnd": 2.0}]
        for end, expected in [(0.879999, False), (0.88, True), (0.880001, True)]:
            word = {"word": "here", "start": 0.5, "end": end}
            self.assertEqual(bool(compose.Timeline.words(tl, [word])), expected)
            self.assertEqual(bool(compose.motion_render.range_for_word(kept, word)), expected)

    def test_word_mostly_cut_is_dropped(self):
        tl = self._ctx([(10.0, 12.0)])
        out = compose.Timeline.words(tl, [{"word": "gone", "start": 9.5, "end": 10.03}])
        self.assertEqual(out, [])

    def test_zero_width_word_is_skipped(self):
        tl = self._ctx([(0.0, 5.0)])
        out = compose.Timeline.words(tl, [{"word": "​", "start": 1.0, "end": 1.2}])
        self.assertEqual(out, [])


if __name__ == "__main__":
    unittest.main()
