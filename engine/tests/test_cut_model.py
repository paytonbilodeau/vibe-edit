"""Cut model: pacing modes, pause floors, markers, takes, repeats, decisions and tightening."""
from __future__ import annotations

import json
import os
import random
import shutil
import tempfile
import unittest
from pathlib import Path

os.environ.setdefault("VIBE_EDIT_TRANSCRIBER", "none")  # tests never download Whisper models

from engine import cut_engine, dialogue, sounddet  # noqa: E402
from engine.common import ffmpeg, probe  # noqa: E402

HAVE_FFMPEG = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))
WIN = 0.005


class FrameEdges(unittest.TestCase):
    def test_snapping_cannot_restore_removed_sound(self):
        left, right = cut_engine.snap_to_frames([[0, 1.01], [1.99, 3]], 24, 3)
        self.assertEqual([left, right], cut_engine.snap_to_frames(
            [[0, 1.01], [1.99, 3]], 24, 3, [(1.01, 1.99)]))
        self.assertLessEqual(left[1], 1.01)
        self.assertGreaterEqual(right[0], 1.99)

    def test_single_frames_survive_snapping_and_serialization(self):
        for fps in (24, 30, 30000 / 1001, 60):
            for i in range(int(3 * fps)):
                span = [i / fps, (i + 1) / fps]
                rounded = [round(t, 6) for t in span]
                for edges in (span, rounded):
                    self.assertEqual(cut_engine.snap_to_frames([edges], fps, 3), [rounded])


    def test_edge_at_a_removed_sound_never_clips_the_kept_word(self):
        # An inhale ends 15 ms before the word. The frame edge inside that gap is used when there is
        # one; when the next frame edge falls inside the word, the edge before the gap stays.
        for fps in (24, 25, 30, 60):
            for k in range(10):
                off = k * 0.005
                breath, word = (1.7 + off, 2.005 + off), (2.02 + off, 2.6 + off)
                with self.subTest(fps=fps, off=off):
                    [[start, end]] = cut_engine.snap_to_frames([[breath[1] + 0.005, word[1] + 0.01]], fps, 4,
                                                               [breath], [word])
                    self.assertLessEqual(start, word[0] + 1e-6)
                    self.assertAlmostEqual(start * fps, round(start * fps), places=4)
                    if any(breath[1] <= n / fps <= word[0] for n in range(int(4 * fps))):
                        self.assertGreaterEqual(start, breath[1] - 1e-6)  # a clean frame edge exists: use it
                    # the same at the end of a word that runs into a removed sound
                    [[start, end]] = cut_engine.snap_to_frames([[0.2, 1.0 + off + 0.005]], fps, 4,
                                                               [(1.015 + off, 1.3 + off)], [(0.3, 1.0 + off)])
                    self.assertGreaterEqual(end, 1.0 + off - 1e-6)


def W(word, start, end):
    return {"word": word, "start": start, "end": end, "confidence": 0.9}


def words_from(text, t0=0.0, gaps=None, dur=0.25, gap=0.08):
    """Words for `text`, one every dur + gap seconds; gaps maps a word index to the pause before it."""
    out, t = [], t0
    for i, word in enumerate(text.split()):
        t += (gaps or {}).get(i, gap if i else 0.0)
        out.append(W(word, round(t, 3), round(t + dur, 3)))
        t += dur
    return out


def envelope(duration, speech, breaths=(), seed=7):
    """5 ms levels: room tone near -72 dBFS, speech near -22, breaths near -47 with almost no highs."""
    rnd = random.Random(seed)
    n = int(duration / WIN)
    full = [-72 + rnd.uniform(-1.5, 1.5) for _ in range(n)]
    hf = [-90 + rnd.uniform(-1.5, 1.5) for _ in range(n)]
    for a, b in speech:
        for i in range(int(a / WIN), int(b / WIN)):
            full[i], hf[i] = -22 + rnd.uniform(-2, 2), -34 + rnd.uniform(-2, 2)
    for a, b in breaths:
        for i in range(int(a / WIN), int(b / WIN)):
            full[i], hf[i] = -47 + rnd.uniform(-1, 1), -75 + rnd.uniform(-1, 1)
    return full, hf


# Two lines. Pauses: 0.05 and 0.2 s inside the first, 0.5 s before "things.", 1.5 s with an inhale
# between the lines, then 0.25 and 0.4 s inside the second.
SPANS = [(0.5, 0.9), (0.95, 1.3), (1.5, 1.9), (2.4, 2.8), (4.3, 4.7), (4.75, 5.2), (5.45, 5.8), (6.2, 6.6)]
TEXT = ["Today", "we", "build", "things.", "Then", "we", "ship", "them."]
BREATH = (3.6, 3.9)


def plan_level(level, **kw):
    full, hf = envelope(7.5, SPANS, [BREATH])
    levels = sounddet.analyze_levels(full, WIN)
    words = [W(t, a, b) for (a, b), t in zip(SPANS, TEXT)]
    return cut_engine.plan(levels, full, hf, words, 7.5, 30.0, level, ["cut cut"], **kw)


def kept_spans(res):
    return [(r["srcStart"], r["srcEnd"]) for r in res["cutRanges"] if r["kept"]]


def kept_total(res):
    return sum(b - a for a, b in kept_spans(res))


def kept_air(res, left, right):
    """Seconds of the quiet between two words that stay in the cut."""
    return sum(max(0.0, min(b, right) - max(a, left)) for a, b in kept_spans(res))


