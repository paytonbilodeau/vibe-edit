"""Edit plan renderer tests on generated media. Run: python3 -m unittest engine.tests.test_plan -v"""

from __future__ import annotations

import json
import math
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
from fractions import Fraction
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from engine import compose  # noqa: E402
from engine.common import EngineError, encoders, ffmpeg, probe  # noqa: E402

HAVE_FFMPEG = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))
W, H, FPS = 320, 180, 30


def edit(eid: str, kind: str, src_start: float, src_end: float | None = None, status: str = "kept",
         **params: object) -> dict:
    e = {"id": eid, "kind": kind, "status": status, "label": eid, "srcStart": src_start, "params": params,
         "createdBy": "user", "createdAt": "2026-01-01T00:00:00Z", "updatedAt": "2026-01-01T00:00:00Z"}
    if src_end is not None:
        e["srcEnd"] = src_end
    return e


def cuts(*spans: tuple[float, float, bool]) -> list[dict]:
    return [{"id": f"r{i}", "srcStart": a, "srcEnd": b, "kept": k, "recStart": 0.0} for i, (a, b, k) in enumerate(spans)]


def make_video(path: Path, dur: float, luma: str = "16", audio: str | None = None, fps: str = str(FPS),
               square: bool = False) -> Path:
    """Gray picture whose luma follows an expression of T, plus an optional lavfi audio source."""
    vf = f"color=c=black:s={W}x{H}:r={fps}:d={dur},format=gray,geq=lum='{luma}',format=yuv420p"
    if square:
        vf += f",drawbox=x={W // 2 - 20}:y={H // 2 - 20}:w=40:h=40:color=white:t=fill"
    args = ["-f", "lavfi", "-i", vf]
    args += ["-f", "lavfi", "-i", audio or f"sine=f=440:r=48000:d={dur}"]
    args += ["-map", "0:v", "-map", "1:a", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
             "-b:a", "192k", "-t", f"{dur}", str(path)]
    ffmpeg(args)
    return path


def frame(path: Path, n: int, fmt: str = "gray") -> tuple[bytes, int, int]:
    info = probe(path)
    w, h = int(info["width"]), int(info["height"])
    out = subprocess.run(["ffmpeg", "-v", "error", "-i", str(path), "-vf", f"select=eq(n\\,{n})", "-frames:v", "1",
                          "-fps_mode", "passthrough", "-f", "rawvideo", "-pix_fmt", fmt, "-"],
                         capture_output=True, check=True).stdout
    return out, w, h


def mean_luma(path: Path, n: int) -> float:
    data, _, _ = frame(path, n)
    return sum(data) / max(1, len(data))


def white_run(path: Path, n: int, row: int) -> tuple[int, float]:
    """Width and center of the bright run on one row."""
    data, w, _ = frame(path, n)
    line = data[row * w:(row + 1) * w]
    xs = [x for x, v in enumerate(line) if v > 128]
    if not xs:
        return 0, -1.0
    return xs[-1] - xs[0] + 1, (xs[0] + xs[-1]) / 2.0


def pcm(path: Path) -> list[int]:
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", str(path), "-ac", "1", "-ar", "48000", "-f", "s16le", "-"],
                         capture_output=True, check=True).stdout
    return list(struct.unpack(f"<{len(raw) // 2}h", raw))


def tone_db(samples: list[int], start: float, end: float, freq: float, sr: int = 48000) -> float:
    """Level of one frequency in a window (Goertzel), in dB."""
    seg = samples[int(start * sr):int(end * sr)]
    k = 2.0 * math.cos(2.0 * math.pi * freq / sr)
    s1 = s2 = 0.0
    for x in seg:
        s1, s2 = x + k * s1 - s2, s1
    power = s1 * s1 + s2 * s2 - k * s1 * s2
    return 10.0 * math.log10(max(power, 1e-9) / max(1, len(seg)) ** 2)


def rms_db(samples: list[int], start: float, end: float, sr: int = 48000) -> float:
    seg = samples[int(start * sr):int(end * sr)]
    mean = sum(x * x for x in seg) / max(1, len(seg))
    return 10.0 * math.log10(max(mean, 1e-9) / 32768.0 ** 2)


