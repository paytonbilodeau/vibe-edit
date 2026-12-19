"""Music ducking on a recording whose sound track starts after its picture."""
import math
import shutil
import tempfile
import unittest
import wave
from array import array
from pathlib import Path

from engine import audio_tools, common


def level_db(path: Path, start: float, end: float) -> float:
    with wave.open(str(path), "rb") as wav:
        rate = wav.getframerate()
        samples = array("h", wav.readframes(wav.getnframes()))
    part = samples[int(start * rate):int(end * rate)]
    return 20 * math.log10(max(1.0, math.sqrt(sum(v * v for v in part) / len(part))))


@unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg not installed")
class DuckMusicTests(unittest.TestCase):
    def test_music_goes_down_when_the_words_start_even_if_the_sound_track_starts_late(self):
        with tempfile.TemporaryDirectory() as folder:
            tmp = Path(folder)
            speech, music, out = tmp / "speech.mp4", tmp / "music.wav", tmp / "out.mp4"
            # The picture starts at 0 s. A silent sound track starts 0.7 s later, so only the music is heard.
            common.ffmpeg(["-f", "lavfi", "-i", "testsrc2=size=160x90:rate=30:duration=8",
                           "-itsoffset", "0.7", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=7",
                           "-map", "0:v", "-map", "1:a", "-c:v", "mpeg4", "-q:v", "8", "-c:a", "aac", str(speech)])
            common.ffmpeg(["-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000:duration=10",
                           "-c:a", "pcm_s16le", str(music)])
            audio_tools.duck_music(speech, music, out, music_gain_db=-6.0,
                                   words=[{"start": 3.0, "end": 5.0}])
            wav = common.extract_wav(out, tmp / "check.wav", 8000)
            before = level_db(wav, 1.6, 2.4)
            under_first_words = level_db(wav, 3.05, 3.35)
            under_last_words = level_db(wav, 4.6, 4.95)
            self.assertLess(under_first_words, before - 12)
            self.assertLess(under_last_words, before - 12)


if __name__ == "__main__":
    unittest.main()
