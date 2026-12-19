"""Exercise the real render hook and compare decoded media with the single pass."""
import os
from fractions import Fraction
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from engine import common, cut_engine, section_render as sections


def generate(path, rate, frames, codec="libx264", offset=0, late=0, jitter=False, sync=False):
    fps = float(Fraction(rate))
    gop = round(fps * 10)
    # Sixteen 8-pixel bars encode the frame index, low bit first.
    pattern = "16+219*mod(floor(N/pow(2,floor(X/8))),2)"
    if sync:
        pattern = "16+219*eq(mod(N,2670),30)"
    graph = f"geq=lum='{pattern}':cb=128:cr=128"
    if jitter:
        graph += ",setpts=PTS+floor(N/7)"
    audio = ("aevalsrc=if(lt(mod(n\\,4272000)\\,48000)\\,0\\,"
             "if(lt(mod(n\\,4272000)\\,48200)\\,0.9\\,0)):s=48000"
             if sync else "sine=f=413:r=48000")
    opts = (["-x265-params", f"pools=1:keyint={gop}:scenecut=0"] if codec == "libx265"
            else ["-sc_threshold", "0", "-bf", "3"])
    common.ffmpeg(["-f", "lavfi", "-i", f"color=s=128x32:r={rate}",
                   "-itsoffset", str(late), "-f", "lavfi", "-i", audio,
                   "-vf", graph, "-frames:v", str(frames), "-t", str(frames / fps + 1),
                   "-fps_mode", "vfr", "-c:v", codec, "-g", str(gop), *opts,
                   "-c:a", "aac", "-output_ts_offset", str(offset), str(path)])
    return common.probe(path)


def decode(path, audio=False):
    args = ["-vn", "-f", "s24le"] if audio else ["-an", "-pix_fmt", "gray", "-f", "rawvideo"]
    return subprocess.check_output([common.FFMPEG, "-v", "error", "-i", str(path), *args, "-"])


def indices(path):
    pixels = decode(path)
    return [sum((pixels[start + 4 + bit * 8] > 128) << bit for bit in range(16))
            for start in range(16 * 128, len(pixels), 4096)]


class SectionTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.src = self.root / "source.mp4"
        env = patch.dict(os.environ, VIBE_EDIT_HOME=folder.name, VIBE_ENCODER="software")
        env.start()
        self.addCleanup(env.stop)

    def render(self, info, pieces, mode="on", fallback=False):
        fps = float(Fraction(info["fpsRational"]))
        ranges = [dict(srcStart=a / fps, srcEnd=b / fps, kept=True) for a, b in pieces]
        out = self.root / f"{mode}.mp4"
        with patch.dict(os.environ, VIBE_EDIT_SECTIONS=mode), patch.object(
                cut_engine, "ffmpeg", wraps=common.ffmpeg) as whole:
            cut_engine.render(self.src, ranges, out, info, out.with_suffix(".wav"))
            self.assertEqual(whole.call_count, int(mode == "off" or fallback))
        return out

    def test_frames_and_sound(self):
        scenarios = [("30", {}), ("30000/1001", {}), ("60", {}), ("25", {}),
                     ("30", {"codec": "libx265"}), ("30", {"offset": 2}),
                     ("30", {"late": 0.4})]
        for rate, options in scenarios:
            with self.subTest(rate=rate, options=options):
                if options.get("codec") and "libx265" not in common.encoders():
                    continue
                fps = round(float(Fraction(rate)))
                n = 44 * fps
                info = generate(self.src, rate, n, **options)
                pieces = [(0, 4 * fps), (9 * fps, 9 * fps + 1), (11 * fps + 3, 34 * fps),
                          (35 * fps, 35 * fps + 1), (37 * fps + 1, n)]
                baseline = self.render(info, pieces, "off")
                result = self.render(info, pieces)
                expected = [i for a, b in pieces for i in range(a, b)]
                self.assertEqual(indices(baseline), expected)
                self.assertEqual(indices(result), expected)
                self.assertTrue(decode(baseline, True) == decode(result, True))
                self.assertTrue(baseline.with_suffix(".wav").read_bytes()
                                == result.with_suffix(".wav").read_bytes())
                self.assertLessEqual(abs(common.probe(result)["durationSec"]
                                         - common.probe(baseline)["durationSec"]), 1 / fps)

    def test_three_minute_sync_and_reuse(self):
        info = generate(self.src, "30", 5400, sync=True)
        pieces = [(0, 1000), (1010, 2000), (2010, 3000), (3010, 4100), (4110, 5400)]
        with patch.object(sections, "_encode", wraps=sections._encode) as encode:
            result = self.render(info, pieces, "auto")
            count = encode.call_count
            self.assertGreaterEqual(count, 4)
            flashes = [i for i, level in enumerate(decode(result)[::4096]) if level > 128]
            samples = memoryview(decode(result, True)).cast("b")[2::3]
            self.assertEqual(flashes, [30, 2680, 5330])
            for frame in flashes:
                self.assertGreater(max(samples[(frame-1)*1600:(frame+1)*1600]), 64)
            encode.reset_mock()
            self.render(info, pieces)
            self.assertEqual(encode.call_count, 0)
            changed = [*pieces[:2], (2010, 2670), (2680, 3000), *pieces[3:]]
            self.render(info, changed)
            self.assertIn(encode.call_count, (1, 2))
            encode.reset_mock()
            with patch.object(common, "video_encoder_args",
                              return_value=["-c:v", "libx264", "-crf", "21", "-pix_fmt", "yuv420p"]):
                self.render(info, pieces)
            self.assertEqual(encode.call_count, count)

    def test_corrupt_count_cancel_and_fallback(self):
        info = generate(self.src, "30", 300)
        pieces = [(0, 90), (150, 300)]
        cache = cut_engine._cache_file(self.src, "sections")
        def interrupt(args):
            Path(args[-1]).write_bytes(b"incomplete")
            raise SystemExit(143)

        with patch.object(sections, "ffmpeg", side_effect=interrupt):
            with self.assertRaises(SystemExit):
                self.render(info, pieces)
        self.assertFalse(list(cache.rglob("*")))
        with patch.object(sections, "_count", return_value=1):
            result = self.render(info, pieces, fallback=True)
            self.assertEqual(indices(result), list(range(90)) + list(range(150, 300)))
        self.render(info, pieces)
        next(cache.glob("*.mp4")).write_bytes(self.src.read_bytes())
        with patch.object(sections, "_encode", wraps=sections._encode) as encode:
            self.render(info, pieces)
            self.assertEqual(encode.call_count, 1)

    def test_long_take_and_tiny_tail(self):
        groups = sections._plan([(0, 3200), (4200, 4201)], Fraction(30))
        self.assertEqual([sections._length(g) for g in groups], [1050, 1050, 1050, 51])
        groups = sections._plan([(0, 3150), (4200, 4201)], Fraction(30))
        self.assertEqual([sections._length(g) for g in groups], [1050, 1050, 1051])

    def test_cancelled_process_does_not_retry(self):
        info = generate(self.src, "30", 120)
        with patch.object(sections, "ffmpeg", side_effect=common.EngineError("command failed (-15)")):
            with self.assertRaises(common.EngineError):
                self.render(info, [(0, 40), (50, 120)])
        self.assertFalse(list(cut_engine._cache_file(self.src, "sections").rglob("*")))

    def test_variable_rate_falls_back(self):
        info = generate(self.src, "30", 300, jitter=True)
        self.render(info, [(0, 50), (90, 180)], fallback=True)

    def test_leading_edit_list_preroll_matches_whole_render(self):
        full = self.root / "full.mp4"
        generate(full, "30", 420)
        # Stream-copying past the opening keyframe writes an MP4 edit list with leading D pre-roll packets.
        common.ffmpeg(["-ss", "1", "-i", str(full), "-c", "copy", str(self.src)])
        info = common.probe(self.src)
        pieces = [(0, 90), (150, 240), (270, 360)]
        baseline = self.render(info, pieces, "off")
        result = self.render(info, pieces)
        self.assertEqual(indices(result), indices(baseline))
        self.assertEqual(decode(result, True), decode(baseline, True))
        self.assertEqual(result.with_suffix(".wav").read_bytes(), baseline.with_suffix(".wav").read_bytes())

    def test_eviction_and_rate_key(self):
        self.assertNotEqual(sections._key([(0, 45)], [], [], "30", 128, 32),
                            sections._key([(0, 45)], [], [], "25", 128, 32))
        cache = cut_engine._cache_file(self.root, "sections")
        cache.mkdir(parents=True)
        paths = [cache / (str(i)*64 + ".mp4") for i in range(3)]
        for i, path in enumerate(paths):
            path.write_bytes(b"1234")
            os.utime(path, (i, i))
        sections._evict(cache, {paths[0]}, 8, 12)
        self.assertEqual(set(cache.iterdir()), {paths[0], paths[2]})
        other = cache.parent / ("sections-" + "a"*64)
        other.mkdir()
        (other / paths[2].name).write_bytes(b"5678")
        sections._evict(other, set(), 8, 8)
        self.assertEqual(set(cache.iterdir()), {paths[2]})
