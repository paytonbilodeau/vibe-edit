"""First-cut engine: analyze, detect retakes/mistakes, pick best takes, protect articulations, render in one pass.

Pipeline
  1. ffprobe the source and extract two analysis WAVs in one decode: 24 kHz mono, and the same
     signal high-passed at 5 kHz (energy above 5 kHz drives breath, fricative, and release checks).
  2. Transcribe with the first installed backend (mlx-whisper, faster-whisper, whisper-cli).
     With none installed the engine runs purely acoustic on sounddet, so it always works.
  3. Realign mis-timed short/numeric words to real acoustic speech islands.
  4. Detect spoken filming markers ("cut cut", "full stop restart", restart phrases such as
     "let me redo that"; the single words "cut" and "again" and "command ... command" only when
     they are listed in the markers), automatic repeated takes & false starts (grouping takes and
     selecting the highest-scoring cleanest take), stutters, isolated verbal fillers, protected
     non-speech media, and breaths.
  5. Articulation-safe boundary padding & stop-closure lookahead: protects soft word onsets,
     trailing consonant releases (/t/, /k/, /p/, /s/, /sh/, /ch/, /d/), and natural decay using
     room-tone-adaptive level thresholds so Tight pacing never clips word endings.
  6. Snap kept ranges to the frame grid inside exclusions, drop sub-frame slivers, and render with ONE
     filter_complex pass so audio and video share identical segment lengths with zero drift.

Usage
  python3 -m engine.cut_engine cut INPUT --level tight --out DIR [--no-render]
  python3 -m engine.cut_engine render INPUT --ranges ranges.json --out DIR
  python3 -m engine.cut_engine audit INPUT --ranges ranges.json
  python3 -m engine.cut_engine check-repeats --ranges ranges.json
  python3 -m engine.cut_engine quiet-edges INPUT --edges edges.json --fps 30
"""

from __future__ import annotations

import argparse
import bisect
import difflib
import hashlib
import importlib.util
import json
import math
import os
import re
import string
import sys
import tempfile
import time
import wave
from array import array
from itertools import groupby
from pathlib import Path
from typing import Any

from engine import dialogue, encode_choice, sounddet, speech_blocks
from engine.common import (FFMPEG, EngineError, audio_encoder_args, emit, ffmpeg, log, probe, progress, run,
                           video_encoder_args, which, write_json)

LEVELS: dict[str, dict[str, Any]] = {
    # Short form on camera. Every pause of 0.15 s or more inside speech is cut, leaving 10 ms after the
    # last sound and 10 ms before the next one (40 ms before a breathy onset). Every inhale between
    # phrases goes. Fillers and look-alike takes are listed for review instead of removed.
    "tight": {
        "pause_floor": 0.15,   # pauses at least this long are cut
        "pause_keep": 0.0,     # quiet left in each cut pause on top of the edge margins
        "head": 0.010,         # margin before the first sustained sound of a piece
        "head_soft": 0.040,    # ... before a breathy or hissed onset (h, wh, f, s, sh, th)
        "tail": 0.010,         # margin after the last sustained sound (releases are kept separately)
        "breaths": "remove",   # remove | most | keep
        "fillers": "propose",  # remove | propose | keep
        "retakes": "auto",     # auto | propose | remove | off
        "end_air": 0.08,       # air after the final word of the video
        "min_cut": 0.10,       # never make a jump cut that saves less than this
    },
    # Long form. Pauses under 0.30 s stay as spoken; a longer one becomes a 0.20 s beat. Breaths go,
    # except one that leads into a new thought after a full stop.
    "balanced": {
        "pause_floor": 0.30,
        "pause_keep": 0.20,
        "head": 0.100,         # head + tail = the 0.20 s beat between two lines
        "head_soft": 0.120,
        "tail": 0.100,
        "breaths": "most",
        "fillers": "propose",
        "retakes": "auto",
        "end_air": 0.28,
        "min_cut": 0.12,
    },
    # Mistakes only. Pauses under 1 s and every breath stay; a longer pause becomes a 0.4 s beat. Only a
    # spoken marker removes a take on its own; look-alike takes are listed for review.
    "conservative": {
        "pause_floor": 1.00,
        "pause_keep": 0.40,
        "head": 0.150,
        "head_soft": 0.180,
        "tail": 0.250,
        "breaths": "keep",
        "fillers": "keep",
        "retakes": "propose",
        "end_air": 0.28,
        "min_cut": 0.40,
    },
}

# Plain words for each pacing level, for help text and reports.
LEVEL_SUMMARY = {
    "tight": "Fast pace for shorts. Cuts every pause of 0.15 s or more and every breath between phrases, "
             "without clipping words. Fillers and look-alike takes are listed for you to check.",
    "balanced": "Natural pace for longer videos. Pauses under 0.3 s stay and longer ones become a short beat. "
                "Most breaths go; a breath before a new thought stays.",
    "conservative": "Mistakes only. Keeps pauses under 1 s and every breath, and shortens longer silences "
                    "to a short beat. Only takes you call out with a marker are removed.",
}
RETAKE_MODES = ("auto", "propose", "remove", "off")
FILLER_MODES = ("remove", "propose", "keep")

DEFAULT_MARKERS = ["cut cut", "full stop restart"]
# What a speaker says to take a line again. These act whenever spoken markers are on (any marker is
# configured), under the cue rule: alone on both sides, with the line redone after them.
RESTART_PHRASES = ["let me redo that", "let me do that again", "let me start over", "let me try that again",
                   "let me say that again"]
# Conversational cues need stronger evidence than a custom marker. The single words are also ordinary
# speech, so they act only when listed in the markers.
RESTART_CUES = ["cut", "again", *RESTART_PHRASES]
MARKER_MAX_DROP_SEC = 6.0      # a marker never removes more speech than this without a review note
MARKER_MAX_UNIQUE = 5          # ... or more content words that the redo does not say again
MARKER_REDO_SIMILARITY = 0.65  # a finished line before the marker goes only when the redo says it again this closely
TAKE_GROUP_SIMILARITY = 0.55   # two lines are takes of one thought at or above this similarity
TAKE_APPLY_SIMILARITY = 0.75   # "auto" removes the weaker take on its own only at or above this
TAKE_MAX_GAP_SEC = 30.0        # takes further apart than this are separate lines
MIN_PIECE_FRAMES = 8           # a kept piece shorter than this, made by splitting, is merged or dropped
TAIL_CONTACT_DBFS = -30.0
ARTICULATION_FLOOR_DBFS = -43.0
FRICATIVE_RATIO = 0.48
BREATH_RATIO = 0.15            # a breath has at most this share of its energy above 5 kHz
CONSONANT_RATIO = 0.30         # a final s or z has more than this; between the two, a person listens
BREATH_BELOW_SPEECH_DB = 10.0  # and a breath sits at least this far under the words around it
BREATH_MIN_SEC = 0.12
UNHEARD_BELOW_SPEECH_DB = 20.0  # a sound with no words this far under the speech is room noise, not missed speech
UNHEARD_AFTER_MARKER_SEC = 1.0  # after a spoken marker, a wordless sound shorter than this is the speaker resetting
UNHEARD_MIN_SEC = 0.08               # a shorter sound with no words is never held as possible speech
UNHEARD_MIN_TIGHT_SEC = 0.20   # check shorter sounds for knocks and clicks at tight pace
KNOCK_HIGH_SHARE = 0.001       # under 0.1% of the energy above 5 kHz
UNHEARD_NOTES_MAX = 3                # more notes than this fold into one
MAX_EDGE_EXTEND = 0.40
STOP_CLOSURE_LOOKAHEAD = 0.15  # a release burst may start this long after the speech run ends
STOP_BURST_MAX = 0.12          # and last this long
PROTECT_MIN_SEC = 2.0
_PUNCT = string.punctuation + "“”‘’…—–"

_SOFT_ONSETS = ("wh", "sh", "th", "h", "s", "f")
_ARTICULATION_TAILS = (
    "sh", "ch", "th", "ng", "ce", "se", "ze", "te", "de", "ke", "pe", "ed", "ts", "ds", "ks", "ps",
    "t", "d", "k", "g", "p", "b", "s", "z", "x", "f", "v",
)
_FILLER_WORDS = {"um", "uh", "erm", "er", "ah", "uhh", "umm", "hmm"}
# Words people repeat on purpose ("no, no", "yep yep", "very very"): never a stutter.
_EMPHASIS_REPEATS = {"very", "really", "so", "no", "yes", "yeah", "yep", "nope", "ha", "bye", "okay", "ok", "right",
                     "go", "wait", "hey", "more", "never", "please", "oh", "wow", "now", "again", "much", "far",
                     "many", "long", "big", "good", "bad", "hard", "fast", "slow"}
_STOPWORDS = {
    "a", "an", "the", "and", "or", "but", "in", "on", "at", "to", "for", "of", "with", "is", "it",
    "that", "this", "so", "be", "are", "was", "were", "i", "we", "you", "they", "he", "she",
}


# --------------------------------------------------------------------------- analysis

# The cut thresholds expect speech near this level (85th percentile of 5 ms windows).
ANALYSIS_SPEECH_DBFS = -18.0
ANALYSIS_QUIET_BELOW_DBFS = -26.0   # quieter footage is raised before detection
ANALYSIS_MAX_GAIN_DB = 30.0
ANALYSIS_PEAK_CEILING_DBFS = -1.0


_SAMPLE_BYTES = 1 << 20


def _content_sample(src: Path, size: int) -> str:
    """A hash of the first and last megabyte of the file.

    Path, size and modified time alone miss a file replaced by another of the same size on a
    filesystem with coarse timestamps. Reading two megabytes costs a few milliseconds.
    """
    digest = hashlib.sha256()
    try:
        with src.open("rb") as handle:
            digest.update(handle.read(_SAMPLE_BYTES))
            if size > _SAMPLE_BYTES:
                handle.seek(max(_SAMPLE_BYTES, size - _SAMPLE_BYTES))
                digest.update(handle.read(_SAMPLE_BYTES))
    except OSError:
        return ""
    return digest.hexdigest()


def _cache_file(src: Path, kind: str, *options: str) -> Path | None:
    """Library-local identity shared by independent cut, review and render processes."""
    home = os.environ.get("VIBE_EDIT_HOME")
    if not home:
        return None
    stat = src.stat()
    key = json.dumps([str(src.resolve()), stat.st_size, stat.st_mtime_ns,
                      _content_sample(src, stat.st_size), *options])
    digest = hashlib.sha256(key.encode()).hexdigest()
    return Path(home) / "cache" / "cuts" / f"{kind}-{digest}"


def _save_cache(path: Path, data: bytes) -> None:
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=path.parent) as folder:
            tmp = Path(folder) / "entry"
            tmp.write_bytes(data)
            tmp.replace(path)
    except OSError as exc:
        log(f"Could not cache cut data: {exc}")


CACHE_UNUSED_DAYS = 30.0          # an entry no cut, review or render has read for this long is removed
# One minute of source costs about 0.2 MB (levels 3.2 KB a second, words about 0.2 KB a second), so the
# cap holds the words and levels of roughly twenty hours of recordings.
CACHE_MAX_BYTES = 256 * 1024 * 1024
CACHE_IN_USE_SEC = 3600.0         # an entry read or written in the last hour is never removed for size
CACHE_STALE_WORK_SEC = 86400.0    # a work folder a stopped job left behind is removed after a day
_CACHE_ENTRY = re.compile(r"(words|levels)-v\d+-[0-9a-f]{64}")
_CACHE_WORK = re.compile(r"tmp[A-Za-z0-9_]{6,12}")


def _mark_used(path: Path) -> None:
    """Reuse counts as use: pruning goes by this time."""
    try:
        os.utime(path)
    except OSError:
        pass


def _prune_folder(folder: Path, now: float, max_bytes: int) -> dict[str, int]:
    removed = 0
    entries: list[tuple[float, int, str]] = []
    with os.scandir(folder) as listing:
        found = list(listing)
    for item in found:
        if item.is_symlink():
            continue
        info = item.stat(follow_symlinks=False)
        if item.is_file(follow_symlinks=False) and _CACHE_ENTRY.fullmatch(item.name):
            entries.append((info.st_mtime, info.st_size, item.path))
        elif item.is_dir(follow_symlinks=False) and _CACHE_WORK.fullmatch(item.name) \
                and now - info.st_mtime > CACHE_STALE_WORK_SEC:
            # a half-written entry: the folder holds at most the one file this module puts there
            with os.scandir(item.path) as inside:
                names = [(child.name, child.is_file(follow_symlinks=False)) for child in inside]
            if all(name == "entry" and plain for name, plain in names):
                for name, _ in names:
                    os.unlink(os.path.join(item.path, name))
                os.rmdir(item.path)
                removed += 1
    entries.sort()
    total = sum(size for _, size, _ in entries)
    for used, size, path in entries:
        unused = now - used > CACHE_UNUSED_DAYS * 86400.0
        if not unused and (total <= max_bytes or now - used < CACHE_IN_USE_SEC):
            continue
        try:
            os.unlink(path)
        except FileNotFoundError:  # another cut removed it first
            pass
        total -= size
        removed += 1
    return {"removed": removed, "bytes": total}


def prune_cache(home: Path | str | None = None, now: float | None = None,
                max_bytes: int = CACHE_MAX_BYTES) -> dict[str, int]:
    """Remove saved words and levels nothing has used for a month, then the oldest until under the cap.

    Only files this module names itself are removed (`words-v2-<hash>`, `levels-v2-<hash>` and the
    work folders of stopped jobs). Links are never followed or removed. A failure is logged and never
    raised: upkeep must not fail a cut.
    """
    result = {"removed": 0, "bytes": 0}
    try:
        home = home or os.environ.get("VIBE_EDIT_HOME")
        if not home:
            return result
        folder = Path(home) / "cache" / "cuts"
        if folder.is_symlink() or not folder.is_dir():
            return result
        result = _prune_folder(folder, time.time() if now is None else now, max_bytes)
        if result["removed"]:
            log(f"Cut cache tidied: {result['removed']} removed, {result['bytes'] / 1e6:.1f} MB kept")
    except Exception as exc:  # noqa: BLE001 - upkeep never fails a cut
        log(f"Could not tidy the cut cache: {exc}")
    return result


def _read_transcript(path: Path | None, backend: str, details=None, *, allow_empty=False):
    """Saved words for this source, when `backend` (the one this machine would use now) made them."""
    if path:
        try:
            data = json.loads(path.read_bytes())
            if data["backend"] == backend and backend in ("command", "mlx-whisper", "faster-whisper", "whisper-cli") \
                    and isinstance(data["words"], list):
                words = _clean_words(data["words"])
                if (words or allow_empty) and len(words) == len(data["words"]):
                    _mark_used(path)
                    if details is not None:
                        details["language"] = data.get("language")
                    return words, data["backend"]
        except (OSError, ValueError, TypeError, KeyError, AttributeError):
            pass
    return None


def analysis_gain_db(wav: Path) -> float:
    """Gain that brings quiet speech up to the level the detectors expect. 0 for normal footage."""
    dbs, _, peak = sounddet.wav_levels(wav, measure_peak=True)
    if not dbs:
        return 0.0
    speech = sounddet.percentile(dbs, 85)
    if speech >= ANALYSIS_QUIET_BELOW_DBFS or speech <= sounddet.FLOOR_DB + 1:
        return 0.0
    peak_db = 20 * math.log10(peak / 32768.0) if peak else sounddet.FLOOR_DB
    gain = min(ANALYSIS_SPEECH_DBFS - speech, ANALYSIS_MAX_GAIN_DB, ANALYSIS_PEAK_CEILING_DBFS - peak_db)
    return round(gain, 2) if gain >= 1.0 else 0.0


def extract_analysis(src: Path, workdir: Path) -> tuple[Path, Path]:
    """Mono 24 kHz analysis audio plus a high-band copy, raised to a standard level when quiet.

    Only one fixed gain is applied, to both files, so every level stays in proportion. It lets quiet,
    unmastered recordings and already tight cuts be judged by the same speech thresholds as normal ones.
    """
    full, high = workdir / "analysis.wav", workdir / "analysis_hf.wav"
    ffmpeg(["-i", str(src), "-filter_complex",
            "[0:a:0]aformat=channel_layouts=mono,aresample=24000:async=1:min_hard_comp=0.01:first_pts=0,asplit=2[a][b];"
            "[b]highpass=f=5000,highpass=f=5000[h]",
            "-map", "[a]", "-c:a", "pcm_s16le", str(full),
            "-map", "[h]", "-c:a", "pcm_s16le", str(high)])
    gain = analysis_gain_db(full)
    if gain:
        for path in (full, high):
            quiet = path.with_name(path.stem + "_quiet.wav")
            path.replace(quiet)
            ffmpeg(["-i", str(quiet), "-af", f"volume={gain:.2f}dB", "-c:a", "pcm_s16le", str(path)])
            quiet.unlink(missing_ok=True)
        log(f"Quiet recording: raised the analysis audio by {gain:.1f} dB before finding speech")
    return full, high


