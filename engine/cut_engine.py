"""First-cut engine: analyze, detect retakes/mistakes, pick best takes, protect articulations, render in one pass.

Pipeline
  1. ffprobe the source and extract two analysis WAVs in one decode: 24 kHz mono, and the same
     signal high-passed at 5 kHz (energy above 5 kHz drives breath, fricative, and release checks).
  2. Transcribe with the first installed backend (mlx-whisper, faster-whisper, whisper-cli).
     With none installed the engine runs purely acoustic on sounddet, so it always works.
  3. Realign mis-timed short/numeric words to real acoustic speech islands.
  4. Detect spoken filming markers ("cut cut", "full stop restart", "command ... command"),
     automatic repeated takes & false starts (grouping takes and selecting the highest-scoring
     cleanest take), stutters, isolated verbal fillers, protected non-speech media, and breaths.
  5. Articulation-safe boundary padding & stop-closure lookahead: protects soft word onsets,
     trailing consonant releases (/t/, /k/, /p/, /s/, /sh/, /ch/, /d/), and natural decay using
     room-tone-adaptive level thresholds so Tight pacing never clips word endings.
  6. Snap every kept range outward to the frame grid, drop sub-frame slivers, and render with ONE
     filter_complex pass so audio and video share identical segment lengths with zero drift.

Usage
  python3 -m engine.cut_engine cut INPUT --level tight --out DIR [--no-render]
  python3 -m engine.cut_engine render INPUT --ranges ranges.json --out DIR
  python3 -m engine.cut_engine audit INPUT --ranges ranges.json
  python3 -m engine.cut_engine check-repeats --ranges ranges.json
"""

from __future__ import annotations

import argparse
import bisect
import json
import math
import os
import re
import string
import sys
from pathlib import Path
from typing import Any

from engine import dialogue, sounddet
from engine.common import (FFMPEG, EngineError, audio_encoder_args, emit, ffmpeg, log, probe, progress, run,
                           video_encoder_args, which, write_json)

LEVELS: dict[str, dict[str, Any]] = {
    # short-form: tight dead-air cuts and breath removal, with articulation-safe onset & tail protection
    "tight": {
        "min_silence": 0.18,
        "head": 0.035,
        "head_h": 0.060,
        "tail": 0.055,
        "tail_articulation": 0.085,
        "remove_breaths": True,
        "auto_retakes": True,
        "remove_fillers": True,
        "split_pause": 0.22,
        "sentence_tail": 0.12,
        "min_cut": 0.15,
    },
    # long-form: pauses over 0.35 s go, natural beat at each join, automatic retake cleanup
    "balanced": {
        "min_silence": 0.35,
        "head": 0.060,
        "head_h": 0.085,
        "tail": 0.120,
        "tail_articulation": 0.145,
        "remove_breaths": False,
        "auto_retakes": True,
        "remove_fillers": False,
        "split_pause": 0.40,
        "sentence_tail": 0.18,
        "min_cut": 0.25,
    },
    # mistakes, markers and pauses over 0.80 s only; breaths and natural rhythm stay
    "conservative": {
        "min_silence": 0.80,
        "head": 0.120,
        "head_h": 0.150,
        "tail": 0.250,
        "tail_articulation": 0.270,
        "remove_breaths": False,
        "auto_retakes": True,
        "remove_fillers": False,
        "split_pause": 0.85,
        "sentence_tail": 0.25,
        "min_cut": 0.40,
    },
}

DEFAULT_MARKERS = ["cut cut", "full stop restart"]
TAIL_CONTACT_DBFS = -30.0
ARTICULATION_FLOOR_DBFS = -43.0
FRICATIVE_RATIO = 0.48
BREATH_RATIO = 0.50  # energy share above 5 kHz below this ~ spectral centroid under 5 kHz
MAX_EDGE_EXTEND = 0.30
STOP_CLOSURE_LOOKAHEAD = 0.095  # look past brief stop-consonant closure for /t/, /k/, /p/, /s/ release
PROTECT_MIN_SEC = 2.0
_PUNCT = string.punctuation + "“”‘’…—–"

_SOFT_ONSETS = ("wh", "sh", "th", "ch", "ph", "h", "s", "f", "p", "t", "k", "c")
_ARTICULATION_TAILS = (
    "sh", "ch", "th", "ng", "ce", "se", "ze", "te", "de", "ke", "pe", "ed", "ts", "ds", "ks", "ps",
    "t", "d", "k", "g", "p", "b", "s", "z", "x", "f", "v",
)
_FILLER_WORDS = {"um", "uh", "erm", "er", "ah", "uhh", "umm", "hmm"}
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


def analysis_gain_db(wav: Path) -> float:
    """Gain that brings quiet speech up to the level the detectors expect. 0 for normal footage."""
    raw, sr = sounddet.read_wav_int16(wav)
    dbs = sounddet.window_db(raw, sr)
    if not dbs:
        return 0.0
    speech = sounddet.percentile(dbs, 85)
    if speech >= ANALYSIS_QUIET_BELOW_DBFS or speech <= sounddet.FLOOR_DB + 1:
        return 0.0
    if sounddet._np is not None:
        peak = int(sounddet._np.abs(sounddet._np.frombuffer(raw, dtype="<i2").astype(sounddet._np.int32)).max(initial=0))
    else:
        from array import array
        samples = array("h")
        samples.frombytes(raw)
        if sys.byteorder == "big":
            samples.byteswap()
        peak = max(max(samples, default=0), -min(samples, default=0))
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
            "[0:a:0]aformat=channel_layouts=mono,aresample=24000,asplit=2[a][b];"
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


def _cuda_available() -> bool:
    """Return True when CTranslate2 reports at least one usable CUDA device."""
    try:
        import ctranslate2  # type: ignore
        return int(ctranslate2.get_cuda_device_count()) > 0
    except Exception:
        return False


def _faster_whisper_transcribe(wav: Path, model_name: str) -> list[dict[str, Any]]:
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
            segments, _ = fw.transcribe(str(wav), word_timestamps=True, vad_filter=False)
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


