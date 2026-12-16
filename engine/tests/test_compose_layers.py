"""Plan layers: missing kept layers are named, and titles reach the safe-zone check.

Run: python3 -m unittest engine.tests.test_compose_layers -v
"""

from __future__ import annotations

import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from engine import compose, qa_checks  # noqa: E402
from engine.common import ffmpeg, filters  # noqa: E402
from engine.tests.test_plan import HAVE_FFMPEG, edit  # noqa: E402


def portrait_clip(path: Path, dur: float = 3.0, w: int = 180, h: int = 320) -> Path:
    ffmpeg(["-f", "lavfi", "-i", f"color=c=0x303030:s={w}x{h}:r=30:d={dur}",
            "-f", "lavfi", "-i", f"sine=f=440:r=48000:d={dur}",
            "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(path)])
    return path


@unittest.skipUnless(HAVE_FFMPEG, "FFmpeg not installed")
class RequiredLayers(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.tmp = Path(tempfile.mkdtemp(prefix="vibe-layers-"))
        cls.src = portrait_clip(cls.tmp / "talk.mp4")

    @classmethod
    def tearDownClass(cls) -> None:
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def render(self, name: str, doc: dict, **kw: object) -> dict:
        res = compose.render_plan(doc, self.tmp / f"{name}.mp4", cache=self.tmp / "cache", quiet=True,
                                  layout_out=self.tmp / f"{name}.layout.json", **kw)  # type: ignore[arg-type]
        json.dumps(res, allow_nan=False)
        return res

    def test_missing_kept_overlay_is_required_and_named(self) -> None:
        doc = {"source": str(self.src), "edits": [
            edit("o1", "overlay", 0.5, 1.5, path=str(self.tmp / "gone.png")),
            edit("o2", "overlay", 1.5, 2.5, status="proposed", path=str(self.tmp / "gone.png"))]}
        res = self.render("overlay", doc, include_proposed=True)
        by_id = {x["id"]: x for x in res["skipped"]}
        self.assertTrue(by_id["o1"]["required"])
        self.assertFalse(by_id["o2"]["required"])
        self.assertEqual(len(res["failures"]), 1)
        self.assertIn("o1", res["failures"][0])
        self.assertIn("not found", res["failures"][0])

    def test_kept_captions_without_words_fail_loudly(self) -> None:
        doc = {"source": str(self.src), "words": [], "edits": [edit("c1", "captions", 0.0)]}
        res = self.render("nocaps", doc)
        self.assertEqual([x["id"] for x in res["skipped"]], ["c1"])
        self.assertTrue(res["skipped"][0]["required"])
        self.assertTrue(any(f.startswith("Captions c1") for f in res["failures"]), res["failures"])
        self.assertNotIn("c1", res["rendered"])

    def test_nothing_missing_means_no_failures(self) -> None:
        res = self.render("clean", {"source": str(self.src), "edits": [edit("z", "zoom", 0.5, 1.5, scale=1.1)]})
        self.assertEqual(res["failures"], [])
        self.assertIn("z", res["rendered"])


@unittest.skipUnless(HAVE_FFMPEG, "FFmpeg not installed")
class TitleSafeZone(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        if filters() and "drawtext" not in filters():
            raise unittest.SkipTest("this FFmpeg has no drawtext")
        cls.tmp = Path(tempfile.mkdtemp(prefix="vibe-title-zone-"))
        cls.src = portrait_clip(cls.tmp / "talk.mp4")

    @classmethod
    def tearDownClass(cls) -> None:
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def render(self, name: str, edits: list[dict]) -> tuple[dict, dict]:
        layout = self.tmp / f"{name}.layout.json"
        res = compose.render_plan({"source": str(self.src), "edits": edits}, self.tmp / f"{name}.mp4",
                                  cache=self.tmp / "cache", quiet=True, layout_out=layout)
        return res, json.loads(layout.read_text())

    def test_wide_title_is_measured_and_fails_the_zone(self) -> None:
        res, layout = self.render("wide", [edit("t1", "title", 0.5, 2.0, style="card", fontSize=45,
                                                text="This title stretches way beyond the safe region",
                                                subtext="and its subtitle too")])
        self.assertIn("t1", res["rendered"])
        kinds = sorted(b["kind"] for b in layout["boxes"] if b.get("editId") == "t1")
        self.assertEqual(kinds, ["subtitle", "title"])
        title = next(b for b in layout["boxes"] if b["kind"] == "title")
        self.assertAlmostEqual(title["startSec"], 0.5, delta=0.05)
        self.assertAlmostEqual(title["endSec"], 2.0, delta=0.05)
        self.assertTrue(qa_checks.safe_zone_violations(layout["boxes"], 180, 320, layout["platform"]))
        report = qa_checks.run_qa(Path(res["outputPath"]), layout)
        self.assertFalse(report["passed"])
        self.assertTrue(report["safeZonesChecked"])
        self.assertTrue(any("title t1" in v for v in report["safeZoneViolations"]), report["safeZoneViolations"])

    def test_short_lower_third_inside_the_zone_passes(self) -> None:
        for sub, count in (("", 1), ("Host", 2)):
            with self.subTest(subtext=sub):
                _, layout = self.render(f"short{count}", [edit("t2", "title", 0.5, 2.0, text="Hi", fontSize=14,
                                                               subtext=sub)])
                boxes = [b for b in layout["boxes"] if b.get("editId") == "t2"]
                self.assertEqual(len(boxes), count)
                self.assertEqual(qa_checks.safe_zone_violations(boxes, 180, 320, layout["platform"]), [])

    def test_text_plate_reports_incomplete_coverage(self) -> None:
        res, layout = self.render("plate", [edit("g1", "graphic", 0.5, 1.5, text="Plate words")])
        if "g1" not in res["rendered"]:
            self.skipTest("text plates need the canvas renderer")
        self.assertEqual([u["id"] for u in layout["unmeasured"]], ["g1"])
        report = qa_checks.run_qa(Path(res["outputPath"]), layout)
        self.assertFalse(report["safeZonesChecked"])
        self.assertTrue(report["safeZoneUnmeasured"])
        self.assertTrue(any("incomplete" in n for n in report["notes"]), report["notes"])


if __name__ == "__main__":
    unittest.main()
