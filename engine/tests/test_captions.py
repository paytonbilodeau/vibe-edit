"""Caption timing and transcript checks. Run: python3 -m unittest engine.tests.test_captions -v"""

from __future__ import annotations

import random
import shutil
import statistics
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from engine import captions, compose  # noqa: E402
from engine.common import ffmpeg  # noqa: E402

HAVE_FFMPEG = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))

# Known spoken onsets (seconds) and burst lengths for a speech-like test signal.
ONSETS = [0.62, 1.31, 1.88, 2.74, 3.15, 3.92, 4.71, 5.33, 6.20, 6.86, 7.55, 8.40]
LENGTHS = [0.38, 0.30, 0.55, 0.25, 0.45, 0.50, 0.33, 0.60, 0.40, 0.42, 0.52, 0.48]


def make_bursts(path: Path, dur: float = 9.5) -> Path:
    """Tone bursts with a 300 Hz voice-like body over a quiet noise floor, at the known onsets."""
    gates = "+".join(f"between(t,{a:.3f},{a + n:.3f})" for a, n in zip(ONSETS, LENGTHS))
    expr = f"0.25*(sin(2*PI*300*t)+0.5*sin(2*PI*900*t))*({gates})"
    ffmpeg(["-f", "lavfi", "-i", f"aevalsrc='{expr}':s=48000:d={dur}",
            "-f", "lavfi", "-i", f"anoisesrc=c=pink:a=0.002:r=48000:d={dur}",
            "-filter_complex", "[0:a][1:a]amix=inputs=2:normalize=0[a]", "-map", "[a]",
            "-c:a", "pcm_s16le", str(path)])
    return path


def padded_words(seed: int = 7) -> list[dict]:
    """Recognizer-style words: each start absorbs 0.08 to 0.45 s of the quiet before it."""
    rng = random.Random(seed)
    words, prev_end = [], 0.0
    for i, (a, n) in enumerate(zip(ONSETS, LENGTHS)):
        start = max(prev_end, a - rng.uniform(0.08, 0.45))
        words.append({"word": f"w{i}", "start": round(start, 3), "end": round(a + n, 3)})
        prev_end = a + n
    return words


