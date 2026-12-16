"""Contract checks for the engine output that diagnostics reads. Run: python3 -m unittest engine.tests.test_ops -v"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
REQUIRED = {"ffmpeg", "ffprobe", "python3", "node"}


def _setup_check(env: dict[str, str]) -> dict:
    out = subprocess.run(
        [sys.executable, "-m", "engine.setup_tools", "check", "--grouped"],
        cwd=ROOT, env=env, capture_output=True, text=True, timeout=120, check=True,
    )
    lines = [line for line in out.stdout.splitlines() if line.strip()]
    return json.loads(lines[-1])


class SetupCheckContract(unittest.TestCase):
    def test_tools_have_the_fields_diagnostics_reads(self) -> None:
        data = _setup_check({**os.environ, "VIBE_EDIT_TRANSCRIBER": "none"})
        tools = data["tools"]
        self.assertIsInstance(tools, list)
        self.assertTrue(tools)
        for tool in tools:
            self.assertIsInstance(tool["id"], str)
            self.assertIsInstance(tool["installed"], bool)
            self.assertIsInstance(tool["required"], bool)
        required = {t["id"] for t in tools if t["required"]}
        self.assertTrue(REQUIRED <= required, required)

    def test_missing_required_tools_are_reported(self) -> None:
        with tempfile.TemporaryDirectory() as empty:
            env = {"PATH": empty, "HOME": empty, "VIBE_EDIT_TRANSCRIBER": "none", "PYTHONPATH": str(ROOT)}
            data = _setup_check(env)
        by_id = {t["id"]: t for t in data["tools"]}
        self.assertFalse(by_id["ffmpeg"]["installed"])
        self.assertTrue(by_id["ffmpeg"]["required"])


if __name__ == "__main__":
    unittest.main()
