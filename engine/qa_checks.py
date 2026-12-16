"""Deterministic delivery QA. Every check is a measurement, never a judgement call.

  flash frames   black or white runs shorter than 0.5 s (blackdetect, and blackdetect on negated video)
  short shots    scene changes closer than 0.5 s apart
  A/V sync       stream start offset and duration mismatch, in frames
  loudness       encoded integrated LUFS within +/-1 LU of target and true peak <= -1 dBTP
  safe zone      for 9:16, text boxes from a layout file must avoid the platform UI margins
  first frame    the first frame must not be a uniform (blank) picture

Usage:  python3 -m engine.qa_checks INPUT [--layout layout.json] [--target -16] [--mic shotgun]
Layout: {"boxes": [{"id": "title", "x": 0.1, "y": 0.2, "w": 0.8, "h": 0.1}]}  (normalized 0-1)
"""

from __future__ import annotations

import argparse
import json
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from engine.common import EngineError, emit, ffmpeg, measure_loudness, probe

MIN_SHOT_SEC = 0.5
SCENE_THRESHOLD = 0.35
# 9:16 platform UI margins (normalized): captions/buttons cover the bottom and right edges
SAFE_ZONE_916 = {"top": 0.10, "bottom": 0.20, "left": 0.06, "right": 0.14}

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


def safe_zone_violations(boxes: list[dict[str, Any]], width: int, height: int) -> list[str]:
    if not width or not height or abs(width / height - 9 / 16) > 0.02:
        return []
    z = SAFE_ZONE_916
    out = []
    for b in boxes:
        x, y, w, h = (float(b[k]) for k in ("x", "y", "w", "h"))
        sides = [name for name, bad in (("top", y < z["top"]), ("bottom", y + h > 1 - z["bottom"]),
                                        ("left", x < z["left"]), ("right", x + w > 1 - z["right"])) if bad]
        if sides:
            out.append(f"{b.get('id', 'box')}: outside 9:16 safe zone ({', '.join(sides)})")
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


def run_qa(path: Path, layout: dict[str, Any] | None = None, target: float = -16.0, mic: str = "off",
           denoiser: str = "bypass", check_loudness: bool = True) -> dict[str, Any]:
    info = probe(path)
    notes: list[str] = []
    flashes = flash_frames(path, info["durationSec"]) if info["hasVideo"] else []
    drift = av_drift_frames(info)
    audio = None
    loud_ok = True
    if check_loudness and info["hasAudio"]:
        m = measure_loudness(path)
        audio = {"integratedLufs": round(m["integratedLufs"], 2), "truePeakDbtp": round(m["truePeakDbtp"], 2),
                 "sampleRate": info.get("sampleRate", 0), "channels": info.get("channels", 0),
                 "profile": mic, "denoiser": denoiser}
        lufs_ok = abs(m["integratedLufs"] - target) <= 1.0
        peak_ok = m["truePeakDbtp"] <= -1.0
        loud_ok = lufs_ok and peak_ok
        if not lufs_ok:
            notes.append(f"loudness {m['integratedLufs']:.1f} LUFS misses the {target:.0f} LUFS target (+/-1 LU)")
        if not peak_ok:
            notes.append(f"true peak {m['truePeakDbtp']:.1f} dBTP is above -1 dBTP")
    safe = safe_zone_violations((layout or {}).get("boxes", []), info.get("width", 0), info.get("height", 0))
    if info.get("height") and info.get("width") and info["height"] > info["width"] and not layout:
        notes.append("9:16 safe-zone check needs a layout file with text boxes")
    blank = [b for b in [first_frame_blank(path)] if b] if info["hasVideo"] else []
    if drift > 1.0:
        notes.append(f"A/V offset {drift} frames")
    passed = not flashes and drift <= 1.0 and loud_ok and not safe and not blank
    report = {
        "passed": passed,
        "checkedAt": datetime.now(timezone.utc).isoformat(),
        "flashFrames": flashes,
        "lipSyncMaxDriftFrames": drift,
        "safeZonesChecked": bool(layout and layout.get("boxes")),
        "safeZoneViolations": safe,
        "blankFirstFrames": blank,
        "notes": notes,
    }
    if audio:
        report["audioMetrics"] = audio
    return report


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("input")
    ap.add_argument("--layout")
    ap.add_argument("--target", type=float, default=-16.0)
    ap.add_argument("--mic", default="off")
    ap.add_argument("--denoiser", default="bypass")
    ap.add_argument("--skip-loudness", action="store_true")
    args = ap.parse_args()
    layout = json.loads(Path(args.layout).read_text()) if args.layout else None
    try:
        emit(run_qa(Path(args.input), layout, args.target, args.mic, args.denoiser, not args.skip_loudness))
    except EngineError as exc:
        raise SystemExit(f"ERROR {exc}")


if __name__ == "__main__":
    main()
