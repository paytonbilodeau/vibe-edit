"""Even levels: ride each spoken phrase toward the same loudness.

A compressor reacts to peaks inside a word; this works a level up. It measures every phrase,
moves quiet and loud phrases toward the speaker's typical level (within limits), and places
every gain change in the pause between phrases, so no word is pumped mid-syllable.

usage:
  python3 -m engine.levels even INPUT --out OUT [--max-boost 6] [--max-cut 6] [--strength 0.8]
  python3 -m engine.levels measure INPUT

One JSON object on stdout; progress lines on stderr.
"""
from __future__ import annotations

import argparse
import math
import statistics
import tempfile
from array import array
from pathlib import Path
from typing import Any

from engine import sounddet
from engine.common import EngineError, audio_encoder_args, emit, extract_wav, ffmpeg, measure_loudness, probe, progress

PHRASE_GAP = 0.35      # sounds closer than this belong to one phrase
MIN_PHRASE = 0.30      # shorter sounds (clicks, breaths) are left alone
GAIN_RATE = 1000       # gain envelope samples per second
DEAD_BAND_DB = 0.75    # smaller corrections are not worth a change


def _phrases(dbs: list[float], win: float) -> tuple[list[dict[str, float]], float]:
    levels = sounddet.analyze_levels(dbs, win)
    line = levels["soundLineDbfs"]
    merged: list[list[float]] = []
    for s in levels["sounds"]:
        if merged and s["start"] - merged[-1][1] < PHRASE_GAP:
            merged[-1][1] = max(merged[-1][1], s["end"])
        else:
            merged.append([s["start"], s["end"]])
    out = []
    for s, e in merged:
        if e - s < MIN_PHRASE:
            continue
        seg = [v for v in dbs[int(s / win):int(e / win)] if v > line]
        if len(seg) < 10:
            continue
        power = sum(10 ** (v / 10) for v in seg) / len(seg)
        out.append({"start": round(s, 3), "end": round(e, 3), "levelDb": round(10 * math.log10(power), 2)})
    return out, line


# Phrases within this p10 to p90 range already sound even.
EVEN_RANGE_DB = 2.0


def _spread(values: list[float]) -> dict[str, float]:
    if len(values) < 2:
        return {"stdevDb": 0.0, "rangeP10P90Db": 0.0}
    v = sorted(values)
    p = lambda q: v[min(len(v) - 1, int(q * (len(v) - 1) + 0.5))]
    return {"stdevDb": round(statistics.pstdev(values), 2), "rangeP10P90Db": round(p(0.9) - p(0.1), 2)}


def plan_gains(phrases: list[dict[str, float]], max_boost: float, max_cut: float, strength: float
               ) -> tuple[list[dict[str, float]], float]:
    if not phrases:
        return [], 0.0
    weighted = sorted((p["levelDb"], p["end"] - p["start"]) for p in phrases)
    half, acc, ref = sum(d for _, d in weighted) / 2, 0.0, weighted[-1][0]
    for lvl, d in weighted:
        acc += d
        if acc >= half:
            ref = lvl
            break
    out = []
    for p in phrases:
        g = (ref - p["levelDb"]) * strength
        g = max(-max_cut, min(max_boost, g))
        if abs(g) < DEAD_BAND_DB:
            g = 0.0
        out.append({**p, "gainDb": round(g, 2)})
    return out, ref


def gain_envelope(plan: list[dict[str, float]], duration: float) -> array:
    """Linear gain per 1 ms. Each phrase holds its gain; changes ramp inside the pause before it."""
    n = int(duration * GAIN_RATE) + 1
    env = array("f", [1.0]) * n
    if not plan:
        return env
    gains = [10 ** (p["gainDb"] / 20) for p in plan]
    # hold each phrase's gain from the middle of the pause before it to the middle of the pause after
    bounds = [0.0]
    for a, b in zip(plan, plan[1:]):
        bounds.append((a["end"] + b["start"]) / 2)
    bounds.append(duration)
    for i, g in enumerate(gains):
        i0, i1 = int(bounds[i] * GAIN_RATE), min(n, int(bounds[i + 1] * GAIN_RATE))
        for k in range(i0, i1):
            env[k] = g
    # smooth each step over the pause it sits in (up to 120 ms, never into a word)
    for i in range(1, len(plan)):
        gap = plan[i]["start"] - plan[i - 1]["end"]
        ramp = max(0.01, min(0.12, gap * 0.8))
        c = bounds[i]
        k0, k1 = int((c - ramp / 2) * GAIN_RATE), int((c + ramp / 2) * GAIN_RATE)
        g0, g1 = gains[i - 1], gains[i]
        span = max(1, k1 - k0)
        for k in range(max(0, k0), min(n, k1)):
            x = (k - k0) / span
            env[k] = g0 + (g1 - g0) * (0.5 - 0.5 * math.cos(math.pi * x))
    return env


