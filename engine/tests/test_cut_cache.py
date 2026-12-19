"""Upkeep of the saved words and levels: old and oversized entries go, nothing else is touched."""
import os
import tempfile
import time
import unittest
import wave
from pathlib import Path
from unittest.mock import patch

from engine import cut_engine as cut

DAY = 86400.0


def name(kind: str, n: int) -> str:
    return f"{kind}-{n:064x}"


class PruneCacheTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name)
        self.cuts = self.home / "cache" / "cuts"
        self.cuts.mkdir(parents=True)
        self.now = time.time()

    def entry(self, filename: str, age_days: float, size: int = 100) -> Path:
        path = self.cuts / filename
        path.write_bytes(b"x" * size)
        when = self.now - age_days * DAY
        os.utime(path, (when, when))
        return path

    def prune(self, **options):
        return cut.prune_cache(self.home, now=self.now, **options)

    def test_entries_unused_for_thirty_days_go(self):
        old_words = self.entry(name("words-v2", 1), 31)
        old_levels = self.entry(name("levels-v2", 2), 45)
        recent = self.entry(name("words-v2", 3), 29)
        result = self.prune()
        self.assertFalse(old_words.exists() or old_levels.exists())
        self.assertTrue(recent.exists())
        self.assertEqual(result["removed"], 2)

    def test_oldest_go_until_the_folder_is_under_the_cap(self):
        files = [self.entry(name("levels-v2", n), age_days=10 - n, size=400) for n in range(5)]
        result = self.prune(max_bytes=1000)
        self.assertEqual([f.exists() for f in files], [False, False, False, True, True])
        self.assertEqual(result["bytes"], 800)

    def test_an_entry_used_in_the_last_hour_is_never_dropped_for_size(self):
        older = self.entry(name("levels-v2", 1), age_days=2, size=400)
        current = self.entry(name("levels-v2", 2), age_days=0, size=5000)
        self.prune(max_bytes=1000)
        self.assertFalse(older.exists())
        self.assertTrue(current.exists())

    def test_only_its_own_files_are_removed(self):
        strangers = [self.entry("notes.txt", 90), self.entry("words-v2-short", 90),
                     self.entry(name("frames-v1", 1), 90), self.entry(name("words-v2", 1) + ".bak", 90)]
        folder = self.cuts / name("words-v2", 9)
        folder.mkdir()
        os.utime(folder, (self.now - 90 * DAY, self.now - 90 * DAY))
        self.prune(max_bytes=0)
        self.assertTrue(all(path.exists() for path in strangers))
        self.assertTrue(folder.is_dir())

    def test_links_are_not_followed_or_removed(self):
        outside = self.home / "outside"
        outside.mkdir()
        target = outside / name("words-v2", 1)
        target.write_bytes(b"keep")
        os.utime(target, (self.now - 90 * DAY, self.now - 90 * DAY))
        link = self.cuts / name("words-v2", 2)
        link.symlink_to(target)
        linked_folder = self.cuts / "tmpabcdefgh"
        linked_folder.symlink_to(outside, target_is_directory=True)
        self.prune(max_bytes=0)
        self.assertTrue(target.exists() and link.is_symlink() and linked_folder.is_symlink())

    def test_a_linked_cache_folder_is_left_alone(self):
        real = self.home / "elsewhere"
        real.mkdir()
        old = real / name("words-v2", 1)
        old.write_bytes(b"x")
        os.utime(old, (self.now - 90 * DAY, self.now - 90 * DAY))
        self.cuts.rmdir()
        self.cuts.symlink_to(real, target_is_directory=True)
        self.prune()
        self.assertTrue(old.exists())

    def test_work_folder_left_by_a_stopped_job_goes_after_a_day(self):
        stale, fresh, foreign = self.cuts / "tmpabcd1234", self.cuts / "tmpwxyz5678", self.cuts / "tmpqrst9012"
        for folder in (stale, fresh, foreign):
            folder.mkdir()
            (folder / "entry").write_bytes(b"half written")
        (foreign / "other.txt").write_text("not ours")
        for folder in (stale, foreign):
            os.utime(folder, (self.now - 2 * DAY, self.now - 2 * DAY))
        self.prune()
        self.assertFalse(stale.exists())
        self.assertTrue(fresh.is_dir() and (fresh / "entry").exists())
        self.assertTrue((foreign / "other.txt").exists())

    def test_a_failure_is_logged_and_never_raised(self):
        self.entry(name("words-v2", 1), 90)
        with patch.object(cut.os, "scandir", side_effect=PermissionError("denied")), patch.object(cut, "log") as log:
            result = self.prune()
        self.assertEqual(result["removed"], 0)
        self.assertIn("denied", log.call_args.args[0])
        self.assertEqual(cut.prune_cache(self.home / "missing")["removed"], 0)


class CacheUseTest(unittest.TestCase):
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
        self.cuts = self.root / "cache" / "cuts"

    def run_cut(self):
        words = [{"word": "Hello", "start": 0.2, "end": 0.8, "probability": 0.9}]
        with patch.object(cut, "_faster_whisper_transcribe", return_value=words):
            return cut.first_cut(self.src, self.root / "out", "balanced", do_render=False)

    def test_reuse_marks_the_entries_as_used_and_a_cut_prunes_once(self):
        self.run_cut()
        entries = sorted(self.cuts.iterdir())
        self.assertEqual([p.name.split("-")[0] for p in entries], ["levels", "words"])
        long_ago = time.time() - 20 * DAY
        for path in entries:
            os.utime(path, (long_ago, long_ago))
        forgotten = self.cuts / name("words-v2", 7)
        forgotten.write_bytes(b"x")
        os.utime(forgotten, (time.time() - 40 * DAY,) * 2)
        with patch.object(cut, "prune_cache", wraps=cut.prune_cache) as prune:
            second = self.run_cut()
        self.assertTrue(second["transcriptCached"])
        self.assertEqual(prune.call_count, 1)
        self.assertFalse(forgotten.exists())
        for path in entries:
            self.assertLess(time.time() - path.stat().st_mtime, 60)

    def test_a_cut_still_finishes_when_upkeep_breaks(self):
        with patch.object(cut, "_prune_folder", side_effect=RuntimeError("boom")), patch.object(cut, "log"):
            result = self.run_cut()
        self.assertEqual(result["transcriber"], "faster-whisper")


if __name__ == "__main__":
    unittest.main()
