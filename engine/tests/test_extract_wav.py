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


if __name__ == "__main__":
    unittest.main()
