"""Story tools: fit to length, cold-open hooks, sponsor reads."""
import unittest

from engine import story


def words_from(lines, gap=0.8):
    out, t = [], 0.5
    for line in lines:
        for tok in line.split():
            out.append({"word": tok, "start": t, "end": t + 0.25})
            t += 0.3
        t += gap
    return out, t


def one_range(end):
    return [{"id": "r0000", "srcStart": 0.0, "srcEnd": end, "recStart": 0.0, "duration": end, "kept": True,
             "reason": "speech"}]


class FitTest(unittest.TestCase):
    LINES = ["Here is the one trick that saves editors 10 hours.", "I spent a year testing this.",
             "So yeah.", "Basically I think it kind of works, you know, whatever.",
             "The model reads the transcript and picks the best take.", "Try it on your next video."]

    def test_drops_low_value_lines_and_keeps_open_and_close(self):
        words, end = words_from(self.LINES)
        res = story.fit_length(one_range(end), words, end - 3.0)
        dropped = " ".join(d["text"] for d in res["drops"])
        self.assertIn("Basically", dropped)
        self.assertNotIn("one trick", dropped)
        self.assertNotIn("next video", dropped)
        self.assertLessEqual(res["predictedSec"], end - 3.0 + 0.5)
        kept = [r for r in res["cutRanges"] if r["kept"]]
        self.assertAlmostEqual(sum(r["duration"] for r in kept), res["predictedSec"], places=3)
        self.assertTrue(any(r["reason"] == "trim" for r in res["cutRanges"]))

    def test_already_short_enough(self):
        words, end = words_from(self.LINES)
        res = story.fit_length(one_range(end), words, end + 10)
        self.assertEqual(res["drops"], [])
        self.assertTrue(res["fits"])


class HookTest(unittest.TestCase):
    def test_specific_line_from_later_ranks_first(self):
        lines = ["Hi everyone welcome back to the channel today.", "We will look at a few things together now.",
                 "It was fine and then it went on for a while.", "Most editors waste 10 hours a week on this one mistake.",
                 "And that is it for now thanks."]
        words, end = words_from(lines)
        hooks = story.find_hooks(one_range(end), words)["hooks"]
        self.assertIn("10 hours", hooks[0]["text"])


class SponsorTest(unittest.TestCase):
    def test_sponsor_block_with_return_point(self):
        lines = ["That covers the cutting part of the workflow.", "This video is brought to you by Acme Cloud.",
                 "Use code VIBE for 20% off your first month.", "Now back to color grading the footage."]
        words, end = words_from(lines)
        res = story.find_sponsor(one_range(end), words)
        self.assertEqual(res["count"], 1)
        seg = res["segments"][0]
        self.assertEqual(seg["brand"], "Acme Cloud")
        self.assertIn("color grading", seg["lineAfter"])
        self.assertLess(seg["segueInAt"], seg["start"] + 0.2)


if __name__ == "__main__":
    unittest.main()
