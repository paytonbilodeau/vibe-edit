"""Plan mix audio: mono speech stays mono, music sits under the voice, loudness is fixed after the mix."""

from __future__ import annotations

import json
import math
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from engine import compose  # noqa: E402
from engine.common import ffmpeg, measure_loudness, probe  # noqa: E402
from engine.tests.test_plan import HAVE_FFMPEG, edit, make_video, pcm, rms_db, tone_db  # noqa: E402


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

    def test_clicks_over_a_quiet_bed_reach_the_target(self) -> None:
        # Loud clicks set the measured level, so the true-peak limiter takes back much of the first gain.
        clicks = "aevalsrc='0.95*sin(2*PI*2000*t)*lt(mod(t\\,1)\\,0.004)+0.06*(2*random(0)-1)':s=48000:d=6"
        src = make_video(self.tmp / "clicks_source.mp4", 6.0, audio=clicks)
        with patch.object(compose, "ffmpeg", wraps=ffmpeg) as run:
            res = self.render("clicks", {"source": str(src), "edits": []}, target_lufs=-16.0)
        loud = res["loudness"]
        self.assertTrue(loud["passed"], loud)
        self.assertEqual(loud["passes"], 2)
        m = measure_loudness(res["outputPath"])
        self.assertAlmostEqual(m["integratedLufs"], -16.0, delta=1.0)
        self.assertLessEqual(m["truePeakDbtp"], -1.0)
        self.assertAlmostEqual(measure_loudness(res["wavPath"])["integratedLufs"], -16.0, delta=1.0)
        # The second correction changes the sound only: the picture is copied as encoded.
        again = [c.args[0] for c in run.call_args_list if res["outputPath"] in c.args[0] and "-af" in c.args[0]]
        self.assertEqual(len(again), 1)
        self.assertEqual(again[0][again[0].index("-c:v") + 1], "copy")
        self.assertLess(res["avDeltaSec"], 0.022)

    def test_audio_only_final_writes_once_and_keeps_master_packets(self) -> None:
        doc = {"source": str(self.talk), "media": "master", "sourceDurationSec": 5,
               "edits": [edit("gain", "audio_fx", 0, 5, gainDb=-12)]}
        with patch.object(compose, "ffmpeg", wraps=ffmpeg) as run:
            result = self.render("copy", doc, target_lufs=-16.0)
        calls = [call.args[0] for call in run.call_args_list]
        writes = [cmd for cmd in calls if result["outputPath"] in cmd]
        self.assertEqual(len(writes), 1)
        self.assertEqual(writes[0][writes[0].index("-c:v") + 1], "copy")
        self.assertEqual(result["loudness"]["passes"], 1)
        self.assertTrue(result["loudness"]["passed"])
        self.assertLess(result["avDeltaSec"], 0.022)
        def picture_hash(file):
            return ffmpeg(["-i", str(file), "-map", "0:v:0", "-c:v", "copy", "-f", "hash", "-"]).stdout
        self.assertEqual(picture_hash(self.talk), picture_hash(result["outputPath"]))
        doc["edits"].append(edit("zoom", "zoom", 1, 3, scale=1.2))
        with patch.object(compose, "ffmpeg", wraps=ffmpeg) as run:
            result = self.render("zoom", doc, target_lufs=-16.0)
        writes = [c.args[0] for c in run.call_args_list if result["outputPath"] in c.args[0]]
        self.assertEqual(len(writes), 1)
        self.assertIn("[vout]", writes[0])

    def test_graph_script_flag_for_prepass_and_render(self) -> None:
        # FFmpeg 9 removed the legacy spelling. Translate only after recording the requested option.
        local_flag = "-/filter_complex" if compose._ffmpeg_major() >= 7 else "-filter_complex_script"
        def local(args):
            return ffmpeg([local_flag if arg in ("-/filter_complex", "-filter_complex_script") else arg for arg in args])

        for major, flag in ((5, "-filter_complex_script"), (6, "-filter_complex_script"), (7, "-/filter_complex")):
            with self.subTest(major=major), patch.object(compose, "_ffmpeg_major", return_value=major), \
                    patch.object(compose, "ffmpeg", side_effect=local) as run:
                self.render("flags", {"source": str(self.talk), "edits": []}, target_lufs=-16)
                self.assertEqual(sum(flag in c.args[0] for c in run.call_args_list), 2)

    def test_fps_override_is_noted(self) -> None:
        res = self.render("fps", {"source": str(self.talk), "fps": 24, "edits": []})
        self.assertTrue(any("source is" in str(n.get("note")) for n in res["notes"]), res["notes"])



def peak_db(samples: list[int], start: float, end: float, sr: int = 48000) -> float:
    seg = samples[int(start * sr):int(end * sr)]
    return 20.0 * math.log10(max(1, max((abs(x) for x in seg), default=1)) / 32768.0)


