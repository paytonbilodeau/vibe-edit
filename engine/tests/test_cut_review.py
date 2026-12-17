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
CLOSING_LINES = ["So definitely check out Tidy Notes, not sponsored.", "Just a handy, free, open-source, simple tool.",
                 "Search it up.", "Tidy Notes GitHub.", "Give your AI the link.",
                 "Tell it to install it and set everything up and show you around.", "And you'll be ready to go."]


def talk(lines, t0=0.0, dur=0.25, gap=0.08, pause=0.6):
    out, t = [], t0
    for line in lines:
        for tok in line.split():
            out.append(W(tok, round(t, 3), round(t + dur, 3)))
            t += dur + gap
        t += pause
    return out


CLOSING = [(w["word"], w["start"], w["end"]) for w in talk(CLOSING_LINES, t0=102.72, dur=0.24, gap=0.06, pause=0.25)]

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

    def test_two_closing_steps_with_different_verbs_are_not_takes(self):
        words = talk(OPENING + ["Use the free template from the website.",
                                "Download the free template from the website.", "See you tomorrow."], pause=2.0)
        spans, groups = self.detect(words)
        self.assertEqual((spans, groups), ([], []))

    def test_closing_steps_with_a_lead_in_or_another_verb_are_not_takes(self):
        for pair in (["Download the free trial from the company website.", "Sign up for the free trial from the company website."],
                     ["Then use the free template from the website.", "Download the free template from the website."]):
            words = talk(OPENING + pair + ["See you tomorrow."], pause=2.0)
            spans, groups = self.detect(words)
            self.assertEqual((spans, groups), ([], []), pair)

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
        for line in ("Search it up.", "Give your AI", "Tell it to install", "Tidy Notes GitHub", "check out Tidy Notes"):
            self.assertNotIn(line, dropped)
        self.assertTrue(any("Search it up." in p["text"] for p in res["protected"]), res["protected"])
        self.assertTrue(res["drops"], "the opening still has lines to drop")

    def test_a_closing_step_just_before_the_last_part_is_kept(self):
        words = talk(["Here is a free tool for writers.", "It checks your text for spelling errors.",
                      "You can run it on a phone.", "The privacy controls keep your drafts on your device.",
                      "It takes a few seconds to start.", "Search it up.", "Choose the free edition.",
                      "Download the installer.", "Open the file.", "See you tomorrow."])
        end = words[-1]["end"] + 0.2
        res = story.fit_length([kept("r1", 0, end, 0)], words, 20)
        dropped = [d["text"] for d in res["drops"]]
        self.assertNotIn("Search it up.", dropped)
        self.assertTrue(dropped, "a line before the closing can still go")

    def test_a_closing_step_with_a_lead_in_still_joins_the_closing(self):
        words = talk(["Here is a free tool for writers.", "It checks your text for spelling errors.",
                      "You can run it on a phone.", "The privacy controls keep your drafts on your device.",
                      "It takes a few seconds to start.", "Search it up.", "Next, choose the free edition.",
                      "Download the installer.", "Open the file.", "See you tomorrow."])
        end = words[-1]["end"] + 0.2
        dropped = [d["text"] for d in story.fit_length([kept("r1", 0, end, 0)], words, 20)["drops"]]
        self.assertNotIn("Search it up.", dropped)
        self.assertNotIn("Next, choose the free edition.", dropped)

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



def _db(spans: list[tuple[float, float]], total: float = 3.0) -> list[float]:
    """5 ms levels: -20 dBFS voice in the spans over a -80 dBFS room."""
    return [-20.0 if any(a <= k * 0.005 < b for a, b in spans) else -80.0 for k in range(int(round(total / 0.005)))]