class PacingModesTest(unittest.TestCase):
    def test_incomplete_or_empty_transcript_never_hides_a_long_speech_gap(self):
        full, hf = envelope(5, [(0.5, 4.5)])
        for words in ([], [W("First", 0.5, 1), W("last.", 4, 4.5)]):
            with self.subTest(words=words):
                res = cut_engine.plan(sounddet.analyze_levels(full, WIN), full, hf, words, 5, 30, "tight", [])
                self.assertAlmostEqual(kept_air(res, 1, 4), 3.0)
                self.assertIn("unheard_sound", [i["kind"] for i in res["review"]["items"]])

    def test_missing_speech_stays_for_review(self):
        full, hf = envelope(7, [(0.4, 1), (4, 5.2), (6, 6.6)])
        for level in cut_engine.LEVELS:
            res = cut_engine.plan(sounddet.analyze_levels(full, WIN), full, hf,
                                  [W("Now", 0.4, 1), W("done.", 6, 6.6)], 7, 24, level, [])
            self.assertAlmostEqual(kept_air(res, 4, 5.2), 1.2)
            self.assertIn("unheard_sound", [i["kind"] for i in res["review"]["items"]])

    def test_pause_floor_per_mode(self):
        tight, balanced, conservative = (plan_level(x) for x in ("tight", "balanced", "conservative"))
        # 0.2 s pause: cut in Tight (floor 0.15), kept in Balanced and Conservative
        self.assertLess(kept_air(tight, 1.3, 1.5), 0.1)
        self.assertAlmostEqual(kept_air(balanced, 1.3, 1.5), 0.2, delta=0.01)
        self.assertAlmostEqual(kept_air(conservative, 1.3, 1.5), 0.2, delta=0.01)
        # 0.5 s pause: Tight keeps only edge margins, Balanced leaves a short beat, Conservative keeps it
        self.assertLess(kept_air(tight, 1.9, 2.4), 0.1)
        self.assertGreater(kept_air(balanced, 1.9, 2.4), 0.15)
        self.assertLess(kept_air(balanced, 1.9, 2.4), 0.3)
        self.assertAlmostEqual(kept_air(conservative, 1.9, 2.4), 0.5, delta=0.01)
        # the modes differ clearly in length
        self.assertLess(kept_total(tight) + 1.0, kept_total(balanced))
        self.assertLess(kept_total(balanced) + 0.5, kept_total(conservative))

    def test_breath_attached_to_next_word(self):
        spans = [(0.3, 1.0), (2.0, 2.6)]
        full, hf = envelope(3, spans, [(1.65, 1.97)])
        words = [W("Look.", *spans[0]), W("Here.", *spans[1])]
        def run(level):
            return cut_engine.plan(sounddet.analyze_levels(full, WIN), full, hf, words, 3, 30, level, [])
        tight = run("tight")
        self.assertAlmostEqual(kept_air(tight, 1.65, 1.97), 0, delta=0.005)
        self.assertAlmostEqual(kept_air(tight, 2, 2.6), 0.6)
        self.assertAlmostEqual(kept_air(run("conservative"), 1.65, 1.97), 0.32)
        hf[330:394] = full[330:394]
        self.assertAlmostEqual(kept_air(run("tight"), 1.65, 1.97), 0.32)

    def test_soft_last_syllable_is_not_a_breath(self):
        # "button.": a loud syllable, a 50 ms closure, then a soft voiced syllable 23 dB down with almost
        # no highs. The word label ends at the closure, as decoder labels often do.
        full, hf = envelope(2.8, [(0.3, 0.55), (1.6, 2.2)])
        rnd = random.Random(3)
        for i in range(120, 156):
            full[i], hf[i] = -45 + rnd.uniform(-1, 1), -68 + rnd.uniform(-1, 1)
        words = [W("button.", 0.3, 0.57), W("Next", 1.6, 2.2)]
        for level in cut_engine.LEVELS:
            res = cut_engine.plan(sounddet.analyze_levels(full, WIN), full, hf, words, 2.8, 30, level, [])
            with self.subTest(level=level):
                self.assertAlmostEqual(kept_air(res, 0.6, 0.78), 0.18, delta=0.001)
                self.assertEqual(res["breaths"], [])
                self.assertFalse([r for r in res["cutRanges"] if r["reason"] == "breath"])

    def test_inhale_between_two_words_with_no_pause_stays(self):
        # one run of sound: word, a quiet low stretch, word. It may be an inhale or the first word's
        # soft ending, so it is never cut out of running speech.
        full, hf = envelope(3, [(0.3, 1.0), (1.34, 2.0)], [(1.02, 1.32)])
        words = [W("Look", 0.3, 1.0), W("here.", 1.34, 2.0)]
        res = cut_engine.plan(sounddet.analyze_levels(full, WIN), full, hf, words, 3, 30, "tight", [])
        self.assertAlmostEqual(kept_air(res, 1.02, 1.32), 0.3, delta=0.001)
        self.assertEqual(res["breaths"], [])
        # ... and a person is asked to listen
        self.assertEqual([(u["start"], u["end"], u["afterWord"]) for u in res["uncertainBreaths"]], [(1.02, 1.32, True)])
        notes = [i["message"] for i in res["review"]["items"] if i["kind"] == "breath_or_consonant"]
        self.assertEqual(len(notes), 1)
        self.assertIn("the end of a word", notes[0])

    def test_breaths_per_mode(self):
        tight, balanced, conservative = (plan_level(x) for x in ("tight", "balanced", "conservative"))
        self.assertEqual([(b["start"], b["end"]) for b in tight["breaths"]], [BREATH])
        self.assertLess(kept_air(tight, *BREATH), 0.05)
        # Balanced keeps a breath that leads into a new thought after a full stop
        self.assertAlmostEqual(kept_air(balanced, *BREATH), 0.3, delta=0.01)
        self.assertAlmostEqual(kept_air(conservative, *BREATH), 0.3, delta=0.01)

    def test_breath_mid_sentence_goes_in_balanced(self):
        spans = [(0.5, 0.9), (1.6, 2.0)]
        full, hf = envelope(3.0, spans, [(1.05, 1.35)])
        levels = sounddet.analyze_levels(full, WIN)
        words = [W("Because", 0.5, 0.9), W("then", 1.6, 2.0)]
        res = cut_engine.plan(levels, full, hf, words, 3.0, 30.0, "balanced", [])
        self.assertLess(kept_air(res, 1.05, 1.35), 0.05)

    def test_loud_noise_is_not_a_breath(self):
        sounds = [{"start": 0.5, "end": 1.0, "peakDbfs": -20.0, "meanDbfs": -24.0},
                  {"start": 1.2, "end": 1.5, "peakDbfs": -24.0, "meanDbfs": -26.0},
                  {"start": 1.7, "end": 2.2, "peakDbfs": -20.0, "meanDbfs": -24.0}]
        full = [-80.0] * 600
        hf = [-100.0] * 600
        unsure = []
        self.assertEqual(cut_engine.classify_breaths(sounds, [], full, hf, WIN, unsure), [])
        self.assertEqual(unsure, [])

    def test_open_and_end_air(self):
        for level, most in (("tight", 0.08), ("balanced", 0.32), ("conservative", 0.32)):
            res = plan_level(level)
            first, last = kept_spans(res)[0], kept_spans(res)[-1]
            self.assertLessEqual(0.5 - first[0], 0.04, level)  # opens on the first word
            self.assertLessEqual(last[1] - 6.6, most + 1 / 30, level)
            self.assertGreaterEqual(last[1], 6.6, level)

    def test_summary_names_each_level(self):
        res = plan_level("conservative")
        self.assertEqual(res["pacing"]["level"], "conservative")
        self.assertIn("Mistakes only", res["pacing"]["summary"])
        for text in cut_engine.LEVEL_SUMMARY.values():
            self.assertNotIn("\u2014", text)

    def test_no_kept_piece_shorter_than_eight_frames_made_by_splitting(self):
        res = plan_level("tight")
        merged = cut_engine._merged_kept(res["cutRanges"])
        for a, b in merged[1:]:
            self.assertGreaterEqual(b - a, cut_engine.MIN_PIECE_FRAMES / 30.0 - 1e-6)


def lost_ms(res, a, b):
    """Milliseconds of the sound between a and b that the cut removes."""
    return round((b - a - kept_air(res, a, b)) * 1000, 1)


def at(*ms):
    """Times given in whole milliseconds, as seconds."""
    return tuple(m / 1000 for m in ms)


def painted(spans):
    """The same spans nudged a tenth of a millisecond, so `envelope` paints whole 5 ms windows."""
    return [(a + 1e-4, b + 1e-4) for a, b in spans]


class OffGridEdgesTest(unittest.TestCase):
    """Cuts beside a removed inhale or stutter, with the words off the frame grid."""

    def test_inhale_beside_a_word_costs_the_word_nothing(self):
        for fps in (24, 25, 30, 60):
            for k in range(10):
                off = 5 * k
                speech = [at(300 + off, 1000 + off), at(2020 + off, 2600 + off)]
                breaths = [at(1015 + off, 1300 + off), at(1700 + off, 2005 + off)]
                full, hf = envelope(3.2, painted(speech), painted(breaths))
                words = [W("Go", *speech[0]), W("Deep.", *speech[1])]
                res = cut_engine.plan(sounddet.analyze_levels(full, WIN), full, hf, words, 3.2, fps, "tight", [])
                with self.subTest(fps=fps, off=off):
                    self.assertLessEqual(lost_ms(res, *speech[0]), 5.5)
                    self.assertLessEqual(lost_ms(res, *speech[1]), 5.5)
                    self.assertLess(kept_air(res, breaths[1][0] + 0.05, breaths[1][1] - 0.05), 0.01)

    def test_removed_stutter_costs_the_kept_word_nothing(self):
        for fps in (24, 30):
            for k in range(10):
                t = 300 + 5 * k
                first, try_, again, last = at(t, t + 300), at(t + 300, t + 380), at(t + 400, t + 700), at(t + 700, t + 1100)
                # "the" is cut short and said again: the short first try is removed without asking
                words = [W("I", *first), W("the", *try_), W("the", *again), W("plan.", *last)]
                full, hf = envelope(2.4, painted([(first[0], last[1])]))
                res = cut_engine.plan(sounddet.analyze_levels(full, WIN), full, hf, words, 2.4, fps, "balanced", [])
                with self.subTest(fps=fps, t=t):
                    self.assertTrue(any(not r["kept"] and r["reason"] == "mistake" for r in res["cutRanges"]))
                    self.assertLessEqual(lost_ms(res, *again), 5.5)
                    self.assertLessEqual(lost_ms(res, *first), 5.5)


