"""One calibrated sound line for cuts and captions. Run: python3 -m unittest engine.tests.test_sound_line -v"""

from __future__ import annotations

import shutil
import sys
import tempfile
import unittest
import wave
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from engine import captions, compose, sounddet  # noqa: E402
from engine.common import ffmpeg  # noqa: E402

HAVE_FFMPEG = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))


def write_pcm(path: Path, samples: list[int], sr: int = 24000) -> Path:
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(b"".join(int(s).to_bytes(2, "little", signed=True) for s in samples))
    return path


class ShortAndSilentClips(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="vibe-sound-line-"))

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_streaming_levels_match_whole_windows_and_ignore_partial_tail(self):
        from unittest.mock import patch
        samples = [0, 12000, -32768, 1] * 70001
        wav = write_pcm(self.tmp / "blocks.wav", samples)
        raw, sr = sounddet.read_wav_int16(wav)
        expected = sounddet.window_db(raw, sr, use_numpy=False)
        with patch.object(wave.Wave_read, "readframes", autospec=True,
                          side_effect=wave.Wave_read.readframes) as read:
            _, actual = sounddet.detect_wav(wav)
        self.assertGreater(read.call_count, 1)
        self.assertLess(max(c.args[1] for c in read.call_args_list), len(samples))
        self.assertEqual(len(actual), len(expected))
        for a, b in zip(actual, expected):
            self.assertAlmostEqual(a, b, places=6)

    def test_short_digital_silence_has_no_sound(self) -> None:
        wav = write_pcm(self.tmp / "zero.wav", [0] * 4800)  # 200 ms, shorter than the pause window
        res = sounddet.detect(wav)
        self.assertEqual(res["sounds"], [])
        self.assertTrue(res["digitalSilence"])
        self.assertTrue(res["shorterThanPause"])
        self.assertGreater(res["soundLineDbfs"], sounddet.FLOOR_DB)
        self.assertEqual(res["quietRuns"][0]["duration"], 0.2)

    def test_long_digital_silence_has_no_sound(self) -> None:
        res = sounddet.analyze_levels([sounddet.FLOOR_DB] * 400, 0.005)
        self.assertEqual(res["sounds"], [])
        self.assertTrue(res["digitalSilence"])

    def test_short_clip_with_signal_is_sound(self) -> None:
        import math
        tone = [int(8000 * math.sin(2 * math.pi * 300 * i / 24000)) for i in range(4800)]
        res = sounddet.detect(write_pcm(self.tmp / "tone.wav", tone))
        self.assertFalse(res["digitalSilence"])
        self.assertEqual(len(res["sounds"]), 1)
        self.assertGreaterEqual(res["sounds"][0]["end"] - res["sounds"][0]["start"], 0.19)

    def test_short_faint_noise_is_not_sound(self) -> None:
        # About -80 dBFS: a measurable signal, but too faint to lower the line into.
        res = sounddet.analyze_levels([-80.0, -81.0, -79.5] * 13, 0.005)
        self.assertGreaterEqual(res["soundLineDbfs"], sounddet.LOWEST_LINE_DBFS)
        self.assertEqual(res["sounds"], [])


