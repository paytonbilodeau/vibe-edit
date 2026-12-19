"""Many joins in one picture: one row per join, built from the recording through the cut ranges."""
from __future__ import annotations

import os
import shutil
import tempfile
import unittest
from pathlib import Path

os.environ.setdefault("VIBE_EDIT_TRANSCRIBER", "none")

from engine import cut_engine, cut_preview  # noqa: E402
from engine.common import ffmpeg, probe  # noqa: E402

HAVE_FFMPEG = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))

# A tone that stops for 0.4 s around 2.0 and 3.5 s, so a cut from 2.0 to 3.5 has both edges in quiet.
TONE = "sin(2*PI*(300+100*floor(t))*t)*0.4*(1-between(t\\,1.8\\,2.2))*(1-between(t\\,3.3\\,3.7))*lt(t\\,9.7)"


def piece(rid, s, e, keep):
    return {"id": rid, "srcStart": s, "srcEnd": e, "kept": keep, "reason": "speech" if keep else "silence",
            "recStart": 0.0, "duration": round(e - s, 6)}


def W(word, start, end):
    return {"word": word, "start": start, "end": end, "confidence": 0.9}


# Joins at 2.0 -> 3.5 (quiet on both sides), 5.0 -> 5.5 and 8.0 -> 9.0 (both inside the tone).
RANGES = [piece("r0", 0.0, 2.0, True), piece("r1", 2.0, 3.5, False), piece("r2", 3.5, 5.0, True),
          piece("r3", 5.0, 5.5, False), piece("r4", 5.5, 8.0, True), piece("r5", 8.0, 9.0, False),
          piece("r6", 9.0, 12.0, True)]
WORDS = [W("one", 0.4, 0.8), W("two", 1.0, 1.4), W("three.", 1.45, 1.75), W("Four", 3.75, 4.1), W("five", 4.3, 4.95),
         W("six", 5.55, 6.0), W("seven", 7.4, 7.95), W("eight.", 9.1, 9.6)]


@unittest.skipUnless(HAVE_FFMPEG, "ffmpeg not available")
class JoinStripTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp(prefix="vibe-strip-"))
        cls.src = cls.tmp / "talk.mp4"
        ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=160x90:r=30:d=12", "-f", "lavfi", "-i", f"aevalsrc={TONE}:d=12:s=48000",
                "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-b:a", "128k", str(cls.src)])
        cls.review = cut_engine.review_ranges(cls.src, RANGES, WORDS)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def strip(self, name, ranges=RANGES, **kw):
        return cut_preview.join_strip(self.src, ranges, WORDS, self.tmp / f"{name}.jpg", fps=30.0, **kw)

    def test_one_row_per_join_with_the_review_verdict(self):
        res = self.strip("all")
        self.assertEqual((res["joinsTotal"], res["shown"], res["order"]), (3, 3, "worst"))
        size = probe(res["outputPath"])
        self.assertEqual((size["width"], size["height"]), (cut_preview.STRIP_WIDTH, 3 * cut_preview.STRIP_ROW_HEIGHT))
        self.assertEqual((res["width"], res["height"]), (size["width"], size["height"]))
        by_join = {(r["srcOutSec"], r["srcInSec"]): r for r in res["rows"]}
        self.assertEqual(set(by_join), {(2.0, 3.5), (5.0, 5.5), (8.0, 9.0)})
        # Each row carries the worst verdict the review gives for an item at that join, and its messages.
        rank = {"fix": 2, "check": 1}
        for (out, into), row in by_join.items():
            at = [it for it in self.review["items"] if min(abs(it["atSec"] - out), abs(it["atSec"] - into)) <= 0.02]
            worst = max((rank.get(it["severity"], 0) for it in at), default=0)
            self.assertEqual(row["verdict"], {2: "fix", 1: "check", 0: "ok"}[worst], row)
            for it in at:
                if it["severity"] in rank:
                    self.assertIn(it["message"], row["issues"])
        self.assertEqual(by_join[(2.0, 3.5)]["verdict"], "ok")
        self.assertEqual(by_join[(5.0, 5.5)]["verdict"], "fix")
        # Worst first: the two joins inside the tone come before the quiet one.
        self.assertEqual([r["n"] for r in res["rows"]], [1, 2, 3])
        self.assertEqual(res["rows"][-1]["srcOutSec"], 2.0)
        # The words each side of the join, and where it falls in the cut.
        quiet = by_join[(2.0, 3.5)]
        self.assertEqual((quiet["before"], quiet["after"], quiet["cutSec"], quiet["removedSec"]), ("one two three.", "Four five", 2.0, 1.5))
        self.assertEqual(by_join[(8.0, 9.0)]["cutSec"], 6.0)

    def test_time_order_and_count(self):
        res = self.strip("time", order="time", count=2)
        self.assertEqual([r["cutSec"] for r in res["rows"]], [2.0, 3.5])
        self.assertEqual((res["joinsTotal"], res["shown"]), (3, 2))
        self.assertEqual(probe(res["outputPath"])["height"], 2 * cut_preview.STRIP_ROW_HEIGHT)
        # Asking for more rows than there are joins shows them all.
        more = self.strip("more", order="time", count=12)
        self.assertEqual(more["shown"], 3)
        self.assertEqual(probe(more["outputPath"])["height"], 3 * cut_preview.STRIP_ROW_HEIGHT)

    def test_a_cut_with_no_joins_says_so_and_draws_nothing(self):
        res = self.strip("none", ranges=[piece("r0", 0.0, 12.0, True)])
        self.assertEqual((res["joinsTotal"], res["shown"], res["rows"], res["outputPath"]), (0, 0, [], None))
        self.assertIn("no joins", res["message"])
        self.assertFalse((self.tmp / "none.jpg").exists())

    def test_a_dismissed_join_is_marked_and_ranked_last(self):
        res = self.strip("dismissed", dismissed=[{"srcOutSec": 5.0, "srcInSec": 5.5, "reason": "Played it, sounds clean"}])
        row = next(r for r in res["rows"] if r["srcOutSec"] == 5.0)
        self.assertEqual(row["verdict"], "dismissed")
        self.assertEqual(row["issues"], ["Dismissed: Played it, sounds clean"])
        self.assertEqual([r["srcOutSec"] for r in res["rows"]], [8.0, 2.0, 5.0])

    def test_the_picture_shows_sound_where_the_cut_plays_it(self):
        # Row for the quiet join: the tone stops 0.2 s before the join and starts 0.2 s after it.
        res = self.strip("pixels", order="time", count=1)
        raw = self.tmp / "pixels.rgb"
        ffmpeg(["-i", res["outputPath"], "-f", "rawvideo", "-pix_fmt", "gray", str(raw)])
        data, width = raw.read_bytes(), cut_preview.STRIP_WIDTH
        middle = cut_preview.STRIP_PLOT_TOP + cut_preview.STRIP_PLOT_HEIGHT // 2
        rows = [data[y * width:(y + 1) * width] for y in range(middle - 14, middle - 6)]
        ink = lambda x0, x1: sum(sum(1 for v in row[x0:x1] if v > 90) for row in rows)  # noqa: E731
        centre = width // 2
        # Loud tone fills the rows above the centre line well before and well after the join; the gap beside it is empty.
        self.assertGreater(ink(centre - 400, centre - 300), 300)
        self.assertGreater(ink(centre + 300, centre + 400), 300)
        self.assertLess(ink(centre - 150, centre - 20), 30)
        self.assertLess(ink(centre + 20, centre + 150), 30)


if __name__ == "__main__":
    unittest.main()
