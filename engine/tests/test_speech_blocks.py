import os
import tempfile
import unittest
import wave
from pathlib import Path
from unittest.mock import patch

from engine import speech_blocks as blocks, cut_engine as cut


def word(text, t):
    return dict(word=text, start=t, end=round(t+.1, 3), confidence=1)


class Blocks(unittest.TestCase):
    def test_seams(self):
        for times in [[1, 15], [9.95, 10.1], [9.6, 9.8, 10, 10.2], []]:
            known = [word("go", t) for t in times]
            left = [w for w in known if w["start"] < 14]
            right = [w for w in known if w["start"] > 6]
            self.assertEqual(blocks.join(left, right, 10), known)
        self.assertEqual(len(blocks.join([word("go", 9.94)], [word("go", 9.98)], 10)), 1)
        self.assertEqual(len(blocks.join([word("go", 9.98)], [word("go", 9.94)], 10)), 1)

    def test_one_sided_words_and_edge_noise(self):
        left = [word("go", 9.5), word("only", 10.1)]
        right = [word("go", 9.5), word("now", 10.5)]
        self.assertEqual(blocks.join(left, right, 10), left + right[1:])
        self.assertEqual(blocks.join(left, [word("now", 11)], 10), left + [word("now", 11)])
        clip = [word("noise", .1), word("speech", 5), word("noise", 15.7)]
        self.assertEqual(list(blocks.absolute(clip, 2, 18, 20)), [word("speech", 7)])

    def test_quiet(self):
        db = [-10]*12500
        db[3020:3030] = [-60]*10
        self.assertTrue(302 <= blocks.boundaries(1250, db, .1)[1] <= 303)

    def test_resume(self):
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, VIBE_EDIT_HOME=folder):
            root = Path(folder)
            src = root / "source.wav"
            with wave.open(str(src), "wb") as w:
                w.setparams((1, 2, 8000, 0, "NONE", ""))
                w.writeframes(bytes(16000*18))
            calls = []
            def decode(wav, *args, **kwargs):
                calls.append(wav)
                if len(calls) == 2:
                    raise KeyboardInterrupt
                return [], "command"
            def read():
                return cut.recognize_recording(src, root, [], "es", {}, [-10]*180, .1,
                    cut._cache_file(src, "words-v2", "es"), "command", False)
            with patch.object(cut, "transcribe", side_effect=decode):
                read()
                self.assertEqual(calls, [src])
                calls.clear()
                with patch.multiple(blocks, THRESHOLD=12, TARGET=6, OVERLAP=2):
                    with self.assertRaises(KeyboardInterrupt):
                        read()
                    self.assertEqual(read(), ([], "command"))
                    self.assertEqual(len(calls), 4)
