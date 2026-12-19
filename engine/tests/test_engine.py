"""Engine tests with real FFmpeg on synthetic media. Run: python3 -m unittest discover -s engine/tests -v"""

from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
os.environ.setdefault("VIBE_EDIT_TRANSCRIBER", "none")  # tests never download Whisper models

from engine import audio_master, color_grade, cut_engine, motion_render, qa_checks, setup_tools, sounddet  # noqa: E402
from engine.common import EngineError, ffmpeg, measure_loudness, probe  # noqa: E402

HAVE_FFMPEG = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))

# phrases: harmonic "voice" tones; a brown-noise breath between phrase 1 and 2; a fricative after phrase 3
PHRASES = [(0.5, 1.5), (2.3, 3.3), (4.2, 5.2)]
BREATH = (1.75, 2.05)
FRICATIVE = (5.2, 5.32)
DURATION = 6.5


def _gate(spans: list[tuple[float, float]]) -> str:
    return "+".join(f"between(t,{a},{b})" for a, b in spans)


def make_media(path: Path, with_video: bool = True) -> Path:
    voice = (f"aevalsrc='0.22*(sin(2*PI*180*t)+0.5*sin(2*PI*360*t)+0.3*sin(2*PI*540*t)+0.2*sin(2*PI*1200*t))"
             f"*({_gate(PHRASES)})':s=48000:d={DURATION}")
    graph = (f"{voice}[v];"
             f"anoisesrc=c=brown:a=0.08:r=48000:d={DURATION},lowpass=f=1500,"
             f"volume=volume=0:enable='not(between(t,{BREATH[0]},{BREATH[1]}))'[b];"
             f"anoisesrc=c=white:a=0.3:r=48000:d={DURATION},highpass=f=6000,highpass=f=6000,"
             f"volume=volume=0:enable='not(between(t,{FRICATIVE[0]},{FRICATIVE[1]}))'[f];"
             f"anoisesrc=c=white:a=0.0015:r=48000:d={DURATION}[n];"
             f"[v][b][f][n]amix=inputs=4:normalize=0[a]")
    args = ["-filter_complex", graph]
    if with_video:
        args = ["-f", "lavfi", "-i", f"testsrc2=s=320x240:r=30:d={DURATION}"] + args + \
               ["-map", "0:v", "-map", "[a]", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "256k",
                "-shortest", str(path)]
    else:
        args += ["-map", "[a]", "-c:a", "pcm_s16le", "-ac", "1", str(path)]
    ffmpeg(args)
    return path