@unittest.skipUnless(HAVE_FFMPEG, "FFmpeg not installed")
class OnsetSnapTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.tmp = Path(tempfile.mkdtemp(prefix="vibe-captions-test-"))
        cls.wav = make_bursts(cls.tmp / "bursts.wav")
        cls.env = captions.envelope_for(cls.wav, cls.tmp)

    @classmethod
    def tearDownClass(cls) -> None:
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_padded_starts_land_on_the_onset(self) -> None:
        words = padded_words()
        before = [abs(w["start"] - a) for w, a in zip(words, ONSETS)]
        snapped = captions.snap_words(self.env, words)
        errors = [abs(w["start"] - a) for w, a in zip(snapped, ONSETS)]
        self.assertGreater(statistics.median(before), 0.08)
        self.assertLess(statistics.median(errors), 0.040, errors)
        self.assertLess(max(errors), 0.06, errors)
        self.assertTrue(all(w["start"] < w["end"] for w in snapped))

    def test_late_start_inside_sound_moves_back(self) -> None:
        words = [{"word": "late", "start": ONSETS[2] + 0.07, "end": ONSETS[2] + LENGTHS[2]}]
        snapped = captions.snap_words(self.env, words)
        self.assertAlmostEqual(snapped[0]["start"], ONSETS[2], delta=0.03)

    def test_start_in_running_speech_stays(self) -> None:
        # A word that begins mid-burst with no rise behind it keeps its start.
        words = [{"word": "a", "start": ONSETS[7], "end": ONSETS[7] + 0.2},
                 {"word": "b", "start": ONSETS[7] + 0.35, "end": ONSETS[7] + 0.6}]
        snapped = captions.snap_words(self.env, words)
        self.assertAlmostEqual(snapped[1]["start"], ONSETS[7] + 0.35, delta=1e-6)

    def test_timing_report_gates_early_starts(self) -> None:
        early = captions.timing_report(self.env, padded_words())
        self.assertFalse(early["passed"])
        self.assertLess(early["medianOffsetSec"], -0.05)
        good = captions.timing_report(self.env, captions.snap_words(self.env, padded_words()))
        self.assertTrue(good["passed"], good)
        self.assertLess(abs(good["medianOffsetSec"]), 0.02)

    def test_timing_covers_running_speech_and_catches_a_shift_without_a_new_onset(self) -> None:
        # Both words play inside a single burst. Only the first has an acoustic onset.
        words = [{"start": 5.33, "end": 5.6, "transcriptStart": 5.33},
                 {"start": 5.8, "end": 5.92, "transcriptStart": 5.65}]
        report = captions.timing_report(self.env, words)
        self.assertEqual(report["checkedWords"], 2)
        self.assertEqual((report["onsetWords"], report["transcriptWords"]), (1, 1))
        self.assertEqual(report["over010Share"], 0.5)
        self.assertFalse(report["passed"])

    def test_every_rendered_word_is_checked_in_continuous_speech(self) -> None:
        from types import SimpleNamespace
        from unittest.mock import patch
        words = [{"word": str(i), "start": 1 + i * 0.25, "end": 1.22 + i * 0.25} for i in range(190)]
        piece = SimpleNamespace(media0=0, media1=50, out0=0, frames=1500, speed=1)
        tl = SimpleNamespace(pieces=[piece], sec=lambda n: n / 30, words=lambda ws, *_: ws)
        ctx = SimpleNamespace(words=words, info={"hasAudio": True}, media=self.wav, cache=None)
        levels = [-80] * 200 + [-24] * 9600 + [-80] * 200
        with patch.object(captions, "envelope_for", return_value=captions.Envelope(levels)):
            for delay in (0, 0.12):
                out, report = compose.caption_words(ctx, tl, {"offsetSec": delay, "snapOnsets": True})
                self.assertEqual(len(out), 190)
                self.assertEqual(report["checkedWords"], 190)
                self.assertEqual(report["onsetWords"] + report["transcriptWords"], 190)
                self.assertGreater(report["transcriptWords"], 180)
                self.assertEqual(report["passed"], delay == 0)

    def test_check_command_reads_the_source_sound(self) -> None:
        import json
        import subprocess
        words = [{"word": "Open", "start": 0.62, "end": 1.0}, {"word": "And", "start": 1.02, "end": 1.28},
                 {"word": "then", "start": 1.31, "end": 1.61}, {"word": "close.", "start": 1.88, "end": 2.43}]
        ranges = [{"srcStart": 0.0, "srcEnd": 1.29, "kept": True}, {"srcStart": 1.29, "srcEnd": 1.85, "kept": False},
                  {"srcStart": 1.85, "srcEnd": 9.5, "kept": True}]
        (self.tmp / "w.json").write_text(json.dumps({"words": words}))
        (self.tmp / "r.json").write_text(json.dumps({"cutRanges": ranges}))
        base = [sys.executable, "-m", "engine.captions", "check", "--words", str(self.tmp / "w.json"),
                "--ranges", str(self.tmp / "r.json")]
        root = str(Path(__file__).resolve().parents[2])
        run = lambda extra: json.loads(subprocess.run(base + extra, cwd=root, capture_output=True, text=True,
                                                      check=True).stdout)
        with_sound = run(["--media", str(self.wav), "--cache", str(self.tmp)])
        self.assertEqual([(x["kind"], x["index"]) for x in with_sound["issues"] if x["kind"] == "silent_word"],
                         [("silent_word", 1)])
        self.assertNotIn("silent_word", run([])["kinds"])

    def test_envelope_is_cached(self) -> None:
        self.assertTrue(list(self.tmp.glob("env-*.f32")))
        again = captions.envelope_for(self.wav, self.tmp)
        self.assertEqual(len(again.dbs), len(self.env.dbs))


