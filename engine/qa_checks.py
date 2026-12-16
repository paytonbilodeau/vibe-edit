"""Deterministic delivery QA. Every check is a measurement, never a judgement call.

  flash frames   black or white runs shorter than 0.5 s (blackdetect, and blackdetect on negated video)
  short shots    scene changes closer than 0.5 s apart
  A/V sync       stream start offset and duration mismatch, in frames
  loudness       encoded integrated LUFS within +/-1 LU of target and true peak <= -1 dBTP
  safe zone      for 9:16, text boxes from a layout file must avoid the platform UI margins
  first frame    the first frame must not be a uniform (blank) picture
  never blank    the picture is not one flat colour for its whole length, a plate with alpha is not
                 fully transparent, and the audio is not silent when sound is expected; with --source,
                 a blank output only fails when the source was not blank too

Usage:  python3 -m engine.qa_checks INPUT [--layout layout.json] [--target -16] [--mic shotgun] [--source SRC]
Layout: {"boxes": [{"id": "title", "x": 0.1, "y": 0.2, "w": 0.8, "h": 0.1}]}  (normalized 0-1)
"""

from __future__ import annotations

import argparse
import json
import math
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from engine.common import EngineError, emit, ffmpeg, measure_loudness, probe

MIN_SHOT_SEC = 0.5
SCENE_THRESHOLD = 0.35
# 9:16 safe zones from the measured platform controls, as rows of (top, bottom, left, right) in
# fractions of the frame. Zones are symmetric so centered text stays centered. "all" covers one
# file posted to every vertical app and is the default.
SAFE_ZONE_ROWS: dict[str, list[tuple[float, float, float, float]]] = {
    "all": [(0.1354, 0.3651, 0.0991, 0.9009), (0.3651, 0.4313, 0.1769, 0.8231), (0.4313, 0.7359, 0.1981, 0.8019)],
    "reels": [(0.115, 0.435, 0.098, 0.902), (0.435, 0.736, 0.197, 0.803)],
    "tiktok": [(0.135, 0.370, 0.055, 0.945), (0.370, 0.857, 0.177, 0.823)],
    "shorts": [(0.126, 0.541, 0.055, 0.945), (0.541, 0.898, 0.165, 0.835)],
}
# Ink may pass the left edge (no control sits there) by this much of a 1080-wide frame.
SAFE_ZONE_TOLERANCE_PX = 40
# Kept for older callers: the single rectangle of the default zone's caption lane.
SAFE_ZONE_916 = {"top": 0.135, "bottom": 0.264, "left": 0.198, "right": 0.198}

_BLACK = re.compile(r"black_start:([\d.]+)\s+black_end:([\d.]+)\s+black_duration:([\d.]+)")
_PTS = re.compile(r"pts_time:([\d.]+)")


def _black_runs(path: Path, negate: bool) -> list[tuple[float, float, float]]:
    vf = ("negate," if negate else "") + "scale=320:-2,blackdetect=d=0:pic_th=0.98:pix_th=0.10"
    proc = ffmpeg(["-i", str(path), "-vf", vf, "-an", "-f", "null", "-"])
    return [(float(a), float(b), float(c)) for a, b, c in _BLACK.findall(proc.stderr or "")]


def scene_cuts(path: Path, threshold: float = SCENE_THRESHOLD) -> list[float]:
    proc = ffmpeg(["-i", str(path), "-vf", f"scale=320:-2,select='gt(scene,{threshold})',metadata=print:file=-",
                   "-an", "-f", "null", "-"])
    return sorted({round(float(t), 3) for t in _PTS.findall(proc.stdout or "")})


def flash_frames(path: Path, duration: float) -> list[dict[str, Any]]:
    flags: list[dict[str, Any]] = []
    for negate, kind in ((False, "black"), (True, "white")):
        for start, end, dur in _black_runs(path, negate):
            at_edge = start <= 0.001 or end >= duration - 0.05
            if dur < MIN_SHOT_SEC and not at_edge:
                flags.append({"timestampSec": round(start, 3), "durationSec": round(dur, 3),
                              "reason": f"{kind} flash frame"})
    cuts = scene_cuts(path)
    bounds = [0.0, *cuts, duration]
    for a, b in zip(bounds, bounds[1:]):
        if 0.0 < b - a < MIN_SHOT_SEC and a > 0.0:
            flags.append({"timestampSec": round(a, 3), "durationSec": round(b - a, 3), "reason": "shot under 0.5 s"})
    return sorted(flags, key=lambda f: f["timestampSec"])


