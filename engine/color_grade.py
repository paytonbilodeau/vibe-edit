"""Auto-Log detection and a three-tier Rec.709 grade.

1. Probe color_transfer / primaries / container and stream tags for camera Log curves
   (D-Log, S-Log, Apple Log, C-Log, V-Log, N-Log, F-Log, L-Log, Log-C).
2. If Log is found, apply a generic Log-to-Rec.709 pre-curve (lift contrast and saturation
   back to display range). Supply the camera maker's .cube with --lut for an exact transform.
3. Apply the tier:
     off     nothing (Log pre-curve only, when Log was found)
     light   about 3 code values of exposure/contrast/saturation balance, never overcooked
     normal  balanced S-curve and mild colour balance
     heavy   cinematic curve and split tone, plus an optional custom .cube (lut3d)
Source frame rate and resolution are preserved; audio is stream-copied.

Usage:  python3 -m engine.color_grade INPUT --level light --out OUTPUT.mp4 [--lut file.cube]
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path
from typing import Any

from engine.common import EngineError, emit, ffmpeg, log, probe, progress, video_encoder_args

LOG_PATTERNS = [
    ("D-Log", r"d[-_ ]?log"), ("S-Log", r"s[-_ ]?log"), ("Apple Log", r"apple[-_ ]?log"),
    ("C-Log", r"c[-_ ]?log"), ("V-Log", r"v[-_ ]?log"), ("N-Log", r"n[-_ ]?log"), ("F-Log", r"f[-_ ]?log"),
    ("L-Log", r"l[-_ ]?log"), ("Log-C", r"log[-_ ]?c\b"),
]

LOG_TO_709 = ("curves=all='0/0 0.10/0.03 0.30/0.22 0.50/0.50 0.70/0.80 0.90/0.96 1/1',"
              "eq=saturation=1.35")

TIERS = {
    "off": "",
    # ~3 code values (8-bit) of lift and gentle contrast/saturation
    "light": "eq=contrast=1.03:brightness=0.006:saturation=1.04",
    "normal": ("curves=all='0/0 0.25/0.22 0.50/0.50 0.75/0.78 1/1',"
               "colorbalance=rs=0.01:bs=-0.01:rh=0.012:bh=-0.012,eq=saturation=1.06"),
    "heavy": ("curves=all='0/0.02 0.22/0.16 0.50/0.50 0.78/0.84 1/0.97',"
              "colorbalance=rs=-0.03:gs=0.0:bs=0.04:rh=0.04:gh=0.01:bh=-0.04,eq=saturation=1.10"),
}


def detect_log(info: dict[str, Any]) -> str | None:
    raw = info.get("raw", {})
    texts: list[str] = [str(info.get("colorTransfer") or "")]
    texts += [f"{k}={v}" for k, v in raw.get("format", {}).get("tags", {}).items()]
    for s in raw.get("streams", []):
        texts += [str(s.get("color_transfer") or ""), str(s.get("profile") or "")]
        texts += [f"{k}={v}" for k, v in s.get("tags", {}).items()]
    blob = " ".join(texts).lower()
    for name, pat in LOG_PATTERNS:
        if re.search(rf"(?<![a-z]){pat}", blob):
            return name
    return None


def build_filter(level: str, log_name: str | None, lut: str | None) -> str:
    if level not in TIERS:
        raise EngineError(f"unknown grade level {level!r}; use one of {sorted(TIERS)}")
    parts = []
    if log_name:
        parts.append(LOG_TO_709)
    if TIERS[level]:
        parts.append(TIERS[level])
    if level == "heavy" and lut:
        if not Path(lut).exists():
            raise EngineError(f"LUT not found: {lut}")
        parts.append(f"lut3d=file='{lut}'")
    return ",".join(parts)


def mean_luma(path: Path, max_frames: int = 30) -> float:
    proc = ffmpeg(["-i", str(path), "-vf", "select='not(mod(n\\,15))',signalstats,"
                   "metadata=print:key=lavfi.signalstats.YAVG:file=-", "-frames:v", str(max_frames),
                   "-an", "-f", "null", "-"])
    vals = [float(v) for v in re.findall(r"YAVG=([\d.]+)", (proc.stdout or "") + (proc.stderr or ""))]
    return sum(vals) / len(vals) if vals else 0.0


def grade(src: Path, out: Path, level: str = "light", lut: str | None = None) -> dict[str, Any]:
    info = probe(src)
    if not info["hasVideo"]:
        raise EngineError("input has no video stream")
    progress(10, "Probing camera colour")
    log_name = detect_log(info)
    vf = build_filter(level, log_name, lut)
    log(f"log curve: {log_name or 'none'}; filter: {vf or 'copy'}")
    out.parent.mkdir(parents=True, exist_ok=True)
    progress(30, "Grading")
    if not vf:
        ffmpeg(["-i", str(src), "-map", "0", "-c", "copy", "-movflags", "+faststart", str(out)])
    else:
        ffmpeg(["-i", str(src), "-map", "0:v:0", "-map", "0:a?", "-vf", f"{vf},format=yuv420p",
                *video_encoder_args(info["width"], info["height"], info["fps"]),
                "-fps_mode", "passthrough", "-c:a", "copy",
                "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709",
                "-movflags", "+faststart", str(out)])
    progress(85, "Measuring luma change")
    before, after = mean_luma(src), mean_luma(out)
    oinfo = probe(out)
    result = {
        "detectedLog": log_name,
        "level": level,
        "lutPath": lut if level == "heavy" and lut else None,
        "meanLumaDelta": round(after - before, 3),
        "filter": vf,
        "width": oinfo.get("width"), "height": oinfo.get("height"), "fps": oinfo.get("fps"),
        "outputPath": str(out),
    }
    progress(100, "Grade ready")
    return result


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("input")
    ap.add_argument("--level", default="light", choices=sorted(TIERS))
    ap.add_argument("--out", required=True)
    ap.add_argument("--lut")
    ap.add_argument("--detect-only", action="store_true")
    args = ap.parse_args()
    try:
        if args.detect_only:
            emit({"detectedLog": detect_log(probe(args.input))})
        else:
            emit(grade(Path(args.input), Path(args.out), args.level, args.lut))
    except EngineError as exc:
        log(f"ERROR {exc}")
        sys.exit(1)


if __name__ == "__main__":
    main()