class TranscriptCheckTests(unittest.TestCase):
    def w(self, text: str, start: float, end: float | None = None, **extra: object) -> dict:
        return {"word": text, "start": start, "end": end if end is not None else start + 0.3, **extra}

    def test_flags_each_problem_with_index_and_fix(self) -> None:
        words = [self.w("Hello\u200b", 0.0), self.w("", 0.4), self.w("New York", 0.8), self.w("works,", 1.2),
                 self.w("And", 1.6), self.w("doc", 2.0, confidence=0.3), self.w("that", 2.4), self.w("So", 3.6),
                 self.w("done", 4.0)]
        report = captions.check_transcript(words)
        kinds = {(x["kind"], x["index"]) for x in report["issues"]}
        self.assertIn(("hidden_character", 0), kinds)
        self.assertIn(("empty_word", 1), kinds)
        self.assertIn(("word_with_space", 2), kinds)
        self.assertIn(("comma_before_capital", 4), kinds)
        self.assertIn(("low_confidence", 5), kinds)
        self.assertIn(("end_punctuation", 6), kinds)  # "that So" before a pause
        self.assertIn(("end_punctuation", 8), kinds)  # last word
        self.assertTrue(all(x["fix"] for x in report["issues"]))

    def test_join_without_period_is_flagged_only_at_a_cut(self) -> None:
        words = [self.w("open", 0.0), self.w("Claude", 0.35), self.w("now.", 0.7),
                 self.w("we", 2.0), self.w("Start", 3.1), self.w("again.", 3.4)]
        clean = captions.check_transcript(words)
        self.assertFalse([x for x in clean["issues"] if x["index"] in (0, 1)])
        ranges = [{"srcStart": 0.0, "srcEnd": 2.4, "kept": True, "recStart": 0.0},
                  {"srcStart": 2.4, "srcEnd": 3.0, "kept": False, "recStart": 2.4},
                  {"srcStart": 3.0, "srcEnd": 4.0, "kept": True, "recStart": 2.4}]
        cut = captions.check_transcript(words, ranges)
        self.assertIn(("end_punctuation", 3), {(x["kind"], x["index"]) for x in cut["issues"]})

    def test_clean_word_strips_hidden_and_control_characters(self) -> None:
        self.assertEqual(captions.clean_word("\u200bHi\u2060 \x07there\ufeff "), "Hi there")

    def test_product_lists_and_names_across_cuts_are_not_sentences(self) -> None:
        words = [self.w(t, i * 0.4) for i, t in enumerate("Try Atlas, Blue Box, Cedar, North Star, using A7 Kit.".split())]
        ranges = [{"srcStart": a, "srcEnd": b, "kept": True} for a, b in [(0, 3.1), (3.2, 4)]]
        self.assertEqual(captions.check_transcript(words, ranges)["issues"], [])

    def test_possible_ghosts_and_hyphen_splits(self) -> None:
        words = [self.w(t, i * 0.4) for i, t in enumerate("Or try anti -gravity and open -source.".split())]
        words[0]["confidence"] = 0.27
        check = captions.check_transcript(words)
        self.assertEqual([(x["kind"], x["index"]) for x in check["issues"]],
                         [("possible_ghost", 0), ("split_word", 2), ("split_word", 5)])


def voice_levels(spans: list[tuple[float, float]], total: float = 3.0) -> list[float]:
    """5 ms levels: -20 dBFS inside the spans, room tone elsewhere."""
    n = int(round(total / 0.005))
    return [-20.0 if any(a <= k * 0.005 < b for a, b in spans) else -70.0 for k in range(n)]