class PauseBesideBreathTest(unittest.TestCase):
    """A long pause next to an inhale that touches a word is cut at tight pace like any other pause."""

    def cut(self, speech, breath, seed):
        full, hf = envelope(4.0, painted(speech), painted([breath]), seed)
        words = [W("Done.", *speech[0]), W("Next", *speech[1])]
        return cut_engine.plan(sounddet.analyze_levels(full, WIN), full, hf, words, 4.0, 30, "tight", [])

    def test_pause_after_an_inhale_that_follows_a_word(self):
        for seed in range(1, 21):
            speech = [at(300, 1000), at(2850, 3500)]
            res = self.cut(speech, at(1015, 1300), seed)
            with self.subTest(seed=seed):
                self.assertLess(kept_air(res, 1.32, 2.83), 0.05)
                for word in speech:
                    self.assertLessEqual(lost_ms(res, *word), 5.5)

    def test_pause_before_an_inhale_that_leads_into_a_word(self):
        for seed in range(1, 21):
            speech = [at(300, 1000), at(2815, 3500)]
            res = self.cut(speech, at(2500, 2800), seed)
            with self.subTest(seed=seed):
                self.assertLess(kept_air(res, 1.02, 2.48), 0.05)
                self.assertLess(kept_air(res, 2.52, 2.78), 0.01)
                for word in speech:
                    self.assertLessEqual(lost_ms(res, *word), 5.5)


def paint(full, hf, a, b, level, high, seed=5):
    """Paint a sound from a to b: `level` dBFS full band, `high` dBFS above 5 kHz."""
    rnd = random.Random(seed)
    for i in range(int(round(a / WIN)), int(round(b / WIN))):
        full[i], hf[i] = level + rnd.uniform(-1, 1), high + rnd.uniform(-1, 1)


def note_kinds(res):
    return [i["kind"] for i in res["review"]["items"]]


class UnlabelledSoundTest(unittest.TestCase):
    """Sounds with no words: possible missed speech stays for review, room noise goes with its pause."""

    SPEECH = [(0.5, 1.5), (4.0, 5.0)]

    def two_lines(self, level, *sounds):
        full, hf = envelope(5.5, self.SPEECH)
        for a, b, loud, high in sounds:
            paint(full, hf, a, b, loud, high)
        words = [W("First.", *self.SPEECH[0]), W("Second.", *self.SPEECH[1])]
        return cut_engine.plan(sounddet.analyze_levels(full, WIN), full, hf, words, 5.5, 30, level, [])

    def test_faint_noise_in_a_pause_goes(self):
        # 24 dB under the speech: a tick too short to be a breath, and a hiss too bright to be one
        for level in cut_engine.LEVELS:
            res = self.two_lines(level, (2.0, 2.09, -46, -62), (2.8, 2.96, -46, -50))
            with self.subTest(level=level):
                self.assertLess(kept_air(res, 1.95, 3.0), 0.01)
                self.assertNotIn("unheard_sound", note_kinds(res))

    def test_loud_sound_between_two_lines_stays_for_review(self):
        for level in cut_engine.LEVELS:
            res = self.two_lines(level, (2.4, 2.8, -20, -60))
            with self.subTest(level=level):
                self.assertAlmostEqual(kept_air(res, 2.4, 2.8), 0.4, delta=0.01)
                self.assertIn("unheard_sound", note_kinds(res))

    def marker_then(self, a, b, high):
        """A broken-off line, the marker, a loud sound from a to b seconds after it, then the redo."""
        words = words_from("We built the thing for. Cut cut. We built the editor for creators.", t0=0.5, gaps={5: 0.4, 7: 2.5})
        end = words[6]["end"]
        full, hf = envelope(words[-1]["end"] + 1, [(w["start"], w["end"]) for w in words])
        paint(full, hf, end + a, end + b, -20, high)
        res = cut_engine.plan(sounddet.analyze_levels(full, WIN), full, hf, words, len(full) * WIN, 30, "balanced",
                              cut_engine.DEFAULT_MARKERS)
        return res, round(kept_air(res, end + a, end + b), 3)

    def test_short_sound_between_a_marker_and_the_redo_goes(self):
        # after the marker the speaker is resetting: a groan or a knock there is not part of any take
        res, kept = self.marker_then(0.3, 0.7, -60)
        self.assertLess(kept, 0.01)
        self.assertNotIn("unheard_sound", note_kinds(res))
        # a long one may be the start of the redo that the recognizer missed
        res, kept = self.marker_then(0.3, 1.5, -34)
        self.assertAlmostEqual(kept, 1.2, delta=0.01)
        self.assertIn("unheard_sound", note_kinds(res))

    def test_tight_keeps_short_mixed_band_speech_and_threshold_length_sound(self):
        res = self.two_lines("tight", (2.2, 2.35, -20, -34), (3.1, 3.3, -20, -60))
        self.assertAlmostEqual(kept_air(res, 2.2, 2.35), 0.15, delta=0.01)
        self.assertAlmostEqual(kept_air(res, 3.1, 3.3), 0.20, delta=0.01)

    def test_short_loud_knock_goes_at_tight_pace_only(self):
        # a knock and a click as loud as the speech, both shorter than a spoken word that stands alone
        for level in cut_engine.LEVELS:
            res = self.two_lines(level, (2.2, 2.35, -20, -60), (3.0, 3.1, -20, -24))
            with self.subTest(level=level):
                if level == "tight":
                    self.assertLess(kept_air(res, 2.15, 3.15), 0.01)
                    self.assertNotIn("unheard_sound", note_kinds(res))
                else:
                    self.assertAlmostEqual(kept_air(res, 2.2, 2.35), 0.15, delta=0.01)
                    self.assertAlmostEqual(kept_air(res, 3.0, 3.1), 0.1, delta=0.01)
                    self.assertIn("unheard_sound", note_kinds(res))

    def test_many_sounds_fold_into_one_note(self):
        from unittest.mock import patch
        spots = [2.0, 3.2, 4.4, 5.6, 6.8, 8.0]

        def notes_for(count):
            full, hf = envelope(11, [(0.5, 1.0), (10.0, 10.5)])
            for t in spots[:count]:
                paint(full, hf, t, t + 0.4, -20, -60)
            words = [W("First.", 0.5, 1.0), W("Second.", 10.0, 10.5)]
            levels = sounddet.analyze_levels(full, WIN)
            res = cut_engine.plan(levels, full, hf, words, 11, 30, "balanced", [])
            with patch.object(cut_engine, "_analysis", return_value=(full, hf, WIN, levels, 11)):
                review = cut_engine.review_ranges(Path("source.wav"), res["cutRanges"], words)
            return [[i for i in items if i["kind"] == "unheard_sound"]
                    for items in (res["review"]["items"], review["items"])]

        for notes in notes_for(3):
            self.assertEqual([n["atSec"] for n in notes], spots[:3])
        for notes in notes_for(6):
            self.assertEqual(len(notes), 1)
            self.assertEqual((notes[0]["atSec"], notes[0]["count"], notes[0]["timesSec"]), (2.0, 6, spots[:3]))
            self.assertIn("6 sounds", notes[0]["message"])
            self.assertIn("2.00 s, 3.20 s and 4.40 s", notes[0]["message"])


