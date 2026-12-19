import unittest
from engine.mic_source import fit
from engine.common import EngineError


class Mic(unittest.TestCase):
    def test_drift(self):
        with self.assertRaisesRegex(EngineError, "30.0 ms"):
            fit([(1, .1, .9), (5, .112, .92), (9, .124, .96)], 10, 30)
        self.assertAlmostEqual(fit([(1, .1, .9), (5, .1, .92), (9, .1, .96)], 10, 30)[0], .1)
