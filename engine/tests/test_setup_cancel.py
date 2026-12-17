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


# A cancel that arrives the moment an installer step has started, before the engine has listed it, and one
# that arrives while a finished step is being unlisted. Both land while the engine holds its step list.
AT_START = r'''
import os, signal, subprocess, sys
from engine import setup_tools as st
st.install_cancel_handlers()

class Started(subprocess.Popen):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        open(sys.argv[1], "w").write(str(self.pid))
        os.kill(os.getpid(), signal.SIGTERM)
        for _ in range(1000):
            pass

st.subprocess.Popen = Started
st.StepRunner(st.System(), lambda line: None).run([sys.executable, "-c", "import time; time.sleep(60)"])
print("finished without the cancel", flush=True)
'''

AT_FINISH = r'''
import os, signal, sys
from engine import setup_tools as st
st.install_cancel_handlers()

class Steps(set):
    def discard(self, item):
        os.kill(os.getpid(), signal.SIGTERM)
        for _ in range(1000):
            pass
        super().discard(item)

st._ACTIVE = Steps()
st.StepRunner(st.System(), lambda line: None).run([sys.executable, "-c", "pass"])
print("finished without the cancel", flush=True)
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

    def _engine_exits_on_cancel(self, script: str, pidfile: Path) -> subprocess.CompletedProcess:
        env = {**os.environ, "PYTHONPATH": str(ROOT)}
        engine = subprocess.Popen([sys.executable, "-c", script, str(pidfile)], cwd=ROOT, env=env, start_new_session=True,
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            out, err = engine.communicate(timeout=15)
        except subprocess.TimeoutExpired:
            for pid in (engine.pid, int(pidfile.read_text() or 0) if pidfile.exists() else 0):
                if pid:
                    try:
                        os.killpg(pid, signal.SIGKILL)
                    except OSError:
                        pass
            engine.communicate()
            self.fail("the engine hung on a cancel that arrived while it held its step list")
        return subprocess.CompletedProcess(engine.args, engine.returncode, out, err)

    def test_a_cancel_just_after_a_step_starts_stops_that_step(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pidfile = Path(tmp) / "installer.pid"
            res = self._engine_exits_on_cancel(AT_START, pidfile)
            installer = int(pidfile.read_text())
            try:
                self.assertEqual(res.returncode, 128 + signal.SIGTERM, res.stderr)
                self.assertNotIn("finished without the cancel", res.stdout)
                deadline = time.monotonic() + 5
                while alive(installer) and time.monotonic() < deadline:
                    time.sleep(0.05)
                self.assertFalse(alive(installer), "the step that had just started kept running after the cancel")
            finally:
                if alive(installer):
                    os.killpg(installer, signal.SIGKILL)

    def test_a_cancel_while_a_finished_step_is_unlisted_still_exits(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            res = self._engine_exits_on_cancel(AT_FINISH, Path(tmp) / "unused.pid")
            self.assertEqual(res.returncode, 128 + signal.SIGTERM, res.stderr)
            self.assertNotIn("finished without the cancel", res.stdout)

    def test_each_step_group_is_reported_while_it_runs(self) -> None:
        """The server lists these groups, so the app can stop an installer even if this engine cannot."""
        import io
        import json
        from contextlib import redirect_stderr
        from unittest import mock
        from engine import setup_tools as st
        with tempfile.TemporaryDirectory() as tmp:
            pidfile = Path(tmp) / "step.pid"
            step = "import os, sys; open(sys.argv[1], 'w').write(str(os.getpid()))"
            seen: list[str] = []
            err = io.StringIO()
            with mock.patch.object(st, "_CONTROL_TOKEN", "run-key"), redirect_stderr(err):
                res = st.StepRunner(st.System(), seen.append).run([sys.executable, "-c", step, str(pidfile)])
            self.assertEqual(res["code"], 0)
            pid = int(pidfile.read_text())
            prefix = "WORKER run-key "
            events = [json.loads(line[len(prefix):]) for line in err.getvalue().splitlines() if line.startswith(prefix)]
            self.assertEqual(events, [{"worker": pid, "state": "start"}, {"worker": pid, "state": "end"}])
            self.assertEqual(seen, [], "the report is not part of the step output")

    def test_a_step_never_sees_the_report_key(self) -> None:
        """The key is read once and removed, so a line a step prints that looks like a report stays step output."""
        import io
        import json
        from contextlib import redirect_stderr
        from unittest import mock
        from engine import setup_tools as st
        env = {**os.environ, "PYTHONPATH": str(ROOT), st.CONTROL_TOKEN_ENV: "run-key"}
        probe = "import json, os; from engine import setup_tools as st; print(json.dumps([st._CONTROL_TOKEN, os.environ.get(st.CONTROL_TOKEN_ENV)]))"
        out = subprocess.run([sys.executable, "-c", probe], env=env, cwd=ROOT, capture_output=True, text=True, check=True).stdout
        self.assertEqual(json.loads(out), ["run-key", None])
        with tempfile.TemporaryDirectory() as tmp:
            pidfile = Path(tmp) / "step.pid"
            step = ("import json, os, sys; open(sys.argv[1], 'w').write(str(os.getpid())); "
                    "fake = json.dumps({'worker': 4242, 'state': 'start'}); "
                    "key = os.environ.get('VIBE_EDIT_CONTROL_TOKEN', 'missing'); "
                    "print('WORKER ' + fake); print('WORKER guess ' + fake); print('WORKER ' + key + ' ' + fake)")
            seen: list[str] = []
            err = io.StringIO()
            with mock.patch.object(st, "_CONTROL_TOKEN", "run-key"), redirect_stderr(err):
                res = st.StepRunner(st.System(env=env), seen.append).run([sys.executable, "-c", step, str(pidfile)])
            self.assertEqual(res["code"], 0)
            pid = int(pidfile.read_text())
            prefix = "WORKER run-key "
            events = [json.loads(line[len(prefix):]) for line in err.getvalue().splitlines() if line.startswith(prefix)]
            self.assertEqual(events, [{"worker": pid, "state": "start"}, {"worker": pid, "state": "end"}])
            self.assertIn('WORKER missing {"worker": 4242, "state": "start"}', seen, "the step never sees the key")
            self.assertFalse(any("run-key" in line for line in seen))


class TaskkillTest(unittest.TestCase):
    """Windows stops a step with taskkill /T. Its exit status decides whether to force it and whether to warn."""

    def run_with(self, pid: int, force: bool, codes: list[int | None]) -> tuple[str | None, list[list[str]]]:
        from engine import setup_tools as st
        calls: list[list[str]] = []

        def run(cmd: list[str]) -> int | None:
            calls.append(cmd)
            return codes.pop(0) if codes else 0
        return st._taskkill_tree(pid, force, run), calls

    def test_exit_status_decides_retry_and_warning(self) -> None:
        polite = ["taskkill", "/PID", "42", "/T"]
        forced = [*polite, "/F"]
        self.assertEqual(self.run_with(42, False, [0]), (None, [polite]))
        # A polite request taskkill refuses is sent again with /F.
        self.assertEqual(self.run_with(42, False, [1, 0]), (None, [polite, forced]))
        # Nothing left to stop is not a failure.
        self.assertEqual(self.run_with(42, True, [128]), (None, [forced]))
        warning, calls = self.run_with(42, True, [1])
        self.assertEqual(calls, [forced])
        self.assertIn("Could not stop process 42", warning or "")
        self.assertIn("exited 1", warning or "")
        warning, calls = self.run_with(42, False, [1, None])
        self.assertEqual(calls, [polite, forced])
        self.assertIn("did not start", warning or "")


if __name__ == "__main__":
    unittest.main()