class TimelineMathTests(unittest.TestCase):
    """Pure timeline arithmetic, no media."""

    def tl(self, edits: list[dict], kept: list[tuple[float, float]], fps: int = 30) -> compose.Timeline:
        return compose.build_timeline({}, edits, Fraction(fps), kept)

    def test_transition_total_and_join_position(self) -> None:
        tl = self.tl([edit("x", "transition", 2.0, type="dissolve", durationSec=0.5)], [(0, 2), (3, 5)])
        self.assertEqual(tl.total, 105)
        self.assertEqual(tl.joins[0].frames, 15)
        self.assertEqual(tl.pieces[1].out0, 45)

    def test_transition_needs_a_join_and_room(self) -> None:
        far = self.tl([edit("x", "transition", 1.0)], [(0, 2), (3, 5)])
        self.assertEqual(far.skipped[0]["reason"], "No cut join near this time.")
        seamless = self.tl([edit("x", "transition", 2.0)], [(0, 4)])
        self.assertTrue(seamless.skipped)
        clamp = self.tl([edit("x", "transition", 2.0, durationSec=3.0)], [(0, 2), (3, 5)])
        self.assertEqual(clamp.joins[0].frames, 27)  # 0.45 of the 60-frame neighbours
        self.assertTrue(clamp.notes)
        twice = self.tl([edit("x", "transition", 2.0), edit("y", "transition", 2.1)], [(0, 2), (3, 5)])
        self.assertIn("already", twice.skipped[0]["reason"])

    def test_move_and_copy(self) -> None:
        moved = self.tl([edit("m", "move", 2.0, 3.0)], [(0, 3)])
        self.assertEqual([(p.src0, p.src1) for p in moved.pieces], [(2.0, 3.0), (0, 2.0)])
        self.assertEqual(moved.total, 90)
        before = self.tl([edit("m", "move", 4.0, 5.0, to="before", toSrc=1.0)], [(0, 5)])
        self.assertEqual([(p.src0, p.src1) for p in before.pieces], [(0, 1.0), (4.0, 5.0), (1.0, 4.0)])
        copied = self.tl([edit("m", "move", 2.0, 3.0, mode="copy")], [(0, 3)])
        self.assertEqual(copied.total, 120)
        self.assertEqual(copied.locate(2.5)[0], 2.5 + 1.0)  # the original still plays after the copy
        inside = self.tl([edit("m", "move", 1.0, 2.0, to="before", toSrc=1.5)], [(0, 3)])
        self.assertTrue(inside.skipped)

    def test_speed_changes_duration_and_mapping(self) -> None:
        tl = self.tl([edit("s", "speed", 1.0, 3.0, speed=2.0)], [(0, 4)])
        self.assertEqual(tl.total, 90)
        self.assertAlmostEqual(tl.locate(3.5)[0], 2.5)
        self.assertAlmostEqual(tl.locate(2.0)[0], 1.5)

    def test_locate_through_cuts(self) -> None:
        tl = self.tl([], [(0, 1), (2, 4)])
        self.assertEqual(tl.locate(2.5), (1.5, False))
        self.assertEqual(tl.locate(1.5), (1.0, True))  # snapped past removed material
        self.assertEqual(tl.span(0.5, 2.5), [(0.5, 1.5)])

    def test_easing_and_caption_map_share_the_same_clock(self) -> None:
        edits = [edit("a", "speed", 0, 1.5, speed=2, rampSec=0.5),
                 edit("b", "speed", 1.5, 2.5, speed=0.5, rampSec=1),
                 edit("c", "speed", 2.5, 4, speed=2, rampSec=0.5)]
        tl = compose.build_timeline({}, edits, Fraction(60000, 1001), [(0, 5)])
        self.assertEqual(tl.total, round(4.5 * tl.fps))
        self.assertEqual(tl.pieces[1].ramp, 0.5)
        for p in tl.pieces:
            for i in range(21):
                t = i / 20 * (p.src1 - p.src0)
                self.assertAlmostEqual(p.source_elapsed(p.elapsed(t)), t)
        for src, out in [(0.25, 0.2265625), (1.5, 1), (2, 1.75), (2.5, 2.5), (4, 3.5)]:
            self.assertAlmostEqual(tl.locate(src)[0], out, delta=1 / tl.fps)
        words = tl.words([{"word": "there", "start": 2, "end": 2.25}])
        self.assertAlmostEqual(words[0]["start"], 1.75, delta=1 / tl.fps)

    def test_split_refuses_missing_handles_or_conflicting_joins(self) -> None:
        j = edit("j", "transition", 2, type="j_cut", offsetSec=0.5)
        self.assertIn("unused source audio", self.tl([j], [(0, 2), (2.2, 4)]).skipped[0]["reason"])
        kept = [(0, 2), (3, 5)]
        self.assertIn("locked master", compose.build_timeline(
            {"media": "master"}, [j], Fraction(30), kept).skipped[0]["reason"])
        self.assertIn("already", self.tl([j, edit("x", "transition", 2)], kept).skipped[0]["reason"])
        self.assertIn("one frame", self.tl([j], [(1.5, 2), (3, 5)]).skipped[0]["reason"])

    def test_caption_cues_respect_limits(self) -> None:
        words = [{"word": w, "start": i * 0.3, "end": i * 0.3 + 0.25} for i, w in enumerate(
            "the quick brown fox jumps over the lazy dog again and again".split())]
        cues = compose.build_cues(words, max_chars=12, max_lines=2)
        for cue in cues:
            self.assertLessEqual(len(cue["lines"]), 2)
            self.assertTrue(all(len(line) <= 12 for line in cue["lines"]))
        self.assertEqual(sum(len(c["words"]) for c in cues), len(words))


