"""Hearing a cut before it is rendered: the clip is built from the recording through the cut ranges
and must sound like the same window of a real render."""
from __future__ import annotations

import json
import math
import shutil
import tempfile
import unittest
import wave
from array import array
from pathlib import Path

from engine import cut_engine, cut_preview
from engine.common import EngineError, ffmpeg

HAVE_FFMPEG = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))
RATE = 48000

# Every second of the recording carries its own tone, so any sample says which second it came from.
TONE = "sin(2*PI*(300+100*floor(t))*t)*0.4"


def tone_of(second: int) -> int:
    return 300 + 100 * second


def piece(rid, s, e, keep):
    return {"id": rid, "srcStart": s, "srcEnd": e, "kept": keep, "reason": "speech" if keep else "silence",
            "recStart": 0.0, "duration": round(e - s, 6)}


# Kept 0-2, 3.5-5, 5.5-8 and 9-12: a 9 second cut with joins at 2, 3.5 and 6 seconds on the cut clock.
RANGES = [piece("r0", 0.0, 2.0, True), piece("r1", 2.0, 3.5, False), piece("r2", 3.5, 5.0, True),
          piece("r3", 5.0, 5.5, False), piece("r4", 5.5, 8.0, True), piece("r5", 8.0, 9.0, False),
          piece("r6", 9.0, 12.0, True)]


def read_wav(path: Path) -> list[float]:
    """Samples of a 48 kHz mono 16-bit WAV, as fractions of full scale."""
    with wave.open(str(path), "rb") as w:
        assert w.getnchannels() == 1 and w.getframerate() == RATE and w.getsampwidth() == 2, w.getparams()
        ints = array("h")
        ints.frombytes(w.readframes(w.getnframes()))
    return [v / 32768.0 for v in ints]


def level(x: list[float], hz: float) -> float:
    """Amplitude of one tone in a stretch of samples."""
    if not x:
        return 0.0
    step = 2 * math.pi * hz / RATE
    re = sum(v * math.cos(step * i) for i, v in enumerate(x))
    im = sum(v * math.sin(step * i) for i, v in enumerate(x))
    return 2 * math.hypot(re, im) / len(x)


def peak(x: list[float]) -> float:
    return max((abs(v) for v in x), default=0.0)


def rms(x: list[float]) -> float:
    return math.sqrt(sum(v * v for v in x) / len(x)) if x else 0.0


