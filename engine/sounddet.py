"""Room-tone-adaptive sustained-sound detector.

Method (clean-room, MIT):
  1. Split mono audio into 5 ms windows and take each window's RMS level in dBFS.
  2. Room tone = the quietest fifth of nonzero windows. Its median and 99th percentile
     describe the noise floor of this recording, whatever the mic or room.
  3. Sound line = room-tone p99 + 16.3 dB (default). Windows above it are "sound".
     Footage with no pause takes its line from the speech level instead; digital
     silence has no sound at all (see sound_line).
  4. Sound runs separated by tiny gaps are merged, blips shorter than the minimum are
     dropped, and everything between sounds is reported as quiet runs.

Usage:  python3 -m engine.sounddet input.(wav|mp4) [--line-offset 16.3] [--json]
"""

from __future__ import annotations

import argparse
import math
import sys
import tempfile
import wave
from array import array
from pathlib import Path
from typing import Any, Sequence

try:  # optional speed-up, never required
    import numpy as _np  # type: ignore
except Exception:  # pragma: no cover - depends on environment
    _np = None

FLOOR_DB = -120.0
DEFAULT_LINE_OFFSET_DB = 16.3
WINDOW_MS = 5.0
PAUSE_RUN_SEC = 0.25                    # a real pause lasts at least this long
PAUSE_SPREAD_DB = 8.0                   # and stays this steady (5th to 95th percentile)
NO_PAUSE_LINE_BELOW_SPEECH_DB = 30.0    # sound line for footage without pauses, under the speech level
SILENCE_DBFS = -90.0                    # a clip whose loudest window is under this holds no signal
LOWEST_LINE_DBFS = -70.0                # the no-pause line never drops below this


WINDOWS_PER_BLOCK = 1024


def _sample_rate(wf: wave.Wave_read) -> int:
    if wf.getsampwidth() != 2:
        raise ValueError("sounddet expects 16-bit PCM WAV")
    if wf.getnchannels() != 1:
        raise ValueError("sounddet expects mono WAV")
    return wf.getframerate()


def read_wav_int16(path: str | Path) -> tuple[bytes, int]:
    with wave.open(str(path), "rb") as wf:
        sr = _sample_rate(wf)
        return wf.readframes(wf.getnframes()), sr


def wav_levels(path: str | Path, win_ms: float = WINDOW_MS, *, measure_peak: bool = False
               ) -> tuple[list[float], int, int]:
    """Read whole windows in bounded blocks. Only the compact RMS envelope survives."""
    levels = []
    peak = 0
    with wave.open(str(path), "rb") as wf:
        sr = _sample_rate(wf)
        block = max(1, round(sr * win_ms / 1000)) * WINDOWS_PER_BLOCK
        while raw := wf.readframes(block):
            levels.extend(window_db(raw, sr, win_ms))
            if measure_peak:
                if _np is not None:
                    samples = _np.frombuffer(raw, dtype="<i2")
                    peak = max(peak, int(samples.max()), -int(samples.min()))
                else:
                    samples = array("h", raw)
                    if sys.byteorder == "big":
                        samples.byteswap()
                    peak = max(peak, max(samples), -min(samples))
    return levels, sr, peak


def window_db(raw: bytes, sr: int, win_ms: float = WINDOW_MS, use_numpy: bool | None = None) -> list[float]:
    """RMS level per window in dBFS (full scale sine = -3 dBFS)."""
    win = max(1, int(round(sr * win_ms / 1000.0)))
    if use_numpy is None:
        use_numpy = _np is not None
    if use_numpy and _np is not None:
        samples = _np.frombuffer(raw, dtype="<i2")
        block = win * WINDOWS_PER_BLOCK
        out = []
        for i in range(0, len(samples) - win + 1, block):
            n = min(block, len(samples) - i) // win
            frames = samples[i:i + n * win].reshape(n, win).astype(_np.float64)
            _np.square(frames, out=frames)
            power = frames.mean(axis=1) / (32768.0 ** 2)
            out.extend((10 * _np.log10(_np.maximum(power, 1e-12))).tolist())
        return out
    samples = array("h")
    samples.frombytes(raw)
    if sys.byteorder == "big":
        samples.byteswap()
    out: list[float] = []
    scale = 1.0 / (32768.0 * 32768.0 * win)
    for i in range(0, len(samples) - win + 1, win):
        acc = 0
        for s in samples[i:i + win]:
            acc += s * s
        ms = acc * scale
        out.append(10.0 * math.log10(ms) if ms > 1e-12 else FLOOR_DB)
    return out


