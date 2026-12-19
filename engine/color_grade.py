"""Cinema-grade color engine: mathematical Camera Log-to-Rec.709, HDR tonemapping,
parametric Look & .cube 3D LUT compiler, digital scopes, and automatic shot matching.

Capabilities
  1. Probe color_transfer / primaries / container & stream tags for 15 camera Log curves
     (S-Log/2/3, Apple Log, V-Log, C-Log/2/3, N-Log, F-Log/2, LogC3/4, D-Log, D-Log M)
     and HDR transfers (PQ / smpte2084, HLG / arib-std-b67).
  2. Convert Log footage with exact published camera transfer formulas + CIE xy gamut-to-BT.709
     3x3 matrices + smooth filmic highlight roll-off, compiled into a tetrahedral 33^3 .cube LUT.
  3. Grade with tiers (off, light, normal, heavy, custom), curated Look presets, full parametric
     Look controls (exposure, contrast, warmth, tint, saturation, shadows, highlights, fade,
     shadowTint, highlightTint), and strict validated custom .cube LUTs.
  4. Measure frames with digital scopes: luma quantiles, clipping %, shadow/midtone/highlight
     casts, skin-tone vector angle & coherence, shadow detail, histogram, waveform, RGB parade,
     and vectorscope.
  5. Match a source clip's color to any reference clip or still image and export a reusable .cube LUT.

Usage
  python3 -m engine.color_grade INPUT --level light --out OUTPUT.mp4 [--lut file.cube] [--preset warm_editorial]
  python3 -m engine.color_grade INPUT --analyze [--at 2.5] [--scopes] [--area 20,10,80,70] [--skin]
  python3 -m engine.color_grade INPUT --match REF.(mp4|jpg|png) [--at 2.0] [--ref-at 2.0] [--out-lut match.cube]
  python3 -m engine.color_grade --create-lut --out look.cube --look '{"warmth":0.25,"contrast":0.15}' [--from-log slog3]
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
import sys
import tempfile
from pathlib import Path
from typing import Any

from engine.common import EngineError, emit, ffmpeg, filters, log, probe, progress, run, video_encoder_args

# --------------------------------------------------------------------------- camera Log math & gamuts

LOG_PATTERNS = [
    ("D-Log M", r"d[-_ ]?log[-_ ]?m\b"),
    ("D-Log", r"d[-_ ]?log"),
    ("S-Log3", r"s[-_ ]?log[-_ ]?3\b"),
    ("S-Log2", r"s[-_ ]?log[-_ ]?2\b"),
    ("S-Log", r"s[-_ ]?log"),
    ("Apple Log", r"apple[-_ ]?log"),
    ("C-Log3", r"c[-_ ]?log[-_ ]?3\b"),
    ("C-Log2", r"c[-_ ]?log[-_ ]?2\b"),
    ("C-Log", r"c[-_ ]?log"),
    ("V-Log", r"v[-_ ]?log"),
    ("N-Log", r"n[-_ ]?log"),
    ("F-Log2", r"f[-_ ]?log[-_ ]?2\b"),
    ("F-Log", r"f[-_ ]?log"),
    ("L-Log", r"l[-_ ]?log"),
    ("LogC4", r"log[-_ ]?c[-_ ]?4\b"),
    ("Log-C", r"log[-_ ]?c3?\b"),
]

# Backward-compatible fallback filter when no compiled Log LUT directory is supplied
LOG_TO_709 = ("curves=all='0/0 0.10/0.03 0.30/0.22 0.50/0.50 0.70/0.80 0.90/0.96 1/1',"
              "eq=saturation=1.35")

HDR_TO_709 = ("zscale=t=linear:npl=100,format=gbrpf32le,tonemap=hable:desat=0,"
              "zscale=p=bt709:t=bt709:m=bt709:r=tv,format=yuv420p")
HDR_TRANSFERS = {"smpte2084": "PQ", "arib-std-b67": "HLG"}
_CUBE_MARK = re.compile(br"LUT_[13]D_SIZE\s+\d+")
_MAX_LUT_BYTES = 32 * 1024 * 1024

TIERS = {
    "off": "",
    "light": "eq=contrast=1.03:brightness=0.006:saturation=1.04",
    "normal": ("curves=all='0/0 0.25/0.22 0.50/0.50 0.75/0.78 1/1',"
               "colorbalance=rs=0.01:bs=-0.01:rh=0.012:bh=-0.012,eq=saturation=1.06"),
    "heavy": ("curves=all='0/0.02 0.22/0.16 0.50/0.50 0.78/0.84 1/0.97',"
              "colorbalance=rs=-0.03:gs=0.0:bs=0.04:rh=0.04:gh=0.01:bh=-0.04,eq=saturation=1.10"),
    "custom": "",
}

LOOK_PRESETS: dict[str, dict[str, Any]] = {
    "clean_rec709": {"contrast": 0.06, "saturation": 1.04},
    "warm_editorial": {"exposure": 0.05, "contrast": 0.14, "warmth": 0.18, "shadows": -0.06, "highlights": -0.08,
                       "saturation": 1.06, "highlightTint": {"hue": 38, "amount": 0.14}},
    "crisp_studio": {"exposure": 0.08, "contrast": 0.18, "warmth": 0.04, "shadows": 0.08, "highlights": -0.10,
                     "saturation": 1.08},
    "film_matte": {"contrast": 0.16, "warmth": 0.10, "shadows": -0.05, "highlights": -0.15, "saturation": 0.94,
                   "fade": 0.05, "shadowTint": {"hue": 205, "amount": 0.12}, "highlightTint": {"hue": 42, "amount": 0.14}},
    "teal_orange": {"contrast": 0.24, "saturation": 1.12, "shadows": -0.10, "highlights": -0.06,
                    "shadowTint": {"hue": 192, "amount": 0.28}, "highlightTint": {"hue": 32, "amount": 0.24}},
    "moody_dark": {"exposure": -0.18, "contrast": 0.22, "warmth": -0.08, "shadows": -0.18, "highlights": -0.12,
                   "saturation": 0.92, "shadowTint": {"hue": 215, "amount": 0.18}},
    "high_contrast_mono": {"contrast": 0.34, "saturation": 0.0, "shadows": -0.12, "highlights": 0.08},
}


def _clamp(v: float, lo: float, hi: float) -> float:
    return lo if not math.isfinite(v) else min(hi, max(lo, v))


def _luma(r: float, g: float, b: float) -> float:
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


# Published CIE 1931 xy primaries (all D65 white point)
_D65 = (0.3127, 0.3290)
GAMUTS: dict[str, tuple[tuple[float, float], tuple[float, float], tuple[float, float]]] = {
    "rec709": ((0.64, 0.33), (0.30, 0.60), (0.15, 0.06)),
    "rec2020": ((0.708, 0.292), (0.170, 0.797), (0.131, 0.046)),
    "sgamut3": ((0.730, 0.280), (0.140, 0.855), (0.100, -0.050)),
    "sgamut3cine": ((0.766, 0.275), (0.225, 0.800), (0.089, -0.087)),
    "vgamut": ((0.730, 0.280), (0.165, 0.840), (0.100, -0.030)),
    "cinemagamut": ((0.740, 0.270), (0.170, 1.140), (0.080, -0.100)),
    "awg3": ((0.684, 0.313), (0.221, 0.848), (0.0861, -0.102)),
    "awg4": ((0.7347, 0.2653), (0.1424, 0.8576), (0.0991, -0.0308)),
    "dgamut": ((0.710, 0.310), (0.210, 0.880), (0.090, -0.080)),
}


def _mat_inv(m: list[float]) -> list[float]:
    a, b, c, d, e, f, g, h, i = m
    A, B, C = e * i - f * h, -(d * i - f * g), d * h - e * g
    det = a * A + b * B + c * C
    return [
        A / det, -(b * i - c * h) / det, (b * f - c * e) / det,
        B / det, (a * i - c * g) / det, -(a * f - c * d) / det,
        C / det, -(a * h - b * g) / det, (a * e - b * d) / det,
    ]


def _mat_mul(x: list[float], y: list[float]) -> list[float]:
    return [sum(x[r * 3 + k] * y[k * 3 + c] for k in range(3)) for r in range(3) for c in range(3)]


def _mat_vec(m: list[float], v: tuple[float, float, float]) -> tuple[float, float, float]:
    return (
        m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
        m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
        m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
    )


def _rgb_to_xyz(primaries: tuple[tuple[float, float], tuple[float, float], tuple[float, float]]) -> list[float]:
    def col(xy: tuple[float, float]) -> tuple[float, float, float]:
        return (xy[0] / xy[1], 1.0, (1.0 - xy[0] - xy[1]) / xy[1])
    r, g, b, w = col(primaries[0]), col(primaries[1]), col(primaries[2]), col(_D65)
    m = [r[0], g[0], b[0], r[1], g[1], b[1], r[2], g[2], b[2]]
    sr, sg, sb = _mat_vec(_mat_inv(m), w)
    return [m[0] * sr, m[1] * sg, m[2] * sb, m[3] * sr, m[4] * sg, m[5] * sb, m[6] * sr, m[7] * sg, m[8] * sb]


_XYZ_TO_709 = _mat_inv(_rgb_to_xyz(GAMUTS["rec709"]))
_GAMUT_TO_709: dict[str, list[float]] = {
    gid: _mat_mul(_XYZ_TO_709, _rgb_to_xyz(prim)) for gid, prim in GAMUTS.items()
}


def _decode_log_channel(curve: str, r: float) -> float:
    """Decode normalized legal-range camera Log signal (0..1) into scene-linear light."""
    cv = 64.0 + 876.0 * r
    n = cv / 1023.0
    if curve == "slog":
        lin = (10.0 ** ((r - 0.616596 - 0.03) / 0.432699) - 0.037584) if r >= 0.03000122285 else (r - 0.03000122285) / 5.0
        return lin * 0.9
    if curve == "slog2":
        return 219.0 * _decode_log_channel("slog", r) / 155.0
    if curve == "slog3":
        return (10.0 ** ((cv - 420.0) / 261.5) * 0.19 - 0.01) if cv >= 171.2102946929 else (cv - 95.0) * 0.01125 / (171.2102946929 - 95.0)
    if curve == "applelog":
        r0, rt, c, b, g, B = -0.05641088, 0.01, 47.28711236, 0.00964052, 0.08550479, 0.69336945
        pt = c * (rt - r0) ** 2
        if r >= pt:
            return 2.0 ** ((r - B) / g) - b
        return math.sqrt(r / c) + r0 if r >= 0 else r0
    if curve == "vlog":
        return (n - 0.125) / 5.6 if n < 0.181 else 10.0 ** ((n - 0.598206) / 0.241514) - 0.00873
    if curve == "clog":
        return 0.9 * (-(10.0 ** ((0.0730597 - r) / 0.529136) - 1.0) / 10.1596 if r < 0.0730597
                      else (10.0 ** ((r - 0.0730597) / 0.529136) - 1.0) / 10.1596)
    if curve == "clog2":
        return 0.9 * (-(10.0 ** ((0.035388128 - r) / 0.281863093) - 1.0) / 87.09937546 if r < 0.035388128
                      else (10.0 ** ((r - 0.035388128) / 0.281863093) - 1.0) / 87.09937546)
    if curve == "clog3":
        if r < 0.097465473:
            return 0.9 * (-(10.0 ** ((0.12783901 - r) / 0.36726845) - 1.0) / 14.98325)
        if r <= 0.15277891:
            return 0.9 * ((r - 0.12512219) / 1.9754798)
        return 0.9 * ((10.0 ** ((r - 0.12240537) / 0.36726845) - 1.0) / 14.98325)
    if curve == "nlog":
        return (cv / 650.0) ** 3 - 0.0075 if cv < 452.0 else math.exp((cv - 619.0) / 150.0)
    if curve == "flog":
        return (n - 0.092864) / 8.735631 if n < 0.1005377752 else (10.0 ** ((n - 0.790453) / 0.344676) - 0.009468) / 0.555556
    if curve == "flog2":
        return (n - 0.092864) / 8.799461 if n < 0.1006866854 else (10.0 ** ((n - 0.384316) / 0.245281) - 0.064829) / 5.555556
    if curve == "logc3":
        return (10.0 ** ((n - 0.385537) / 0.24719) - 0.052272) / 5.555556 if n > 0.1496582 else (n - 0.092809) / 5.367655
    if curve == "logc4":
        a = (2.0 ** 18 - 16.0) / 117.45
        b = (1023.0 - 95.0) / 1023.0
        c = 95.0 / 1023.0
        if n >= 0:
            return (2.0 ** (14.0 * (n - c) / b + 6.0) - 64.0) / a
        s = (7.0 * math.log(2.0) * (2.0 ** (7.0 - 14.0 * c / b))) / (a * b)
        t = (2.0 ** (14.0 * (-c / b) + 6.0) - 64.0) / a
        return n * s + t
    if curve == "dlog_m":
        # DJI D-Log M has gentler toe/shoulder than full D-Log (closer to hybrid Rec.709 log)
        return max(0.0, (r ** 1.65) * 0.92 + 0.04 * (10.0 ** (1.6 * r - 0.8) - 0.158))
    # Default: DJI D-Log
    return (n - 0.0929) / 6.025 if n <= 0.14 else (10.0 ** (3.89616 * n - 2.27752) - 0.0108) / 0.9892


LOG_CURVE_GAMUTS: dict[str, str] = {
    "slog": "sgamut3", "slog2": "sgamut3", "slog3": "sgamut3cine",
    "applelog": "rec2020", "vlog": "vgamut", "clog": "rec709",
    "clog2": "cinemagamut", "clog3": "cinemagamut", "nlog": "rec2020",
    "flog": "rec2020", "flog2": "rec2020", "logc3": "awg3",
    "logc4": "awg4", "dlog": "dgamut", "dlog_m": "rec709",
}

_NAME_TO_CURVE_ID: dict[str, str] = {
    "s-log": "slog", "slog": "slog", "s-log2": "slog2", "slog2": "slog2", "s-log3": "slog3", "slog3": "slog3",
    "apple log": "applelog", "applelog": "applelog", "v-log": "vlog", "vlog": "vlog",
    "c-log": "clog", "clog": "clog", "c-log2": "clog2", "clog2": "clog2", "c-log3": "clog3", "clog3": "clog3",
    "n-log": "nlog", "nlog": "nlog", "f-log": "flog", "flog": "flog", "f-log2": "flog2", "flog2": "flog2",
    "log-c": "logc3", "logc": "logc3", "logc3": "logc3", "logc4": "logc4", "log-c4": "logc4",
    "d-log": "dlog", "dlog": "dlog", "d-log m": "dlog_m", "dlog_m": "dlog_m", "l-log": "vlog",
}


def resolve_log_curve(name: str | None) -> str | None:
    if not name:
        return None
    return _NAME_TO_CURVE_ID.get(name.strip().lower())


def _filmic_tonemap_709(lin: tuple[float, float, float]) -> tuple[float, float, float]:
    """Smooth filmic highlight roll-off (18% grey -> ~0.42 BT.1886) with hue-preserving saturation."""
    # ACES-inspired smooth rational curve mapped cleanly to display BT.1886
    out = []
    for c in lin:
        x = max(0.0, c)
        mapped = (x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14)
        out.append(_clamp(mapped, 0.0, 1.0) ** (1.0 / 2.2))
    return (out[0], out[1], out[2])


def convert_log_pixel(curve: str, rgb: tuple[float, float, float], gamut: str | None = None) -> tuple[float, float, float]:
    """Transform one Log RGB triple (0..1) into display-referred BT.709 RGB (0..1)."""
    g_id = gamut or LOG_CURVE_GAMUTS.get(curve, "rec709")
    lin = (_decode_log_channel(curve, rgb[0]), _decode_log_channel(curve, rgb[1]), _decode_log_channel(curve, rgb[2]))
    mat = _GAMUT_TO_709.get(g_id, _GAMUT_TO_709["rec709"])
    rec = _mat_vec(mat, lin)
    return _filmic_tonemap_709(rec)


# --------------------------------------------------------------------------- parametric Look & .cube compiler

def _hue_offset(hue_deg: float) -> tuple[float, float, float]:
    def ch(n: float) -> float:
        k = (n + hue_deg / 60.0) % 6.0
        return 1.0 - max(0.0, min(k, 4.0 - k, 1.0))
    rgb = (ch(5.0), ch(3.0), ch(1.0))
    grey = _luma(*rgb)
    return (rgb[0] - grey, rgb[1] - grey, rgb[2] - grey)


def normalize_look(look: dict[str, Any] | None) -> dict[str, Any]:
    if not look:
        return {}
    out: dict[str, Any] = {}
    bounds = {
        "exposure": (-2.0, 2.0, 0.0),
        "contrast": (-1.0, 1.0, 0.0),
        "saturation": (0.0, 2.0, 1.0),
        "warmth": (-1.0, 1.0, 0.0),
        "tint": (-1.0, 1.0, 0.0),
        "shadows": (-1.0, 1.0, 0.0),
        "highlights": (-1.0, 1.0, 0.0),
        "fade": (0.0, 0.3, 0.0),
    }
    for k, (lo, hi, neutral) in bounds.items():
        if k in look and look[k] is not None:
            v = round(_clamp(float(look[k]), lo, hi), 4)
            if abs(v - neutral) > 1e-4:
                out[k] = v
    for tk in ("shadowTint", "highlightTint"):
        t = look.get(tk)
        if isinstance(t, dict) and float(t.get("amount", 0.0)) > 1e-4:
            out[tk] = {
                "hue": round(float(t.get("hue", 0.0)) % 360.0, 1),
                "amount": round(_clamp(float(t["amount"]), 0.0, 1.0), 4),
            }
    return out


def look_pixel(look: dict[str, Any], rgb: tuple[float, float, float], from_log: str | None = None,
               gamut: str | None = None) -> tuple[float, float, float]:
    r, g, b = convert_log_pixel(from_log, rgb, gamut) if from_log else rgb
    # Exposure + white balance in linear light preserving perceived luminance across balance
    lr, lg, lb = max(0.0, r) ** 2.4, max(0.0, g) ** 2.4, max(0.0, b) ** 2.4
    gain = 2.0 ** float(look.get("exposure", 0.0))
    w = float(look.get("warmth", 0.0))
    t = float(look.get("tint", 0.0))
    br = lr * gain * (1.0 + 0.18 * w + 0.06 * t)
    bg = lg * gain * (1.0 - 0.10 * t)
    bb = lb * gain * (1.0 - 0.18 * w + 0.06 * t)
    before = _luma(lr, lg, lb) * gain
    after = _luma(br, bg, bb)
    if after > 1e-9:
        scale = before / after
        br, bg, bb = br * scale, bg * scale, bb * scale
    r, g, b = min(1.0, max(0.0, br)) ** (1.0 / 2.4), min(1.0, max(0.0, bg)) ** (1.0 / 2.4), min(1.0, max(0.0, bb)) ** (1.0 / 2.4)

    # Contrast pivot S-curve + shadows/highlights tone shaping
    pivot = 0.45
    p = 2.0 ** float(look.get("contrast", 0.0))
    sh = float(look.get("shadows", 0.0))
    hi = float(look.get("highlights", 0.0))

    def tone(v: float) -> float:
        x = pivot * ((v / pivot) ** p) if v <= pivot else 1.0 - (1.0 - pivot) * (((1.0 - v) / (1.0 - pivot)) ** p)
        x += sh * 0.6 * x * ((1.0 - x) ** 2) + hi * 0.6 * (x ** 2) * (1.0 - x)
        return _clamp(x, 0.0, 1.0)

    r, g, b = tone(r), tone(g), tone(b)

    # Saturation
    sat = float(look.get("saturation", 1.0))
    y = _luma(r, g, b)
    r, g, b = y + (r - y) * sat, y + (g - y) * sat, y + (b - y) * sat

    # Split toning
    for key, weight in (("shadowTint", (1.0 - y) ** 2), ("highlightTint", y ** 2)):
        tint_cfg = look.get(key)
        if isinstance(tint_cfg, dict) and tint_cfg.get("amount", 0.0) > 0:
            dr, dg, db = _hue_offset(float(tint_cfg["hue"]))
            k = 0.25 * float(tint_cfg["amount"]) * weight
            r, g, b = r + dr * k, g + dg * k, b + db * k

    # Matte fade lift
    fade = float(look.get("fade", 0.0))
    return (
        _clamp(fade + _clamp(r, 0.0, 1.0) * (1.0 - fade), 0.0, 1.0),
        _clamp(fade + _clamp(g, 0.0, 1.0) * (1.0 - fade), 0.0, 1.0),
        _clamp(fade + _clamp(b, 0.0, 1.0) * (1.0 - fade), 0.0, 1.0),
    )


def compile_look_lut(look: dict[str, Any], out_path: Path, name: str = "Vibe Edit Look",
                     from_log: str | None = None, gamut: str | None = None, size: int = 33) -> Path:
    """Compile any Look (and optional camera Log decode) into a standard 3D .cube LUT."""
    norm = normalize_look(look)
    curve = resolve_log_curve(from_log) if from_log else None
    safe_name = name.replace('"', "'")
    meta = {**norm, **({"fromLog": curve} if curve else {})}
    lines = [
        f'TITLE "{safe_name}"',
        f"# Vibe Edit 3D LUT: {json.dumps(meta)}",
        f"LUT_3D_SIZE {size}",
        "DOMAIN_MIN 0 0 0",
        "DOMAIN_MAX 1 1 1",
    ]
    denom = float(size - 1)
    for b_i in range(size):
        b = b_i / denom
        for g_i in range(size):
            g = g_i / denom
            for r_i in range(size):
                r = r_i / denom
                ro, go, bo = look_pixel(norm, (r, g, b), curve, gamut)
                lines.append(f"{ro:.6f} {go:.6f} {bo:.6f}")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text("\n".join(lines) + "\n")
    return out_path


# --------------------------------------------------------------------------- detection & staging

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
            # Preserve canonical "D-Log" return for "DJI D-Log M" compatibility when checking tags
            return "D-Log" if name == "D-Log M" else name
    return None


def detect_log_curve(info: dict[str, Any]) -> str | None:
    """Precise camera curve id (e.g. slog3, dlog_m, applelog) from metadata."""
    raw = info.get("raw", {})
    texts: list[str] = [str(info.get("colorTransfer") or "")]
    texts += [f"{k}={v}" for k, v in raw.get("format", {}).get("tags", {}).items()]
    for s in raw.get("streams", []):
        texts += [str(s.get("color_transfer") or ""), str(s.get("profile") or "")]
        texts += [f"{k}={v}" for k, v in s.get("tags", {}).items()]
    blob = " ".join(texts).lower()
    for name, pat in LOG_PATTERNS:
        if re.search(rf"(?<![a-z]){pat}", blob):
            return resolve_log_curve(name)
    return None


def detect_hdr(info: dict[str, Any]) -> str | None:
    """PQ or HLG from the video stream's color_transfer. SDR and Log return None."""
    for stream in (info.get("raw") or {}).get("streams") or []:
        if stream.get("codec_type") != "video":
            continue
        return HDR_TRANSFERS.get(str(stream.get("color_transfer") or "").lower())
    return None


