import tempfile
import unittest
import wave
from array import array
from pathlib import Path

from engine import common


def first_sound_sec(path: Path) -> float:
    with wave.open(str(path), "rb") as wav:
        rate = wav.getframerate()
        samples = array("h", wav.readframes(wav.getnframes()))
    for i, value in enumerate(samples):
        if abs(value) > 800:
            return i / rate
    return -1.0


class ExtractWavTests(unittest.TestCase):
    def test_sound_that_starts_late_in_the_file_starts_late_in_the_analysis_audio(self):
        with tempfile.TemporaryDirectory() as folder:
            src = Path(folder) / "late.mp4"
            # The picture starts at 0 s. The sound track starts 0.7 s later.
            common.ffmpeg(["-f", "lavfi", "-i", "testsrc2=size=160x90:rate=30:duration=3",
                           "-itsoffset", "0.7", "-f", "lavfi", "-i", "sine=frequency=440:duration=1.5",
                           "-map", "0:v", "-map", "1:a", "-c:v", "mpeg4", "-q:v", "8", "-c:a", "aac", str(src)])
            wav = common.extract_wav(src, Path(folder) / "a.wav", 8000)
            self.assertAlmostEqual(first_sound_sec(wav), 0.7, delta=0.06)
            filtered = common.extract_wav(src, Path(folder) / "b.wav", 8000, af="volume=0.5")
            self.assertAlmostEqual(first_sound_sec(filtered), 0.7, delta=0.06)

    def test_sound_that_starts_with_the_file_is_unchanged(self):
        with tempfile.TemporaryDirectory() as folder:
            src = Path(folder) / "tone.wav"
            common.ffmpeg(["-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:a", "pcm_s16le", str(src)])
            wav = common.extract_wav(src, Path(folder) / "a.wav", 8000)
            self.assertLess(first_sound_sec(wav), 0.01)
            with wave.open(str(wav), "rb") as out:
                self.assertAlmostEqual(out.getnframes() / out.getframerate(), 1.0, delta=0.02)

    def test_normal_aac_mp4_stays_aligned(self):
        with tempfile.TemporaryDirectory() as folder:
            src = Path(folder) / "normal.mp4"
            common.ffmpeg(["-f", "lavfi", "-i", "testsrc2=size=160x90:rate=30:duration=2",
                           "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
                           "-map", "0:v", "-map", "1:a", "-c:v", "mpeg4", "-q:v", "8", "-c:a", "aac", str(src)])
            wav = common.extract_wav(src, Path(folder) / "normal.wav", 8000)
            self.assertLess(first_sound_sec(wav), 0.03)
            with wave.open(str(wav), "rb") as out:
                self.assertAlmostEqual(out.getnframes() / out.getframerate(), 2.0, delta=0.06)

    def test_small_timestamp_gaps_under_100ms_are_corrected(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            joined = root / "gapped.mkv"
            # Three 40 ms PTS jumps inside silence (at 0.5 s, 1.5 s, 2.5 s) shift later bursts to 1.04, 2.08, 3.12 s.
            expr = "if(gte(T,2.5),PTS+0.12/TB,if(gte(T,1.5),PTS+0.08/TB,if(gte(T,0.5),PTS+0.04/TB,PTS)))"
            tone = "sin(2*PI*660*t)*0.5*(lt(mod(t\\,1)\\,0.2))"
            common.ffmpeg([
                "-f", "lavfi", "-i", f"aevalsrc='{tone}':s=48000:d=4",
                "-af", f"asetpts='{expr}'",
                "-c:a", "pcm_s16le", str(joined),
            ])
            wav = common.extract_wav(joined, root / "out.wav", 8000)
            with wave.open(str(wav), "rb") as out:
                rate = out.getframerate()
                samples = array("h", out.readframes(out.getnframes()))
            for expected, search_from in ((1.04, 0.7), (2.08, 1.7), (3.12, 2.7)):
                pos = next((i / rate for i in range(int(search_from * rate), len(samples)) if abs(samples[i]) > 800), -1.0)
                self.assertAlmostEqual(pos, expected, delta=0.02)


if __name__ == "__main__":
    unittest.main()
