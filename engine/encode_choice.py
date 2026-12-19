"""Choose the H.264 encoder for this computer by a short test encode, and remember the answer.

A hardware encoder runs at a fixed rate that does not grow with the processor. On a computer with
many fast cores the software encoder can be several times faster at the same picture quality. On a
smaller one the hardware encoder wins and leaves the processor free. So the choice is measured for
each output size, kept in the library's cache folder, and measured again after a month or when
FFmpeg or the processor changes.

VIBE_ENCODER overrides the choice: `software`, `hardware`, or `auto` (the default).
VIBE_NO_HW=1 still forces the software encoder.
"""

from __future__ import annotations

import json
import os
import platform
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

from engine import common
from engine.common import log, run

SOFTWARE = "software"

# Candidate id -> (FFmpeg encoder name, platforms it is tried on). Order is the order of trial.
HARDWARE: dict[str, tuple[str, tuple[str, ...]]] = {
    "videotoolbox": ("h264_videotoolbox", ("macos",)),
    "videotoolbox-bitrate": ("h264_videotoolbox", ("macos",)),
    "nvenc": ("h264_nvenc", ("windows", "linux")),
    "qsv": ("h264_qsv", ("windows", "linux")),
    "amf": ("h264_amf", ("windows", "linux")),
}

# A cut render only trims and joins, so the encoder sets its speed: software wins when it is
# clearly faster in the test. A render with a filter graph (grade, captions, overlays) shares the
# processor between the filters and the encoder, so software must win the test by more before it
# is used there. Measured on one 14-core computer: 2.9 times faster in the test gave 2.0 to 2.2
# times faster graded and composed 4K renders.
WORKLOADS = ("cut", "filtered")
SOFTWARE_MARGIN = {"cut": 1.25, "filtered": 1.75}

CACHE_NAME = "encoder-choice.json"
CACHE_VERSION = 1
KEEP_SEC = 30 * 86400
KEEP_BUSY_SEC = 86400

_memo: dict[tuple[Any, int], dict[str, Any]] = {}
_failed: set[str] = set()


def software_args() -> list[str]:
    return ["-c:v", "libx264", "-preset", "veryfast", "-crf", "17", "-pix_fmt", "yuv420p"]


def candidate_args(cid: str, width: int, height: int, fps: float) -> list[str]:
    """Settings that give about the same picture quality from each encoder."""
    if cid == "videotoolbox":
        # Constant quality. On talking-head footage the average-bitrate mode spends far fewer
        # bits than asked and the picture is softer than the software encoder's.
        return ["-c:v", "h264_videotoolbox", "-q:v", "77", "-allow_sw", "1", "-pix_fmt", "yuv420p", "-tag:v", "avc1"]
    if cid == "videotoolbox-bitrate":
        # For Macs whose encoder has no constant-quality mode.
        bits = max(4_000_000, int(width * height * max(fps, 24.0) * 0.2))
        return ["-c:v", "h264_videotoolbox", "-b:v", str(bits), "-maxrate", str(int(bits * 1.5)),
                "-bufsize", str(bits * 2), "-allow_sw", "1", "-pix_fmt", "yuv420p", "-tag:v", "avc1"]
    if cid == "nvenc":
        return ["-c:v", "h264_nvenc", "-preset", "p6", "-tune", "hq", "-rc", "vbr", "-cq", "19", "-b:v", "0",
                "-profile:v", "high", "-pix_fmt", "yuv420p"]
    if cid == "qsv":
        return ["-c:v", "h264_qsv", "-preset", "slow", "-global_quality", "20", "-pix_fmt", "nv12"]
    if cid == "amf":
        return ["-c:v", "h264_amf", "-quality", "quality", "-rc", "cqp", "-qp_i", "18", "-qp_p", "18",
                "-pix_fmt", "yuv420p"]
    return software_args()


def _candidates() -> list[str]:
    have = common.encoders()
    return [cid for cid, (name, platforms) in HARDWARE.items()
            if common._PLATFORM in platforms and name in have and name not in _failed]


def _even(value: int, fallback: int) -> int:
    value = int(value or fallback)
    return max(2, value - value % 2)


def _test_frames(width: int, height: int) -> int:
    return max(36, min(180, round(2.4e8 / max(1, width * height))))


def _time_encode(cid: str, width: int, height: int) -> float | None:
    """Frames per second for a short generated clip at this size, or None when the encoder fails."""
    frames = _test_frames(width, height)
    cmd = [common.FFMPEG, "-hide_banner", "-nostdin", "-loglevel", "error", "-f", "lavfi", "-i",
           f"testsrc2=size={width}x{height}:rate=30", "-frames:v", str(frames), "-an",
           *candidate_args(cid, width, height, 30.0), "-f", "null", "-"]
    started = time.perf_counter()
    try:
        proc = run(cmd, check=False, timeout=90)
    except common.EngineError:
        return None
    elapsed = time.perf_counter() - started
    if proc.returncode != 0 or elapsed <= 0:
        return None
    return round(frames / elapsed, 1)


