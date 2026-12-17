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


class EqualStartCues(unittest.TestCase):
    """Two cues timed to start together still show one at a time, in order."""

    GO_NOW = [{"word": "Go.", "start": 1.0, "end": 1.2}, {"word": "Now", "start": 1.0, "end": 1.5}]

    def ctx(self):
        return SimpleNamespace(width=1080, height=1920, platform="tiktok", fps=30.0, px=1.0)

    def events(self, text: str) -> list[tuple[float, float, str]]:
        out = []
        for line in text.splitlines():
            if line.startswith("Dialogue:"):
                parts = line.split(",", 9)
                h, m, s = parts[1].split(":")
                a = int(h) * 3600 + int(m) * 60 + float(s)
                h, m, s = parts[2].split(":")
                b = int(h) * 3600 + int(m) * 60 + float(s)
                out.append((a, b, parts[9]))
        return out

    def test_cues_take_turns(self):
        cues = compose.build_cues([dict(w) for w in self.GO_NOW], 32, 2)
        self.assertEqual([c["lines"] for c in cues], [["Go."], ["Now"]])
        self.assertAlmostEqual(cues[0]["start"], 1.0)
        self.assertGreater(cues[0]["end"], cues[0]["start"])
        self.assertGreaterEqual(cues[1]["start"], cues[0]["end"] - 1e-9)
        self.assertGreater(cues[1]["end"], cues[1]["start"])
        three = compose.build_cues([{"word": "Go.", "start": 1.0, "end": 1.2}, {"word": "Now.", "start": 1.0, "end": 1.5},
                                    {"word": "Run", "start": 1.0, "end": 1.8}], 32, 2)
        self.assertEqual([c["lines"][0] for c in three], ["Go.", "Now.", "Run"])
        for prev, cue in zip(three, three[1:]):
            self.assertGreaterEqual(cue["start"], prev["end"] - 1e-9)
        covered = compose.build_cues([{"word": "Go.", "start": 1.0, "end": 1.5}, {"word": "Now", "start": 1.0, "end": 1.2}],
                                     32, 2)
        self.assertGreater(covered[1]["start"], covered[0]["start"])
        self.assertGreaterEqual(covered[1]["start"], covered[0]["end"] - 1e-9)

    def test_ass_events_never_share_a_frame(self):
        import tempfile
        ctx = self.ctx()
        for highlight in (False, True):
            style = compose._caption_style(ctx, {"wordHighlight": highlight})
            cues = compose.build_cues([dict(w) for w in self.GO_NOW], 32, 2)
            with tempfile.TemporaryDirectory() as tmpd:
                out = Path(tmpd) / "cap.ass"
                compose.write_ass(ctx, cues, style, out)
                events = self.events(out.read_text())
            self.assertTrue(any("GO." in t.upper() for _, _, t in events), events)
            self.assertTrue(any("NOW" in t.upper() for _, _, t in events), events)
            for (a0, b0, _), (a1, b1, _) in zip(events, events[1:]):
                self.assertLessEqual(b0, a1 + 1e-9, (highlight, events))

    RUN3 = [{"word": "Go.", "start": 1.0, "end": 1.2}, {"word": "Now.", "start": 1.0, "end": 1.5},
            {"word": "Run", "start": 1.0, "end": 1.1}]

    def assert_in_frame_order(self, cues, fps=30.0):
        frames = [round(c["start"] * fps) for c in cues]
        self.assertEqual(frames, sorted(set(frames)), cues)
        for prev, cue in zip(cues, cues[1:]):
            self.assertLessEqual(prev["end"], cue["start"] + 1e-9, cues)
        for c in cues:
            self.assertGreater(round(c["end"] * fps), round(c["start"] * fps), cues)

    def burned(self, cues, highlight):
        import tempfile
        ctx = self.ctx()
        style = compose._caption_style(ctx, {"wordHighlight": highlight})
        with tempfile.TemporaryDirectory() as tmpd:
            out = Path(tmpd) / "cap.ass"
            compose.write_ass(ctx, cues, style, out)
            return self.events(out.read_text())

    def test_third_equal_start_never_moves_back(self):
        for hold in (0.25, 0.0):
            cues = compose.build_cues([dict(w) for w in self.RUN3], 32, 2, hold=hold, fps=30.0)
            self.assertEqual([c["lines"][0] for c in cues], ["Go.", "Now.", "Run"])
            self.assert_in_frame_order(cues)
            for c in cues:
                self.assertGreaterEqual(c["end"] - c["start"], 0.1, cues)  # long enough to read, not a flash
        for highlight in (False, True):
            events = self.burned(compose.build_cues([dict(w) for w in self.RUN3], 32, 2, fps=30.0), highlight)
            for word in ("GO.", "NOW.", "RUN"):
                self.assertTrue(any(word in t.upper() for _, _, t in events), (word, events))
            for (a0, b0, _), (a1, b1, _) in zip(events, events[1:]):
                self.assertLess(a0, b0)
                self.assertLessEqual(b0, a1 + 1e-9, (highlight, events))

    def test_too_few_frames_share_one_cue(self):
        for nxt, expect in ((1.04, [["Go.", "Now.", "Run."], ["Stop"]]), (1.07, [["Go."], ["Now.", "Run."], ["Stop"]])):
            ws = [{"word": "Go.", "start": 1.0, "end": 1.2}, {"word": "Now.", "start": 1.0, "end": 1.5},
                  {"word": "Run.", "start": 1.0, "end": 1.1}, {"word": "Stop", "start": nxt, "end": 1.6}]
            cues = compose.build_cues(ws, 32, 2, fps=30.0)
            self.assertEqual([[w["word"] for w in c["words"]] for c in cues], expect)
            self.assertEqual(sum(c["counts"][i] for c in cues for i in range(len(c["counts"]))), 4)
            self.assert_in_frame_order(cues)
            events = self.burned(cues, False)
            self.assertEqual(len(events), len(cues), events)
            for (a0, b0, _), (a1, b1, _) in zip(events, events[1:]):
                self.assertLessEqual(b0, a1 + 1e-9, events)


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