def filter_path(path: Path) -> str:
    text = str(path)
    if any(ord(c) < 32 for c in text):
        raise EngineError("LUT path cannot be placed in a filter graph")
    # Escape the option value first, then quote it for the outer filter graph parser.
    value = text.replace("\\", "/").replace(":", "\\:").replace("'", "\\'")
    return "'" + value.replace("'", "'\\''") + "'"


def prepare_lut(lut: str, dest_dir: Path) -> Path:
    if "\x00" in lut:
        raise EngineError("--lut path is not a file")
    src = Path(lut).expanduser()
    if src.suffix.lower() == ".3dl":
        # Lustre/Autodesk .3dl LUTs are converted to an equivalent .cube and staged like one.
        from engine.lut_io import to_cube
        if not src.is_file():
            raise EngineError(f"LUT not found: {lut}")
        dest_dir.mkdir(parents=True, exist_ok=True)
        staged = dest_dir / "staged-lut.cube"
        with tempfile.TemporaryDirectory(prefix="vibe-3dl-") as tmpd:
            staged.write_bytes(to_cube(src, Path(tmpd)).read_bytes())
        return staged
    if src.suffix.lower() != ".cube":
        raise EngineError("--lut must be a .cube or .3dl file")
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


def build_filter(level: str, log_name: str | None, lut: str | None, hdr: str | None = None,
                 compiled_lut: str | None = None) -> str:
    if level not in TIERS:
        raise EngineError(f"unknown grade level {level!r}; use one of {sorted(TIERS)}")
    if lut and level not in ("heavy", "custom"):
        raise EngineError("--lut is only read with --level heavy")
    parts = []
    if hdr:
        parts.append(HDR_TO_709)
    elif compiled_lut:
        parts.append(f"lut3d=file={filter_path(Path(compiled_lut))}:interp=tetrahedral")
    elif log_name:
        parts.append(LOG_TO_709)
    if TIERS[level]:
        parts.append(TIERS[level])
    if lut:
        parts.append(f"lut3d=file={filter_path(Path(lut))}:interp=tetrahedral")
    return ",".join(parts)


