"""Shared helpers: FFmpeg/ffprobe calls, probing, loudness measurement, encoder choice."""

from __future__ import annotations

import json
import math
import ntpath
import os
import posixpath
import re
import shutil
import subprocess
import sys
from fractions import Fraction
from functools import lru_cache
from pathlib import Path
from typing import Any, Mapping

# Homebrew's plain "ffmpeg" formula has no libass/freetype (no captions or titles); the keg-only
# "ffmpeg-full" formula has them. Prefer an explicit VIBE_* path, then the saved pair, ffmpeg-full and PATH.
FULL_FFMPEG_DIRS = ("/opt/homebrew/opt/ffmpeg-full/bin", "/usr/local/opt/ffmpeg-full/bin")


def app_data_path(platform: str, home: str, env: Mapping[str, str]) -> str:
    """Match the desktop shell's local data folder, including a custom setup location."""
    app_id = "com.vibeeditors.vibeedit"
    if env.get("VIBE_EDIT_APP_DATA"):
        return env["VIBE_EDIT_APP_DATA"]
    if platform == "macos":
        return posixpath.join(home, "Library", "Application Support", app_id)
    if platform == "windows":
        return ntpath.join(env.get("LOCALAPPDATA") or ntpath.join(home, "AppData", "Local"), app_id)
    return posixpath.join(env.get("XDG_DATA_HOME") or posixpath.join(home, ".local", "share"), app_id)


def media_pins(folder: str) -> dict[str, str]:
    try:
        data = json.loads((Path(folder) / "toolchain.json").read_text(encoding="utf-8"))
        if isinstance(data, dict) and all(isinstance(data.get(k), str) and os.path.isfile(data[k])
                                          for k in ("ffmpeg", "ffprobe")):
            return {k: data[k] for k in ("ffmpeg", "ffprobe")}
    except (OSError, ValueError):
        pass
    return {}


def _media_bin(name: str) -> str:
    explicit = os.environ.get("VIBE_" + name.upper())
    if explicit:
        return explicit
    if name in _PINS:
        return _PINS[name]
    for d in FULL_FFMPEG_DIRS:
        p = os.path.join(d, name)
        if os.access(p, os.X_OK):
            return p
    return name


_PLATFORM = "macos" if sys.platform == "darwin" else "windows" if os.name == "nt" else "linux"
_PINS = media_pins(app_data_path(_PLATFORM, str(Path.home()), os.environ))
FFMPEG = _media_bin("ffmpeg")
FFPROBE = _media_bin("ffprobe")


class EngineError(RuntimeError):
    pass


def log(msg: str) -> None:
    """Progress lines go to stderr so stdout stays clean JSON for callers."""
    print(msg, file=sys.stderr, flush=True)


def progress(pct: float, label: str) -> None:
    log(f"PROGRESS {pct:.0f} {label}")


def run(cmd: list[str], *, capture: bool = True, check: bool = True,
        timeout: float | None = None, env: dict[str, str] | None = None) -> subprocess.CompletedProcess:
    try:
        proc = subprocess.run(cmd, stdout=subprocess.PIPE if capture else None,
                              stderr=subprocess.PIPE if capture else None, text=True, timeout=timeout, env=env)
    except subprocess.TimeoutExpired as exc:
        raise EngineError(f"command timed out after {timeout}s: {' '.join(cmd[:6])}") from exc
    if check and proc.returncode != 0:
        tail = (proc.stderr or "")[-2000:]
        raise EngineError(f"command failed ({proc.returncode}): {' '.join(cmd[:6])} ...\n{tail}")
    return proc


def ffmpeg(args: list[str], **kw: Any) -> subprocess.CompletedProcess:
    """Run FFmpeg. A render that a hardware encoder refuses is run once more on the software encoder.

    Only an encoder failure earns the second run. A missing file, a full disk, a filter error or a
    cancelled job fails once, with its own message.
    """
    try:
        return run([FFMPEG, "-hide_banner", "-nostdin", "-y", *args], **kw)
    except EngineError as exc:
        from engine import encode_choice
        retry = encode_choice.retry_args(args, str(exc))
        if retry is None:
            raise
        log("the hardware video encoder refused this render; running it again on the software encoder")
        try:
            return run([FFMPEG, "-hide_banner", "-nostdin", "-y", *retry], **kw)
        except EngineError as second:
            first_reason = encode_choice.failure_summary(str(exc), args)
            raise EngineError(f"{second}\nThe first attempt, on the hardware encoder, failed with:\n"
                              f"{first_reason}") from exc