class MarkerTest(unittest.TestCase):
    def markers(self, words):
        return cut_engine.find_markers(words, ["cut", "cut cut", "cut to cut", "full stop restart"])

    def test_only_configured_phrases_fire(self):
        for text in ("Press Command C, then Command V", "Cut. Welcome back.", "Again. Now listen."):
            for markers in ([], cut_engine.DEFAULT_MARKERS):
                with self.subTest(text=text, markers=markers):
                    self.assertEqual(cut_engine.find_markers(words_from(text), markers), [])
        # a doubled marker written with a word between its halves is still the configured marker
        self.assertEqual(cut_engine.find_markers(words_from("Cut to cut. Try this."), []), [])
        spans = cut_engine.find_markers(words_from("Cut to cut. Try this."), cut_engine.DEFAULT_MARKERS)
        self.assertEqual([(s["reason"], s["start"]) for s in spans], [("retake", 0.0)])

    def default_spans(self, said, redo="We built the editor for creators."):
        """Marker spans for: a broken-off line, `said`, then the redo. Pauses sit around what was said."""
        n = len(said.split())
        words = words_from(f"We built the thing for. {said} {redo}", gaps={5: 0.6, 5 + n: 0.6})
        return words, cut_engine.find_markers(words, cut_engine.DEFAULT_MARKERS)

    def test_marker_variants_a_recognizer_writes(self):
        for said in ("Cut cut.", "Cuts cut.", "Cut cuts.", "Cuts, cut.", "Cut's cut.", "Cut. Cut.", "Cut to cut.",
                     "Cut the cut.", "Cut, cut, cut.", "Cut cut cut", "Cut. Cut. Cut.", "Cuts, cut. Cuts, cut.",
                     "Cut-cut.", "Cut to cut, cut."):
            with self.subTest(said=said):
                words, spans = self.default_spans(said)
                n = len(said.split())
                self.assertEqual([s["reason"] for s in spans], ["mistake", "retake"])
                # the failed line and every word of the marker go; the redo starts clean
                self.assertEqual((spans[0]["start"], spans[0]["end"]), (words[0]["start"], words[4]["end"]))
                self.assertEqual((spans[1]["start"], spans[1]["end"]), (words[5]["start"], words[4 + n]["end"]))

    def test_marker_words_used_as_content_stay(self):
        for text in ("So I cut the cut scene short and moved on.", "Then the cuts cut deeper into the story.",
                     "We go from cut to cut very quickly here.", "Every cut, cut by hand, took an hour.",
                     "He said cut to cut down on the noise."):
            with self.subTest(text=text):
                self.assertEqual(cut_engine.find_markers(words_from(text), cut_engine.DEFAULT_MARKERS), [])
        # a break on one side is not enough for a marker that is not written exactly
        words = words_from("We trimmed the film from cut to cut. Then we added music.", gaps={8: 0.6})
        self.assertEqual(cut_engine.find_markers(words, cut_engine.DEFAULT_MARKERS), [])

    def test_redo_that_starts_with_the_marker_word_keeps_it(self):
        words, spans = self.default_spans("Cut cut.", redo="Cut the intro shorter for creators.")
        self.assertEqual([s["reason"] for s in spans], ["mistake", "retake"])
        self.assertEqual(spans[1]["end"], words[6]["end"])  # "Cut the intro ..." is the redo, not the marker

    def test_broken_off_start_goes_with_the_failed_attempt(self):
        # a start that breaks off mid-word, a second try that fails, the marker, then the good take
        for broken in ("doz...", "doz…", "doz-", "doz —", "doz -"):
            text = f"We ship it weekly. It costs about a {broken} It costs, well, twelve credits a month. Cut, cut. " \
                   "It costs, well, about twelve credits each month. Then you can cancel."
            first = 4
            marker = text.split().index("Cut,")
            words = words_from(text, gaps={first: 0.9, marker: 0.3, marker + 2: 0.4})
            spans = cut_engine.find_markers(words, cut_engine.DEFAULT_MARKERS)
            with self.subTest(broken=broken):
                self.assertEqual([s["reason"] for s in spans], ["mistake", "retake"])
                # the broken start and the failed try both go; the finished line before them stays
                self.assertEqual((spans[0]["start"], spans[0]["end"]), (words[first]["start"], words[marker - 1]["end"]))
                self.assertNotIn("reviewNote", spans[0])

    def test_broken_off_start_still_stops_at_a_pause_and_at_the_limits(self):
        # a pause after the broken words: they may be a line that trailed off, so they stay
        text = "I like this tool... It makes editing so, cut cut. It makes editing so easy."
        words = words_from(text, gaps={4: 0.8, 8: 0.3, 10: 0.5})
        spans = cut_engine.find_markers(words, cut_engine.DEFAULT_MARKERS)
        self.assertEqual(spans[0]["start"], words[4]["start"])
        # too many words the redo never says: all but the last clause stay, with a note
        text = "First we cover pricing models, revenue targets, onboarding flows and client contr... " \
               "Then reporting dashboards for everyone, cut cut. Then reporting dashboards for the team."
        marker = text.split().index("cut")
        words = words_from(text, gaps={marker: 0.3, marker + 2: 0.5})
        spans = cut_engine.find_markers(words, cut_engine.DEFAULT_MARKERS)
        self.assertEqual(spans[0]["start"], words[text.split().index("Then")]["start"])
        self.assertIn("contr...", spans[0]["reviewNote"])

    def flub_spans(self, text, gaps):
        """Marker spans for `text`; `gaps` maps a word of the text (its first use) or an index to the pause before it."""
        parts = text.split()
        at_index = {(parts.index(k) if isinstance(k, str) else k): v for k, v in gaps.items()}
        words = words_from(text, gaps=at_index)
        return words, parts, cut_engine.find_markers(words, cut_engine.DEFAULT_MARKERS)

    def test_no_punctuation_a_pause_marks_where_the_flub_starts(self):
        text = "we ship every week the price is ten dollars per cut cut the price is ten dollars per month so most teams win"
        words, parts, spans = self.flub_spans(text, {4: 0.7, "cut": 0.3, 12: 0.5, "so": 0.7})
        self.assertEqual([s["reason"] for s in spans], ["mistake", "retake"])
        self.assertEqual((spans[0]["start"], spans[0]["end"]), (words[4]["start"], words[9]["end"]))
        self.assertEqual(spans[1]["end"], words[11]["end"])

    def test_no_punctuation_and_no_pause_the_redo_marks_where_the_flub_starts(self):
        text = "we ship every week the price is ten dollars per cut cut the price is ten dollars per month so most teams win"
        words, parts, spans = self.flub_spans(text, {"cut": 0.3, 12: 0.5, "so": 0.7})
        self.assertEqual([s["reason"] for s in spans], ["mistake", "retake"])
        # the line the redo never says stays, and the note names it
        self.assertEqual((spans[0]["start"], spans[0]["end"]), (words[4]["start"], words[9]["end"]))
        self.assertIn("we ship every week", spans[0]["reviewNote"])
        # the redo may open with a word the flub did not have
        text = "we ship every week the price is ten dollars per cut cut okay the price is ten dollars per month"
        words, parts, spans = self.flub_spans(text, {"cut": 0.3, 12: 0.5})
        self.assertEqual(spans[0]["start"], words[4]["start"])

    def test_restart_inside_a_sentence_keeps_the_part_the_redo_does_not_say(self):
        words, parts, spans = self.flub_spans("So we ship weekly and the price is, cut cut. The price is ten dollars.", {"cut": 0.3, 9: 0.5})
        self.assertEqual(spans[0]["start"], words[5]["start"])
        self.assertIn("we ship weekly", spans[0]["reviewNote"])
        # a slip of a word or two before the restart is part of the flub
        words, parts, spans = self.flub_spans("The prize, the price is, cut cut. The price is ten dollars.", {"cut": 0.3, 7: 0.5})
        self.assertEqual(spans[0]["start"], words[0]["start"])

    def test_no_punctuation_ramble_is_never_dropped_without_a_note(self):
        ramble = ("first we talk about pricing models and revenue targets for agencies then onboarding flows client "
                  "contracts and weekly reporting dashboards for everyone involved in the launch")
        n = len(ramble.split())
        # the redo says the last words again: only those go
        words, parts, spans = self.flub_spans(ramble + " the price is ten per cut cut the price is ten per month", {"cut": 0.3, n + 7: 0.5})
        mistake = spans[0]
        self.assertEqual((mistake["reason"], mistake["start"]), ("mistake", words[n]["start"]))
        self.assertIn("reviewNote", mistake)
        # the redo says none of it: nothing is taken but the marker, and a person is told
        words, parts, spans = self.flub_spans(ramble + " cut cut pricing matters most", {"cut": 0.3, n + 2: 0.5})
        self.assertEqual([s["reason"] for s in spans], ["retake"])
        self.assertIn("reviewNote", spans[0])
        for s in spans:
            self.assertLessEqual(s["end"] - s["start"], cut_engine.MARKER_MAX_DROP_SEC)

    def test_redo_that_starts_at_the_line_before_a_broken_fragment(self):
        # the speaker finishes a line, breaks off in the next one, and after the marker says both again
        text = "It mixes well. Step three is the mixer. The mixer comes with nine... Cut cut. Step three is the mixer. " \
               "The mixer comes with nine clean presets."
        words, parts, spans = self.flub_spans(text, {3: 0.4, "Cut": 2.0, 15: 0.4})
        self.assertEqual([s["reason"] for s in spans], ["mistake", "retake"])
        self.assertEqual((spans[0]["start"], spans[0]["end"]), (words[3]["start"], words[12]["end"]))

    def test_line_before_the_marker_that_the_redo_only_echoes_stays(self):
        text = "The pricing model is simple. The pricing model... Cut cut. The pricing model has three tiers."
        words, parts, spans = self.flub_spans(text, {5: 0.4, "Cut": 0.5, 10: 0.5})
        self.assertEqual((spans[0]["reason"], spans[0]["start"]), ("mistake", words[5]["start"]))
        text = "The price is ten dollars. The price for teams is twenty, cut cut. The price for teams is twenty dollars."
        words, parts, spans = self.flub_spans(text, {5: 0.4, "cut": 0.3, 13: 0.5})
        self.assertEqual((spans[0]["reason"], spans[0]["start"]), ("mistake", words[5]["start"]))

    def test_restart_phrases_act_without_being_configured(self):
        for phrase in cut_engine.RESTART_PHRASES:
            said = phrase.capitalize() + "."
            with self.subTest(phrase=phrase):
                words, spans = self.default_spans(said)
                n = len(said.split())
                self.assertEqual([s["reason"] for s in spans], ["mistake", "retake"])
                self.assertEqual((spans[0]["start"], spans[1]["end"]), (words[0]["start"], words[4 + n]["end"]))
                # an empty list turns spoken markers off, restart phrases included
                self.assertEqual(cut_engine.find_markers(words, []), [])

    def test_restart_phrase_needs_to_stand_alone_with_a_redo_after_it(self):
        # nothing is redone after it: the speaker means the words
        words = words_from("We film it all in one go. Let me start over. That is the whole trick.", gaps={7: 0.6, 11: 0.6})
        self.assertEqual(cut_engine.find_markers(words, cut_engine.DEFAULT_MARKERS), [])
        # inside a sentence it is content
        words = words_from("When a line fails I say let me redo that and keep going.")
        self.assertEqual(cut_engine.find_markers(words, cut_engine.DEFAULT_MARKERS), [])

    def test_single_words_and_instructions_are_opt_in(self):
        again = words_from("We built the thing for. Again. We built the thing for creators.", gaps={5: 0.6, 6: 0.6})
        cut = words_from("We built the thing for. Cut. We built the thing for creators.", gaps={5: 0.6, 6: 0.6})
        note = words_from("That is right. Command zoom in here command. Done.", gaps={3: 0.6, 8: 0.6})
        for words in (again, cut, note):
            self.assertEqual(cut_engine.find_markers(words, cut_engine.DEFAULT_MARKERS), [])
        on = [*cut_engine.DEFAULT_MARKERS, "again", "cut", "command"]
        self.assertEqual([s["reason"] for s in cut_engine.find_markers(again, on)], ["mistake", "retake"])
        self.assertEqual([s["reason"] for s in cut_engine.find_markers(cut, on)], ["mistake", "retake"])
        spans = cut_engine.find_markers(note, on)
        self.assertEqual([(s["reason"], s["instruction"]) for s in spans], [("command", "zoom in here")])

    def test_single_word_cue_is_matched_exactly(self):
        # "cut" as a cue is opt-in and never matched loosely
        words = words_from("We built the thing for. Cuts. We built the thing for creators.", gaps={5: 0.6, 6: 0.6})
        self.assertEqual(cut_engine.find_markers(words, ["cut"]), [])
        words = words_from("We built the thing for. Cut. We built the thing for creators.", gaps={5: 0.6, 6: 0.6})
        self.assertEqual([s["reason"] for s in cut_engine.find_markers(words, ["cut"])], ["mistake", "retake"])

    def test_content_mention_stays(self):
        self.assertEqual(self.markers(words_from("So we cut the video here and move on.")), [])

    def test_doubled_marker_heard_as_cut_to_cut(self):
        spans = self.markers(words_from("This is the wrong line. Cut to cut. This is the right line.",
                                        gaps={5: 0.5, 8: 0.6}))
        self.assertEqual([s["reason"] for s in spans], ["mistake", "retake"])
        self.assertEqual(spans[0]["start"], 0.0)
        self.assertLess(spans[1]["end"], 3.1)

    def test_single_cue_needs_a_redo(self):
        # "Cut." said alone with nothing redone after it is part of the line
        words = words_from("We film it all in one go. Cut. That is the whole trick.", gaps={7: 0.5, 8: 0.5})
        self.assertEqual(self.markers(words), [])
        # ... and acts when the next line says the broken-off attempt again
        words = words_from("The best way to start is Cut. The best way to start is simple.", gaps={6: 0.5, 7: 0.5})
        spans = self.markers(words)
        self.assertEqual([s["reason"] for s in spans], ["mistake", "retake"])

    def test_slate_before_the_first_line_is_removed(self):
        spans = self.markers(words_from("Cut. Welcome back to the channel.", gaps={1: 0.8}))
        self.assertEqual([(s["reason"], s["start"]) for s in spans], [("retake", 0.0)])

    def test_marker_never_drops_a_long_stretch_without_a_note(self):
        long = ("First we talk about pricing models and revenue targets for agencies, then onboarding flows, "
                "client contracts and weekly reporting dashboards for everyone involved")
        n = len(long.split())
        words = words_from(long + ", cut cut. So pricing matters.", gaps={n: 0.5, n + 2: 0.6})
        spans = self.markers(words)
        mistake = next(s for s in spans if s["reason"] == "mistake")
        self.assertIn("reviewNote", mistake)
        self.assertGreater(mistake["start"], 2.0)  # the opening clauses stay
        self.assertLessEqual(mistake["end"] - mistake["start"], cut_engine.MARKER_MAX_DROP_SEC)