def _whisper_cli_transcribe(cli: str, cpp_model: str, wav: Path, workdir: Path) -> list[dict[str, Any]]:
    """Run whisper-cli with stale-output cleanup and one single-threaded CPU crash recovery retry."""
    wav16 = workdir / "whisper16k.wav"
    ffmpeg(["-i", str(wav), "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", str(wav16)])
    base = workdir / "whisper"
    json_out = Path(f"{base}.json")

    def run_once(extra: list[str]) -> list[dict[str, Any]]:
        json_out.unlink(missing_ok=True)
        run([cli, "-m", cpp_model, "-f", str(wav16), "-oj", "-ml", "1", "-sow", *extra, "-of", str(base)])
        data = json.loads(json_out.read_text())
        words = [{"word": t["text"], "start": t["offsets"]["from"] / 1000.0, "end": t["offsets"]["to"] / 1000.0}
                 for t in data.get("transcription", []) if t.get("text", "").strip()]
        return _clean_words(words)

    try:
        return run_once([])
    except Exception as exc:
        log(f"whisper-cli failed ({type(exc).__name__}); retrying single-threaded")
        json_out.unlink(missing_ok=True)
        return run_once(["-t", "1"])


def transcribe(wav: Path, workdir: Path) -> tuple[list[dict[str, Any]] | None, str]:
    """Try installed Whisper backends in order; return (words, backend) or (None, "acoustic")."""
    choice = os.environ.get("VIBE_EDIT_TRANSCRIBER", "auto").lower()
    if choice in ("none", "acoustic", "off"):
        return None, "acoustic"
    model = os.environ.get("VIBE_WHISPER_MODEL")
    if choice in ("auto", "mlx-whisper"):
        try:
            import mlx_whisper  # type: ignore
            import inspect
            options = {}
            if "hallucination_silence_threshold" in inspect.signature(mlx_whisper.transcribe).parameters:
                options["hallucination_silence_threshold"] = 1.0
            res = mlx_whisper.transcribe(str(wav), path_or_hf_repo=model or "mlx-community/whisper-large-v3-turbo",
                                         word_timestamps=True, temperature=0.0, **options)
            words = [w for seg in res.get("segments", []) for w in seg.get("words", [])]
            return _clean_words(words), "mlx-whisper"
        except Exception as exc:  # backend missing or failed: fall through
            log(f"mlx-whisper unavailable: {type(exc).__name__}")
    if choice in ("auto", "faster-whisper"):
        try:
            return _faster_whisper_transcribe(wav, model or "small"), "faster-whisper"
        except Exception as exc:
            log(f"faster-whisper unavailable: {type(exc).__name__}")
    cli = which("whisper-cli")
    cpp_model = os.environ.get("VIBE_WHISPER_CPP_MODEL")
    if choice in ("auto", "whisper-cli") and cli and cpp_model:
        try:
            return _whisper_cli_transcribe(cli, cpp_model, wav, workdir), "whisper-cli"
        except Exception as exc:
            log(f"whisper-cli failed: {type(exc).__name__}")
    return None, "acoustic"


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
    """Spoken filming markers. Returns removal spans with reason and optional instruction."""
    toks = [_norm(w["word"]) for w in words]
    spans: list[dict[str, Any]] = []
    used = [False] * len(words)

    # command ... command: an instruction to the editor, never part of the cut
    i = 0
    while i < len(toks):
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

    # retake markers: drop the marker and the broken take before it
    phrases = [[_norm(p) for p in m.split()] for m in markers if m.strip() and "command" not in m.lower()]
    last_end_idx = -1
    for i in range(len(toks)):
        for phrase in phrases:
            n = len(phrase)
            if toks[i:i + n] != phrase or any(used[i:i + n]):
                continue
            k = i
            while k - 1 > last_end_idx and not used[k - 1]:
                k -= 1
                if k == 0 or used[k - 1]:
                    break
                before = words[k - 1]
                if before["word"].rstrip()[-1:] in ".?!" or words[k]["start"] - before["end"] >= 0.5:
                    break
            take_start_idx = k
            # "... support-wise. So, cut cut. I mean, I'm invested ... loyalty-wise.": the broken
            # take is the whole sentence before a short tail, when the line after redoes it
            if i - take_start_idx <= 4:
                prev_end = take_start_idx - 1
                ps = prev_end
                while ps - 1 > last_end_idx and not used[ps - 1] and words[ps]["start"] - words[ps - 1]["end"] < 1.5 \
                        and words[ps - 1]["word"].rstrip()[-1:] not in ".?!":
                    ps -= 1
                ne = i + n
                while ne < len(words) - 1 and ne - (i + n) < 40 and words[ne]["word"].rstrip()[-1:] not in ".?!":
                    ne += 1
                if prev_end > last_end_idx and not used[prev_end] and ne < len(words):
                    before_toks = set(_content_tokens(toks[ps:prev_end + 1]))
                    after_toks = set(_content_tokens(toks[i + n:ne + 1]))
                    shared = before_toks & after_toks
                    if len(shared) >= 2 and len(shared) / max(1, len(before_toks)) >= 0.5:
                        take_start_idx = ps
            if take_start_idx < i:
                spans.append({"start": words[take_start_idx]["start"], "end": words[i - 1]["end"],
                              "reason": "mistake", "instruction": ""})
            spans.append({"start": words[i]["start"], "end": words[i + n - 1]["end"], "reason": "retake",
                          "instruction": ""})
            for k2 in range(take_start_idx, i + n):
                used[k2] = True
            last_end_idx = i + n - 1
    return sorted(spans, key=lambda s: s["start"])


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