@unittest.skipUnless(HAVE_FFMPEG, "FFmpeg not installed")
class ComposeRenderTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.tmp = Path(tempfile.mkdtemp(prefix="vibe-plan-test-"))
        cls.cache = cls.tmp / "cache"
        # Black until 2.5 s, white after: transitions show up as a luma ramp.
        cls.steps = make_video(cls.tmp / "steps.mp4", 6.0, luma="if(lt(T,2.5),16,235)")
        # Three bands: black, gray, white, one second each.
        cls.bands = make_video(cls.tmp / "bands.mp4", 3.0, luma="if(lt(T,1),16,if(lt(T,2),128,235))")
        cls.square = make_video(cls.tmp / "square.mp4", 4.0, square=True)
        cls.black = make_video(cls.tmp / "black.mp4", 4.0)
        speech = "aevalsrc='0.3*sin(2*PI*1000*t)*(between(t,0.5,1.5)+between(t,3,4))':s=48000:d=5"
        cls.talk = make_video(cls.tmp / "talk.mp4", 5.0, audio=speech)
        cls.red = cls.tmp / "red.mp4"
        ffmpeg(["-f", "lavfi", "-i", "color=c=red:s=160x90:r=30:d=3", "-c:v", "libx264", "-pix_fmt", "yuv420p",
                str(cls.red)])
        cls.music = cls.tmp / "music.wav"
        ffmpeg(["-f", "lavfi", "-i", "sine=f=200:r=48000:d=12", "-c:a", "pcm_s16le", str(cls.music)])

    @classmethod
    def tearDownClass(cls) -> None:
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def render(self, name: str, doc: dict, **kw: object) -> dict:
        out = self.tmp / f"{name}.mp4"
        wav = self.tmp / f"{name}.wav"
        res = compose.render_plan(doc, out, wav=wav, cache=self.cache, quiet=True, **kw)  # type: ignore[arg-type]
        self.assertTrue(out.is_file())
        self.assert_in_sync(res)
        return res

    def assert_in_sync(self, res: dict) -> None:
        """Video, AAC audio and the WAV mix all match the frame count within one frame."""
        fps = res["fps"]
        expected = res["frames"] / fps
        self.assertAlmostEqual(res["videoDurationSec"], expected, delta=1.0 / fps)
        self.assertAlmostEqual(res["audioDurationSec"], expected, delta=1.0 / fps)
        if res.get("wavPath"):
            self.assertAlmostEqual(float(probe(res["wavPath"])["durationSec"]), expected, delta=1.0 / fps)

    def test_zoom_keyframes_change_the_picture(self) -> None:
        doc = {"source": str(self.square), "edits": [edit(
            "z", "zoom", 1.0, 3.0, anchor={"x": 0.5, "y": 0.5},
            keyframes=[{"at": 0, "scale": 1.0}, {"at": 1.0, "scale": 2.0}, {"at": 2.0, "scale": 2.0}])]}
        res = self.render("zoom", doc)
        self.assertIn("z", res["rendered"])
        out = Path(res["outputPath"])
        before, _ = white_run(out, 15, H // 2)
        mid, _ = white_run(out, 45, H // 2)
        full, center = white_run(out, 70, H // 2)
        after, _ = white_run(out, 100, H // 2)
        self.assertAlmostEqual(before, 40, delta=3)
        self.assertAlmostEqual(mid, 60, delta=4)  # eased halfway between 1x and 2x
        self.assertAlmostEqual(full, 80, delta=4)
        self.assertAlmostEqual(center, W / 2, delta=3)  # the anchor stays put
        self.assertAlmostEqual(after, 40, delta=3)

    def test_still_overlay_holds_until_the_last_frame(self) -> None:
        still = self.tmp / "red.png"
        ffmpeg(["-i", str(self.red), "-frames:v", "1", str(still)])
        doc = {"source": str(self.black), "edits": [
            edit("o", "overlay", 1, 2, path=str(still), mode="pip", position="corner_tl",
                 scale=0.25, radius=0.1, margin=0, fadeSec=0)]}
        calls: list[tuple[list[str], str]] = []
        real = compose.ffmpeg

        def record(args: list[str], **kw: object) -> object:
            flag = next((f for f in ("-/filter_complex", "-filter_complex_script") if f in args), None)
            calls.append((list(args), Path(args[args.index(flag) + 1]).read_text() if flag else ""))
            return real(args, **kw)

        with patch.object(compose, "ffmpeg", record):
            out = Path(self.render("still", doc)["outputPath"])
        # The still path: one decoded frame (no -loop), held by tpad to the end of its window.
        args, graph = next((a, g) for a, g in calls if str(still) in a and g)
        at = args.index(str(still))
        inputs = [i for i, a in enumerate(args[:at]) if a == "-i"]
        options = args[inputs[-2] + 2 if len(inputs) > 1 else 0:at - 1]
        self.assertEqual(args[at - 1], "-i")
        self.assertEqual(options[:1], ["-framerate"], args)
        self.assertNotIn("-loop", options)
        chain = next(c for c in graph.split(";\n") if c.startswith(f"[{len(inputs) - 1}:v:0]"))
        self.assertIn("tpad=stop_mode=clone:stop=", chain)
        for n in (29, 30, 59, 60):
            data, width, _ = frame(out, n, "rgb24")
            self.assertEqual(data[(width * 10 + 10) * 3] > 160, 30 <= n < 60, n)

    def test_animated_image_overlays_play_and_hold(self) -> None:
        # Two frames, red then blue, a quarter second each, looping: the overlay alternates for its window.
        two = "color=c=red:s=64x64:r=4:d=0.5,drawbox=color=blue:t=fill:enable='eq(n,1)'"
        clips = {"loop.gif": ["-loop", "0"], "once.gif": ["-loop", "-1"]}
        if "libwebp_anim" in encoders():
            clips["loop.webp"] = ["-c:v", "libwebp_anim", "-lossless", "1", "-loop", "0"]
        for name, args in clips.items():
            with self.subTest(name=name):
                anim = self.tmp / name
                ffmpeg(["-f", "lavfi", "-i", two, *args, str(anim)])
                if probe(anim)["raw"]["format"]["format_name"] not in compose.ANIMATED_FORMATS:
                    self.skipTest("this FFmpeg reads animated WebP as a still image")
                doc = {"source": str(self.black), "edits": [
                    edit("o", "overlay", 1, 2, path=str(anim), mode="pip", position="corner_tl",
                         scale=0.25, margin=0, fadeSec=0)]}
                res = self.render("anim_" + name.replace(".", "_"), doc)
                self.assertIn("o", res["rendered"])
                self.assertEqual(res["skipped"], [])
                out = Path(res["outputPath"])
                seen = set()
                for n in (29, 31, 38, 45, 52, 58, 60):
                    data, width, _ = frame(out, n, "rgb24")
                    r, g, b = data[(width * 10 + 10) * 3:(width * 10 + 10) * 3 + 3]
                    colour = "red" if r > 160 and b < 90 else "blue" if b > 160 and r < 90 else "none"
                    if 30 <= n < 60:
                        seen.add(colour)
                    else:
                        self.assertEqual(colour, "none", n)
                    if n == 58 and name.startswith("once"):
                        self.assertEqual(colour, "blue")  # played once, then holds its last frame
                self.assertEqual(seen, {"red", "blue"})

    def test_animated_webp_without_its_demuxer_is_skipped_not_looped(self) -> None:
        if "libwebp_anim" not in encoders():
            self.skipTest("this FFmpeg cannot write animated WebP")
        anim = self.tmp / "older.webp"
        ffmpeg(["-f", "lavfi", "-i", "color=c=red:s=64x64:r=4:d=0.5,drawbox=color=blue:t=fill:enable='eq(n,1)'",
                "-c:v", "libwebp_anim", "-loop", "0", str(anim)])
        still = self.tmp / "still.webp"
        ffmpeg(["-f", "lavfi", "-i", "color=c=red:s=64x64:r=4:d=0.5", "-frames:v", "1", str(still)])
        self.assertTrue(compose._animated_webp(anim))
        self.assertFalse(compose._animated_webp(still))
        self.assertFalse(compose._animated_webp(self.red))
        # FFmpeg before 8 opens every WebP as a still image and loops an animated one forever.
        with patch.object(compose, "_asset_dims", return_value=(64, 64, False, 0.0, "webp_pipe")):
            res = self.render("older_webp", {"source": str(self.black), "edits": [
                edit("o", "overlay", 1, 2, path=str(anim), mode="pip", position="corner_tl", scale=0.25)]})
        self.assertEqual([s["id"] for s in res["skipped"]], ["o"])
        self.assertIn("animated WebP", res["skipped"][0]["reason"])

    def test_overlay_lands_at_output_time_after_cuts(self) -> None:
        doc = {"source": str(self.black), "cutRanges": cuts((0, 1, True), (1, 2, False), (2, 4, True)),
               "edits": [edit("o", "overlay", 2.5, 3.5, path=str(self.red), mode="pip", position="corner_tl",
                              scale=0.25, margin=0, fadeSec=0)]}
        res = self.render("overlay", doc)
        self.assertEqual(res["edits"][0]["windows"], [[1.5, 2.5]])
        out = Path(res["outputPath"])

        def red_at(n: int) -> bool:
            data, w, _ = frame(out, n, "rgb24")
            r, g, b = data[(10 * w + 10) * 3:(10 * w + 10) * 3 + 3]
            return r > 160 and g < 90 and b < 90

        self.assertFalse(red_at(43))
        self.assertTrue(red_at(46))
        self.assertTrue(red_at(73))
        self.assertFalse(red_at(76))

    def test_speaker_inset_over_full_frame_broll(self) -> None:
        # The speaker clip has a white square in the middle: the whole frame shrinks into the inset.
        doc = {"source": str(self.square), "mix": {"width": W, "height": H, "platform": "youtube"},
               "edits": [edit("o", "overlay", 1.0, 2.0, path=str(self.red), mode="full", fadeSec=0,
                              speakerInset={"position": "corner_br", "scale": 0.4, "radius": 0})]}
        res = self.render("inset", doc)
        self.assertIn("o", res["rendered"])
        out = Path(res["outputPath"])
        data, w, h = frame(out, 45, "rgb24")
        px = lambda x, y: data[(y * w + x) * 3:(y * w + x) * 3 + 3]
        r, g, b = px(20, 20)
        self.assertTrue(r > 160 and g < 90 and b < 90, "B-roll fills the frame")
        iw, ih = 128, 72  # 40 % of 320 x 180
        x0, y0 = W - round(W * 0.05) - iw, H - round(H * 0.08) - ih
        cx, cy = x0 + iw // 2, y0 + ih // 2
        self.assertGreater(min(px(cx, cy)), 200, "the square sits in the middle of the inset")
        self.assertLess(max(px(x0 + 6, y0 + 6)), 60, "the inset shows the speaker frame, not B-roll")
        self.assertLess(max(px(cx + 16, cy)), 60, "the square is scaled with the frame, not cropped")
        before = frame(out, 15, "rgb24")[0]
        self.assertLess(before[(20 * w + 20) * 3], 60, "no B-roll before the edit")

        # Default corners are rounded: the very corner of the inset shows the B-roll behind it.
        doc["edits"][0]["params"]["speakerInset"] = {"position": "corner_br", "scale": 0.4}
        rounded = Path(self.render("inset_round", doc)["outputPath"])
        data = frame(rounded, 45, "rgb24")[0]
        r, g, b = data[(y0 * w + x0) * 3:(y0 * w + x0) * 3 + 3]
        self.assertTrue(r > 160 and g < 90, "rounded corner lets the B-roll through")
        self.assertLess(max(data[((y0 + 10) * w + x0 + 10) * 3:((y0 + 10) * w + x0 + 10) * 3 + 3]), 60)

    def test_captions_burn_in(self) -> None:
        words = [{"word": w, "start": 0.3 + i * 0.4, "end": 0.6 + i * 0.4} for i, w in enumerate(
            "these words should burn into the picture".split())]
        base = {"source": str(self.black), "words": words}
        # 144 on the 180-tall test frame is 24 pixels (size is pixels of a 1080p frame).
        with_caps = self.render("caps", {**base, "edits": [edit("c", "captions", 0.0, size=144)]})
        without = self.render("nocaps", {**base, "edits": []})
        self.assertGreater(with_caps["captionCues"], 0)

        def bright_bottom(path: Path, n: int) -> int:
            data, w, h = frame(path, n)
            return sum(1 for v in data[int(h * 0.6) * w:] if v > 150)

        self.assertGreater(bright_bottom(Path(with_caps["outputPath"]), 30), 40)
        self.assertEqual(bright_bottom(Path(without["outputPath"]), 30), 0)

    def test_transition_timing_and_duration(self) -> None:
        doc = {"source": str(self.steps), "cutRanges": cuts((0, 2, True), (2, 3, False), (3, 5, True), (5, 6, False)),
               "edits": [edit("x", "transition", 2.0, type="dissolve", durationSec=0.5)]}
        res = self.render("dissolve", doc)
        self.assertEqual(res["frames"], 105)
        self.assertEqual(res["timeline"]["joins"][0]["outSec"], 1.5)
        out = Path(res["outputPath"])
        self.assertLess(mean_luma(out, 40), 40)
        self.assertTrue(80 < mean_luma(out, 52) < 175, mean_luma(out, 52))
        self.assertGreater(mean_luma(out, 66), 200)

    def test_every_transition_type_renders(self) -> None:
        for kind in compose.TRANSITION_KINDS:
            with self.subTest(kind=kind):
                doc = {"source": str(self.steps), "cutRanges": cuts((0, 2, True), (2, 3, False), (3, 5, True)),
                       "edits": [edit("x", "transition", 2.0, type=kind, durationSec=0.3, direction="up")]}
                res = self.render(f"tx_{kind}", doc, preview_height=90)
                self.assertEqual(res["frames"], 111)
                self.assertEqual(res["skipped"], [])

    def test_music_ducks_under_speech_words(self) -> None:
        words = [{"word": "a", "start": 0.5, "end": 1.5}, {"word": "b", "start": 3.0, "end": 4.0}]
        doc = {"source": str(self.talk), "words": words, "edits": [edit(
            "m", "music", 0.0, path=str(self.music), gainDb=-6, duckDb=-14, attackSec=0.1, releaseSec=0.2,
            fadeInSec=0, fadeOutSec=0, duck="words")]}
        res = self.render("duck_words", doc)
        samples = pcm(Path(res["wavPath"]))
        speech = tone_db(samples, 0.8, 1.3, 200)
        gap = tone_db(samples, 2.0, 2.7, 200)
        self.assertAlmostEqual(gap - speech, 14.0, delta=1.5)

    def test_music_ducks_with_sidechain(self) -> None:
        doc = {"source": str(self.talk), "edits": [edit(
            "m", "music", 0.0, path=str(self.music), gainDb=-6, fadeInSec=0, fadeOutSec=0, duck="sidechain")]}
        res = self.render("duck_sc", doc)
        samples = pcm(Path(res["wavPath"]))
        self.assertGreater(tone_db(samples, 2.0, 2.7, 200) - tone_db(samples, 0.9, 1.4, 200), 4.0)

    def test_move_reorders(self) -> None:
        doc = {"source": str(self.bands), "edits": [edit("m", "move", 2.0, 3.0, to="start")]}
        res = self.render("move", doc)
        out = Path(res["outputPath"])
        self.assertEqual(res["frames"], 90)
        self.assertGreater(mean_luma(out, 15), 200)  # the white band now opens
        self.assertLess(mean_luma(out, 45), 40)
        self.assertTrue(100 < mean_luma(out, 75) < 160)

    def test_speed_and_mute(self) -> None:
        doc = {"source": str(self.talk), "edits": [edit("s", "speed", 1.0, 3.0, speed=2.0, audio="mute")]}
        res = self.render("speed", doc)
        self.assertEqual(res["frames"], 120)
        samples = pcm(Path(res["wavPath"]))
        self.assertLess(rms_db(samples, 1.1, 1.9), -60)  # muted fast span
        self.assertGreater(rms_db(samples, 2.2, 2.9), -20)  # speech at source 3.2 to 3.9

    def test_freeze_rejoins_picture_and_keeps_sound_layers_on_time(self) -> None:
        for mode in ("continue", "silence"):
            doc = {"source": str(self.bands), "edits": [
                edit("f", "freeze", 0.5, durationSec=2, audio=mode),
                edit("s", "sfx", 1.5, path=str(self.music), durationSec=0.3, gainDb=-3)]}
            res = self.render(f"hold_{mode}", doc)
            self.assertEqual(res["frames"], 90)
            self.assertEqual(res["edits"][1]["windows"], [[1.5, 1.8]])
            out = Path(res["outputPath"])
            self.assertLess(mean_luma(out, 74), 40)
            self.assertGreater(mean_luma(out, 75), 200)
            a = pcm(Path(res["wavPath"]))
            self.assertEqual(rms_db(a, 1.1, 1.3) < -60, mode == "silence")
            self.assertGreater(tone_db(a, 1.55, 1.75, 200), 50)
            self.assertGreater(tone_db(a, 2.6, 2.9, 440), 50)
        doc["cutRanges"] = cuts((0, 1, True), (1.5, 3, True))
        res = self.render("partial_hold", doc, range_sec=(1.6, 2.1))
        self.assertLess(mean_luma(Path(res["outputPath"]), 5), 40)

    def test_eased_speed_hits_picture_sound_and_sfx_anchors(self) -> None:
        src = make_video(self.tmp / "ramp.mp4", 4, fps="60", luma="if(lt(T,1.5),16,235)",
                         audio="aevalsrc='0.2*sin(2*PI*660*t)*between(t,1.5,2.4)':s=48000:d=4")
        for speed, frames, at in [(2, 165, 1.125), (0.5, 390, 2.25)]:
            doc = {"source": str(src), "edits": [
                edit("r", "speed", 0.5, 3.5, speed=speed, rampSec=0.5, audio="pitch"),
                edit("s", "sfx", 3.75, path=str(self.music), durationSec=0.2, gainDb=-3)]}
            res = self.render(f"ease_{speed}", doc)
            self.assertEqual(res["frames"], frames)
            self.assertAlmostEqual(res["edits"][1]["windows"][0][0], frames / 60 - 0.25, delta=1 / 60)
            out = Path(res["outputPath"])
            self.assertLess(mean_luma(out, round(at * 60) - 2), 40)
            self.assertGreater(mean_luma(out, round(at * 60) + 1), 200)
            a = pcm(Path(res["wavPath"]))
            onset = next(i for i, v in enumerate(a) if abs(v) > 1200) / 48000
            self.assertAlmostEqual(onset, at, delta=1 / 60)
            self.assertGreater(tone_db(a, at + 0.05, at + 0.25, 660), 45)
            self.assertGreater(tone_db(a, frames / 60 - 0.2, frames / 60 - 0.1, 200), 50)

    def test_split_sound_reads_the_gap_once_without_moving_picture(self) -> None:
        src = make_video(self.tmp / "handles.mp4", 6, luma="if(lt(T,3),16,235)",
                         audio="aevalsrc='0.2*sin(2*PI*t*if(lt(t,2),220,if(lt(t,3),440,if(lt(t,4),660,880))))':s=48000:d=6")
        for kind, start, frequency, handle in [("j_cut", 1.5, 660, 3.6), ("l_cut", 2.5, 440, 2.1)]:
            edits = [edit("split", "transition", 2, type=kind, offsetSec=0.5)]
            doc = {"source": str(src), "cutRanges": cuts((0, 2, True), (4, 6, True)), "edits": edits}
            res = self.render(kind, doc)
            self.assertEqual(res["frames"], 120)
            self.assertEqual(res["timeline"]["joins"][0]["audioOutSec"], start)
            self.assertLess(mean_luma(Path(res["outputPath"]), 59), 40)
            self.assertGreater(mean_luma(Path(res["outputPath"]), 60), 200)
            a = pcm(Path(res["wavPath"]))
            t = min(start, 2)
            self.assertGreater(tone_db(a, t + 0.1, t + 0.4, frequency), 50)
            self.assertLess(tone_db(a, t + 0.1, t + 0.4, 220 if kind == "j_cut" else 880), 15)
            self.assertGreater(tone_db(a, 2.6, 2.9, 880), 50)
            tl = compose.build_timeline(doc, edits, Fraction(30), [(0, 2), (4, 6)])
            words = tl.words([{"word": str(n), "start": n, "end": n + 0.2} for n in (1.6, 2.1, 3.6, 4.1)])
            self.assertEqual(len(words), 2)
            self.assertAlmostEqual(next(w["start"] for w in words if w["word"] == str(handle)), t + 0.1)
            partial = self.render(kind + "_part", doc, range_sec=(t, t + 0.5))
            self.assertGreater(tone_db(pcm(Path(partial["wavPath"])), 0.1, 0.4, frequency), 50)
        doc["source"] = str(self.red)  # no audio
        doc["cutRanges"] = cuts((0, 1, True), (2, 3, True))
        self.assertIn("unused source audio", compose.timeline_report(doc)["skipped"][0]["reason"])

    def test_split_panel_placement_and_window(self) -> None:
        for mode, first, second in [("split_lr", (80, 90), (240, 90)), ("split_tb", (160, 45), (160, 135))]:
            doc = {"source": str(self.square), "edits": [
                edit("panels", "overlay", 1, 3, path=str(self.red), mode=mode)]}
            res = self.render(mode, doc)
            out = Path(res["outputPath"])
            data, w, _ = frame(out, 45, "rgb24")
            i, j = ((y * w + x) * 3 for x, y in (first, second))
            self.assertGreater(min(data[i:i + 3]), 200)
            self.assertGreater(data[j], 200)
            self.assertLess(data[j + 1], 30)
            self.assertEqual(white_run(out, 29, H // 2)[0], 40)
            self.assertEqual(white_run(out, 90, H // 2)[0], 40)
            self.assertGreater(tone_db(pcm(Path(res["wavPath"])), 1.1, 1.6, 440), 50)

    def test_ntsc_rate_keeps_sync(self) -> None:
        src = make_video(self.tmp / "ntsc.mp4", 4.0, fps="30000/1001")
        doc = {"source": str(src), "cutRanges": cuts((0, 1.3, True), (1.3, 1.9, False), (1.9, 4.0, True)),
               "edits": [edit("x", "transition", 1.3, durationSec=0.4), edit("s", "speed", 2.5, 3.5, speed=1.5)]}
        res = self.render("ntsc_out", doc)
        self.assertEqual(res["fpsRational"], "30000/1001")

    def test_variable_frame_rate_input(self) -> None:
        vfr = self.tmp / "vfr.mp4"
        ffmpeg(["-i", str(self.steps), "-vf", "select='not(eq(mod(n\\,7)\\,3))'", "-fps_mode", "vfr",
                "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "copy", str(vfr)])
        doc = {"source": str(vfr), "fps": 30, "cutRanges": cuts((0, 2, True), (2, 3, False), (3, 6, True)),
               "edits": [edit("x", "transition", 2.0, durationSec=0.4)]}
        res = self.render("vfr_out", doc)
        self.assertEqual(res["frames"], 138)

    def test_range_preview(self) -> None:
        doc = {"source": str(self.steps), "edits": [edit("t", "title", 1.0, text="Range")]}
        res = self.render("range", doc, range_sec=(1.0, 2.5), preview_height=90)
        self.assertEqual(res["height"], 90)
        self.assertEqual(res["frames"], 45)
        self.assertAlmostEqual(res["videoDurationSec"], 1.5, delta=1 / 30)

    def test_missing_assets_are_skipped_not_fatal(self) -> None:
        doc = {"source": str(self.black), "edits": [
            edit("o", "overlay", 0.5, 1.5, path=str(self.tmp / "gone.mp4")),
            edit("t", "title", 0.5, text="Still here"),
            edit("cut", "title", 9.0, text="After the end")]}
        res = self.render("missing", doc)
        reasons = {s["id"]: s["reason"] for s in res["skipped"]}
        self.assertIn("not found", reasons["o"])
        self.assertIn("removed", reasons["cut"])
        self.assertIn("t", res["rendered"])

    def test_proposed_edits_only_on_request(self) -> None:
        doc = {"source": str(self.black), "edits": [edit("p", "title", 0.5, status="proposed", text="Maybe"),
                                                      edit("r", "title", 0.5, status="rejected", text="No")]}
        self.assertEqual(compose.render_plan(doc, self.tmp / "p0.mp4", cache=self.cache, quiet=True)["rendered"], [])
        res = compose.render_plan(doc, self.tmp / "p1.mp4", cache=self.cache, quiet=True, include_proposed=True)
        self.assertEqual(res["rendered"], ["p"])

    def test_vertical_mix_reframes(self) -> None:
        doc = {"source": str(self.square), "mix": {"width": 180, "height": 320, "reframe": "face"},
               "words": [{"word": "hi", "start": 0.2, "end": 0.6}],
               "edits": [edit("c", "captions", 0.0)]}
        res = self.render("vertical", doc)
        self.assertEqual((res["width"], res["height"]), (180, 320))
        width, center = white_run(Path(res["outputPath"]), 30, 160)
        self.assertAlmostEqual(width, 40 * 320 / 180, delta=4)  # cover crop scales to fill the height
        self.assertAlmostEqual(center, 90, delta=4)

    def test_grade_audio_fx_sfx_graphic_title_together(self) -> None:
        card = self.tmp / "card.png"
        ffmpeg(["-f", "lavfi", "-i", "color=c=blue:s=64x64", "-frames:v", "1", str(card)])
        doc = {"source": str(self.talk), "edits": [
            edit("g", "grade", 0.0, preset=next(iter(__import__("engine.color_grade").color_grade.LOOK_PRESETS))),
            edit("a", "audio_fx", 3.2, 3.8, mute=True),
            edit("s", "sfx", 2.0, path=str(self.music), durationSec=0.3),
            edit("p", "graphic", 1.0, 2.0, path=str(card), mode="pip", position="center", scale=0.2, radius=0.2),
            edit("t", "title", 2.0, text="Card", style="card", durationSec=1.0)]}
        res = self.render("layers", doc)
        self.assertEqual(sorted(res["rendered"]), ["a", "g", "p", "s", "t"])
        samples = pcm(Path(res["wavPath"]))
        self.assertLess(rms_db(samples, 3.3, 3.7), -50)

    def test_master_media_matches_source(self) -> None:
        ranges = cuts((0, 1, True), (1, 2, False), (2, 3, True))
        master = self.tmp / "master.mp4"
        ffmpeg(["-i", str(self.bands), "-filter_complex",
                "[0:v]trim=0:1,setpts=PTS-STARTPTS[a];[0:v]trim=2:3,setpts=PTS-STARTPTS[b];[a][b]concat=n=2:v=1[v];"
                "[0:a]atrim=0:1,asetpts=PTS-STARTPTS[c];[0:a]atrim=2:3,asetpts=PTS-STARTPTS[d];[c][d]concat=n=2:v=0:a=1[o]",
                "-map", "[v]", "-map", "[o]", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", str(master)])
        doc = {"source": str(master), "media": "master", "sourceDurationSec": 3.0, "cutRanges": ranges,
               "edits": [edit("t", "title", 2.2, text="Late")]}
        res = self.render("master_out", doc)
        self.assertEqual(res["frames"], 60)
        self.assertEqual(res["edits"][0]["windows"][0][0], 1.2)
        self.assertGreater(mean_luma(Path(res["outputPath"]), 45), 180)

    def test_preview_edit_before_and_after(self) -> None:
        doc = {"source": str(self.square), "edits": [edit("z", "zoom", 1.0, 2.0, scale=2.0)]}
        res = compose.preview_edit(doc, "z", self.tmp / "before.mp4", self.tmp / "after.mp4", pad=0.5,
                                   preview_height=90, cache=self.cache)
        self.assertEqual(res["afterRange"], [0.5, 2.5])
        self.assertEqual(res["beforeRange"], [0.5, 2.5])
        b, _ = white_run(self.tmp / "before.mp4", 15, 45)
        a, _ = white_run(self.tmp / "after.mp4", 15, 45)
        self.assertGreater(a, b * 1.6)

    def test_caption_files_follow_the_plan(self) -> None:
        words = [{"word": w, "start": s, "end": s + 0.3} for w, s in (("hello", 0.2), ("gone", 1.2), ("there", 2.2))]
        doc = {"source": str(self.black), "words": words, "cutRanges": cuts((0, 1, True), (1, 2, False), (2, 4, True)),
               "edits": [edit("c", "captions", 0.0)]}
        srt = compose.caption_file(doc, self.tmp / "c.srt", "srt")
        vtt = compose.caption_file(doc, self.tmp / "c.vtt", "vtt")
        text = (self.tmp / "c.srt").read_text()
        self.assertEqual(srt["cues"], vtt["cues"])
        self.assertNotIn("gone", text)
        self.assertIn("00:00:01,200", text)  # "there" moved from 2.2 to 1.2
        self.assertTrue((self.tmp / "c.vtt").read_text().startswith("WEBVTT"))

    def test_timeline_exports(self) -> None:
        doc = {"source": str(self.steps), "cutRanges": cuts((0, 2, True), (2, 3, False), (3, 6, True)),
               "edits": [edit("x", "transition", 2.0), edit("z", "zoom", 0.5, 1.5, scale=1.3),
                         edit("o", "overlay", 3.5, 4.5, path=str(self.red)),
                         edit("m", "music", 0.0, path=str(self.music)), edit("s", "speed", 4.5, 5.5, speed=2.0)]}
        fx = compose.export_timeline(doc, self.tmp / "plan.fcpxml", "fcpxml", source=self.steps)
        self.assertTrue(fx["verification"].get("ok", True), fx["verification"])
        self.assertGreaterEqual(fx["markers"], 3)  # zoom, music, speed and transition become markers
        self.assertEqual(fx["connected"], 1)
        ox = compose.export_timeline(doc, self.tmp / "plan.otio", "otio", source=self.steps)
        data = json.loads((self.tmp / "plan.otio").read_text())
        kinds = [t["name"] for t in data["tracks"]["children"]]
        self.assertEqual(kinds[:2], ["Video", "Overlays"])
        self.assertIn("Music", kinds)
        schemas = [c["OTIO_SCHEMA"] for c in data["tracks"]["children"][0]["children"]]
        self.assertIn("Transition.1", schemas)
        self.assertEqual(ox["markers"], 1)  # only the zoom needs a marker

    def test_timeline_report_and_cli(self) -> None:
        plan = self.tmp / "cli-plan.json"
        plan.write_text(json.dumps({"source": str(self.black), "cutRanges": cuts((0, 1, True), (1, 2, False), (2, 4, True)),
                                    "edits": [edit("t", "title", 1.5, text="Gone")]}))
        out = subprocess.run([sys.executable, "-m", "engine.compose", "timeline", str(plan)], cwd=ROOT,
                             capture_output=True, text=True, check=True).stdout.strip().splitlines()[-1]
        report = json.loads(out)
        self.assertEqual(report["frames"], 90)
        self.assertEqual(report["skipped"][0]["reason"], "Its moment was removed by the cut.")
        bad = subprocess.run([sys.executable, "-m", "engine.compose", "render", str(plan), "--out",
                              str(self.tmp / "x.mp4"), "--range", "5-4"], cwd=ROOT, capture_output=True, text=True)
        self.assertNotEqual(bad.returncode, 0)

    def test_edits_across_small_cuts_are_not_flagged(self) -> None:
        # A zoom over 0.5-3.5 s spans a removed 0.2 s pause, with both ends on kept speech: no warning.
        doc = {"source": str(self.black), "cutRanges": cuts((0, 1.5, True), (1.5, 1.7, False), (1.7, 4, True)),
               "edits": [edit("z", "zoom", 0.5, 3.5, scale=1.2), edit("t", "title", 1.0, 1.6, text="Cut end")]}
        report = compose.timeline_report(doc)
        notes = {n["id"]: n["note"] for n in report["notes"] if n.get("id")}
        self.assertNotIn("z", notes)
        self.assertEqual(notes.get("t"), "Part of its range was removed by the cut.")

    def test_preview_scales_an_explicit_caption_size(self) -> None:
        doc = {"source": str(self.black), "mix": {"width": 1920, "height": 1080}}
        full = compose.make_ctx(doc, None, self.cache, self.tmp)
        half = compose.make_ctx(doc, None, self.cache, self.tmp, preview_height=540)
        style = {"size": 80, "outline": 4}
        self.assertEqual(compose._caption_style(full, style)["size"], 80)
        self.assertEqual(compose._caption_style(half, style)["size"], 40)
        self.assertAlmostEqual(compose._caption_style(half, style)["outline"], 2.0)

    def test_caption_size_is_pixels_of_a_1080p_frame_on_any_mix(self) -> None:
        # 72 on a 4K vertical mix renders at twice the pixels, the same share of the frame as 72 at 1080 wide.
        sizes = {}
        for w, h in ((1080, 1920), (2160, 3840), (1920, 1080), (3840, 2160)):
            ctx = compose.make_ctx({"source": str(self.black), "mix": {"width": w, "height": h}}, None, self.cache, self.tmp)
            sizes[(w, h)] = (compose._caption_style(ctx, {"size": 72, "outline": 3})["size"],
                             compose._caption_style(ctx, {})["size"])
            self.assertAlmostEqual(compose._caption_style(ctx, {"size": 72, "outline": 3})["outline"], 3 * min(w, h) / 1080)
        self.assertEqual(sizes[(1080, 1920)], (72, 54), "1080-wide: explicit and default sizes as before")
        self.assertEqual(sizes[(2160, 3840)], (144, 108), "4K vertical: same look as 1080, default unchanged")
        self.assertEqual(sizes[(1920, 1080)], (72, 59))
        self.assertEqual(sizes[(3840, 2160)], (144, 118))
        quarter = compose.make_ctx({"source": str(self.black), "mix": {"width": 2160, "height": 3840}}, None,
                                   self.cache, self.tmp, preview_height=960)
        self.assertEqual(compose._caption_style(quarter, {"size": 72})["size"], 36, "previews keep the proportion")

    def test_errors_are_plain(self) -> None:
        with self.assertRaises(EngineError):
            compose.render_plan({"source": str(self.black)}, self.black, quiet=True)
        with self.assertRaises(EngineError):
            compose.render_plan({"source": str(self.tmp / "nope.mp4")}, self.tmp / "n.mp4", quiet=True)
        with self.assertRaises(EngineError):
            compose.render_plan({"source": str(self.black), "cutRanges": cuts((0, 4, False))}, self.tmp / "n.mp4",
                                quiet=True)


if __name__ == "__main__":
    unittest.main()