class TakeTest(unittest.TestCase):
    def detect(self, words, **kw):
        return cut_engine.detect_retakes_and_mistakes(words, [], WIN, [], sounds=None, **kw)

    LINES = "If you want to grow your channel, post every single day. If you want to grow your channel, post every day."

    def test_complete_take_said_again_is_a_proposal(self):
        spans, groups = self.detect(words_from(self.LINES, gaps={11: 2.0}), retakes="auto")
        self.assertEqual(len(groups), 1)
        self.assertTrue(spans[0]["proposed"])
        self.assertIn("Kept for you to check", spans[0]["proposal"])
        self.assertTrue(groups[0]["proposed"])
        self.assertNotIn("selectedTake", groups[0])
        self.assertEqual(groups[0]["recommendedTake"], 2)

    def test_blanket_removal_when_asked(self):
        spans, groups = self.detect(words_from(self.LINES, gaps={11: 2.0}), retakes="remove")
        self.assertFalse(spans[0].get("proposed"))
        self.assertEqual(groups[0]["selectedTake"], 2)
        self.assertEqual(groups[0]["selectedIndex"], 2)

    def test_parallel_clauses_survive_a_pause(self):
        words = words_from("It works on Mac, it works on Windows and Linux too.", gaps={4: 0.5})
        self.assertEqual(self.detect(words), ([], []))

    def test_false_start_is_removed(self):
        words = words_from("Today we are Today we are building the editor.", gaps={3: 0.8})
        words[2]["word"] = "are"
        spans, groups = self.detect(words, retakes="auto")
        self.assertEqual([(s["reason"], s.get("proposed", False)) for s in spans], [("mistake", False)])
        self.assertEqual(groups[0]["selectedTake"], 2)

    def test_lines_that_share_only_an_opener_are_not_takes(self):
        spans, groups = self.detect(
            words_from("So the first thing is pricing. So the second thing is the offer itself.", gaps={6: 1.5}),
            retakes="auto")
        self.assertEqual((spans, groups), ([], []))

    def test_lines_far_apart_are_not_takes(self):
        words = words_from(self.LINES, gaps={11: 40.0})
        self.assertEqual(self.detect(words, retakes="remove"), ([], []))

    def test_similarity_scores(self):
        a = "if you want to grow your channel post every day".split()
        self.assertGreater(cut_engine.take_similarity(a, a + ["now"]), 0.9)
        self.assertLess(cut_engine.take_similarity("we built the audio engine".split(),
                                                   "we built the color pipeline".split()), 0.55)


