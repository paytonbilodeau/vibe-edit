import os
import sys
import tempfile
import unittest
import wave
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from engine import cut_engine as cut


class Language(unittest.TestCase):
    def test_backends(self):
        mlx = Mock(return_value={"language": "es", "segments": []})
        fw = Mock(return_value=([], SimpleNamespace(language="es")))
        modules = dict(mlx_whisper=SimpleNamespace(transcribe=mlx),
                       faster_whisper=SimpleNamespace(WhisperModel=lambda *a, **k: SimpleNamespace(transcribe=fw)))
        with patch.dict(sys.modules, modules), patch.dict(os.environ, VIBE_WHISPER_DEVICE="cpu"):
            for backend, fn in [("mlx-whisper", mlx), ("faster-whisper", fw)]:
                os.environ["VIBE_EDIT_TRANSCRIBER"] = backend
                self.assertEqual(cut.transcribe(Path("a"), Path("."), language="es")[1], backend)
                self.assertEqual(fn.call_args.kwargs["language"], "es")
        with tempfile.TemporaryDirectory() as folder, patch.object(cut, "ffmpeg"), patch.object(cut, "run") as run:
            root = Path(folder)
            run.side_effect = lambda args: (root / "whisper.json").write_text("{}")
            cut._whisper_cli_transcribe("cli", "model", root / "a", root, language="de")
            args = run.call_args.args[0]
            self.assertEqual(args[args.index("-l") + 1], "de")

    def test_language_cache_and_rules(self):
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, VIBE_EDIT_HOME=folder,
                VIBE_EDIT_TRANSCRIBER="mlx-whisper"):
            root = Path(folder)
            src = root / "source.wav"
            with wave.open(str(src), "wb") as w:
                w.setparams((1, 2, 24000, 0, "NONE", ""))
                w.writeframes((b"\0\0"*12000 + b"\x00\x20"*12000)*3)
            words = [dict(word=t, start=i+.5, end=i+1) for i,t in enumerate(["Hola", "um", "fin"])]
            decode = Mock(return_value={"language": "es", "segments": [{"words": words}]})
            def read(code):
                return cut.first_cut(src, root, language=code, do_render=False, remove_fillers=True)
            with patch.dict(sys.modules, mlx_whisper=SimpleNamespace(transcribe=decode)):
                self.assertTrue(any(m["reason"] == "filler" for m in read("en")["markers"]))
                for code in ("es", "auto", "auto"):
                    result = read(code)
                    self.assertEqual(result["language"], "es")
                    self.assertEqual(result["languageDetected"], code == "auto")
                    self.assertFalse(any(m["reason"] == "filler" for m in result["markers"]))
                    self.assertEqual(len(result["notes"]), 1)
                self.assertTrue(result["transcriptCached"])
                self.assertEqual(decode.call_count, 3)
