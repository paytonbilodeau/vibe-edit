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

    def test_padding_stops_at_speech_and_overlaps_require_review(self):
        ws = [{"word": token, "start": i * 0.75, "end": (i + 1) * 0.75}
              for i, token in enumerate(["Hello.", "Keep.", "Basically.", "End."])]
        result = story.fit_length(one_range(3), ws, 2.5)
        self.assertEqual([(d["start"], d["end"]) for d in result["drops"]], [(1.5, 2.25)])
        ws[1]["end"] = 1.6
        conflict = story.fit_length(one_range(3), ws, 2.5)
        self.assertFalse(conflict["drops"])
        self.assertIn("overlap", conflict["note"].lower())

    def test_already_short_enough(self):
        words, end = words_from(self.LINES)
        res = story.fit_length(one_range(end), words, end + 10)
        self.assertEqual(res["drops"], [])
        self.assertTrue(res["fits"])


class SentenceBoundTest(unittest.TestCase):
    def test_pause_inside_a_sentence_does_not_split_it(self):
        # "Most editors ... (1.2 s pause) ... a week." is one sentence
        words, end = words_from(["Most editors waste ten hours", "a week on this one mistake.", "Here is why."],
                                gap=1.2)
        sents = story.sentence_list(words)
        self.assertEqual([s["text"] for s in sents],
                         ["Most editors waste ten hours a week on this one mistake.", "Here is why."])

    def test_fit_never_starts_or_ends_mid_sentence(self):
        lines = ["Welcome back.", "Today we cover one thing.", "I kind of think it was",
                 "fine, you know, or whatever.", "Open the Studio and click Run.", "That is the whole trick.",
                 "Thanks for watching."]
        words, end = words_from(lines, gap=0.6)
        res = story.fit_length(one_range(end), words, end - 2.0)
        starts = {round(w["start"] - story.HEAD_PAD, 3) for i, w in enumerate(words)
                  if i == 0 or words[i - 1]["word"].endswith(".")}
        for d in res["drops"]:
            self.assertIn(d["start"], starts)
            self.assertTrue(d["text"].endswith("."))
        self.assertIn("I kind of think it was fine, you know, or whatever.", [d["text"] for d in res["drops"]])

    def test_information_outweighs_length(self):
        lines = ["Welcome back to the channel.", "Today is about editing.",
                 "Open Vibe Edit, pick the Tight pace and export at 30 frames per second for every short.",
                 "It is pretty much a thing I guess.", "Thanks for watching."]
        words, end = words_from(lines)
        res = story.fit_length(one_range(end), words, end - 1.5)
        dropped = " ".join(d["text"] for d in res["drops"])
        self.assertIn("pretty much", dropped)
        self.assertNotIn("30 frames", dropped)

    def test_whatever_as_content_is_not_a_hedge(self):
        self.assertEqual(story.hedges_in("Do whatever works for your channel."), [])
        self.assertEqual(story.hedges_in("Pick what kind of video you want."), [])
        self.assertEqual(story.hedges_in("It was fine or whatever."), ["or whatever"])
        self.assertIn("whatever", story.hedges_in("It works, whatever."))

    def test_list_items_go_together_or_not_at_all(self):
        lines = ["Welcome back.", "Here are three rules.", "First, film in one take.", "Second, cut every pause.",
                 "Third, add captions.", "Basically I think it kind of works, you know.", "So yeah.", "Bye."]
        words, end = words_from(lines)
        for target in (end - 1.0, end - 5.0):
            res = story.fit_length(one_range(end), words, target)
            dropped = " ".join(d["text"] for d in res["drops"])
            items = [x in dropped for x in ("First,", "Second,", "Third,")]
            self.assertIn(items, ([True] * 3, [False] * 3))


class HookTest(unittest.TestCase):
    def test_hook_is_a_whole_sentence(self):
        lines = ["Hi everyone welcome back to the channel.", "Most editors waste ten hours",
                 "a week on this one mistake.", "And that is it for now thanks."]
        words, end = words_from(lines, gap=1.0)
        hooks = story.find_hooks(one_range(end), words)["hooks"]
        self.assertTrue(hooks)
        self.assertTrue(hooks[0]["text"].startswith("Most editors"))
        self.assertTrue(hooks[0]["text"].endswith("mistake."))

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