def which(name: str) -> str | None:
    return shutil.which(name)


def _rate(value: str | None) -> float:
    if not value or value in ("0/0", "N/A"):
        return 0.0
    try:
        return float(Fraction(value))
    except (ValueError, ZeroDivisionError):
        return 0.0


def timeline_rate(video: dict[str, Any]) -> str:
    """Use one clock for planning, rendering and interchange.

    A single irregular frame can shift avg_frame_rate on long proxies. Prefer
    the nominal rate when the difference is less than one part in 10,000.
    Real variable-rate sources can report a very large timebase as r_frame_rate.
    """
    nominal, average = video.get("r_frame_rate"), video.get("avg_frame_rate")
    r, a = _rate(nominal), _rate(average)
    if r > 0 and (a <= 0 or abs(r - a) <= r * 0.0001):
        return nominal
    return average if a > 0 else "30/1"


def probe(path: str | Path) -> dict[str, Any]:
    """Return a compact probe: duration, fps, size, audio info and color tags."""
    out = run([FFPROBE, "-v", "error", "-print_format", "json", "-show_format", "-show_streams", str(path)]).stdout
    data = json.loads(out)
    video = next((s for s in data.get("streams", []) if s.get("codec_type") == "video"), None)
    audio = next((s for s in data.get("streams", []) if s.get("codec_type") == "audio"), None)
    fmt = data.get("format", {})
    info: dict[str, Any] = {
        "path": str(path),
        "durationSec": float(fmt.get("duration") or 0.0),
        "hasVideo": video is not None,
        "hasAudio": audio is not None,
        "raw": data,
    }
    if video:
        info.update({
            "width": int(video.get("width") or 0),
            "height": int(video.get("height") or 0),
            "fps": _rate(timeline_rate(video)),
            "fpsRational": timeline_rate(video),
            "videoCodec": video.get("codec_name"),
            "pixFmt": video.get("pix_fmt"),
            "colorTransfer": video.get("color_transfer"),
            "colorPrimaries": video.get("color_primaries"),
            "colorSpace": video.get("color_space"),
            "videoStart": float(video.get("start_time") or 0.0),
            "videoDuration": float(video.get("duration") or fmt.get("duration") or 0.0),
        })
    if audio:
        info.update({
            "sampleRate": int(audio.get("sample_rate") or 0),
            "channels": int(audio.get("channels") or 0),
            "audioCodec": audio.get("codec_name"),
            "audioStart": float(audio.get("start_time") or 0.0),
            "audioDuration": float(audio.get("duration") or fmt.get("duration") or 0.0),
        })
    return info


@lru_cache(maxsize=4)
def _cached_encoders(ffmpeg_bin: str) -> frozenset[str]:
    out = run([ffmpeg_bin, "-hide_banner", "-encoders"], check=False).stdout or ""
    names = set()
    for line in out.splitlines():
        parts = line.split()
        if len(parts) >= 2 and len(parts[0]) == 6 and parts[0][0] in "VAS":
            names.add(parts[1])
    return frozenset(names)


def encoders() -> set[str]:
    return set(_cached_encoders(FFMPEG))


@lru_cache(maxsize=4)
def _cached_filters(ffmpeg_bin: str) -> frozenset[str]:
    out = run([ffmpeg_bin, "-hide_banner", "-filters"], check=False).stdout or ""
    names = set()
    for line in out.splitlines():
        parts = line.split()
        if len(parts) >= 3 and re.fullmatch(r"[TSC.]{2,3}", parts[0]):
            names.add(parts[1])
    return frozenset(names)


def filters() -> set[str]:
    return set(_cached_filters(FFMPEG))


# What each text filter needs, in words a user can act on.
FILTER_NEEDS = {"ass": "libass", "subtitles": "libass", "drawtext": "text support (libfreetype)"}
SETUP_HINT = "run `vibe-edit setup` to install a full FFmpeg"


def filter_message(name: str, feature: str) -> str:
    return f"{feature} need an FFmpeg build with {FILTER_NEEDS.get(name, name)}; {SETUP_HINT}."


def require_filter(name: str, feature: str) -> None:
    """Fail in one sentence when this FFmpeg cannot run a filter a feature needs."""
    have = filters()
    if have and name not in have:
        raise EngineError(filter_message(name, feature))


