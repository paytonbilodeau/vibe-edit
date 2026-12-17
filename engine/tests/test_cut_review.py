"""Hand cuts after the first cut: joins judged by measured level, quiet cut edges, join metrics on a
re-cut, slivers, take proposals and the closing call to action."""
from __future__ import annotations

import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path

os.environ.setdefault("VIBE_EDIT_TRANSCRIBER", "none")  # tests never download Whisper models

from engine import cut_engine, dialogue, story  # noqa: E402
from engine.common import ffmpeg  # noqa: E402

HAVE_FFMPEG = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))


def W(word, start, end):
    return {"word": word, "start": start, "end": end, "confidence": 0.9}


def kept(rid, s, e, rec):
    return {"id": rid, "srcStart": s, "srcEnd": e, "kept": True, "reason": "speech", "recStart": rec, "duration": e - s}


def cut(rid, s, e, rec):
    return {"id": rid, "srcStart": s, "srcEnd": e, "kept": False, "reason": "silence", "recStart": rec, "duration": e - s}


# Closing lines of a short talk: a call to action in several steps, then the sign-off.
CLOSING = [("So", 102.72, 103.22), ("definitely", 103.22, 103.6), ("check", 103.6, 103.88), ("out", 103.88, 104.06),
           ("Clip", 104.06, 104.48), ("Box,", 104.48, 104.74), ("not", 104.84, 105.02), ("sponsored.", 105.02, 105.44),
           ("Just", 105.64, 105.78), ("a", 105.78, 105.98), ("phenomenal,", 105.98, 106.66), ("free,", 106.96, 107.32),
           ("open-source,", 107.56, 107.9), ("amazing", 108.28, 108.68), ("product.", 108.68, 109.02),
           ("Search", 109.32, 109.7), ("it", 109.7, 109.84), ("up.", 109.84, 110.0), ("Clip", 110.1, 110.44),
           ("Box", 110.44, 110.74), ("GitHub.", 110.74, 111.04), ("Give", 111.36, 111.7), ("your", 111.7, 111.84),
           ("AI", 111.84, 112.06), ("the", 112.06, 112.26), ("URL.", 112.26, 112.6), ("Tell", 112.76, 112.84),
           ("it", 112.84, 112.98), ("to", 112.98, 113.08), ("download", 113.08, 113.4), ("and", 113.4, 113.64),
           ("get", 113.64, 113.8), ("everything", 113.8, 114.1), ("set", 114.1, 114.34), ("up", 114.34, 114.56),
           ("and", 114.56, 114.74), ("walk", 114.74, 114.94), ("you", 114.94, 115.06), ("through", 115.06, 115.22),
           ("it.", 115.22, 115.42), ("And", 115.5, 115.78), ("you'll", 115.78, 115.92), ("be", 115.92, 116.04),
           ("up", 116.04, 116.3), ("and", 116.3, 116.56), ("running.", 116.56, 116.92)]


def talk(lines, t0=0.0, dur=0.25, gap=0.08, pause=0.6):
    out, t = [], t0
    for line in lines:
        for tok in line.split():
            out.append(W(tok, round(t, 3), round(t + dur, 3)))
            t += dur + gap
        t += pause
    return out


OPENING = ["If you have more than one AI plan, you need this one place.", "It is one window for every model you pay for.",
           "It's so seamless.", "I pay for all the big ones and switch between them all day.",
           "The models work with each other super well and use the strengths of each one."]


