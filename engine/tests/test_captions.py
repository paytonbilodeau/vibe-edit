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


class CueTests(unittest.TestCase):
    def words(self, text: str, step: float = 0.3) -> list[dict]:
        return [{"word": t, "start": i * step, "end": i * step + step * 0.8} for i, t in enumerate(text.split())]

    def test_cue_end_stops_at_a_join(self) -> None:
        words = [{"word": "first.", "start": 0.0, "end": 0.5}, {"word": "second", "start": 1.4, "end": 1.8}]
        held = compose.build_cues(words, 32, 2)
        self.assertAlmostEqual(held[0]["end"], 0.75, places=6)
        clamped = compose.build_cues(words, 32, 2, joins=[0.6])
        self.assertAlmostEqual(clamped[0]["end"], 0.6, places=6)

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


if __name__ == "__main__":
    unittest.main()
