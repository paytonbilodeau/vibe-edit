"""The bench report says which speech recognizer a first cut would use, without loading a model."""

from __future__ import annotations

import unittest

from engine import bench


def finder(*installed: str):
    return lambda name: object() if name in installed else None


class SpeechBackendTest(unittest.TestCase):
    def test_follows_the_order_the_first_cut_uses(self) -> None:
        both = finder("mlx_whisper", "faster_whisper")
        self.assertEqual(bench.speech_backend({}, both, lambda _: None),
                         {"backend": "mlx-whisper", "model": "mlx-community/whisper-large-v3-turbo"})
        self.assertEqual(bench.speech_backend({}, finder("faster_whisper"), lambda _: None),
                         {"backend": "faster-whisper", "model": "small"})

    def test_a_named_model_and_a_named_backend_are_respected(self) -> None:
        both = finder("mlx_whisper", "faster_whisper")
        env = {"VIBE_EDIT_TRANSCRIBER": "faster-whisper", "VIBE_WHISPER_MODEL": "medium"}
        self.assertEqual(bench.speech_backend(env, both, lambda _: None), {"backend": "faster-whisper", "model": "medium"})

    def test_whisper_cli_needs_its_model_path(self) -> None:
        none = finder()
        cli = lambda _: "/usr/local/bin/whisper-cli"
        self.assertEqual(bench.speech_backend({"VIBE_WHISPER_CPP_MODEL": "/models/ggml-small.bin"}, none, cli),
                         {"backend": "whisper-cli", "model": "/models/ggml-small.bin"})
        self.assertEqual(bench.speech_backend({}, none, cli)["backend"], "acoustic")

    def test_sound_only_says_why(self) -> None:
        off = bench.speech_backend({"VIBE_EDIT_TRANSCRIBER": "none"}, finder("mlx_whisper"), lambda _: None)
        self.assertEqual(off["backend"], "acoustic")
        self.assertIn("VIBE_EDIT_TRANSCRIBER", off["reason"])
        missing = bench.speech_backend({}, finder(), lambda _: None)
        self.assertEqual(missing["backend"], "acoustic")
        self.assertIn("vibe-edit setup", missing["reason"])

    def test_ffmpeg_version_is_the_number_from_the_first_line(self) -> None:
        self.assertEqual(bench.ffmpeg_version("ffmpeg version 7.1.1 Copyright (c) 2000-2025 the FFmpeg developers\nbuilt with"), "7.1.1")
        self.assertEqual(bench.ffmpeg_version("ffmpeg version n6.0-12-gabc Copyright"), "n6.0-12-gabc")
        self.assertEqual(bench.ffmpeg_version(""), "unknown")


if __name__ == "__main__":
    unittest.main()