def percentile(values: Sequence[float], pct: float) -> float:
    if not values:
        return FLOOR_DB
    ordered = sorted(values)
    k = (len(ordered) - 1) * pct / 100.0
    lo, hi = math.floor(k), math.ceil(k)
    if lo == hi:
        return ordered[int(k)]
    return ordered[lo] + (ordered[hi] - ordered[lo]) * (k - lo)


def room_tone(dbs: Sequence[float], win_sec: float = WINDOW_MS / 1000) -> tuple[float, float]:
    """Measure the quietest fifth of nonzero windows, excluding digital padding."""
    ordered = sorted(v for v in dbs if v > FLOOR_DB)
    if not ordered:
        return FLOOR_DB, FLOOR_DB
    quiet = ordered[:max(1, len(ordered) // 5)]
    p99 = percentile(quiet, 99)
    # Gated speech may have only digital pauses. Do not use the voice itself
    # as room tone. A quiet floor at or below -45 dBFS is plausible room noise.
    if len(ordered) < len(dbs) and p99 > -45.0 and has_pause(dbs, FLOOR_DB, win_sec):
        if ordered[-1] <= p99 + DEFAULT_LINE_OFFSET_DB or not has_pause(dbs, p99 + 3, win_sec, exclude_zeros=True):
            return FLOOR_DB, FLOOR_DB
    return percentile(quiet, 50), p99


def find_sounds(dbs: Sequence[float], line: float, win_sec: float, *, merge_gap_sec: float = 0.06,
                min_sound_sec: float = 0.03) -> list[dict[str, float]]:
    runs: list[list[int]] = []
    start = None
    for i, v in enumerate(dbs):
        if v >= line and start is None:
            start = i
        elif v < line and start is not None:
            runs.append([start, i])
            start = None
    if start is not None:
        runs.append([start, len(dbs)])
    merged: list[list[int]] = []
    gap = int(round(merge_gap_sec / win_sec))
    for r in runs:
        if merged and r[0] - merged[-1][1] <= gap:
            merged[-1][1] = r[1]
        else:
            merged.append(r)
    out = []
    for a, b in merged:
        if (b - a) * win_sec < min_sound_sec:
            continue
        seg = dbs[a:b]
        energy = sum(10 ** (v / 10.0) for v in seg) / len(seg)
        out.append({"start": round(a * win_sec, 4), "end": round(b * win_sec, 4),
                    "peakDbfs": round(max(seg), 2), "meanDbfs": round(10 * math.log10(max(energy, 1e-12)), 2)})
    return out


def quiet_runs(sounds: list[dict[str, float]], duration: float) -> list[dict[str, float]]:
    runs, cursor = [], 0.0
    for s in sounds:
        if s["start"] > cursor:
            runs.append({"start": round(cursor, 4), "end": s["start"], "duration": round(s["start"] - cursor, 4)})
        cursor = max(cursor, s["end"])
    if duration > cursor:
        runs.append({"start": round(cursor, 4), "end": round(duration, 4), "duration": round(duration - cursor, 4)})
    return runs


def level_between(dbs: Sequence[float], win_sec: float, t0: float, t1: float, how: str = "max") -> float:
    a = max(0, int(t0 / win_sec))
    b = min(len(dbs), max(a + 1, int(math.ceil(t1 / win_sec))))
    seg = dbs[a:b]
    if not seg:
        return FLOOR_DB
    if how == "max":
        return max(seg)
    energy = sum(10 ** (v / 10.0) for v in seg) / len(seg)
    return 10 * math.log10(max(energy, 1e-12))


def has_pause(dbs: Sequence[float], level: float, win_sec: float, run_sec: float = PAUSE_RUN_SEC,
              *, exclude_zeros: bool = False) -> bool:
    """True when the level stays at or under `level`, and steady like room tone, for `run_sec` somewhere.

    Speech, even soft speech, rises and falls by more than PAUSE_SPREAD_DB from syllable to syllable;
    room tone does not.
    """
    need = max(2, int(round(run_sec / win_sec)))
    start = 0
    for i, v in enumerate(list(dbs) + [math.inf]):
        if v <= level and (not exclude_zeros or v > FLOOR_DB):
            continue
        for j in range(start, i - need + 1, need // 2):
            block = sorted(dbs[j:j + need])
            if block[int(0.95 * (need - 1))] - block[int(0.05 * (need - 1))] <= PAUSE_SPREAD_DB:
                return True
        start = i + 1
    return False


def sound_line(dbs: Sequence[float], win_sec: float,
               line_offset_db: float = DEFAULT_LINE_OFFSET_DB) -> dict[str, Any]:
    """The one calibrated sound line every detector uses: cuts, captions and joins.

    Room tone p99 plus the offset. Footage with no real pause (an already tight cut) has no room
    tone to measure: its quietest windows are the dips between syllables. Then the line comes from
    the speech level instead, so softer phrases still count as sound. Digital silence has no signal
    to calibrate against, so nothing in it is sound. The line is never lowered below
    LOWEST_LINE_DBFS, so a short clip of faint noise is not read as speech.
    """
    median, p99 = room_tone(dbs, win_sec)
    line = p99 + line_offset_db
    silent = not dbs or max(dbs) <= SILENCE_DBFS
    short = len(dbs) < max(2, int(round(PAUSE_RUN_SEC / win_sec)))
    no_pauses = not silent and not has_pause(dbs, p99 + 3.0, win_sec)
    if no_pauses:
        line = min(line, max(percentile(dbs, 85) - NO_PAUSE_LINE_BELOW_SPEECH_DB, LOWEST_LINE_DBFS))
    return {"line": line, "roomMedian": median, "roomP99": p99, "noPauses": no_pauses,
            "digitalSilence": bool(dbs) and silent, "shorterThanPause": short}


def analyze_levels(dbs: list[float], win_sec: float, line_offset_db: float = DEFAULT_LINE_OFFSET_DB,
                   **kw: Any) -> dict[str, Any]:
    cal = sound_line(dbs, win_sec, line_offset_db)
    median, p99, line, no_pauses = cal["roomMedian"], cal["roomP99"], cal["line"], cal["noPauses"]
    duration = len(dbs) * win_sec
    sounds = [] if cal["digitalSilence"] else find_sounds(dbs, line, win_sec, **kw)
    return {
        "windowSec": win_sec,
        "durationSec": round(duration, 4),
        "roomToneMedianDbfs": round(median, 2),
        "roomToneP99Dbfs": round(p99, 2),
        "soundLineDbfs": round(line, 2),
        "noPauses": no_pauses,
        "digitalSilence": cal["digitalSilence"],
        "shorterThanPause": cal["shorterThanPause"],
        "sounds": sounds,
        "onsets": [s["start"] for s in sounds],
        "ends": [s["end"] for s in sounds],
        "quietRuns": quiet_runs(sounds, duration),
    }


def detect_wav(path: str | Path, line_offset_db: float = DEFAULT_LINE_OFFSET_DB, win_ms: float = WINDOW_MS,
               **kw: Any) -> tuple[dict[str, Any], list[float]]:
    dbs, sr, _ = wav_levels(path, win_ms)
    result = analyze_levels(dbs, win_ms / 1000.0, line_offset_db, **kw)
    result["sampleRate"] = sr
    return result, dbs


def detect(path: str | Path, line_offset_db: float = DEFAULT_LINE_OFFSET_DB, **kw: Any) -> dict[str, Any]:
    """Accepts WAV directly, or any media file (decoded to a temporary 24 kHz mono WAV)."""
    path = Path(path)
    try:
        return detect_wav(path, line_offset_db, **kw)[0]
    except (wave.Error, ValueError, EOFError):
        from engine.common import extract_wav
        with tempfile.TemporaryDirectory() as tmp:
            wav = extract_wav(path, Path(tmp) / "a.wav", 24000)
            return detect_wav(wav, line_offset_db, **kw)[0]


def main() -> None:
    from engine.common import install_cancel_handler
    install_cancel_handler()
    from engine.common import emit
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("input")
    ap.add_argument("--line-offset", type=float, default=DEFAULT_LINE_OFFSET_DB)
    ap.add_argument("--json", action="store_true", help="(default) print JSON")
    args = ap.parse_args()
    emit(detect(args.input, args.line_offset))


if __name__ == "__main__":
    main()