def _competing_takes(a_idx: list[int], b_idx: list[int], words: list[dict[str, Any]]) -> tuple[bool, str]:
    """Decide whether utterances A and B are competing takes (false start or full retake)."""
    if not a_idx or not b_idx:
        return False, ""
    if words[b_idx[0]]["start"] - words[a_idx[-1]]["end"] > 45.0:
        return False, ""
    a_toks = [_norm(words[i]["word"]) for i in a_idx if _norm(words[i]["word"]) not in _FILLER_WORDS]
    b_toks = [_norm(words[i]["word"]) for i in b_idx if _norm(words[i]["word"]) not in _FILLER_WORDS]
    if not a_toks or not b_toks:
        return False, ""

    # Count shared leading tokens (allowing 1 skipped/substituted contraction in window)
    prefix = 0
    while prefix < len(a_toks) and prefix < len(b_toks) and a_toks[prefix] == b_toks[prefix]:
        prefix += 1

    a_content = _content_tokens(a_toks)
    b_content = _content_tokens(b_toks)
    full_jaccard = _jaccard(a_toks, b_toks)
    content_jaccard = _jaccard(a_content, b_content)
    a_ends_punct = words[a_idx[-1]]["word"].rstrip()[-1:] in ".?!"

    # The speaker reset and restarted the same thought, possibly with different wording
    gap = words[b_idx[0]]["start"] - words[a_idx[-1]]["end"]
    if dialogue.restart_after_pause(a_toks, b_toks, gap):
        return True, "retake"

    # Case 1: Full-sentence retake (high content overlap across the whole thought)
    if len(a_toks) >= 2 and len(b_toks) >= 2 and (full_jaccard >= 0.62 or (prefix >= 2 and content_jaccard >= 0.55)):
        return True, "retake"

    # Case 2: Aborted false start followed by clean restart sharing the opening phrase
    if prefix >= 2 and len(set(a_toks[:prefix])) >= 2:
        # Protect deliberate rhetorical anaphora where BOTH are complete long sentences that diverge
        if a_ends_punct and len(a_toks) >= 8 and len(b_toks) >= 8 and content_jaccard < 0.45:
            return False, ""
        if not a_ends_punct or len(a_toks) <= prefix + 3 or len(b_toks) > len(a_toks) + 1:
            return True, "mistake"

    # Case 3: Short 1-4 word abandoned fragment whose opening content word repeats right away
    gap = words[b_idx[0]]["start"] - words[a_idx[-1]]["end"]
    if (not a_ends_punct and len(a_toks) <= 4 and gap <= 3.5 and prefix >= 1
            and len(a_toks[0]) >= 4 and a_toks[0] not in _STOPWORDS and len(b_toks) > len(a_toks)):
        return True, "mistake"

    # Case 4: Prefix similarity with minor contraction/wording tweak (e.g. "we're gonna" vs "we are going to")
    if len(a_toks) >= 3 and len(b_toks) >= 3:
        head_a = a_toks[:min(6, len(a_toks))]
        head_b = b_toks[:min(6, len(b_toks))]
        if head_a[0] == head_b[0] and _jaccard(head_a, head_b) >= 0.55:
            if not a_ends_punct or content_jaccard >= 0.50:
                return True, "retake" if content_jaccard >= 0.50 else "mistake"

    return False, ""


