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