def _clean_words(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    out = []
    for w in items:
        text = str(w.get("word", "")).strip()
        if not text or w.get("start") is None or w.get("end") is None:
            continue
        start, end = float(w["start"]), float(w["end"])
        if end < start:
            start, end = end, start
        probability = w.get("confidence", w.get("probability"))
        if not (math.isfinite(start) and math.isfinite(end)):
            continue
        out.append({"word": text, "start": round(start, 3), "end": round(end, 3),
                    "confidence": round(float(probability if probability is not None else 1.0), 3)})
    return sorted(out, key=lambda w: w["start"])


def trim_unsupported_tail(words: list[dict[str, Any]], sounds: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Reject only a detached, low-confidence final phrase over room tone.

    Some decoders pile many tokens onto a single frame. Those tokens count
    neither as acoustic evidence nor as votes for dropping a phrase.
    """
    for i in range(len(words) - 1, max(0, len(words) - 128), -1):
        start = words[i]["start"]
        if start - words[i - 1]["end"] < 0.6:
            continue
        timed = [w for w in words[i:] if w["end"] > w["start"]]
        if len(timed) < 4:
            continue
        if any(w["confidence"] >= 0.55 for w in timed):
            break
        if sum(w["confidence"] for w in timed) / len(timed) > 0.15:
            continue
        spans = [s["end"] - max(start - 0.15, s["start"]) for s in sounds if s["end"] > start - 0.15]
        if sum(spans) > 0.15 or max(spans, default=0) >= 0.09:
            break
        return words[:i]
    return words


def repair_piled_words(words: list[dict[str, Any]], sounds: list[dict[str, Any]] | None = None
                       ) -> tuple[list[dict[str, Any]], int, int]:
    """Give zero-length words real time before any marker or take logic reads them.

    A decoder sometimes piles several words onto one instant. When the quiet or sound around the pile
    has room for them, they are spread over it by syllable count. When it has no room, the pile is
    not speech the recording holds, so it is dropped. Returns (words, repaired, dropped).
    """
    if not words:
        return words, 0, 0
    out = [dict(w) for w in words]
    keep = [True] * len(out)
    repaired = dropped = 0
    i = 0
    while i < len(out):
        if out[i]["end"] - out[i]["start"] >= dialogue.GHOST_WORD_SEC:
            i += 1
            continue
        j = i
        while j + 1 < len(out) and out[j + 1]["end"] - out[j + 1]["start"] < dialogue.GHOST_WORD_SEC \
                and out[j + 1]["start"] - out[i]["start"] <= 0.25:
            j += 1
        lo = out[i - 1]["end"] if i > 0 else max(0.0, out[i]["start"] - 1.0)
        hi = out[j + 1]["start"] if j + 1 < len(out) else out[j]["end"] + 1.0
        lo, hi = max(lo, out[i]["start"] - 1.5), min(hi, out[j]["end"] + 1.5)
        pile = list(range(i, j + 1))
        need = sum(dialogue.syllables(out[k]["word"]) for k in pile) * dialogue.MIN_SEC_PER_SYLLABLE
        room = max(0.0, hi - lo)
        if sounds:  # the words need speech under them, not only time
            room = min(room, dialogue._sound_overlap(sounds, lo, hi))
        heard_here = (not sounds) or dialogue._sound_overlap(sounds, out[i]["start"] - 0.1, out[j]["end"] + 0.1) > 0.02
        if room > 0.0 and room >= 0.6 * need:
            _spread(out, pile, lo, hi)
            repaired += len(pile)
        elif heard_here and (i > 0 or j + 1 < len(out)):
            # Speech is there but the words around the pile hold all the time: share it with them.
            share = [k for k in (i - 1, *pile, j + 1) if 0 <= k < len(out)]
            _spread(out, share, out[share[0]]["start"], out[share[-1]]["end"])
            repaired += len(pile)
        else:
            for k in pile:
                keep[k] = False
            dropped += len(pile)
        i = j + 1
    return [w for w, k in zip(out, keep) if k], repaired, dropped


def _spread(words: list[dict[str, Any]], idx: list[int], t0: float, t1: float) -> None:
    """Re-time words[idx] across t0..t1 in proportion to their syllables."""
    weights = [dialogue.syllables(words[k]["word"]) for k in idx]
    total = float(sum(weights)) or 1.0
    t = t0
    for k, wgt in zip(idx, weights):
        span = (t1 - t0) * wgt / total
        if "timedStart" not in words[k]:
            words[k]["timedStart"], words[k]["timedEnd"] = words[k]["start"], words[k]["end"]
        words[k]["start"], words[k]["end"] = round(t, 3), round(t + span, 3)
        t += span


def _cuda_available() -> bool:
    """Return True when CTranslate2 reports at least one usable CUDA device."""
    try:
        import ctranslate2  # type: ignore
        return int(ctranslate2.get_cuda_device_count()) > 0
    except Exception:
        return False


def _faster_whisper_transcribe(wav: Path, model_name: str, language="auto", details=None) -> list[dict[str, Any]]:
    """Prefer CUDA GPU when available and fall back cleanly to CPU int8 on any GPU error."""
    from faster_whisper import WhisperModel  # type: ignore
    pref = os.environ.get("VIBE_WHISPER_DEVICE", "auto").lower()
    attempts: list[tuple[str, str]] = []
    if pref == "cuda" or (pref == "auto" and _cuda_available()):
        attempts.extend([("cuda", "float16"), ("cuda", "int8_float16")])
    attempts.append(("cpu", "int8"))
    last_exc: Exception | None = None
    for device, compute_type in attempts:
        try:
            fw = WhisperModel(model_name, device=device, compute_type=compute_type)
            segments, info = fw.transcribe(str(wav), word_timestamps=True, vad_filter=False,
                                           **({"language": language} if language != "auto" else {}))
            if details is not None:
                details["language"] = getattr(info, "language", None)
            words = [{"word": w.word, "start": w.start, "end": w.end, "probability": w.probability}
                     for seg in segments for w in (seg.words or [])]
            return _clean_words(words)
        except Exception as exc:
            last_exc = exc
            if device != "cpu":
                log(f"faster-whisper {device}/{compute_type} failed ({type(exc).__name__}), falling back")
                continue
            raise
    assert last_exc is not None
    raise last_exc


def _whisper_cli_transcribe(cli: str, cpp_model: str, wav: Path, workdir: Path, language="auto", details=None) -> list[dict[str, Any]]:
    """Run whisper-cli with stale-output cleanup and one single-threaded CPU crash recovery retry."""
    wav16 = workdir / "whisper16k.wav"
    ffmpeg(["-i", str(wav), "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", str(wav16)])
    base = workdir / "whisper"
    json_out = Path(f"{base}.json")

    def run_once(extra: list[str]) -> list[dict[str, Any]]:
        json_out.unlink(missing_ok=True)
        run([cli, "-m", cpp_model, "-f", str(wav16), "-l", language, "-oj", "-ml", "1", "-sow", *extra, "-of", str(base)])
        data = json.loads(json_out.read_text())
        if details is not None:
            details["language"] = data.get("result", {}).get("language")
        words = [{"word": t["text"], "start": t["offsets"]["from"] / 1000.0, "end": t["offsets"]["to"] / 1000.0}
                 for t in data.get("transcription", []) if t.get("text", "").strip()]
        return _clean_words(words)

    try:
        return run_once([])
    except Exception as exc:
        log(f"whisper-cli failed ({type(exc).__name__}); retrying single-threaded")
        json_out.unlink(missing_ok=True)
        return run_once(["-t", "1"])


# Decoder settings that change the words, shared by every backend. They are part of the transcript
# cache key, so words made with other settings are never reused. Each window is decoded with the text
# before it as context: without it the decoder drops commas and full stops unevenly, and the marker
# and take rules read them. A decoder with context can loop on a phrase; clean_transcript drops the
# sayings with no sound under them and loop_notes lists the rest. Temperature is left to each
# backend's own fallback steps. No backend skips "silence before a possible hallucination": a
# marker said alone after a pause looks like one to that check, and it took the marker and the
# first words of the redo out of the transcript. Words with no sound under them are dropped by
# clean_transcript instead, which measures the recording.
TRANSCRIBE_OPTIONS = "context=on;temperature=fallback;silence-skip=off"


MLX_DEFAULT_MODEL = "mlx-community/whisper-large-v3-turbo"
FASTER_DEFAULT_MODEL = "small"


def _installed(module: str) -> bool:
    if module in sys.modules:
        return sys.modules[module] is not None
    try:
        return importlib.util.find_spec(module) is not None
    except (ImportError, ValueError):
        return False


def first_choice_backend() -> tuple[str, str]:
    """The backend `transcribe` tries first on this machine and the model it would load.

    Saved transcripts are keyed by both, and only this backend's words are saved. When it fails for
    one run and another backend answers, that answer is used once and never reused in its place.
    """
    choice = os.environ.get("VIBE_EDIT_TRANSCRIBER", "auto").lower()
    model = os.environ.get("VIBE_WHISPER_MODEL")
    cpp_model = os.environ.get("VIBE_WHISPER_CPP_MODEL") or ""
    if choice == "command":
        command = os.environ.get("VIBE_EDIT_TRANSCRIBER_COMMAND", "")
        return "command", hashlib.sha256(command.encode()).hexdigest()
    if choice == "mlx-whisper" or (choice == "auto" and _installed("mlx_whisper")):
        return "mlx-whisper", model or MLX_DEFAULT_MODEL
    if choice == "faster-whisper" or (choice == "auto" and _installed("faster_whisper")):
        return "faster-whisper", model or FASTER_DEFAULT_MODEL
    if choice == "whisper-cli" or (choice == "auto" and which("whisper-cli") and cpp_model):
        return "whisper-cli", cpp_model
    return "acoustic", ""


def transcribe(wav: Path, workdir: Path, failures: list[str] | None = None, *,
               language: str = "auto", details=None) -> tuple[list[dict[str, Any]] | None, str]:
    """Try installed Whisper backends in order; return (words, backend) or (None, "acoustic")."""
    def failed(name: str, exc: Exception) -> None:
        message = str(exc).splitlines()[0][:500] if str(exc) else "unknown error"
        reason = f"{name} unavailable: {type(exc).__name__}: {message}"
        log(reason)
        if failures is not None:
            failures.append(reason)

    choice = os.environ.get("VIBE_EDIT_TRANSCRIBER", "auto").lower()
    if choice == "command":
        from engine.recognizer import decode
        code, words = decode(wav, language)
        if details is not None:
            details["language"] = code
        return _clean_words(words), "command"
    if choice in ("none", "acoustic", "off"):
        return None, "acoustic"
    model = os.environ.get("VIBE_WHISPER_MODEL")
    if choice in ("auto", "mlx-whisper"):
        try:
            import mlx_whisper  # type: ignore
            res = mlx_whisper.transcribe(str(wav), path_or_hf_repo=model or MLX_DEFAULT_MODEL, word_timestamps=True,
                                           **({"language": language} if language != "auto" else {}))
            if details is not None:
                details["language"] = res.get("language")
            words = [w for seg in res.get("segments", []) for w in seg.get("words", [])]
            return _clean_words(words), "mlx-whisper"
        except Exception as exc:  # backend missing or failed: fall through
            failed("mlx-whisper", exc)
    if choice in ("auto", "faster-whisper"):
        try:
            return _faster_whisper_transcribe(wav, model or FASTER_DEFAULT_MODEL, language, details), "faster-whisper"
        except Exception as exc:
            failed("faster-whisper", exc)
    cli = which("whisper-cli")
    cpp_model = os.environ.get("VIBE_WHISPER_CPP_MODEL")
    if choice in ("auto", "whisper-cli") and cli and cpp_model:
        try:
            return _whisper_cli_transcribe(cli, cpp_model, wav, workdir, language, details), "whisper-cli"
        except Exception as exc:
            failed("whisper-cli", exc)
    elif choice == "whisper-cli":
        failed("whisper-cli", RuntimeError("Install whisper-cli and set VIBE_WHISPER_CPP_MODEL."))
    return None, "acoustic"


def recognize_recording(wav, workdir, failures, language, details, db, win, transcript, wanted, fresh):
    with wave.open(str(wav)) as source:
        duration = source.getnframes() / source.getframerate()
        if duration <= speech_blocks.THRESHOLD or wanted == "acoustic":
            return transcribe(wav, workdir, failures, language=language, details=details)
        edges = speech_blocks.boundaries(duration, db, win)
        joined = []
        backend = wanted
        with tempfile.TemporaryDirectory(dir=workdir) as tmp:
            clip = Path(tmp) / "block.wav"
            for i, seam, start, end in speech_blocks.spans(edges):
                progress(25 + 30*i//(len(edges)-1), f"Transcribing block {i+1} of {len(edges)-1}")
                path = speech_blocks.cache_path(transcript, start, end)
                block = {}
                cached = None if fresh else _read_transcript(path, wanted, block, allow_empty=True)
                if cached:
                    words, actual = cached
                else:
                    speech_blocks.write_clip(source, clip, start, end)
                    words, actual = transcribe(clip, Path(tmp), failures, language=language, details=block)
                    if words is None:
                        return None, "acoustic"
                    if actual == wanted and path:
                        _save_cache(path, json.dumps(dict(backend=actual, words=words, **block)).encode())
                if actual != wanted:
                    backend = actual  # Never cache a mixed transcript under the preferred model.
                if words and block.get("language"):
                    details.setdefault("language", block["language"])
                incoming = list(speech_blocks.absolute(words, start, end, duration))
                joined = speech_blocks.join(joined, incoming, seam)
        return joined, backend


RECOVERED_MIN_CONFIDENCE = 0.5  # a reread word the decoder is less sure of than this is not added


def _grow_to_sound(words: list[dict[str, Any]], i: int, sounds: list[dict[str, Any]]) -> tuple[float, float]:
    """A word's span grown to the edges of the sound it sits in.

    Decoders often end a word early, especially the last word before a pause, and start one late.
    The word takes the rest of its sound, unless another word starts or ends inside that sound:
    then it only reaches a neighbour that is close.
    """
    s, e = words[i]["start"], words[i]["end"]
    nxt = words[i + 1] if i + 1 < len(words) else None
    prv = words[i - 1] if i > 0 else None
    snd = _sound_at(sounds, e)
    if snd and snd["end"] > e:
        shared = bool(nxt and nxt["start"] < snd["end"])
        limit = nxt["start"] if shared else snd["end"]
        if limit - e <= (0.3 if shared else 1.0):
            e = max(e, limit)
    snd = _sound_at(sounds, s)
    if snd and snd["start"] < s:
        shared = bool(prv and prv["end"] > snd["start"])
        limit = prv["end"] if shared else snd["start"]
        if s - limit <= (0.2 if shared else 0.6):
            s = min(s, limit)
    return s, e


def recover_words(wav: Path, words: list[dict[str, Any]], sounds: list[dict[str, Any]],
                  duration: float, language="auto") -> list[dict[str, Any]]:
    """Give unexplained speech one more read, with padding inside each word gap.

    A gap starts where the sound of the word before it ends, not where its label ends, so the tail
    of a word already read is not read again as something new. A reread word is added only when the
    decoder is sure of it and it is not a stock phrase decoders write over noise.
    """
    if not sounds:
        return words
    speech = sounddet.percentile([s["peakDbfs"] for s in sounds], 75)
    holes = []
    cursor = 0.0
    spans = [_grow_to_sound(words, i, sounds) for i in range(len(words))]
    for start, stop in [*spans, (duration, duration)]:
        end = min(duration, start)
        if end - cursor >= 1:
            runs = [(max(cursor, s["start"]), min(end, s["end"])) for s in _sounds_between(sounds, cursor, end)
                    if s["peakDbfs"] >= speech - 15]
            lengths = [b - a for a, b in runs]
            if sum(lengths) >= 0.4 and max(lengths) >= 0.25:
                holes.extend(_merge([[max(cursor, a - 0.3), min(end, b + 0.3)] for a, b in runs]))
        cursor = max(cursor, stop)
    if not holes:
        return words

    # Decode the short excerpts together so the model is loaded only once for this pass.
    offsets = []
    with tempfile.TemporaryDirectory(dir=wav.parent) as folder:
        clip = Path(folder) / "gaps.wav"
        with wave.open(str(wav), "rb") as src, wave.open(str(clip), "wb") as dst:
            dst.setparams(src.getparams())
            rate = src.getframerate()
            for a, b in holes:
                if offsets:
                    dst.writeframesraw(bytes(rate * 2))  # one second of mono PCM silence
                start = dst.tell() / rate
                src.setpos(round(a * rate))
                dst.writeframesraw(src.readframes(round(b * rate) - round(a * rate)))
                offsets.append((start, dst.tell() / rate, a))
        decoded, _ = transcribe(clip, Path(folder), **({"language": language} if language != "auto" else {}))
    found: list[list[dict[str, Any]]] = [[] for _ in offsets]
    index = 0
    for w in decoded or []:
        while index < len(offsets) and offsets[index][1] <= w["start"]:
            index += 1
        if index == len(offsets):
            break
        lo, hi, a = offsets[index]
        if not lo <= w["start"] < w["end"] <= hi or re.fullmatch(r"\[.*\]|\(.*\)", w["word"]):
            continue
        start, end = round(a + w["start"] - lo, 3), round(a + w["end"] - lo, 3)
        if w["confidence"] >= RECOVERED_MIN_CONFIDENCE and _sounds_between(sounds, start, end):
            found[index].append({**w, "start": start, "end": end})
    added = []
    for heard in found:
        for line in dialogue.sentences(heard):
            if not dialogue._silence_phrase(" ".join(heard[i]["word"] for i in line)):
                added.extend(heard[i] for i in line)
    return sorted(words + added, key=lambda w: w["start"])


# --------------------------------------------------------------------------- planning helpers

def _norm(word: str) -> str:
    return word.lower().strip(_PUNCT)


def _has_soft_onset(word: str) -> bool:
    n = _norm(word)
    return bool(n) and n.startswith(_SOFT_ONSETS)


def _has_articulation_tail(word: str) -> bool:
    n = _norm(word)
    return bool(n) and n.endswith(_ARTICULATION_TAILS)


def _spoken_syllables(word: str) -> int:
    t = re.sub(r"[^a-z0-9.%$]", "", word.lower()).rstrip(".")
    digits = len(re.findall(r"[0-9]", t)) + len(re.findall(r"[0-9]\.[0-9]", t)) + 2 * len(re.findall(r"[%$]", t))
    letters = re.sub(r"[^a-z]", "", t)
    if letters.endswith("e") and len(letters) > 2:
        letters = letters[:-1]
    vowels = len(re.findall(r"[aeiouy]+", letters))
    return max(1, digits + vowels)


def align_words_to_sound(words: list[dict[str, Any]], sounds: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Realign words whose ASR timing collapsed onto a neighbor beside an unexplained speech run."""
    if len(words) < 2 or not sounds:
        return words
    placed = [dict(w) for w in words]

    def run_of(t: float) -> int:
        for idx, s in enumerate(sounds):
            if s["start"] - 0.02 <= t <= s["end"] + 0.02:
                return idx
        return -1

    for i, w in enumerate(words):
        syllables = _spoken_syllables(w["word"])
        if w["end"] - w["start"] >= syllables * 0.055:
            continue
        mid = (w["start"] + w["end"]) / 2.0
        r_idx = run_of(mid)
        if r_idx < 0:
            continue
        prev_w = words[i - 1] if i > 0 else None
        next_w = words[i + 1] if i + 1 < len(words) else None
        cur_run = sounds[r_idx]
        shares_prev = bool(prev_w and cur_run["start"] <= (prev_w["start"] + prev_w["end"]) / 2 <= cur_run["end"])
        shares_next = bool(next_w and cur_run["start"] <= (next_w["start"] + next_w["end"]) / 2 <= cur_run["end"])
        toward = -1 if shares_next and not shares_prev else (1 if shares_prev and not shares_next else 0)
        if not toward:
            continue
        target_idx = r_idx + toward
        if target_idx < 0 or target_idx >= len(sounds):
            continue
        beside = sounds[target_idx]
        # Ensure the neighboring sound island has no other words inside it
        occupied = any(
            j != i and _overlap(words[j]["start"], words[j]["end"], beside["start"], beside["end"]) > 0.04
            for j in range(max(0, i - 6), min(len(words), i + 7))
        )
        if occupied:
            continue
        if toward < 0 and prev_w and prev_w["end"] > beside["start"] + 0.05:
            continue
        if toward > 0 and next_w and next_w["start"] < beside["end"] - 0.05:
            continue
        length = beside["end"] - beside["start"]
        if syllables * 0.055 <= length <= syllables * 0.48 + 0.12:
            placed[i]["timedStart"] = w["start"]
            placed[i]["timedEnd"] = w["end"]
            placed[i]["start"] = round(beside["start"], 3)
            placed[i]["end"] = round(beside["end"], 3)
    return placed


def find_markers(words: list[dict[str, Any]], markers: list[str]) -> list[dict[str, Any]]:
    """Spoken filming markers. Returns removal spans with reason and optional instruction.

    `markers` lists the phrases that act. With any marker listed, the restart phrases act too. The
    single-word cues "cut" and "again" and the "command ... command" pair around an instruction act
    only when listed. An empty list turns spoken markers off.
    """
    toks = [_norm(w["word"]) for w in words]
    spans: list[dict[str, Any]] = []
    used = [False] * len(words)

    configured = [[_norm(p) for p in m.split()] for m in markers if m.strip()]
    if not configured:
        return []
    # Paired instructions require an explicit "command" marker.
    i = 0
    while ["command"] in configured and i < len(toks):
        if toks[i] == "command":
            j = next((k for k in range(i + 1, len(toks)) if toks[k] == "command"
                      and words[k]["start"] - words[i]["end"] <= 30.0), None)
            if j is not None:
                instruction = " ".join(w["word"] for w in words[i + 1:j]).strip()
                spans.append({"start": words[i]["start"], "end": words[j]["end"], "reason": "command",
                              "instruction": instruction})
                for k in range(i, j + 1):
                    used[k] = True
                i = j + 1
                continue
        i += 1

    # retake markers: drop the marker and the failed attempt before it, keep the redo
    phrases = configured + [p for p in (m.split() for m in RESTART_PHRASES) if p not in configured]
    candidates = sorted(((phrase, " ".join(phrase) not in RESTART_CUES)
                         for phrase in phrases if phrase != ["command"] and all(phrase)),
                        key=lambda x: -len(x[0]))
    last_end_idx = -1
    i = 0
    while i < len(toks):
        hit = None
        for phrase, explicit in candidates:
            # a cue that is also ordinary speech is matched as written; a configured marker also in the
            # forms a recognizer gives it
            found = _match_marker(toks, used, i, phrase) if explicit else (
                (len(phrase), True) if toks[i:i + len(phrase)] == phrase and not any(used[i:i + len(phrase)]) else None)
            if found:
                hit = (phrase, explicit, *found)
                break
        if not hit:
            i += 1
            continue
        phrase, explicit, n, exact = hit
        # said again straight after ("cut cut cut", "Cuts, cut. Cuts, cut."): still one marker, as long
        # as the extra words do not run on into the next line
        while explicit and i + n < len(toks):
            more = _match_marker(toks, used, i + n, phrase)
            if more and _stops_after(words, i + n + more[0] - 1):
                n += more[0]
            elif _same_marker_token(toks[i + n], phrase[-1]) and not used[i + n] and _stops_after(words, i + n):
                n += 1
            else:
                break
        span = _marker_span(words, toks, used, i, n, last_end_idx, explicit, both_sides=not exact)
        if span is None:  # said as content, not as a marker
            i += 1
            continue
        take_start_idx, note = span
        if take_start_idx < i:
            item = {"start": words[take_start_idx]["start"], "end": words[i - 1]["end"],
                    "reason": "mistake", "instruction": "", "takeReason": "Failed attempt before a spoken marker"}
            if note:
                item["reviewNote"] = note
            spans.append(item)
        item = {"start": words[i]["start"], "end": words[i + n - 1]["end"], "reason": "retake", "instruction": "",
                "takeReason": f"Spoken marker ('{' '.join(w['word'].strip() for w in words[i:i + n])}')"}
        if note and take_start_idx >= i:
            item["reviewNote"] = note
        spans.append(item)
        for k2 in range(take_start_idx, i + n):
            used[k2] = True
        last_end_idx = i + n - 1
        i += n
    return sorted(spans, key=lambda s: s["start"])


def _ends_clause(word: str) -> bool:
    return word.rstrip().rstrip("\"'”’)")[-1:] in ".?!,;:—–-"


def _breaks_off(word: str) -> bool:
    """The recognizer's sign that the speaker stopped mid-word or mid-sentence: "mar...", "the-", "so —"."""
    return word.rstrip().rstrip("\"'”’)").endswith(("..", "…", "-", "—", "–"))


def _ends_line(word: str) -> bool:
    """A full stop that closes a finished sentence, not the dots of one that broke off."""
    return dialogue.ends_sentence(word) and not _breaks_off(word)


# Short words a recognizer writes between the halves of a doubled marker: "cut cut" heard as "cut to cut".
_MARKER_JOINERS = {"to", "the", "a", "and", "at", "it", "that", "uh", "um"}


def _same_marker_token(tok: str, target: str) -> bool:
    """`tok` is the marker word, or the marker word with a plural or possessive s."""
    return tok == target or (not target.endswith("s") and tok in (target + "s", target + "'s", target + "’s"))


def _match_marker(toks: list[str], used: list[bool], i: int, phrase: list[str]) -> tuple[int, bool] | None:
    """How many words the marker `phrase` covers from word i, and whether it is written exactly.

    A recognizer may add a plural or possessive s to a marker word ("cuts cut"), write one short
    function word between two marker words ("cut to cut"), or join them with a hyphen ("cut-cut").
    """
    j, n, exact, joined = i, 0, True, False
    while n < len(phrase):
        if j >= len(toks) or used[j]:
            return None
        parts = toks[j].split("-") if "-" in toks[j] else [toks[j]]
        if len(parts) <= len(phrase) - n and all(_same_marker_token(a, b) for a, b in zip(parts, phrase[n:])):
            exact = exact and parts == phrase[n:n + 1]
            n += len(parts)
            joined = False
        elif n and not joined and toks[j] in _MARKER_JOINERS:
            exact, joined = False, True
        else:
            return None
        j += 1
    return j - i, exact


def _stops_after(words: list[dict[str, Any]], j: int) -> bool:
    """Word j ends a clause, comes last, or has a pause after it."""
    return j + 1 >= len(words) or _ends_clause(words[j]["word"]) or words[j + 1]["start"] - words[j]["end"] >= 0.30


def _marker_span(words: list[dict[str, Any]], toks: list[str], used: list[bool], i: int, n: int,
                 last_end_idx: int, explicit: bool, both_sides: bool = False) -> tuple[int, str] | None:
    """Where the failed attempt before a marker starts, and a review note when the removal was held back.

    A marker acts only when it stands alone (a pause or a clause break before it, a pause or a full stop
    after it). A configured marker written exactly needs that on one side. One the recognizer wrote
    differently (`both_sides`) needs it on both, so the same words inside a sentence stay. A configured
    conversational cue ("cut", "again", "let me redo that") needs both and a redo after it: the next
    line says the failed attempt again, or the attempt broke off mid-sentence and the next line picks
    up its words. Otherwise it is content and stays.
    """
    prev = words[i - 1] if i > 0 else None
    last = words[i + n - 1]
    nxt = words[i + n] if i + n < len(words) else None
    pre_gap = (words[i]["start"] - prev["end"]) if prev else 9.0
    post_gap = (nxt["start"] - last["end"]) if nxt else 9.0
    alone_before = prev is None or pre_gap >= 0.25 or _ends_clause(prev["word"])
    alone_after = nxt is None or post_gap >= 0.30 or dialogue.ends_sentence(last["word"])
    # a configured marker needs a break on one side; a loosely written one, or a cue word that is also
    # ordinary speech, needs both
    if not ((alone_before and alone_after) if both_sides or not explicit else (alone_before or alone_after)):
        return None
    if not explicit and (prev is None or nxt is None):
        return i, ""  # a cue said alone before the first line or after the last one is a slate, not content

    # first pass: back to the start of the sentence the marker interrupts
    k = i
    while k - 1 > last_end_idx and not used[k - 1]:
        k -= 1
        if k == 0 or used[k - 1]:
            break
        before = words[k - 1]
        # a line that broke off ("mar...") is part of the failed attempt, not the end of a good sentence
        if _ends_line(before["word"]) or words[k]["start"] - before["end"] >= 0.5:
            break
    take_start = k
    ne = i + n
    while ne < len(words) - 1 and ne - (i + n) < 40 and not dialogue.ends_sentence(words[ne]["word"]):
        ne += 1
    if not dialogue.ends_sentence(words[min(ne, len(words) - 1)]["word"]):
        # no full stop in sight: the redo ends at the first pause after its opening words
        for j in range(i + n + 2, ne):
            if words[j + 1]["start"] - words[j]["end"] >= 0.5:
                ne = j
                break
    redo = list(range(i + n, min(len(words), ne + 1)))
    redo_toks = [toks[j] for j in redo]
    redo_content = set(_content_tokens(redo_toks))

    # The redo shows where the failed attempt starts. When it opens with words said part-way through
    # the stretch before the marker, the speaker picked the line up from there: what comes before, if
    # the redo does not say it, is not part of the attempt. Without this a missing full stop or pause
    # would take an earlier finished line with it.
    first_start = take_start
    at = _redo_opening(toks, take_start, i, redo_toks)
    if at > take_start and len(set(_content_tokens(toks[take_start:at])) - redo_content) >= 2:
        take_start = at
    fragment = list(range(take_start, i))
    frag_toks = [toks[j] for j in fragment]
    frag_content = _content_tokens(frag_toks)
    broke_off = bool(fragment) and not _ends_line(words[fragment[-1]]["word"])
    repeats_fragment = bool(fragment) and bool(redo) and (
        take_similarity(frag_toks, redo_toks) >= 0.4
        or (frag_content and len(set(frag_content) & redo_content) >= max(1, len(set(frag_content)) // 2)))

    # "... support-wise. So, cut cut. I mean, I'm invested ... loyalty-wise.": when the line after the
    # marker says the whole sentence before the fragment again, that sentence is the failed attempt too.
    # After a short tail that is enough. After a longer fragment the redo must also be closer to that
    # sentence than to the fragment, or it is only a second try at the fragment's own line.
    redoes_previous = False
    if take_start == first_start and redo:
        prev_end = take_start - 1
        ps = prev_end
        while ps - 1 > last_end_idx and not used[ps - 1] and words[ps]["start"] - words[ps - 1]["end"] < 1.5 \
                and not dialogue.ends_sentence(words[ps - 1]["word"]):
            ps -= 1
        if prev_end > last_end_idx and prev_end >= 0 and not used[prev_end]:
            before_toks = set(_content_tokens(toks[ps:prev_end + 1]))
            shared = before_toks & redo_content
            again = take_similarity(toks[ps:prev_end + 1], redo_toks)
            if len(shared) >= 2 and len(shared) / max(1, len(before_toks)) >= 0.5 and again >= MARKER_REDO_SIMILARITY \
                    and (i - take_start <= 4 or again > take_similarity(frag_toks, redo_toks)):
                take_start = first_start = ps
                redoes_previous = True

    if not explicit and not (redoes_previous or repeats_fragment or (broke_off and redo and fragment
                                                                     and toks[fragment[0]] == redo_toks[0])):
        return None  # a cue word with no redo after it is part of what the speaker means

    # never drop a long stretch, or words the redo does not say again, without a person checking
    def too_much(a: int) -> bool:
        if a >= i:
            return False
        unique = set(_content_tokens([toks[j] for j in range(a, i)])) - redo_content
        return words[i - 1]["end"] - words[a]["start"] > MARKER_MAX_DROP_SEC or len(unique) > MARKER_MAX_UNIQUE

    note = ""
    if too_much(take_start):
        # hold back all but the last clause before the marker
        cut_from = take_start
        for j in range(i - 1, take_start, -1):
            if _ends_clause(words[j - 1]["word"]) or words[j]["start"] - words[j - 1]["end"] >= 0.25:
                cut_from = j
                break
        if words[i - 1]["end"] - words[cut_from]["start"] > MARKER_MAX_DROP_SEC:
            cut_from = i
        take_start = cut_from
    # say what was kept, or that words went which the redo never says
    held = " ".join(w["word"].strip() for w in words[first_start:take_start]).strip()
    if held:
        note = (f"Kept the words before the marker at {words[i]['start']:.1f} s because the redo does not say "
                f"them again: \"{held[:120]}\". Cut them if they were part of the failed take.")
    elif too_much(take_start):
        note = (f"The marker at {words[i]['start']:.1f} s removed words the redo does not say again. "
                "Play it and put them back if they were new.")
    return take_start, note


def _redo_opening(toks: list[str], start: int, end: int, redo_toks: list[str]) -> int:
    """Where in toks[start:end] the opening of the redo is first said, or `start` when it is not.

    The opening is two words in a row with a content word among them, or three words in a row. The
    redo may begin with a word or two the first attempt did not have ("okay", "so").
    """
    for skip in range(min(3, max(0, len(redo_toks) - 1))):
        a, b = redo_toks[skip], redo_toks[skip + 1]
        c = redo_toks[skip + 2] if skip + 2 < len(redo_toks) else None
        if not a or not b:
            continue
        for j in range(start, end - 1):
            if toks[j] != a or toks[j + 1] != b:
                continue
            if not _content_tokens([a, b]) and not (c and j + 2 < end and toks[j + 2] == c):
                continue
            # the words the redo opened with before this point, when the attempt had them too
            back = 0
            while back < skip and j - back - 1 >= start and toks[j - back - 1] == redo_toks[skip - back - 1]:
                back += 1
            return j - back
    return start


def _content_tokens(toks: list[str]) -> list[str]:
    return [t for t in toks if t and t not in _FILLER_WORDS and t not in _STOPWORDS]


def _jaccard(a: list[str], b: list[str]) -> float:
    sa, sb = set(a), set(b)
    if not sa or not sb:
        return 0.0
    return len(sa & sb) / len(sa | sb)


def _split_utterances(words: list[dict[str, Any]], blocked: set[int]) -> list[list[int]]:
    """Group non-marker word indices into spoken clauses/sentences."""
    utterances: list[list[int]] = []
    cur: list[int] = []
    for i, w in enumerate(words):
        if i in blocked:
            if cur:
                utterances.append(cur)
                cur = []
            continue
        if cur:
            prev = words[cur[-1]]
            gap = w["start"] - prev["end"]
            ends_sentence = prev["word"].rstrip()[-1:] in ".?!"
            if ends_sentence or gap >= 0.45:
                utterances.append(cur)
                cur = []
        cur.append(i)
    if cur:
        utterances.append(cur)
    return utterances


def _score_take(indices: list[int], words: list[dict[str, Any]], full_db: list[float], win: float,
                speech_p80: float, sibling_max_words: int, take_pos: int, total_takes: int) -> tuple[float, list[str]]:
    """Score a candidate take (0..100) for completeness, fluency, articulation clarity, and energy."""
    if not indices:
        return 0.0, ["empty"]
    reasons: list[str] = []
    toks = [_norm(words[i]["word"]) for i in indices]
    non_fillers = [t for t in toks if t and t not in _FILLER_WORDS]
    n_words = len(non_fillers)

    # 1. Completeness (0..38): terminal punctuation + relative completeness
    last_text = words[indices[-1]]["word"].rstrip()
    ends_clean = last_text[-1:] in ".?!"
    completeness = (18.0 if ends_clean else 0.0) + 20.0 * min(1.0, n_words / max(1, sibling_max_words))
    if ends_clean:
        reasons.append("complete sentence")
    elif n_words < max(3, sibling_max_words * 0.6):
        reasons.append("aborted early")

    # 2. Fluency (0..26): penalize fillers, internal pauses, stutters
    filler_count = sum(1 for t in toks if t in _FILLER_WORDS)
    stutter_count = sum(1 for a, b in zip(toks, toks[1:]) if a and a == b)
    long_pauses = sum(
        1 for a, b in zip(indices, indices[1:])
        if words[b]["start"] - words[a]["end"] >= 0.40
    )
    fluency = max(0.0, 26.0 - 8.0 * filler_count - 8.0 * stutter_count - 7.0 * long_pauses)
    if filler_count:
        reasons.append(f"{filler_count} filler(s)")
    if stutter_count:
        reasons.append("word stutter")
    if long_pauses:
        reasons.append("mid-line hesitation")

    # 3. ASR confidence / articulation clarity (0..20)
    confs = [float(words[i].get("confidence", 1.0)) for i in indices]
    conf_score = 20.0 * (sum(confs) / len(confs))

    # 4. Vocal energy steadiness (0..8)
    s0, e0 = words[indices[0]]["start"], words[indices[-1]]["end"]
    energy_score = 4.0
    if full_db and win > 0:
        lvl = sounddet.level_between(full_db, win, s0, e0, "mean")
        diff = abs(lvl - speech_p80)
        energy_score = max(0.0, 8.0 - diff * 0.6)

    # 5. Recency tie-breaker (0..8): creators typically redo until they nail the delivery
    recency = 8.0 * (take_pos / max(1, total_takes - 1)) if total_takes > 1 else 0.0
    if take_pos == total_takes - 1 and total_takes > 1:
        reasons.append("latest take")

    total = round(min(100.0, completeness + fluency + conf_score + energy_score + recency), 1)
    return total, reasons


def take_similarity(a: list[str], b: list[str]) -> float:
    """0..1: how far line B says line A again, in A's order. Filler words are ignored.

    Half is coverage (the share of A's content words that B says too) and half is order (difflib's
    ratio of A against the opening of B, A's length plus three words). A redo that runs on past the
    failed attempt still scores high; two lines that only share an opener ("we built the") score low.
    """
    a = [t for t in a if t and t not in _FILLER_WORDS]
    b = [t for t in b if t and t not in _FILLER_WORDS]
    if not a or not b:
        return 0.0
    order = difflib.SequenceMatcher(None, a, b[:len(a) + 3], autojunk=False).ratio()
    content = set(_content_tokens(a))
    coverage = len(content & set(_content_tokens(b))) / len(content) if content else order
    return round(0.5 * coverage + 0.5 * order, 3)


def _competing_takes(a_idx: list[int], b_idx: list[int], words: list[dict[str, Any]],
                     keep_repeats: bool = False) -> tuple[bool, str, float]:
    """Whether utterance B is another take of utterance A.

    Returns (competing, kind, similarity). kind is "mistake" for a false start (A breaks off and B starts
    the same words again) and "retake" for the same thought said again. Text similarity decides, with
    timing: past TAKE_MAX_GAP_SEC lines are never takes, and past 10 s they must be closer to match.
    """
    if not a_idx or not b_idx:
        return False, "", 0.0
    gap = words[b_idx[0]]["start"] - words[a_idx[-1]]["end"]
    if gap > TAKE_MAX_GAP_SEC:
        return False, "", 0.0
    a = [t for t in (_norm(words[i]["word"]) for i in a_idx) if t and t not in _FILLER_WORDS]
    b = [t for t in (_norm(words[i]["word"]) for i in b_idx) if t and t not in _FILLER_WORDS]
    if not a or not b:
        return False, "", 0.0
    sim = max(take_similarity(a, b), take_similarity(b, a))
    a_done = dialogue.ends_sentence(words[a_idx[-1]]["word"])
    prefix = 0
    while prefix < min(len(a), len(b)) and a[prefix] == b[prefix]:
        prefix += 1
    # Parallel clauses can share a lead-in but name different things after it.
    if prefix >= 2 and prefix < min(len(a), len(b)) and words[a_idx[-1]]["word"].rstrip().endswith(","):
        return False, "", sim
    # A finished line said again word for word right away is emphasis ("No. No." or a chant), not a take
    if a_done and a == b and gap < 1.5 and (len(a) <= 4 or keep_repeats):
        return False, "", sim

    # 1. False start: A breaks off and B starts over with A's opening words
    if not a_done and gap <= 3.5 and len(a) <= len(b) + 1:
        if prefix >= 2 and (any(t not in dialogue._OPENERS for t in a[:prefix]) or sim >= TAKE_GROUP_SIMILARITY):
            return True, "mistake", max(sim, TAKE_APPLY_SIMILARITY)
        if prefix >= 1 and len(a) <= 4 and len(a[0]) >= 4 and a[0] not in _STOPWORDS and len(b) > len(a):
            return True, "mistake", max(sim, TAKE_APPLY_SIMILARITY)

    # 2. The speaker reset and restarted the same thought, possibly in other words
    if dialogue.restart_after_pause(a, b, gap):
        return True, "retake", sim

    # 3. The same thought said again
    need = TAKE_GROUP_SIMILARITY if gap <= 10.0 else max(TAKE_GROUP_SIMILARITY, 0.7)
    if len(a) >= 2 and len(b) >= 2 and sim >= need:
        return True, "retake", sim
    return False, "", sim


TAKE_PROPOSE_SIMILARITY = 0.65  # a complete line said again is listed as a take only at or above this
CLOSING_SHARE = 0.3             # the last 30% of the talk (at least 15 s) is its closing part


def _contains_run(longer: list[str], shorter: list[str]) -> bool:
    n = len(shorter)
    return 0 < n < len(longer) and any(longer[i:i + n] == shorter for i in range(len(longer) - n + 1))


def _worth_proposing(item: dict[str, Any], item_toks: list[str], win_toks: list[str], kind: str, sim: float,
                     last_end: float, span_all: float) -> bool:
    """Whether a take that stays in the cut is worth listing for review.

    Not when the lines are only loosely alike, when one is too short to be a take of anything
    ("you know."), when the weaker take says everything the better one says and more ("If you know,
    you know."), or when removing it would drop the closing call to action.
    """
    a = [t for t in item_toks if t and t not in _FILLER_WORDS]
    b = [t for t in win_toks if t and t not in _FILLER_WORDS]
    # A false start breaks off early, so it may be short and only loosely alike: it is always listed.
    if kind == "retake" and (sim < TAKE_PROPOSE_SIMILARITY or min(len(_content_tokens(a)), len(_content_tokens(b))) < 2):
        return False
    if _contains_run(a, b):
        return False
    closing = item["end"] >= last_end - max(15.0, CLOSING_SHARE * span_all)
    va, vb = dialogue.leading_verb(a), dialogue.leading_verb(b)
    if closing and (dialogue.is_call_to_action(item["text"]) or va in dialogue.IMPERATIVE_VERBS):
        if sim < TAKE_APPLY_SIMILARITY:
            return False
        # Two closing steps that open with different verbs ("Use the template", "Download the template")
        # are separate instructions, not two takes of one.
        if va != vb and va in dialogue.IMPERATIVE_VERBS and vb in dialogue.IMPERATIVE_VERBS:
            return False
    return True


def _repeat_count(toks: list[str], start: int, length: int, limit: int) -> int:
    """How many times toks[start:start+length] is said back to back from `start`."""
    phrase = toks[start:start + length]
    count, k = 1, start + length
    while k + length <= limit and toks[k:k + length] == phrase:
        count += 1
        k += length
    return count


def detect_retakes_and_mistakes(
    words: list[dict[str, Any]],
    full_db: list[float],
    win: float,
    blocked_spans: list[dict[str, Any]],
    *,
    auto_retakes: bool = True,
    remove_fillers: bool = False,
    sounds: list[dict[str, Any]] | None = None,
    retakes: str | None = None,
    fillers: str | None = None,
    keep_repeats: bool = False,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Find false starts, repeated takes (picking the best one), stutters and isolated fillers.

    retakes: "auto" removes false starts (an attempt that broke off before a complete take) and lists the
    other takes for review,
    "propose" lists every take for review, "remove" removes every weaker take, "off" skips takes.
    fillers: "remove", "propose" (listed for review) or "keep". keep_repeats keeps every repeated word.

    Returns (spans, take_groups). A span with "proposed": True stays in the cut as a review item.
    """
    if not words:
        return [], []
    retake_mode = retakes or ("auto" if auto_retakes else "off")
    filler_mode = fillers or ("remove" if remove_fillers else "keep")
    blocked: set[int] = set()
    for i, w in enumerate(words):
        mid = (w["start"] + w["end"]) / 2.0
        if any(s["start"] <= mid <= s["end"] for s in blocked_spans):
            blocked.add(i)

    speech_p80 = sounddet.percentile(full_db, 80) if full_db else -20.0
    spans: list[dict[str, Any]] = []
    take_groups: list[dict[str, Any]] = []
    claimed: set[int] = set(blocked)
    toks = [_norm(w["word"]) for w in words]

    if retake_mode != "off":
        # Step A: immediate phrase restarts inside one utterance ("and all of this makes and all of this lets")
        utterances = _split_utterances(words, blocked)
        split_utterances: list[list[int]] = []
        for utt in utterances:
            cut_at = 0
            u_len = len(utt)
            idx = 0
            utt_toks = [toks[k] for k in utt]
            while idx < u_len:
                found_restart = False
                skip_to = idx + 1
                for nxt in range(idx + 2, min(u_len, idx + 10)):
                    if utt_toks[idx] in _FILLER_WORDS or not utt_toks[idx]:
                        break
                    if utt_toks[idx] != utt_toks[nxt]:
                        continue
                    match_len = 0
                    while (idx + match_len < nxt and nxt + match_len < u_len
                           and utt_toks[idx + match_len] == utt_toks[nxt + match_len]):
                        match_len += 1
                    if match_len >= 2 and len(set(utt_toks[idx:idx + match_len])) >= 2:
                        # a phrase said three times back to back is rhythm, not a restart; with
                        # keep_repeats any whole phrase said again back to back stays
                        whole = nxt - idx == match_len
                        count = _repeat_count(utt_toks, idx, match_len, u_len) if whole else 1
                        if whole and (count >= 3 or keep_repeats):
                            skip_to = idx + count * match_len
                            break
                        if nxt > cut_at:
                            split_utterances.append(utt[cut_at:nxt])
                            cut_at = nxt
                            idx = nxt
                            found_restart = True
                            break
                if not found_restart:
                    idx = skip_to
            if cut_at < u_len:
                split_utterances.append(utt[cut_at:])

        # Step B: chain competing nearby utterances into take groups
        n_utt = len(split_utterances)
        group_ids = list(range(n_utt))
        pair_info: dict[tuple[int, int], tuple[str, float]] = {}

        def find_root(x: int) -> int:
            while group_ids[x] != x:
                group_ids[x] = group_ids[group_ids[x]]
                x = group_ids[x]
            return x

        for i in range(n_utt):
            for j in range(i + 1, min(n_utt, i + 5)):
                is_comp, why, sim = _competing_takes(split_utterances[i], split_utterances[j], words, keep_repeats)
                if is_comp:
                    ri, rj = find_root(i), find_root(j)
                    if ri != rj:
                        group_ids[rj] = ri
                    pair_info[(i, j)] = (why, sim)

        grouped: dict[int, list[int]] = {}
        for i in range(n_utt):
            grouped.setdefault(find_root(i), []).append(i)

        tg_num = 0
        last_end = words[-1]["end"]
        span_all = max(1e-6, last_end - words[0]["start"])
        for members in sorted(grouped.values(), key=lambda m: min(m)):
            if len(members) < 2:
                continue
            members.sort()
            utts = [split_utterances[m] for m in members]
            max_words = max(len([t for t in (toks[k] for k in u) if t not in _FILLER_WORDS]) for u in utts)
            scored = []
            for pos, (m_idx, u) in enumerate(zip(members, utts)):
                score, notes = _score_take(u, words, full_db, win, speech_p80, max_words, pos, len(utts))
                support = dialogue.acoustic_support(sounds or [], words, u)
                if support < 0.5:
                    score = round(max(0.0, score - 60.0 * (0.5 - support) / 0.5 - 20.0), 1)
                    notes = notes + ["little speech heard under the words"]
                scored.append({
                    "memberIdx": m_idx, "indices": u, "takeIndex": pos + 1,
                    "start": words[u[0]]["start"], "end": words[u[-1]]["end"],
                    "text": " ".join(words[k]["word"] for k in u).strip(), "score": score, "notes": notes,
                })
            # Pick the highest-scoring take (ties favor the later take)
            winner = max(scored, key=lambda x: (x["score"], x["takeIndex"]))
            win_toks = [toks[k] for k in winner["indices"]]
            win_content = set(_content_tokens(win_toks))
            win_done = dialogue.ends_sentence(words[winner["indices"][-1]]["word"])
            for item in scored:
                if item is winner:
                    item["applied"] = True
                    continue
                pairs = [v for (a, b), v in pair_info.items() if item["memberIdx"] in (a, b)]
                kind = "mistake" if any(why == "mistake" for why, _ in pairs) else (pairs[0][0] if pairs else "retake")
                item_toks = [toks[k] for k in item["indices"]]
                sim = max(take_similarity(item_toks, win_toks), take_similarity(win_toks, item_toks))
                unique = set(_content_tokens(item_toks)) - win_content
                broke_off = not dialogue.ends_sentence(words[item["indices"][-1]]["word"])
                if retake_mode == "remove":
                    apply = True
                elif retake_mode == "auto":
                    # only a false start goes on its own: an earlier attempt that broke off before a complete
                    # take. A complete line said again stays and is listed, since the speaker may mean both.
                    apply = kind == "mistake" and broke_off and item["takeIndex"] < winner["takeIndex"] \
                        and (win_done or len(winner["indices"]) > len(item["indices"]))
                else:
                    apply = False
                item.update({"applied": apply, "kind": kind, "similarity": round(sim, 3), "unique": sorted(unique)})
                if not apply:
                    item["skip"] = not _worth_proposing(item, item_toks, win_toks, kind, sim, last_end, span_all)
            # A take not worth a proposal stays in the cut as plain speech, outside any group.
            scored = [x for x in scored if not x.get("skip")]
            if len(scored) < 2:
                continue
            for pos, x in enumerate(scored):
                x["takeIndex"] = pos + 1
            tg_num += 1
            tg_id = f"tg{tg_num:03d}"
            proposed_group = not any(item["applied"] for item in scored if item is not winner)
            group_record: dict[str, Any] = {
                "id": tg_id,
                "phrase": " ".join(winner["text"].split()[:6]),
                "takes": [],
                "recommendedTake": winner["takeIndex"],
            }
            if proposed_group:
                group_record["proposed"] = True
            else:
                group_record["selectedTake"] = winner["takeIndex"]
                group_record["selectedIndex"] = winner["takeIndex"]
            for item in scored:
                selected = item is winner and not proposed_group
                group_record["takes"].append({
                    "takeIndex": item["takeIndex"], "start": item["start"], "end": item["end"], "text": item["text"],
                    "wordCount": len(item["indices"]), "score": item["score"], "selected": selected,
                    "notes": item["notes"], "reason": "; ".join(item["notes"]),
                })
                if item is winner:
                    continue
                reason_text = (f"Take {item['takeIndex']}/{len(scored)} (score {item['score']} vs best Take "
                               f"{winner['takeIndex']}: {winner['score']})")
                span = {
                    "start": item["start"], "end": item["end"], "reason": item["kind"], "instruction": "",
                    "takeGroupId": tg_id, "takeIndex": item["takeIndex"], "takeCount": len(scored),
                    "takeScore": item["score"], "takeReason": reason_text,
                }
                if not item["applied"]:
                    new_words = f" It says new words: {', '.join(item['unique'][:5])}." if item["unique"] else ""
                    span.update({"proposed": True,
                                 "proposal": (f"Possible earlier take of \"{group_record['phrase']}\" (similarity "
                                              f"{item['similarity']:.2f}).{new_words} Kept for you to check: pick a take "
                                              f"with vibe_select_take, or keep both with vibe_reject_take.")})
                spans.append(span)
                for k in item["indices"]:
                    claimed.add(k)
            take_groups.append(group_record)

    grammatical = {"that", "had", "is", "in", "do", "on"}
    # Step C: single-word stutters ("the the", "I I"). Deliberate repetition stays: three or more in a row,
    # a pause or a comma between them, or a word people repeat for emphasis.
    if retake_mode != "off" and not keep_repeats:
        i = 0
        while i < len(words) - 1:
            a = toks[i]
            j = i
            while j + 1 < len(words) and toks[j + 1] == a and a:
                j += 1
            run = j - i + 1
            if run == 2 and i not in claimed and j not in claimed and a not in _EMPHASIS_REPEATS and a not in grammatical:
                gap = words[j]["start"] - words[i]["end"]
                if 0.0 <= gap < 0.30 and not _ends_clause(words[i]["word"]):
                    span = {"start": words[i]["start"], "end": words[i]["end"], "reason": "mistake", "instruction": "",
                            "takeReason": f"Word stutter ('{a} {a}')"}
                    # Two sustained, similarly voiced tokens may be intentional emphasis.
                    pair = words[i:j + 1]
                    db = [_speech_level(full_db, win, w["start"], w["end"], max(-45, speech_p80 - 15))
                          for w in pair]
                    clear_pair = (all(w["end"] - w["start"] >= 0.15 for w in pair)
                                  and None not in db and abs(db[0] - db[1]) <= 6)
                    if retake_mode == "propose" or (retake_mode == "auto" and clear_pair):
                        span.update({"proposed": True, "proposal": f"Repeated word '{a} {a}'. Kept for you to check."})
                    spans.append(span)
                    claimed.add(i)
            i = j + 1

    if filler_mode != "keep":
        for i, w in enumerate(words):
            if i in claimed or toks[i] not in _FILLER_WORDS:
                continue
            prev_gap = w["start"] - words[i - 1]["end"] if i > 0 else 1.0
            next_gap = words[i + 1]["start"] - w["end"] if i + 1 < len(words) else 1.0
            # Only isolated fillers with breathing room, so connected speech never clips
            if prev_gap >= 0.06 and next_gap >= 0.06:
                span = {"start": w["start"], "end": w["end"], "reason": "filler", "instruction": "",
                        "takeReason": f"Isolated filler ('{w['word'].strip()}')"}
                if filler_mode == "propose":
                    span.update({"proposed": True, "proposal": f"Filler '{w['word'].strip()}'. Kept for you to check."})
                spans.append(span)
                claimed.add(i)

    return sorted(spans, key=lambda s: s["start"]), take_groups


def _overlap(a0: float, a1: float, b0: float, b1: float) -> float:
    return max(0.0, min(a1, b1) - max(a0, b0))


def _merge(intervals: list[list[float]], gap: float = 0.0) -> list[list[float]]:
    out: list[list[float]] = []
    for s, e in sorted(intervals):
        if out and s - out[-1][1] <= gap:
            out[-1][1] = max(out[-1][1], e)
        else:
            out.append([s, e])
    return out


def _words_in(words: list[dict[str, Any]], s: float, e: float, pad: float = 5.0) -> list[dict[str, Any]]:
    lo = bisect.bisect_left(_starts(words), s - pad)
    out = []
    for index in range(lo, len(words)):
        w = words[index]
        if w["start"] >= e:
            break
        if w["end"] > s:
            out.append(w)
    return out


_STARTS_CACHE: dict[int, tuple[list[dict[str, Any]], list[float]]] = {}


def _starts(items: list[dict[str, Any]]) -> list[float]:
    hit = _STARTS_CACHE.get(id(items))
    if hit is None or hit[0] is not items or len(hit[1]) != len(items):
        hit = (items, [x["start"] for x in items])
        _STARTS_CACHE[id(items)] = hit
    return hit[1]


def _sound_at(sounds: list[dict[str, Any]], t: float, slack: float = 0.05) -> dict[str, Any] | None:
    i = bisect.bisect_right(_starts(sounds), t + slack) - 1
    if i >= 0 and sounds[i]["start"] - slack <= t <= sounds[i]["end"] + slack:
        return sounds[i]
    return None


def _hf_ratio(full_db: list[float], hf_db: list[float], win: float, t0: float, t1: float) -> float:
    full = sounddet.level_between(full_db, win, t0, t1, "mean")
    high = sounddet.level_between(hf_db, win, t0, t1, "mean")
    if full <= sounddet.FLOOR_DB + 1:
        return 0.0
    return min(1.0, 10 ** ((high - full) / 10.0))


def attached_breaths(sounds, words, full_db, hf_db, win, line, unsure=None):
    """Look inside merged speech runs for a quiet inhale that leads into a voiced word.

    A quiet, dull stretch straight after a word can be that word's soft last syllable, and word labels
    often end early. It is never removed: it is kept and, when `unsure` is given, listed there so a
    person can listen.
    """
    breaths = []
    order = {id(w): i for i, w in enumerate(words)}
    for s in sounds:
        inside = _words_in(words, s["start"], s["end"])
        if s["end"] - s["start"] < BREATH_MIN_SEC + 0.08 or not inside:
            continue
        # each word with the rest of its sound after an early label end
        heard = [(w["start"], _grow_to_sound(words, order[id(w)], sounds)[1]) for w in inside]
        start = round(s["start"] / win)
        parts = sounddet.find_sounds(full_db[start:round(s["end"] / win)], line, win, merge_gap_sec=0.01)

        def spoken(j: int) -> bool:
            return 0 <= j < len(parts) and bool(
                _words_in(words, s["start"] + parts[j]["start"], s["start"] + parts[j]["end"]))

        for i, part in enumerate(parts):
            a, b = (round(s["start"] + part[k], 4) for k in ("start", "end"))
            if not BREATH_MIN_SEC <= b - a <= 0.8 or _words_in(words, a, b):
                continue
            high = _hf_ratio(full_db, hf_db, win, a, b)
            if high > BREATH_RATIO:
                continue
            below = max((parts[j]["peakDbfs"] - part["peakDbfs"] for j in (i - 1, i + 1) if spoken(j)), default=0.0)
            if below < 20:
                continue
            if spoken(i - 1) or any(_overlap(a, b, w0, w1) > 0.02 for w0, w1 in heard):
                if unsure is not None:
                    unsure.append({"start": a, "end": b, "highShare": round(high, 3),
                                   "belowSpeechDb": round(below, 1), "afterWord": True})
                continue
            breaths.append({"start": a, "end": b})
    return breaths


def classify_breaths(sounds: list[dict[str, Any]], words: list[dict[str, Any]] | None, full_db: list[float],
                     hf_db: list[float], win: float, uncertain: list[dict[str, Any]] | None = None
                     ) -> list[dict[str, float]]:
    """Inhales between phrases: unvoiced runs of 0.12 s or more, outside any word, at least 10 dB under the
    words around them, with at most 15% of their energy above 5 kHz.

    A word-final s or z carries over 30% above 5 kHz and is never a breath. A run between the two, or one
    almost as loud as the words, could be either; it is kept and, when `uncertain` is given, listed there
    so a person can listen.
    """
    if not sounds:
        return []
    speech_mean = sounddet.percentile([s["meanDbfs"] for s in sounds], 75)
    breaths = []
    for idx, s in enumerate(sounds):
        dur = s["end"] - s["start"]
        if dur > 0.8 or dur < BREATH_MIN_SEC:
            continue
        if words is not None:
            if any(_overlap(s["start"], s["end"], w["start"], w["end"]) > 0.02 for w in _words_in(words, s["start"], s["end"])):
                continue
        # the words around it: the loudest nearby sound runs that are not this one
        near = [x.get("peakDbfs", x["meanDbfs"]) for x in sounds[max(0, idx - 3):idx + 4]
                if x is not s and abs(x["start"] - s["start"]) <= 2.0 and x["end"] - x["start"] >= 0.12]
        around = max(near) if near else speech_mean
        below = around - s.get("peakDbfs", s["meanDbfs"])
        hf = _hf_ratio(full_db, hf_db, win, s["start"], s["end"])
        if hf <= BREATH_RATIO and below >= BREATH_BELOW_SPEECH_DB:
            breaths.append({"start": s["start"], "end": s["end"]})
        elif uncertain is not None and hf < CONSONANT_RATIO and below >= BREATH_BELOW_SPEECH_DB - 4.0:
            uncertain.append({"start": s["start"], "end": s["end"], "highShare": round(hf, 3),
                              "belowSpeechDb": round(below, 1)})
    return breaths


def unexplained_sounds(sounds: list[dict[str, Any]], words: list[dict[str, Any]],
                       breaths: list[dict[str, Any]], uncertain: list[dict[str, Any]],
                       markers: list[dict[str, Any]] | None = None) -> list[dict[str, Any]]:
    """Sound islands without a transcript or an existing breath decision that may be missed speech.

    Three kinds of sound are left out, so they go with the pause they sit in:
    - one far under the level of the speech (a tick, a rustle, room noise);
    - one shorter than the minimum duration for missed speech;
    - a short one between a spoken marker (`markers`) and the next word, where the speaker is
      resetting. A long one there may be the start of the redo, and stays.
    """
    known = {(s["start"], s["end"]) for s in breaths + uncertain}
    peaks = [s["peakDbfs"] for s in sounds if "peakDbfs" in s and _words_in(words, s["start"], s["end"])]
    peaks = peaks or [s["peakDbfs"] for s in sounds if "peakDbfs" in s]
    speech = sounddet.percentile(peaks, 75) if peaks else 0.0
    starts = _starts(words)
    missing = []
    for snd in sounds:
        start, end = snd["start"], snd["end"]
        if end - start + 1e-6 < UNHEARD_MIN_SEC or (start, end) in known:
            continue
        spoken = _words_in(words, start, end)
        if not spoken:
            if snd.get("peakDbfs", speech) <= speech - UNHEARD_BELOW_SPEECH_DB:
                continue
            before = bisect.bisect_right(starts, start) - 1
            if markers and before >= 0 and end - start < UNHEARD_AFTER_MARKER_SEC:
                mid = (words[before]["start"] + words[before]["end"]) / 2
                if any(m["start"] - 1e-6 <= mid <= m["end"] + 1e-6 for m in markers):
                    continue
            missing.append(snd)
            continue
        # A single merged run can include an entire unrecognized phrase between two words.
        cursor = start
        for w in spoken:
            if w["start"] - cursor >= 1:
                missing.append({"start": cursor, "end": w["start"]})
            cursor = max(cursor, w["end"])
        if end - cursor >= 1:
            missing.append({"start": cursor, "end": end})
    return missing


def _unheard_note(snd: dict[str, Any]) -> dict[str, Any]:
    return {"atSec": round(snd["start"], 3), "kind": "unheard_sound", "severity": "check",
            "message": f"Kept a {snd['end'] - snd['start']:.2f} s sound missing from the transcript. "
                       "Listen for missed speech."}


def _unheard_notes(found: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """One note for each kept sound with no words, or one note for all of them when there are many."""
    if len(found) <= UNHEARD_NOTES_MAX:
        return [_unheard_note(snd) for snd in found]
    found = sorted(found, key=lambda snd: snd["start"])
    times = [round(snd["start"], 3) for snd in found[:UNHEARD_NOTES_MAX]]
    total = sum(snd["end"] - snd["start"] for snd in found)
    first = [f"{t:.2f} s" for t in times]
    return [{"atSec": times[0], "kind": "unheard_sound", "severity": "check", "count": len(found), "timesSec": times,
             "message": f"Kept {len(found)} sounds missing from the transcript, {total:.1f} s in all. "
                        f"The first are at {', '.join(first[:-1])} and {first[-1]}. Listen for missed speech."}]


def protected_media(sounds: list[dict[str, Any]], words: list[dict[str, Any]] | None) -> list[list[float]]:
    """Long sustained sounds with almost no transcribed words (music, screen audio, playback)."""
    if words is None:
        return []
    out = []
    for s in sounds:
        dur = s["end"] - s["start"]
        if dur < PROTECT_MIN_SEC:
            continue
        spoken = sum(_overlap(s["start"], s["end"], w["start"], w["end"]) for w in _words_in(words, s["start"], s["end"]))
        if spoken / dur < 0.10:
            out.append([s["start"], s["end"]])
    return out


def compute_level_bars(full_db: list[float], line: float) -> dict[str, float]:
    """Room-tone-adaptive acoustic thresholds for articulation and onset safety."""
    if not full_db:
        return {"roomP99": -60.0, "speechP85": -18.0, "articulation": ARTICULATION_FLOOR_DBFS, "fricativeFloor": -50.0}
    _, room_p99 = sounddet.room_tone(full_db)
    speech_p85 = sounddet.percentile(full_db, 85)
    # Catch soft consonant tails (~24 dB below speech, at least 6.5 dB above room tone p99)
    articulation = max(room_p99 + 6.5, min(TAIL_CONTACT_DBFS, max(ARTICULATION_FLOOR_DBFS, speech_p85 - 24.0)))
    articulation = min(articulation, max(line, room_p99 + 8.0))
    fricative_floor = max(room_p99 + 4.5, min(line, articulation - 4.0))
    return {
        "roomP99": round(room_p99, 2),
        "speechP85": round(speech_p85, 2),
        "articulation": round(articulation, 2),
        "fricativeFloor": round(fricative_floor, 2),
    }


def check_edges(kept: list[list[float]], full_db: list[float], hf_db: list[float], win: float, line: float,
                duration: float, fences: list[tuple[float, float]] | None = None) -> tuple[list[list[float]], int, int]:
    """Push kept edges outward past word decays, fricatives, and stop-consonant releases.

    Returns (kept, fixed, residual).
    """
    bars = compute_level_bars(full_db, line)
    threshold = bars["articulation"]
    fric_floor = bars["fricativeFloor"]

    def touching(t0: float, t1: float) -> bool:
        lvl = sounddet.level_between(full_db, win, t0, t1, "max")
        if lvl > threshold:
            return True
        return lvl > fric_floor and _hf_ratio(full_db, hf_db, win, t0, t1) > FRICATIVE_RATIO

    def find_stop_release(end_t: float, limit: float) -> float | None:
        """Look ahead past a brief stop-consonant closure for a /t/, /k/, /p/, or /s/ burst."""
        scan_hi = min(limit, end_t + STOP_CLOSURE_LOOKAHEAD)
        t = end_t + win
        burst_end: float | None = None
        while t < scan_hi:
            if touching(t - win, t + win):
                # Follow the burst until it drops back to quiet (a short burst, so we never swallow the next phrase)
                b_end = t + win
                burst_limit = min(limit, t + STOP_BURST_MAX)
                while b_end < burst_limit and touching(b_end - win, b_end + win):
                    b_end = min(burst_limit, b_end + win)
                # Confirm it settles into quiet after the burst (otherwise it's the next full word)
                if b_end + 0.025 <= limit and not touching(b_end + 0.005, b_end + 0.025):
                    burst_end = min(limit, b_end + 0.020)
                break
            t += win
        return burst_end

    fence_list = sorted(fences or [])

    def fenced(t: float) -> bool:
        # an edge that meets a removed take or filler was already placed in the speech valley;
        # growing it would let the removed words leak back in
        return any(f0 - 0.06 <= t <= f1 + 0.06 for f0, f1 in fence_list)

    fixed = residual = 0
    for idx, rng in enumerate(kept):
        lo = kept[idx - 1][1] if idx > 0 else 0.0
        hi = kept[idx + 1][0] if idx + 1 < len(kept) else duration
        end_fenced, start_fenced = fenced(rng[1]), fenced(rng[0])
        if end_fenced:
            hi = rng[1]
        else:
            hi = min([hi] + [f0 for f0, _ in fence_list if f0 >= rng[1]])
        if start_fenced:
            lo = rng[0]
        else:
            lo = max([lo] + [f1 for _, f1 in fence_list if f1 <= rng[0]])
        # Tail contact + stop-consonant release protection
        if touching(rng[1] - 0.015, rng[1]):
            end, limit = rng[1], min(hi, rng[1] + MAX_EDGE_EXTEND)
            while end < limit and touching(end - 0.015, end):
                end = min(limit, end + win)
            if end + 0.015 <= limit and not touching(end, end + 0.015):
                end = min(limit, end + 0.015)
            fixed += 1
            residual += int(touching(end - 0.010, end) and end < duration)
            rng[1] = end
        # Always look ahead past any brief stop closure for /t/, /k/, /p/, /s/ release bursts
        release = find_stop_release(rng[1], min(hi, rng[1] + MAX_EDGE_EXTEND))
        if release is not None and release > rng[1]:
            rng[1] = release
            fixed += 1
        # Head contact protection (soft attacks & plosive pre-voice puffs)
        if rng[0] > 0 and touching(rng[0], rng[0] + 0.015):
            start, limit = rng[0], max(lo, rng[0] - MAX_EDGE_EXTEND)
            while start > limit and touching(start, start + 0.015):
                start = max(limit, start - win)
            if start - 0.015 >= limit and not touching(start - 0.015, start):
                start = max(limit, start - 0.015)
            fixed += 1
            residual += int(touching(start, start + 0.010) and start > 0)
            rng[0] = start
    return _merge(kept), fixed, residual


def min_keep_sec(fps: float) -> float:
    if fps and fps > 1:
        return 1.0 / fps
    return 1.0 / 24.0


def drop_subframe_keeps(ranges: list[dict[str, Any]], fps: float) -> tuple[list[dict[str, Any]], int]:
    """Drop kept pieces shorter than one frame. Touching kept ranges play as one piece, so a short
    range that touches another kept range stays."""
    floor = min_keep_sec(fps)
    spans = _merged_kept(ranges)
    dropped = 0
    out: list[dict[str, Any]] = []
    for r in ranges:
        item = dict(r)
        s0, e0 = float(item["srcStart"]), float(item["srcEnd"])
        span = next((sp for sp in spans if sp[0] - 1e-6 <= s0 and e0 <= sp[1] + 1e-6), [s0, e0])
        dur = span[1] - span[0]
        if item.get("kept") and dur < floor - 1e-4:
            item["kept"] = False
            if not item.get("reason") or item.get("reason") == "speech":
                item["reason"] = "silence"
            dropped += 1
        out.append(item)
    return out, dropped


def snap_to_frames(kept: list[list[float]], fps: float, duration: float,
                   fences: list[tuple[float, float]] | None = None,
                   speech: list[tuple[float, float]] | None = None) -> list[list[float]]:
    """Put every kept edge on a frame edge.

    In a plain pause an edge moves outward, which only adds quiet. Beside a fence (a removed take,
    marker, filler or breath) it moves inward, so the grid never brings removed sound back. The one
    exception: when that inward frame edge would fall inside the kept speech next to it (`speech`,
    the sound spans of the kept words), the outward one stays. A frame of the removed sound is a
    smaller fault than a clipped word. With no fences given, every edge moves inward.
    """
    if fps <= 0:
        return kept
    # Undo six-decimal serialization error before rounding an already aligned edge.
    tolerance = fps * 0.0000005 + 1e-9
    full_frames = math.floor(duration * fps + tolerance)
    out = []
    for s, e in kept:
        first = out_first = math.floor(s * fps + tolerance)
        stop = out_stop = math.ceil(e * fps - tolerance)
        if fences is None:
            first = math.ceil(s * fps - tolerance)
            stop = math.floor(e * fps + tolerance)
        else:
            for a, b in fences:
                if b <= s + 1e-6:
                    first = max(first, math.ceil(b * fps - tolerance))
                if a >= e - 1e-6:
                    stop = min(stop, math.floor(a * fps + tolerance))
            inside = [(max(p0, s), min(p1, e)) for p0, p1 in speech or [] if p1 > s + 1e-6 and p0 < e - 1e-6]
            if inside and first > out_first and first / fps > min(p0 for p0, _ in inside) + 1e-6:
                first = out_first
            if inside and stop < out_stop and stop / fps < max(p1 for _, p1 in inside) - 1e-6:
                stop = out_stop
        if min(stop, full_frames) > first:
            out.append([round(first / fps, 6), round(min(duration, stop / fps), 6)])
    return _merge(out)


# --------------------------------------------------------------------------- ranges, audit and metrics

def _texts(words: list[dict[str, Any]] | None, s: float, e: float) -> tuple[str, str, str]:
    if not words:
        return "", "", ""
    starts = _starts(words)
    lo = bisect.bisect_left(starts, s - 5.0)
    hi = bisect.bisect_left(starts, e + 5.0)
    near = words[max(0, lo - 6):hi + 6]
    inside = [w for w in near if s <= (w["start"] + w["end"]) / 2 < e]
    before = [w for w in near if (w["start"] + w["end"]) / 2 < s][-6:]
    after = [w for w in near if (w["start"] + w["end"]) / 2 >= e][:6]
    join = lambda ws: " ".join(w["word"] for w in ws).strip()  # noqa: E731
    return join(before), join(inside), join(after)


_TAKE_KEYS = ("takeGroupId", "takeIndex", "takeCount", "takeScore", "takeReason")
_MARK_KEYS = _TAKE_KEYS + ("proposed", "proposal")
# Removed ranges that carry their own decision: a take, a marker, a filler or a hand trim.
_DECISION_REASONS = ("retake", "mistake", "command", "filler", "trim")


def build_ranges(kept: list[list[float]], duration: float, labels: list[dict[str, Any]],
                 words: list[dict[str, Any]] | None, protected: list[list[float]],
                 take_groups: list[dict[str, Any]] | None = None,
                 marks: list[dict[str, Any]] | None = None) -> list[dict[str, Any]]:
    """Cover [0, duration] with kept and removed ranges; removed pieces carry their reason & take metadata.

    `marks` are kept spans that need a range of their own: each take of a take group, so a swap moves
    exactly that take, and each proposal ("proposed": True), so the cut list shows it as a row that can
    be cut with one click. A kept piece is split at their edges; render joins touching kept ranges again.
    """
    pieces: list[tuple[float, float, bool]] = []
    cursor = 0.0
    for s, e in kept:
        if s > cursor:
            pieces.append((cursor, s, False))
        pieces.append((s, e, True))
        cursor = e
    if duration > cursor:
        pieces.append((cursor, duration, False))

    marks = sorted(marks or [], key=lambda m: m["start"])
    ranges: list[dict[str, Any]] = []
    for s, e, keep in pieces:
        if keep:
            edges = [s]
            for b in sorted({b for m in marks for b in (m["start"], m["end"]) if s + 0.05 < b < e - 0.05}):
                if b - edges[-1] >= 0.05:  # never split off a piece shorter than a frame or two
                    edges.append(b)
            edges.append(e)
            for a, b in zip(edges, edges[1:]):
                reason = "protected_media" if any(_overlap(a, b, p0, p1) >= 0.5 * (p1 - p0) for p0, p1 in protected) \
                    and not (words and _words_in(words, a, b)) else "speech"
                item: dict[str, Any] = {"srcStart": a, "srcEnd": b, "kept": True, "reason": reason}
                mark = next((m for m in marks if _overlap(a, b, m["start"], m["end"]) >= 0.5 * (b - a)), None)
                if mark:
                    if mark.get("proposed"):
                        item["reason"] = mark["reason"]
                    for k in _MARK_KEYS:
                        if k in mark:
                            item[k] = mark[k]
                ranges.append(item)
            continue
        cuts = sorted({s, e, *[b for lab in labels for b in (lab["start"], lab["end"]) if s < b < e]})
        for a, b in zip(cuts, cuts[1:]):
            if b - a < 0.001:
                continue
            mid = (a + b) / 2
            lab = next((x for x in labels if x["start"] <= mid < x["end"]), None)
            reason = lab["reason"] if lab else "silence"
            instr = lab.get("instruction", "") if lab else ""
            if ranges and not ranges[-1]["kept"] and ranges[-1]["reason"] == reason and reason == "silence":
                ranges[-1]["srcEnd"] = b
                continue
            item = {"srcStart": a, "srcEnd": b, "kept": False, "reason": reason}
            if instr:
                item["commandInstruction"] = instr
            if lab:
                for k in _TAKE_KEYS + ("reviewNote",):
                    if k in lab:
                        item[k] = lab[k]
            ranges.append(item)
    return finalize_ranges(ranges, words)


def assign_decisions(ranges: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Group removed ranges into decisions: one per removed idea, with its reason.

    A run of removed ranges between two kept ones is one decision ("pause + 4 breaths"). A take, marker,
    filler or hand trim inside the run takes the pauses and breaths next to it; two different ones in
    the same run stay two decisions. Each removed range gets decisionId (shared by its decision) and
    decisionReason (the idea's reason). Kept ranges carry neither.
    """
    current: dict[str, Any] | None = None
    members: list[tuple[dict[str, Any], list[dict[str, Any]]]] = []
    for r in ranges:
        r.pop("decisionId", None)
        r.pop("decisionReason", None)
        if r.get("kept"):
            current = None
            continue
        reason = r.get("reason") or "silence"
        key = (reason, r.get("takeGroupId"), r.get("takeIndex")) if reason in _DECISION_REASONS else None
        if current is None or (key and current["key"] and key != current["key"]):
            current = {"key": key, "ranges": []}
            members.append((current, current["ranges"]))
        elif key and not current["key"]:
            current["key"] = key
        current["ranges"].append(r)
    for info, rs in members:
        if info["key"]:
            why = info["key"][0]
        else:
            seconds: dict[str, float] = {}
            for r in rs:
                why_r = r.get("reason") or "silence"
                seconds[why_r] = seconds.get(why_r, 0.0) + float(r["srcEnd"]) - float(r["srcStart"])
            why = max(seconds, key=lambda k: seconds[k])
        did = f"d-{rs[0].get('id', '')}"
        for r in rs:
            r["decisionId"] = did
            r["decisionReason"] = why
    return ranges


_SHOW_CUE = re.compile(
    r"\b(?:watch (?:this|what|how|closely|the)|look (?:at|here|closely)|take a look|"
    r"notice (?:this|what|how|the)|let me show you|compare (?:these|the|those)|see what happens)\b", re.I)


def flag_picture_pauses(ranges: list[dict[str, Any]], words: list[dict[str, Any]] | None) -> None:
    """Ask for a source-picture check without deciding what a silent shot means or changing timing."""
    long_pauses = []
    previous_end = 0.0
    for decision, rows in groupby(ranges, key=lambda r: r.get("decisionId")):
        if decision is None:
            continue
        removed = list(rows)
        first = removed[0]
        start, end = first["srcStart"], removed[-1]["srcEnd"]
        since, previous_end = max(previous_end, start - 6.0), end
        # One breath can split one pause into three rows. Never relabel a take, command or manual trim.
        if end - start < 0.75 or any(r["reason"] not in ("silence", "breath") or r.get("reviewNote") for r in removed):
            continue
        context = _words_in(words, since, start) if words else []
        line = " ".join(w["word"] for w in context[-16:]).strip().rstrip('”’"\')]}»')
        if line.endswith(("?", "？", "؟")):
            first["reviewNote"] = "Pause after a question. Check the source and leave enough time to look or answer."
        elif dialogue.english_rules.get() and _SHOW_CUE.search(re.split(r"[.!?]+\s+", line)[-1]):
            first["reviewNote"] = "Possible silent demonstration. Check the source picture and restore any missing action."
        elif end - start >= 2.0:
            long_pauses.append((end - start, first))
    # No transcript or recognizable cue is needed to inspect the largest gaps.
    for _, first in sorted(long_pauses, key=lambda item: -item[0])[:3]:
        first["reviewNote"] = "Long pause removed. Check the source for a gesture, screen change or reveal."


def finalize_ranges(ranges: list[dict[str, Any]], words: list[dict[str, Any]] | None = None) -> list[dict[str, Any]]:
    rec = 0.0
    out = []
    for i, r in enumerate(sorted(ranges, key=lambda x: x["srcStart"])):
        s, e = round(float(r["srcStart"]), 6), round(float(r["srcEnd"]), 6)
        item = dict(r)
        item.update({"id": r.get("id") or f"r{i:04d}", "srcStart": s, "srcEnd": e,
                     "duration": round(e - s, 6), "recStart": round(rec, 6), "kept": bool(r.get("kept"))})
        if words is not None:
            item["beforeText"], item["text"], item["afterText"] = _texts(words, s, e)
        if item["kept"]:
            rec += e - s
        out.append(item)
    return assign_decisions(out)


def removed_spans(ranges: list[dict[str, Any]]) -> list[dict[str, float]]:
    spans: list[dict[str, float]] = []
    for r in ranges:
        if r["kept"]:
            continue
        if spans and abs(spans[-1]["atOriginalSec"] + spans[-1]["removedSec"] - r["srcStart"]) < 1e-6:
            spans[-1]["removedSec"] = round(spans[-1]["removedSec"] + r["duration"], 6)
        else:
            spans.append({"atOriginalSec": r["srcStart"], "removedSec": r["duration"], "outputSec": r["recStart"]})
    return spans


def join_metrics(ranges: list[dict[str, Any]], sounds: list[dict[str, Any]], levels: dict[str, Any],
                 residual: int, breaths: int, retakes: int = 0, fillers: int = 0) -> dict[str, Any]:
    """Quiet heard at each join (rule of thumb on camera: median about 0.05 s, flag over 0.10 s)."""
    kept = _merged_kept(ranges)
    pauses = []
    for a, b in zip(kept, kept[1:]):
        last_sound = max((min(s["end"], a[1]) for s in sounds if s["start"] < a[1] and s["end"] > a[0]),
                         default=a[0])
        first_sound = min((max(s["start"], b[0]) for s in sounds if s["start"] < b[1] and s["end"] > b[0]),
                          default=b[1])
        pauses.append(max(0.0, a[1] - last_sound) + max(0.0, first_sound - b[0]))
    return {
        "joins": len(pauses),
        "medianSec": round(sounddet.percentile(pauses, 50), 4) if pauses else 0.0,
        "p90Sec": round(sounddet.percentile(pauses, 90), 4) if pauses else 0.0,
        "maxSec": round(max(pauses), 4) if pauses else 0.0,
        "over010Count": sum(1 for p in pauses if p > 0.10),
        "roomToneMedianDbfs": levels["roomToneMedianDbfs"],
        "roomToneP99Dbfs": levels["roomToneP99Dbfs"],
        "soundLineDbfs": levels["soundLineDbfs"],
        "tailContactsToFix": residual,
        "breathsFlagged": breaths,
        "retakesDetected": retakes,
        "fillersRemoved": fillers,
    }


def _merged_kept(ranges: list[dict[str, Any]], touch: float = 1e-4) -> list[list[float]]:
    """Kept spans with touching kept ranges joined: two kept ranges that meet play as one."""
    out: list[list[float]] = []
    for r in sorted((r for r in ranges if r.get("kept")), key=lambda x: float(x["srcStart"])):
        s, e = float(r["srcStart"]), float(r["srcEnd"])
        if out and s - out[-1][1] <= touch:
            out[-1][1] = max(out[-1][1], e)
        else:
            out.append([s, e])
    return out


def _level_strip(full_db: list[float], win: float, t: float, span: float = 0.24, step: float = 0.02) -> str:
    """Compact RMS dBFS strip around an edge, with `|` marking the cut point."""
    left, right = [], []
    n = int(round(span / step))
    for k in range(n, 0, -1):
        val = sounddet.level_between(full_db, win, t - k * step, t - (k - 1) * step, "mean")
        left.append(str(int(round(val))))
    for k in range(n):
        val = sounddet.level_between(full_db, win, t + k * step, t + (k + 1) * step, "mean")
        right.append(str(int(round(val))))
    return " ".join(left) + " | " + " ".join(right)


def _cached_bands(cache: Path | None) -> tuple[list[float], list[float]] | None:
    if cache is None:
        return None
    try:
        data = cache.read_bytes()
    except OSError:
        return None
    payload = memoryview(data)[32:]
    if not payload or len(payload) % 16 or hashlib.sha256(payload).digest() != data[:32]:
        return None
    values = payload.cast("d")
    mid = len(values) // 2
    _mark_used(cache)
    return values[:mid].tolist(), values[mid:].tolist()


def _analysis_levels(src: Path, workdir: Path, wavs: tuple[Path, Path] | None = None,
                     line_offset: float = sounddet.DEFAULT_LINE_OFFSET_DB
                     ) -> tuple[list[float], list[float], float, dict[str, Any]]:
    """Keep the measured bands, recomputing the sound line for each requested threshold."""
    win = sounddet.WINDOW_MS / 1000.0
    cache = _cache_file(src, "levels-v2", sys.byteorder, str(win))
    bands = _cached_bands(cache)
    if bands is None:
        full, high = wavs or extract_analysis(src, workdir)
        try:
            full_db = sounddet.wav_levels(full)[0]
            hf_db = sounddet.wav_levels(high)[0]
        finally:
            if not wavs:
                full.unlink(missing_ok=True)
                high.unlink(missing_ok=True)
        if cache and len(full_db) == len(hf_db):
            data = array("d", full_db)
            data.extend(hf_db)
            _save_cache(cache, hashlib.sha256(data).digest() + data.tobytes())
    else:
        full_db, hf_db = bands
    return full_db, hf_db, win, sounddet.analyze_levels(full_db, win, line_offset)


def join_edges(full_db: list[float], hf_db: list[float], win: float, levels: dict[str, Any],
               ranges: list[dict[str, Any]], words: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    """Judge every join by the measured level at its two edges against the room tone and the speech.

    An edge is in sound only when the source is loud there (the same articulation and fricative bars
    the cut itself uses). A word label that runs past a quiet edge is only a note: transcript word
    times often run long, and a quiet edge clips nothing a viewer can hear.
    """
    bars = compute_level_bars(full_db, levels["soundLineDbfs"])
    speech = bars["speechP85"]
    room = levels["roomToneP99Dbfs"]
    # Report floors: an edge is only "in sound" when it is loud next to the speech, never at room-tone levels.
    touch_db = max(bars["articulation"], speech - AUDIT_TOUCH_BELOW_SPEECH_DB, AUDIT_ABS_FLOOR_DBFS)
    fric_db = max(bars["fricativeFloor"], speech - AUDIT_FRICATIVE_BELOW_SPEECH_DB, AUDIT_ABS_FLOOR_DBFS)
    spoken = [w for w in (words or []) if _visible(str(w.get("word", ""))) and float(w["end"]) - float(w["start"]) >= 0.05]
    kept = [r for r in ranges if r.get("kept")]

    def label_at(t: float) -> dict[str, Any] | None:
        return next((w for w in spoken if w["start"] + 0.02 < t < w["end"] - 0.02), None)

    joins = []
    for a, b in zip(kept, kept[1:]):
        out_t = float(a["srcEnd"])
        in_t = float(b["srcStart"])
        out_db = sounddet.level_between(full_db, win, out_t - 0.015, out_t, "max")
        in_db = sounddet.level_between(full_db, win, in_t, in_t + 0.015, "max")
        continuous = abs(in_t - out_t) <= 0.005  # nothing removed: the sound runs on unchanged
        issues: list[str] = []
        label_notes: list[str] = []
        score = 0.0
        contact = False  # an edge inside sound: export is blocked until the cut moves
        if not continuous:
            out_hf = _hf_ratio(full_db, hf_db, win, out_t - 0.015, out_t)
            in_hf = _hf_ratio(full_db, hf_db, win, in_t, in_t + 0.015)
            out_in = out_db > touch_db or (out_db > fric_db and out_hf > FRICATIVE_RATIO)
            in_in = in_db > touch_db or (in_db > fric_db and in_hf > FRICATIVE_RATIO)
            out_word, in_word = label_at(out_t), label_at(in_t)
            if out_in:
                what = f"cuts off the end of \"{out_word['word']}\"" if out_word else "outgoing edge ends in sound"
                issues.append(f"{what} ({out_db:.0f} dBFS, speech {speech:.0f}, room tone {room:.0f})")
                score += AUDIT_CONTACT_SCORE + max(0.0, out_db - touch_db) / 5.0
            elif out_word:
                label_notes.append(f"the label of \"{out_word['word']}\" runs past this cut, but the edge is quiet "
                                   f"({out_db:.0f} dBFS, room tone {room:.0f})")
            if in_in:
                what = f"cuts into the start of \"{in_word['word']}\"" if in_word else "incoming edge starts in sound"
                issues.append(f"{what} ({in_db:.0f} dBFS, speech {speech:.0f}, room tone {room:.0f})")
                score += AUDIT_CONTACT_SCORE + max(0.0, in_db - touch_db) / 5.0
            elif in_word:
                label_notes.append(f"the label of \"{in_word['word']}\" starts before this cut, but the edge is quiet "
                                   f"({in_db:.0f} dBFS, room tone {room:.0f})")
            contact = out_in or in_in
            if out_in and in_in and min(out_db, in_db) > speech - 12.0:
                issues.append("both edges are loud, so the join may click")
                score += 1.0
            before = _speech_level(full_db, win, out_t - AUDIT_LEVEL_SPAN_SEC, out_t, levels["soundLineDbfs"])
            after = _speech_level(full_db, win, in_t, in_t + AUDIT_LEVEL_SPAN_SEC, levels["soundLineDbfs"])
            if before is not None and after is not None and abs(after - before) > AUDIT_LEVEL_JUMP_DB:
                issues.append(f"level jumps {after - before:+.0f} dB across the join")
                # A level step is worth a listen but always ranks below an edge in sound.
                score += min(AUDIT_JUMP_SCORE_MAX, abs(after - before) / AUDIT_LEVEL_JUMP_DB)
        joins.append({
            "outputSec": round(float(b.get("recStart", 0.0)), 3),
            "leftRangeId": a.get("id"),
            "rightRangeId": b.get("id"),
            "srcOutSec": round(out_t, 3),
            "srcInSec": round(in_t, 3),
            "removedSec": round(max(0.0, in_t - out_t), 3),
            "outEdgeDbfs": round(out_db, 1),
            "inEdgeDbfs": round(in_db, 1),
            "outStrip": _level_strip(full_db, win, out_t),
            "inStrip": _level_strip(full_db, win, in_t),
            "continuous": continuous,
            "issues": issues,
            "labelNotes": label_notes,
            "edgeContact": contact,
            "score": round(score, 2),
            "clean": not issues,
        })
    thresholds = {**bars, "roomToneP99Dbfs": round(room, 2), "reportTouchDbfs": round(touch_db, 2),
                  "reportFricativeDbfs": round(fric_db, 2)}
    return {"joins": joins, "thresholds": thresholds}


def audit_joins(src: Path, ranges: list[dict[str, Any]], words: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    """Audit every cut join against real source audio levels for clipped endings, tight air, or fragments."""
    import tempfile
    with tempfile.TemporaryDirectory(prefix="vibe-audit-") as tmpd:
        full_db, hf_db, win, levels = _analysis_levels(src, Path(tmpd))
    found = join_edges(full_db, hf_db, win, levels, ranges, words)
    joins = found["joins"]
    # Edges in sound first, then the rest by score.
    ranked = sorted((j for j in joins if j["issues"]), key=lambda j: (not j["edgeContact"], -j["score"]))[:AUDIT_RANKED]
    return {
        "joinsTotal": len(joins),
        "flaggedCount": sum(1 for j in joins if j["issues"]),
        "edgeContactCount": sum(1 for j in joins if j["edgeContact"]),
        "labelNoteCount": sum(1 for j in joins if j["labelNotes"]),
        "thresholds": found["thresholds"],
        "joins": joins,
        "ranked": [{"outputSec": j["outputSec"], "rangeIds": [j["leftRangeId"], j["rightRangeId"]],
                    "srcOutSec": j["srcOutSec"], "srcInSec": j["srcInSec"], "edgeContact": j["edgeContact"],
                    "score": j["score"], "issue": "; ".join(j["issues"])} for j in ranked],
    }


AUDIT_TOUCH_BELOW_SPEECH_DB = 30.0      # edges quieter than speech minus this are not "in sound"
AUDIT_FRICATIVE_BELOW_SPEECH_DB = 38.0  # soft hiss of s/f/sh counts down to this
AUDIT_ABS_FLOOR_DBFS = -60.0            # nothing below this is ever reported as sound
AUDIT_CONTACT_SCORE = 4.0               # an edge in sound scores at least this
AUDIT_JUMP_SCORE_MAX = 3.0              # a level step alone scores at most this
AUDIT_LEVEL_SPAN_SEC = 0.35
AUDIT_LEVEL_JUMP_DB = 6.0
AUDIT_RANKED = 10


def _visible(text: str) -> bool:
    return bool(re.sub(r"[\u200b-\u200f\u2060-\u2064\ufeff\u00ad\s]", "", text))


def _speech_level(dbs: list[float], win: float, t0: float, t1: float, line: float) -> float | None:
    """Mean level of the windows above the sound line in [t0, t1], or None when there is no speech."""
    i0, i1 = max(0, int(t0 / win)), min(len(dbs), int(t1 / win) + 1)
    vals = [d for d in dbs[i0:i1] if d > line]
    if len(vals) < max(3, int(0.08 / win)):
        return None
    return sum(vals) / len(vals)


REPEAT_MIN_WORDS = 3  # a repeated take says at least three words again ...
REPEAT_WINDOW_SEC = 10.0  # ... within about ten seconds of the first saying


def check_repeats(ranges: list[dict[str, Any]], words: list[dict[str, Any]] | None = None,
                  min_silence_flag: float = 1.5, min_clip_sec: float = 0.45) -> dict[str, Any]:
    """Scan kept speech for remaining repeated takes, leftover long pauses, or tiny kept fragments.

    A repeat is a phrase of REPEAT_MIN_WORDS or more words said again within REPEAT_WINDOW_SEC.
    Each repeat carries the source start of both sayings, so a person can dismiss it."""
    kept = [r for r in ranges if r.get("kept")]
    kept_words: list[dict[str, Any]] = []
    if words:
        for w in words:
            mid = (w["start"] + w["end"]) / 2.0
            r = next((x for x in kept if x["srcStart"] <= mid < x["srcEnd"]), None)
            if r:
                shift = float(r.get("recStart", 0.0)) - float(r["srcStart"])
                kept_words.append({
                    "word": w["word"],
                    "start": round(max(float(r.get("recStart", 0.0)), w["start"] + shift), 3),
                    "end": round(w["end"] + shift, 3),
                    "srcStart": w["start"],
                    "srcEnd": w["end"],
                    "rangeId": r.get("id"),
                })

    repeats = []
    toks = [_norm(w["word"]) for w in kept_words]
    for nxt in range(1, len(kept_words)):
        best_i, best_len = -1, 0
        for i in range(nxt - 1, -1, -1):
            if kept_words[nxt]["start"] - kept_words[i]["end"] > REPEAT_WINDOW_SEC:
                break
            if not toks[i] or toks[i] != toks[nxt]:
                continue
            cnt = 0
            while i + cnt < nxt and nxt + cnt < len(toks) and toks[i + cnt] == toks[nxt + cnt]:
                cnt += 1
            if cnt >= REPEAT_MIN_WORDS and cnt > best_len and len(set(toks[i:i + cnt])) >= 2:
                best_i, best_len = i, cnt
        if best_i >= 0:
            phrase = " ".join(kept_words[k]["word"] for k in range(nxt, nxt + best_len))
            if not any(r["secondStart"] <= kept_words[nxt]["start"] < r["secondEnd"] for r in repeats):
                repeats.append({
                    "phrase": phrase,
                    "firstStart": kept_words[best_i]["start"],
                    "firstEnd": kept_words[best_i + best_len - 1]["end"],
                    "firstRangeId": kept_words[best_i]["rangeId"],
                    "firstSrcStart": round(float(kept_words[best_i]["srcStart"]), 3),
                    "secondStart": kept_words[nxt]["start"],
                    "secondEnd": kept_words[nxt + best_len - 1]["end"],
                    "secondRangeId": kept_words[nxt]["rangeId"],
                    "secondSrcStart": round(float(kept_words[nxt]["srcStart"]), 3),
                })

    # touching kept ranges (a take or a proposal with a range of its own) play as one piece
    short_clips = []
    for s0, e0 in _merged_kept(ranges):
        if e0 - s0 >= min_clip_sec:
            continue
        r = next(x for x in kept if abs(float(x["srcStart"]) - s0) <= 1e-4)
        short_clips.append({"rangeId": r.get("id"), "outputSec": round(float(r.get("recStart", 0.0)), 3),
                            "durationSec": round(e0 - s0, 3),
                            "text": " ".join(x.get("text", "") for x in kept
                                             if s0 - 1e-4 <= float(x["srcStart"]) < e0).strip()})

    long_pauses = []
    for a, b in zip(kept_words, kept_words[1:]):
        gap = b["start"] - a["end"]
        if gap >= min_silence_flag:
            long_pauses.append({"outputSec": round(a["end"], 3), "durationSec": round(gap, 3),
                                "afterWord": a["word"], "beforeWord": b["word"]})

    return {
        "passed": not repeats and not short_clips,
        "repeats": repeats,
        "shortClips": short_clips,
        "longPauses": long_pauses,
    }


# --------------------------------------------------------------------------- plan

def _edge_between(full_db: list[float], win: float, left: float, right: float, fallback: float) -> float:
    """The quietest point between two words, or near `fallback` when they touch (connected speech)."""
    if full_db and right - left >= 0.02:
        return dialogue.valley(full_db, win, (left + right) / 2.0, (right - left) / 2.0)
    return dialogue.valley(full_db, win, fallback, 0.03) if full_db else fallback


def no_slivers(kept: list[list[float]], min_piece: float, fences: list[tuple[float, float]],
               words: list[dict[str, Any]] | None, protect: list[tuple[float, float]] | None = None
               ) -> tuple[list[list[float]], int]:
    """Never leave a kept piece shorter than `min_piece` that splitting created.

    A short piece with words is merged into the neighbour across the smaller plain pause (one holding a
    removed take, marker, filler or breath stays out). A short piece with no words and no plain pause
    to merge across is dropped. Pieces that are mostly a proposal stay as they are, since a person is
    about to decide on them. Returns (kept, changed).
    """
    out = [list(p) for p in kept]
    changed = 0
    i = 0

    def fenced(a: float, b: float) -> bool:
        return any(f0 < b and f1 > a for f0, f1 in fences)

    while i < len(out):
        s, e = out[i]
        if e - s >= min_piece or len(out) == 1 or any(_overlap(s, e, a, b) >= 0.5 * (e - s) for a, b in protect or []):
            i += 1
            continue
        left = out[i - 1] if i > 0 else None
        right = out[i + 1] if i + 1 < len(out) else None
        options = []
        if left and not fenced(left[1], s):
            options.append((s - left[1], "left"))
        if right and not fenced(e, right[0]):
            options.append((right[0] - e, "right"))
        has_word = bool(words) and any(s <= (w["start"] + w["end"]) / 2 < e for w in _words_in(words, s, e))
        if options:
            _, side = min(options)
            if side == "left":
                left[1] = e
                del out[i]
            else:
                right[0] = s
                del out[i]
            changed += 1
            continue
        if not has_word:
            del out[i]
            changed += 1
            continue
        i += 1
    return out, changed


def _snap_word_to_sound(s: float, e: float, sounds: list[dict[str, Any]], full_db: list[float], win: float,
                        floor: float, quiet_max: float) -> tuple[float, float]:
    """Recognizer word times locate a word; the waveform decides its edges.

    A word whose time starts in quiet before its first sound, or runs on into quiet after its last
    one, is moved to the sound (soft onsets, decays and stop releases included). Time over speech is
    never taken away.
    """
    if not sounds or not full_db:
        return s, e
    inside = [x for x in _sounds_between(sounds, s, e)]
    if not inside:
        return s, e
    first, last = inside[0], inside[-1]
    if first["start"] > s + 0.03 and dialogue._run_is_quiet(full_db, win, s, first["start"], quiet_max):
        s = max(s, dialogue.speech_start_before(full_db, win, first["start"], floor))
    if last["end"] < e - 0.03 and dialogue._run_is_quiet(full_db, win, last["end"], e, quiet_max):
        e = min(e, dialogue.speech_end_after(full_db, win, last["end"], floor))
    return s, max(e, s + 0.01)


def _sounds_between(sounds: list[dict[str, Any]], s: float, e: float) -> list[dict[str, Any]]:
    i = max(0, bisect.bisect_right(_starts(sounds), s) - 1)
    out = []
    for index in range(i, len(sounds)):
        x = sounds[index]
        if x["start"] >= e:
            break
        if x["end"] > s:
            out.append(x)
    return out


def plan(levels: dict[str, Any], full_db: list[float], hf_db: list[float], words: list[dict[str, Any]] | None,
         duration: float, fps: float, level: str, markers: list[str],
         auto_retakes: bool | None = None, remove_fillers: bool | None = None, *,
         retakes: str | None = None, fillers: str | None = None, keep_repeats: bool = False,
         has_video: bool = False) -> dict[str, Any]:
    """Plan a first cut at one pacing level.

    auto_retakes False turns take detection off; remove_fillers True or False removes or keeps every
    filler. `retakes` and `fillers` name a mode directly (see LEVELS); unset, the level decides.
    """
    cfg = LEVELS[level]
    win = levels["windowSec"]
    sounds = levels["sounds"]
    line = levels["soundLineDbfs"]
    room_p99 = levels["roomToneP99Dbfs"]
    floor = room_p99 + 8.0
    retake_mode = retakes or ("off" if auto_retakes is False else cfg["retakes"])
    filler_mode = fillers or ("remove" if remove_fillers is True else "keep" if remove_fillers is False else cfg["fillers"])
    notes: list[dict[str, Any]] = []

    aligned_words = None
    if words:
        words, repaired, dropped = repair_piled_words(words, sounds)
        if repaired or dropped:
            notes.append({"atSec": 0.0, "kind": "piled_words", "severity": "info",
                          "message": f"The transcript had words with no length: {repaired} re-timed, {dropped} dropped."})
        aligned_words = align_words_to_sound(words, sounds) if words else None
        notes.extend(dialogue.loop_notes(aligned_words or []))
    marker_labels = find_markers(aligned_words, markers) if aligned_words else []
    found, take_groups = (
        detect_retakes_and_mistakes(aligned_words, full_db, win, marker_labels, sounds=sounds,
                                    retakes=retake_mode, fillers=filler_mode, keep_repeats=keep_repeats)
        if aligned_words else ([], [])
    )
    proposals = [s for s in found if s.get("proposed")]
    labels = sorted(marker_labels + [s for s in found if not s.get("proposed")], key=lambda s: s["start"])
    if full_db and aligned_words:
        # a removed word's stop release ("cut" -> "t") trails past its timestamp; take it out too
        starts = sorted(w["start"] for w in aligned_words)
        for lab in labels:
            nxt = next((t for t in starts if t >= lab["end"] - 1e-6), None)
            end = dialogue.speech_end_after(full_db, win, lab["end"], floor, burst_max=0.08)
            if nxt is not None:
                end = min(end, nxt - 0.01)
            lab["end"] = max(lab["end"], end)
    uncertain: list[dict[str, Any]] = []
    breaths = classify_breaths(sounds, aligned_words, full_db, hf_db, win, uncertain)
    if aligned_words and cfg["breaths"] == "remove":
        breaths.extend(attached_breaths(sounds, aligned_words, full_db, hf_db, win, line, uncertain))
    protected = protected_media(sounds, aligned_words)

    def soft(word: str) -> bool:
        return _has_soft_onset(word)

    quiet_max = min(room_p99 + 15.0, sounddet.percentile(full_db, 90) - 10.0) if full_db else -60.0
    if aligned_words:
        spoken = [[w["start"], w["end"], w] for w in aligned_words
                  if not any(lab["start"] <= (w["start"] + w["end"]) / 2 <= lab["end"] for lab in labels)]
        units = []
        order = {id(w): i for i, w in enumerate(aligned_words)}
        for s, e, w in spoken:
            # Decoders end a word early or start it late: the word takes the sound it sits in ...
            s, e = _grow_to_sound(aligned_words, order[id(w)], sounds)
            # ... and they stretch a word across quiet before or after it: the waveform decides
            s, e = _snap_word_to_sound(s, e, sounds, full_db, win, floor, room_p99 + 8.0)
            units.append([s, e, soft(w["word"])])
        word_units = list(zip(units, spoken))
    else:
        units = [[s["start"], s["end"], False] for s in sounds]
        word_units = []

    # breaths: "remove" takes every inhale out, "most" keeps one that leads into a new thought after a
    # full stop, "keep" keeps them all. A run that may be a consonant is always kept.
    kept_breaths: list[dict[str, float]] = []
    removed_breaths = list(breaths)
    if aligned_words and cfg["breaths"] != "remove":
        word_starts = [u[0] for u in units]
        leads_in = [b for b in breaths if any(b["end"] - 0.05 <= ws <= b["end"] + 0.8 for ws in word_starts)]
        if cfg["breaths"] == "keep":
            kept_breaths = leads_in
        else:
            for b in leads_in:
                before = [w for w in aligned_words if w["end"] <= b["start"] + 0.02]
                after = [w for w in aligned_words if w["start"] >= b["end"] - 0.05]
                if before and after and dialogue.ends_sentence(before[-1]["word"]) \
                        and after[0]["start"] - before[-1]["end"] >= 0.7:
                    kept_breaths.append(b)
        removed_breaths = [b for b in breaths if b not in kept_breaths]
        units += [[b["start"], b["end"], False] for b in kept_breaths]
    elif not aligned_words and cfg["breaths"] != "keep":
        units = [u for u in units if not any(abs(u[0] - b["start"]) < 1e-6 for b in breaths)]
    if word_units and removed_breaths:
        # A word that took the rest of its sound never reaches over an inhale removed beside it. Left
        # in, the few milliseconds on the far side of the inhale would hold the pause next to it open.
        gone = sorted(removed_breaths, key=lambda b: b["start"])
        for unit, (label_start, label_end, _) in word_units:
            for b in _sounds_between(gone, unit[0], unit[1]):
                if b["end"] <= label_start + 0.02:
                    unit[0] = min(max(unit[0], b["end"]), label_start)
                elif b["start"] >= label_end - 0.02:
                    unit[1] = max(min(unit[1], b["start"]), label_end)
    units += [[u["start"], u["end"], False] for u in uncertain if aligned_words]
    spoken_markers = [m for m in marker_labels if m["reason"] == "retake"]
    missing = unexplained_sounds(sounds, aligned_words or [], breaths, uncertain, spoken_markers) \
        if words is not None else []
    if level == "tight":
        # Keep short sounds with a mix of low and high frequencies. A dull
        # knock or a bright click in a pause has little energy in one band.
        missing = [s for s in missing if s["end"] - s["start"] + 1e-6 >= UNHEARD_MIN_TIGHT_SEC
                   or KNOCK_HIGH_SHARE < _hf_ratio(full_db, hf_db, win, s["start"], s["end"]) < CONSONANT_RATIO]
    units += [[snd["start"], snd["end"], False] for snd in missing]
    notes += _unheard_notes(missing)
    units += [[p0, p1, False] for p0, p1 in protected]
    units = [u for u in units if not any(lab["start"] - 1e-6 <= u[0] and u[1] <= lab["end"] + 1e-6 for lab in labels)]
    units.sort()

    # group units whose gaps are shorter than the level's pause floor
    groups: list[list[Any]] = []
    for s, e, soft_head in units:
        if groups and s - groups[-1][1] < cfg["pause_floor"]:
            groups[-1][1] = max(groups[-1][1], e)
        else:
            groups.append([s, e, soft_head])
    first_head = LEVELS["tight"]  # open on the first word with no dead air at every level
    kept = []
    for n, (s, e, soft_head) in enumerate(groups):
        head_cfg = first_head if n == 0 else cfg
        kept.append([max(0.0, s - (head_cfg["head_soft"] if soft_head else head_cfg["head"])),
                     min(duration, e + cfg["tail"])])
    kept = _merge(kept)

    # word timestamps often touch across a real pause: cut the pauses the audio measures inside each
    # kept piece, to the level's margins (pauses under the floor stay as spoken)
    if aligned_words:
        pauses = dialogue.pause_runs(levels.get("quietRuns", []), cfg["pause_floor"], full_db, win, quiet_max,
                                     [(w["start"], w["end"]) for w in aligned_words], floor)
        starts_sorted = sorted((w["start"], w["word"]) for w in aligned_words)

        def head_for(right: float) -> float:
            i = bisect.bisect_left(starts_sorted, (right - 0.15, ""))
            return cfg["head_soft"] if i < len(starts_sorted) and soft(starts_sorted[i][1]) else cfg["head"]
        kept = dialogue.cut_pauses(kept, [(l, r, cfg["tail"], head_for(r)) for l, r in pauses],
                                   keep_air=cfg["pause_keep"])

    # keep markers, mistakes, retakes, and removed fillers strictly out even after padding
    exclusions = labels + (removed_breaths if cfg["breaths"] == "remove" else [])
    for lab in exclusions:
        trimmed = []
        for s, e in kept:
            if lab["end"] <= s or lab["start"] >= e:
                trimmed.append([s, e])
                continue
            if lab["start"] > s:
                trimmed.append([s, lab["start"]])
            if lab["end"] < e:
                trimmed.append([lab["end"], e])
        kept = trimmed

    fences = [(lab["start"], lab["end"]) for lab in exclusions]
    valleys = dialogue.snap_to_valleys(kept, fences, full_db, win)
    kept = [[max(s, vs), min(e, ve)] for (s, e), (vs, ve) in zip(kept, valleys)]
    kept = [k for k in kept if k[1] - k[0] > 0.0]
    kept, fixed, residual = check_edges(kept, full_db, hf_db, win, line, duration, fences)
    gap_fences = list(set(fences) | {(b["start"], b["end"]) for b in removed_breaths})
    kept, merged_gaps = dialogue.merge_small_gaps(kept, cfg["min_cut"], gap_fences)
    proposal_spans = [(p["start"], p["end"]) for p in proposals]
    proposal_spans.extend((s["start"], s["end"]) for s in missing)
    kept, slivers = no_slivers(kept, MIN_PIECE_FRAMES / (fps if fps and fps > 1 else 30.0), gap_fences,
                               aligned_words, proposal_spans)
    if kept:
        # the last word lands with the level's air after it (0 to 80 ms on a short, about 0.28 s long form)
        last = kept[-1]
        limit = min([duration] + [f0 for f0, _ in fences if f0 >= last[1] - 1e-6])
        last[1] = min(limit, max(last[1], last[1] - cfg["tail"] + cfg["end_air"]))
    # the sound of the kept words, less any part a fence takes: frame edges beside a fence stay clear of it
    spoken_sound = [(u[0], u[1]) for u in units]
    for f0, f1 in gap_fences:
        spoken_sound = [piece for p0, p1 in spoken_sound
                        for piece in ((p0, min(p1, f0)), (max(p0, f1), p1)) if piece[1] - piece[0] > 1e-6]
    kept = snap_to_frames(kept, fps, duration, gap_fences, spoken_sound)

    # every take and proposal gets a kept range of its own, cut at the quiet between words
    marks: list[dict[str, Any]] = []
    if aligned_words:
        ends_sorted = sorted(w["end"] for w in aligned_words)
        starts_only = [t for t, _ in sorted((w["start"], w["word"]) for w in aligned_words)]

        # Both sides of a small alignment overlap must select the same boundary.
        overlaps = [(a["end"], b["start"]) for a, b in zip(aligned_words, aligned_words[1:])
                    if 0 < a["end"] - b["start"] <= 0.05 + 1e-9]
        before = {b: (a + b) / 2 for a, b in overlaps}
        after = {a: (a + b) / 2 for a, b in overlaps}

        def edge_before(t: float) -> float:
            if t in before:
                return before[t]
            i = bisect.bisect_left(ends_sorted, t - 0.01) - 1
            prev_end = ends_sorted[i] if i >= 0 else max(0.0, t - 0.3)
            return _edge_between(full_db, win, prev_end, t, t)

        def edge_after(t: float) -> float:
            if t in after:
                return after[t]
            i = bisect.bisect_right(starts_only, t + 0.01)
            nxt = starts_only[i] if i < len(starts_only) else min(duration, t + 0.3)
            return _edge_between(full_db, win, t, nxt, t)

        removed_takes = {(lab.get("takeGroupId"), lab.get("takeIndex")) for lab in labels if lab.get("takeGroupId")}
        for tg in take_groups:
            for t in tg["takes"]:
                if (tg["id"], t["takeIndex"]) in removed_takes:
                    continue
                mark = {"start": edge_before(t["start"]), "end": edge_after(t["end"]), "takeGroupId": tg["id"],
                        "takeIndex": t["takeIndex"], "takeCount": len(tg["takes"]), "takeScore": t["score"]}
                prop = next((p for p in proposals if p.get("takeGroupId") == tg["id"]
                             and p.get("takeIndex") == t["takeIndex"]), None)
                if prop:
                    mark.update({"proposed": True, "reason": prop["reason"], "proposal": prop["proposal"],
                                 "takeReason": prop.get("takeReason", "")})
                marks.append(mark)
        for p in proposals:
            if p.get("takeGroupId"):
                continue
            marks.append({"start": edge_before(p["start"]), "end": edge_after(p["end"]), "reason": p["reason"],
                          "proposed": True, "proposal": p["proposal"], "takeReason": p.get("takeReason", "")})

    breath_labels = [{"start": b["start"], "end": b["end"], "reason": "breath"} for b in removed_breaths]
    ranges = build_ranges(kept, duration, labels + breath_labels, aligned_words, protected, take_groups, marks)
    if has_video:
        flag_picture_pauses(ranges, aligned_words)
    retake_count = sum(1 for lab in labels if lab["reason"] in ("retake", "mistake"))
    filler_count = sum(1 for lab in labels if lab["reason"] == "filler")
    metrics = join_metrics(ranges, sounds, levels, residual, len(breaths), retake_count, filler_count)
    metrics["jumpCutsAvoided"] = merged_gaps
    metrics["sliversMerged"] = slivers
    metrics["proposals"] = len(proposals)
    for u in uncertain:
        what = "the end of a word" if u.get("afterWord") else "a consonant"
        notes.append({"atSec": round(u["start"], 3), "kind": "breath_or_consonant", "severity": "check",
                      "message": f"Kept a {u['end'] - u['start']:.2f} s sound that may be a breath or {what}. "
                                 "Listen and cut it if it is a breath."})
    review = dialogue.review_cut(ranges, aligned_words, full_db, win, room_p99, line, duration, extra=notes)
    return {
        "cutRanges": ranges,
        "joinMetrics": metrics,
        "review": review,
        "tailContactsFixed": fixed,
        "markers": labels,
        "proposals": proposals,
        "takeGroups": take_groups,
        "breaths": breaths,
        "breathsKept": kept_breaths,
        "uncertainBreaths": uncertain,
        "protectedMedia": protected,
        "pacing": {"level": level, "summary": LEVEL_SUMMARY[level], "pauseFloorSec": cfg["pause_floor"],
                   "pauseKeepSec": cfg["pause_keep"], "breaths": cfg["breaths"], "fillers": filler_mode,
                   "retakes": retake_mode, "keepRepeats": keep_repeats},
        "words": aligned_words or [],
    }


# --------------------------------------------------------------------------- render

def _ffmpeg_major() -> int:
    out = run([FFMPEG, "-hide_banner", "-version"], check=False).stdout or ""
    m = re.search(r"ffmpeg version n?(\d+)", out)
    return int(m.group(1)) if m else 7


def filter_graph(kept: list[tuple[float, float]], has_video: bool, has_audio: bool, fade_ms: float = 5.0) -> str:
    n = len(kept)
    parts = []
    if has_video:
        parts.append(f"[0:v:0]split={n}" + "".join(f"[vs{i}]" for i in range(n)) if n > 1 else "[0:v:0]null[vs0]")
    if has_audio:
        parts.append(f"[0:a:0]asplit={n}" + "".join(f"[as{i}]" for i in range(n)) if n > 1 else "[0:a:0]anull[as0]")
    concat_in = ""
    fade_sec = max(0.001, min(0.025, fade_ms / 1000.0))
    for i, (s, e) in enumerate(kept):
        d = e - s
        fade = min(fade_sec, d / 4)
        if has_video:
            parts.append(f"[vs{i}]trim=start={s:.6f}:end={e:.6f},setpts=PTS-STARTPTS[v{i}]")
            concat_in += f"[v{i}]"
        if has_audio:
            parts.append(f"[as{i}]atrim=start={s:.6f}:end={e:.6f},asetpts=PTS-STARTPTS,"
                         f"afade=t=in:d={fade:.4f}:curve=hsin,afade=t=out:st={max(0.0, d - fade):.6f}:d={fade:.4f}:curve=hsin[a{i}]")
            concat_in += f"[a{i}]"
    parts.append(f"{concat_in}concat=n={n}:v={int(has_video)}:a={int(has_audio)}"
                 + ("[vout]" if has_video else "") + ("[aout]" if has_audio else ""))
    return ";\n".join(parts)


def render(src: Path, ranges: list[dict[str, Any]], out_path: Path, info: dict[str, Any],
           wav_out: Path | None = None, fade_ms: float = 5.0) -> Path:
    ranges, dropped = drop_subframe_keeps(ranges, float(info.get("fps") or 0.0))
    if dropped:
        log(f"dropped {dropped} kept piece(s) shorter than one frame")
    # touching kept ranges (split only to carry a take or proposal label) play as one piece
    kept = [(a, b) for a, b in _merged_kept(ranges)]
    if not kept:
        raise EngineError("no kept ranges to render")
    has_v, has_a = info["hasVideo"], info["hasAudio"]
    from engine import section_render
    if section_render.try_render(src, kept, out_path, info, wav_out, fade_ms):
        return out_path
    graph = filter_graph(kept, has_v, has_a, fade_ms=fade_ms)
    if has_a and wav_out:
        graph = graph.replace("[aout]", "[acat]") + ";\n[acat]asplit=2[aout][awav]"

    decode = encode_choice.decoder_args(src, info) if has_v else []
    args = [*decode, "-i", str(src)]
    if len(graph) > 100_000:
        script = out_path.with_suffix(".filtergraph.txt")
        script.write_text(graph)
        args += (["-/filter_complex", str(script)] if _ffmpeg_major() >= 7 else ["-filter_complex_script", str(script)])
    else:
        args += ["-filter_complex", graph]
    if has_v:
        # This render only trims and joins, so the encoder sets its speed: use the fastest one measured
        # on this recording.
        args += ["-map", "[vout]", *video_encoder_args(info.get("width", 1920), info.get("height", 1080),
                                                         info.get("fps", 30.0), workload="cut",
                                                         src=src, info=info, decode=decode),
                 "-r", info.get("fpsRational", "30/1")]
    if has_a:
        args += ["-map", "[aout]", *audio_encoder_args("320k"), "-ar", "48000"]
    args += ["-movflags", "+faststart", str(out_path)]
    if has_a and wav_out:
        args += ["-map", "[awav]", "-c:a", "pcm_s24le", "-ar", "48000", str(wav_out)]
    # A render the hardware encoder refuses is run again on the software encoder inside ffmpeg().
    ffmpeg(args)
    return out_path


# --------------------------------------------------------------------------- entry points

def first_cut(src: Path, out_dir: Path, level: str = "balanced", markers: list[str] | None = None,
              do_render: bool = True, line_offset: float = sounddet.DEFAULT_LINE_OFFSET_DB,
              auto_retakes: bool | None = None, remove_fillers: bool | None = None,
              fade_ms: float = 5.0, retakes: str | None = None, fillers: str | None = None,
              keep_repeats: bool = False, fresh_transcript: bool = False, language: str = "auto") -> dict[str, Any]:
    """Plan and render the first cut. `fresh_transcript` (or VIBE_EDIT_FRESH_TRANSCRIPT=1) reads the
    speech again instead of reusing the words saved for this source."""
    if level not in LEVELS:
        raise EngineError(f"unknown cut level {level!r}; use one of {sorted(LEVELS)}")
    out_dir.mkdir(parents=True, exist_ok=True)
    progress(5, "Probing source")
    info = probe(src)
    if not info["hasAudio"]:
        raise EngineError("source has no audio stream to cut on")
    if not re.fullmatch("auto|[a-z]{2,3}", language):
        raise EngineError("Use auto or a language code such as es.")
    details = {}
    wanted, model = first_choice_backend()
    transcript = _cache_file(src, "words-v2", wanted, model, str(line_offset), TRANSCRIBE_OPTIONS, language)
    fresh = fresh_transcript or os.environ.get("VIBE_EDIT_FRESH_TRANSCRIPT", "").lower() in ("1", "true", "yes")
    cached = None if fresh else _read_transcript(transcript, wanted, details)
    progress(12, "Reading source levels")
    disabled = os.environ.get("VIBE_EDIT_TRANSCRIBER", "").lower() in ("none", "off", "acoustic")
    wavs = None if cached or disabled else extract_analysis(src, out_dir)
    full_db, hf_db, win, levels = _analysis_levels(src, out_dir, wavs, line_offset)
    failures: list[str] = []
    progress(25, "Reusing transcript" if cached else "Transcribing")
    words, backend = cached or (recognize_recording(
        wavs[0], out_dir, failures, language, details, full_db, win, transcript, wanted, fresh
    ) if wavs else (None, "acoustic"))
    log(f"transcriber: {backend} ({len(words or [])} words)")
    progress(55, "Checking transcript against sound")
    duration = info["durationSec"] or levels["durationSec"]
    used = (details.get("language") or "auto") if language == "auto" else language
    english = used in ("auto", "en")
    notes = []
    if not english:
        markers, fillers = [], "keep"
        notes.append("Filler and restart detection is English only, so it was skipped. "
                     "Pauses, breaths and repeated takes were handled as usual.")
    token = dialogue.english_rules.set(english)
    try:
        ghost_lines: list[dict[str, Any]] = []
        if words:
            before = len(words)
            words = trim_unsupported_tail(words, levels["sounds"])
            if len(words) < before:
                log(f"Discarded {before - len(words)} low-confidence tokens over trailing room tone")
            words, ghost_lines = dialogue.clean_transcript(words, levels["sounds"], duration)
            for g in ghost_lines:
                log(f"Ignored transcript line with {g['reason']}: {g['text'][:60]}")
        if wavs and words is not None:
            words = recover_words(wavs[0], words, levels["sounds"], duration, used)
            # only the first-choice backend's words are saved: a stand-in that answered because it failed
            # this once must not become the transcript for every later cut of this file
            if words and transcript and backend == wanted:
                _save_cache(transcript, json.dumps({"backend": backend, "model": model, "language": used, "words": words}).encode())
        prune_cache()
        for wav in wavs or ():
            wav.unlink(missing_ok=True)
        progress(65, f"Planning {level} cut")
        result = plan(levels, full_db, hf_db, words, duration, info.get("fps", 0.0), level,
                      markers if markers is not None else DEFAULT_MARKERS,
                      auto_retakes=auto_retakes, remove_fillers=remove_fillers,
                      retakes=retakes, fillers=fillers, keep_repeats=keep_repeats, has_video=info["hasVideo"])
    finally:
        dialogue.english_rules.reset(token)
    ranges = result["cutRanges"]
    output = None
    out_dur = round(sum(r["duration"] for r in ranges if r["kept"]), 6)
    if do_render:
        progress(75, "Rendering single-pass cut")
        ext = ".mp4" if info["hasVideo"] else ".m4a"
        output = render(src, ranges, out_dir / f"cut{ext}", info, wav_out=out_dir / "cut_audio.wav", fade_ms=fade_ms)
        out_dur = probe(output)["durationSec"]
    data = {
        "source": {k: info.get(k) for k in ("path", "durationSec", "fps", "width", "height", "sampleRate")},
        "level": level,
        "language": used,
        "languageDetected": language == "auto" and used != "auto",
        "notes": notes,
        "transcriber": backend,
        "transcriptCached": bool(cached),
        **({"transcriberReason": "; ".join(failures)} if failures else {}),
        "words": result["words"] or words or [],
        "cutRanges": ranges,
        "joinMetrics": result["joinMetrics"],
        "tailContactsFixed": result["tailContactsFixed"],
        "removedSpans": removed_spans(ranges),
        "markers": result["markers"],
        "takeGroups": result["takeGroups"],
        "proposals": result["proposals"],
        "pacing": result["pacing"],
        "review": result["review"],
        "ignoredTranscript": ghost_lines,
        "breaths": result["breaths"],
        "breathsKept": result["breathsKept"],
        "uncertainBreaths": result["uncertainBreaths"],
        "protectedMedia": result["protectedMedia"],
        "roomTone": {k: levels[k] for k in ("roomToneMedianDbfs", "roomToneP99Dbfs", "soundLineDbfs")},
        "outputPath": str(output) if output else None,
        "outputWavPath": str(out_dir / "cut_audio.wav") if output else None,
        "outputDurationSec": out_dur,
    }
    write_json(out_dir / "cut_result.json", data)
    progress(100, "First cut ready")
    return data


def render_ranges(src: Path, ranges_path: Path, out_dir: Path, fade_ms: float = 5.0) -> dict[str, Any]:
    """Re-render from an edited CutRange[] (handle trims, put-it-back toggles, take swaps)."""
    out_dir.mkdir(parents=True, exist_ok=True)
    data = json.loads(ranges_path.read_text())
    ranges = data["cutRanges"] if isinstance(data, dict) else data
    words = data.get("words") if isinstance(data, dict) else None
    info = probe(src)
    ranges, dropped = drop_subframe_keeps(ranges, float(info.get("fps") or 0.0))
    ranges = finalize_ranges(ranges, words)
    progress(30, "Rendering single-pass cut")
    ext = ".mp4" if info["hasVideo"] else ".m4a"
    output = render(src, ranges, out_dir / f"cut{ext}", info, wav_out=out_dir / "cut_audio.wav", fade_ms=fade_ms)
    result = {"cutRanges": ranges, "removedSpans": removed_spans(ranges), "outputPath": str(output),
              "outputWavPath": str(out_dir / "cut_audio.wav"), "outputDurationSec": probe(output)["durationSec"],
              "droppedShortKeeps": dropped}
    if info["hasAudio"]:
        progress(92, "Measuring the joins")
        result["joinMetrics"] = recut_join_metrics(src, ranges, words, out_dir)
    write_json(out_dir / "cut_result.json", result)
    progress(100, "Render ready")
    return result


def recut_join_metrics(src: Path, ranges: list[dict[str, Any]], words: list[dict[str, Any]] | None,
                       workdir: Path) -> dict[str, Any]:
    """Join metrics for an edited cut, measured the same way as the first cut, so they stay current."""
    full_db, hf_db, win, levels = _analysis_levels(src, workdir)
    contacts = sum(1 for j in join_edges(full_db, hf_db, win, levels, ranges, words)["joins"] if j["edgeContact"])
    removed = [r for r in ranges if not r.get("kept")]
    takes = {r.get("takeGroupId") or r.get("id") for r in removed if r.get("reason") in ("retake", "mistake")}
    metrics = join_metrics(ranges, levels["sounds"], levels, contacts,
                           sum(1 for r in removed if r.get("reason") == "breath"), len(takes),
                           sum(1 for r in removed if r.get("reason") == "filler"))
    metrics["measuredAfter"] = "recut"
    return metrics


def _analysis(src: Path) -> tuple[list[float], list[float], float, dict[str, Any], float]:
    import tempfile
    with tempfile.TemporaryDirectory(prefix="vibe-review-") as tmpd:
        full_db, hf_db, win, levels = _analysis_levels(src, Path(tmpd))
    return full_db, hf_db, win, levels, len(full_db) * win


def review_ranges(src: Path, ranges: list[dict[str, Any]], words: list[dict[str, Any]] | None) -> dict[str, Any]:
    """Pre-export review of the current cut (including hand edits) against the source audio.

    Every join the final check would fail (an edge in sound) is a fix item here too, so the review
    and the final check agree.
    """
    full_db, hf_db, win, levels, duration = _analysis(src)
    res = dialogue.review_cut(ranges, words, full_db, win, levels["roomToneP99Dbfs"], levels["soundLineDbfs"], duration)
    items = res["items"]
    if words:
        uncertain = []
        breaths = classify_breaths(levels["sounds"], words, full_db, hf_db, win, uncertain)
        kept = _merged_kept(ranges)
        items += _unheard_notes([snd for snd in unexplained_sounds(levels["sounds"], words, breaths, uncertain)
                                 if any(_overlap(a, b, snd["start"], snd["end"]) > 0 for a, b in kept)])
    for j in join_edges(full_db, hf_db, win, levels, ranges, words)["joins"]:
        if not j["edgeContact"]:
            continue
        if any(it["severity"] == "fix" and abs(it["atSec"] - t) <= 0.02 for it in items for t in (j["srcOutSec"], j["srcInSec"])):
            continue
        outgoing = j["issues"][0].startswith(("outgoing", "cuts off"))
        items.append({"atSec": j["srcOutSec"] if outgoing else j["srcInSec"], "kind": "edge_in_sound", "severity": "fix",
                      "message": f"Join at {j['outputSec']:.2f} s in the cut: {'; '.join(j['issues'])}. "
                                 "Move the cut into the quiet between the words."})
    items.sort(key=lambda x: x["atSec"])
    counts: dict[str, int] = {}
    for it in items:
        counts[it["severity"]] = counts.get(it["severity"], 0) + 1
    res["counts"] = counts
    return res


def tighten_range(src: Path, ranges: list[dict[str, Any]], words: list[dict[str, Any]] | None,
                  start: float, end: float, max_pause: float | None = None) -> dict[str, Any]:
    """Cut pauses inside kept speech between `start` and `end` (source seconds).

    By default every pause of 0.15 s or more is cut, leaving 10 ms after the last sound and 10 ms
    before the next (40 ms before a breathy onset). With `max_pause`, a pause longer than that is
    shortened to `max_pause` instead. Edges only move inward: nothing outside the kept ranges comes
    back, and kept ranges that touch are treated as one piece. Ranges outside the window are
    returned untouched. Every new edge sits on a frame edge, and a trim whose edge would land in
    sound (the cut tools' quiet check) is left out and listed in `review`.
    """
    full_db, hf_db, win, levels, duration = _analysis(src)
    fps = float(probe(src).get("fps") or 0.0)
    words = words or []
    tight = LEVELS["tight"]
    floor_sec = tight["pause_floor"] if max_pause is None else max(0.05, max_pause)
    keep_air = 0.0 if max_pause is None else max_pause
    quiet_max = min(levels["roomToneP99Dbfs"] + 15.0, sounddet.percentile(full_db, 90) - 10.0)
    spans = [(w["start"], w["end"]) for w in words]
    pauses = dialogue.pause_runs(levels["quietRuns"], floor_sec, full_db, win, quiet_max, spans,
                                 levels["roomToneP99Dbfs"] + 8.0)
    pauses = [(p0, p1) for p0, p1 in pauses if p1 > start and p0 < end]
    starts_sorted = sorted((w["start"], w["word"]) for w in words)

    def head_for(right: float) -> float:
        i = bisect.bisect_left(starts_sorted, (right - 0.15, ""))
        return tight["head_soft"] if i < len(starts_sorted) and _has_soft_onset(starts_sorted[i][1]) else tight["head"]

    cut_list = [(p0, p1, tight["tail"], head_for(p1)) for p0, p1 in pauses]
    ordered = sorted((dict(r) for r in ranges), key=lambda x: x["srcStart"])
    runs: list[list[dict[str, Any]]] = []
    for r in ordered:
        if r["kept"] and runs and runs[-1][-1]["kept"] and abs(r["srcStart"] - runs[-1][-1]["srcEnd"]) <= 1e-4:
            runs[-1].append(r)
        else:
            runs.append([r])
    min_piece = MIN_PIECE_FRAMES / (fps if fps > 1 else 30.0)
    out: list[dict[str, Any]] = []
    review: list[dict[str, Any]] = []
    cuts = 0
    for run_ in runs:
        s0, e0 = run_[0]["srcStart"], run_[-1]["srcEnd"]
        if not run_[0]["kept"] or e0 <= start or s0 >= end:
            out.extend(run_)
            continue
        # only pauses that reach into the window are cut; one that crosses its edge is cut whole
        pieces = dialogue.cut_pauses([[s0, e0]], cut_list, keep_air=keep_air)
        pieces, _, _ = check_edges(pieces, full_db, hf_db, win, levels["soundLineDbfs"], duration)
        pieces = [[max(s0, a), min(e0, b)] for a, b in pieces if min(e0, b) > max(s0, a)]  # inward only
        pieces, _ = dialogue.merge_small_gaps(_merge(pieces), 0.04, [])
        pieces, _ = no_slivers(pieces, min_piece, [], words, None)
        pieces = _merge(pieces)
        # Each new edge goes on a frame edge and must pass the cut tools' quiet check, or the pause stays.
        pieces, skipped = guard_trims(pieces, s0, e0, full_db, win, fps, duration)
        review.extend(skipped)
        cuts += len(pieces) - 1
        # split the new pieces back over the original ranges, so each keeps its id and labels
        cursor = s0
        for r in run_:
            for n, (a, b) in enumerate(p for p in pieces if p[1] > r["srcStart"] and p[0] < r["srcEnd"]):
                a, b = max(a, r["srcStart"]), min(b, r["srcEnd"])
                if a > cursor + 1e-6:
                    out.append({"id": f"{r['id']}p{n}", "srcStart": cursor, "srcEnd": a, "kept": False,
                                "reason": "silence"})
                item = dict(r)
                item.update({"srcStart": a, "srcEnd": b})
                if any(x.get("id") == item["id"] for x in out):
                    item["id"] = f"{r['id']}k{n}"
                out.append(item)
                cursor = b
        if e0 > cursor + 1e-6:
            out.append({"id": f"{run_[-1]['id']}p", "srcStart": cursor, "srcEnd": e0, "kept": False,
                        "reason": "silence"})
    ranges_out = finalize_ranges(out, words if words else None)
    removed_sec = sum(r["srcEnd"] - r["srcStart"] for r in ranges if r["kept"]) - \
        sum(r["duration"] for r in ranges_out if r["kept"])
    return {"cutRanges": ranges_out, "pausesShortened": cuts, "removedSec": round(max(0.0, removed_sec), 3),
            "window": {"startSec": start, "endSec": min(end, duration) if duration else end},
            "maxPauseSec": keep_air, "pauseFloorSec": floor_sec, "skippedTrims": len(review), "review": review}


QUIET_EDGE_CONTEXT_SEC = 1.0   # audio read on each side of an edge window, for the local speech level
QUIET_EDGE_BELOW_SPEECH_DB = 24.0  # an edge this far under the nearby speech is quiet
QUIET_EDGE_ABOVE_FLOOR_DB = 6.5    # ... and never closer than this to the quietest sound nearby
QUIET_EDGE_TIE_DB = 1.5           # frames this close to the quietest one count as equally quiet
LABEL_OFF_MAX_SOUND_SEC = 0.1     # an edge may move past this much sound when the word labels are off


def _edge_bands(src: Path, spans: list[tuple[int, int]], win: float) -> list[list[float]]:
    """Decode a bounded batch of disjoint source windows with one FFmpeg process."""
    with tempfile.TemporaryDirectory(prefix="vibe-edge-") as tmpd:
        paths = [Path(tmpd) / f"edge-{i}.wav" for i in range(len(spans))]
        args = []
        for a, b in spans:
            args.extend(["-ss", f"{a * win:.6f}", "-t", f"{max(0.05, (b - a) * win):.6f}", "-i", str(src)])
        for i, path in enumerate(paths):
            args.extend(["-map", f"{i}:a:0", "-ac", "1", "-af", "aresample=24000:async=1:min_hard_comp=0.01:first_pts=0",
                         "-c:a", "pcm_s16le", str(path)])
        ffmpeg(args)
        return [sounddet.wav_levels(path)[0] for path in paths]


def _edge_window(e: dict[str, Any], dur: float) -> tuple[float, float, float]:
    t_in = float(e["t"])
    lo = max(0.0, float(e.get("lo", t_in)))
    hi = float(e.get("hi", t_in))
    if dur:
        hi = min(hi, dur)
    return t_in, min(lo, t_in, hi), max(hi, t_in, lo)


def _place_quiet_edge(dbs: list[float], a: float, e: dict[str, Any], fps: float, dur: float) -> dict[str, Any]:
    """quiet_edges for one edge, on levels `dbs` (5 ms windows) that start at `a` seconds and reach
    QUIET_EDGE_CONTEXT_SEC past both ends of the edge window."""
    win = sounddet.WINDOW_MS / 1000.0
    t_in, lo, hi = _edge_window(e, dur)
    center = float(e.get("center", t_in))

    def level(t: float) -> float:
        return sounddet.level_between(dbs, win, t - a - 0.010, t - a + 0.010, "max")

    speech = sounddet.percentile(dbs, 85)
    floor = sounddet.percentile(dbs, 5)
    bar = max(floor + QUIET_EDGE_ABOVE_FLOOR_DB, speech - QUIET_EDGE_BELOW_SPEECH_DB)
    how = e.get("round", "nearest")
    if fps and fps > 1:
        tol = fps * 0.0006
        k = (math.ceil(t_in * fps - tol) if how == "up" else math.floor(t_in * fps + tol) if how == "down"
             else round(t_in * fps))
        start_t = k / fps
        cands = [k2 / fps for k2 in range(math.ceil(lo * fps - tol), math.floor(hi * fps + tol) + 1)]
    else:
        start_t = t_in
        n = max(1, int(round((hi - lo) / win)))
        cands = [lo + i * (hi - lo) / n for i in range(n + 1)]
    if e.get("mode") == "keep" and level(start_t) <= bar:
        best = start_t
    elif cands:
        # Frames within a dB or two of the quietest are equally quiet: take the one nearest the
        # middle of the gap, and between two equally near, the one the cut would round to.
        lv = {t: level(t) for t in cands}
        low = min(lv.values())
        near = [t for t in cands if lv[t] <= low + QUIET_EDGE_TIE_DB]
        best = min(near, key=lambda t: (round(abs(t - center), 6), -t if how == "up" else t))
    else:
        best = start_t
    if e.get("from") is not None and fps and fps > 1:
        # A time a person gave: the edge may move to a quieter frame, never to a louder one.
        f = float(e["from"])
        tol = fps * 0.0006
        from_t = (math.ceil(f * fps - tol) if how == "up" else math.floor(f * fps + tol) if how == "down"
                  else round(f * fps)) / fps
        if level(best) > level(from_t):
            best = from_t
    lvl = level(best)
    by_sound = False
    reach = float(e.get("reach") or 0.0)
    if lvl > bar and reach > 0 and fps and fps > 1:
        # The labels are off: no frame between them is quiet. A quiet frame just outside, past no more
        # than a label's worth of sound (never a whole word), is where the words really meet.
        def loud_between(x: float, y: float) -> float:
            i0, i1 = int((min(x, y) - a) / win), int(math.ceil((max(x, y) - a) / win))
            return sum(1 for v in dbs[max(0, i0):max(0, i1)] if v > bar) * win
        tol = fps * 0.0006
        # minT and maxT keep the edge on its side of the words a word cut must cover: quiet found past
        # the middle of such a word belongs to another gap, and cutting there would leave the word in.
        lim_lo = float(e["minT"]) if e.get("minT") is not None else -math.inf
        lim_hi = float(e["maxT"]) if e.get("maxT") is not None else math.inf
        outside = [k2 / fps for k2 in range(math.ceil((lo - reach) * fps - tol), math.floor((hi + reach) * fps + tol) + 1)
                   if not lo - 1e-9 <= k2 / fps <= hi + 1e-9 and 0 <= k2 / fps <= (dur or math.inf)
                   and lim_lo - 1e-9 <= k2 / fps <= lim_hi + 1e-9]
        ok = [t for t in outside if level(t) <= bar and loud_between(t, lo if t < lo else hi) <= LABEL_OFF_MAX_SOUND_SEC]
        if ok:
            best = min(ok, key=lambda t: (round(abs(t - center), 6), t))
            lvl, by_sound = level(best), True
    return {"t": round(best, 6), "levelDbfs": round(lvl, 1), "barDbfs": round(bar, 1),
            "speechDbfs": round(speech, 1), "quiet": lvl <= bar, "moved": abs(best - t_in) > 1e-6,
            **({"bySound": True} if by_sound else {})}


def quiet_edges(src: Path, edges: list[dict[str, Any]], fps: float) -> list[dict[str, Any]]:
    """Place each cut edge on the frame edge with the least sound in its window.

    Each edge is {t, lo, hi, center?, round?: up|down|nearest, mode?: min|keep, reach?}. With mode
    "keep" the given time (moved to its frame edge in the `round` direction) stays when it is already
    quiet; otherwise, and with mode "min", the quietest frame edge between lo and hi wins, the one
    nearest `center` among equals. Quiet means at least 24 dB under the nearby speech: the cut clips
    nothing. With `reach`, an edge that finds no quiet frame between lo and hi (the word labels are
    off) may move up to `reach` seconds outside, to a quiet frame past at most 0.1 s of sound, and is
    marked bySound, never before `minT` or after `maxT` when given. With `from` (a time a person
    gave), the edge never lands on a louder frame than the one at that time.
    """
    dur = float(probe(src).get("durationSec") or 0.0)
    win = sounddet.WINDOW_MS / 1000.0
    windows = []
    for idx, e in enumerate(edges):
        _, lo, hi = _edge_window(e, dur)
        reach = float(e.get("reach") or 0.0)
        if e.get("from") is not None:
            lo, hi = min(lo, float(e["from"])), max(hi, float(e["from"]))
        a = max(0, math.floor((lo - reach - QUIET_EDGE_CONTEXT_SEC) / win))
        b = math.ceil((hi + reach + QUIET_EDGE_CONTEXT_SEC) / win)
        windows.append((a, b, idx))

    # Share overlapping reads, then restore each edge's own speech and floor context.
    spans: list[tuple[int, int]] = []
    groups: list[list[tuple[int, int, int]]] = []
    for a, b, idx in sorted(windows):
        if spans and a <= spans[-1][1]:
            spans[-1] = (spans[-1][0], max(b, spans[-1][1]))
        else:
            spans.append((a, b))
            groups.append([])
        groups[-1].append((a, b, idx))
    out: list[dict[str, Any]] = [{} for _ in edges]
    for i in range(0, len(spans), 12):
        for j, band in enumerate(_edge_bands(src, spans[i:i + 12], win), i):
            start = spans[j][0]
            for a, b, idx in groups[j]:
                out[idx] = _place_quiet_edge(band[a - start:b - start], a * win, edges[idx], fps, dur)
    return out


def _quiet_edge_on(full_db: list[float], win: float, e: dict[str, Any], fps: float, dur: float) -> dict[str, Any]:
    """The cut tools' edge check on levels already read for the whole recording."""
    _, lo, hi = _edge_window(e, dur)
    i0 = max(0, int((lo - QUIET_EDGE_CONTEXT_SEC) / win))
    i1 = min(len(full_db), int((hi + QUIET_EDGE_CONTEXT_SEC) / win) + 1)
    return _place_quiet_edge(full_db[i0:i1], i0 * win, e, fps, dur)


def guard_trims(pieces: list[list[float]], s0: float, e0: float, full_db: list[float], win: float, fps: float,
                dur: float) -> tuple[list[list[float]], list[dict[str, Any]]]:
    """Keep a trim between kept pieces only when each new edge sits on a quiet frame edge, measured
    the way the cut tools measure their edges. A trim whose edge would land in sound is put back and
    returned as a review item. `s0` and `e0` are the edges of the kept run, which already exist."""
    if not pieces or not full_db:
        return pieces, []
    frame = 1.0 / fps if fps > 1 else win
    skipped: list[dict[str, Any]] = []

    def edge(t: float, lo: float, hi: float, how: str) -> dict[str, Any]:
        return _quiet_edge_on(full_db, win, {"t": t, "lo": lo, "hi": hi, "round": how, "mode": "keep", "center": t},
                              fps, dur)

    def skip(g0: float, g1: float, loud: dict[str, Any]) -> None:
        under = loud["speechDbfs"] - loud["levelDbfs"]
        skipped.append({"atSec": round(g0, 3), "srcSec": round(g0, 3), "endSec": round(g1, 3), "kind": "trim_skipped",
                        "severity": "check",
                        "message": f"Left the pause from {g0:.2f} to {g1:.2f} s: a cut edge at {loud['t']:.3f} s would "
                                   f"land in sound ({under:.0f} dB under the speech near it). Listen, and cut it by "
                                   "hand with vibe_cut_span if it should go."})

    out = [list(pieces[0])]
    if out[0][0] > s0 + 1e-6:  # a pause at the start of the run: only its far edge is new
        g1 = out[0][0]
        e_in = edge(g1, (s0 + g1) / 2, g1, "down")
        if not e_in["quiet"]:
            skip(s0, g1, e_in)
            out[0][0] = s0
        else:
            out[0][0] = max(s0, e_in["t"])
    for nxt in pieces[1:]:
        g0, g1 = out[-1][1], nxt[0]
        mid = (g0 + g1) / 2
        e_out, e_in = edge(g0, g0, mid, "up"), edge(g1, mid, g1, "down")
        if not (e_out["quiet"] and e_in["quiet"]):
            skip(g0, g1, e_out if not e_out["quiet"] else e_in)
            out[-1][1] = nxt[1]
        elif e_in["t"] - e_out["t"] < frame - 1e-6:
            out[-1][1] = nxt[1]  # nothing left to cut once both edges sit on frames
        else:
            out[-1][1] = e_out["t"]
            out.append([e_in["t"], nxt[1]])
    if out[-1][1] < e0 - 1e-6:  # a pause at the end of the run
        g0 = out[-1][1]
        e_out = edge(g0, g0, (g0 + e0) / 2, "up")
        if not e_out["quiet"]:
            skip(g0, e0, e_out)
            out[-1][1] = e0
        else:
            out[-1][1] = min(e0, e_out["t"])
    return [p for p in out if p[1] - p[0] > 1e-6], skipped


def main() -> None:
    from engine.common import install_cancel_handler
    install_cancel_handler()
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("cut")
    c.add_argument("input")
    c.add_argument("--level", default="balanced", choices=sorted(LEVELS))
    c.add_argument("--out", required=True)
    c.add_argument("--language", default="auto")
    c.add_argument("--markers", default=",".join(DEFAULT_MARKERS))
    c.add_argument("--no-render", action="store_true")
    c.add_argument("--fresh-transcript", action="store_true",
                   help="read the speech again instead of reusing the words saved for this source")
    c.add_argument("--line-offset", type=float, default=sounddet.DEFAULT_LINE_OFFSET_DB)
    c.add_argument("--no-auto-retakes", action="store_true")
    c.add_argument("--remove-fillers", action="store_true")
    c.add_argument("--keep-fillers", action="store_true")
    c.add_argument("--retakes", choices=RETAKE_MODES, default=None,
                   help="auto: remove clear retakes and list close calls; propose: list every take for review; "
                        "remove: always keep only the best take; off: no take detection")
    c.add_argument("--fillers", choices=FILLER_MODES, default=None,
                   help="remove every filler, propose them for review, or keep them")
    c.add_argument("--keep-repeats", action="store_true", help="never treat a repeated word or phrase as a stutter")
    c.add_argument("--fade-ms", type=float, default=5.0)

    r = sub.add_parser("render")
    r.add_argument("input")
    r.add_argument("--ranges", required=True)
    r.add_argument("--out", required=True)
    r.add_argument("--fade-ms", type=float, default=5.0)

    a = sub.add_parser("audit")
    a.add_argument("input")
    a.add_argument("--ranges", required=True)

    cr = sub.add_parser("check-repeats")
    cr.add_argument("--ranges", required=True)
    cr.add_argument("--min-silence", type=float, default=1.5)
    cr.add_argument("--min-clip", type=float, default=0.45)

    rv = sub.add_parser("review")
    rv.add_argument("input")
    rv.add_argument("--ranges", required=True)

    qe = sub.add_parser("quiet-edges")
    qe.add_argument("input")
    qe.add_argument("--edges", required=True, help="JSON file: [{t, lo, hi, center, round, mode}] in source seconds")
    qe.add_argument("--fps", type=float, default=0.0)

    tg = sub.add_parser("tighten")
    tg.add_argument("input")
    tg.add_argument("--ranges", required=True)
    tg.add_argument("--start", type=float, default=0.0)
    tg.add_argument("--end", type=float, default=1e9)
    tg.add_argument("--max-pause", type=float, default=None,
                    help="shorten longer pauses to this many seconds; leave out to cut every pause of 0.15 s or "
                         "more to 10 ms margins")

    args = ap.parse_args()
    try:
        if args.cmd in ("review", "tighten"):
            data = json.loads(Path(args.ranges).read_text())
            ranges = data["cutRanges"] if isinstance(data, dict) else data
            words = data.get("words") if isinstance(data, dict) else None
            if args.cmd == "review":
                emit(review_ranges(Path(args.input), ranges, words))
            else:
                emit(tighten_range(Path(args.input), ranges, words, args.start, args.end, args.max_pause))
            return
        if args.cmd == "cut":
            markers = [m.strip() for m in args.markers.split(",") if m.strip()]
            auto_retakes = False if args.no_auto_retakes else None
            remove_fillers = True if args.remove_fillers else (False if args.keep_fillers else None)
            emit(first_cut(Path(args.input), Path(args.out), args.level, markers, not args.no_render,
                           args.line_offset, auto_retakes=auto_retakes, remove_fillers=remove_fillers,
                           fade_ms=args.fade_ms, retakes=args.retakes, fillers=args.fillers,
                           keep_repeats=args.keep_repeats, fresh_transcript=args.fresh_transcript, language=args.language))
        elif args.cmd == "render":
            emit(render_ranges(Path(args.input), Path(args.ranges), Path(args.out), fade_ms=args.fade_ms))
        elif args.cmd == "quiet-edges":
            emit({"edges": quiet_edges(Path(args.input), json.loads(Path(args.edges).read_text()), args.fps)})
        elif args.cmd == "audit":
            data = json.loads(Path(args.ranges).read_text())
            ranges = data["cutRanges"] if isinstance(data, dict) else data
            words = data.get("words") if isinstance(data, dict) else None
            emit(audit_joins(Path(args.input), ranges, words))
        else:
            data = json.loads(Path(args.ranges).read_text())
            ranges = data["cutRanges"] if isinstance(data, dict) else data
            words = data.get("words") if isinstance(data, dict) else None
            emit(check_repeats(ranges, words, args.min_silence, args.min_clip))
    except EngineError as exc:
        log(f"ERROR {exc}")
        sys.exit(1)


if __name__ == "__main__":
    main()