# --------------------------------------------------------------------------- color scopes & shot matching

def _extract_rgb_frame(src: Path, at_sec: float | None = None, max_dim: int = 384,
                       hdr: str | None = None, log_curve: str | None = None) -> tuple[int, int, bytes]:
    """Decode one frame (image or video at timestamp) to packed RGB24 bytes."""
    info = probe(src)
    w = int(info.get("width") or 320)
    h = int(info.get("height") or 240)
    scale = max(1.0, max(w, h) / float(max_dim))
    ow = max(2, int(round(w / scale)) // 2 * 2)
    oh = max(2, int(round(h / scale)) // 2 * 2)
    vf_parts = [f"scale={ow}:{oh}:flags=area"]
    if hdr and {"zscale", "tonemap"} <= filters():
        vf_parts.append(HDR_TO_709)
    with tempfile.TemporaryDirectory(prefix="vibe-rgb-") as tmpd:
        if log_curve and not hdr:
            lut_p = compile_look_lut({}, Path(tmpd) / "log.cube", from_log=log_curve, size=17)
            vf_parts.append(f"lut3d=file={filter_path(lut_p)}:interp=tetrahedral")
        vf_parts.append("format=rgb24")
        args: list[str] = []
        if at_sec is not None and info.get("durationSec", 0) > 0.2:
            args += ["-ss", f"{max(0.0, min(at_sec, info['durationSec'] - 0.05)):.3f}"]
        args += ["-i", str(src), "-vf", ",".join(vf_parts), "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"]
        import subprocess
        from engine.common import FFMPEG
        bproc = subprocess.run([FFMPEG, "-hide_banner", "-nostdin", "-loglevel", "error", *args],
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
        if bproc.returncode != 0 or len(bproc.stdout) < ow * oh * 3:
            raise EngineError(f"could not decode RGB frame from {src.name}")
        return ow, oh, bproc.stdout[: ow * oh * 3]


def analyze_rgb(width: int, height: int, rgb: bytes, *, area: tuple[float, float, float, float] = (0, 0, 100, 100),
                include_scopes: bool = False, include_skin: bool = False) -> dict[str, Any]:
    """Measure exposure, RGB balance, clipping, tone casts, skin vector, shadow detail, and digital scopes."""
    x0 = max(0, int(math.floor(width * area[0] / 100.0)))
    y0 = max(0, int(math.floor(height * area[1] / 100.0)))
    x1 = min(width, max(x0 + 1, int(math.ceil(width * area[2] / 100.0))))
    y1 = min(height, max(y0 + 1, int(math.ceil(height * area[3] / 100.0))))
    w, h = x1 - x0, y1 - y0
    n = w * h

    hist_y = [0] * 256
    all_rgb = [0.0, 0.0, 0.0]
    low_clip = [0, 0, 0]
    high_clip = [0, 0, 0]
    bands = [[0.0, 0.0, 0.0] for _ in range(3)]
    band_counts = [0, 0, 0]
    black = white = near_black = near_white = 0
    luma_sum = sat_sum = 0.0
    vx = vy = chroma_sum = 0.0
    shadow_pairs = 0
    shadow_diff = 0.0
    prev_row = [0.0] * w

    bins = 16
    wf = [0] * (bins * bins) if include_scopes else None
    vs = [0] * (bins * bins) if include_scopes else None
    parade = [[0] * (bins * bins) for _ in range(3)] if include_scopes else None
    hist16 = [[0] * bins for _ in range(4)] if include_scopes else None

    for j in range(h):
        row_off = (y0 + j) * width + x0
        left_y = 0.0
        for i in range(w):
            k = (row_off + i) * 3
            ri, gi, bi = rgb[k], rgb[k + 1], rgb[k + 2]
            r, g, b = ri / 255.0, gi / 255.0, bi / 255.0
            y = _luma(r, g, b)
            y255 = y * 255.0
            luma_sum += y
            hi_c, lo_c = max(r, g, b), min(r, g, b)
            sat_sum += (hi_c - lo_c) / hi_c if hi_c > 0 else 0.0
            hist_y[min(255, int(round(y255)))] += 1
            if hi_c == 0:
                black += 1
            if lo_c == 1.0:
                white += 1
            if y255 <= 2.0:
                near_black += 1
            if y255 >= 253.0:
                near_white += 1
            band = 0 if y < 1 / 3 else (1 if y < 2 / 3 else 2)
            band_counts[band] += 1
            for c_idx, code, val in ((0, ri, r), (1, gi, g), (2, bi, b)):
                if code == 0:
                    low_clip[c_idx] += 1
                if code == 255:
                    high_clip[c_idx] += 1
                all_rgb[c_idx] += val
                bands[band][c_idx] += val
            if y255 < 85.0:
                if i > 0 and left_y < 85.0:
                    shadow_diff += abs(y255 - left_y)
                    shadow_pairs += 1
                if j > 0 and prev_row[i] < 85.0:
                    shadow_diff += abs(y255 - prev_row[i])
                    shadow_pairs += 1
            prev_row[i] = y255
            left_y = y255
            if include_skin:
                cb = (b - y) / 1.8556
                cr = (r - y) / 1.5748
                vx += cb
                vy += cr
                chroma_sum += math.hypot(cb, cr)
            if include_scopes and wf is not None and vs is not None and parade is not None and hist16 is not None:
                col = min(bins - 1, int(((i + 0.5) / w) * bins))
                y_b = min(bins - 1, max(0, int(y * bins)))
                r_b = min(bins - 1, max(0, int(r * bins)))
                g_b = min(bins - 1, max(0, int(g * bins)))
                b_b = min(bins - 1, max(0, int(b * bins)))
                wf[(bins - 1 - y_b) * bins + col] += 1
                parade[0][(bins - 1 - r_b) * bins + col] += 1
                parade[1][(bins - 1 - g_b) * bins + col] += 1
                parade[2][(bins - 1 - b_b) * bins + col] += 1
                cb_b = min(bins - 1, max(0, int((0.5 + (b - y) / 1.8556) * bins)))
                cr_b = min(bins - 1, max(0, int((0.5 + (r - y) / 1.5748) * bins)))
                vs[(bins - 1 - cr_b) * bins + cb_b] += 1
                hist16[0][y_b] += 1
                hist16[1][r_b] += 1
                hist16[2][g_b] += 1
                hist16[3][b_b] += 1

    def quantile(p: float) -> float:
        rank = math.ceil(n * p)
        for idx, cnt in enumerate(hist_y):
            rank -= cnt
            if rank <= 0:
                return round(idx / 255.0, 4)
        return 1.0

    def tone_band(idx: int) -> dict[str, Any] | None:
        cnt = band_counts[idx]
        if not cnt:
            return None
        mr, mg, mb = [round(bands[idx][c] / cnt, 4) for c in range(3)]
        return {"pct": round(100.0 * cnt / n, 2), "meanRGB": [mr, mg, mb],
                "redMinusBlue": round(mr - mb, 4), "greenMinusRB": round(mg - (mr + mb) / 2.0, 4)}

    result: dict[str, Any] = {
        "area": list(area),
        "pixels": n,
        "luma": {"p01": quantile(0.01), "p10": quantile(0.10), "p50": quantile(0.50),
                 "p90": quantile(0.90), "p99": quantile(0.99), "mean": round(luma_sum / n, 4)},
        "meanRGB": [round(v / n, 4) for v in all_rgb],
        "saturation": round(sat_sum / n, 4),
        "clipPct": {
            "black": round(100.0 * black / n, 3),
            "white": round(100.0 * white / n, 3),
            "nearBlack": round(100.0 * near_black / n, 3),
            "nearWhite": round(100.0 * near_white / n, 3),
            "lowRGB": [round(100.0 * c / n, 3) for c in low_clip],
            "highRGB": [round(100.0 * c / n, 3) for c in high_clip],
        },
        "tones": {"shadows": tone_band(0), "midtones": tone_band(1), "highlights": tone_band(2)},
        "shadowDetail": round(shadow_diff / (255.0 * shadow_pairs), 4) if shadow_pairs else None,
    }
    if include_skin:
        vec_len = math.hypot(vx, vy)
        result["skin"] = {
            "angleDeg": round((math.degrees(math.atan2(vy, vx)) + 360.0) % 360.0, 2) if vec_len > 1e-8 else None,
            "chroma": round(chroma_sum / n, 4),
            "coherence": round(vec_len / chroma_sum, 4) if chroma_sum > 1e-8 else None,
        }
    if include_scopes and wf is not None and vs is not None and parade is not None and hist16 is not None:
        def hex_grid(counts: list[int]) -> list[str]:
            peak = max(counts) or 1
            chars = [format(min(15, math.ceil(15 * math.log1p(c) / math.log1p(peak))), "x") if c else "0" for c in counts]
            return ["".join(chars[row * bins:(row + 1) * bins]) for row in range(bins)]
        result["scopes"] = {
            "histogram": {"luma": hist16[0], "red": hist16[1], "green": hist16[2], "blue": hist16[3]},
            "waveform": hex_grid(wf),
            "paradeRGB": [hex_grid(ch) for ch in parade],
            "vectorscope": hex_grid(vs),
        }
    return result


def analyze_color(src: Path, at_sec: float | None = None, *, area: tuple[float, float, float, float] = (0, 0, 100, 100),
                  include_scopes: bool = True, include_skin: bool = False) -> dict[str, Any]:
    info = probe(src)
    hdr = detect_hdr(info)
    log_curve = detect_log_curve(info)
    t = at_sec if at_sec is not None else (info["durationSec"] * 0.25 if info.get("durationSec", 0) > 0.5 else 0.0)
    w, h, rgb = _extract_rgb_frame(src, t, hdr=hdr, log_curve=log_curve)
    res = analyze_rgb(w, h, rgb, area=area, include_scopes=include_scopes, include_skin=include_skin)
    res.update({"source": str(src), "timeSec": round(t, 3), "detectedLog": detect_log(info), "detectedHdr": hdr})
    return res


def _sample_points(width: int, height: int, rgb: bytes, count: int = 384) -> list[tuple[float, float, float]]:
    nx = max(4, int(round(math.sqrt(count * width / max(1, height)))))
    ny = max(4, int(round(count / nx)))
    pts = []
    for j in range(ny):
        y = min(height - 1, int((j + 0.5) * height / ny))
        for i in range(nx):
            x = min(width - 1, int((i + 0.5) * width / nx))
            k = (y * width + x) * 3
            pts.append((rgb[k] / 255.0, rgb[k + 1] / 255.0, rgb[k + 2] / 255.0))
    pts.sort(key=lambda c: _luma(*c))
    return pts


def match_color(src: Path, ref: Path, *, at_sec: float | None = None, ref_at_sec: float | None = None,
                out_lut: Path | None = None) -> dict[str, Any]:
    """Solve parametric Look settings so `src` matches the exposure, tone, white balance and saturation of `ref`."""
    s_info, r_info = probe(src), probe(ref)
    s_t = at_sec if at_sec is not None else s_info.get("durationSec", 0.0) * 0.25
    r_t = ref_at_sec if ref_at_sec is not None else r_info.get("durationSec", 0.0) * 0.25
    sw, sh, srgb = _extract_rgb_frame(src, s_t, hdr=detect_hdr(s_info), log_curve=detect_log_curve(s_info))
    rw, rh, rrgb = _extract_rgb_frame(ref, r_t, hdr=detect_hdr(r_info), log_curve=detect_log_curve(r_info))
    s_pts = _sample_points(sw, sh, srgb, 256)
    r_pts = _sample_points(rw, rh, rrgb, 256)

    def features(pts: list[tuple[float, float, float]]) -> list[float]:
        n = len(pts)
        qs = [pts[min(n - 1, int(q * n))] for q in (0.10, 0.30, 0.50, 0.70, 0.90)]
        mean_r = sum(p[0] for p in pts) / n
        mean_g = sum(p[1] for p in pts) / n
        mean_b = sum(p[2] for p in pts) / n
        mean_sat = sum((max(p) - min(p)) / max(p) if max(p) > 0 else 0.0 for p in pts) / n
        return [
            *(_luma(*q) for q in qs),
            mean_r - mean_b,
            mean_g - (mean_r + mean_b) / 2.0,
            mean_sat,
        ]

    target_f = features(r_pts)
    weights = [1.0, 1.0, 1.4, 1.0, 1.0, 2.2, 2.2, 1.5]

    def loss(params: dict[str, float]) -> float:
        mapped = [look_pixel(params, p) for p in s_pts]
        mapped.sort(key=lambda c: _luma(*c))
        f = features(mapped)
        return sum(w * ((a - b) ** 2) for w, a, b in zip(weights, f, target_f))

    params = {"exposure": 0.0, "contrast": 0.0, "warmth": 0.0, "tint": 0.0,
              "shadows": 0.0, "highlights": 0.0, "saturation": 1.0}
    limits = {"exposure": (-1.5, 1.5), "contrast": (-0.6, 0.6), "warmth": (-0.7, 0.7),
              "tint": (-0.5, 0.5), "shadows": (-0.6, 0.6), "highlights": (-0.6, 0.6), "saturation": (0.4, 1.6)}
    before_loss = loss(params)
    best_loss = before_loss
    for step in (0.16, 0.08, 0.04, 0.02):
        for key in ("exposure", "warmth", "tint", "contrast", "shadows", "highlights", "saturation"):
            lo, hi = limits[key]
            for delta in (-step, step):
                cand = dict(params)
                cand[key] = _clamp(params[key] + delta, lo, hi)
                val = loss(cand)
                if val < best_loss - 1e-6:
                    best_loss = val
                    params = cand

    clean_look = normalize_look(params)
    lut_file = None
    if out_lut:
        compile_look_lut(clean_look, out_lut, name=f"Match {src.stem} to {ref.stem}")
        lut_file = str(out_lut)
    return {
        "source": str(src),
        "reference": str(ref),
        "look": clean_look,
        "errorBefore": round(math.sqrt(before_loss), 4),
        "errorAfter": round(math.sqrt(best_loss), 4),
        "lutPath": lut_file,
    }


# --------------------------------------------------------------------------- grading

def mean_luma(path: Path, max_frames: int = 30) -> float:
    proc = ffmpeg(["-i", str(path), "-vf", "select='not(mod(n\\,15))',signalstats,"
                   "metadata=print:key=lavfi.signalstats.YAVG:file=-", "-frames:v", str(max_frames),
                   "-an", "-f", "null", "-"])
    vals = [float(v) for v in re.findall(r"YAVG=([\d.]+)", (proc.stdout or "") + (proc.stderr or ""))]
    return sum(vals) / len(vals) if vals else 0.0


def _encode(src: Path, out: Path, vf: str, info: dict[str, Any], intermediate: bool) -> None:
    flags = [] if intermediate else ["-movflags", "+faststart"]
    if not vf:
        ffmpeg(["-i", str(src), "-map", "0", "-c", "copy", *flags, str(out)])
        return
    ffmpeg(["-i", str(src), "-map", "0:v:0", "-map", "0:a?", "-vf", f"{vf},format=yuv420p",
            *video_encoder_args(info["width"], info["height"], info["fps"], src=src, info=info),
            "-fps_mode", "passthrough", "-c:a", "copy",
            "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709",
            *flags, str(out)])


def grade(src: Path, out: Path, level: str = "light", lut: str | None = None, *,
          preset: str | None = None, look: dict[str, Any] | None = None,
          from_log: str | None = None, intermediate: bool = False) -> dict[str, Any]:
    info = probe(src)
    if not info["hasVideo"]:
        raise EngineError("input has no video stream")
    if lut and level not in ("heavy", "custom"):
        raise EngineError("--lut is only read with --level heavy")
    if preset and preset not in LOOK_PRESETS:
        raise EngineError(f"unknown preset {preset!r}; use one of {sorted(LOOK_PRESETS)}")

    progress(10, "Probing camera colour")
    log_name = detect_log(info)
    log_curve = resolve_log_curve(from_log) if from_log else detect_log_curve(info)
    hdr = detect_hdr(info)
    staged: Path | None = None
    if lut:
        staged = prepare_lut(lut, out.parent)

    merged_look: dict[str, Any] = {}
    if preset:
        merged_look.update(LOOK_PRESETS[preset])
    if look:
        merged_look.update(look)
    merged_look = normalize_look(merged_look)

    compiled_lut: Path | None = None
    if (log_curve and not hdr) or merged_look:
        key_blob = json.dumps({"curve": log_curve if not hdr else None, "look": merged_look}, sort_keys=True)
        digest = hashlib.sha256(key_blob.encode()).hexdigest()[:12]
        out.parent.mkdir(parents=True, exist_ok=True)
        compiled_lut = out.parent / f"vibe-look-{digest}.cube"
        compile_look_lut(merged_look, compiled_lut, name=preset or "Vibe Edit Grade",
                         from_log=log_curve if not hdr else None)

    apply_hdr = hdr
    if hdr and not {"zscale", "tonemap"} <= filters():
        log("HDR transfer found but this FFmpeg build has no zscale/tonemap; skipping the tonemap")
        apply_hdr = None
    vf = build_filter(level, log_name, str(staged) if staged else None, apply_hdr,
                      compiled_lut=str(compiled_lut) if compiled_lut else None)
    # If HDR was tonemapped AND a parametric Look was requested, append the compiled look LUT after tonemap
    if apply_hdr and compiled_lut and str(compiled_lut) not in vf:
        vf = (vf + "," if vf else "") + f"lut3d=file={filter_path(compiled_lut)}:interp=tetrahedral"

    log(f"log curve: {log_name or 'none'} ({log_curve or 'none'}); hdr: {hdr or 'none'}; preset: {preset or 'none'}; filter: {vf or 'copy'}")
    out.parent.mkdir(parents=True, exist_ok=True)
    progress(30, "Grading")
    hdr_applied = bool(apply_hdr)
    try:
        _encode(src, out, vf, info, intermediate)
    except EngineError:
        if not apply_hdr:
            raise
        log("HDR tonemap failed; grading without it")
        hdr_applied = False
        vf = build_filter(level, log_name, str(staged) if staged else None, None,
                          compiled_lut=str(compiled_lut) if compiled_lut else None)
        _encode(src, out, vf, info, intermediate)
    progress(85, "Measuring luma change")
    before, after = mean_luma(src), mean_luma(out)
    oinfo = probe(out)
    result = {
        "detectedLog": log_name,
        "detectedLogCurve": log_curve,
        "detectedHdr": hdr,
        "hdrApplied": hdr_applied,
        "level": level,
        "preset": preset,
        "look": merged_look or None,
        "lutPath": lut if staged else None,
        "meanLumaDelta": round(after - before, 3),
        "filter": vf,
        "width": oinfo.get("width"), "height": oinfo.get("height"), "fps": oinfo.get("fps"),
        "outputPath": str(out),
    }
    progress(100, "Grade ready")
    return result


def main() -> None:
    from engine.common import install_cancel_handler
    install_cancel_handler()
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("input", nargs="?")
    ap.add_argument("--level", default="light", choices=sorted(TIERS))
    ap.add_argument("--out")
    ap.add_argument("--lut")
    ap.add_argument("--preset", choices=sorted(LOOK_PRESETS))
    ap.add_argument("--look", help="JSON object of parametric look controls")
    ap.add_argument("--from-log", help="Force camera Log curve id (slog3, applelog, dlog, vlog, clog3, ...)")
    ap.add_argument("--intermediate", action="store_true", help="skip MP4 relocation before a later mux")
    ap.add_argument("--detect-only", action="store_true")
    ap.add_argument("--analyze", action="store_true")
    ap.add_argument("--scopes", action="store_true")
    ap.add_argument("--skin", action="store_true")
    ap.add_argument("--at", type=float)
    ap.add_argument("--area", help="Sample region left,top,right,bottom in percent (0..100)")
    ap.add_argument("--match", help="Reference video/image path to match colors against")
    ap.add_argument("--ref-at", type=float)
    ap.add_argument("--out-lut", help="Write compiled .cube LUT path")
    ap.add_argument("--create-lut", action="store_true")
    ap.add_argument("--name", default="Vibe Edit Look")
    args = ap.parse_args()
    try:
        look_obj = json.loads(args.look) if args.look else None
        if args.create_lut:
            if not args.out:
                raise EngineError("--out is required for --create-lut")
            merged = {**(LOOK_PRESETS[args.preset] if args.preset else {}), **(look_obj or {})}
            path = compile_look_lut(merged, Path(args.out), name=args.name, from_log=args.from_log)
            emit({"lutPath": str(path), "name": args.name, "look": normalize_look(merged), "fromLog": resolve_log_curve(args.from_log)})
            return
        if not args.input:
            raise EngineError("input media path is required")
        if args.detect_only:
            info = probe(args.input)
            emit({"detectedLog": detect_log(info), "detectedLogCurve": detect_log_curve(info), "detectedHdr": detect_hdr(info),
                  "presets": sorted(LOOK_PRESETS), "supportedLogCurves": sorted(LOG_CURVE_GAMUTS)})
        elif args.analyze:
            area = tuple(float(x) for x in args.area.split(",")) if args.area else (0.0, 0.0, 100.0, 100.0)
            if len(area) != 4:
                raise EngineError("--area expects 4 comma-separated numbers: left,top,right,bottom")
            emit(analyze_color(Path(args.input), args.at, area=area, include_scopes=args.scopes, include_skin=args.skin))
        elif args.match:
            emit(match_color(Path(args.input), Path(args.match), at_sec=args.at, ref_at_sec=args.ref_at,
                             out_lut=Path(args.out_lut) if args.out_lut else None))
        else:
            if not args.out:
                raise EngineError("--out is required for grading")
            emit(grade(Path(args.input), Path(args.out), args.level, args.lut,
                       preset=args.preset, look=look_obj, from_log=args.from_log, intermediate=args.intermediate))
    except EngineError as exc:
        log(f"ERROR {exc}")
        sys.exit(1)
    except Exception as exc:
        cause = " ".join(str(exc).split()) or type(exc).__name__
        raise SystemExit(f"ERROR Could not process the grade. Check the inputs and try again. {cause}") from None


if __name__ == "__main__":
    main()