@unittest.skipUnless(HAVE_FFMPEG, "FFmpeg not installed")
class ShortEventAndMasterLevelTests(unittest.TestCase):
    """Short effects sit under the voice, a master's own loudness sets the bed, unmeasurable mixes say why."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.tmp = Path(tempfile.mkdtemp(prefix="vibe-levels-test-"))
        cls.cache = cls.tmp / "cache"
        # Voice: a 440 Hz tone with a gap from 1.0 to 2.0 s where the effects land.
        voice = "aevalsrc='0.3*sin(2*PI*440*t)*(lt(t,1)+gte(t,2))':s=48000:d=3"
        cls.talk = make_video(cls.tmp / "talk.mp4", 3.0, audio=voice)
        cls.effects = {
            "tone": ("sine=f=1000:r=48000:d=0.18", 0.18),
            "click": ("aevalsrc='0.9*sin(2*PI*3000*t)':s=48000:d=0.004", 0.004),
            "whoosh": ("anoisesrc=c=pink:a=0.6:r=48000:d=0.3,afade=t=in:d=0.12,afade=t=out:st=0.15:d=0.15", 0.3),
        }
        cls.files = {}
        for name, (src, _) in cls.effects.items():
            f = cls.tmp / f"{name}.wav"
            ffmpeg(["-f", "lavfi", "-i", src, "-c:a", "pcm_s16le", str(f)])
            cls.files[name] = f
        cls.music = cls.tmp / "music.wav"
        ffmpeg(["-f", "lavfi", "-i", "sine=f=200:r=48000:d=8", "-c:a", "pcm_s16le", str(cls.music)])

    @classmethod
    def tearDownClass(cls) -> None:
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def render(self, name: str, doc: dict, **kw: object) -> dict:
        res = compose.render_plan(doc, self.tmp / f"{name}.mp4", wav=self.tmp / f"{name}.wav", cache=self.cache,
                                  quiet=True, **kw)  # type: ignore[arg-type]
        json.dumps(res, allow_nan=False)
        return res

    def test_short_effects_sit_well_under_the_voice(self) -> None:
        for name, (_, dur) in self.effects.items():
            with self.subTest(effect=name):
                doc = {"source": str(self.talk), "edits": [edit("s", "sfx", 1.2, path=str(self.files[name]))]}
                samples = pcm(Path(self.render(f"sfx-{name}", doc)["wavPath"]))
                voice_rms, voice_peak = rms_db(samples, 0.2, 0.9), peak_db(samples, 0.2, 0.9)
                fx_rms = rms_db(samples, 1.2, 1.2 + max(dur, 0.01))
                fx_peak = peak_db(samples, 1.15, 1.6)
                self.assertGreater(voice_rms - fx_rms, 15.0, (name, voice_rms, fx_rms))
                self.assertLess(fx_peak, voice_peak - 6.0, (name, voice_peak, fx_peak))

    def test_measured_master_sets_the_bed(self) -> None:
        # A locked master near -22 LUFS: the bed sits 27 LU under the voice whether the plan document
        # carries the measured loudness, carries only the target, or carries neither.
        master = make_video(self.tmp / "master.mp4", 4.0,
                            audio="aevalsrc='0.11*sin(2*PI*1000*t)*(lt(t,1)+gte(t,2))':s=48000:d=4")
        measured = measure_loudness(master)["integratedLufs"]
        self.assertAlmostEqual(measured, -22.0, delta=1.5)
        music = edit("m", "music", 0.0, path=str(self.music), fadeInSec=0, fadeOutSec=0)
        for label, audio in (("measured", {"targetLufs": -22, "voiceLufs": measured}),
                             ("off target", {"targetLufs": -16}), ("none", {})):
            with self.subTest(audio=label):
                doc = {"source": str(master), "media": "master", "sourceDurationSec": 4.0, "audio": audio,
                       "edits": [music]}
                samples = pcm(Path(self.render(f"master-{label.replace(' ', '-')}", doc)["wavPath"]))
                diff = tone_db(samples, 0.3, 0.9, 1000) - tone_db(samples, 1.2, 1.8, 200)
                self.assertAlmostEqual(diff, 27.0, delta=2.0)

    def test_silent_footage_reports_why(self) -> None:
        for label, audio in (("silent track", "anullsrc=r=48000:cl=mono"), ("no audio", None)):
            with self.subTest(source=label):
                src = self.tmp / f"quiet-{label.replace(' ', '-')}.mp4"
                if audio:
                    make_video(src, 2.0, audio=audio)
                else:
                    ffmpeg(["-f", "lavfi", "-i", "color=c=gray:s=160x90:r=30:d=2", "-c:v", "libx264",
                            "-pix_fmt", "yuv420p", str(src)])
                doc = {"source": str(src), "edits": [edit("m", "music", 0.0, path=str(self.music),
                                                          fadeInSec=0, fadeOutSec=0)]}
                res = self.render(f"silent-{label.replace(' ', '-')}", doc, target_lufs=-16.0)
                loud = res["loudness"]
                if loud["integratedLufs"] is None:
                    self.assertIn("silent", loud["unavailableReason"])
                    self.assertTrue(loud["passed"])
                # With no voice to measure, the bed sits 27 LU under the target, not at -60 dB.
                bed = measure_loudness(res["outputPath"])["integratedLufs"]
                self.assertAlmostEqual(bed, -16.0 - 27.0 if loud["integratedLufs"] is None else -16.0, delta=3.0)

    def test_silent_track_without_music_is_null_with_reason(self) -> None:
        src = make_video(self.tmp / "hush-src.mp4", 1.5, audio="anullsrc=r=48000:cl=mono")
        loud = self.render("hush", {"source": str(src), "edits": []}, target_lufs=-16.0)["loudness"]
        self.assertIsNone(loud["integratedLufs"])
        self.assertIn("silent", loud["unavailableReason"])
        self.assertTrue(loud["passed"])

    def test_short_final_is_null_with_reason(self) -> None:
        src = make_video(self.tmp / "blip-src.mp4", 0.2, audio="sine=f=440:r=48000:d=0.2")
        loud = self.render("blip", {"source": str(src), "edits": []}, target_lufs=-16.0)["loudness"]
        self.assertIsNone(loud["integratedLufs"])
        self.assertIn("too short", loud["unavailableReason"])
        self.assertFalse(loud["passed"])


if __name__ == "__main__":
    unittest.main()
