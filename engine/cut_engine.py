"""First-cut engine: analyze, plan cuts at one of three levels, check boundaries, render in one pass.

Pipeline
  1. ffprobe the source and extract two analysis WAVs in one decode: 24 kHz mono, and the same
     signal high-passed at 5 kHz (energy above 5 kHz drives the breath and fricative checks).
  2. Transcribe with the first installed backend (mlx-whisper, faster-whisper, whisper-cli).
     With none installed the engine runs purely acoustic on sounddet, so it always works.
  3. Plan kept speech, drop silences over the level's threshold, remove spoken filming markers
     ("cut cut", "full stop restart", "command ... command"), protect sustained non-speech media,
     and (tight only) remove inter-phrase breaths.
  4. Boundary safety: any kept edge still touching sound (> -30 dBFS, or > 60 % of its energy
     above 5 kHz, i.e. a fricative) is pushed outward until clear, so word ends never clip.
  5. Snap every kept range outward to the frame grid. On render, drop any kept piece
     shorter than one frame (a 1 ms sliver has no picture, and concat fails the whole
     export on it). Then render with ONE filter_complex pass (trim/atrim + concat of
     decoded streams), so audio and video share identical segment lengths and no
     per-cut AAC priming drift can accumulate.

Usage
  python3 -m engine.cut_engine cut INPUT --level tight --out DIR [--no-render]
  python3 -m engine.cut_engine render INPUT --ranges ranges.json --out DIR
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

from engine import sounddet
from engine.common import (FFMPEG, EngineError, audio_encoder_args, emit, ffmpeg, log, probe, progress, run,
                           video_encoder_args, which, write_json)

LEVELS: dict[str, dict[str, Any]] = {
    # short-form: every pause over 0.15 s goes, edges hug the words, breaths go too
    "tight": {"min_silence": 0.15, "head": 0.010, "head_h": 0.040, "tail": 0.010, "remove_breaths": True},
    # long-form: pauses over 0.35 s go, but pads leave a natural beat (~0.2 s) at each join
    "balanced": {"min_silence": 0.35, "head": 0.060, "head_h": 0.080, "tail": 0.120, "remove_breaths": False},
    # mistakes, markers and pauses over 0.80 s only; breaths and rhythm stay
    "conservative": {"min_silence": 0.80, "head": 0.120, "head_h": 0.150, "tail": 0.250, "remove_breaths": False},
}

DEFAULT_MARKERS = ["cut cut", "full stop restart"]
TAIL_CONTACT_DBFS = -30.0
FRICATIVE_RATIO = 0.60
BREATH_RATIO = 0.50  # energy share above 5 kHz below this ~ spectral centroid under 5 kHz
MAX_EDGE_EXTEND = 0.25
PROTECT_MIN_SEC = 2.0
_PUNCT = string.punctuation + "“”‘’…"


# --------------------------------------------------------------------------- analysis

def extract_analysis(src: Path, workdir: Path) -> tuple[Path, Path]:
    full, high = workdir / "analysis.wav", workdir / "analysis_hf.wav"
    ffmpeg(["-i", str(src), "-filter_complex",
            "[0:a:0]aformat=channel_layouts=mono,aresample=24000,asplit=2[a][b];"
            "[b]highpass=f=5000,highpass=f=5000[h]",
            "-map", "[a]", "-c:a", "pcm_s16le", str(full),
            "-map", "[h]", "-c:a", "pcm_s16le", str(high)])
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
        # Allow only tiny isolated clicks. Keep quiet speech, music and
        # any other sustained sound even if the model is uncertain.
        spans = [s["end"] - max(start - 0.15, s["start"]) for s in sounds if s["end"] > start - 0.15]
        if sum(spans) > 0.15 or max(spans, default=0) >= 0.09:
            break
        return words[:i]
    return words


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
            from faster_whisper import WhisperModel  # type: ignore
            fw = WhisperModel(model or "small", compute_type="int8")
            segments, _ = fw.transcribe(str(wav), word_timestamps=True, vad_filter=False)
            words = [{"word": w.word, "start": w.start, "end": w.end, "probability": w.probability}
                     for seg in segments for w in (seg.words or [])]
            return _clean_words(words), "faster-whisper"
        except Exception as exc:
            log(f"faster-whisper unavailable: {type(exc).__name__}")
    cli = which("whisper-cli")
    cpp_model = os.environ.get("VIBE_WHISPER_CPP_MODEL")
    if choice in ("auto", "whisper-cli") and cli and cpp_model:
        try:
            wav16 = workdir / "whisper16k.wav"
            ffmpeg(["-i", str(wav), "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", str(wav16)])
            base = workdir / "whisper"
            run([cli, "-m", cpp_model, "-f", str(wav16), "-oj", "-ml", "1", "-sow", "-of", str(base)])
            data = json.loads(Path(f"{base}.json").read_text())
            words = [{"word": t["text"], "start": t["offsets"]["from"] / 1000.0, "end": t["offsets"]["to"] / 1000.0}
                     for t in data.get("transcription", []) if t.get("text", "").strip()]
            return _clean_words(words), "whisper-cli"
        except Exception as exc:
            log(f"whisper-cli failed: {type(exc).__name__}")
    return None, "acoustic"


# --------------------------------------------------------------------------- planning helpers

def _norm(word: str) -> str:
    return word.lower().strip(_PUNCT)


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
            # walk back to the start of the take: sentence punctuation, a long pause, or a previous marker
            k = i
            while k - 1 > last_end_idx and not used[k - 1]:
                k -= 1
                if k == 0 or used[k - 1]:
                    break
                before = words[k - 1]
                if before["word"].rstrip()[-1:] in ".?!" or words[k]["start"] - before["end"] >= 0.5:
                    break
            take_start_idx = k
            if take_start_idx < i:
                spans.append({"start": words[take_start_idx]["start"], "end": words[i - 1]["end"],
                              "reason": "mistake", "instruction": ""})
            spans.append({"start": words[i]["start"], "end": words[i + n - 1]["end"], "reason": "retake",
                          "instruction": ""})
            for k2 in range(take_start_idx, i + n):
                used[k2] = True
            last_end_idx = i + n - 1
    return sorted(spans, key=lambda s: s["start"])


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
    """Words overlapping [s, e] (words are sorted by start; no word is longer than `pad`)."""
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
    """Sorted start times, cached per list (the cache holds the list, so its id stays unique)."""
    hit = _STARTS_CACHE.get(id(items))
    if hit is None or hit[0] is not items or len(hit[1]) != len(items):
        hit = (items, [x["start"] for x in items])
        _STARTS_CACHE[id(items)] = hit
    return hit[1]


def _sound_at(sounds: list[dict[str, Any]], t: float, slack: float = 0.05) -> dict[str, Any] | None:
    """The sound segment containing t (with a little slack), if any."""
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


def check_edges(kept: list[list[float]], full_db: list[float], hf_db: list[float], win: float, line: float,
                duration: float) -> tuple[list[list[float]], int, int]:
    """Push kept edges outward while they still touch sound. Returns (kept, fixed, residual)."""
    threshold = max(TAIL_CONTACT_DBFS, line)

    def touching(t0: float, t1: float) -> bool:
        lvl = sounddet.level_between(full_db, win, t0, t1, "max")
        if lvl > threshold:
            return True
        return lvl > line and _hf_ratio(full_db, hf_db, win, t0, t1) > FRICATIVE_RATIO

    fixed = residual = 0
    for idx, rng in enumerate(kept):
        lo = kept[idx - 1][1] if idx > 0 else 0.0
        hi = kept[idx + 1][0] if idx + 1 < len(kept) else duration
        # tail contact
        if touching(rng[1] - 0.010, rng[1]):
            end, limit = rng[1], min(hi, rng[1] + MAX_EDGE_EXTEND)
            while end < limit and touching(end - 0.010, end):
                end = min(limit, end + win)
            fixed += 1
            residual += int(touching(end - 0.010, end) and end < duration)
            rng[1] = end
        # head contact
        if rng[0] > 0 and touching(rng[0], rng[0] + 0.010):
            start, limit = rng[0], max(lo, rng[0] - MAX_EDGE_EXTEND)
            while start > limit and touching(start, start + 0.010):
                start = max(limit, start - win)
            fixed += 1
            residual += int(touching(start, start + 0.010) and start > 0)
            rng[0] = start
    return _merge(kept), fixed, residual


def min_keep_sec(fps: float) -> float:
    """Shortest piece that still holds one picture frame. Unknown rate uses 24 fps."""
    if fps and fps > 1:
        return 1.0 / fps
    return 1.0 / 24.0


def drop_subframe_keeps(ranges: list[dict[str, Any]], fps: float) -> tuple[list[dict[str, Any]], int]:
    """Un-keep pieces shorter than one frame.

    A kept sliver between two cuts produces an empty concat input and FFmpeg
    fails the whole export. The piece stays on the timeline as a removed span
    so the review still covers the source.
    """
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


# --------------------------------------------------------------------------- ranges and metrics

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
                 words: list[dict[str, Any]] | None, protected: list[list[float]]) -> list[dict[str, Any]]:
    """Cover [0, duration] with kept and removed ranges; removed pieces carry their reason."""
    pieces: list[tuple[float, float, bool]] = []
    cursor = 0.0
    for s, e in kept:
        if s > cursor:
            pieces.append((cursor, s, False))
        pieces.append((s, e, True))
        cursor = e
    if duration > cursor:
        pieces.append((cursor, duration, False))

    ranges: list[dict[str, Any]] = []
    for s, e, keep in pieces:
        if keep:
            reason = "protected_media" if any(_overlap(s, e, p0, p1) >= 0.5 * (p1 - p0) for p0, p1 in protected) \
                and not (words and _words_in(words, s, e)) else "speech"
            ranges.append({"srcStart": s, "srcEnd": e, "kept": True, "reason": reason})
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
            ranges.append(item)
    return finalize_ranges(ranges, words)


def finalize_ranges(ranges: list[dict[str, Any]], words: list[dict[str, Any]] | None = None) -> list[dict[str, Any]]:
    """(Re)compute ids, durations, record times and text for a sorted list of ranges."""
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
                 residual: int, breaths: int) -> dict[str, Any]:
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
    }


# --------------------------------------------------------------------------- plan

def plan(levels: dict[str, Any], full_db: list[float], hf_db: list[float], words: list[dict[str, Any]] | None,
         duration: float, fps: float, level: str, markers: list[str]) -> dict[str, Any]:
    cfg = LEVELS[level]
    win = levels["windowSec"]
    sounds = levels["sounds"]
    line = levels["soundLineDbfs"]

    labels = find_markers(words, markers) if words else []
    breaths = classify_breaths(sounds, words, full_db, hf_db, win)
    protected = protected_media(sounds, words)

    if words:
        spoken = [[w["start"], w["end"], w] for w in words
                  if not any(lab["start"] <= (w["start"] + w["end"]) / 2 <= lab["end"] for lab in labels)]
        # tie word edges to the acoustic envelope: whisper edges are often a few tens of ms early or late
        units = []
        for s, e, w in spoken:
            snd = _sound_at(sounds, e)
            if snd and snd["end"] - e <= 0.3:
                e = max(e, snd["end"])
            snd = _sound_at(sounds, s)
            if snd and s - snd["start"] <= 0.2:
                s = min(s, snd["start"])
            units.append([s, e, _norm(w["word"]).startswith("h")])
    else:
        units = [[s["start"], s["end"], False] for s in sounds]
    # non-word sounds that must stay (breaths kept unless tight; protected media always)
    if not cfg["remove_breaths"] and words:
        units += [[b["start"], b["end"], False] for b in breaths]
    if cfg["remove_breaths"] and not words:
        units = [u for u in units if not any(abs(u[0] - b["start"]) < 1e-6 for b in breaths)]
    units += [[p0, p1, False] for p0, p1 in protected]
    units = [u for u in units if not any(lab["start"] - 1e-6 <= u[0] and u[1] <= lab["end"] + 1e-6 for lab in labels)]
    units.sort()

    # group units whose gaps are shorter than the level's silence threshold
    groups: list[list[Any]] = []
    for s, e, is_h in units:
        if groups and s - groups[-1][1] < cfg["min_silence"]:
            groups[-1][1] = max(groups[-1][1], e)
        else:
            groups.append([s, e, is_h])
    kept = [[max(0.0, s - (cfg["head_h"] if is_h else cfg["head"])), min(duration, e + cfg["tail"])]
            for s, e, is_h in groups]
    kept = _merge(kept)
    # keep markers out even after padding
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
    kept, fixed, residual = check_edges(kept, full_db, hf_db, win, line, duration)
    kept = snap_to_frames(kept, fps, duration)
    breath_labels = [{"start": b["start"], "end": b["end"], "reason": "breath"} for b in breaths]
    ranges = build_ranges(kept, duration, labels + breath_labels, words, protected)
    metrics = join_metrics(ranges, sounds, levels, residual, len(breaths))
    return {"cutRanges": ranges, "joinMetrics": metrics, "tailContactsFixed": fixed,
            "markers": labels, "breaths": breaths, "protectedMedia": protected}


# --------------------------------------------------------------------------- render

def _ffmpeg_major() -> int:
    out = run([FFMPEG, "-hide_banner", "-version"], check=False).stdout or ""
    m = re.search(r"ffmpeg version n?(\d+)", out)
    return int(m.group(1)) if m else 7


def filter_graph(kept: list[tuple[float, float]], has_video: bool, has_audio: bool) -> str:
    n = len(kept)
    parts = []
    if has_video:
        parts.append(f"[0:v:0]split={n}" + "".join(f"[vs{i}]" for i in range(n)) if n > 1 else "[0:v:0]null[vs0]")
    if has_audio:
        parts.append(f"[0:a:0]asplit={n}" + "".join(f"[as{i}]" for i in range(n)) if n > 1 else "[0:a:0]anull[as0]")
    concat_in = ""
    for i, (s, e) in enumerate(kept):
        d = e - s
        fade = min(0.003, d / 4)
        if has_video:
            parts.append(f"[vs{i}]trim=start={s:.6f}:end={e:.6f},setpts=PTS-STARTPTS[v{i}]")
            concat_in += f"[v{i}]"
        if has_audio:
            parts.append(f"[as{i}]atrim=start={s:.6f}:end={e:.6f},asetpts=PTS-STARTPTS,"
                         f"afade=t=in:d={fade:.4f},afade=t=out:st={max(0.0, d - fade):.6f}:d={fade:.4f}[a{i}]")
            concat_in += f"[a{i}]"
    parts.append(f"{concat_in}concat=n={n}:v={int(has_video)}:a={int(has_audio)}"
                 + ("[vout]" if has_video else "") + ("[aout]" if has_audio else ""))
    return ";\n".join(parts)


def render(src: Path, ranges: list[dict[str, Any]], out_path: Path, info: dict[str, Any],
           wav_out: Path | None = None) -> Path:
    ranges, dropped = drop_subframe_keeps(ranges, float(info.get("fps") or 0.0))
    if dropped:
        log(f"dropped {dropped} kept piece(s) shorter than one frame")
    kept = [(r["srcStart"], r["srcEnd"]) for r in ranges if r["kept"]]
    if not kept:
        raise EngineError("no kept ranges to render")
    has_v, has_a = info["hasVideo"], info["hasAudio"]
    graph = filter_graph(kept, has_v, has_a)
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
              do_render: bool = True, line_offset: float = sounddet.DEFAULT_LINE_OFFSET_DB) -> dict[str, Any]:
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
    if words:
        before = len(words)
        words = trim_unsupported_tail(words, levels["sounds"])
        if len(words) < before:
            log(f"Discarded {before - len(words)} low-confidence tokens over trailing room tone")
    progress(65, f"Planning {level} cut")
    result = plan(levels, full_db, hf_db, words, duration, info.get("fps", 0.0), level,
                  markers if markers is not None else DEFAULT_MARKERS)
    ranges = result["cutRanges"]
    output = None
    out_dur = round(sum(r["duration"] for r in ranges if r["kept"]), 6)
    if do_render:
        progress(75, "Rendering single-pass cut")
        ext = ".mp4" if info["hasVideo"] else ".m4a"
        output = render(src, ranges, out_dir / f"cut{ext}", info, wav_out=out_dir / "cut_audio.wav")
        out_dur = probe(output)["durationSec"]
    for p in (full_wav, hf_wav):
        p.unlink(missing_ok=True)
    data = {
        "source": {k: info.get(k) for k in ("path", "durationSec", "fps", "width", "height", "sampleRate")},
        "level": level,
        "transcriber": backend,
        "words": words or [],
        "cutRanges": ranges,
        "joinMetrics": result["joinMetrics"],
        "tailContactsFixed": result["tailContactsFixed"],
        "removedSpans": removed_spans(ranges),
        "markers": result["markers"],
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


def render_ranges(src: Path, ranges_path: Path, out_dir: Path) -> dict[str, Any]:
    """Re-render from an edited CutRange[] (handle trims, put-it-back toggles)."""
    out_dir.mkdir(parents=True, exist_ok=True)
    data = json.loads(ranges_path.read_text())
    ranges = data["cutRanges"] if isinstance(data, dict) else data
    words = data.get("words") if isinstance(data, dict) else None
    info = probe(src)
    ranges, dropped = drop_subframe_keeps(ranges, float(info.get("fps") or 0.0))
    ranges = finalize_ranges(ranges, words)
    progress(30, "Rendering single-pass cut")
    ext = ".mp4" if info["hasVideo"] else ".m4a"
    output = render(src, ranges, out_dir / f"cut{ext}", info, wav_out=out_dir / "cut_audio.wav")
    result = {"cutRanges": ranges, "removedSpans": removed_spans(ranges), "outputPath": str(output),
              "outputWavPath": str(out_dir / "cut_audio.wav"), "outputDurationSec": probe(output)["durationSec"],
              "droppedShortKeeps": dropped}
    write_json(out_dir / "cut_result.json", result)
    progress(100, "Render ready")
    return result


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
    r = sub.add_parser("render")
    r.add_argument("input")
    r.add_argument("--ranges", required=True)
    r.add_argument("--out", required=True)
    args = ap.parse_args()
    try:
        if args.cmd == "cut":
            markers = [m.strip() for m in args.markers.split(",") if m.strip()]
            emit(first_cut(Path(args.input), Path(args.out), args.level, markers, not args.no_render, args.line_offset))
        else:
            emit(render_ranges(Path(args.input), Path(args.ranges), Path(args.out)))
    except EngineError as exc:
        log(f"ERROR {exc}")
        sys.exit(1)


if __name__ == "__main__":
    main()