def measure(src: Path) -> dict[str, Any]:
    with tempfile.TemporaryDirectory(prefix="vibe-levels-") as tmpd:
        wav = extract_wav(src, Path(tmpd) / "a.wav")
        raw, sr = sounddet.read_wav_int16(wav)
        dbs = sounddet.window_db(raw, sr)
    phrases, _ = _phrases(dbs, sounddet.WINDOW_MS / 1000.0)
    spread = _spread([p["levelDb"] for p in phrases])
    # Only name quiet and loud phrases when the spread is worth fixing, so the summary and the list agree.
    even = spread["rangeP10P90Db"] < EVEN_RANGE_DB
    n = len(phrases)
    if not n:
        message = "No spoken phrases found."
    elif even:
        message = f"{n} phrase{'s' if n != 1 else ''}, already even ({spread['rangeP10P90Db']:.1f} dB apart)."
    else:
        message = (f"{n} phrases, {spread['rangeP10P90Db']:.1f} dB apart from quiet to loud. "
                   "Even levels before the master.")
    return {"phrases": n, **spread, "even": even, "message": message,
            "quietest": [] if even else sorted(phrases, key=lambda p: p["levelDb"])[:5],
            "loudest": [] if even else sorted(phrases, key=lambda p: -p["levelDb"])[:5]}


def even_levels(src: Path, out: Path, max_boost: float = 6.0, max_cut: float = 6.0, strength: float = 0.8
                ) -> dict[str, Any]:
    info = probe(src)
    if not info["hasAudio"]:
        raise EngineError("source has no audio stream")
    duration = float(info["durationSec"])
    progress(10, "Measuring phrases")
    with tempfile.TemporaryDirectory(prefix="vibe-levels-") as tmpd:
        tmp = Path(tmpd)
        wav = extract_wav(src, tmp / "a.wav")
        raw, sr = sounddet.read_wav_int16(wav)
        dbs = sounddet.window_db(raw, sr)
        phrases, _ = _phrases(dbs, sounddet.WINDOW_MS / 1000.0)
        plan, ref = plan_gains(phrases, max_boost, max_cut, strength)
        env = gain_envelope(plan, duration)
        gain_file = tmp / "gain.f32"
        gain_file.write_bytes(env.tobytes())
        progress(45, "Riding phrase levels")
        channels = int(info.get("channels") or 1)
        layout = "mono" if channels == 1 else "stereo"
        gain_chain = "aresample=48000,aformat=sample_fmts=flt:channel_layouts=mono"
        if layout == "stereo":
            gain_chain += ",pan=stereo|c0=c0|c1=c0"
        # The gains were measured on the picture's clock, so the sound is put on that clock before they are applied.
        graph = (f"[0:a:0]aresample=48000:async=1:min_hard_comp=0.01:first_pts=0,aformat=sample_fmts=flt:channel_layouts={layout}[s];"
                 f"[1:a]{gain_chain}[g];"
                 f"[s][g]amultiply,alimiter=limit=0.89:attack=5:release=60:level=disabled[aout]")
        out.parent.mkdir(parents=True, exist_ok=True)
        args = ["-i", str(src), "-f", "f32le", "-ar", str(GAIN_RATE), "-ac", "1", "-i", str(gain_file),
                "-filter_complex", graph]
        if info["hasVideo"] and out.suffix.lower() in (".mp4", ".mov", ".m4v"):
            args += ["-map", "0:v:0", "-map", "[aout]", "-c:v", "copy", *audio_encoder_args("320k"),
                     "-ar", "48000", "-shortest", "-movflags", "+faststart", str(out)]
        else:
            suffix = out.suffix.lower()
            codec = (["-c:a", "pcm_s24le"] if suffix in (".wav", ".aif", ".aiff")
                     else ["-c:a", "flac"] if suffix == ".flac" else audio_encoder_args("320k"))
            args += ["-map", "[aout]", *codec, "-ar", "48000", str(out)]
        ffmpeg(args)
    progress(85, "Checking result")
    after = measure(out)
    changed = [p for p in plan if p["gainDb"]]
    loud = measure_loudness(out)
    progress(100, "Levels evened")
    return {
        "outputPath": str(out),
        "phrases": len(plan),
        "phrasesChanged": len(changed),
        "referenceDb": round(ref, 2),
        "before": _spread([p["levelDb"] for p in plan]),
        "after": {k: after[k] for k in ("stdevDb", "rangeP10P90Db")},
        "largestMoves": sorted(changed, key=lambda p: -abs(p["gainDb"]))[:8],
        "integratedLufs": round(loud["integratedLufs"], 2),
        "truePeakDbtp": round(loud["truePeakDbtp"], 2),
        "note": "Gain changes sit in the pauses between phrases. The master sets the final loudness.",
    }


def main() -> None:
    from engine.common import install_cancel_handler
    install_cancel_handler()
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    e = sub.add_parser("even")
    e.add_argument("input")
    e.add_argument("--out", required=True)
    e.add_argument("--max-boost", type=float, default=6.0)
    e.add_argument("--max-cut", type=float, default=6.0)
    e.add_argument("--strength", type=float, default=0.8)
    m = sub.add_parser("measure")
    m.add_argument("input")
    args = ap.parse_args()
    if args.cmd == "even":
        emit(even_levels(Path(args.input), Path(args.out), args.max_boost, args.max_cut, args.strength))
    else:
        emit(measure(Path(args.input)))


if __name__ == "__main__":
    main()