_NO_FILTER = re.compile(r"No such filter: '([\w]+)'")


def missing_filter(text: str) -> str | None:
    """The filter an FFmpeg error says is missing, if any."""
    m = _NO_FILTER.search(text or "")
    return m.group(1) if m else None


def video_encoder_args(width: int, height: int, fps: float, prefer_hw: bool = True,
                       workload: str = "filtered", src: str | Path | None = None,
                       info: dict[str, Any] | None = None, decode: list[str] | None = None) -> list[str]:
    """H.264 settings for this computer. The encoder is chosen by a short test encode: see encode_choice.

    workload "cut" is a render whose speed the encoder sets (trim and join only); "filtered" is one
    with a filter graph, where the software encoder is used only when it wins the test by more.
    Pass the recording being rendered as `src` (with its probe `info` and the `decode` input options
    when they are at hand) so the test runs on that footage.
    """
    from engine import encode_choice
    return encode_choice.encoder_args(width, height, fps, prefer_hw=prefer_hw, workload=workload,
                                      src=src, info=info, decode=decode)


def audio_encoder_args(bitrate: str = "320k") -> list[str]:
    if sys.platform == "darwin" and "aac_at" in encoders():
        return ["-c:a", "aac_at", "-b:a", bitrate]
    return ["-c:a", "aac", "-b:a", bitrate]


_LOUDNORM_JSON = re.compile(r"\{[^{}]*\"input_i\"[^{}]*\}", re.S)


def measure_loudness(path: str | Path, start: float | None = None, duration: float | None = None) -> dict[str, float]:
    """Integrated LUFS, true peak (dBTP) and LRA through loudnorm's analysis pass (no output stage)."""
    args: list[str] = []
    if start is not None:
        args += ["-ss", f"{start:.3f}"]
    if duration is not None:
        args += ["-t", f"{duration:.3f}"]
    args += ["-i", str(path), "-vn", "-af", "loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json", "-f", "null", "-"]
    proc = ffmpeg(args)
    match = _LOUDNORM_JSON.search(proc.stderr or "")
    if not match:
        raise EngineError("loudnorm measurement returned no JSON")
    data = json.loads(match.group(0))

    def num(key: str) -> float:
        try:
            return float(data[key])
        except (KeyError, ValueError):
            return float("-inf")

    return {"integratedLufs": num("input_i"), "truePeakDbtp": num("input_tp"), "lra": num("input_lra"),
            "thresholdLufs": num("input_thresh")}


def extract_wav(src: str | Path, dst: str | Path, sr: int = 24000, af: str | None = None) -> Path:
    """Mono analysis audio on the picture's clock: sound that starts late in the file starts late here too."""
    align = f"aresample={sr}:async=1:min_hard_comp=0.01:first_pts=0"
    args = ["-i", str(src), "-vn", "-ac", "1", "-ar", str(sr), "-af", f"{align},{af}" if af else align,
            "-c:a", "pcm_s16le", str(dst)]
    ffmpeg(args)
    return Path(dst)


def strict_json(data: Any, *, indent: int | None = None) -> str:
    """Keep missing measurements explicit without changing the values used for calculations."""
    reasons: dict[str, str] = {}

    def clean(value: Any, key: str) -> Any:
        if isinstance(value, float) and not math.isfinite(value):
            reasons[key] = "No finite measurement was available."
            return None
        if isinstance(value, dict):
            return {k: clean(v, f"{key}.{k}" if key else str(k)) for k, v in value.items()}
        if isinstance(value, (list, tuple)):
            return [clean(v, f"{key}[{i}]") for i, v in enumerate(value)]
        return value

    result = clean(data, "")
    if reasons and isinstance(result, dict):
        result["measurementReasons"] = reasons
    return json.dumps(result, indent=indent, allow_nan=False)


def write_json(path: str | Path, data: Any) -> None:
    Path(path).write_text(strict_json(data, indent=2))


def emit(data: Any) -> None:
    """Final machine-readable result on stdout."""
    print(strict_json(data))


def install_cancel_handler() -> None:
    """Unwind temporary directories when the job runner terminates an engine."""
    import signal
    import threading

    def cancel(signum: int, frame: Any) -> None:
        raise SystemExit(143)

    if threading.current_thread() is threading.main_thread() and signal.getsignal(signal.SIGTERM) == signal.SIG_DFL:
        signal.signal(signal.SIGTERM, cancel)
