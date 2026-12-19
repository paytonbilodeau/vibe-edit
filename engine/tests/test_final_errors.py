import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


class FinalErrors(unittest.TestCase):
    def test_invalid_inputs_name_the_cause_on_one_line(self):
        with tempfile.TemporaryDirectory() as directory:
            broken = Path(directory) / "broken.json"
            broken.write_text("{")
            cases = [
                ("qa_checks", ["sample.mp4", "--layout", str(broken)]),
                ("color_grade", ["sample.mp4", "--look", "{"]),
                ("deliver", ["chapters", "--words", str(broken)]),
            ]
            for module, args in cases:
                with self.subTest(module=module):
                    result = subprocess.run([sys.executable, "-m", f"engine.{module}", *args],
                                            text=True, capture_output=True, timeout=15)
                    self.assertEqual(result.returncode, 1)
                    self.assertEqual(len(result.stderr.splitlines()), 1, result.stderr)
                    self.assertRegex(result.stderr, r"ERROR Could not .*?Expecting")
