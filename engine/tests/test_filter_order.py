"""FFmpeg 7.1 filter order. Run: python3 -m unittest engine.tests.test_filter_order -v

setpts clears the frame rate on FFmpeg 7.1, and xfade refuses that stream.
scale ends the stream where the last frame starts, so an fps after scale drops
that frame. These tests pin the safe order and the frame count on this FFmpeg.
"""

from __future__ import annotations

import shutil
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from engine import compose, motion_render  # noqa: E402
from engine.video_ops import _conform  # noqa: E402

HAVE_FFMPEG = bool(shutil.which("ffmpeg"))


def _names(text: str) -> list[str]:
    return [part.split("=", 1)[0] for part in text.split(",")]


class FilterOrderTests(unittest.TestCase):
    def test_piece_chain_rates_the_stream_before_scale(self) -> None:
        text = ",".join(compose.piece_frame_filters(
            "30000/1001", 45, "scale=64:36:flags=bicubic,crop=w=36:h=64:x='0':y='0'"))
        scale_at = text.find("scale=")
        self.assertGreater(scale_at, 0)
        self.assertLess(text.rfind("setpts="), text.rfind("fps="))
        self.assertLess(text.rfind("fps="), scale_at)
        self.assertNotIn("fps=", text[scale_at:])
        names = _names(text)
        self.assertEqual(names[-2:], ["setsar", "format"])

    def test_piece_chain_without_a_crop_still_ends_on_a_rate(self) -> None:
        text = ",".join(compose.piece_frame_filters("30/1", 30, ""))
        self.assertTrue(text.endswith("setsar=1,format=yuv420p"))
        self.assertLess(text.rfind("setpts="), text.rfind("fps="))
        self.assertNotIn("scale=", text)

    def test_conform_and_motion_norm_put_fps_before_scale(self) -> None:
        fitted = _conform(30.0, "scale=320:180:flags=bicubic,crop=320:180,format=yuv420p")
        norm = motion_render._norm_vf(320, 180, 30.0)
        for text in (fitted, norm):
            self.assertLess(text.find("fps="), text.find("scale="))
            self.assertNotIn("fps=", text[text.find("scale="):])


@unittest.skipUnless(HAVE_FFMPEG, "ffmpeg is not installed")
class FilterOrderFfmpegTests(unittest.TestCase):
    def test_locked_piece_keeps_every_frame(self) -> None:
        chain = ",".join([
            "trim=start=0:end=1", "setpts=PTS-STARTPTS",
            *compose.piece_frame_filters("30/1", 30, "scale=48:36"),
        ])
        proc = subprocess.run(
            ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=c=red:s=80x40:r=30:d=1",
             "-vf", chain, "-f", "framemd5", "-"],
            capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        frames = [line for line in proc.stdout.splitlines() if line.startswith("0,")]
        self.assertEqual(len(frames), 30)

    def test_the_chain_handed_to_a_transition_has_a_frame_rate(self) -> None:
        chain = ",".join([
            "trim=start=0:end=0.2", "setpts=PTS-STARTPTS",
            *compose.piece_frame_filters("30/1", 6, ""),
            "showinfo",
        ])
        proc = subprocess.run(
            ["ffmpeg", "-v", "info", "-f", "lavfi", "-i", "color=c=blue:s=32x32:r=30:d=0.2",
             "-vf", chain, "-frames:v", "1", "-f", "null", "-"],
            capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        # showinfo's input is the piece chain. Its own output rate is unset.
        self.assertIn("config in time_base: 1/30, frame_rate: 30/1", proc.stderr)


if __name__ == "__main__":
    unittest.main()
