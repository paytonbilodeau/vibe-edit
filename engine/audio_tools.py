"""Audio intelligence tools: cross-correlation audio sync, speech-driven music ducking,
music beat/tempo detection, mix loudness moment audit, and short audition clip extraction.

Usage
  python3 -m engine.audio_tools sync REF SECONDARY
  python3 -m engine.audio_tools duck SPEECH MUSIC --out OUT.mp4 [--depth -18] [--music-gain -14]
  python3 -m engine.audio_tools beats MUSIC
  python3 -m engine.audio_tools loudness INPUT
  python3 -m engine.audio_tools clip INPUT --start 1.5 --end 4.5 --out clip.wav
"""

from __future__ import annotations

import argparse
import json
import math
import sys
import tempfile
from array import array
from pathlib import Path
from typing import Any

from engine import sounddet
from engine.common import (EngineError, audio_encoder_args, emit, extract_wav, ffmpeg, log,
                           measure_loudness, probe, progress)

SYNC_RATE = 50  # 20 ms envelope buckets


def _envelope(src: Path, rate: int = SYNC_RATE) -> list[float]:
    """Normalized RMS amplitude envelope at `rate` buckets per second."""
    with tempfile.TemporaryDirectory(prefix="vibe-env-") as tmpd:
        wav = extract_wav(src, Path(tmpd) / "env.wav", 8000)
        raw, sr = sounddet.read_wav_int16(wav)
    samples = array("h")
    samples.frombytes(raw)
    step = max(1, sr // rate)
    out = []
    scale = 1.0 / (32768.0 * 32768.0 * step)
    for i in range(0, len(samples) - step + 1, step):
        acc = 0
        for s in samples[i:i + step]:
            acc += s * s
        out.append(math.sqrt(acc * scale))
    return out


def _ncc_locate(window: list[float], target: list[float]) -> tuple[int, float] | None:
    """Find the single sharpest normalized cross-correlation peak of `window` inside `target`."""
    w = len(window)
    n = len(target) - w + 1
    if w < 15 or n <= 0:
        return None
    w_mean = sum(window) / w
    w_cent = [x - w_mean for x in window]
    w_energy = sum(x * x for x in w_cent)
    if w_energy < 1e-9:
        return None
    best_i, best_score, runner_up = -1, -1.0, -1.0
    # Rolling mean and energy on target
    s_sum = sum(target[:w])
    s_sq = sum(x * x for x in target[:w])
    scores = [0.0] * n
    for i in range(n):
        var = s_sq - (s_sum * s_sum) / w
        if var > 1e-9:
            dot = sum(w_cent[j] * target[i + j] for j in range(w))
            sc = dot / math.sqrt(var * w_energy)
            scores[i] = sc
            if sc > best_score:
                best_score = sc
                best_i = i
        if i + w < len(target):
            prev_v, next_v = target[i], target[i + w]
            s_sum += next_v - prev_v
            s_sq += next_v * next_v - prev_v * prev_v
    if best_i < 0 or best_score < 0.70:
        return None
    for i, sc in enumerate(scores):
        if abs(i - best_i) > 2 and sc > runner_up:
            runner_up = sc
    if best_score - runner_up < 0.06:
        return None
    return best_i, round(best_score, 4)


def sync_audio(reference: Path, secondary: Path) -> dict[str, Any]:
    """Align a secondary recording (camera, mic, or screen) to a reference by audio cross-correlation."""
    ref_env = _envelope(reference, SYNC_RATE)
    sec_env = _envelope(secondary, SYNC_RATE)
    min_len = min(len(ref_env), len(sec_env))
    width = min(150, max(20, min_len // 3))
    if min_len < 30:
        raise EngineError("recordings are too short to audio-sync (need at least 0.6 s)")

    # Sample up to 7 active landmarks across secondary and locate them in reference
    stride = max(width, max(1, (len(sec_env) - width) // 6))
    points: list[dict[str, float]] = []
    for start in range(0, len(sec_env) - width + 1, stride):
        win = sec_env[start:start + width]
        hit = _ncc_locate(win, ref_env)
        if hit is not None:
            ref_idx, conf = hit
            offset_sec = (ref_idx - start) / float(SYNC_RATE)
            points.append({"atSec": round(start / float(SYNC_RATE), 3), "offsetSec": round(offset_sec, 3), "confidence": conf})

    if not points:
        return {"synced": False, "reason": "no matching audio landmarks found", "points": []}

    offsets = sorted(p["offsetSec"] for p in points)
    median_off = offsets[len(offsets) // 2]
    inliers = [p for p in points if abs(p["offsetSec"] - median_off) <= 0.12]
    drift_ms_per_min = 0.0
    fit_kind = "constant"
    if len(points) >= 3:
        spread = offsets[-1] - offsets[0]
        if spread > 0.06:
            # Linear regression for clock drift
            xs = [p["atSec"] for p in points]
            ys = [p["offsetSec"] for p in points]
            mx, my = sum(xs) / len(xs), sum(ys) / len(ys)
            denom = sum((x - mx) ** 2 for x in xs)
            slope = sum((x - mx) * (y - my) for x, y in zip(xs, ys)) / denom if denom > 1e-6 else 0.0
            drift_ms_per_min = round(slope * 60_000.0, 2)
            fit_kind = "drift" if abs(drift_ms_per_min) >= 15.0 else "constant"

    return {
        "synced": len(inliers) >= 1,
        "offsetSec": round(median_off, 3),
        "resolutionSec": round(1.0 / SYNC_RATE, 3),
        "matchedWindows": len(inliers),
        "fit": fit_kind,
        "driftMsPerMinute": drift_ms_per_min,
        "points": points,
    }


def _speech_runs(speech_src: Path, min_gap: float = 2.0, words: list[dict[str, Any]] | None = None) -> list[tuple[float, float]]:
    if words:
        raw = [(float(w["start"]), float(w["end"])) for w in words if float(w["end"]) > float(w["start"])]
    else:
        det = sounddet.detect(speech_src)
        raw = [(float(s["start"]), float(s["end"])) for s in det.get("sounds", [])]
    merged: list[list[float]] = []
    for s, e in sorted(raw):
        if merged and s - merged[-1][1] < min_gap:
            merged[-1][1] = max(merged[-1][1], e)
        else:
            merged.append([s, e])
    return [(round(s, 3), round(e, 3)) for s, e in merged]


def duck_music(speech_src: Path, music_src: Path, out: Path, *, depth_db: float = -18.0,
               fade_down: float = 0.3, fade_up: float = 0.8, min_gap: float = 2.0,
               music_gain_db: float = -14.0, words: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    """Mix background music under speech with automatic speech-timed envelope ducking."""
    s_info = probe(speech_src)
    if not s_info["hasAudio"]:
        raise EngineError("speech source has no audio stream")
    runs = _speech_runs(speech_src, min_gap=min_gap, words=words)
    dur = float(s_info["durationSec"])
    depth_lin = 10.0 ** (depth_db / 20.0)
    base_lin = 10.0 ** (music_gain_db / 20.0)
    # Build piecewise volume expression for music track (1.0 in gaps, depth_lin under speech with smooth ramps)
    if runs:
        # Combine duck factor across runs: take min (deepest duck) via product of per-run envelopes
        factors = []
        for s, e in runs[:80]:  # bound filter expression size for very long videos
            t_dn0 = max(0.0, s - fade_down)
            t_dn1 = max(t_dn0 + 0.01, s)
            t_up0 = e
            t_up1 = e + max(0.01, fade_up)
            # 1 -> depth_lin on [t_dn0, t_dn1], hold depth_lin on [t_dn1, t_up0], depth_lin -> 1 on [t_up0, t_up1]
            expr = (
                f"if(between(t,{t_dn0:.3f},{t_dn1:.3f}),"
                f"1-{(1.0 - depth_lin):.4f}*((t-{t_dn0:.3f})/{(t_dn1 - t_dn0):.3f}),"
                f"if(between(t,{t_dn1:.3f},{t_up0:.3f}),{depth_lin:.4f},"
                f"if(between(t,{t_up0:.3f},{t_up1:.3f}),"
                f"{depth_lin:.4f}+{(1.0 - depth_lin):.4f}*((t-{t_up0:.3f})/{(t_up1 - t_up0):.3f}),1)))"
            )
            factors.append(expr)
        vol_expr = f"{base_lin:.4f}*" + "*".join(factors)
    else:
        vol_expr = f"{base_lin:.4f}"

    out.parent.mkdir(parents=True, exist_ok=True)
    graph = (
        f"[0:a:0]aresample=48000:async=1:min_hard_comp=0.01:first_pts=0,aformat=channel_layouts=stereo[sp];"
        f"[1:a:0]aloop=loop=-1:size=2e+09,atrim=0:{dur:.3f},aresample=48000,aformat=channel_layouts=stereo,"
        f"volume='{vol_expr}':eval=frame[mu];"
        f"[sp][mu]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,"
        f"alimiter=limit=-1.5dB:attack=5:release=50:level=disabled:latency=true[aout]"
    )
    args = ["-i", str(speech_src), "-i", str(music_src), "-filter_complex", graph]
    if s_info["hasVideo"] and out.suffix.lower() in (".mp4", ".mov", ".m4v"):
        args += ["-map", "0:v:0", "-map", "[aout]", "-c:v", "copy", *audio_encoder_args("320k"),
                 "-ar", "48000", "-shortest", "-movflags", "+faststart", str(out)]
    else:
        args += ["-map", "[aout]", *audio_encoder_args("320k"), "-ar", "48000", str(out)]
    progress(40, "Ducking music under speech")
    ffmpeg(args)
    m = measure_loudness(out)
    progress(100, "Music mix ready")
    return {
        "outputPath": str(out),
        "dips": [{"start": s, "end": e} for s, e in runs],
        "depthDb": depth_db,
        "musicGainDb": music_gain_db,
        "integratedLufs": round(m["integratedLufs"], 2),
        "truePeakDbtp": round(m["truePeakDbtp"], 2),
    }


def detect_beats(audio_src: Path, min_bpm: float = 70.0, max_bpm: float = 175.0) -> dict[str, Any]:
    """Detect musical onset beats, estimated BPM, and per-second energy curve."""
    env = _envelope(audio_src, rate=100)  # 10 ms hop
    if len(env) < 50:
        raise EngineError("audio is too short for beat detection")
    hop = 0.01
    # Positive half-wave rectified energy flux
    flux = [0.0] + [max(0.0, env[i] - env[i - 1]) for i in range(1, len(env))]
    # Adaptive local mean over 0.5 s window
    rad = 25
    peaks: list[tuple[int, float]] = []
    mean_flux = sum(flux) / len(flux)
    for i in range(2, len(flux) - 2):
        lo, hi = max(0, i - rad), min(len(flux), i + rad + 1)
        local_avg = sum(flux[lo:hi]) / (hi - lo)
        if (flux[i] > flux[i - 1] and flux[i] >= flux[i + 1]
                and flux[i] > max(local_avg * 1.45, mean_flux * 1.35)):
            if not peaks or (i - peaks[-1][0]) * hop >= 0.24:
                peaks.append((i, flux[i]))

    # Estimate BPM via autocorrelation of onset flux over [min_bpm, max_bpm]
    min_lag = max(1, int(round((60.0 / max_bpm) / hop)))
    max_lag = min(len(flux) // 2, int(round((60.0 / min_bpm) / hop)))
    best_lag, best_corr = min_lag, -1.0
    for lag in range(min_lag, max(min_lag + 1, max_lag + 1)):
        corr = sum(flux[i] * flux[i + lag] for i in range(0, len(flux) - lag, 2))
        if corr > best_corr:
            best_corr = corr
            best_lag = lag
    bpm = round(60.0 / (best_lag * hop), 1) if best_lag > 0 else 120.0

    # Per-second normalized energy curve
    sec_buckets = []
    peak_env = max(env) or 1e-6
    for sec in range(0, len(env) // 100):
        chunk = env[sec * 100:(sec + 1) * 100]
        sec_buckets.append({"sec": sec, "energy": round((sum(chunk) / len(chunk)) / peak_env, 3)})

    beats = [round(idx * hop, 3) for idx, _ in peaks]
    downbeats = beats[::4]
    return {
        "bpm": bpm,
        "beatCount": len(beats),
        "beats": beats[:400],
        "downbeats": downbeats[:100],
        "energyCurve": sec_buckets[:600],
    }


def analyze_loudness(src: Path) -> dict[str, Any]:
    """Detailed mix loudness report: integrated LUFS, true peak, LRA, room tone, SNR, and loudest moment."""
    info = probe(src)
    if not info["hasAudio"]:
        raise EngineError("source has no audio stream")
    m = measure_loudness(src)
    with tempfile.TemporaryDirectory(prefix="vibe-loud-") as tmpd:
        wav = extract_wav(src, Path(tmpd) / "a.wav", 24000)
        det, dbs = sounddet.detect_wav(wav)
    # 1-second sliding loudness buckets to find loudest & quietest active moments
    win_per_sec = int(round(1.0 / det["windowSec"]))
    timeline = []
    loudest = {"timeSec": 0.0, "dbfs": sounddet.FLOOR_DB}
    quietest_speech = {"timeSec": 0.0, "dbfs": 0.0}
    line = det["soundLineDbfs"]
    for s_idx in range(0, len(dbs), win_per_sec):
        chunk = dbs[s_idx:s_idx + win_per_sec]
        if not chunk:
            continue
        energy = sum(10.0 ** (v / 10.0) for v in chunk) / len(chunk)
        sec_db = round(10.0 * math.log10(max(energy, 1e-12)), 2)
        t_sec = round(s_idx * det["windowSec"], 2)
        timeline.append({"sec": t_sec, "dbfs": sec_db})
        if sec_db > loudest["dbfs"]:
            loudest = {"timeSec": t_sec, "dbfs": sec_db}
        if sec_db >= line and sec_db < quietest_speech["dbfs"]:
            quietest_speech = {"timeSec": t_sec, "dbfs": sec_db}
    if quietest_speech["dbfs"] == 0.0:
        quietest_speech = loudest
    room_db = float(det["roomToneMedianDbfs"])
    return {
        "source": str(src),
        "durationSec": round(float(info["durationSec"]), 3),
        "integratedLufs": round(m["integratedLufs"], 2),
        "truePeakDbtp": round(m["truePeakDbtp"], 2),
        "lra": round(m["lra"], 2),
        "roomToneDbfs": round(room_db, 2),
        "snrDb": round(m["integratedLufs"] - room_db, 2),
        "loudestMoment": loudest,
        "quietestSpeech": quietest_speech,
        "timeline": timeline[:300],
    }


def extract_audio_clip(src: Path, start_sec: float, end_sec: float, out: Path) -> dict[str, Any]:
    """Extract a short audition WAV/MP3 clip around a moment or cut join."""
    if end_sec <= start_sec:
        raise EngineError("end must be after start")
    out.parent.mkdir(parents=True, exist_ok=True)
    dur = end_sec - start_sec
    codec = ["-c:a", "pcm_s16le", "-ar", "48000", "-ac", "1"] if out.suffix.lower() == ".wav" else audio_encoder_args("192k")
    ffmpeg(["-ss", f"{max(0.0, start_sec):.3f}", "-t", f"{dur:.3f}", "-i", str(src), "-vn", *codec, str(out)])
    return {"outputPath": str(out), "startSec": round(start_sec, 3), "endSec": round(end_sec, 3),
            "durationSec": round(dur, 3)}


def main() -> None:
    from engine.common import install_cancel_handler
    install_cancel_handler()
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("sync")
    s.add_argument("reference")
    s.add_argument("secondary")

    d = sub.add_parser("duck")
    d.add_argument("speech")
    d.add_argument("music")
    d.add_argument("--out", required=True)
    d.add_argument("--depth", type=float, default=-18.0)
    d.add_argument("--fade-down", type=float, default=0.3)
    d.add_argument("--fade-up", type=float, default=0.8)
    d.add_argument("--min-gap", type=float, default=2.0)
    d.add_argument("--music-gain", type=float, default=-14.0)
    d.add_argument("--words", help="Optional JSON file with word timings")

    b = sub.add_parser("beats")
    b.add_argument("audio")
    b.add_argument("--min-bpm", type=float, default=70.0)
    b.add_argument("--max-bpm", type=float, default=175.0)

    l = sub.add_parser("loudness")
    l.add_argument("input")

    c = sub.add_parser("clip")
    c.add_argument("input")
    c.add_argument("--start", type=float, required=True)
    c.add_argument("--end", type=float, required=True)
    c.add_argument("--out", required=True)

    args = ap.parse_args()
    try:
        if args.cmd == "sync":
            emit(sync_audio(Path(args.reference), Path(args.secondary)))
        elif args.cmd == "duck":
            words = json.loads(Path(args.words).read_text()) if args.words else None
            if isinstance(words, dict):
                words = words.get("words")
            emit(duck_music(Path(args.speech), Path(args.music), Path(args.out), depth_db=args.depth,
                            fade_down=args.fade_down, fade_up=args.fade_up, min_gap=args.min_gap,
                            music_gain_db=args.music_gain, words=words))
        elif args.cmd == "beats":
            emit(detect_beats(Path(args.audio), args.min_bpm, args.max_bpm))
        elif args.cmd == "loudness":
            emit(analyze_loudness(Path(args.input)))
        else:
            emit(extract_audio_clip(Path(args.input), args.start, args.end, Path(args.out)))
    except EngineError as exc:
        log(f"ERROR {exc}")
        sys.exit(1)


if __name__ == "__main__":
    main()