def _busy() -> bool:
    try:
        return os.getloadavg()[0] > (os.cpu_count() or 1) * 0.6
    except (AttributeError, OSError):
        return False


def _machine_key() -> str:
    try:
        stat = os.stat(common.FFMPEG)
        binary = f"{common.FFMPEG}|{stat.st_size}|{int(stat.st_mtime)}"
    except OSError:
        binary = common.FFMPEG
    return f"{binary}|{os.cpu_count()}|{platform.machine()}"


def cache_file() -> Path:
    """In the library's cache folder. An engine run outside a library keeps it in the temporary folder."""
    home = os.environ.get("VIBE_EDIT_HOME")
    if home:
        return Path(home) / "cache" / CACHE_NAME
    return Path(tempfile.gettempdir()) / "vibe-edit" / CACHE_NAME


def _read_cache() -> dict[str, Any]:
    try:
        data = json.loads(cache_file().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(data, dict) or data.get("version") != CACHE_VERSION or data.get("machine") != _machine_key():
        return {}
    sizes = data.get("sizes")
    return sizes if isinstance(sizes, dict) else {}


def _write_cache(sizes: dict[str, Any]) -> None:
    path = cache_file()
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
        tmp.write_text(json.dumps({"version": CACHE_VERSION, "machine": _machine_key(), "sizes": sizes}, indent=2),
                       encoding="utf-8")
        os.replace(tmp, path)
    except OSError:
        pass  # the measurement still serves this run


def measure(width: int, height: int) -> dict[str, Any]:
    """Speed of each working encoder at this size: {"fps": {id: frames per second}, "at": time, "busy": bool}."""
    width, height = _even(width, 1920), _even(height, 1080)
    key = (width, height)
    if key in _memo:
        return _memo[key]
    name = f"{width}x{height}"
    sizes = _read_cache()
    entry = sizes.get(name)
    now = time.time()
    if isinstance(entry, dict) and isinstance(entry.get("fps"), dict):
        age = now - float(entry.get("at") or 0)
        if -60 < age < (KEEP_BUSY_SEC if entry.get("busy") else KEEP_SEC):
            _memo[key] = entry
            return entry
    busy = _busy()
    fps: dict[str, float] = {}
    for cid in _candidates():
        if cid == "videotoolbox-bitrate" and "videotoolbox" in fps:
            continue  # only needed when the constant-quality mode is refused
        speed = _time_encode(cid, width, height)
        if speed:
            fps[cid] = speed
    if fps and "libx264" in common.encoders():
        speed = _time_encode(SOFTWARE, width, height)
        if speed:
            fps[SOFTWARE] = speed
    entry = {"fps": fps, "at": round(now, 3), "busy": busy or _busy()}
    _memo[key] = entry
    sizes[name] = entry
    _write_cache(sizes)
    if fps:
        log("encoder test at " + name + ": " + ", ".join(f"{cid} {speed:.0f} fps" for cid, speed in fps.items()))
    return entry


def decide(fps: dict[str, float], workload: str = "filtered", mode: str = "auto") -> str:
    """The candidate to use, given measured speeds. Pure, so the rule can be tested."""
    hardware = {cid: speed for cid, speed in fps.items() if cid != SOFTWARE and speed}
    if mode == "software" or not hardware:
        return SOFTWARE
    best = max(hardware, key=lambda cid: hardware[cid])
    if mode == "hardware":
        return best
    software = fps.get(SOFTWARE) or 0.0
    margin = SOFTWARE_MARGIN.get(workload, SOFTWARE_MARGIN["filtered"])
    return SOFTWARE if software >= hardware[best] * margin else best


def _mode() -> str:
    if os.environ.get("VIBE_NO_HW") == "1":
        return "software"
    mode = (os.environ.get("VIBE_ENCODER") or "auto").strip().lower()
    return mode if mode in ("auto", "software", "hardware") else "auto"


def choose(width: int, height: int, workload: str = "filtered") -> str:
    mode = _mode()
    if mode == "software" or not _candidates():
        return SOFTWARE
    return decide(measure(width, height)["fps"], workload, mode)


def expected(width: int, height: int, workload: str = "filtered") -> str:
    """The encoder a render at this size would use, read from the saved answer without running a test."""
    mode = _mode()
    candidates = _candidates()
    if mode == "software" or not candidates:
        return SOFTWARE
    width, height = _even(width, 1920), _even(height, 1080)
    entry = _memo.get((width, height)) or _read_cache().get(f"{width}x{height}")
    if isinstance(entry, dict) and isinstance(entry.get("fps"), dict) and entry["fps"]:
        return decide(entry["fps"], workload, mode)
    return candidates[0]


def encoder_args(width: int, height: int, fps: float, prefer_hw: bool = True, workload: str = "filtered") -> list[str]:
    have = common.encoders()
    cid = choose(width, height, workload) if prefer_hw else SOFTWARE
    if cid == SOFTWARE and "libx264" not in have:
        return ["-c:v", "mpeg4", "-q:v", "2", "-pix_fmt", "yuv420p"]
    return candidate_args(cid, width, height, fps)


# --------------------------------------------------------------------------- decoder

DECODE_MARGIN = 1.2
DECODE_TEST_SEC = 2.0


def _time_decode(src: str, start: float, extra: list[str]) -> float | None:
    cmd = [common.FFMPEG, "-hide_banner", "-nostdin", "-loglevel", "error", *extra, "-ss", f"{start:.3f}",
           "-t", f"{DECODE_TEST_SEC:.1f}", "-i", src, "-map", "0:v:0", "-an", "-f", "null", "-"]
    started = time.perf_counter()
    try:
        proc = run(cmd, check=False, timeout=90)
    except common.EngineError:
        return None
    elapsed = time.perf_counter() - started
    return elapsed if proc.returncode == 0 and elapsed > 0 else None


def decoder_args(src: str | Path, info: dict[str, Any]) -> list[str]:
    """Input options that decode this kind of source fastest here: hardware decode only when it is measured faster.

    The answer depends on the codec. On one Mac the hardware decoder is several times slower than
    software for 4K H.264 and clearly faster for 10-bit HEVC, so it is timed on two seconds of the
    real file and kept per codec, size and pixel format. FFmpeg returns to software decode by
    itself when the hardware refuses a stream.
    """
    if common._PLATFORM != "macos" or _mode() == "software" or not info.get("hasVideo"):
        return []
    width, height = int(info.get("width") or 0), int(info.get("height") or 0)
    name = f"decode:{info.get('videoCodec')}:{width}x{height}:{info.get('pixFmt')}"
    key = (name, 0)
    hardware = ["-hwaccel", "videotoolbox"]
    if key in _memo:
        return hardware if _memo[key].get("hardware") else []
    sizes = _read_cache()
    entry = sizes.get(name)
    now = time.time()
    if isinstance(entry, dict) and "hardware" in entry:
        age = now - float(entry.get("at") or 0)
        if -60 < age < (KEEP_BUSY_SEC if entry.get("busy") else KEEP_SEC):
            _memo[key] = entry
            return hardware if entry.get("hardware") else []
    duration = float(info.get("durationSec") or 0.0)
    start = max(0.0, min(duration * 0.1, duration - DECODE_TEST_SEC))
    busy = _busy()
    soft = _time_decode(str(src), start, [])
    hard = _time_decode(str(src), start, hardware) if soft else None
    entry = {"hardware": bool(soft and hard and soft >= hard * DECODE_MARGIN), "softwareSec": soft and round(soft, 3),
             "hardwareSec": hard and round(hard, 3), "at": round(now, 3), "busy": busy or _busy()}
    _memo[key] = entry
    sizes[name] = entry
    _write_cache(sizes)
    if soft and hard:
        log(f"decoder test for {info.get('videoCodec')} {width}x{height}: software {soft:.2f} s, hardware {hard:.2f} s")
    return hardware if entry["hardware"] else []


# --------------------------------------------------------------------------- fallback

_NAMES = {name for name, _ in HARDWARE.values()}


_SIZE_VALUES = ("-b:v", "-maxrate", "-bufsize")


def _hardware_block(args: list[str], start: int) -> int | None:
    """End index of a block written by candidate_args for a hardware encoder that starts at `start`."""
    for cid in HARDWARE:
        shape = candidate_args(cid, 1920, 1080, 30.0)
        block = args[start:start + len(shape)]
        if len(block) != len(shape):
            continue
        same = True
        for i in range(0, len(shape), 2):
            if block[i] != shape[i]:
                same = False
            elif cid == "videotoolbox-bitrate" and shape[i] in _SIZE_VALUES:
                same = same and block[i + 1].isdigit()  # these follow the picture size
            elif block[i + 1] != shape[i + 1]:
                same = False
        if same:
            return start + len(shape)
    return None


def software_fallback(args: list[str]) -> list[str] | None:
    """The same command with its hardware encoder settings swapped for the software encoder.

    Only settings written by this module are swapped. A command that sets its own bitrate for a
    hardware encoder is left alone, because the software settings here would drop that limit.
    """
    if "libx264" not in common.encoders():
        return None
    for i in range(len(args) - 1):
        if args[i] == "-c:v" and args[i + 1] in _NAMES:
            end = _hardware_block(args, i)
            if end is not None:
                return [*args[:i], *software_args(), *args[end:]]
    return None


def note_failure(args: list[str]) -> None:
    """Stop offering a hardware encoder for the rest of this run once a real render refused it."""
    for i in range(len(args) - 1):
        if args[i] == "-c:v" and args[i + 1] in _NAMES:
            _failed.add(args[i + 1])


def main() -> None:
    """Print what this computer would use: python3 -m engine.encode_choice [width height]."""
    width = int(sys.argv[1]) if len(sys.argv) > 2 else 1920
    height = int(sys.argv[2]) if len(sys.argv) > 2 else 1080
    entry = measure(width, height)
    common.emit({"width": width, "height": height, "fps": entry["fps"], "busy": entry["busy"],
                 "mode": _mode(), "cut": choose(width, height, "cut"), "filtered": choose(width, height, "filtered"),
                 "cache": str(cache_file())})


if __name__ == "__main__":
    main()
