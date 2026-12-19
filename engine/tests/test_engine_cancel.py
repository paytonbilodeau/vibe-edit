"""Verify a real SIGTERM unwinds both engine scratch directories."""

import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


@unittest.skipIf(os.name == "nt", "Windows taskkill does not deliver POSIX signals")
class CancellationTests(unittest.TestCase):
    def test_terminate_unwinds_temp_directories(self):
        for module, args, function in (("audio_master", ["clip", "--out", "out.mp4"], "master"),
                                       ("compose", ["render", "doc", "--out", "out.mp4"], "render_plan")):
            with self.subTest(module=module), tempfile.TemporaryDirectory() as directory:
                script = f"""
import os, signal, tempfile
from pathlib import Path
from engine import {module} as engine

def interrupted(*args, **kwargs):
    with tempfile.TemporaryDirectory(dir={directory!r}) as tmp:
        (Path(tmp) / 'mix.wav').write_bytes(b'scratch')
        os.kill(os.getpid(), signal.SIGTERM)

engine.load_doc = lambda path: {{}}
engine.{function} = interrupted
engine.main()
"""
                proc = subprocess.run([sys.executable, "-c", script, *args], capture_output=True, timeout=15)
                self.assertEqual(proc.returncode, 143, proc.stderr)
                self.assertEqual(list(Path(directory).iterdir()), [])