@unittest.skipUnless(HAVE_FFMPEG, "FFmpeg not installed")
class ContinuousAudioCaptions(unittest.TestCase):
    """A tone with no pause anywhere: captions and the no-pause detector must agree it is all sound."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.tmp = Path(tempfile.mkdtemp(prefix="vibe-continuous-"))
        cls.src = cls.tmp / "talk.mp4"
        expr = "(0.10+0.06*sin(2*PI*4*t))*sin(2*PI*400*t)"
        ffmpeg(["-f", "lavfi", "-i", "color=c=0x303030:s=160x90:r=30:d=3",
                "-f", "lavfi", "-i", f"aevalsrc='{expr}':s=48000:d=3",
                "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(cls.src)])

    @classmethod
    def tearDownClass(cls) -> None:
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_caption_line_matches_the_detector(self) -> None:
        env = captions.envelope_for(self.src, self.tmp / "cache")
        detector = sounddet.analyze_levels(env.dbs, env.win)
        self.assertTrue(detector["noPauses"])
        self.assertAlmostEqual(env.line, detector["soundLineDbfs"], places=1)
        self.assertLess(env.line, max(env.dbs))

    def test_intact_short_words_survive(self) -> None:
        words = [{"word": "go", "start": 1.0, "end": 1.2}, {"word": "now", "start": 2.0, "end": 2.2}]
        for snap in (True, False):
            with self.subTest(snapOnsets=snap):
                doc = {"source": str(self.src), "words": words, "mix": {"width": 160, "height": 90}, "edits": []}
                with tempfile.TemporaryDirectory() as tmpd:
                    ctx = compose.make_ctx(doc, None, self.tmp / "cache", Path(tmpd))
                    tl = compose.build_timeline(doc, [], ctx.rate, ctx.kept)
                    for p in tl.pieces:
                        p.media0, p.media1 = p.src0, p.src1
                    style = compose._caption_style(ctx, {"snapOnsets": snap})
                    out, _ = compose.caption_words(ctx, tl, style)
                self.assertEqual([w["word"] for w in out], ["go", "now"])
                self.assertAlmostEqual(out[0]["start"], 1.0, places=2)
                self.assertAlmostEqual(out[1]["start"], 2.0, places=2)


@unittest.skipUnless(HAVE_FFMPEG, "FFmpeg not installed")
class ClippedWordsOnly(unittest.TestCase):
    """Only a word an edit cut into, with no sound left in its kept part, leaves the captions."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.tmp = Path(tempfile.mkdtemp(prefix="vibe-clipped-"))
        cls.src = cls.tmp / "talk.mp4"
        expr = "0.3*sin(2*PI*300*t)*(between(t,0.4,0.9)+between(t,2.5,2.9))"
        ffmpeg(["-f", "lavfi", "-i", "color=c=0x303030:s=160x90:r=30:d=3.5",
                "-f", "lavfi", "-i", f"aevalsrc='{expr}':s=48000:d=3.5",
                "-f", "lavfi", "-i", "anoisesrc=c=pink:a=0.001:r=48000:d=3.5",
                "-filter_complex", "[1:a][2:a]amix=inputs=2:normalize=0[a]", "-map", "0:v", "-map", "[a]",
                "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(cls.src)])

    @classmethod
    def tearDownClass(cls) -> None:
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_only_the_clipped_quiet_word_goes(self) -> None:
        words = [{"word": "hello", "start": 0.4, "end": 0.9},
                 {"word": "tail", "start": 1.05, "end": 1.3},    # cut into by the edge at 1.2, quiet
                 {"word": "soft", "start": 2.0, "end": 2.2},     # whole and quiet: stays
                 {"word": "end", "start": 2.5, "end": 2.9}]
        ranges = [{"srcStart": 0.0, "srcEnd": 1.2, "kept": True}, {"srcStart": 1.2, "srcEnd": 1.8, "kept": False},
                  {"srcStart": 1.8, "srcEnd": 3.5, "kept": True}]
        doc = {"source": str(self.src), "words": words, "cutRanges": ranges,
               "mix": {"width": 160, "height": 90}, "edits": []}
        with tempfile.TemporaryDirectory() as tmpd:
            ctx = compose.make_ctx(doc, None, self.tmp / "cache", Path(tmpd))
            tl = compose.build_timeline(doc, [], ctx.rate, ctx.kept)
            for p in tl.pieces:
                p.media0, p.media1 = p.src0, p.src1
            out, _ = compose.caption_words(ctx, tl, compose._caption_style(ctx, {}))
        self.assertEqual([w["word"] for w in out], ["hello", "soft", "end"])


class DigitalSilencePadding(unittest.TestCase):
    """Exact zeros (padding before a late audio start, a muted stretch) are not the room."""

    WIN = 0.005

    def clip(self, pad_sec: float, seed: int = 3) -> list[float]:
        import random
        rnd = random.Random(seed)
        room = [-60 + rnd.uniform(-1.5, 1.5) for _ in range(int(8 / self.WIN))]
        for a, b in ((1.0, 2.5), (4.0, 6.0)):  # two spoken lines, level moving from syllable to syllable
            for i in range(int(a / self.WIN), int(b / self.WIN)):
                room[i] = -20 + rnd.uniform(-7, 3)
        return [sounddet.FLOOR_DB] * int(pad_sec / self.WIN) + room

    def test_padding_longer_than_a_fifth_of_the_clip_does_not_lower_the_line(self):
        plain = sounddet.analyze_levels(self.clip(0), self.WIN)
        for pad in (2.5, 6.0, 20.0):
            padded = sounddet.analyze_levels(self.clip(pad), self.WIN)
            with self.subTest(pad=pad):
                self.assertAlmostEqual(padded["roomToneP99Dbfs"], plain["roomToneP99Dbfs"], delta=1.5)
                self.assertAlmostEqual(padded["soundLineDbfs"], plain["soundLineDbfs"], delta=1.5)
                self.assertEqual([(round(x["start"] - pad, 2), round(x["end"] - pad, 2)) for x in padded["sounds"]],
                                 [(round(x["start"], 2), round(x["end"], 2)) for x in plain["sounds"]])
                self.assertFalse(padded["noPauses"] or padded["digitalSilence"])

    def test_padding_does_not_turn_quiet_room_tone_into_speech(self):
        dbs = [sounddet.FLOOR_DB] * 600 + [-60.0, -59.0] * 400
        res = sounddet.analyze_levels(dbs, self.WIN)
        self.assertEqual(res["roomToneP99Dbfs"], -60.0)
        self.assertEqual(res["sounds"], [])

    def test_speech_between_exact_zeros_is_still_all_sound(self):
        # a gated or generated voice: the pauses are exact zeros and there is no room tone to find
        import random
        rnd = random.Random(4)
        dbs = [sounddet.FLOOR_DB] * 1600
        for a, b in ((1.0, 2.5), (4.0, 6.0)):
            for i in range(int(a / self.WIN), int(b / self.WIN)):
                dbs[i] = -20 + rnd.uniform(-25, 3)
        res = sounddet.analyze_levels(dbs, self.WIN)
        self.assertEqual([(x["start"], x["end"]) for x in res["sounds"]], [(1.0, 2.5), (4.0, 6.0)])
        self.assertEqual(res["roomToneP99Dbfs"], sounddet.FLOOR_DB)

    def test_steady_tone_between_exact_zeros_is_still_sound(self):
        dbs = [sounddet.FLOOR_DB] * 400 + [-12.0] * 600 + [sounddet.FLOOR_DB] * 400
        res = sounddet.analyze_levels(dbs, self.WIN)
        self.assertEqual([(x["start"], x["end"]) for x in res["sounds"]], [(2.0, 5.0)])


if __name__ == "__main__":
    unittest.main()