class TakeProposalTest(unittest.TestCase):
    def detect(self, words):
        return cut_engine.detect_retakes_and_mistakes(words, [], 0.005, [], sounds=None, retakes="auto")

    def test_a_saying_is_not_a_take(self):
        words = [W("If", 95.1, 95.34), W("you", 95.34, 95.42), W("know,", 95.42, 95.54), W("you", 95.6, 95.66),
                 W("know.", 95.66, 95.82), W("Then", 96.3, 96.5), W("we", 96.5, 96.6), W("ship", 96.6, 96.9),
                 W("it.", 96.9, 97.1)]
        spans, groups = self.detect(words)
        self.assertEqual((spans, groups), ([], []))

    def test_closing_call_to_action_is_never_proposed_for_removal(self):
        words = talk(OPENING) + [W(w, s, e) for w, s, e in CLOSING]
        spans, groups = self.detect(words)
        removed = [s for s in spans if s["start"] >= 100]
        self.assertEqual(removed, [], removed)
        self.assertFalse(any("GitHub" in t["text"] for g in groups for t in g["takes"]), groups)

    def test_complete_line_said_again_is_still_a_proposal(self):
        words = talk(["If you want to grow your channel, post every single day.",
                      "If you want to grow your channel, post every day."], pause=2.0)
        spans, groups = self.detect(words)
        self.assertEqual(len(groups), 1)
        self.assertTrue(spans[0]["proposed"])
        self.assertIn("vibe_reject_take", spans[0]["proposal"])
        self.assertEqual([t["takeIndex"] for t in groups[0]["takes"]], [1, 2])


class FitClosingTest(unittest.TestCase):
    def test_fit_keeps_every_step_of_the_closing_call_to_action(self):
        words = talk(OPENING) + [W(w, s - 80.0, e - 80.0) for w, s, e in CLOSING]
        end = words[-1]["end"] + 0.2
        ranges = [{"id": "r0", "srcStart": 0.0, "srcEnd": end, "recStart": 0.0, "duration": end, "kept": True,
                   "reason": "speech"}]
        res = story.fit_length(ranges, words, end - 8.0)
        dropped = " ".join(d["text"] for d in res["drops"])
        for line in ("Search it up.", "Give your AI", "Tell it to download", "Clip Box GitHub", "check out Clip Box"):
            self.assertNotIn(line, dropped)
        self.assertTrue(any("Search it up." in p["text"] for p in res["protected"]), res["protected"])
        self.assertTrue(res["drops"], "the opening still has lines to drop")

    def test_call_to_action_lines(self):
        for text in ("Search it up.", "Tell it to download and set it up.", "So definitely check it out.",
                     "Give your AI the URL.", "Subscribe for more."):
            self.assertTrue(dialogue.is_call_to_action(text), text)
        for text in ("It is one window for every model.", "The models work well together."):
            self.assertFalse(dialogue.is_call_to_action(text), text)


class SliverReviewTest(unittest.TestCase):
    def test_kept_piece_under_80_ms_is_a_fix(self):
        db = [-90.0] * 800
        ranges = [kept("a", 0.0, 1.0, 0.0), cut("b", 1.0, 1.8, 1.0), kept("c", 1.8, 1.833333, 1.0),
                  cut("d", 1.833333, 2.5, 1.033333), kept("e", 2.5, 4.0, 1.033333)]
        res = dialogue.review_cut(ranges, [W("Hello.", 0.2, 0.8), W("Bye.", 2.6, 3.2)], db, 0.005, -87.0, -70.0, 4.0)
        sliver = [i for i in res["items"] if i["kind"] == "sliver"]
        self.assertEqual(len(sliver), 1, res["items"])
        self.assertEqual(sliver[0]["severity"], "fix")
        self.assertEqual(sliver[0]["atSec"], 1.8)


