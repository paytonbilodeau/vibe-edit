import json
import os
import shlex
import sys
import tempfile
import unittest
import wave
from pathlib import Path
from unittest.mock import patch

from engine import recognizer
from engine.common import EngineError


class Command(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.wav = Path(tmp.name) / "test file.wav"
        with wave.open(str(self.wav), "wb") as w:
            w.setparams((1, 2, 8000, 0, "NONE", ""))
            w.writeframes(bytes(16000))

    def decode(self, script, args="", timeout=5):
        cmd = shlex.join([sys.executable, "-c", script]) + args
        with patch.dict(os.environ, VIBE_EDIT_TRANSCRIBER_COMMAND=cmd):
            return recognizer.decode(self.wav, "es", timeout)

    def test_good(self):
        for args in [" {language} {wav}", " {language}"]:
            language, words = self.decode('import sys,json,wave; wave.open(sys.argv[2]).close(); '
                'print(json.dumps(dict(language=sys.argv[1],words=[dict(text="hola",start=0,end=1)])))', args)
            self.assertEqual((language, words[0]["word"]), ("es", "hola"))

    def test_errors(self):
        for script, match in [('exit(7)', 'exit.*7'), ('print("bad json")', 'bad json'),
                              ('import time;time.sleep(10)', 'timed out')]:
            with self.subTest(script=script), self.assertRaisesRegex(EngineError, match):
                self.decode(script, timeout=.15 if 'sleep' in script else 5)

    def test_bad_word(self):
        for field, value in [('start', True), ('start', .8), ('end', 2), ('confidence', -1), ('text', '')]:
            word = dict(text="hello", start=.2, end=.7)
            word[field] = value
            data = json.dumps(dict(language="en", words=[word]))
            with self.assertRaisesRegex(EngineError, "words.*0"):
                self.decode(f"print({data!r})")

    @unittest.skipIf(os.name == "nt", "Windows jobs use taskkill")
    def test_cancel(self):
        import subprocess
        marker = self.wav.with_suffix(".pid")
        script = 'import os,sys,time;print(os.getpid(), file=open(sys.argv[1],"w"));time.sleep(30)'
        command = shlex.join([sys.executable, "-c", script, str(marker)])
        engine = ('from engine.common import install_cancel_handler; install_cancel_handler(); '
                  'from engine.recognizer import decode; import sys; decode(sys.argv[1],"auto")')
        with subprocess.Popen([sys.executable, "-c", engine, str(self.wav)],
                              env=dict(os.environ, VIBE_EDIT_TRANSCRIBER_COMMAND=command)) as p:
            import time
            for _ in range(200):
                if marker.exists() and marker.stat().st_size:
                    break
                time.sleep(.01)
            p.terminate()
            self.assertEqual(p.wait(timeout=3), 143)
            with self.assertRaises(ProcessLookupError):
                os.kill(int(marker.read_text()), 0)