class RepeatCheckRule(unittest.TestCase):
    """The review's repeat check only reports a phrase of three or more words said again within about 10 s."""

    def check(self, said: list[tuple[str, float]]) -> list[dict]:
        words = []
        for text, at in said:
            for i, word in enumerate(text.split()):
                words.append({"word": word, "start": round(at + i * 0.4, 3), "end": round(at + i * 0.4 + 0.35, 3)})
        ranges = [{"id": "r1", "srcStart": 0.0, "srcEnd": 60.0, "kept": True, "recStart": 0.0, "duration": 60.0}]
        return cut_engine.check_repeats(ranges, words)["repeats"]

    def test_two_words_far_apart_are_not_a_repeat(self):
        self.assertEqual(self.check([("open the plan", 1.0), ("then we wait", 10.0), ("the plan", 29.0)]), [])

    def test_three_words_more_than_ten_seconds_apart_are_not_a_repeat(self):
        self.assertEqual(self.check([("open the door now", 1.0), ("and then wait", 6.0), ("open the door now", 14.0)]), [])

    def test_three_words_said_again_soon_are_a_repeat_with_source_times(self):
        reps = self.check([("open the door now", 1.0), ("open the door now", 4.0), ("and rest", 8.0)])
        self.assertEqual(len(reps), 1)
        self.assertEqual(reps[0]["phrase"], "open the door now")
        self.assertEqual((reps[0]["firstSrcStart"], reps[0]["secondSrcStart"]), (1.0, 4.0))


class RepeatTest(unittest.TestCase):
    def detect(self, words, **kw):
        return cut_engine.detect_retakes_and_mistakes(words, [], WIN, [], sounds=None, **kw)

    def test_emphasis_repeats_stay(self):
        for text in ("Yep, yep, yep. That works.", "No no, that is wrong.", "It is very very fast."):
            spans, _ = self.detect(words_from(text, gap=0.05), retakes="auto")
            self.assertEqual(spans, [], text)

    def test_chant_stays(self):
        spans, groups = self.detect(words_from("Do it. Do it. Do it. Then rest."), retakes="auto")
        self.assertEqual((spans, groups), ([], []))

    def test_grammatical_doubles_stay(self):
        for text in ("that that matters", "checked in in Boston", "she had had enough",
                     "what it is is clear", "they do do that", "turn it on on Monday"):
            with self.subTest(text=text):
                self.assertEqual(self.detect(words_from(text))[0], [])

    def test_proposal_starts_at_midpoint_of_overlapping_labels(self):
        words = [W("Intro", 0.1, 0.55), W("the", 0.5, 0.8), W("the", 0.85, 1.15), W("plan", 1.2, 1.5)]
        full, hf = envelope(2, [(0.1, 1.5)])
        result = cut_engine.plan(sounddet.analyze_levels(full, WIN), full, hf, words, 2, 30, "balanced", [])
        proposal = next(r for r in result["cutRanges"] if r.get("proposed"))
        self.assertAlmostEqual(proposal["srcStart"], 0.525)

    def test_two_full_strength_words_are_reviewed(self):
        words = words_from("the the plan")
        spans, _ = cut_engine.detect_retakes_and_mistakes(words, [-18] * 200, WIN, [])
        self.assertTrue(spans[0].get("proposed"))
        words[0]["end"] = 0.08
        spans, _ = cut_engine.detect_retakes_and_mistakes(words, [-18] * 200, WIN, [])
        self.assertFalse(spans[0].get("proposed"))

    def test_stutter_goes_unless_repeats_are_kept(self):
        words = words_from("I think the the plan works.", gap=0.05)
        spans, _ = self.detect(words, retakes="auto")
        self.assertEqual([(s["reason"], s["start"]) for s in spans], [("mistake", 0.6)])
        self.assertEqual(self.detect(words, retakes="auto", keep_repeats=True)[0], [])
        spans, _ = self.detect(words, retakes="propose")
        self.assertTrue(spans[0]["proposed"])

    def test_fillers_are_proposals_by_default(self):
        words = words_from("So um this is uh the plan.", gaps={1: 0.3, 2: 0.3, 4: 0.3, 5: 0.3})
        spans, _ = self.detect(words, fillers="propose")
        self.assertEqual([s["reason"] for s in spans], ["filler", "filler"])
        self.assertTrue(all(s["proposed"] for s in spans))
        spans, _ = self.detect(words, fillers="remove")
        self.assertFalse(any(s.get("proposed") for s in spans))

    def test_plan_keeps_proposals_as_rows(self):
        spans = [(0.5, 0.9), (1.25, 1.45), (1.8, 2.2), (2.25, 2.7)]
        full, hf = envelope(3.5, spans)
        levels = sounddet.analyze_levels(full, WIN)
        words = [W("So", 0.5, 0.9), W("um", 1.25, 1.45), W("this", 1.8, 2.2), W("works.", 2.25, 2.7)]
        res = cut_engine.plan(levels, full, hf, words, 3.5, 30.0, "tight", [])
        row = next(r for r in res["cutRanges"] if r["reason"] == "filler")
        self.assertTrue(row["kept"])
        self.assertTrue(row["proposed"])
        self.assertTrue(any(i["kind"] == "proposal" for i in res["review"]["items"]))
        # the proposal row splits a kept piece without making a join
        self.assertEqual(res["joinMetrics"]["joins"], len(cut_engine._merged_kept(res["cutRanges"])) - 1)
        res = cut_engine.plan(levels, full, hf, words, 3.5, 30.0, "tight", [], fillers="remove")
        row = next(r for r in res["cutRanges"] if r["reason"] == "filler")
        self.assertFalse(row["kept"])


class PiledWordsTest(unittest.TestCase):
    def test_pile_with_speech_is_spread(self):
        words = [W("One", 0.5, 0.8), W("two", 1.0, 1.0), W("three", 1.0, 1.0), W("four.", 1.6, 1.9)]
        sounds = [{"start": 0.45, "end": 1.95}]
        out, repaired, dropped = cut_engine.repair_piled_words(words, sounds)
        self.assertEqual((repaired, dropped), (2, 0))
        self.assertTrue(all(w["end"] - w["start"] >= 0.05 for w in out))
        self.assertEqual([w["word"] for w in out], ["One", "two", "three", "four."])

    def test_pile_over_room_tone_is_dropped(self):
        words = [W("One.", 0.5, 0.8), W("ghost", 3.0, 3.0), W("words", 3.0, 3.0)]
        out, repaired, dropped = cut_engine.repair_piled_words(words, [{"start": 0.45, "end": 0.85}])
        self.assertEqual((repaired, dropped), (0, 2))
        self.assertEqual([w["word"] for w in out], ["One."])


class DecisionTest(unittest.TestCase):
    def ranges(self, spec):
        return [{"id": f"r{i}", "srcStart": a, "srcEnd": b, "kept": k, "reason": why, **extra}
                for i, (a, b, k, why, extra) in enumerate(spec)]

    def test_removed_rows_between_kept_ones_are_one_decision(self):
        rs = cut_engine.assign_decisions(self.ranges([
            (0, 1, True, "speech", {}), (1, 1.2, False, "silence", {}), (1.2, 1.5, False, "breath", {}),
            (1.5, 1.7, False, "silence", {}), (1.7, 3, True, "speech", {}),
        ]))
        ids = {r.get("decisionId") for r in rs if not r["kept"]}
        self.assertEqual(len(ids), 1)
        self.assertTrue(all("decisionId" not in r for r in rs if r["kept"]))

    def test_two_takes_in_one_run_stay_two_decisions(self):
        rs = cut_engine.assign_decisions(self.ranges([
            (0, 1, True, "speech", {}), (1, 1.2, False, "silence", {}),
            (1.2, 2, False, "retake", {"takeGroupId": "tg001", "takeIndex": 1}),
            (2, 2.1, False, "silence", {}),
            (2.1, 3, False, "filler", {}), (3, 4, True, "speech", {}),
        ]))
        removed = [r for r in rs if not r["kept"]]
        self.assertEqual(len({r["decisionId"] for r in removed}), 2)
        self.assertEqual(removed[0]["decisionReason"], "retake")
        self.assertEqual(removed[-1]["decisionReason"], "filler")