@unittest.skipUnless(HAVE_FFMPEG, "ffmpeg not available")
class HearPendingCutTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp(prefix="vibe-preview-"))
        cls.pcm = cls.tmp / "talk.mov"
        cls.aac = cls.tmp / "talk.mp4"
        picture = ["-f", "lavfi", "-i", "testsrc2=s=160x90:r=30:d=12"]
        sound = ["-f", "lavfi", "-i", f"aevalsrc={TONE}|{TONE}:d=12:s={RATE}"]
        ffmpeg([*picture, *sound, "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "pcm_s16le", str(cls.pcm)])
        ffmpeg([*picture, *sound, "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-b:a", "192k", str(cls.aac)])
        cls.ranges_file = cls.tmp / "ranges.json"
        cls.ranges_file.write_text(json.dumps({"cutRanges": RANGES}))
        cls.rendered = {}
        for name, src in (("pcm", cls.pcm), ("aac", cls.aac)):
            out = cls.tmp / f"render-{name}"
            cut_engine.render_ranges(src, cls.ranges_file, out)
            mono = cls.tmp / f"render-{name}.wav"
            ffmpeg(["-i", str(out / "cut_audio.wav"), "-ac", "1", "-ar", str(RATE), "-c:a", "pcm_s16le", str(mono)])
            cls.rendered[name] = read_wav(mono)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def hear(self, start, end, src=None, name="clip"):
        out = self.tmp / f"{name}-{start}-{end}.wav"
        res = cut_preview.hear(src or self.pcm, RANGES, start, end, out, fps=30.0)
        return res, read_wav(out)

    def test_tone_before_then_tone_after_at_the_reported_join(self):
        res, clip = self.hear(1.0, 3.0)
        self.assertEqual(res["clock"], "pending")
        self.assertEqual(len(res["joins"]), 1)
        join = res["joins"][0]
        self.assertAlmostEqual(join["offsetSec"], 1.0, places=3)
        self.assertEqual((join["cutSec"], join["srcOutSec"], join["srcInSec"], join["removedSec"]), (2.0, 2.0, 3.5, 1.5))
        at = round(join["offsetSec"] * RATE)
        before, after = clip[at - 2400:at - 480], clip[at + 480:at + 2400]
        # Second 1 of the recording plays up to the join, then second 3 from 3.5 s on.
        self.assertGreater(level(before, tone_of(1)), 0.35)
        self.assertLess(level(before, tone_of(3)), 0.02)
        self.assertGreater(level(after, tone_of(3)), 0.35)
        self.assertLess(level(after, tone_of(1)), 0.02)
        # Measure the join itself: the change of tone falls within 3 ms of the reported offset.
        # Search from a quarter second before the reported join, where second 1 is known to play.
        switch = next(i for i in range(at - RATE // 4, len(clip) - 480, 48)
                      if level(clip[i:i + 480], tone_of(3)) > level(clip[i:i + 480], tone_of(1)))
        self.assertLess(abs((switch + 240) / RATE - join["offsetSec"]), 0.003)
        # Second 2 was removed whole: none of its tone is in the clip.
        self.assertLess(level(clip, tone_of(2)), 0.005)

    def test_clip_equals_the_same_window_of_a_real_render(self):
        for start, end in ((1.0, 3.0), (1.5, 7.0), (0.0, 0.5), (8.5, 9.0), (0.0, 9.0), (3.497, 3.52)):
            with self.subTest(window=(start, end)):
                _, clip = self.hear(start, end)
                want = self.rendered["pcm"][round(start * RATE):round(end * RATE)]
                self.assertLessEqual(abs(len(clip) - len(want)), 1)
                n = min(len(clip), len(want))
                self.assertLess(peak([a - b for a, b in zip(clip[:n], want[:n])]), 4 / 32768)

    def test_compressed_sound_matches_a_render_too(self):
        for start, end in ((1.5, 7.0), (5.9, 6.4)):
            with self.subTest(window=(start, end)):
                _, clip = self.hear(start, end, src=self.aac, name="aac")
                want = self.rendered["aac"][round(start * RATE):round(end * RATE)]
                n = min(len(clip), len(want))
                self.assertLessEqual(abs(len(clip) - len(want)), 1)
                self.assertLess(rms([a - b for a, b in zip(clip[:n], want[:n])]), 0.01 * rms(want[:n]))

    def test_the_very_start_and_end_of_the_cut(self):
        res, clip = self.hear(0.0, 0.5)
        self.assertEqual(res["joins"], [])
        self.assertEqual((res["startSec"], res["endSec"], res["cutDurationSec"]), (0.0, 0.5, 9.0))
        self.assertGreater(level(clip[2400:], tone_of(0)), 0.35)
        # The first samples fade in exactly as a render fades them.
        self.assertLess(peak(clip[:24]), 0.1)
        res, clip = self.hear(8.5, 9.0)
        self.assertEqual(len(clip), RATE // 2)
        self.assertGreater(level(clip[:-2400], tone_of(11)), 0.35)
        self.assertLess(peak(clip[-24:]), 0.1)
        with self.assertRaisesRegex(EngineError, "past the end.*between 0 and 9"):
            self.hear(8.5, 9.5)
        with self.assertRaisesRegex(EngineError, "10 seconds"):
            cut_preview.hear(self.pcm, [piece("r0", 0.0, 12.0, True)], 0.0, 10.5, self.tmp / "long.wav", fps=30.0)

    def test_a_window_over_several_joins_lists_each_one(self):
        res, clip = self.hear(1.5, 7.0)
        self.assertEqual([(j["offsetSec"], j["cutSec"], j["srcOutSec"], j["srcInSec"]) for j in res["joins"]],
                         [(0.5, 2.0, 2.0, 3.5), (2.0, 3.5, 5.0, 5.5), (4.5, 6.0, 8.0, 9.0)])
        self.assertEqual([(s["offsetSec"], s["srcStart"], s["srcEnd"]) for s in res["spans"]],
                         [(0.0, 1.5, 2.0), (0.5, 3.5, 5.0), (2.0, 5.5, 8.0), (4.5, 9.0, 10.0)])
        self.assertEqual(len(clip), round(5.5 * RATE))
        # Second 8 was removed whole.
        self.assertLess(level(clip, tone_of(8)), 0.005)

    def test_a_join_on_the_edge_of_the_window_is_not_inside_it(self):
        res, _ = self.hear(2.0, 3.0)
        self.assertEqual(res["joins"], [])
        self.assertEqual([(s["srcStart"], s["srcEnd"]) for s in res["spans"]], [(3.5, 4.5)])

    def test_only_the_recording_inside_the_window_is_read(self):
        # One hour kept on each side of a cut: a 6 second window reads seconds, not hours.
        ranges = [piece("a", 0.0, 3600.0, True), piece("b", 3600.0, 5400.0, False), piece("c", 5400.0, 9000.0, True)]
        plan = cut_preview.hear_plan(cut_preview.played_pieces(ranges, 30.0), 3597.0, 3603.0, fade_ms=5.0)
        self.assertEqual(len(plan["inputs"]), 2)
        self.assertLess(sum(i["readSec"] for i in plan["inputs"]), 6.0 + 2 * 2.0)
        self.assertGreaterEqual(plan["inputs"][0]["seekSec"], 3595.0)
        self.assertGreaterEqual(plan["inputs"][1]["seekSec"], 5399.0)

    def test_touching_kept_ranges_play_as_one_piece(self):
        ranges = [piece("a", 0.0, 1.0, True), piece("b", 1.0, 2.0, True), piece("c", 2.0, 3.0, False), piece("d", 3.0, 4.0, True)]
        self.assertEqual(cut_preview.played_pieces(ranges, 30.0), [(0.0, 2.0), (3.0, 4.0)])
        plan = cut_preview.hear_plan(cut_preview.played_pieces(ranges, 30.0), 0.5, 2.5, fade_ms=5.0)
        self.assertEqual([j["cutSec"] for j in plan["joins"]], [2.0])


if __name__ == "__main__":
    unittest.main()