def detect_retakes_and_mistakes(
    words: list[dict[str, Any]],
    full_db: list[float],
    win: float,
    blocked_spans: list[dict[str, Any]],
    *,
    auto_retakes: bool = True,
    remove_fillers: bool = False,
    sounds: list[dict[str, Any]] | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Detect unmarked false starts, repeated takes (picking the best take), stutters, and isolated fillers.

    Returns (removal_spans, take_groups).
    """
    if not words:
        return [], []
    blocked: set[int] = set()
    for i, w in enumerate(words):
        mid = (w["start"] + w["end"]) / 2.0
        if any(s["start"] <= mid <= s["end"] for s in blocked_spans):
            blocked.add(i)

    speech_p80 = sounddet.percentile(full_db, 80) if full_db else -20.0
    spans: list[dict[str, Any]] = []
    take_groups: list[dict[str, Any]] = []
    claimed: set[int] = set(blocked)

    if auto_retakes:
        # Step A: Mid-utterance immediate phrase restarts (no pause required, e.g., "and all of this makes and all of this lets")
        toks = [_norm(w["word"]) for w in words]
        utterances = _split_utterances(words, blocked)
        split_utterances: list[list[int]] = []
        for utt in utterances:
            cut_at = 0
            u_len = len(utt)
            idx = 0
            while idx < u_len:
                found_restart = False
                for nxt in range(idx + 2, min(u_len, idx + 10)):
                    if toks[utt[idx]] in _FILLER_WORDS or not toks[utt[idx]]:
                        break
                    if toks[utt[idx]] != toks[utt[nxt]]:
                        continue
                    match_len = 0
                    while (idx + match_len < nxt and nxt + match_len < u_len
                           and toks[utt[idx + match_len]] == toks[utt[nxt + match_len]]):
                        match_len += 1
                    if match_len >= 2 and len({toks[utt[idx + k]] for k in range(match_len)}) >= 2:
                        # Split this utterance right before the restart so Step B groups and scores both takes
                        if nxt > cut_at:
                            split_utterances.append(utt[cut_at:nxt])
                            cut_at = nxt
                            idx = nxt
                            found_restart = True
                            break
                if not found_restart:
                    idx += 1
            if cut_at < u_len:
                split_utterances.append(utt[cut_at:])

        # Step B: Chain competing adjacent/nearby utterances into Take Groups
        n_utt = len(split_utterances)
        group_ids = list(range(n_utt))
        pair_reasons: dict[tuple[int, int], str] = {}

        def find_root(x: int) -> int:
            while group_ids[x] != x:
                group_ids[x] = group_ids[group_ids[x]]
                x = group_ids[x]
            return x

        for i in range(n_utt):
            for j in range(i + 1, min(n_utt, i + 5)):
                is_comp, why = _competing_takes(split_utterances[i], split_utterances[j], words)
                if is_comp:
                    ri, rj = find_root(i), find_root(j)
                    if ri != rj:
                        group_ids[rj] = ri
                    pair_reasons[(i, j)] = why

        grouped: dict[int, list[int]] = {}
        for i in range(n_utt):
            grouped.setdefault(find_root(i), []).append(i)

        tg_num = 0
        for members in grouped.values():
            if len(members) < 2:
                continue
            members.sort()
            tg_num += 1
            tg_id = f"tg{tg_num:03d}"
            utts = [split_utterances[m] for m in members]
            max_words = max(len([t for t in (_norm(words[k]["word"]) for k in u) if t not in _FILLER_WORDS]) for u in utts)
            scored = []
            for pos, (m_idx, u) in enumerate(zip(members, utts)):
                score, notes = _score_take(u, words, full_db, win, speech_p80, max_words, pos, len(utts))
                support = dialogue.acoustic_support(sounds or [], words, u)
                if support < 0.5:
                    score = round(max(0.0, score - 60.0 * (0.5 - support) / 0.5 - 20.0), 1)
                    notes = notes + ["little speech heard under the words"]
                text = " ".join(words[k]["word"] for k in u).strip()
                scored.append({
                    "memberIdx": m_idx,
                    "indices": u,
                    "takeIndex": pos + 1,
                    "start": words[u[0]]["start"],
                    "end": words[u[-1]]["end"],
                    "text": text,
                    "score": score,
                    "notes": notes,
                })
            # Pick highest-scoring take (ties favor the later take)
            winner = max(scored, key=lambda x: (x["score"], x["takeIndex"]))
            phrase_preview = " ".join(winner["text"].split()[:6])
            group_record = {
                "id": tg_id,
                "phrase": phrase_preview,
                "selectedTake": winner["takeIndex"],
                "takes": [],
            }
            for item in scored:
                selected = item["takeIndex"] == winner["takeIndex"]
                group_record["takes"].append({
                    "takeIndex": item["takeIndex"],
                    "start": item["start"],
                    "end": item["end"],
                    "text": item["text"],
                    "score": item["score"],
                    "selected": selected,
                    "notes": item["notes"],
                })
                if not selected:
                    kind = next(
                        (why for (a, b), why in pair_reasons.items() if a == item["memberIdx"] or b == item["memberIdx"]),
                        "retake",
                    )
                    spans.append({
                        "start": item["start"],
                        "end": item["end"],
                        "reason": kind,
                        "instruction": "",
                        "takeGroupId": tg_id,
                        "takeIndex": item["takeIndex"],
                        "takeCount": len(scored),
                        "takeScore": item["score"],
                        "takeReason": f"Take {item['takeIndex']}/{len(scored)} (score {item['score']} vs best Take {winner['takeIndex']}: {winner['score']})",
                    })
                    for k in item["indices"]:
                        claimed.add(k)
            take_groups.append(group_record)

        # Step C: Immediate identical single-word stutters ("the the", "I I", "we we") with clear gap
        for i in range(len(words) - 1):
            if i in claimed or (i + 1) in claimed:
                continue
            a, b = _norm(words[i]["word"]), _norm(words[i + 1]["word"])
            if a and a == b and a not in ("very", "really", "so", "no", "yes", "ha", "bye"):
                gap = words[i + 1]["start"] - words[i]["end"]
                if 0.02 <= gap <= 0.85 and words[i]["word"].rstrip()[-1:] not in ".?!":
                    spans.append({
                        "start": words[i]["start"],
                        "end": words[i]["end"],
                        "reason": "mistake",
                        "instruction": "",
                        "takeReason": f"Word stutter ('{a} {b}')",
                    })
                    claimed.add(i)

    if remove_fillers:
        for i, w in enumerate(words):
            if i in claimed:
                continue
            tok = _norm(w["word"])
            if tok not in _FILLER_WORDS:
                continue
            prev_gap = w["start"] - words[i - 1]["end"] if i > 0 else 1.0
            next_gap = words[i + 1]["start"] - w["end"] if i + 1 < len(words) else 1.0
            # Only remove isolated fillers with breathing room on at least one side so connected speech never clips
            if prev_gap >= 0.06 and next_gap >= 0.06:
                spans.append({
                    "start": w["start"],
                    "end": w["end"],
                    "reason": "filler",
                    "instruction": "",
                    "takeReason": f"Isolated filler ('{w['word'].strip()}')",
                })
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
    for w in words[lo:]:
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


def classify_breaths(sounds: list[dict[str, Any]], words: list[dict[str, Any]] | None, full_db: list[float],
                     hf_db: list[float], win: float) -> list[dict[str, float]]:
    """Short non-word sounds whose energy sits mostly under 5 kHz and below speech level."""
    if not sounds:
        return []
    speech_mean = sounddet.percentile([s["meanDbfs"] for s in sounds], 75)
    breaths = []
    for s in sounds:
        dur = s["end"] - s["start"]
        if dur > 0.8 or dur < 0.08:
            continue
        if words is not None:
            if any(_overlap(s["start"], s["end"], w["start"], w["end"]) > 0.02 for w in _words_in(words, s["start"], s["end"])):
                continue
        elif s["meanDbfs"] > speech_mean - 8.0:
            continue
        if _hf_ratio(full_db, hf_db, win, s["start"], s["end"]) < BREATH_RATIO:
            breaths.append({"start": s["start"], "end": s["end"]})
    return breaths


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
                # Follow the burst until it drops back to quiet (max 95 ms burst so we never swallow the next phrase)
                b_end = t + win
                burst_limit = min(limit, t + 0.095)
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
    floor = min_keep_sec(fps)
    dropped = 0
    out: list[dict[str, Any]] = []
    for r in ranges:
        item = dict(r)
        dur = float(item["srcEnd"]) - float(item["srcStart"])
        if item.get("kept") and dur < floor - 1e-4:
            item["kept"] = False
            if not item.get("reason") or item.get("reason") == "speech":
                item["reason"] = "silence"
            dropped += 1
        out.append(item)
    return out, dropped


def snap_to_frames(kept: list[list[float]], fps: float, duration: float) -> list[list[float]]:
    if fps <= 0:
        return kept
    out = []
    for s, e in kept:
        s2 = math.floor(s * fps + 1e-6) / fps
        e2 = min(duration, math.ceil(e * fps - 1e-6) / fps)
        if e2 - s2 >= 1.0 / fps:
            out.append([round(s2, 6), round(e2, 6)])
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


def build_ranges(kept: list[list[float]], duration: float, labels: list[dict[str, Any]],
                 words: list[dict[str, Any]] | None, protected: list[list[float]],
                 take_groups: list[dict[str, Any]] | None = None) -> list[dict[str, Any]]:
    """Cover [0, duration] with kept and removed ranges; removed pieces carry their reason & take metadata."""
    pieces: list[tuple[float, float, bool]] = []
    cursor = 0.0
    for s, e in kept:
        if s > cursor:
            pieces.append((cursor, s, False))
        pieces.append((s, e, True))
        cursor = e
    if duration > cursor:
        pieces.append((cursor, duration, False))

    selected_takes = []
    for tg in (take_groups or []):
        for t in tg.get("takes", []):
            if t.get("selected"):
                selected_takes.append((tg["id"], t["takeIndex"], len(tg["takes"]), t["score"], t["start"], t["end"]))

    ranges: list[dict[str, Any]] = []
    for s, e, keep in pieces:
        if keep:
            reason = "protected_media" if any(_overlap(s, e, p0, p1) >= 0.5 * (p1 - p0) for p0, p1 in protected) \
                and not (words and _words_in(words, s, e)) else "speech"
            item: dict[str, Any] = {"srcStart": s, "srcEnd": e, "kept": True, "reason": reason}
            for tg_id, t_idx, t_cnt, t_score, t0, t1 in selected_takes:
                if _overlap(s, e, t0, t1) >= 0.5 * max(0.05, t1 - t0):
                    item["takeGroupId"] = tg_id
                    item["takeIndex"] = t_idx
                    item["takeCount"] = t_cnt
                    item["takeScore"] = t_score
                    break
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
                for k in ("takeGroupId", "takeIndex", "takeCount", "takeScore", "takeReason"):
                    if k in lab:
                        item[k] = lab[k]
            ranges.append(item)
    return finalize_ranges(ranges, words)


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
    return out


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
    kept = [r for r in ranges if r["kept"]]
    pauses = []
    for a, b in zip(kept, kept[1:]):
        last_sound = max((min(s["end"], a["srcEnd"]) for s in sounds if s["start"] < a["srcEnd"] and s["end"] > a["srcStart"]),
                         default=a["srcStart"])
        first_sound = min((max(s["start"], b["srcStart"]) for s in sounds if s["start"] < b["srcEnd"] and s["end"] > b["srcStart"]),
                          default=b["srcEnd"])
        pauses.append(max(0.0, a["srcEnd"] - last_sound) + max(0.0, first_sound - b["srcStart"]))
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


def audit_joins(src: Path, ranges: list[dict[str, Any]], words: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    """Audit every cut join against real source audio levels for clipped endings, tight air, or fragments."""
    import tempfile
    with tempfile.TemporaryDirectory(prefix="vibe-audit-") as tmpd:
        full_wav, hf_wav = extract_analysis(src, Path(tmpd))
        raw, sr = sounddet.read_wav_int16(full_wav)
        full_db = sounddet.window_db(raw, sr)
        raw_h, _ = sounddet.read_wav_int16(hf_wav)
        hf_db = sounddet.window_db(raw_h, sr)
        win = sounddet.WINDOW_MS / 1000.0
        levels = sounddet.analyze_levels(full_db, win)
        bars = compute_level_bars(full_db, levels["soundLineDbfs"])

    kept = [r for r in ranges if r.get("kept")]
    # Report floors: an edge is only "in sound" when it is loud next to the speech, never at room-tone levels.
    speech = bars["speechP85"]
    touch_db = max(bars["articulation"], speech - AUDIT_TOUCH_BELOW_SPEECH_DB, AUDIT_ABS_FLOOR_DBFS)
    fric_db = max(bars["fricativeFloor"], speech - AUDIT_FRICATIVE_BELOW_SPEECH_DB, AUDIT_ABS_FLOOR_DBFS)
    spoken = [w for w in (words or []) if _visible(str(w.get("word", ""))) and float(w["end"]) - float(w["start"]) >= 0.05]
    joins = []
    flagged = 0
    for a, b in zip(kept, kept[1:]):
        out_t = float(a["srcEnd"])
        in_t = float(b["srcStart"])
        out_db = sounddet.level_between(full_db, win, out_t - 0.015, out_t, "max")
        in_db = sounddet.level_between(full_db, win, in_t, in_t + 0.015, "max")
        continuous = abs(in_t - out_t) <= 0.005  # nothing removed: the sound runs on unchanged
        issues: list[str] = []
        score = 0.0
        if not continuous:
            out_hf = _hf_ratio(full_db, hf_db, win, out_t - 0.015, out_t)
            in_hf = _hf_ratio(full_db, hf_db, win, in_t, in_t + 0.015)
            out_in = out_db > touch_db or (out_db > fric_db and out_hf > FRICATIVE_RATIO)
            in_in = in_db > touch_db or (in_db > fric_db and in_hf > FRICATIVE_RATIO)
            for w in spoken:
                if w["start"] + 0.02 < out_t < w["end"] - 0.02:
                    issues.append(f"cuts off the end of \"{w['word']}\"")
                    score += 3.0
                    out_in = False
                if w["start"] + 0.02 < in_t < w["end"] - 0.02:
                    issues.append(f"cuts into the start of \"{w['word']}\"")
                    score += 3.0
                    in_in = False
            if out_in:
                issues.append(f"outgoing edge ends in sound ({out_db:.0f} dBFS, speech {speech:.0f})")
                score += 1.0 + max(0.0, out_db - touch_db) / 10.0
            if in_in:
                issues.append(f"incoming edge starts in sound ({in_db:.0f} dBFS, speech {speech:.0f})")
                score += 1.0 + max(0.0, in_db - touch_db) / 10.0
            if out_in and in_in and min(out_db, in_db) > speech - 12.0:
                issues.append("both edges are loud, so the join may click")
                score += 1.0
            before = _speech_level(full_db, win, out_t - AUDIT_LEVEL_SPAN_SEC, out_t, levels["soundLineDbfs"])
            after = _speech_level(full_db, win, in_t, in_t + AUDIT_LEVEL_SPAN_SEC, levels["soundLineDbfs"])
            if before is not None and after is not None and abs(after - before) > AUDIT_LEVEL_JUMP_DB:
                issues.append(f"level jumps {after - before:+.0f} dB across the join")
                score += abs(after - before) / AUDIT_LEVEL_JUMP_DB
        if issues:
            flagged += 1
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
            "score": round(score, 2),
            "clean": not issues,
        })
    ranked = sorted((j for j in joins if j["issues"]), key=lambda j: -j["score"])[:AUDIT_RANKED]
    return {
        "joinsTotal": len(joins),
        "flaggedCount": flagged,
        "thresholds": {**bars, "reportTouchDbfs": round(touch_db, 2), "reportFricativeDbfs": round(fric_db, 2)},
        "joins": joins,
        "ranked": [{"outputSec": j["outputSec"], "rangeIds": [j["leftRangeId"], j["rightRangeId"]],
                    "score": j["score"], "issue": "; ".join(j["issues"])} for j in ranked],
    }


AUDIT_TOUCH_BELOW_SPEECH_DB = 30.0      # edges quieter than speech minus this are not "in sound"
AUDIT_FRICATIVE_BELOW_SPEECH_DB = 38.0  # soft hiss of s/f/sh counts down to this
AUDIT_ABS_FLOOR_DBFS = -60.0            # nothing below this is ever reported as sound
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


def check_repeats(ranges: list[dict[str, Any]], words: list[dict[str, Any]] | None = None,
                  min_silence_flag: float = 1.5, min_clip_sec: float = 0.45) -> dict[str, Any]:
    """Scan kept speech for remaining repeated takes, leftover long pauses, or tiny kept fragments."""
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
            if kept_words[nxt]["start"] - kept_words[i]["end"] > 30.0:
                break
            if not toks[i] or toks[i] != toks[nxt]:
                continue
            cnt = 0
            while i + cnt < nxt and nxt + cnt < len(toks) and toks[i + cnt] == toks[nxt + cnt]:
                cnt += 1
            if cnt >= 2 and cnt > best_len and len(set(toks[i:i + cnt])) >= 2:
                best_i, best_len = i, cnt
        if best_i >= 0:
            phrase = " ".join(kept_words[k]["word"] for k in range(nxt, nxt + best_len))
            if not any(r["secondStart"] <= kept_words[nxt]["start"] < r["secondEnd"] for r in repeats):
                repeats.append({
                    "phrase": phrase,
                    "firstStart": kept_words[best_i]["start"],
                    "firstEnd": kept_words[best_i + best_len - 1]["end"],
                    "firstRangeId": kept_words[best_i]["rangeId"],
                    "secondStart": kept_words[nxt]["start"],
                    "secondEnd": kept_words[nxt + best_len - 1]["end"],
                    "secondRangeId": kept_words[nxt]["rangeId"],
                })

    short_clips = [
        {"rangeId": r.get("id"), "outputSec": round(float(r.get("recStart", 0.0)), 3),
         "durationSec": round(float(r["srcEnd"]) - float(r["srcStart"]), 3), "text": r.get("text", "")}
        for r in kept if (float(r["srcEnd"]) - float(r["srcStart"])) < min_clip_sec
    ]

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

def plan(levels: dict[str, Any], full_db: list[float], hf_db: list[float], words: list[dict[str, Any]] | None,
         duration: float, fps: float, level: str, markers: list[str],
         auto_retakes: bool | None = None, remove_fillers: bool | None = None) -> dict[str, Any]:
    cfg = LEVELS[level]
    win = levels["windowSec"]
    sounds = levels["sounds"]
    line = levels["soundLineDbfs"]
    do_retakes = cfg["auto_retakes"] if auto_retakes is None else auto_retakes
    do_fillers = cfg["remove_fillers"] if remove_fillers is None else remove_fillers

    aligned_words = align_words_to_sound(words, sounds) if words else None
    marker_labels = find_markers(aligned_words, markers) if aligned_words else []
    auto_labels, take_groups = (
        detect_retakes_and_mistakes(aligned_words, full_db, win, marker_labels,
                                    auto_retakes=do_retakes, remove_fillers=do_fillers, sounds=sounds)
        if aligned_words else ([], [])
    )
    labels = sorted(marker_labels + auto_labels, key=lambda s: s["start"])
    if full_db and aligned_words:
        # a removed word's stop release ("cut" -> "t") trails past its timestamp; take it out too
        floor = levels["roomToneP99Dbfs"] + 8.0
        starts = sorted(w["start"] for w in aligned_words)
        for lab in labels:
            nxt = next((t for t in starts if t >= lab["end"] - 1e-6), None)
            end = dialogue.speech_end_after(full_db, win, lab["end"], floor, burst_max=0.08)
            if nxt is not None:
                end = min(end, nxt - 0.01)
            lab["end"] = max(lab["end"], end)
    breaths = classify_breaths(sounds, aligned_words, full_db, hf_db, win)
    protected = protected_media(sounds, aligned_words)

    if aligned_words:
        spoken = [[w["start"], w["end"], w] for w in aligned_words
                  if not any(lab["start"] <= (w["start"] + w["end"]) / 2 <= lab["end"] for lab in labels)]
        units = []
        order = {id(w): i for i, w in enumerate(aligned_words)}
        for s, e, w in spoken:
            i = order[id(w)]
            nxt = aligned_words[i + 1] if i + 1 < len(aligned_words) else None
            prv = aligned_words[i - 1] if i > 0 else None
            # Decoders often end a word early, especially the last word before a pause. Grow the
            # word to the end of the sound it sits in, unless another word starts in that sound.
            snd = _sound_at(sounds, e)
            if snd and snd["end"] > e:
                limit = nxt["start"] if nxt and nxt["start"] < snd["end"] else snd["end"]
                if limit - e <= (1.0 if not (nxt and nxt["start"] < snd["end"]) else 0.3):
                    e = max(e, limit)
            snd = _sound_at(sounds, s)
            if snd and snd["start"] < s:
                limit = prv["end"] if prv and prv["end"] > snd["start"] else snd["start"]
                if s - limit <= (0.6 if not (prv and prv["end"] > snd["start"]) else 0.2):
                    s = min(s, limit)
            units.append([s, e, _has_soft_onset(w["word"]), _has_articulation_tail(w["word"]), dialogue.ends_sentence(w["word"])])
    else:
        units = [[s["start"], s["end"], False, False, False] for s in sounds]

    # non-word sounds that must stay (breaths kept unless tight; protected media always)
    if not cfg["remove_breaths"] and aligned_words:
        # A kept breath belongs to the line it leads into. Breaths in pre-roll, after the last
        # line or before a removed take would play as lone gasps between cuts.
        word_starts = [u[0] for u in units]
        units += [[b["start"], b["end"], False, False, False] for b in breaths
                  if any(b["end"] - 0.05 <= ws <= b["end"] + 0.8 for ws in word_starts)]
    if cfg["remove_breaths"] and not aligned_words:
        units = [u for u in units if not any(abs(u[0] - b["start"]) < 1e-6 for b in breaths)]
    units += [[p0, p1, False, False, False] for p0, p1 in protected]
    units = [u for u in units if not any(lab["start"] - 1e-6 <= u[0] and u[1] <= lab["end"] + 1e-6 for lab in labels)]
    units.sort()

    # group units whose gaps are shorter than the level's silence threshold
    groups: list[list[Any]] = []
    for s, e, soft_head, artic_tail, sentence_end in units:
        if groups and s - groups[-1][1] < cfg["min_silence"]:
            if e >= groups[-1][1]:
                groups[-1][1] = e
                groups[-1][3] = artic_tail
                groups[-1][4] = sentence_end
        else:
            groups.append([s, e, soft_head, artic_tail, sentence_end])

    kept = [
        [
            max(0.0, s - (cfg["head_h"] if soft_head else cfg["head"])),
            # a sentence end gets room to land before the next line starts
            min(duration, e + max(cfg["tail_articulation"] if artic_tail else cfg["tail"],
                                  cfg["sentence_tail"] if sentence_end else 0.0)),
        ]
        for s, e, soft_head, artic_tail, sentence_end in groups
    ]
    kept = _merge(kept)

    # word timestamps often touch across a real pause: cut the pauses the audio measures, after
    # padding, leaving small margins past each decay and before each onset
    if aligned_words:
        pauses = dialogue.pause_runs(levels.get("quietRuns", []), cfg["split_pause"], full_db, win,
                                     min(levels["roomToneP99Dbfs"] + 15.0, sounddet.percentile(full_db, 90) - 10.0),
                                     [(w["start"], w["end"]) for w in aligned_words],
                                     levels["roomToneP99Dbfs"] + 8.0)
        ends = sorted((w["end"], w["word"]) for w in aligned_words)
        def tail_for(left: float) -> float:
            i = bisect.bisect_right(ends, (left + 0.15, "\uffff")) - 1
            return cfg["sentence_tail"] if i >= 0 and dialogue.ends_sentence(ends[i][1]) else 0.03
        kept = dialogue.cut_pauses(kept, [(l, r, tail_for(l)) for l, r in pauses])

    # keep markers, mistakes, retakes, and removed fillers strictly out even after padding
    for lab in labels:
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

    fences = [(lab["start"], lab["end"]) for lab in labels]
    kept = dialogue.snap_to_valleys(kept, fences, full_db, win)
    kept = [k for k in kept if k[1] - k[0] > 0.0]
    kept, fixed, residual = check_edges(kept, full_db, hf_db, win, line, duration, fences)
    gap_fences = fences + ([(b["start"], b["end"]) for b in breaths] if cfg["remove_breaths"] else [])
    kept, merged_gaps = dialogue.merge_small_gaps(kept, cfg["min_cut"], gap_fences)
    kept = snap_to_frames(kept, fps, duration)
    breath_labels = [{"start": b["start"], "end": b["end"], "reason": "breath"} for b in breaths]
    ranges = build_ranges(kept, duration, labels + breath_labels, aligned_words, protected, take_groups)
    retake_count = sum(1 for lab in labels if lab["reason"] in ("retake", "mistake"))
    filler_count = sum(1 for lab in labels if lab["reason"] == "filler")
    metrics = join_metrics(ranges, sounds, levels, residual, len(breaths), retake_count, filler_count)
    metrics["jumpCutsAvoided"] = merged_gaps
    review = dialogue.review_cut(ranges, aligned_words, full_db, win, levels["roomToneP99Dbfs"], line, duration)
    return {
        "cutRanges": ranges,
        "joinMetrics": metrics,
        "review": review,
        "tailContactsFixed": fixed,
        "markers": labels,
        "takeGroups": take_groups,
        "breaths": breaths,
        "protectedMedia": protected,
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
    kept = [(r["srcStart"], r["srcEnd"]) for r in ranges if r["kept"]]
    if not kept:
        raise EngineError("no kept ranges to render")
    has_v, has_a = info["hasVideo"], info["hasAudio"]
    graph = filter_graph(kept, has_v, has_a, fade_ms=fade_ms)
    if has_a and wav_out:
        graph = graph.replace("[aout]", "[acat]") + ";\n[acat]asplit=2[aout][awav]"

    def build_args(prefer_hw: bool) -> list[str]:
        args = ["-i", str(src)]
        if len(graph) > 100_000:
            script = out_path.with_suffix(".filtergraph.txt")
            script.write_text(graph)
            args += (["-/filter_complex", str(script)] if _ffmpeg_major() >= 7 else ["-filter_complex_script", str(script)])
        else:
            args += ["-filter_complex", graph]
        if has_v:
            args += ["-map", "[vout]", *video_encoder_args(info.get("width", 1920), info.get("height", 1080),
                                                             info.get("fps", 30.0), prefer_hw=prefer_hw),
                     "-r", info.get("fpsRational", "30/1")]
        if has_a:
            args += ["-map", "[aout]", *audio_encoder_args("320k"), "-ar", "48000"]
        args += ["-movflags", "+faststart", str(out_path)]
        if has_a and wav_out:
            args += ["-map", "[awav]", "-c:a", "pcm_s24le", "-ar", "48000", str(wav_out)]
        return args

    primary = build_args(prefer_hw=True)
    try:
        ffmpeg(primary)
    except EngineError as exc:
        if not has_v or "h264_videotoolbox" not in primary:
            raise
        log(f"hardware video encode failed ({exc}); retrying on CPU encoder")
        ffmpeg(build_args(prefer_hw=False))
    return out_path


# --------------------------------------------------------------------------- entry points

def first_cut(src: Path, out_dir: Path, level: str = "balanced", markers: list[str] | None = None,
              do_render: bool = True, line_offset: float = sounddet.DEFAULT_LINE_OFFSET_DB,
              auto_retakes: bool | None = None, remove_fillers: bool | None = None,
              fade_ms: float = 5.0) -> dict[str, Any]:
    if level not in LEVELS:
        raise EngineError(f"unknown cut level {level!r}; use one of {sorted(LEVELS)}")
    out_dir.mkdir(parents=True, exist_ok=True)
    progress(5, "Probing source")
    info = probe(src)
    if not info["hasAudio"]:
        raise EngineError("source has no audio stream to cut on")
    progress(12, "Extracting analysis audio")
    full_wav, hf_wav = extract_analysis(src, out_dir)
    progress(25, "Transcribing")
    words, backend = transcribe(full_wav, out_dir)
    log(f"transcriber: {backend} ({len(words or [])} words)")
    progress(55, "Detecting sound against room tone")
    raw, sr = sounddet.read_wav_int16(full_wav)
    full_db = sounddet.window_db(raw, sr)
    raw_h, _ = sounddet.read_wav_int16(hf_wav)
    hf_db = sounddet.window_db(raw_h, sr)
    levels = sounddet.analyze_levels(full_db, sounddet.WINDOW_MS / 1000.0, line_offset)
    duration = info["durationSec"] or levels["durationSec"]
    ghost_lines: list[dict[str, Any]] = []
    if words:
        before = len(words)
        words = trim_unsupported_tail(words, levels["sounds"])
        if len(words) < before:
            log(f"Discarded {before - len(words)} low-confidence tokens over trailing room tone")
        words, ghost_lines = dialogue.clean_transcript(words, levels["sounds"], duration)
        for g in ghost_lines:
            log(f"Ignored transcript line with {g['reason']}: {g['text'][:60]}")
    progress(65, f"Planning {level} cut")
    result = plan(levels, full_db, hf_db, words, duration, info.get("fps", 0.0), level,
                  markers if markers is not None else DEFAULT_MARKERS,
                  auto_retakes=auto_retakes, remove_fillers=remove_fillers)
    ranges = result["cutRanges"]
    output = None
    out_dur = round(sum(r["duration"] for r in ranges if r["kept"]), 6)
    if do_render:
        progress(75, "Rendering single-pass cut")
        ext = ".mp4" if info["hasVideo"] else ".m4a"
        output = render(src, ranges, out_dir / f"cut{ext}", info, wav_out=out_dir / "cut_audio.wav", fade_ms=fade_ms)
        out_dur = probe(output)["durationSec"]
    for p in (full_wav, hf_wav):
        p.unlink(missing_ok=True)
    data = {
        "source": {k: info.get(k) for k in ("path", "durationSec", "fps", "width", "height", "sampleRate")},
        "level": level,
        "transcriber": backend,
        "words": result["words"] or words or [],
        "cutRanges": ranges,
        "joinMetrics": result["joinMetrics"],
        "tailContactsFixed": result["tailContactsFixed"],
        "removedSpans": removed_spans(ranges),
        "markers": result["markers"],
        "takeGroups": result["takeGroups"],
        "review": result["review"],
        "ignoredTranscript": ghost_lines,
        "breaths": result["breaths"],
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
    write_json(out_dir / "cut_result.json", result)
    progress(100, "Render ready")
    return result


def _analysis(src: Path) -> tuple[list[float], list[float], float, dict[str, Any], float]:
    import tempfile
    with tempfile.TemporaryDirectory(prefix="vibe-review-") as tmpd:
        full_wav, hf_wav = extract_analysis(src, Path(tmpd))
        raw, sr = sounddet.read_wav_int16(full_wav)
        full_db = sounddet.window_db(raw, sr)
        raw_h, _ = sounddet.read_wav_int16(hf_wav)
        hf_db = sounddet.window_db(raw_h, sr)
    win = sounddet.WINDOW_MS / 1000.0
    levels = sounddet.analyze_levels(full_db, win)
    return full_db, hf_db, win, levels, len(full_db) * win


def review_ranges(src: Path, ranges: list[dict[str, Any]], words: list[dict[str, Any]] | None) -> dict[str, Any]:
    """Pre-export review of the current cut (including hand edits) against the source audio."""
    full_db, _, win, levels, duration = _analysis(src)
    return dialogue.review_cut(ranges, words, full_db, win, levels["roomToneP99Dbfs"], levels["soundLineDbfs"], duration)


def tighten_range(src: Path, ranges: list[dict[str, Any]], words: list[dict[str, Any]] | None,
                  start: float, end: float, max_pause: float = 0.15) -> dict[str, Any]:
    """Shorten pauses inside kept speech between `start` and `end` (source seconds).

    Every pause there that runs past `max_pause` is cut down, keeping the word decay before it
    and the onset after it. Ranges outside the window are returned untouched.
    """
    full_db, hf_db, win, levels, duration = _analysis(src)
    words = words or []
    quiet_max = min(levels["roomToneP99Dbfs"] + 15.0, sounddet.percentile(full_db, 90) - 10.0)
    spans = [(w["start"], w["end"]) for w in words]
    pauses = dialogue.pause_runs(levels["quietRuns"], max(0.2, max_pause), full_db, win, quiet_max, spans,
                                 levels["roomToneP99Dbfs"] + 8.0)
    pauses = [(max(p0, start), min(p1, end)) for p0, p1 in pauses if p1 > start and p0 < end]
    keep_air = max(max_pause, 0.05)
    out: list[dict[str, Any]] = []
    cuts = 0
    for r in sorted(ranges, key=lambda x: x["srcStart"]):
        if not r["kept"] or r["srcEnd"] <= start or r["srcStart"] >= end:
            out.append(dict(r))
            continue
        pieces = dialogue.cut_pauses([[r["srcStart"], r["srcEnd"]]], pauses, keep_air=keep_air)
        cuts += len(pieces) - 1
        kept_pieces, _, _ = check_edges([p for p in pieces], full_db, hf_db, win, levels["soundLineDbfs"], duration)
        kept_pieces, undone = dialogue.merge_small_gaps(kept_pieces, 0.12, [])
        cuts -= undone
        prev_end = None
        for n, (ps, pe) in enumerate(kept_pieces):
            if prev_end is not None and ps > prev_end:
                out.append({"id": f"{r['id']}p{n}", "srcStart": prev_end, "srcEnd": ps, "kept": False, "reason": "silence"})
            item = dict(r)
            item.update({"srcStart": ps, "srcEnd": pe})
            if n:
                item["id"] = f"{r['id']}k{n}"
            out.append(item)
            prev_end = pe
    ranges_out = finalize_ranges(out, words if words else None)
    removed_sec = sum(r["srcEnd"] - r["srcStart"] for r in ranges if r["kept"]) - \
        sum(r["duration"] for r in ranges_out if r["kept"])
    return {"cutRanges": ranges_out, "pausesShortened": cuts, "removedSec": round(removed_sec, 3),
            "window": {"startSec": start, "endSec": end}, "maxPauseSec": keep_air}


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("cut")
    c.add_argument("input")
    c.add_argument("--level", default="balanced", choices=sorted(LEVELS))
    c.add_argument("--out", required=True)
    c.add_argument("--markers", default=",".join(DEFAULT_MARKERS))
    c.add_argument("--no-render", action="store_true")
    c.add_argument("--line-offset", type=float, default=sounddet.DEFAULT_LINE_OFFSET_DB)
    c.add_argument("--no-auto-retakes", action="store_true")
    c.add_argument("--remove-fillers", action="store_true")
    c.add_argument("--keep-fillers", action="store_true")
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

    tg = sub.add_parser("tighten")
    tg.add_argument("input")
    tg.add_argument("--ranges", required=True)
    tg.add_argument("--start", type=float, default=0.0)
    tg.add_argument("--end", type=float, default=1e9)
    tg.add_argument("--max-pause", type=float, default=0.15)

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
                           fade_ms=args.fade_ms))
        elif args.cmd == "render":
            emit(render_ranges(Path(args.input), Path(args.ranges), Path(args.out), fade_ms=args.fade_ms))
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