class TranscriptGhostTests(unittest.TestCase):
    """Words the captions show but nobody hears, and words a cut edge splits."""

    def w(self, text: str, start: float, end: float, **extra: object) -> dict:
        return {"word": text, "start": start, "end": end, **extra}

    def kinds(self, report: dict) -> set[tuple[str, int]]:
        return {(x["kind"], x["index"]) for x in report["issues"]}

    def test_a_word_kept_by_overlap_is_still_checked(self) -> None:
        words = [self.w("Clear", 0.0, 0.4), self.w("plan.", 0.4, 0.8), self.w("Maybe", 1.0, 1.6, confidence=0.27),
                 self.w("Start", 2.0, 2.4), self.w("now.", 2.4, 2.8)]
        # The cut takes the midpoint of "Maybe" but keeps 0.12 s of it, so the captions still show it.
        ranges = [{"srcStart": 0.0, "srcEnd": 1.12, "kept": True}, {"srcStart": 1.12, "srcEnd": 1.9, "kept": False},
                  {"srcStart": 1.9, "srcEnd": 3.0, "kept": True}]
        self.assertIn(("possible_ghost", 2), self.kinds(captions.check_transcript(words, ranges)))

    def test_a_kept_word_with_no_voice_next_to_a_cut_is_flagged(self) -> None:
        env = captions.Envelope(voice_levels([(0.0, 0.8), (2.0, 2.8)]))
        words = [self.w("Clear", 0.0, 0.4), self.w("plan.", 0.4, 0.8), self.w("And", 1.2, 1.5),
                 self.w("start", 2.0, 2.4), self.w("now.", 2.4, 2.8)]
        ranges = [{"srcStart": 0.0, "srcEnd": 1.55, "kept": True}, {"srcStart": 1.55, "srcEnd": 1.95, "kept": False},
                  {"srcStart": 1.95, "srcEnd": 3.0, "kept": True}]
        report = captions.check_transcript(words, ranges, env=env)
        self.assertIn(("silent_word", 2), self.kinds(report))
        self.assertEqual([x for x in report["issues"] if x["kind"] == "silent_word" and x["index"] != 2], [])
        # Without the sound levels the word cannot be judged, and a dismissal is honoured.
        self.assertNotIn(("silent_word", 2), self.kinds(captions.check_transcript(words, ranges)))
        words[2]["dismissedIssues"] = {"silent_word": "Heard it at the join."}
        self.assertNotIn(("silent_word", 2), self.kinds(captions.check_transcript(words, ranges, env=env)))

    def test_a_word_across_touching_kept_ranges_is_whole(self) -> None:
        # 0-1 and 1-2 touch, so they play as one piece: "across" (0.8-1.2) plays in full.
        env = captions.Envelope(voice_levels([(0.0, 2.0), (2.4, 2.8)]))
        words = [self.w("We", 0.1, 0.5), self.w("go", 0.5, 0.8), self.w("across", 0.8, 1.2), self.w("it", 1.3, 1.9),
                 self.w("now.", 2.4, 2.8)]
        ranges = [{"srcStart": 0.0, "srcEnd": 1.0, "kept": True}, {"srcStart": 1.0, "srcEnd": 2.0, "kept": True},
                  {"srcStart": 2.0, "srcEnd": 2.3, "kept": False}, {"srcStart": 2.3, "srcEnd": 3.0, "kept": True}]
        report = captions.check_transcript(words, ranges, env=env)
        self.assertEqual([x for x in report["issues"] if x["kind"] == "cut_edge_word"], [])
        # A real cut at 1.0 still splits it.
        ranges[1]["kept"] = False
        self.assertIn(("cut_edge_word", 2), self.kinds(captions.check_transcript(words, ranges, env=env)))

    def test_a_word_with_no_length_is_checked_like_the_caption_shows_it(self) -> None:
        words = [self.w("Clear", 0.0, 0.4), self.w("plan.", 0.4, 0.8), self.w("uh", 1.0, 1.0, confidence=0.1),
                 self.w("Start", 1.2, 1.6), self.w("now.", 1.6, 2.0)]
        ranges = [{"srcStart": 0.0, "srcEnd": 2.0, "kept": True}]
        self.assertIn(("possible_ghost", 2), self.kinds(captions.check_transcript(words, ranges)))
        env = captions.Envelope(voice_levels([(0.0, 0.8), (1.2, 2.0)]))
        report = captions.check_transcript(words, ranges, env=env)
        self.assertIn(("possible_ghost", 2), self.kinds(report))
        # Cut away, it is not shown and not checked.
        cut = [{"srcStart": 0.0, "srcEnd": 0.9, "kept": True}, {"srcStart": 0.9, "srcEnd": 1.1, "kept": False},
               {"srcStart": 1.1, "srcEnd": 2.0, "kept": True}]
        self.assertNotIn(("possible_ghost", 2), self.kinds(captions.check_transcript(words, cut)))

    def test_a_quiet_word_inside_uncut_speech_is_not_flagged(self) -> None:
        env = captions.Envelope(voice_levels([(0.0, 0.8), (2.0, 2.8)]))
        words = [self.w("Clear", 0.0, 0.4), self.w("plan.", 0.4, 0.8), self.w("of", 1.2, 1.3),
                 self.w("start", 2.0, 2.4), self.w("now.", 2.4, 2.8)]
        ranges = [{"srcStart": 0.0, "srcEnd": 3.0, "kept": True}]
        self.assertEqual(self.kinds(captions.check_transcript(words, ranges, env=env)), set())
        # A label that runs past the edge into the next kept piece still finds its voice there.
        words[2] = self.w("so", 1.7, 1.95)  # shown: 0.1 s of it is kept before the cut
        env = captions.Envelope(voice_levels([(0.0, 0.8), (1.98, 2.8)]))
        ranges = [{"srcStart": 0.0, "srcEnd": 1.8, "kept": True}, {"srcStart": 1.8, "srcEnd": 1.9, "kept": False},
                  {"srcStart": 1.9, "srcEnd": 3.0, "kept": True}]
        self.assertNotIn(("silent_word", 2), self.kinds(captions.check_transcript(words, ranges, env=env)))
        env = captions.Envelope(voice_levels([(0.0, 0.8), (2.2, 2.8)]))
        self.assertIn(("silent_word", 2), self.kinds(captions.check_transcript(words, ranges, env=env)))

    def test_only_an_edge_inside_the_voice_splits_a_word(self) -> None:
        env = captions.Envelope(voice_levels([(0.0, 0.8), (2.0, 2.8)]))
        words = [self.w("Clear", 0.0, 0.4), self.w("plan.", 0.4, 0.95), self.w("Start", 2.0, 2.4),
                 self.w("now.", 2.4, 2.8)]
        quiet_edge = [{"srcStart": 0.0, "srcEnd": 0.85, "kept": True}, {"srcStart": 0.85, "srcEnd": 1.95, "kept": False},
                      {"srcStart": 1.95, "srcEnd": 3.0, "kept": True}]
        self.assertNotIn(("cut_edge_word", 1), self.kinds(captions.check_transcript(words, quiet_edge, env=env)))
        in_voice = [{"srcStart": 0.0, "srcEnd": 0.6, "kept": True}, {"srcStart": 0.6, "srcEnd": 1.95, "kept": False},
                    {"srcStart": 1.95, "srcEnd": 3.0, "kept": True}]
        report = captions.check_transcript(words, in_voice, env=env)
        self.assertIn(("cut_edge_word", 1), self.kinds(report))
        self.assertIn("0.60 s", next(x["message"] for x in report["issues"] if x["kind"] == "cut_edge_word"))


