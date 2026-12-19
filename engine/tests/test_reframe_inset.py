"""Face crop follows a real move, and the speaker inset stays inside the safe zone.

Run: python3 -m unittest engine.tests.test_reframe_inset -v
"""

from __future__ import annotations

import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from engine import compose  # noqa: E402
from engine.common import EngineError, ffmpeg  # noqa: E402
from engine.tests.test_plan import HAVE_FFMPEG  # noqa: E402


@unittest.skipUnless(HAVE_FFMPEG, "FFmpeg not installed")
class FaceCropReacquires(unittest.TestCase):
    """A 192 by 108 source cropped to 108 by 192, cut into three pieces, with mocked face positions."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.tmp = Path(tempfile.mkdtemp(prefix="vibe-reframe-"))
        cls.src = cls.tmp / "wide.mp4"
        ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=192x108:r=30:d=9", "-f", "lavfi", "-i", "sine=f=440:r=48000:d=9",
                "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(cls.src)])

    @classmethod
    def tearDownClass(cls) -> None:
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def path_for(self, xs: list[float], ranges: list[tuple[float, float]], shot: bool = False) -> list[tuple[float, float, float]]:
        cut = []
        last = 0.0
        for i, (a, b) in enumerate(ranges):
            if a > last:
                cut.append({"id": f"g{i}", "srcStart": last, "srcEnd": a, "kept": False})
            cut.append({"id": f"k{i}", "srcStart": a, "srcEnd": b, "kept": True})
            last = b
        doc = {"source": str(self.src), "cutRanges": cut, "mix": {"width": 108, "height": 192, "reframe": "face"}}
        faces = iter([(x, 0.4) for x in xs])
        with tempfile.TemporaryDirectory() as tmpd, \
                mock.patch.object(compose, "_faces", side_effect=lambda ctx, at: next(faces)), \
                mock.patch.object(compose, "_shot_changed", return_value=shot):
            ctx = compose.make_ctx(doc, None, Path(tmpd) / "cache", Path(tmpd))
            plan = compose.resolve(ctx, [])
            return compose.reframe_path(ctx, plan.tl) or []

    def test_samples_share_one_grab_and_survive_new_render_inputs(self) -> None:
        doc = {"source": str(self.src), "mix": {"width": 108, "height": 192, "reframe": "face"}}
        analysis = self.tmp / "measurements"
        detector = compose.inspect_media
        with mock.patch.object(detector, "face_detector_tag", return_value="fixture"), \
                mock.patch.object(detector, "detect_frame_faces", return_value={"method": "opencv_haar", "facesDetected": 0}) as detect, \
                mock.patch.object(detector, "ffmpeg", wraps=ffmpeg) as grabs:
            for label in ("preview", "final"):
                compose.render_plan(doc, self.tmp / f"{label}.mp4", cache=self.tmp / label,
                                    analysis_cache=analysis, quiet=True)
                self.assertEqual(detect.call_count, 4)
                self.assertEqual(grabs.call_count, 1)
                self.assertTrue((analysis / "faces.json").is_file())

    def test_repeated_new_position_is_followed(self) -> None:
        path = self.path_for([0.2, 0.8, 0.8], [(0, 2.9), (3, 5.9), (6, 8.9)])
        xs = [x for _, x, _ in path]
        self.assertAlmostEqual(xs[0], 14.4, delta=1.0)
        self.assertGreater(xs[-1], xs[1] + 20, xs)
        self.assertGreater(xs[1], xs[0], xs)
        # The window still moves at a limited speed.
        for (t0, x0, _), (t1, x1, _) in zip(path, path[1:]):
            self.assertLessEqual(abs(x1 - x0), compose.REFRAME_MAX_STEP_PX * 0.1 * 30 * (t1 - t0) + 1e-6)

    def test_isolated_outlier_is_ignored(self) -> None:
        xs = [x for _, x, _ in self.path_for([0.2, 0.8, 0.2], [(0, 2.9), (3, 5.9), (6, 8.9)])]
        self.assertTrue(all(abs(x - 14.4) < 1.0 for x in xs), xs)

    def test_shot_change_at_a_hard_join_moves_on_the_cut(self) -> None:
        path = self.path_for([0.2, 0.8, 0.8], [(0, 2.5), (3, 5.5), (6, 8.5)], shot=True)
        at_cut = [(t, x) for t, x, _ in path if abs(t - 2.5) < 1e-6]
        self.assertTrue(at_cut, path)
        self.assertGreater(at_cut[0][1], 200.0)
        before = [x for t, x, _ in path if t < 2.5]
        self.assertTrue(all(abs(x - 14.4) < 1.0 for x in before), before)


class InsetSafeRectangle(unittest.TestCase):
    """Every corner of a portrait mix, on every vertical platform, keeps the inset and its margin inside."""

    def ctx(self, platform: str, w: int = 108, h: int = 192) -> compose.Ctx:
        return compose.Ctx({}, Path("x.mp4"), {}, compose.Fraction(30), w, h, "face", platform, Path("."),
                           Path("."), [], None, [])

    def inside(self, ctx: compose.Ctx, box: tuple, margin: float) -> None:
        iw, ih, x, y = box[:4]
        top, bottom, left, right = compose.SAFE_ZONES[ctx.platform]
        W, H = ctx.width, ctx.height
        extra = min(W, H) * margin
        self.assertGreaterEqual(x, W * left + extra - 1e-6)
        self.assertGreaterEqual(y, H * top + extra - 1e-6)
        self.assertLessEqual(x + iw, W * (1 - right) - extra + 1e-6)
        self.assertLessEqual(y + ih, H * (1 - bottom) - extra + 1e-6)

    def test_large_inset_with_margin_fits_every_corner(self) -> None:
        for platform in compose.VERTICAL_ZONES:
            for corner in compose.INSET_CORNERS:
                with self.subTest(platform=platform, corner=corner):
                    ctx = self.ctx(platform)
                    box = compose._speaker_inset(ctx, {"speakerInset": {"position": corner, "scale": 0.6, "margin": 0.2}})
                    self.assertIsNotNone(box)
                    self.inside(ctx, box, 0.2)
                    self.assertIn("largest that fits", box[5])

    def test_inset_that_fits_is_unchanged(self) -> None:
        ctx = self.ctx("all", 1080, 1920)
        box = compose._speaker_inset(ctx, {"speakerInset": {"position": "corner_bl", "scale": 0.25}})
        self.assertEqual(box[:2], (270, 480))
        self.assertIsNone(box[5])
        self.inside(ctx, box, 0.0)

    def test_margin_with_no_room_is_refused_with_the_limit(self) -> None:
        ctx = self.ctx("all")
        with self.assertRaisesRegex(EngineError, "smaller margin"):
            compose._speaker_inset(ctx, {"speakerInset": {"scale": 0.3, "margin": 0.3}})


if __name__ == "__main__":
    unittest.main()
