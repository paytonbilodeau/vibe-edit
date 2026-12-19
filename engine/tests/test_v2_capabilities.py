"""Comprehensive verification tests for Vibe Edit v2 engine capabilities on real FFmpeg media."""

from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
os.environ.setdefault("VIBE_EDIT_TRANSCRIBER", "none")

from engine import (audio_master, audio_tools, color_grade, cut_engine, inspect_media,  # noqa: E402
                    motion_render, setup_tools, sounddet, video_ops)
from engine.common import ffmpeg, probe  # noqa: E402

HAVE_FFMPEG = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))


@unittest.skipUnless(HAVE_FFMPEG, "FFmpeg not installed")
class V2CapabilitiesTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.tmp = Path(tempfile.mkdtemp(prefix="vibe-v2-test-"))
        # Primary talking clip: two speech pulses (0.4..1.4s, 2.2..3.4s) + quiet room tone
        cls.clip_a = cls.tmp / "clip_a.mp4"
        ffmpeg([
            "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=4.0",
            "-f", "lavfi", "-i",
            "aevalsrc='0.24*(sin(2*PI*200*t)+0.4*sin(2*PI*400*t))*(between(t,0.4,1.4)+between(t,2.2,3.4))+"
            "0.001*sin(2*PI*90*t)':s=48000:d=4.0",
            "-map", "0:v", "-map", "1:a", "-c:v", "libx264", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "192k", "-shortest", str(cls.clip_a),
        ])
        # Secondary warmer/brighter clip shifted by +0.5s in audio for sync & color matching tests
        cls.clip_b = cls.tmp / "clip_b.mp4"
        ffmpeg([
            "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=4.0",
            "-f", "lavfi", "-i",
            "aevalsrc='0.24*(sin(2*PI*200*t)+0.4*sin(2*PI*400*t))*(between(t,0.9,1.9)+between(t,2.7,3.9))+"
            "0.001*sin(2*PI*90*t)':s=48000:d=4.0",
            "-vf", "eq=brightness=0.12:saturation=1.25",
            "-map", "0:v", "-map", "1:a", "-c:v", "libx264", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "192k", "-shortest", str(cls.clip_b),
        ])
        # Rhythmic music track (120 BPM pulses every 0.5s)
        cls.music = cls.tmp / "music.wav"
        ffmpeg([
            "-f", "lavfi", "-i",
            "aevalsrc='0.35*sin(2*PI*110*t)*exp(-12*mod(t,0.5))':s=48000:d=4.0",
            "-c:a", "pcm_s16le", "-ac", "1", str(cls.music),
        ])

    @classmethod
    def tearDownClass(cls) -> None:
        shutil.rmtree(cls.tmp, ignore_errors=True)

    # ---- Pillar 1: Articulation safety & Best-take selection

    def test_tight_protects_stop_consonant_release_burst(self) -> None:
        # Simulate word ending with a 40 ms silent stop closure followed by a 25 ms /t/ release burst at -36 dBFS
        win = 0.005
        n = int(3.0 / win)
        full_db = [-68.0] * n
        hf_db = [-80.0] * n
        # Word vowel body [0.50..0.90]
        for i in range(int(0.50 / win), int(0.90 / win)):
            full_db[i] = -18.0
        # Silent stop closure [0.90..0.94] -> stays at -68 dBFS
        # Consonant /t/ release burst [0.94..0.97] with high HF content
        for i in range(int(0.94 / win), int(0.97 / win)):
            full_db[i] = -36.0
            hf_db[i] = -37.5
        levels = sounddet.analyze_levels(full_db, win)
        kept, fixed, _ = cut_engine.check_edges([[0.50, 0.91]], full_db, hf_db, win, levels["soundLineDbfs"], 3.0)
        self.assertGreaterEqual(fixed, 1)
        self.assertGreaterEqual(kept[0][1], 0.97, "Tight boundary check must extend past /t/ stop release burst")

    def test_multi_take_picks_best_take_and_preserves_rhetorical_anaphora(self) -> None:
        def w(word: str, s: float, e: float, conf: float = 0.95) -> dict:
            return {"word": word, "start": s, "end": e, "confidence": conf}

        words = [
            # Take 1: aborted false start with filler
            w("Today", 0.2, 0.45), w("we", 0.48, 0.6), w("are", 0.62, 0.72), w("um", 0.80, 0.98),
            # Take 2: stuttered mid-sentence retake
            w("Today", 1.6, 1.85), w("we", 1.88, 2.0), w("are", 2.02, 2.12), w("gonna", 2.15, 2.38, 0.6),
            # Take 3: clean, complete final take
            w("Today", 3.1, 3.35), w("we", 3.38, 3.5), w("are", 3.52, 3.62), w("building", 3.65, 4.0),
            w("Vibe", 4.05, 4.3), w("Edit.", 4.35, 4.7),
            # Deliberate rhetorical anaphora (two long complete sentences with distinct endings -> MUST BOTH STAY!)
            w("We", 5.5, 5.65), w("built", 5.68, 5.9), w("the", 5.92, 6.02), w("audio", 6.05, 6.3),
            w("engine", 6.32, 6.6), w("for", 6.62, 6.75), w("crystal", 6.78, 7.05), w("clear", 7.08, 7.3),
            w("speech.", 7.32, 7.65),
            w("We", 8.3, 8.45), w("built", 8.48, 8.7), w("the", 8.72, 8.82), w("color", 8.85, 9.1),
            w("pipeline", 9.12, 9.45), w("for", 9.48, 9.6), w("true", 9.62, 9.85), w("camera", 9.88, 10.15),
            w("math.", 10.18, 10.5),
        ]
        win, dur = 0.005, 11.0
        n = int(dur / win)
        full_db = [-68.0] * n
        for x in words:
            for i in range(int(x["start"] / win), int(x["end"] / win)):
                full_db[i] = -18.0
        levels = sounddet.analyze_levels(full_db, win)
        res = cut_engine.plan(levels, full_db, [-85.0] * n, words, dur, 30.0, "tight", cut_engine.DEFAULT_MARKERS)

        self.assertEqual(len(res["takeGroups"]), 1)
        tg = res["takeGroups"][0]
        self.assertEqual(tg["selectedTake"], 3)
        self.assertEqual(len(tg["takes"]), 3)
        kept_text = " ".join(r.get("text", "") for r in res["cutRanges"] if r["kept"])
        self.assertIn("building Vibe Edit.", kept_text)
        self.assertNotIn("gonna", kept_text)
        # Both anaphora sentences must remain kept!
        self.assertIn("crystal clear speech.", kept_text)
        self.assertIn("true camera math.", kept_text)

    def test_join_audit_and_repeat_check(self) -> None:
        cut = cut_engine.first_cut(self.clip_a, self.tmp / "audit_cut", "balanced", do_render=False)
        audit = cut_engine.audit_joins(self.clip_a, cut["cutRanges"], cut["words"])
        self.assertGreaterEqual(audit["joinsTotal"], 1)
        self.assertIn("|", audit["joins"][0]["outStrip"])
        self.assertLessEqual(len(audit["ranked"]), 10)
        self.assertEqual([r["score"] for r in audit["ranked"]], sorted((r["score"] for r in audit["ranked"]), reverse=True))

        # Two kept ranges that touch remove nothing: never a problem, whatever the level there.
        kept = [r for r in cut["cutRanges"] if r["kept"]][0]
        mid = round((kept["srcStart"] + kept["srcEnd"]) / 2, 3)
        split = [{**kept, "id": "x1", "srcEnd": mid}, {**kept, "id": "x2", "srcStart": mid}]
        quiet = cut_engine.audit_joins(self.clip_a, split, [{"word": "\u200b", "start": mid - 0.1, "end": mid + 0.1}])
        self.assertTrue(quiet["joins"][0]["continuous"])
        self.assertEqual(quiet["flaggedCount"], 0)

        # Joins inside a word are named by the word; empty words are ignored.
        words = [{"word": "hello", "start": 0.5, "end": 0.9}, {"word": "", "start": 1.0, "end": 1.0},
                 {"word": "world", "start": 1.2, "end": 1.6}]
        a = 0.7
        inside = [{"id": "y1", "srcStart": 0.0, "srcEnd": a, "kept": True, "recStart": 0.0, "duration": a},
                  {"id": "y2", "srcStart": a + 0.3, "srcEnd": a + 1.0, "kept": True, "recStart": a, "duration": 0.7}]
        flagged = cut_engine.audit_joins(self.clip_a, inside, words)
        issues = flagged["joins"][0]["issues"]
        self.assertTrue(any('cuts off the end of "hello"' in i for i in issues), flagged["joins"][0])
        self.assertFalse(any('""' in i for i in issues), issues)
        self.assertEqual(flagged["ranked"][0]["outputSec"], flagged["joins"][0]["outputSec"])
        rep = cut_engine.check_repeats(cut["cutRanges"], cut["words"])
        self.assertIn("passed", rep)

    # ---- Pillar 2: Audio mastering profiles, sync, music ducking, beats, loudness

    def test_podcast_and_broadcast_profiles_and_audio_tools(self) -> None:
        for mic in ("podcast", "broadcast"):
            out = self.tmp / f"master_{mic}.mp4"
            res = audio_master.master(self.clip_a, out, mic)
            self.assertTrue(res["passed"], res)

        sync = audio_tools.sync_audio(self.clip_a, self.clip_b)
        self.assertTrue(sync["synced"], sync)
        self.assertAlmostEqual(sync["offsetSec"], -0.5, delta=0.08)

        ducked = audio_tools.duck_music(self.clip_a, self.music, self.tmp / "ducked.mp4")
        self.assertTrue(Path(ducked["outputPath"]).exists())
        self.assertGreaterEqual(len(ducked["dips"]), 1)

        beats = audio_tools.detect_beats(self.music)
        self.assertGreaterEqual(beats["beatCount"], 4)
        self.assertAlmostEqual(beats["bpm"], 120.0, delta=8.0)

        loud = audio_tools.analyze_loudness(self.clip_a)
        self.assertIn("loudestMoment", loud)
        self.assertIn("snrDb", loud)

        clip_wav = audio_tools.extract_audio_clip(self.clip_a, 0.3, 1.5, self.tmp / "audition.wav")
        self.assertTrue(Path(clip_wav["outputPath"]).exists())

    # ---- Pillar 3: Camera Log math, .cube LUT compilation, scopes & color matching

    def test_camera_log_lut_scopes_and_shot_matching(self) -> None:
        # Compile a S-Log3 + warm editorial Look .cube LUT
        lut_path = color_grade.compile_look_lut(
            color_grade.LOOK_PRESETS["warm_editorial"], self.tmp / "warm_slog3.cube",
            name="Warm S-Log3", from_log="slog3", size=17,
        )
        text = lut_path.read_text()
        self.assertIn("LUT_3D_SIZE 17", text)
        self.assertIn("slog3", text)

        # Apply preset grade
        graded = color_grade.grade(self.clip_a, self.tmp / "warm.mp4", "custom", preset="warm_editorial")
        self.assertEqual(graded["preset"], "warm_editorial")
        self.assertTrue(Path(graded["outputPath"]).exists())

        # Scopes & skin analysis
        analysis = color_grade.analyze_color(self.clip_a, at_sec=1.0, include_scopes=True, include_skin=True)
        self.assertIn("scopes", analysis)
        self.assertEqual(len(analysis["scopes"]["waveform"]), 16)
        self.assertEqual(len(analysis["scopes"]["paradeRGB"]), 3)
        self.assertIn("skin", analysis)

        # Color match clip_a -> brighter clip_b
        matched = color_grade.match_color(self.clip_a, self.clip_b, at_sec=1.0, ref_at_sec=1.0,
                                          out_lut=self.tmp / "match.cube")
        self.assertLessEqual(matched["errorAfter"], matched["errorBefore"])
        self.assertTrue(Path(matched["lutPath"]).exists())

    # ---- Pillar 4: Inspection, Video Ops, EDL & Creative Stack

    def test_short_audio_probes(self) -> None:
        tone = self.tmp / "hum.wav"
        ffmpeg(["-f", "lavfi", "-i", "sine=f=60:r=48000:d=10", str(tone)])
        self.assertEqual(audio_master.detect_mains_hum(tone, self.tmp), 60)
        self.assertAlmostEqual(probe(self.tmp / "hum_probe.wav")["durationSec"], 6, places=2)
        quiet = inspect_media.sound_picture(self.clip_a, 1.8, self.tmp / "quiet.jpg", window_sec=0.5, count=2)
        loud = inspect_media.sound_picture(self.clip_a, 2.8, self.tmp / "loud.jpg", window_sec=0.5, count=2)
        self.assertGreater(loud["windowPeakDbfs"] - quiet["windowPeakDbfs"], 30)

    def test_inspection_and_video_ops(self) -> None:
        sheet = inspect_media.contact_sheet(self.clip_a, self.tmp / "sheet.jpg", count=4, mode="uniform")
        self.assertTrue(Path(sheet["outputPath"]).exists())
        self.assertEqual(len(sheet["timestamps"]), 4)

        frame = inspect_media.extract_frame(self.clip_a, 1.0, self.tmp / "crop.jpg", crop=(10, 10, 90, 90))
        self.assertTrue(Path(frame["outputPath"]).exists())

        sp = inspect_media.sound_picture(self.clip_a, 1.4, self.tmp / "sp.jpg", window_sec=1.2, count=4)
        self.assertIn("|", sp["audioStripDbfs"])

        faces = inspect_media.detect_faces(self.clip_a, 1.0)
        self.assertIn("recommendedAnchor", faces)

        # A time past the end gives the last frame and says so, instead of failing on a missing file.
        late = inspect_media.extract_frame(self.clip_a, 999.0, self.tmp / "late.jpg")
        self.assertTrue(Path(late["outputPath"]).exists())
        self.assertIn("past the end", late["note"])
        self.assertIn("past the end", inspect_media.detect_faces(self.clip_a, 999.0)["note"])

        # A wide frame reports where a 9:16 crop sits; a tall frame does not need one.
        win = inspect_media.vertical_window(1920, 1080, 0.9)
        self.assertAlmostEqual(win["w"], 0.3164, places=3)
        self.assertAlmostEqual(win["x"] + win["w"], 1.0, places=3)
        self.assertIsNone(inspect_media.vertical_window(1080, 1920, 0.5))

        sync_chk = inspect_media.check_lip_sync(self.clip_a)
        self.assertTrue(sync_chk["inSync"])

        # Reframe + punch-in to 9:16
        pi = video_ops.reframe_punch_in(self.clip_a, self.tmp / "vert.mp4", aspect="9:16", zoom=1.12, auto_face=False)
        pinfo = probe(pi["outputPath"])
        self.assertGreater(pinfo["height"], pinfo["width"])

        # PiP composite
        pip = video_ops.compose_pip(self.clip_a, self.clip_b, self.tmp / "pip.mp4", layout="corner_br")
        self.assertTrue(Path(pip["outputPath"]).exists())

        # Transition
        tr = video_ops.apply_transition(self.clip_a, self.clip_b, self.tmp / "tr.mp4", kind="dissolve", duration_sec=0.4)
        self.assertGreater(tr["outputDurationSec"], 6.0)

        # Speed ramp
        sr = video_ops.speed_ramp(self.clip_a, self.tmp / "fast.mp4", start_sec=1.0, end_sec=3.0, speed=4.0)
        self.assertLess(sr["outputDurationSec"], 3.0)

        # Split edit (J-cut)
        se = video_ops.split_edit(self.clip_a, self.clip_b, self.tmp / "jcut.mp4", mode="j_cut", offset_sec=0.4)
        self.assertTrue(Path(se["outputPath"]).exists())

        # An L-cut can join a reframed portrait video and a landscape camera.
        joined = self.tmp / "lcut.mp4"
        video_ops.split_edit(Path(pi["outputPath"]), self.clip_b, joined, mode="l_cut", offset_sec=0.4)
        self.assertEqual(probe(joined)["raw"]["streams"][0]["sample_aspect_ratio"], "1:1")

        # Multi-cam switch
        mc = video_ops.multicam_switch([self.clip_a, self.clip_b], self.tmp / "mcam.mp4", switch_min_sec=1.5)
        self.assertGreaterEqual(len(mc["switches"]), 1)

        # Clips extractor
        cl = video_ops.extract_clips(self.clip_a, self.tmp / "clips", count=2, min_sec=1.0, max_sec=2.0, aspect="9:16")
        self.assertEqual(cl["count"], 2)

        # EDL export
        cut = cut_engine.first_cut(self.clip_a, self.tmp / "edl_cut", "balanced", do_render=False)
        edl = motion_render.export_edl(cut, self.clip_a, self.tmp / "cut.edl")
        self.assertIn("TITLE:", Path(edl["outputPath"]).read_text())

    def test_creative_stack_tools_and_scaffolds(self) -> None:
        tools = setup_tools.check_all()
        ids = {t["id"] for t in tools}
        for needed in ("remotion", "hyperframes", "threejs", "blender", "playwright", "ffmpeg", "python3",
                       "faster-whisper", "silero-vad", "opencv", "pillow", "yt-dlp", "resolve"):
            self.assertIn(needed, ids)
        for tpl in ("html", "threejs", "blender", "hyperframes", "remotion"):
            res = setup_tools.scaffold_starter(tpl, self.tmp / f"scaffold_{tpl}")
            self.assertTrue(res["ok"], res)
            self.assertTrue(Path(res["files"][0]).exists())


if __name__ == "__main__":
    unittest.main()
