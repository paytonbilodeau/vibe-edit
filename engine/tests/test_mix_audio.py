"""Plan mix audio: mono speech stays mono, music sits under the voice, loudness is fixed after the mix."""

from __future__ import annotations

import shutil
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from engine import compose  # noqa: E402
from engine.common import ffmpeg, measure_loudness, probe  # noqa: E402
from engine.tests.test_plan import HAVE_FFMPEG, edit, make_video, pcm, tone_db  # noqa: E402


@unittest.skipUnless(HAVE_FFMPEG, "FFmpeg not installed")
class MixAudioTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.tmp = Path(tempfile.mkdtemp(prefix="vibe-mix-test-"))
        cls.cache = cls.tmp / "cache"
        speech = "aevalsrc='0.3*sin(2*PI*1000*t)*(between(t,0.5,1.5)+between(t,3,4))':s=48000:d=5"
        cls.talk = make_video(cls.tmp / "talk.mp4", 5.0, audio=speech)
        cls.music = cls.tmp / "music.wav"
        ffmpeg(["-f", "lavfi", "-i", "sine=f=200:r=48000:d=12", "-c:a", "pcm_s16le", str(cls.music)])

    @classmethod
    def tearDownClass(cls) -> None:
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def render(self, name: str, doc: dict, **kw: object) -> dict:
        out = self.tmp / f"{name}.mp4"
        wav = self.tmp / f"{name}.wav"
        return compose.render_plan(doc, out, wav=wav, cache=self.cache, quiet=True, **kw)  # type: ignore[arg-type]

    def test_mono_speech_stays_mono(self) -> None:
        res = self.render("mono", {"source": str(self.talk), "edits": [edit("m", "music", 0.0, path=str(self.music))]})
        self.assertEqual(probe(res["outputPath"])["channels"], 1)
        self.assertEqual(probe(res["wavPath"])["channels"], 1)

    def test_stereo_on_request(self) -> None:
        res = self.render("stereo", {"source": str(self.talk), "audio": {"channels": "stereo"}, "edits": []})
        self.assertEqual(probe(res["outputPath"])["channels"], 2)

    def test_music_defaults_to_27_lu_under_the_voice_without_ducking(self) -> None:
        doc = {"source": str(self.talk), "edits": [edit("m", "music", 0.0, path=str(self.music), fadeInSec=0, fadeOutSec=0)]}
        res = self.render("bed", doc)
        samples = pcm(Path(res["wavPath"]))
        voice = tone_db(samples, 0.8, 1.3, 1000)
        bed_gap = tone_db(samples, 2.0, 2.7, 200)
        bed_speech = tone_db(samples, 0.8, 1.3, 200)
        self.assertAlmostEqual(voice - bed_gap, 27.0, delta=2.0)
        self.assertAlmostEqual(bed_gap, bed_speech, delta=1.0)  # no ducking at this level

    def test_gain_db_still_wins(self) -> None:
        doc = {"source": str(self.talk), "edits": [edit("m", "music", 0.0, path=str(self.music), gainDb=-6,
                                                       fadeInSec=0, fadeOutSec=0, duck="none")]}
        samples = pcm(Path(self.render("gain", doc)["wavPath"]))
        # Voice peaks at 0.3 and the bed file at 1/8 (7.6 dB apart); the -6 dB file gain makes 13.6.
        self.assertAlmostEqual(tone_db(samples, 0.8, 1.3, 1000) - tone_db(samples, 2.0, 2.7, 200), 13.6, delta=1.5)

    def test_loudness_is_corrected_on_the_encoded_mix(self) -> None:
        before = measure_loudness(self.talk)["integratedLufs"]
        res = self.render("loud", {"source": str(self.talk), "edits": []}, target_lufs=-16.0)
        loud = res["loudness"]
        self.assertGreater(abs(before + 16.0), 1.0, "fixture must start away from the target")
        self.assertTrue(loud["passed"], loud)
        m = measure_loudness(res["outputPath"])
        self.assertAlmostEqual(m["integratedLufs"], -16.0, delta=1.0)
        self.assertLessEqual(m["truePeakDbtp"], -1.0)
        self.assertAlmostEqual(measure_loudness(res["wavPath"])["integratedLufs"], -16.0, delta=1.0)
        self.assertEqual(probe(res["outputPath"])["channels"], 1)

    def test_fps_override_is_noted(self) -> None:
        res = self.render("fps", {"source": str(self.talk), "fps": 24, "edits": []})
        self.assertTrue(any("source is" in str(n.get("note")) for n in res["notes"]), res["notes"])


if __name__ == "__main__":
    unittest.main()