def av_drift_frames(info: dict[str, Any]) -> float:
    if not (info["hasVideo"] and info["hasAudio"]):
        return 0.0
    fps = info.get("fps") or 30.0
    start = abs(info.get("audioStart", 0.0) - info.get("videoStart", 0.0))
    # AAC priming/padding can add up to one 1024-sample frame; that is not drift
    tail = max(0.0, abs(info.get("audioDuration", 0.0) - info.get("videoDuration", 0.0)) - 1024 / 48000)
    return round(max(start, tail) * fps, 2)


def safe_zone_violations(boxes: list[dict[str, Any]], width: int, height: int, platform: str = "all") -> list[str]:
    """Boxes (normalized x, y, w, h) that reach a platform control in a 9:16 frame."""
    if not width or not height or abs(width / height - 9 / 16) > 0.02:
        return []
    rows = SAFE_ZONE_ROWS.get(platform) or SAFE_ZONE_ROWS["all"]
    top, bottom = rows[0][0], rows[-1][1]
    tol = SAFE_ZONE_TOLERANCE_PX / 1080.0
    out = []
    for b in boxes:
        x, y, w, h = (float(b[k]) for k in ("x", "y", "w", "h"))
        sides = []
        if y < top - 1e-4:
            sides.append("top")
        if y + h > bottom + 1e-4:
            sides.append("bottom")
        for r0, r1, left, right in rows:
            if y + h <= r0 or y >= r1:
                continue
            if x < left - tol - 1e-4 and "left" not in sides:
                sides.append("left")
            if x + w > right + 1e-4 and "right" not in sides:
                sides.append("right")
        if sides:
            when = f" at {float(b['startSec']):.2f} s" if b.get("startSec") is not None else ""
            out.append(f"{b.get('id', 'box')}{when}: outside the 9:16 safe zone ({', '.join(sides)})")
    return out


def first_frame_blank(path: Path) -> str | None:
    proc = ffmpeg(["-i", str(path), "-vf", "signalstats,metadata=print:file=-", "-frames:v", "1", "-an", "-f", "null", "-"])
    text = proc.stdout or ""
    ymin = re.search(r"YMIN=([\d.]+)", text)
    ymax = re.search(r"YMAX=([\d.]+)", text)
    if not (ymin and ymax):
        return f"{path.name}: first frame could not be read"
    lo, hi = float(ymin.group(1)), float(ymax.group(1))
    return f"{path.name}: first frame is blank (luma {lo:.0f}-{hi:.0f})" if hi - lo < 8 else None


_STAT = re.compile(r"lavfi\.signalstats\.(YMIN|YMAX|YAVG|UAVG|VAVG)=([\d.]+)")
SILENT_DB = -70.0


def _frame_stats(path: Path, alpha: bool = False) -> list[dict[str, float]]:
    """Per-sample luma and chroma stats (about 2 samples a second), or alpha stats when alpha is True."""
    dur = probe(path)["durationSec"]
    rate = 2 if dur <= 120 else max(0.05, 240 / dur)
    # Decode every frame of short clips. Longer clips always include the first frame.
    sample = "" if dur <= 2 else f"select='isnan(prev_selected_t)+gte(t-prev_selected_t,{1 / rate:.6f})',"
    chain = sample + "scale=96:-2"
    chain += ",format=yuva444p,alphaextract,format=gray,signalstats" if alpha else ",format=yuv444p,signalstats"
    proc = ffmpeg(["-i", str(path), "-vf", f"{chain},metadata=print:file=-", "-an", "-f", "null", "-"])
    frames: list[dict[str, float]] = []
    cur: dict[str, float] = {}
    for key, val in _STAT.findall(proc.stdout or ""):
        if key in cur:
            frames.append(cur)
            cur = {}
        cur[key] = float(val)
    if cur:
        frames.append(cur)
    return frames