class ReviewTest(unittest.TestCase):
    def test_picture_hints_are_video_only_and_do_not_move_the_audio(self):
        def prepare(video):
            full, hf = envelope(7.5, SPANS)
            words = [W(t, a, b) for (a, b), t in zip(SPANS, ["Which", "would", "you", "pick?"] + TEXT[4:])]
            return cut_engine.plan(sounddet.analyze_levels(full, WIN), full, hf, words, 7.5, 30, "balanced", [],
                                   has_video=video)
        audio, video = prepare(False), prepare(True)
        self.assertEqual(cut_engine.removed_spans(audio["cutRanges"]), cut_engine.removed_spans(video["cutRanges"]))
        self.assertFalse(any(r.get("reviewNote") for r in audio["cutRanges"]))
        self.assertEqual(sum(bool(r.get("reviewNote")) for r in video["cutRanges"]), 1)
        self.assertTrue(any(i["kind"] == "removed_for_review" for i in video["review"]["items"]))

    def test_picture_notes_find_the_question_and_demo_without_changing_the_cut(self):
        words = [W("Which one?", 0.2, 1.0), W("They match.", 2.5, 3.0),
                 W("Watch", 4.5, 4.8), W("what happens if the two layers move apart.", 4.8, 6.0),
                 W("Done.", 7.6, 8.0)]
        ranges = cut_engine.build_ranges([[0, 1.1], [2.4, 3.1], [4.4, 6.1], [7.5, 8]], 8,
                                         [{"start": 6.5, "end": 6.8, "reason": "breath"}], words, [])
        original = [dict(r) for r in ranges]
        cut_engine.flag_picture_pauses(ranges, words)
        flagged = [r for r in ranges if r.get("reviewNote")]
        self.assertEqual([r["srcStart"] for r in flagged], [1.1, 6.1])
        self.assertIn("question", flagged[0]["reviewNote"])
        self.assertIn("demonstration", flagged[1]["reviewNote"])
        checks = dialogue.review_cut(ranges, words, [], WIN, -70.0, -54.0, 8)["items"]
        self.assertEqual([(i["atSec"], i["severity"]) for i in checks if i["kind"] == "removed_for_review"],
                         [(1.1, "check"), (6.1, "check")])
        for r in flagged:
            r.pop("reviewNote")
        self.assertEqual(ranges, original)

    def test_picture_notes_skip_short_beats_old_cues_and_deliberate_removals(self):
        words = [W("Watch this.", 0, 1), W("Thanks.", 1.6, 2), W("Ready?", 3.5, 4), W("Again?", 6, 7)]
        for why in ("command", "filler", "trim", "mistake", "retake"):
            ranges = cut_engine.build_ranges([[0, 1.1], [1.5, 2.1], [3.4, 4.2], [6, 7.1]], 8.5,
                                             [{"start": 4.5, "end": 5.5, "reason": why}], words, [])
            ranges[-1]["reviewNote"] = "Original note"
            cut_engine.flag_picture_pauses(ranges, words)
            self.assertEqual([r["reviewNote"] for r in ranges if "reviewNote" in r], ["Original note"])

    def test_picture_notes_handle_other_languages_and_limit_unprompted_checks(self):
        ranges = cut_engine.build_ranges([[0, 1], [2, 3], [4, 5], [7, 8], [11, 12], [16, 17], [22, 23]], 23, [], None, [])
        token = dialogue.english_rules.set(False)
        try:
            cut_engine.flag_picture_pauses(ranges, [W("見えますか？", 0.1, 0.9), W("Watch this.", 2.1, 2.9)])
        finally:
            dialogue.english_rules.reset(token)
        self.assertEqual([r["srcStart"] for r in ranges if r.get("reviewNote")], [1, 8, 12, 17])
        acoustic = cut_engine.build_ranges([[0, 1], [4, 5]], 5, [], None, [])
        cut_engine.flag_picture_pauses(acoustic, None)
        self.assertIn("source", acoustic[1]["reviewNote"])


    def test_touching_kept_ranges_make_no_join(self):
        ranges = [{"id": "a", "srcStart": 0.0, "srcEnd": 1.0, "kept": True, "reason": "speech"},
                  {"id": "b", "srcStart": 1.0, "srcEnd": 1.2, "kept": True, "reason": "filler", "proposed": True,
                   "proposal": "Filler 'um'. Kept for you to check."},
                  {"id": "c", "srcStart": 1.2, "srcEnd": 2.0, "kept": True, "reason": "speech"}]
        out = dialogue.review_cut(ranges, [], [], WIN, -70.0, -54.0, 2.0)
        self.assertEqual(out["joins"], 0)
        self.assertEqual([i["kind"] for i in out["items"]], ["proposal"])

    def test_cut_pauses_takes_a_head_per_pause(self):
        out = dialogue.cut_pauses([[0.0, 3.0]], [(1.0, 2.0, 0.01, 0.04)])
        self.assertEqual(out, [[0.0, 1.01], [1.96, 3.0]])

    def test_wordless_piece_between_cuts_is_flagged(self):
        ranges = [{"id": "a", "srcStart": 0.0, "srcEnd": 1.0, "kept": True},
                  {"id": "b", "srcStart": 1.0, "srcEnd": 2.0, "kept": False, "reason": "silence"},
                  {"id": "c", "srcStart": 2.0, "srcEnd": 2.45, "kept": True},
                  {"id": "d", "srcStart": 2.45, "srcEnd": 3.0, "kept": False, "reason": "silence"},
                  {"id": "e", "srcStart": 3.0, "srcEnd": 4.0, "kept": True}]
        out = dialogue.review_cut(ranges, [W("one", 0.2, 0.6), W("two", 3.2, 3.6)], [], WIN, -70.0, -54.0, 4.0)
        short = [i for i in out["items"] if i["kind"] == "short_piece"]
        self.assertEqual(len(short), 1)
        self.assertIn("no words", short[0]["message"])

    def test_review_keeps_the_warning_until_the_speech_is_transcribed_or_removed(self):
        from unittest.mock import patch
        full, hf = envelope(7.5, SPANS + [(7.0, 7.3)], [BREATH])
        words = [W(t, a, b) for (a, b), t in zip(SPANS, TEXT)]
        levels = sounddet.analyze_levels(full, WIN)
        ranges = cut_engine.plan(levels, full, hf, words, 7.5, 30, "tight", [])["cutRanges"]
        def flags():
            with patch.object(cut_engine, "_analysis", return_value=(full, hf, WIN, levels, 7.5)):
                review = cut_engine.review_ranges(Path("source.wav"), ranges, words)
            return [i["atSec"] for i in review["items"] if i["kind"] == "unheard_sound"]
        self.assertEqual(flags(), [7.0])
        words.append(W("Bye.", 7.0, 7.3))
        self.assertEqual(flags(), [])
        words.pop()
        for r in ranges:
            if r["srcStart"] < 7.15 < r["srcEnd"]:
                r["kept"] = False
        self.assertEqual(flags(), [])

    def test_cut_sound_with_no_words_is_flagged(self):
        full, hf = envelope(7.5, SPANS + [(7.0, 7.3)], [BREATH])
        words = [W(t, a, b) for (a, b), t in zip(SPANS, TEXT)]
        res = cut_engine.plan(sounddet.analyze_levels(full, WIN), full, hf, words, 7.5, 30.0, "tight", ["cut cut"])
        kinds = [(i["kind"], i["atSec"]) for i in res["review"]["items"]]
        self.assertIn(("unheard_sound", 7.0), kinds)
        # the breath between the lines is not reported as missed speech
        self.assertEqual(sum(1 for k, _ in kinds if k == "unheard_sound"), 1)


