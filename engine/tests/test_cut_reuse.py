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
        for text in ("Five!", "Thanks.", "You.", "Please subscribe.", "Captions by editor", "Transcription by"):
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


    def reread(self, decoded, words=None, sounds=None):
        """recover_words on a 6 s file, with a recognizer that returns `decoded` for the reread clip."""
        with tempfile.TemporaryDirectory() as d:
            src = Path(d) / "source.wav"
            with wave.open(str(src), "wb") as stream:
                stream.setparams((1, 2, 24000, 0, "NONE", ""))
                stream.writeframes(b"\0\0" * 24000 * 6)
            words = words or [word("One", 0.2, 1.22), word("sentence.", 5.0, 5.6)]
            # the first word's label ends at 1.22 s but its sound runs on to 1.63 s; then a noise
            sounds = sounds or [{"start": a, "end": b, "peakDbfs": -18, "meanDbfs": -22}
                                for a, b in [(0.2, 1.63), (2.2, 3.4), (5.0, 5.6)]]
            lengths = []

            def decode(path, workdir):
                with wave.open(str(path)) as stream:
                    lengths.append(round(stream.getnframes() / stream.getframerate(), 3))
                return decoded, "mock"
            with patch.object(cut, "transcribe", side_effect=decode):
                return cut.recover_words(src, words, sounds, 6), words, lengths

    def test_reread_starts_after_the_sound_of_the_word_before(self):
        found, words, lengths = self.reread([word("missed", 0.4, 1.4)])
        # only the noise is read again (1.9 to 3.7 s), not the tail of "One"
        self.assertEqual(lengths, [1.8])
        self.assertEqual(found, [words[0], word("missed", 2.3, 3.3), words[1]])

    def test_reread_does_not_add_words_the_decoder_is_unsure_of(self):
        unsure = {"word": "you", "start": 0.5, "end": 0.82, "confidence": 0.255}
        found, words, _ = self.reread([unsure])
        self.assertEqual(found, words)
        found, words, _ = self.reread([word("real", 0.4, 0.8), {**unsure, "word": "maybe", "start": 0.9, "end": 1.3}])
        self.assertEqual([w["word"] for w in found], ["One", "real", "sentence."])

    def test_reread_does_not_add_a_stock_phrase(self):
        for line in (["Transcription", "by"], ["you"], ["Thanks", "for", "watching."]):
            decoded = [word(text, 0.4 + 0.3 * i, 0.65 + 0.3 * i) for i, text in enumerate(line)]
            with self.subTest(line=line):
                found, words, _ = self.reread(decoded)
                self.assertEqual(found, words)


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

    def test_fallback_transcript_is_not_kept_for_the_next_run(self):
        # with no backend named, the first one fails once (say its model cannot download) and the next answers
        os.environ["VIBE_EDIT_TRANSCRIBER"] = "auto"
        del os.environ["VIBE_WHISPER_MODEL"]
        heard = {"segments": [{"words": [{"word": " Hello", "start": 0.2, "end": 0.8, "probability": 0.9}]}]}
        down = SimpleNamespace(transcribe=Mock(side_effect=OSError("model download failed")))
        up = SimpleNamespace(transcribe=Mock(return_value=heard))
        with patch.object(cut, "_faster_whisper_transcribe", return_value=[word("Other", 0.2, 0.8)]) as second_choice:
            with patch.dict(sys.modules, mlx_whisper=down):
                first = self.run_cut()
            self.assertEqual((first["transcriber"], first["transcriptCached"]), ("faster-whisper", False))
            self.assertIn("model download failed", first["transcriberReason"])
            with patch.dict(sys.modules, mlx_whisper=up):
                again = self.run_cut()
                # the first choice's own words are the ones kept for later cuts
                third = self.run_cut("tight")
            self.assertEqual((again["transcriber"], again["transcriptCached"]), ("mlx-whisper", False))
            self.assertEqual([w["word"].strip() for w in again["words"]], ["Hello"])
            self.assertNotIn("transcriberReason", again)
            self.assertEqual((third["transcriber"], third["transcriptCached"]), ("mlx-whisper", True))
            self.assertEqual((up.transcribe.call_count, second_choice.call_count), (1, 1))

    def test_fresh_transcript_can_be_forced(self):
        with patch.object(cut, "_faster_whisper_transcribe", return_value=[word("Hello", 0.2, 0.8)]) as read:
            self.run_cut()
            again = cut.first_cut(self.src, self.root / "again", "balanced", do_render=False, fresh_transcript=True)
            self.assertEqual((read.call_count, again["transcriptCached"]), (2, False))
            with patch.dict(os.environ, VIBE_EDIT_FRESH_TRANSCRIPT="1"):
                self.run_cut()
            self.assertEqual(read.call_count, 3)
            self.assertTrue(self.run_cut()["transcriptCached"])
            self.assertEqual(read.call_count, 3)

    def test_same_size_and_time_with_other_content_is_a_new_source(self):
        with patch.object(cut, "_faster_whisper_transcribe", return_value=[word("Hello", 0.2, 0.8)]) as read:
            self.run_cut()
            stat = self.src.stat()
            data = bytearray(self.src.read_bytes())
            data[-2000:] = b"\x00\x10" * 1000
            self.src.write_bytes(data)
            os.utime(self.src, ns=(stat.st_atime_ns, stat.st_mtime_ns))
            self.assertEqual((self.src.stat().st_size, self.src.stat().st_mtime_ns), (stat.st_size, stat.st_mtime_ns))
            second = self.run_cut()
            self.assertEqual((read.call_count, second["transcriptCached"]), (2, False))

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