class VoicedSpanTests(unittest.TestCase):
    def test_a_kept_piece_with_no_voice_reads_zero_and_names_the_next_voice(self) -> None:
        env = captions.Envelope(voice_levels([(0.0, 0.8), (1.21, 1.5), (2.0, 2.8)]))
        out = captions.voiced_spans(env, [{"srcStart": 0.93, "srcEnd": 1.2}, {"srcStart": 2.0, "srcEnd": 2.3}])
        self.assertTrue(out["reliable"])
        first, second = out["spans"]
        self.assertEqual(first["voicedSec"], 0.0)
        self.assertAlmostEqual(first["nextVoiceSec"], 1.21, places=2)
        self.assertGreater(second["voicedSec"], 0.25)


class CueTests(unittest.TestCase):
    def words(self, text: str, step: float = 0.3) -> list[dict]:
        return [{"word": t, "start": i * step, "end": i * step + step * 0.8} for i, t in enumerate(text.split())]

    def test_cue_end_stops_at_a_join(self) -> None:
        words = [{"word": "first.", "start": 0.0, "end": 0.5}, {"word": "second", "start": 1.4, "end": 1.8}]
        held = compose.build_cues(words, 32, 2)
        self.assertAlmostEqual(held[0]["end"], 0.75, places=6)
        clamped = compose.build_cues(words, 32, 2, joins=[0.6])
        self.assertAlmostEqual(clamped[0]["end"], 0.6, places=6)

    def test_a_cue_never_spans_a_hard_join(self) -> None:
        words = [{"word": "alpha", "start": 0.80, "end": 0.98}, {"word": "beta", "start": 1.02, "end": 1.20}]
        cues = compose.build_cues(words, 32, 2, joins=[1.0])
        self.assertEqual([c["lines"] for c in cues], [["alpha"], ["beta"]])
        self.assertLessEqual(cues[0]["end"], 1.0 + 1e-9)
        self.assertGreaterEqual(cues[1]["start"], 1.0)

    def test_lead_in_changes_only_the_first_cue(self) -> None:
        words = [{"word": "first.", "start": 0.24, "end": 0.6}, {"word": "second", "start": 1.1, "end": 1.5}]
        cues = compose.build_cues(words, first_cue_at_zero=True)
        self.assertEqual([c["start"] for c in cues], [0, 1.1])
        self.assertEqual(cues[0]["words"][0]["start"], 0.24)

    def test_no_widow_fix_across_a_join(self) -> None:
        words = self.words("one two three four five")
        join = (words[3]["end"] + words[4]["start"]) / 2
        cues = compose.build_cues(words, max_chars=40, max_lines=1, max_words=4, joins=[join])
        for cue in cues:
            self.assertTrue(all(w["start"] < join for w in cue["words"]) or all(w["start"] > join for w in cue["words"]),
                            cue["lines"])
        self.assertEqual(cues[-1]["lines"], ["five"])

    def test_portrait_cues_are_one_line_of_at_most_four_words(self) -> None:
        cues = compose.build_cues(self.words("so this is how you cut a talking head in one pass today"),
                                  max_chars=18, max_lines=1, max_words=4)
        for cue in cues:
            self.assertEqual(len(cue["lines"]), 1)
            self.assertLessEqual(len(cue["words"]), 4)
            self.assertLessEqual(len(cue["lines"][0]), 18)

    def test_no_single_word_line_is_left_alone(self) -> None:
        cues = compose.build_cues(self.words("one two three four five"), max_chars=40, max_lines=1, max_words=4)
        self.assertTrue(all(len(c["words"]) >= 2 for c in cues), [c["lines"] for c in cues])
        two = compose.build_cues(self.words("alpha beta gamma delta"), max_chars=16, max_lines=2)
        for cue in two:
            if len(cue["lines"]) > 1:
                self.assertGreater(cue["counts"][-1], 1, cue["lines"])

    def test_a_cue_ends_where_the_next_starts_when_words_overlap(self) -> None:
        # Onset snapping can start the next word before the last one's transcribed end.
        words = [{"word": "Morning", "start": 0.0, "end": 0.4}, {"word": "light.", "start": 0.4, "end": 1.0},
                 {"word": "Blue", "start": 0.93, "end": 1.3}, {"word": "sky", "start": 1.3, "end": 1.6}]
        cues = compose.build_cues(words, max_chars=18, max_lines=1, max_words=4)
        self.assertEqual([c["lines"] for c in cues], [["Morning light."], ["Blue sky"]])
        self.assertEqual(cues[0]["end"], cues[1]["start"])

    @staticmethod
    def _events(path: Path) -> list[tuple[int, int, str]]:
        def cs(t: str) -> int:
            h, m, rest = t.split(":")
            sec, frac = rest.split(".")
            return ((int(h) * 60 + int(m)) * 60 + int(sec)) * 100 + int(frac)

        out = []
        for line in path.read_text().splitlines():
            if line.startswith("Dialogue:"):
                parts = line.split(",", 9)
                out.append((cs(parts[1]), cs(parts[2]), parts[9]))
        return out

    def test_no_frame_shows_two_caption_lines(self) -> None:
        from types import SimpleNamespace
        rng = random.Random(11)
        tmp = Path(tempfile.mkdtemp(prefix="vibe-cue-overlap-"))
        try:
            for fps in (30, 29.97, 25, 60):
                ctx = SimpleNamespace(width=1080, height=1920, px=1, platform="all", fps=fps)
                t, words = 0.0, []
                for i in range(240):
                    dur = rng.uniform(0.12, 0.45)
                    # Some words start a little before the previous one ends, as snapped onsets do.
                    start = max(0.0, t - (rng.uniform(0.0, 0.09) if rng.random() < 0.35 else -rng.uniform(0, 0.3)))
                    text = rng.choice(["one", "two", "three.", "four", "five?", "six", "seven,"])
                    words.append({"word": text, "start": round(start, 3), "end": round(start + dur, 3)})
                    t = start + dur
                for highlight in (False, True):
                    style = compose._caption_style(ctx, {"highlightWords": highlight})
                    cues = compose.build_cues(words, style["maxChars"], style["maxLines"], max_words=style["maxWords"])
                    ass = tmp / f"o{fps}{highlight}.ass"
                    compose.write_ass(ctx, cues, style, ass)
                    events = sorted(self._events(ass))
                    self.assertGreater(len(events), 20)
                    for (a0, a1, ta), (b0, b1, tb) in zip(events, events[1:]):
                        self.assertLessEqual(a1, b0, f"{fps} fps: {ta!r} ends at {a1} after {tb!r} starts at {b0}")
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()


