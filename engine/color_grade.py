"""Auto-Log / HDR detection and a three-tier Rec.709 grade.

1. Probe color_transfer / primaries / container and stream tags for camera Log curves
   (D-Log, S-Log, Apple Log, C-Log, V-Log, N-Log, F-Log, L-Log, Log-C) and for HDR
   transfers (PQ / smpte2084, HLG / arib-std-b67).
2. If the transfer is PQ or HLG, tonemap to Rec.709 before the look. Otherwise, if Log
   is found, apply a generic Log-to-Rec.709 pre-curve. --lut is read only with
   --level heavy; any other combination is refused rather than ignored.
3. Apply the tier:
     off     nothing (transfer fix only, when one was found)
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

from engine.common import EngineError, emit, ffmpeg, filters, log, probe, progress, video_encoder_args

LOG_PATTERNS = [
    ("D-Log", r"d[-_ ]?log"), ("S-Log", r"s[-_ ]?log"), ("Apple Log", r"apple[-_ ]?log"),
    ("C-Log", r"c[-_ ]?log"), ("V-Log", r"v[-_ ]?log"), ("N-Log", r"n[-_ ]?log"), ("F-Log", r"f[-_ ]?log"),
    ("L-Log", r"l[-_ ]?log"), ("Log-C", r"log[-_ ]?c\b"),
]

LOG_TO_709 = ("curves=all='0/0 0.10/0.03 0.30/0.22 0.50/0.50 0.70/0.80 0.90/0.96 1/1',"
              "eq=saturation=1.35")

# Read the source transfer from the stream tags. Forcing tin= on a file whose
# matrix zscale cannot convert fails the whole grade (zimg code 3074).
HDR_TO_709 = ("zscale=t=linear:npl=100,format=gbrpf32le,tonemap=hable:desat=0,"
              "zscale=p=bt709:t=bt709:m=bt709:r=tv,format=yuv420p")
HDR_TRANSFERS = {"smpte2084": "PQ", "arib-std-b67": "HLG"}
_CUBE_MARK = re.compile(br"LUT_[13]D_SIZE\s+\d+")
_MAX_LUT_BYTES = 32 * 1024 * 1024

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


def detect_hdr(info: dict[str, Any]) -> str | None:
    """PQ or HLG from the video stream's color_transfer. SDR and Log return None."""
    for stream in (info.get("raw") or {}).get("streams") or []:
        if stream.get("codec_type") != "video":
            continue
        return HDR_TRANSFERS.get(str(stream.get("color_transfer") or "").lower())
    return None


def filter_path(path: Path) -> str:
    """Escape a path for an FFmpeg filter value. The caller path never reaches the graph."""
    text = str(path)
    if any(ord(c) < 32 for c in text):
        raise EngineError("LUT path cannot be placed in a filter graph")
    return "".join("\\" + c if c in "\\:' ,[]" else c for c in text)


def prepare_lut(lut: str, dest_dir: Path) -> Path:
    """Copy a .cube LUT to a name this process owns, and refuse anything else."""
    if "\x00" in lut:
        raise EngineError("--lut path is not a file")
    src = Path(lut).expanduser()
    if src.suffix.lower() != ".cube":
        raise EngineError("--lut must be a .cube file")
    if not src.is_file():
        raise EngineError(f"LUT not found: {lut}")
    size = src.stat().st_size
    if size > _MAX_LUT_BYTES:
        raise EngineError("--lut is larger than 32 MB")
    if size < 16:
        raise EngineError("--lut file is empty")
    with src.open("rb") as fh:
        head = fh.read(4096)
    if not _CUBE_MARK.search(head):
        raise EngineError("--lut is not a .cube LUT (missing LUT_3D_SIZE)")
    dest_dir.mkdir(parents=True, exist_ok=True)
    staged = dest_dir / "staged-lut.cube"
    if src.resolve() != staged.resolve():
        staged.write_bytes(src.read_bytes())
    return staged


def build_filter(level: str, log_name: str | None, lut: str | None, hdr: str | None = None) -> str:
    if level not in TIERS:
        raise EngineError(f"unknown grade level {level!r}; use one of {sorted(TIERS)}")
    if lut and level != "heavy":
        raise EngineError("--lut is only read with --level heavy")
    parts = []
    if hdr:
        parts.append(HDR_TO_709)
    elif log_name:
        parts.append(LOG_TO_709)
    if TIERS[level]:
        parts.append(TIERS[level])
    if lut:
        parts.append(f"lut3d=file={filter_path(Path(lut))}")
    return ",".join(parts)


def mean_luma(path: Path, max_frames: int = 30) -> float:
    proc = ffmpeg(["-i", str(path), "-vf", "select='not(mod(n\\,15))',signalstats,"
                   "metadata=print:key=lavfi.signalstats.YAVG:file=-", "-frames:v", str(max_frames),
                   "-an", "-f", "null", "-"])
    vals = [float(v) for v in re.findall(r"YAVG=([\d.]+)", (proc.stdout or "") + (proc.stderr or ""))]
    return sum(vals) / len(vals) if vals else 0.0


def _encode(src: Path, out: Path, vf: str, info: dict[str, Any]) -> None:
    if not vf:
        ffmpeg(["-i", str(src), "-map", "0", "-c", "copy", "-movflags", "+faststart", str(out)])
        return
    ffmpeg(["-i", str(src), "-map", "0:v:0", "-map", "0:a?", "-vf", f"{vf},format=yuv420p",
            *video_encoder_args(info["width"], info["height"], info["fps"]),
            "-fps_mode", "passthrough", "-c:a", "copy",
            "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709",
            "-movflags", "+faststart", str(out)])


def grade(src: Path, out: Path, level: str = "light", lut: str | None = None) -> dict[str, Any]:
    info = probe(src)
    if not info["hasVideo"]:
        raise EngineError("input has no video stream")
    if lut and level != "heavy":
        raise EngineError("--lut is only read with --level heavy")
    progress(10, "Probing camera colour")
    log_name = detect_log(info)
    hdr = detect_hdr(info)
    staged: Path | None = None
    if lut:
        staged = prepare_lut(lut, out.parent)
    apply_hdr = hdr
    if hdr and not {"zscale", "tonemap"} <= filters():
        log("HDR transfer found but this FFmpeg build has no zscale/tonemap; skipping the tonemap")
        apply_hdr = None
    vf = build_filter(level, log_name, str(staged) if staged else None, apply_hdr)
    log(f"log curve: {log_name or 'none'}; hdr: {hdr or 'none'}; filter: {vf or 'copy'}")
    out.parent.mkdir(parents=True, exist_ok=True)
    progress(30, "Grading")
    hdr_applied = bool(apply_hdr)
    try:
        _encode(src, out, vf, info)
    except EngineError:
        if not apply_hdr:
            raise
        log("HDR tonemap failed; grading without it")
        hdr_applied = False
        vf = build_filter(level, log_name, str(staged) if staged else None, None)
        _encode(src, out, vf, info)
    progress(85, "Measuring luma change")
    before, after = mean_luma(src), mean_luma(out)
    oinfo = probe(out)
    result = {
        "detectedLog": log_name,
        "detectedHdr": hdr,
        "hdrApplied": hdr_applied,
        "level": level,
        "lutPath": lut if staged else None,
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
            info = probe(args.input)
            emit({"detectedLog": detect_log(info), "detectedHdr": detect_hdr(info)})
        else:
            emit(grade(Path(args.input), Path(args.out), args.level, args.lut))
    except EngineError as exc:
        log(f"ERROR {exc}")
        sys.exit(1)


if __name__ == "__main__":
    main()