def _flat(frames: list[dict[str, float]]) -> bool:
    if not frames:
        return False
    if any(f.get("YMAX", 0) - f.get("YMIN", 0) >= 8 for f in frames):
        return False
    spread = lambda k: max(f.get(k, 0) for f in frames) - min(f.get(k, 0) for f in frames)  # noqa: E731
    return spread("YAVG") < 6 and spread("UAVG") < 6 and spread("VAVG") < 6


def has_alpha(info: dict[str, Any]) -> bool:
    fmt = str(info.get("pixFmt") or "")
    return fmt.startswith(("yuva", "rgba", "argb", "bgra", "abgr", "gbrap", "ya")) or fmt in {"pal8"}


def peak_db(path: Path) -> float:
    """Loudest sample in dBFS; -inf style -91 for digital silence."""
    proc = ffmpeg(["-i", str(path), "-vn", "-af", "volumedetect", "-f", "null", "-"])
    m = re.search(r"max_volume:\s*(-?[\d.]+|-inf) dB", proc.stderr or "")
    if not m or m.group(1) == "-inf":
        return -91.0
    return float(m.group(1))


def blank_problems(path: Path, source: Path | None = None, expect_audio: bool = True) -> list[str]:
    """Reasons this file must not ship as it is: flat picture, fully transparent plate, silent audio."""
    info = probe(path)
    src = probe(source) if source and Path(source).exists() else None
    out: list[str] = []
    if info["hasVideo"]:
        if has_alpha(info):
            # A plate is judged by its alpha: flat colour under changing alpha is normal.
            alpha = _frame_stats(path, alpha=True)
            if not alpha:
                out.append(f"{path.name}: no frames could be checked for transparency")
            elif max(f.get("YMAX", 0) for f in alpha) <= 1:
                out.append(f"{path.name}: every frame is fully transparent, so the plate shows nothing")
        elif not (stats := _frame_stats(path)):
            out.append(f"{path.name}: no picture frames could be checked")
        elif _flat(stats) and not (src and src["hasVideo"] and _flat(_frame_stats(Path(source)))):
            luma = stats[0].get("YAVG", 0)
            what = "black" if luma < 20 else "one flat colour"
            out.append(f"{path.name}: the picture is {what} for the whole video")
    if expect_audio and (src is None or src["hasAudio"]):
        if not info["hasAudio"]:
            if src is not None:
                out.append(f"{path.name}: the source has sound but this file has no audio track")
        elif peak_db(path) <= SILENT_DB and not (src and peak_db(Path(source)) <= SILENT_DB):
            out.append(f"{path.name}: the audio is silent for the whole video")
    return out