@unittest.skipUnless(HAVE_FFMPEG, "FFmpeg not installed")
class EngineTestBase(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.tmp = Path(tempfile.mkdtemp(prefix="vibe-engine-test-"))
        cls.mp4 = make_media(cls.tmp / "synthetic.mp4")
        cls.wav = make_media(cls.tmp / "synthetic.wav", with_video=False)

    @classmethod
    def tearDownClass(cls) -> None:
        shutil.rmtree(cls.tmp, ignore_errors=True)


class SoundDetTests(EngineTestBase):
    def test_room_tone_and_sound_line(self) -> None:
        res, dbs = sounddet.detect_wav(self.wav)
        self.assertLess(res["roomToneP99Dbfs"], -50)
        self.assertAlmostEqual(res["soundLineDbfs"], res["roomToneP99Dbfs"] + 16.3, places=1)
        self.assertEqual(res["windowSec"], 0.005)
        self.assertAlmostEqual(len(dbs) * 0.005, DURATION, delta=0.02)

    def test_onsets_ends_and_quiet_runs(self) -> None:
        res = sounddet.detect(self.wav)
        for a, _b in PHRASES:
            self.assertTrue(any(abs(o - a) < 0.03 for o in res["onsets"]), f"missing onset near {a}")
        self.assertTrue(any(abs(e - FRICATIVE[1]) < 0.03 for e in res["ends"]), "fricative tail must extend the sound")
        self.assertTrue(any(q["duration"] > 0.8 for q in res["quietRuns"]))

    def test_numpy_and_pure_python_agree(self) -> None:
        raw, sr = sounddet.read_wav_int16(self.wav)
        raw = raw[: sr * 2]  # first second only, keeps the pure path quick
        pure = sounddet.window_db(raw, sr, use_numpy=False)
        if sounddet._np is None:
            self.skipTest("numpy not installed")
        fast = sounddet.window_db(raw, sr, use_numpy=True)
        self.assertEqual(len(pure), len(fast))
        self.assertLess(max(abs(a - b) for a, b in zip(pure, fast)), 0.01)

    def test_accepts_video_input(self) -> None:
        self.assertGreaterEqual(len(sounddet.detect(self.mp4)["sounds"]), 3)

    def test_footage_without_pauses_keeps_soft_phrases(self) -> None:
        # Syllables at -18 dBFS with short dips, then a soft phrase at -38, and no pause anywhere.
        syllables = ([-18.0] * 16 + [-40.0] * 4) * 100
        soft = ([-38.0] * 16 + [-48.0] * 4) * 10
        dbs = syllables[:1000] + soft + syllables[1000:]
        res = sounddet.analyze_levels(dbs, 0.005)
        self.assertTrue(res["noPauses"])
        self.assertLess(res["soundLineDbfs"], -40)
        soft_start, soft_end = 1000 * 0.005, (1000 + len(soft)) * 0.005
        covered = sum(min(x["end"], soft_end) - max(x["start"], soft_start)
                      for x in res["sounds"] if x["end"] > soft_start and x["start"] < soft_end)
        self.assertGreater(covered, 0.9 * (soft_end - soft_start))

        # The same speech with real pauses keeps the room-tone line.
        paused = syllables[:1000] + [-65.0] * 100 + soft + [-65.0] * 100 + syllables[1000:]
        res = sounddet.analyze_levels(paused, 0.005)
        self.assertFalse(res["noPauses"])
        self.assertAlmostEqual(res["soundLineDbfs"], res["roomToneP99Dbfs"] + 16.3, places=1)

    def test_quiet_recordings_are_raised_before_detection(self) -> None:
        quiet = self.tmp / "quiet.wav"
        ffmpeg(["-i", str(self.wav), "-af", "volume=-24dB", "-c:a", "pcm_s16le", str(quiet)])
        loud_full, _ = cut_engine.extract_analysis(self.wav, self._dir("an_loud"))
        quiet_full, quiet_hf = cut_engine.extract_analysis(quiet, self._dir("an_quiet"))
        self.assertEqual(cut_engine.analysis_gain_db(loud_full), 0.0)

        def p85(path: Path) -> float:
            raw, sr = sounddet.read_wav_int16(path)
            return sounddet.percentile(sounddet.window_db(raw, sr), 85)

        self.assertAlmostEqual(p85(quiet_full), cut_engine.ANALYSIS_SPEECH_DBFS, delta=1.0)
        self.assertTrue(quiet_hf.exists())
        loud_cut = cut_engine.first_cut(self.wav, self._dir("cut_loud"), "balanced", do_render=False)
        quiet_cut = cut_engine.first_cut(quiet, self._dir("cut_quiet"), "balanced", do_render=False)
        kept = lambda res: [(round(r["srcStart"], 2), round(r["srcEnd"], 2)) for r in res["cutRanges"] if r["kept"]]
        self.assertEqual(len(kept(loud_cut)), len(kept(quiet_cut)))
        for a, b in zip(kept(loud_cut), kept(quiet_cut)):
            self.assertAlmostEqual(a[0], b[0], delta=0.03)
            self.assertAlmostEqual(a[1], b[1], delta=0.03)

    def _dir(self, name: str) -> Path:
        d = self.tmp / name
        d.mkdir(exist_ok=True)
        return d


class CutEngineTests(EngineTestBase):
    def test_levels_tight_removes_breath_conservative_keeps_it(self) -> None:
        tight = cut_engine.first_cut(self.mp4, self.tmp / "tight", "tight", do_render=False)
        cons = cut_engine.first_cut(self.mp4, self.tmp / "cons", "conservative", do_render=False)
        mid_breath = sum(BREATH) / 2

        def kept_at(ranges, t):
            return next(r for r in ranges if r["srcStart"] <= t < r["srcEnd"])["kept"]

        self.assertFalse(kept_at(tight["cutRanges"], mid_breath))
        self.assertTrue(any(r["reason"] == "breath" and not r["kept"] for r in tight["cutRanges"]))
        self.assertTrue(kept_at(cons["cutRanges"], mid_breath))
        self.assertGreaterEqual(tight["joinMetrics"]["breathsFlagged"], 1)
        tight_kept = sum(r["duration"] for r in tight["cutRanges"] if r["kept"])
        cons_kept = sum(r["duration"] for r in cons["cutRanges"] if r["kept"])
        self.assertLess(tight_kept, cons_kept)
        for a, b in PHRASES:  # speech is never cut at any level
            for res in (tight, cons):
                self.assertTrue(kept_at(res["cutRanges"], (a + b) / 2))

    def test_ranges_cover_source_and_record_times(self) -> None:
        res = cut_engine.first_cut(self.mp4, self.tmp / "bal", "balanced", do_render=False)
        ranges = res["cutRanges"]
        self.assertAlmostEqual(ranges[0]["srcStart"], 0.0)
        for a, b in zip(ranges, ranges[1:]):
            self.assertAlmostEqual(a["srcEnd"], b["srcStart"], places=5)
        rec = 0.0
        for r in ranges:
            self.assertAlmostEqual(r["recStart"], rec, places=5)
            rec += r["duration"] if r["kept"] else 0
        for span in res["removedSpans"]:
            self.assertGreater(span["removedSec"], 0)
        for r in ranges:
            if r["kept"]:  # frame grid
                self.assertAlmostEqual(r["srcStart"] * 30, round(r["srcStart"] * 30), places=3)

    def test_fricative_tail_is_never_clipped(self) -> None:
        res = cut_engine.first_cut(self.mp4, self.tmp / "tight2", "tight", do_render=False)
        last = [r for r in res["cutRanges"] if r["kept"]][-1]
        self.assertGreaterEqual(last["srcEnd"], FRICATIVE[1] - 0.006)
        self.assertEqual(res["joinMetrics"]["tailContactsToFix"], 0)

    def test_boundary_check_pushes_edge_out_of_fricative(self) -> None:
        raw, sr = sounddet.read_wav_int16(self.wav)
        full_db = sounddet.window_db(raw, sr)
        hp = ffmpeg(["-i", str(self.wav), "-af", "highpass=f=5000,highpass=f=5000", "-c:a", "pcm_s16le",
                     str(self.tmp / "hf.wav")])
        self.assertEqual(hp.returncode, 0)
        hf_db = sounddet.window_db(sounddet.read_wav_int16(self.tmp / "hf.wav")[0], sr)
        line = sounddet.analyze_levels(full_db, 0.005)["soundLineDbfs"]
        kept, fixed, residual = cut_engine.check_edges([[4.0, 5.26]], full_db, hf_db, 0.005, line, DURATION)
        self.assertGreaterEqual(fixed, 1)
        self.assertEqual(residual, 0)
        self.assertGreaterEqual(kept[0][1], FRICATIVE[1] - 0.006)

    def test_spoken_markers_and_commands(self) -> None:
        def w(word, s, e):
            return {"word": word, "start": s, "end": e}
        words = [w("Hello", 0.2, 0.5), w("there.", 0.55, 0.9), w("This", 1.5, 1.7), w("is", 1.75, 1.85),
                 w("wrong", 1.9, 2.2), w("cut", 2.4, 2.6), w("cut", 2.65, 2.85), w("This", 3.5, 3.7),
                 w("is", 3.75, 3.85), w("right.", 3.9, 4.3), w("command", 4.8, 5.2), w("zoom", 5.25, 5.5),
                 w("in", 5.55, 5.65), w("here", 5.7, 5.9), w("command", 6.0, 6.4), w("Done.", 7.0, 7.4),
                 w("full", 8.0, 8.2), w("stop", 8.25, 8.45), w("restart", 8.5, 8.9), w("Done.", 9.5, 9.9)]
        markers = [*cut_engine.DEFAULT_MARKERS, "command"]
        spans = cut_engine.find_markers(words, markers)
        reasons = [(s["reason"], round(s["start"], 2)) for s in spans]
        self.assertIn(("mistake", 1.5), reasons)
        self.assertIn(("retake", 2.4), reasons)
        self.assertIn(("command", 4.8), reasons)
        self.assertIn(("mistake", 7.0), reasons)  # the take before "full stop restart"
        self.assertIn(("retake", 8.0), reasons)
        cmd = next(s for s in spans if s["reason"] == "command")
        self.assertEqual(cmd["instruction"], "zoom in here")
        # plan with synthetic levels: loud where words are, quiet elsewhere
        win, dur = 0.005, 10.5
        n = int(dur / win)
        full_db = [-70.0] * n
        for x in words:
            for i in range(int(x["start"] / win), int(x["end"] / win)):
                full_db[i] = -18.0
        levels = sounddet.analyze_levels(full_db, win)
        res = cut_engine.plan(levels, full_db, [-90.0] * n, words, dur, 30.0, "balanced", markers)
        ranges = res["cutRanges"]

        def at(t):
            return next(r for r in ranges if r["srcStart"] <= t < r["srcEnd"])
        self.assertFalse(at(2.0)["kept"])
        self.assertEqual(at(2.0)["reason"], "mistake")
        self.assertEqual(at(2.5)["reason"], "retake")
        self.assertEqual(at(5.4)["reason"], "command")
        self.assertEqual(at(5.4)["commandInstruction"], "zoom in here")
        self.assertTrue(at(3.7)["kept"])
        self.assertTrue(at(9.7)["kept"])
        self.assertEqual(at(3.7)["text"], "This is right.")

    def test_single_pass_render_keeps_sync(self) -> None:
        res = cut_engine.first_cut(self.mp4, self.tmp / "render", "tight")
        out = Path(res["outputPath"])
        self.assertTrue(out.exists())
        self.assertTrue((self.tmp / "render" / "cut_result.json").exists())
        info = probe(out)
        kept = sum(r["duration"] for r in res["cutRanges"] if r["kept"])
        self.assertAlmostEqual(info["videoDuration"], kept, delta=0.04)
        self.assertLess(abs(info["audioDuration"] - info["videoDuration"]), 0.05)
        self.assertLess(info["durationSec"], DURATION - 1.0)
        self.assertTrue(Path(res["outputWavPath"]).exists())

    def test_render_from_edited_ranges(self) -> None:
        res = cut_engine.first_cut(self.mp4, self.tmp / "edit", "tight", do_render=False)
        ranges = res["cutRanges"]
        for r in ranges:
            if r["reason"] == "breath":
                r["kept"] = True  # "put it back"
        path = self.tmp / "edit" / "ranges.json"
        path.write_text(json.dumps({"cutRanges": ranges}))
        again = cut_engine.render_ranges(self.mp4, path, self.tmp / "edit_out")
        kept = sum(r["duration"] for r in again["cutRanges"] if r["kept"])
        self.assertAlmostEqual(probe(again["outputPath"])["videoDuration"], kept, delta=0.04)

    def test_one_frame_is_kept_and_a_sliver_is_dropped(self) -> None:
        frame = round(1.0 / 30.0, 6)
        kept, dropped = cut_engine.drop_subframe_keeps(
            [{"srcStart": 0.0, "srcEnd": frame, "kept": True, "reason": "speech"}], 30.0)
        self.assertEqual(dropped, 0)
        self.assertTrue(kept[0]["kept"])
        sliver, n = cut_engine.drop_subframe_keeps(
            [{"srcStart": 1.0, "srcEnd": 1.001, "kept": True, "reason": "speech"}], 30.0)
        self.assertEqual(n, 1)
        self.assertFalse(sliver[0]["kept"])
        self.assertEqual(sliver[0]["reason"], "silence")

    def test_render_drops_subframe_sliver(self) -> None:
        # a sliver on its own is dropped; one that touches kept ranges plays straight through with them
        ranges = [
            {"id": "a", "srcStart": 0.0, "srcEnd": 1.0, "kept": True, "reason": "speech"},
            {"id": "b", "srcStart": 1.0, "srcEnd": 1.001, "kept": True, "reason": "speech"},
            {"id": "c", "srcStart": 1.001, "srcEnd": 1.5, "kept": True, "reason": "speech"},
            {"id": "d", "srcStart": 1.5, "srcEnd": 1.6, "kept": False, "reason": "silence"},
            {"id": "e", "srcStart": 1.6, "srcEnd": 1.601, "kept": True, "reason": "speech"},
            {"id": "f", "srcStart": 1.601, "srcEnd": 1.7, "kept": False, "reason": "silence"},
            {"id": "g", "srcStart": 1.7, "srcEnd": 2.2, "kept": True, "reason": "speech"},
        ]
        path = self.tmp / "sliver_ranges.json"
        path.write_text(json.dumps({"cutRanges": ranges}))
        res = cut_engine.render_ranges(self.mp4, path, self.tmp / "sliver_out")
        by_id = {r["id"]: r for r in res["cutRanges"]}
        self.assertTrue(by_id["b"]["kept"])
        self.assertFalse(by_id["e"]["kept"])
        self.assertEqual(res["droppedShortKeeps"], 1)
        info = probe(res["outputPath"])
        self.assertGreater(info["durationSec"], 1.85)
        self.assertLess(abs(info["audioDuration"] - info["videoDuration"]), 0.05)


class AudioMasterTests(EngineTestBase):
    def _check(self, mic: str) -> dict:
        out = self.tmp / f"master_{mic}.mp4"
        res = audio_master.master(self.mp4, out, mic)
        m = measure_loudness(out)
        info = probe(out)
        self.assertAlmostEqual(m["integratedLufs"], -16.0, delta=1.0)
        self.assertLessEqual(m["truePeakDbtp"], -1.0)
        self.assertEqual(info["channels"], 1)
        self.assertEqual(info["sampleRate"], 48000)
        self.assertTrue(info["hasVideo"], "video must be muxed back")
        self.assertTrue(res["passed"])
        return res

    def test_master_track_reuses_measured_encode(self) -> None:
        track = self.tmp / "track.m4a"
        with patch.object(audio_master, "measure_loudness", wraps=measure_loudness) as meter:
            result = audio_master.master(self.mp4, track, "off")
        self.assertNotIn(track, [call.args[0] for call in meter.call_args_list])
        out = self.tmp / "joined.mp4"
        audio_master.mux_master(self.mp4, track, out)
        self.assertEqual(result["integratedLufs"], measure_loudness(out)["integratedLufs"])
        self.assertEqual(probe(out)["videoDuration"], probe(self.mp4)["videoDuration"])

    def test_profiles_hit_minus_16_lufs(self) -> None:
        for mic in ("no_mic", "wireless", "dynamic", "shotgun", "off"):
            with self.subTest(mic=mic):
                res = self._check(mic)
                self.assertEqual(res["profile"], mic)

    def test_no_loudnorm_output_stage(self) -> None:
        for mic in audio_master.PROFILES:
            self.assertNotIn("loudnorm", audio_master.eq_chain(mic))
        self.assertIn("alimiter=limit=-2dB", audio_master.LIMITER)

    def test_hpf_before_denoise_and_snr_metrics(self) -> None:
        out = self.tmp / "master_hpf_check.m4a"
        res = audio_master.master(self.wav, out, "shotgun")
        self.assertTrue(res["hpfBeforeDenoise"])
        self.assertIn("highpass=f=70", res["chain"])
        self.assertIn("postNoiseFloorDbfs", res)
        self.assertIn("snrDb", res)
        self.assertGreater(res["snrDb"], 15.0)
        # Quiet recording (e.g. -38 LUFS pre-headroom -> natural -32 LUFS -> 16 dB boost) gets extra NR headroom
        self.assertGreater(audio_master.adaptive_nr("shotgun", -38.0, -16.0), audio_master.PROFILES["shotgun"]["nr"])
        self.assertEqual(audio_master.adaptive_nr("shotgun", -22.0, -16.0), audio_master.PROFILES["shotgun"]["nr"])
        # Measured pre-leveling noise + hiss projections
        self.assertIn("hissFloorDbfs", res)
        self.assertIn("postHissFloorDbfs", res)
        self.assertIn("projectedNoiseFloorDbfs", res)
        self.assertIn("projectedHissFloorDbfs", res)

    def test_measured_denoise_projection_and_bypass(self) -> None:
        # Quiet studio dynamic mic that still clears both targets after +8 dB gain -> bypass
        clean = audio_master.compute_measured_denoise(
            "dynamic",
            {"roomToneDbfs": -72.0, "hissDbfs": -76.0, "speechDbfs": -24.0},
            pre_lufs=-24.0,
            target=-16.0,
        )
        self.assertTrue(clean["bypass"])
        self.assertEqual(clean["nrDb"], 0)
        # Quiet, hissy recording needing +18 dB gain projects hiss to -48 dBFS -> requires strong NR capped safely
        hissy = audio_master.compute_measured_denoise(
            "shotgun",
            {"roomToneDbfs": -62.0, "hissDbfs": -66.0, "speechDbfs": -30.0},
            pre_lufs=-34.0,
            target=-16.0,
        )
        self.assertFalse(hissy["bypass"])
        self.assertGreaterEqual(hissy["nrDb"], 15)
        self.assertLessEqual(hissy["nrDb"], 20)
        self.assertLess(hissy["noiseFloorDbfs"], -30.0)

    def test_audio_only_output(self) -> None:
        out = self.tmp / "master.m4a"
        res = audio_master.master(self.wav, out, "wireless")
        self.assertFalse(probe(out)["hasVideo"])
        self.assertAlmostEqual(res["integratedLufs"], -16.0, delta=1.0)


class ColorGradeTests(EngineTestBase):
    def test_detect_log_from_tags(self) -> None:
        tagged = self.tmp / "dlog.mp4"
        ffmpeg(["-i", str(self.mp4), "-c", "copy", "-metadata", "comment=DJI D-Log M", str(tagged)])
        self.assertEqual(color_grade.detect_log(probe(tagged)), "D-Log")
        self.assertIsNone(color_grade.detect_log(probe(self.mp4)))
        self.assertIn("curves", color_grade.build_filter("off", "D-Log", None))

    def test_tiers_preserve_size_and_rate(self) -> None:
        for level in ("off", "light", "normal", "heavy"):
            with self.subTest(level=level):
                out = self.tmp / f"grade_{level}.mp4"
                res = color_grade.grade(self.mp4, out, level)
                self.assertEqual((res["width"], res["height"]), (320, 240))
                self.assertAlmostEqual(res["fps"], 30.0, places=2)
                if level == "light":
                    self.assertLess(abs(res["meanLumaDelta"]), 4.0)

    def test_lut_inside_quoted_drive_path(self) -> None:
        self.assertEqual(color_grade.filter_path(Path(r"D:\Looks\Film.cube")), r"'D\:/Looks/Film.cube'")
        folder = self.tmp / ("D:" if os.name != "nt" else "Looks") / "editor's [A,B]"
        folder.mkdir(parents=True)
        cube = folder / "test.cube"
        lines = ["LUT_3D_SIZE 2"] + [f"{r} {g} {b}" for b in (0, 1) for g in (0, 1) for r in (0, 1)]
        cube.write_text("\n".join(lines) + "\n")
        result = color_grade.grade(self.mp4, folder / "output.mp4", "heavy", str(cube))
        self.assertEqual(result["width"], 320)

    def test_heavy_with_cube_lut(self) -> None:
        cube = self.tmp / "id.cube"
        lines = ["LUT_3D_SIZE 2"] + [f"{r} {g} {b}" for b in (0, 1) for g in (0, 1) for r in (0, 1)]
        cube.write_text("\n".join(lines) + "\n")
        res = color_grade.grade(self.mp4, self.tmp / "lut.mp4", "heavy", str(cube))
        self.assertEqual(res["lutPath"], str(cube))
        self.assertIn("staged-lut.cube", res["filter"])
        self.assertNotIn("id.cube", res["filter"])

    def test_lut_is_refused_unless_heavy(self) -> None:
        cube = self.tmp / "id.cube"
        cube.write_text("LUT_3D_SIZE 2\n0 0 0\n")
        with self.assertRaises(EngineError) as ctx:
            color_grade.grade(self.mp4, self.tmp / "ignored.mp4", "light", str(cube))
        self.assertIn("--lut", str(ctx.exception))
        self.assertIn("--level heavy", str(ctx.exception))
        weird = self.tmp / "o'hara.cube"
        weird.write_text("LUT_3D_SIZE 2\n" + "\n".join(f"{r} {g} {b}" for b in (0, 1) for g in (0, 1) for r in (0, 1)) + "\n")
        res = color_grade.grade(self.mp4, self.tmp / "quoted.mp4", "heavy", str(weird))
        self.assertNotIn("o'hara", res["filter"])
        self.assertIn("lut3d=file=", res["filter"])
        with self.assertRaises(EngineError):
            color_grade.grade(self.mp4, self.tmp / "missing.mp4", "heavy", str(self.tmp / "nope.cube"))
        bogus = self.tmp / "notes.cube"
        bogus.write_text("this is not a lut\n")
        with self.assertRaises(EngineError):
            color_grade.grade(self.mp4, self.tmp / "bogus.mp4", "heavy", str(bogus))

    def test_hlg_tonemaps_to_rec709(self) -> None:
        src = self.tmp / "hlg.mp4"
        ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=160x120:r=30:d=0.3",
                "-vf", "setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc",
                "-c:v", "libx264", "-pix_fmt", "yuv420p",
                "-color_primaries", "bt2020", "-color_trc", "arib-std-b67", "-colorspace", "bt2020nc",
                str(src)])
        self.assertEqual(color_grade.detect_hdr(probe(src)), "HLG")
        self.assertIsNone(color_grade.detect_hdr(probe(self.mp4)))
        res = color_grade.grade(src, self.tmp / "hlg709.mp4", "light")
        self.assertEqual(res["detectedHdr"], "HLG")
        self.assertTrue(res["hdrApplied"])
        self.assertIn("tonemap", res["filter"])
        self.assertNotIn("0.10/0.03", res["filter"])
        self.assertEqual(probe(res["outputPath"])["colorTransfer"], "bt709")


