"""Cancelling an install stops the installer it started, even one running in its own session."""

from __future__ import annotations

import os
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]

# The engine side of an install: StepRunner runs a long installer step that records its process id.
ENGINE = r'''
import sys
from engine import setup_tools as st
getattr(st, "install_cancel_handlers", lambda: None)()
step = "import os, sys, time; open(sys.argv[1], 'w').write(str(os.getpid())); time.sleep(60)"
st.StepRunner(st.System(), lambda line: None).run([sys.executable, "-c", step, sys.argv[1]])
'''


def alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    state = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()
    return bool(state) and not state.startswith("Z")


@unittest.skipIf(os.name != "posix", "POSIX process groups")
class CancelInstallTest(unittest.TestCase):
    def test_stopping_the_engine_group_also_stops_the_installer(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pidfile = Path(tmp) / "installer.pid"
            env = {**os.environ, "PYTHONPATH": str(ROOT)}
            engine = subprocess.Popen([sys.executable, "-c", ENGINE, str(pidfile)], cwd=ROOT, env=env, start_new_session=True)
            installer = 0
            try:
                deadline = time.monotonic() + 30
                while not (pidfile.exists() and pidfile.read_text().strip()):
                    self.assertLess(time.monotonic(), deadline, "the installer step did not start")
                    self.assertIsNone(engine.poll(), "the engine exited early")
                    time.sleep(0.05)
                installer = int(pidfile.read_text())
                # What the server does on cancel: SIGTERM to the engine's process group.
                os.killpg(engine.pid, signal.SIGTERM)
                engine.wait(timeout=10)
                deadline = time.monotonic() + 5
                while alive(installer) and time.monotonic() < deadline:
                    time.sleep(0.05)
                self.assertFalse(alive(installer), "the installer kept running after the cancel")
            finally:
                for pid in (installer, engine.pid):
                    if pid and alive(pid):
                        try:
                            os.killpg(pid, signal.SIGKILL)
                        except OSError:
                            pass
                if engine.poll() is None:
                    engine.kill()
                    engine.wait()

    def test_stop_installers_ends_the_whole_group(self) -> None:
        from engine import setup_tools as st
        if not hasattr(st, "stop_installers"):
            self.fail("stop_installers is missing")
        with tempfile.TemporaryDirectory() as tmp:
            pidfile = Path(tmp) / "child.pid"
            # The step ignores SIGTERM and starts a child in the same group, so only the escalation ends both.
            step = ("import os, signal, subprocess, sys, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); "
                    "c = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)']); "
                    "open(sys.argv[1], 'w').write(str(c.pid)); time.sleep(60)")
            runner = st.StepRunner(st.System(), lambda line: None)
            import threading
            th = threading.Thread(target=runner.run, args=([sys.executable, "-c", step, str(pidfile)],), daemon=True)
            th.start()
            deadline = time.monotonic() + 30
            while not (pidfile.exists() and pidfile.read_text().strip()):
                self.assertLess(time.monotonic(), deadline, "the step did not start")
                time.sleep(0.05)
            grandchild = int(pidfile.read_text())
            t0 = time.monotonic()
            st.stop_installers(grace=0.5)
            th.join(timeout=10)
            self.assertFalse(th.is_alive())
            self.assertLess(time.monotonic() - t0, 6)
            deadline = time.monotonic() + 5
            while alive(grandchild) and time.monotonic() < deadline:
                time.sleep(0.05)
            self.assertFalse(alive(grandchild))


if __name__ == "__main__":
    unittest.main()