def _gray_frame(path: Path, t: float, w: int, h: int) -> bytes:
    import subprocess
    return subprocess.run(["ffmpeg", "-v", "error", "-ss", f"{t:.3f}", "-i", str(path), "-frames:v", "1",
                           "-f", "rawvideo", "-pix_fmt", "gray", "-"], capture_output=True, check=True).stdout[: w * h]


def _bright(frame: bytes, w: int, h: int, level: int = 200) -> list[tuple[int, int]]:
    return [(i % w, i // w) for i, v in enumerate(frame) if v >= level]


@unittest.skipUnless(HAVE_FFMPEG, "FFmpeg not installed")
class BurnedCaptionRenderTests(unittest.TestCase):
    """One plan render of a synthetic 9:16 clip with burned captions, checked on extracted frames."""

    W, H = 360, 640

    @classmethod
    def setUpClass(cls) -> None:
        from engine.common import filters
        if filters() and "ass" not in filters():
            raise unittest.SkipTest("this FFmpeg has no libass")
        cls.tmp = Path(tempfile.mkdtemp(prefix="vibe-burn-test-"))
        wav = make_bursts(cls.tmp / "bursts.wav")
        cls.src = cls.tmp / "talk.mp4"
        ffmpeg(["-f", "lavfi", "-i", f"color=c=0x303030:s={cls.W}x{cls.H}:r=30:d=9.5", "-i", str(wav),
                "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(cls.src)])
        cls.words = padded_words(7)
        cls.out = cls.tmp / "short.mp4"
        cls.layout = cls.tmp / "short.layout.json"
        doc = {"source": str(cls.src), "words": cls.words, "mix": {"width": cls.W, "height": cls.H},
               "edits": [{"id": "c", "kind": "captions", "status": "kept", "srcStart": 0.0, "params": {}}]}
        cls.res = compose.render_plan(doc, cls.out, cache=cls.tmp / "cache", quiet=True, layout_out=cls.layout)

    @classmethod
    def tearDownClass(cls) -> None:
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_caption_waits_for_the_spoken_onset(self) -> None:
        first = self.words[0]
        self.assertGreater(ONSETS[0] - first["start"], 0.12, "fixture: the first word must start early")
        early = _bright(_gray_frame(self.out, (first["start"] + ONSETS[0]) / 2 - 0.02, self.W, self.H), self.W, self.H)
        spoken = _bright(_gray_frame(self.out, ONSETS[0] + 0.15, self.W, self.H), self.W, self.H)
        self.assertEqual(early, [], "no caption before the word is heard")
        self.assertGreater(len(spoken), 20, "the caption shows once the word is heard")
        self.assertTrue(self.res["captionTiming"]["passed"], self.res["captionTiming"])

    def test_caption_is_centered_inside_the_safe_zone(self) -> None:
        pts = _bright(_gray_frame(self.out, ONSETS[1] + 0.1, self.W, self.H), self.W, self.H)
        self.assertGreater(len(pts), 20)
        xs, ys = [p[0] for p in pts], [p[1] for p in pts]
        mid = (min(xs) + max(xs)) / 2
        self.assertAlmostEqual(mid / self.W, 0.5, delta=0.04)
        self.assertGreaterEqual(min(xs), self.W * 0.198 - 40 * self.W / 1080)
        self.assertLessEqual(max(xs), self.W * (1 - 0.198))
        self.assertLessEqual(max(ys), self.H * (1 - 0.264))
        self.assertGreaterEqual(min(ys), self.H * 0.4313)

    def test_layout_file_feeds_qa(self) -> None:
        import json
        from engine import qa_checks
        data = json.loads(self.layout.read_text())
        self.assertEqual(data["platform"], "all")
        self.assertTrue(data["boxes"])
        self.assertEqual(qa_checks.safe_zone_violations(data["boxes"], self.W, self.H, "all"), [])

    def test_vertical_offset_and_opening_frame_match_layout_and_subtitles(self) -> None:
        import json
        params = {"position": "middle", "offsetY": 0.15, "highlightWords": True, "firstCueAtZero": True}
        doc = {"source": str(self.src), "words": self.words, "mix": {"width": self.W, "height": self.H},
               "edits": [{"id": "c", "kind": "captions", "status": "kept", "srcStart": 0, "params": params}]}
        out = self.tmp / "lift.mp4"
        layout = self.tmp / "lift.layout.json"
        result = compose.render_plan(doc, out, cache=self.tmp / "cache", quiet=True, layout_out=layout)
        points = _bright(_gray_frame(out, 0, self.W, self.H), self.W, self.H)
        self.assertGreater(len(points), 20)
        self.assertAlmostEqual(statistics.mean(y for _, y in points) / self.H, 0.65, delta=0.02)
        boxes = json.loads(layout.read_text())["boxes"]
        self.assertEqual(boxes[0]["startSec"], 0)
        self.assertAlmostEqual(boxes[0]["y"] + boxes[0]["h"] / 2, 0.65, delta=0.002)
        self.assertEqual(result["captionTiming"]["checkedWords"], len(self.words))
        self.assertEqual(result["captionTiming"], self.res["captionTiming"])
        srt = self.tmp / "lift.srt"
        compose.caption_file(doc, srt, "srt")
        self.assertIn("00:00:00,000 -->", srt.read_text())

    def test_vertical_offset_clamps_full_caption_box_inside_safe_zone(self) -> None:
        from types import SimpleNamespace
        ctx = SimpleNamespace(width=self.W, height=self.H, px=1, platform="all", fps=30)
        cues = compose.build_cues([{"word": "News", "start": 0, "end": 0.6}])
        for offset in (-1, 1):
            boxes = []
            style = compose._caption_style(ctx, {"position": "middle", "offsetY": offset})
            compose.write_ass(ctx, cues, style, self.tmp / "clamped.ass", boxes=boxes)
            box = boxes[0]
            edge = box["y"] if offset < 0 else box["y"] + box["h"]
            self.assertAlmostEqual(edge, 0.135 if offset < 0 else 0.736, delta=0.003)
            self.assertGreaterEqual(box["y"], 0.135)
            self.assertLessEqual(box["y"] + box["h"], 0.7361)


@unittest.skipUnless(HAVE_FFMPEG, "FFmpeg not installed")
class StandaloneBurnTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="vibe-srt-test-"))
        self.srt = self.tmp / "c.srt"
        self.srt.write_text("1\n00:00:00,500 --> 00:00:01,200\nhello there\n")

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_portrait_captions_sit_centered_in_the_zone(self) -> None:
        from engine import video_ops
        ass = self.tmp / "c.ass"
        self.assertEqual(video_ops._srt_to_ass(self.srt, ass, 1080, 1920), 1)
        style = next(line for line in ass.read_text().splitlines() if line.startswith("Style:")).split(",")
        size, align, ml, mr, mv = int(style[2]), int(style[18]), int(style[19]), int(style[20]), int(style[21])
        self.assertEqual((size, align), (54, 2))
        self.assertEqual(ml, mr)
        self.assertEqual(ml, round(1080 * 0.198))
        self.assertEqual(mv, round(1920 * 0.264))

    def test_burn_font_size_is_pixels_of_a_1080p_frame(self) -> None:
        from engine import video_ops

        def size(w: int, h: int, fs: int | None) -> int:
            ass = self.tmp / f"s{w}{fs}.ass"
            video_ops._srt_to_ass(self.srt, ass, w, h, font_size=fs)
            return int(next(ln for ln in ass.read_text().splitlines() if ln.startswith("Style:")).split(",")[2])

        self.assertEqual(size(1080, 1920, 72), 72)
        self.assertEqual(size(2160, 3840, 72), 144)
        self.assertEqual(size(3840, 2160, 60), 120)
        self.assertEqual(size(2160, 3840, None), 108, "the default size is unchanged")

    def test_missing_libass_says_so_in_one_sentence(self) -> None:
        from unittest import mock
        from engine import video_ops
        from engine.common import EngineError
        src = self.tmp / "v.mp4"
        ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=160x90:r=30:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(src)])
        with mock.patch.object(video_ops, "filters", return_value={"drawtext", "scale"}):
            with self.assertRaises(EngineError) as cm:
                video_ops.burn_captions(src, self.srt, self.tmp / "o.mp4")
        msg = str(cm.exception)
        self.assertIn("vibe-edit setup", msg)
        self.assertEqual(msg.count(". "), 0, msg)