def run_qa(path: Path, layout: dict[str, Any] | None = None, target: float = -16.0, mic: str = "off",
           denoiser: str = "bypass", check_loudness: bool = True, source: Path | None = None,
           expect_audio: bool | None = None) -> dict[str, Any]:
    info = probe(path)
    notes: list[str] = []
    flashes = flash_frames(path, info["durationSec"]) if info["hasVideo"] else []
    drift = av_drift_frames(info)
    audio = None
    loud_ok = True
    if check_loudness and info["hasAudio"]:
        m = measure_loudness(path)
        lufs, peak = m["integratedLufs"], m["truePeakDbtp"]
        audio = {"integratedLufs": round(lufs, 2) if math.isfinite(lufs) else None,
                 "truePeakDbtp": round(peak, 2) if math.isfinite(peak) else None,
                 "sampleRate": info.get("sampleRate", 0), "channels": info.get("channels", 0),
                 "profile": mic, "denoiser": denoiser}
        if not math.isfinite(lufs) or not math.isfinite(peak):
            silent = peak_db(path) <= SILENT_DB
            short = info.get("audioDuration", 0) < 0.4
            reason = ("the track is silent" if silent else "the clip is too short for integrated loudness"
                      if short else "the audio level could not be measured")
            audio["unavailableReason"] = reason
            # The blank check below still flags silence when the input had sound.
            loud_ok = silent
            notes.append("Silent track. No loudness to measure." if silent else f"loudness unavailable because {reason}")
        elif abs(lufs - target) > 1.0:
            loud_ok = False
            notes.append(f"loudness {lufs:.1f} LUFS misses the {target:.0f} LUFS target (+/-1 LU)")
        if math.isfinite(peak) and peak > -1.0:
            loud_ok = False
            notes.append(f"true peak {peak:.1f} dBTP is above -1 dBTP")
    platform = str((layout or {}).get("platform") or "all")
    safe = safe_zone_violations((layout or {}).get("boxes", []), info.get("width", 0), info.get("height", 0),
                                platform if platform in SAFE_ZONE_ROWS else "all")
    if len(safe) > 8:
        safe = safe[:8] + [f"{len(safe) - 8} more boxes outside the safe zone"]
    # A text layer the render could not measure leaves the safe-zone check incomplete.
    unmeasured = [f"{u.get('kind', 'layer')} {u.get('id')}: {u.get('reason', 'no measured box')}"
                  for u in (layout or {}).get("unmeasured") or [] if isinstance(u, dict)]
    if unmeasured:
        notes.append(f"Safe zone check incomplete: {len(unmeasured)} text layer"
                     f"{'s' if len(unmeasured) != 1 else ''} without a measured box. Check them by eye.")
    blank = [b for b in [first_frame_blank(path)] if b] if info["hasVideo"] else []
    empty = blank_problems(path, source, check_loudness if expect_audio is None else expect_audio)
    if drift > 1.0:
        notes.append(f"A/V offset {drift} frames")
    passed = not flashes and drift <= 1.0 and loud_ok and not safe and not blank and not empty
    report = {
        "passed": passed,
        "checkedAt": datetime.now(timezone.utc).isoformat(),
        "flashFrames": flashes,
        "lipSyncMaxDriftFrames": drift,
        "safeZonesChecked": layout is not None and not unmeasured,
        "safeZoneViolations": safe,
        "safeZoneUnmeasured": unmeasured,
        "blankFirstFrames": blank,
        "blank": empty,
        "notes": notes,
    }
    report["failures"] = failure_reasons(report)
    if audio:
        report["audioMetrics"] = audio
    return report


def failure_reasons(report: dict[str, Any]) -> list[str]:
    """Short, plain reasons a report failed, most serious first. Empty when it passed."""
    out: list[str] = list(report.get("blank") or [])
    out += [n for n in report.get("notes", []) if n.startswith(("loudness", "true peak"))]
    if report.get("flashFrames"):
        n = len(report["flashFrames"])
        out.append(f"{n} flash frame{'s' if n != 1 else ''} or very short shot{'s' if n != 1 else ''}")
    if report.get("lipSyncMaxDriftFrames", 0) > 1.0:
        out.append(f"sound and picture drift {report['lipSyncMaxDriftFrames']} frames apart")
    if report.get("safeZoneViolations"):
        out.append(f"{len(report['safeZoneViolations'])} caption or title boxes sit outside the safe zone")
    out += list(report.get("blankFirstFrames") or [])
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("input")
    ap.add_argument("--layout")
    ap.add_argument("--target", type=float, default=-16.0)
    ap.add_argument("--mic", default="off")
    ap.add_argument("--denoiser", default="bypass")
    ap.add_argument("--skip-loudness", action="store_true")
    ap.add_argument("--source", help="the media this file was made from; a blank output only fails when it was not blank")
    ap.add_argument("--no-audio-expected", action="store_true", help="do not fail a file for silent or missing audio")
    args = ap.parse_args()
    layout = json.loads(Path(args.layout).read_text()) if args.layout and Path(args.layout).exists() else None
    try:
        emit(run_qa(Path(args.input), layout, args.target, args.mic, args.denoiser, not args.skip_loudness,
                    Path(args.source) if args.source else None, False if args.no_audio_expected else None))
    except EngineError as exc:
        raise SystemExit(f"ERROR {exc}")


if __name__ == "__main__":
    main()