class QATests(EngineTestBase):
    def test_flash_frame_and_short_shot(self) -> None:
        flash = self.tmp / "flash.mp4"
        ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=320x240:r=30:d=2", "-f", "lavfi", "-i", "color=black:s=320x240:r=30:d=0.1",
                "-f", "lavfi", "-i", "testsrc2=s=320x240:r=30:d=2", "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0",
                "-c:v", "libx264", "-pix_fmt", "yuv420p", str(flash)])
        rep = qa_checks.run_qa(flash, check_loudness=False)
        self.assertFalse(rep["passed"])
        self.assertTrue(any("black flash" in f["reason"] for f in rep["flashFrames"]))

    def test_blank_first_frame(self) -> None:
        blank = self.tmp / "blank.mp4"
        ffmpeg(["-f", "lavfi", "-i", "color=black:s=320x240:r=30:d=0.5", "-f", "lavfi", "-i", "testsrc2=s=320x240:r=30:d=1",
                "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(blank)])
        rep = qa_checks.run_qa(blank, check_loudness=False)
        self.assertEqual(len(rep["blankFirstFrames"]), 1)

    def test_mastered_file_passes(self) -> None:
        out = self.tmp / "qa_master.mp4"
        audio_master.master(self.mp4, out, "shotgun")
        rep = qa_checks.run_qa(out, mic="shotgun")
        self.assertLessEqual(rep["lipSyncMaxDriftFrames"], 1.0)
        self.assertEqual(rep["flashFrames"], [])
        self.assertTrue(rep["passed"], rep)

    def test_flat_picture_fails_unless_the_source_was_flat(self) -> None:
        flat = self.tmp / "flat.mp4"
        ffmpeg(["-f", "lavfi", "-i", "color=black:s=320x240:r=30:d=1", "-f", "lavfi", "-i", "sine=f=300:d=1",
                "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(flat)])
        rep = qa_checks.run_qa(flat, check_loudness=False)
        self.assertFalse(rep["passed"])
        self.assertTrue(any("black for the whole video" in b for b in rep["blank"]), rep["blank"])
        self.assertIn(rep["blank"][0], rep["failures"])
        self.assertEqual(qa_checks.blank_problems(flat, source=flat), [])

    def test_moving_picture_is_not_blank(self) -> None:
        self.assertEqual(qa_checks.blank_problems(self.mp4), [])

    def test_silent_audio_fails_when_sound_is_expected(self) -> None:
        quiet = self.tmp / "quiet.mp4"
        ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=320x240:r=30:d=1", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono",
                "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-t", "1", str(quiet)])
        problems = qa_checks.blank_problems(quiet)
        self.assertTrue(any("silent" in p for p in problems), problems)
        self.assertEqual(qa_checks.blank_problems(quiet, expect_audio=False), [])
        self.assertEqual(qa_checks.blank_problems(quiet, source=quiet), [])

    def test_transparent_plate_fails_and_visible_plate_passes(self) -> None:
        clear = self.tmp / "clear.mov"
        ffmpeg(["-f", "lavfi", "-i", "color=white@0.0:s=160x90:r=30:d=0.5,format=yuva444p10le",
                "-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuva444p10le", str(clear)])
        problems = qa_checks.blank_problems(clear, expect_audio=False)
        self.assertTrue(any("fully transparent" in p for p in problems), problems)
        shown = self.tmp / "shown.mov"
        ffmpeg(["-f", "lavfi", "-i", "color=white@0.0:s=160x90:r=30:d=0.5,format=yuva444p10le,"
                "drawbox=x=40:y=20:w=60:h=40:color=white@1.0:t=fill:replace=1",
                "-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuva444p10le", str(shown)])
        self.assertEqual(qa_checks.blank_problems(shown, expect_audio=False), [])

    def test_safe_zone(self) -> None:
        boxes = [{"id": "ok", "x": 0.2, "y": 0.3, "w": 0.6, "h": 0.1},
                 {"id": "low", "x": 0.1, "y": 0.85, "w": 0.6, "h": 0.1}]
        bad = qa_checks.safe_zone_violations(boxes, 1080, 1920)
        self.assertEqual(len(bad), 1)
        self.assertIn("low", bad[0])
        self.assertEqual(qa_checks.safe_zone_violations(boxes, 1920, 1080), [])


class MotionRenderTests(EngineTestBase):
    def test_software_slices_keep_order_and_sync(self) -> None:
        doc = {"width": 320, "height": 180, "fps": 30, "base": str(self.mp4),
               "scenes": [{"id": "second", "start": 3, "end": 4}, {"id": "first", "start": 1, "end": 2}]}
        with patch.dict(os.environ, VIBE_NO_HW="1"), patch.object(motion_render.os, "cpu_count", return_value=4):
            result = motion_render.render(doc, self.tmp / "ordered.mp4")
        self.assertEqual([s["sceneId"] for s in result["slices"]], [None, "first", None, "second", None])
        info = probe(result["outputPath"])
        self.assertAlmostEqual(info["videoDuration"], DURATION, delta=1/30)
        self.assertLess(abs(info["audioDuration"] - info["videoDuration"]), 1/30)

    def test_hybrid_slices_over_one_audio_stem(self) -> None:
        doc = {"width": 180, "height": 320, "fps": 30, "base": str(self.mp4),
               "scenes": [{"id": "b1", "start": 1.0, "end": 2.0, "engine": "canvas", "text": "3x", "subtext": "faster"},
                          {"id": "b2", "start": 3.0, "end": 3.5, "engine": "remotion"}]}
        res = motion_render.render(doc, self.tmp / "motion.mp4")
        info = probe(res["outputPath"])
        self.assertEqual((info["width"], info["height"]), (180, 320))
        self.assertAlmostEqual(info["videoDuration"], DURATION, delta=0.05)
        self.assertLess(abs(info["audioDuration"] - info["videoDuration"]), 0.05)
        kinds = [s["kind"] for s in res["slices"]]
        self.assertEqual(kinds, ["a_roll", "graphic", "a_roll", "graphic", "a_roll"])
        self.assertEqual(sum(s["frames"] for s in res["slices"]), round(DURATION * 30))

    def test_exports(self) -> None:
        cut = cut_engine.first_cut(self.mp4, self.tmp / "exp", "balanced", do_render=False)
        kept = [r for r in cut["cutRanges"] if r["kept"]]
        cut["words"] = [{"word": "Hello", "start": kept[0]["srcStart"] + 0.1, "end": kept[0]["srcStart"] + 0.4},
                        {"word": "world.", "start": kept[0]["srcStart"] + 0.45, "end": kept[0]["srcStart"] + 0.8}]
        fx = motion_render.export_fcpxml(cut, self.mp4, self.tmp / "cut.fcpxml",
                                         cutaways=[{"path": str(self.mp4), "start": 0.2, "end": 0.6}])
        self.assertTrue(fx["verification"]["ok"], fx["verification"])
        self.assertIn('srcEnable="video"', (self.tmp / "cut.fcpxml").read_text())
        ot = motion_render.export_otio(cut, self.mp4, self.tmp / "cut.otio")
        doc = json.loads((self.tmp / "cut.otio").read_text())
        self.assertEqual(doc["OTIO_SCHEMA"], "Timeline.1")
        self.assertEqual(ot["clips"], len(kept))
        srt = motion_render.export_srt(cut, self.tmp / "cut.srt", 30.0)
        text = (self.tmp / "cut.srt").read_text()
        self.assertEqual(srt["cues"], 1)
        self.assertIn("Hello world.", text)
        start = text.splitlines()[1].split(" --> ")[0]
        ms = int(start[-3:]) + 1000 * int(start[6:8])
        self.assertLess(abs(ms / 1000 * 30 - round(ms / 1000 * 30)), 0.04)  # on a frame boundary
        plates = motion_render.export_alpha_plates({"width": 160, "height": 90, "fps": 30, "scenes": [
            {"id": "p1", "start": 0, "end": 0.5, "text": "Hi"}]}, self.tmp / "plates")
        pinfo = probe(plates["plates"][0]["path"])
        self.assertEqual(pinfo["videoCodec"], "prores")
        self.assertTrue(pinfo["pixFmt"].startswith("yuva444"))


class SetupToolsTests(unittest.TestCase):
    def test_check_shape(self) -> None:
        tools = setup_tools.check_all()
        ids = {t["id"] for t in tools}
        for needed in ("ffmpeg", "ffprobe", "python3", "node", "faster-whisper", "deep-filter", "hyperframes",
                       "remotion", "earshot", "chromium"):
            self.assertIn(needed, ids)
        keys = {"id", "name", "installed", "version", "path", "required", "installHint", "license", "status"}
        for t in tools:
            self.assertLessEqual(keys, set(t))
        py = next(t for t in tools if t["id"] == "python3")
        self.assertTrue(py["installed"])
        if HAVE_FFMPEG:
            self.assertTrue(next(t for t in tools if t["id"] == "ffmpeg")["installed"])
        self.assertIn("license", next(t for t in tools if t["id"] == "remotion")["license"].lower())

    def test_install_is_dry_run_safe(self) -> None:
        res = setup_tools.install("whisper", dry_run=True)
        self.assertTrue(res["ok"])
        self.assertTrue(all("sudo" not in c for cmd in res["commands"] for c in cmd))
        manual = setup_tools.install("deep-filter", dry_run=True)
        self.assertTrue(manual.get("manual"))
        self.assertFalse(setup_tools.install("not-a-tool")["ok"])


if __name__ == "__main__":
    unittest.main()
