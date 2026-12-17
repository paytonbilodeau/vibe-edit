"""Even levels: phrase gains, the gain envelope and an end-to-end ride on generated audio."""
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from engine import levels


def P(start, end, db):
    return {"start": start, "end": end, "levelDb": db}


class PlanTest(unittest.TestCase):
    def test_quiet_and_loud_phrases_move_toward_the_typical_level(self):
        plan, ref = levels.plan_gains([P(0, 2, -20), P(2.5, 4.5, -20), P(5, 6, -30), P(6.5, 7.5, -12)], 6, 6, 1.0)
        self.assertEqual(ref, -20)
        self.assertEqual([p["gainDb"] for p in plan], [0.0, 0.0, 6.0, -6.0])

    def test_small_differences_are_left_alone(self):
        plan, _ = levels.plan_gains([P(0, 2, -20), P(3, 5, -20.5)], 6, 6, 1.0)
        self.assertEqual([p["gainDb"] for p in plan], [0.0, 0.0])

    def test_gain_changes_ramp_inside_the_pause(self):
        plan = [{**P(0.0, 1.0, -20), "gainDb": 0.0}, {**P(1.4, 2.4, -26), "gainDb": 6.0}]
        env = levels.gain_envelope(plan, 3.0)
        self.assertAlmostEqual(env[500], 1.0, places=4)            # inside the first phrase
        self.assertAlmostEqual(env[1900], 10 ** (6 / 20), places=3)  # inside the second phrase
        self.assertTrue(1.0 < env[1200] < 10 ** (6 / 20))           # ramping in the pause
        self.assertAlmostEqual(env[1000], 1.0, places=4)            # the first word's end is untouched
        self.assertAlmostEqual(env[1400], 10 ** (6 / 20), places=3)  # the next word starts at full gain


@unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg not installed")
class EvenLevelsTest(unittest.TestCase):
    def test_uneven_phrases_come_out_closer(self):
        with tempfile.TemporaryDirectory() as d:
            src, out = Path(d) / "in.wav", Path(d) / "out.wav"
            parts = []
            for i, vol in enumerate([0.3, 0.3, 0.06, 0.3, 0.9, 0.3]):
                parts.append(f"sine=f={220 + 40 * i}:d=1.2,volume={vol}[s{i}];anullsrc=r=48000:cl=mono:d=0.5[z{i}]")
            chain = ";".join(parts) + ";" + "".join(f"[s{i}][z{i}]" for i in range(6)) + "concat=n=12:v=0:a=1[a]"
            subprocess.run(["ffmpeg", "-v", "error", "-y", "-filter_complex", chain.replace("sine=", "sine=sample_rate=48000:"),
                            "-map", "[a]", "-ac", "1", "-ar", "48000", str(src)], check=True)
            res = levels.even_levels(src, out)
            self.assertTrue(out.exists())
            self.assertGreaterEqual(res["phrasesChanged"], 2)
            self.assertLess(res["after"]["rangeP10P90Db"], res["before"]["rangeP10P90Db"] - 3)
            # The measure summary and its phrase list agree: uneven lists phrases, even lists none.
            before = levels.measure(src)
            self.assertFalse(before["even"])
            self.assertTrue(before["quietest"])
            self.assertIn("apart", before["message"])
            flat = Path(d) / "flat.wav"
            subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i",
                            "aevalsrc='0.3*sin(2*PI*300*t)*lt(mod(t,1.7),1.2)':s=48000:d=8", "-ac", "1", str(flat)], check=True)
            even = levels.measure(flat)
            self.assertTrue(even["even"], even)
            self.assertEqual(even["quietest"], [])
            self.assertIn("already even", even["message"])



class ChannelLayoutTest(unittest.TestCase):
    def test_mono_dialogue_stays_mono_in_two_clip_effects(self):
        from engine import video_ops
        self.assertEqual(video_ops._layout({"channels": 1}, {"channels": 1}), "mono")
        self.assertEqual(video_ops._layout({"channels": 1}, {"channels": 2}), "stereo")


if __name__ == "__main__":
    unittest.main()
