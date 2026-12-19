"""Verify a real SIGTERM unwinds both engine scratch directories."""

import json
import os
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

from engine.common import ffmpeg

ROOT = Path(__file__).resolve().parents[2]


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

    def test_terminating_a_real_render_removes_its_scratch_folder(self):
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory)
            scratch = work / "scratch"
            scratch.mkdir()
            clip = work / "clip.mp4"
            ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=20", "-f", "lavfi",
                    "-i", "sine=f=220:d=20", "-c:v", "libx264", "-preset", "ultrafast",
                    "-c:a", "aac", "-shortest", str(clip)])
            plan = work / "plan.json"
            plan.write_text(json.dumps({"source": str(clip), "edits": []}))
            env = {**os.environ, "TMPDIR": str(scratch), "VIBE_EDIT_HOME": str(work / "home")}
            proc = subprocess.Popen([sys.executable, "-m", "engine.compose", "render", str(plan),
                                     "--out", str(work / "out.mp4"), "--wav", str(work / "out.wav"),
                                     "--target-lufs", "-16"],
                                    cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            try:
                seen = []
                deadline = time.monotonic() + 30
                while time.monotonic() < deadline and proc.poll() is None:
                    seen = [p for p in scratch.iterdir() if p.name.startswith("vibe-compose-")]
                    if seen and (work / "out.mp4").exists():
                        break
                    time.sleep(0.05)
                self.assertTrue(seen and proc.poll() is None, "the render ended before it could be cancelled")
                proc.send_signal(signal.SIGTERM)
                _, err = proc.communicate(timeout=15)
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.communicate()
            self.assertEqual(proc.returncode, 143, err)
            # The encoder choice cache may stay; no scratch folder of the render may.
            self.assertEqual([p.name for p in scratch.iterdir() if p.name != "vibe-edit"], [])
            self.assertFalse(seen[0].exists())