@unittest.skipUnless(HAVE_FFMPEG, "FFmpeg not installed")
class MeasuredEdgesTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.tmp = Path(tempfile.mkdtemp(prefix="vibe-cut-review-"))
        # Speech 0.4-1.4 s (the word label runs on to 1.6 s), room tone, speech 2.2-3.4 s with a soft tail
        # to 3.46 s, room tone, speech 3.6-4.6 s.
        cls.clip = cls.tmp / "talk.mp4"
        expr = ("0.3*sin(2*PI*220*t)*(between(t,0.4,1.4)+between(t,2.2,3.4)+between(t,3.6,4.6))"
                "+0.05*sin(2*PI*220*t)*gt(t,3.4)*lt(t,3.46)+0.0005*sin(2*PI*90*t)")
        ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=160x90:r=30:d=5", "-f", "lavfi", "-i", f"aevalsrc='{expr}':s=48000:d=5",
                "-map", "0:v", "-map", "1:a", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k",
                "-shortest", str(cls.clip)])
        cls.words = [W("Hello", 0.4, 1.6), W("there", 2.2, 3.4), W("friend.", 3.62, 4.6)]

    @classmethod
    def tearDownClass(cls) -> None:
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_a_long_word_label_over_a_quiet_edge_is_not_a_contact(self):
        ranges = [kept("a", 0.0, 1.5, 0.0), cut("b", 1.5, 2.1, 1.5), kept("c", 2.1, 4.8, 1.5)]
        res = cut_engine.audit_joins(self.clip, ranges, self.words)
        join = res["joins"][0]
        self.assertFalse(join["edgeContact"], join)
        self.assertEqual(join["issues"], [])
        self.assertIn("Hello", join["labelNotes"][0])
        self.assertEqual(res["edgeContactCount"], 0)

    def test_an_edge_in_sound_fails_and_ranks_first(self):
        # Join 1 only has a long label. Join 2 starts the kept piece inside the soft tail at 3.43 s.
        ranges = [kept("a", 0.0, 1.5, 0.0), cut("b", 1.5, 2.1, 1.5), kept("c", 2.1, 3.0, 1.5),
                  cut("d", 3.0, 3.43, 2.4), kept("e", 3.43, 4.8, 2.4)]
        res = cut_engine.audit_joins(self.clip, ranges, self.words)
        self.assertEqual(res["edgeContactCount"], 1, res["joins"])
        self.assertEqual(res["ranked"][0]["rangeIds"], ["c", "e"])
        self.assertTrue(res["ranked"][0]["edgeContact"])

    def test_cut_edge_moves_to_the_quietest_frame_between_the_words(self):
        # The label gap between "there" and "friend." is 3.4-3.62 s; the label midpoint, rounded to its
        # frame, sits in the soft tail. The quietest frame edge in the gap is after the tail.
        mid = (3.4 + 3.62) / 2
        [edge] = cut_engine.quiet_edges(self.clip, [{"t": mid, "lo": 3.32, "hi": 3.7, "center": mid,
                                                     "round": "down", "mode": "min"}], 30.0)
        self.assertTrue(edge["quiet"], edge)
        self.assertGreaterEqual(edge["t"], 3.47)
        self.assertLess(edge["t"], 3.59)
        self.assertAlmostEqual(edge["t"] * 30, round(edge["t"] * 30), places=4)
        # An edge that is already quiet stays where it was asked for.
        [same] = cut_engine.quiet_edges(self.clip, [{"t": 1.9, "lo": 1.5, "hi": 2.2, "round": "nearest",
                                                     "mode": "keep"}], 30.0)
        self.assertEqual(same["t"], 1.9)
        self.assertFalse(same["moved"])

    def test_a_recut_reports_join_metrics(self):
        ranges = [kept("a", 0.0, 1.5, 0.0), cut("b", 1.5, 2.1, 1.5), kept("c", 2.1, 3.0, 1.5),
                  cut("d", 3.0, 3.43, 2.4), kept("e", 3.43, 5.0, 2.4)]
        rf = self.tmp / "ranges.json"
        rf.write_text(json.dumps({"cutRanges": ranges, "words": self.words}))
        res = cut_engine.render_ranges(self.clip, rf, self.tmp / "recut")
        metrics = res["joinMetrics"]
        self.assertEqual(metrics["joins"], 2)
        self.assertEqual(metrics["tailContactsToFix"], 1)
        self.assertIn("roomToneP99Dbfs", metrics)


if __name__ == "__main__":
    unittest.main()