class WordAtJoinRule(unittest.TestCase):
    """Delivery captions and plan renders keep the same words where a trim cuts into a word."""

    ranges = [{"srcStart": 0.0, "srcEnd": 1.0, "recStart": 0.0, "duration": 1.0, "kept": False},
              {"srcStart": 1.0, "srcEnd": 3.0, "recStart": 0.0, "duration": 2.0, "kept": True}]
    words = [{"word": "hello", "start": 0.60, "end": 1.20}, {"word": "world", "start": 1.30, "end": 1.70},
             {"word": "gone", "start": 0.10, "end": 1.05}]  # only 50 ms of "gone" is kept

    def test_delivery_matches_the_plan_timeline(self) -> None:
        from engine import deliver, motion_render
        doc = {"cutRanges": self.ranges, "words": self.words}
        delivered = [w["word"] for w in motion_render.output_words(doc)]
        tl = compose.build_timeline({}, [], compose.Fraction(30), [(1.0, 3.0)])
        planned = [w["word"] for w in tl.words(self.words)]
        self.assertEqual(sorted(delivered), sorted(planned))
        self.assertIn("hello", delivered)
        self.assertNotIn("gone", delivered)
        with tempfile.TemporaryDirectory() as tmpd:
            out = Path(tmpd) / "short.srt"
            deliver.export_captions(doc, out, "srt", short_lines=True)
            self.assertIn("hello world", out.read_text())

    def test_delivery_cues_break_at_a_join(self) -> None:
        from engine import deliver
        ranges = [{"srcStart": 0.0, "srcEnd": 1.0, "recStart": 0.0, "duration": 1.0, "kept": True},
                  {"srcStart": 1.0, "srcEnd": 2.0, "recStart": 1.0, "duration": 1.0, "kept": False},
                  {"srcStart": 2.0, "srcEnd": 3.0, "recStart": 1.0, "duration": 1.0, "kept": True}]
        words = [{"word": "alpha", "start": 0.80, "end": 0.98}, {"word": "beta", "start": 2.02, "end": 2.20}]
        with tempfile.TemporaryDirectory() as tmpd:
            for short in (True, False):
                out = Path(tmpd) / f"cues-{short}.srt"
                deliver.export_captions({"cutRanges": ranges, "words": words}, out, "srt", short_lines=short)
                text = out.read_text()
                self.assertNotIn("alpha beta", text)
                self.assertIn("alpha", text)
                self.assertIn("beta", text)