class LabelsOffEdgeTest(unittest.TestCase):
    """An edge whose label window holds no quiet frame looks just outside it, past no more than 0.1 s of sound."""

    def place(self, db: list[float], reach: float) -> dict:
        edge = {"t": 1.1, "lo": 1.02, "hi": 1.18, "center": 1.1, "round": "down", "mode": "min", "reach": reach}
        return cut_engine._place_quiet_edge(db, 0.0, edge, 30.0, 3.0)

    def test_labels_early_by_a_little_move_the_edge_to_the_measured_quiet(self):
        db = _db([(0.0, 1.25), (1.35, 2.0)])
        self.assertFalse(self.place(db, 0.0)["quiet"])
        edge = self.place(db, 0.15)
        self.assertTrue(edge["quiet"] and edge.get("bySound"), edge)
        self.assertGreater(edge["t"], 1.25)
        self.assertLess(edge["t"], 1.35)
        self.assertAlmostEqual(edge["t"] * 30, round(edge["t"] * 30), places=4)

    def test_never_moves_past_a_whole_word_of_sound(self):
        # The nearest quiet is past 0.14 s of voice: that is a word, not a label offset.
        edge = self.place(_db([(0.0, 1.32), (1.4, 2.0)]), 0.25)
        self.assertFalse(edge["quiet"])
        self.assertNotIn("bySound", edge)
        self.assertTrue(1.02 <= edge["t"] <= 1.18)

    def test_never_moves_past_the_middle_of_a_word_the_cut_must_take(self):
        # Speech runs from 0.5 through the short word "it" (1.00-1.10), then quiet until 1.40. The
        # start edge of a cut of "it" finds no quiet before the word; the quiet after it belongs to
        # the next gap, and an edge there would cut only silence.
        db = _db([(0.5, 1.1), (1.4, 1.8)])
        edge = {"t": 1.0, "lo": 0.92, "hi": 1.05, "center": 1.0, "round": "up", "mode": "min", "reach": 0.15}
        free = cut_engine._place_quiet_edge(db, 0.0, edge, 30.0, 3.0)
        self.assertTrue(free.get("bySound") and free["t"] > 1.1, free)  # what the limit prevents
        held = cut_engine._place_quiet_edge(db, 0.0, {**edge, "maxT": 1.05}, 30.0, 3.0)
        self.assertNotIn("bySound", held)
        self.assertFalse(held["quiet"])
        self.assertTrue(0.92 <= held["t"] <= 1.05, held)
        # The far side of a word, for the end edge, the same way round.
        end = {"t": 1.25, "lo": 1.15, "hi": 1.3, "center": 1.2, "round": "down", "mode": "min", "reach": 0.15}
        db2 = _db([(0.0, 1.0), (1.1, 1.8)])
        self.assertLess(cut_engine._place_quiet_edge(db2, 0.0, end, 30.0, 3.0)["t"], 1.1)
        self.assertNotIn("bySound", cut_engine._place_quiet_edge(db2, 0.0, {**end, "minT": 1.15}, 30.0, 3.0))



class SnapNeverLouderTest(unittest.TestCase):
    def test_an_edge_given_by_time_never_moves_to_a_louder_frame(self):
        # Voice decays into the next word with no quiet frame: the gap is louder than the given time.
        db = [-20.0 if 0.0 <= k * 0.005 < 1.0 else -45.0 if k * 0.005 < 1.2 else -30.0 if k * 0.005 < 1.4
              else -20.0 if k * 0.005 < 2.0 else -80.0 for k in range(600)]
        edge = {"t": 1.3, "lo": 1.22, "hi": 1.38, "center": 1.3, "round": "down", "mode": "min"}
        moved = cut_engine._place_quiet_edge(db, 0.0, edge, 30.0, 3.0)
        self.assertGreater(moved["levelDbfs"], -45.0)  # the gap's quietest frame is still louder than 1.1 s
        kept = cut_engine._place_quiet_edge(db, 0.0, {**edge, "from": 1.1}, 30.0, 3.0)
        self.assertAlmostEqual(kept["t"], 1.1, places=4)
        self.assertEqual(kept["levelDbfs"], -45.0)
        quieter = cut_engine._place_quiet_edge(db, 0.0, {**edge, "from": 0.5}, 30.0, 3.0)
        self.assertNotAlmostEqual(quieter["t"], 0.5, places=3)  # a quieter frame still wins


if __name__ == "__main__":
    unittest.main()
