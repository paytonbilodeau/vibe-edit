"""Speech recovery and source analysis, without downloading a model."""
import os
import sys
import tempfile
import unittest
import wave
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from engine import cut_engine as cut, dialogue


def word(text, a, b):
    return {"word": text, "start": a, "end": b, "confidence": 0.98}


class TranscriptTests(unittest.TestCase):
    def test_decoder_carries_earlier_text_can_retry_and_skips_nothing(self):
        seen = {}

        def decode(path, *, path_or_hf_repo, word_timestamps, condition_on_previous_text=True,
                   temperature=(0.0, 0.2), hallucination_silence_threshold=None):
            seen.update(context=condition_on_previous_text, temperature=temperature,
                        skip=hallucination_silence_threshold)
            return {"segments": []}

        with patch.dict(sys.modules, mlx_whisper=SimpleNamespace(transcribe=decode)), \
                patch.dict(os.environ, VIBE_EDIT_TRANSCRIBER="mlx-whisper"):
            self.assertEqual(cut.transcribe(Path("voice.wav"), Path(".")), ([], "mlx-whisper"))
        # Earlier text keeps commas and full stops steady, and the marker rules read them. A marker
        # said alone after a pause must not be skipped as a possible hallucination.
        self.assertEqual(seen, {"context": True, "temperature": (0.0, 0.2), "skip": None})
        self.assertEqual(cut.TRANSCRIBE_OPTIONS, "context=on;temperature=fallback;silence-skip=off")

    def test_unsupported_tail_and_silence_phrases(self):
        line = [word("Total", 0, 0.3), word("five.", 0.3, 0.6)]
        for text in ("Five!", "Thanks.", "You.", "Please subscribe.", "Captions by editor"):
            words = line + [word(text, 2, 2.5)]
            sounds = [{"start": 0, "end": 0.6}]
            with self.subTest(text=text):
                self.assertEqual(dialogue.clean_transcript(words, sounds, 3)[0], line)
                sounds.append({"start": 2, "end": 2.5})
                self.assertEqual(dialogue.clean_transcript(words, sounds, 3)[0], words)
        self.assertFalse(dialogue.clean_transcript([word("Thanks!", 0, 0.5)], [], 1)[0])

    def test_reread_only_padded_gaps_and_map_back_to_source(self):
        with tempfile.TemporaryDirectory() as d:
            src = Path(d) / "source.wav"
            with wave.open(str(src), "wb") as stream:
                stream.setparams((1, 2, 24000, 0, "NONE", ""))
                stream.writeframes(b"\0\0" * 24000 * 10)
            words = [word("First", 0, 1), word("middle", 6, 7), word("last", 9, 10)]
            sounds = [{"start": a, "end": b, "peakDbfs": -18, "meanDbfs": -22}
                      for a, b in [(0, 1), (4, 5.2), (6, 7), (8, 8.5), (9, 10)]]
            def decode(path, workdir):
                with wave.open(str(path)) as stream:
                    self.assertAlmostEqual(stream.getnframes() / stream.getframerate(), 3.9)
                return [word("missed", 0.3, 1.5), word("noise", 2, 2.3), word("also", 3.1, 3.6)], "mock"
            with patch.object(cut, "transcribe", side_effect=decode) as read:
                found = cut.recover_words(src, words, sounds, 10)
            read.assert_called_once()
            self.assertEqual(found, [words[0], word("missed", 4, 5.2), words[1], word("also", 8, 8.5), words[2]])


class CacheTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.src = self.root / "speech.wav"
        with wave.open(str(self.src), "wb") as out:
            out.setparams((1, 2, 24000, 0, "NONE", ""))
            out.writeframes(b"\0\0" * 4800 + b"\x00\x20" * 14400 + b"\0\0" * 4800)
        env = patch.dict(os.environ, VIBE_EDIT_HOME=str(self.root), VIBE_EDIT_TRANSCRIBER="faster-whisper",
                         VIBE_WHISPER_MODEL="small")
        env.start()
        self.addCleanup(env.stop)

    def run_cut(self, level="balanced"):
        return cut.first_cut(self.src, self.root / level, level, do_render=False)

    def test_new_pace_reuses_speech_but_source_and_model_changes_do_not(self):
        with patch.object(cut, "_faster_whisper_transcribe", return_value=[word("Hello", 0.2, 0.8)]) as read:
            first = self.run_cut()
            second = self.run_cut("tight")
            self.assertEqual(first["words"], second["words"])
            self.assertEqual(read.call_count, 1)
            self.assertTrue(second["transcriptCached"])
            os.environ["VIBE_WHISPER_MODEL"] = "medium"
            self.run_cut()
            self.assertEqual(read.call_count, 2)
            os.utime(self.src, (12345, 12345))
            self.run_cut()
            self.assertEqual(read.call_count, 3)
            # words decoded with other options are never reused
            with patch.object(cut, "TRANSCRIBE_OPTIONS", "context=off"):
                self.run_cut()
            self.assertEqual(read.call_count, 4)

    def test_failure_reason_is_visible_and_failure_is_not_cached(self):
        with patch.object(cut, "_faster_whisper_transcribe", side_effect=RuntimeError("model missing")) as read, \
                patch.object(cut, "log") as log:
            first = self.run_cut()
            self.run_cut()
            self.assertEqual(read.call_count, 2)
            self.assertIn("model missing", first["transcriberReason"])
            self.assertIn("model missing", str(log.call_args_list))

    def test_first_cut_populates_levels_for_every_consumer(self):
        with patch.object(cut, "_faster_whisper_transcribe", return_value=[word("Hello", 0.2, 0.8)]), \
                patch.object(cut, "extract_analysis", wraps=cut.extract_analysis) as extract:
            initial = self.run_cut()
            self.run_cut("tight")
            ranges, words = initial["cutRanges"], initial["words"]
            first = cut.audit_joins(self.src, ranges, words)
            cut.review_ranges(self.src, ranges, words)
            cut.tighten_range(self.src, ranges, words, 0, 1)
            cut.recut_join_metrics(self.src, ranges, words, self.root)
            self.assertEqual(extract.call_count, 1)
            entry = next((self.root / "cache" / "cuts").glob("levels-*"))
            entry.write_bytes(entry.read_bytes()[:32])
            self.assertEqual(cut.audit_joins(self.src, ranges, words), first)
            self.assertEqual(extract.call_count, 2)
            self.src.touch()
            os.utime(self.src, (23456, 23456))
            cut.audit_joins(self.src, ranges, words)
            self.assertEqual(extract.call_count, 3)

    def test_delayed_audio_uses_the_video_clock(self):
        src = self.root / "late.mkv"
        cut.ffmpeg(["-f", "lavfi", "-i", "testsrc2=size=160x90:rate=24:duration=2",
                    "-itsoffset", "0.7", "-f", "lavfi", "-i", "sine=f=6000:d=1",
                    "-c:a", "pcm_s16le", "-c:v", "ffv1", str(src)])
        full, high, win, levels = cut._analysis_levels(src, self.root)
        for band in (full, high):
            self.assertLess(max(band[:120]), -80)
            self.assertGreater(max(band[150:170]), -40)
        self.assertAlmostEqual(levels["sounds"][0]["start"], 0.7, delta=win + 1e-9)

    def test_edge_batch_keeps_order_and_local_thresholds(self):
        src = self.root / "levels.wav"
        cut.ffmpeg(["-f", "lavfi", "-i", "sine=d=1,adelay=1400,apad=pad_dur=2,aloop=loop=1:size=194040", str(src)])
        edges = [{"t": t, "lo": t - 0.2, "hi": t + 0.2, "reach": 0.08, "from": t - 0.3}
                 for t in (6.1, 1.35, 2.36, 1.35)]
        expected = [cut.quiet_edges(src, [e], 30)[0] for e in edges]
        with patch.object(cut, "ffmpeg", wraps=cut.ffmpeg) as ff:
            self.assertEqual(cut.quiet_edges(src, edges, 30), expected)
            self.assertEqual(ff.call_count, 1)
