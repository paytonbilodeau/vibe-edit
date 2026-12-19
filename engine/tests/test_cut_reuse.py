"""Speech recovery and source analysis, without downloading a model."""
import os
import sys
import tempfile
import unittest
import wave
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from engine import cut_engine as cut, dialogue


def word(text, a, b):
    return {"word": text, "start": a, "end": b, "confidence": 0.98}


class TranscriptTests(unittest.TestCase):
    def test_decoder_can_retry_without_carrying_text(self):
        decode = Mock(return_value={"segments": []})
        with patch.dict(sys.modules, mlx_whisper=SimpleNamespace(transcribe=decode)), \
                patch.dict(os.environ, VIBE_EDIT_TRANSCRIBER="mlx-whisper"):
            self.assertEqual(cut.transcribe(Path("voice.wav"), Path(".")), ([], "mlx-whisper"))
        self.assertIs(decode.call_args.kwargs.get("condition_on_previous_text"), False)
        self.assertNotIn("temperature", decode.call_args.kwargs)

    def test_unsupported_tail_and_silence_phrases(self):
        line = [word("Total", 0, 0.3), word("five.", 0.3, 0.6)]
        for text in ("Five!", "Thanks.", "You.", "Please subscribe.", "Captions by editor"):
            words = line + [word(text, 2, 2.5)]
            sounds = [{"start": 0, "end": 0.6}]
            with self.subTest(text=text):
                self.assertEqual(dialogue.clean_transcript(words, sounds, 3)[0], line)
                sounds.append({"start": 2, "end": 2.5})
                self.assertEqual(dialogue.clean_transcript(words, sounds, 3)[0], words)
        self.assertFalse(dialogue.clean_transcript([word("Thanks!", 0, 0.5)], [], 1)[0])

    def test_reread_only_padded_gaps_and_map_back_to_source(self):
        with tempfile.TemporaryDirectory() as d:
            src = Path(d) / "source.wav"
            with wave.open(str(src), "wb") as stream:
                stream.setparams((1, 2, 24000, 0, "NONE", ""))
                stream.writeframes(b"\0\0" * 24000 * 10)
            words = [word("First", 0, 1), word("middle", 6, 7), word("last", 9, 10)]
            sounds = [{"start": a, "end": b, "peakDbfs": -18, "meanDbfs": -22}
                      for a, b in [(0, 1), (4, 5.2), (6, 7), (8, 8.5), (9, 10)]]
            def decode(path, workdir):
                with wave.open(str(path)) as stream:
                    self.assertAlmostEqual(stream.getnframes() / stream.getframerate(), 3.9)
                return [word("missed", 0.3, 1.5), word("noise", 2, 2.3), word("also", 3.1, 3.6)], "mock"
            with patch.object(cut, "transcribe", side_effect=decode) as read:
                found = cut.recover_words(src, words, sounds, 10)
            read.assert_called_once()
            self.assertEqual(found, [words[0], word("missed", 4, 5.2), words[1], word("also", 8, 8.5), words[2]])