class PunchInTest(unittest.TestCase):
    def test_strength_follows_the_frame(self):
        from engine import video_ops
        self.assertEqual(video_ops.punch_zoom_for(0.42), (1.05, "tight"))
        self.assertEqual(video_ops.punch_zoom_for(0.18), (1.12, "wide"))
        self.assertEqual(video_ops.punch_zoom_for(None), (1.12, "wide"))
        lo, hi = 1.04, 1.06
        self.assertTrue(lo <= video_ops.PUNCH_TIGHT_ZOOM <= hi)
        self.assertTrue(1.10 <= video_ops.PUNCH_WIDE_ZOOM <= 1.14)

    def test_window_lands_on_cuts_and_phrase_edges(self):
        from engine import video_ops
        words = words_from("This is the claim that matters, and here is why it works.", t0=1.0)
        # near a cut: start moves onto it
        start, end, notes = video_ops.snap_punch_window(0.8, 3.0, [0.9], words, 10.0)
        self.assertEqual(start, 0.9)
        # inside a phrase: the end moves on to the end of the phrase ("matters,"), never mid-phrase
        start, end, notes = video_ops.snap_punch_window(1.7, 2.2, [], words, 10.0)
        last = next(w for w in words if w["word"] == "matters,")
        self.assertAlmostEqual(end, last["end"] + 0.05, places=3)
        first = next(w for w in words if w["word"] == "This")
        self.assertAlmostEqual(start, first["start"] - 0.02, places=3)
        self.assertGreaterEqual(end - start, video_ops.PUNCH_MIN_HOLD_SEC)


def _tones(path, spans, duration):
    gate = "+".join(f"between(t,{a},{b})" for a, b in spans)
    graph = (f"aevalsrc='0.22*(sin(2*PI*180*t)+0.5*sin(2*PI*360*t)+0.3*sin(2*PI*540*t))*({gate})'"
             f":s=48000:d={duration}[v];anoisesrc=c=white:a=0.0015:r=48000:d={duration}[n];"
             f"[v][n]amix=inputs=2:normalize=0[a]")
    ffmpeg(["-f", "lavfi", "-i", f"testsrc2=s=320x240:r=30:d={duration}", "-filter_complex", graph,
            "-map", "0:v", "-map", "[a]", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
            "-shortest", str(path)])
    return path


@unittest.skipUnless(HAVE_FFMPEG, "FFmpeg not installed")
class EndToEndTest(unittest.TestCase):
    # speech-like tones with pauses of 0.2, 0.5, 0.8 and 1.5 s
    SPANS = [(0.4, 1.4), (1.6, 2.6), (3.1, 4.1), (4.9, 5.9), (7.4, 8.4)]

    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp(prefix="vibe-cut-model-"))
        cls.src = _tones(cls.tmp / "talk.mp4", cls.SPANS, 9.0)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_tight_and_conservative_give_clearly_different_lengths(self):
        tight = cut_engine.first_cut(self.src, self.tmp / "tight", "tight")
        cons = cut_engine.first_cut(self.src, self.tmp / "cons", "conservative")
        self.assertGreater(cons["outputDurationSec"] - tight["outputDurationSec"], 1.5)
        speech = sum(b - a for a, b in self.SPANS)
        self.assertGreater(tight["outputDurationSec"], speech - 0.1)  # no word clipped
        info = probe(tight["outputPath"])
        self.assertLess(abs(info["audioDuration"] - info["videoDuration"]), 0.05)
        self.assertEqual(tight["pacing"]["level"], "tight")

    def test_tighten_cuts_a_pause_across_touching_ranges_and_only_moves_inward(self):
        base = cut_engine.first_cut(self.src, self.tmp / "base", "conservative", do_render=False)
        # one kept piece covering two lines, split in two right inside the 0.5 s pause
        ranges = [{"id": "a", "srcStart": 0.0, "srcEnd": 2.8, "kept": True, "reason": "speech"},
                  {"id": "b", "srcStart": 2.8, "srcEnd": 4.3, "kept": True, "reason": "speech"},
                  {"id": "c", "srcStart": 4.3, "srcEnd": 9.0, "kept": False, "reason": "silence"}]
        self.assertTrue(base["cutRanges"])
        out = cut_engine.tighten_range(self.src, ranges, [], 0.0, 9.0)
        kept = [(r["srcStart"], r["srcEnd"]) for r in out["cutRanges"] if r["kept"]]
        self.assertGreaterEqual(out["pausesShortened"], 2)
        self.assertGreater(out["removedSec"], 0.4)
        self.assertTrue(all(a >= 0.0 and b <= 4.3 for a, b in kept))
        # the pause at the shared edge is cut to small margins (plus up to a frame of rounding per edge)
        self.assertLess(sum(max(0.0, min(b, 3.1) - max(a, 2.6)) for a, b in kept), 0.14)
        # with a maximum pause, longer pauses keep that much air
        out = cut_engine.tighten_range(self.src, ranges, [], 0.0, 9.0, max_pause=0.3)
        kept = [(r["srcStart"], r["srcEnd"]) for r in out["cutRanges"] if r["kept"]]
        air = sum(max(0.0, min(b, 3.1) - max(a, 2.6)) for a, b in kept)
        self.assertGreater(air, 0.25)
        self.assertLess(air, 0.45)
        json.dumps(out)

    def test_tighten_puts_every_new_edge_on_a_frame(self):
        ranges = [{"id": "a", "srcStart": 0.0, "srcEnd": 4.3, "kept": True, "reason": "speech"},
                  {"id": "c", "srcStart": 4.3, "srcEnd": 9.0, "kept": False, "reason": "silence"}]
        fps = float(probe(self.src)["fps"])
        out = cut_engine.tighten_range(self.src, ranges, [], 0.0, 9.0)
        self.assertGreaterEqual(out["pausesShortened"], 1)
        edges = [t for r in out["cutRanges"] if r["kept"] for t in (r["srcStart"], r["srcEnd"])]
        self.assertTrue(all(abs(t * fps - round(t * fps)) < 1e-3 for t in edges), edges)
        self.assertEqual(out["review"], [])


def _levels(spans: list[tuple[float, float, float]], total: float) -> list[float]:
    """5 ms levels: each span (start, end, dBFS) over a -80 dBFS floor."""
    out = []
    for k in range(int(round(total / 0.005))):
        t = k * 0.005
        out.append(next((db for a, b, db in spans if a <= t < b), -80.0))
    return out


class TrimGuardTest(unittest.TestCase):
    """A tighten trim keeps only edges the cut tools would call quiet, on frame edges."""

    def test_a_quiet_pause_is_cut_on_frame_edges(self):
        db = _levels([(0.0, 1.0, -20.0), (1.4, 2.4, -20.0)], 3.0)
        pieces, review = cut_engine.guard_trims([[0.0, 1.01], [1.39, 2.4]], 0.0, 2.4, db, 0.005, 30.0, 3.0)
        self.assertEqual(review, [])
        self.assertEqual(len(pieces), 2)
        for t in (pieces[0][1], pieces[1][0]):
            self.assertAlmostEqual(t * 30, round(t * 30), places=4)
        self.assertGreaterEqual(pieces[0][1], 1.01)
        self.assertLessEqual(pieces[1][0], 1.39)

    def test_a_trim_whose_edge_lands_in_sound_is_left_out_and_listed(self):
        # The "pause" holds sound well inside 24 dB of the speech and far above the room nearby,
        # so no edge in it is quiet.
        db = _levels([(0.0, 1.0, -20.0), (1.0, 1.4, -30.0), (1.4, 1.9, -20.0)], 3.0)
        pieces, review = cut_engine.guard_trims([[0.0, 1.01], [1.39, 1.9]], 0.0, 1.9, db, 0.005, 30.0, 3.0)
        self.assertEqual(pieces, [[0.0, 1.9]])
        self.assertEqual([(r["kind"], r["severity"], r["atSec"]) for r in review], [("trim_skipped", "check", 1.01)])
        self.assertIn("in sound", review[0]["message"])

    def test_a_pause_at_the_end_of_a_run_checks_its_new_edge(self):
        db = _levels([(0.0, 1.0, -20.0), (1.0, 1.4, -30.0)], 3.0)
        pieces, review = cut_engine.guard_trims([[0.0, 1.01]], 0.0, 1.4, db, 0.005, 30.0, 3.0)
        self.assertEqual((pieces, len(review)), ([[0.0, 1.4]], 1))


if __name__ == "__main__":
    unittest.main()
