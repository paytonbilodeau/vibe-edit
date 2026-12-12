"""Decoder boundary cases that must not require a downloaded model."""
import unittest

from engine.cut_engine import _clean_words, trim_unsupported_tail


class TranscriptTest(unittest.TestCase):
    def setUp(self):
        self.words = _clean_words(
            [{"word": "End", "start": 0, "end": 1}]
            + [{"word": "ghost", "start": 3 + i / 10, "end": 3.1 + i / 10, "probability": 0} for i in range(5)]
            + [{"word": "!", "start": 3.5, "end": 3.5, "probability": 1}]
        )

    def test_zero_is_not_certain(self):
        self.assertEqual(self.words[0]["confidence"], 1)
        self.assertEqual(self.words[1]["confidence"], 0)

    def test_detached_cluster_in_room_tone(self):
        clicks = [{"start": 3.2, "end": 3.25}, {"start": 3.32, "end": 3.39}]
        self.assertEqual(trim_unsupported_tail(self.words, clicks), self.words[:1])

    def test_sustained_sound_or_confident_word_preserves_phrase(self):
        sounds = [{"start": 3.1, "end": 3.4}]
        self.assertEqual(trim_unsupported_tail(self.words, sounds), self.words)
        self.words[-2]["confidence"] = 0.9
        self.assertEqual(trim_unsupported_tail(self.words, []), self.words)

    def test_no_gap_or_too_few_words(self):
        self.assertEqual(trim_unsupported_tail(self.words[:3], []), self.words[:3])
        self.words[0]["end"] = 2.85
        self.assertEqual(trim_unsupported_tail(self.words, []), self.words)
