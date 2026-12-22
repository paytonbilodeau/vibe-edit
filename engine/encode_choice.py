"""Choose the H.264 encoder and the decoder for this computer by a short test, and remember the answer.

A hardware encoder runs at a fixed rate that does not grow with the processor. On a computer with
many fast cores the software encoder can be several times faster at the same picture quality. On a
smaller one the hardware encoder wins and leaves the processor free. Which one wins also depends on
the picture: a clean screen recording is easy work for the software encoder, and camera footage with
grain is not. So a render of a recording is tested on two seconds of that recording, decode
included, and the answer is kept for that kind of recording. A render with no recording (generated
graphics) is tested on a generated clip. Answers live in the library's cache folder and are
measured again after a month, or when FFmpeg or the processor changes.

Switches (environment variables):

  VIBE_ENCODER=auto      Measure and pick. This is the default.
  VIBE_ENCODER=software  Always the software encoder and software decode.
  VIBE_ENCODER=hardware  Always a hardware encoder when one works. On Windows and Linux this is the
                         only way a hardware encoder is used: those encoders are not covered by this
                         project's own checks, so they are opt-in.
  VIBE_NO_HW=1           The same as VIBE_ENCODER=software.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import platform
import re
import shutil
import stat
import sys
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Callable, Iterator

from engine import common
from engine.common import log, run

SOFTWARE = "software"
MODES = ("auto", "software", "hardware")

# Candidate id -> (FFmpeg encoder name, platforms it is tried on). Order is the order of trial.
HARDWARE: dict[str, tuple[str, tuple[str, ...]]] = {
    "videotoolbox": ("h264_videotoolbox", ("macos",)),
    "videotoolbox-bitrate": ("h264_videotoolbox", ("macos",)),
    "nvenc": ("h264_nvenc", ("windows", "linux")),
    "qsv": ("h264_qsv", ("windows", "linux")),
    "amf": ("h264_amf", ("windows", "linux")),
}
# Hardware encoders are measured and used on their own only where this project tests them.
MEASURED_PLATFORMS = ("macos",)

# A cut render only trims and joins, so the encoder sets its speed: software wins when it is
# clearly faster in the test. A render with a filter graph (grade, captions, overlays) shares the
# processor between the filters and the encoder, so software must win the test by more before it
# is used there. Measured on one 14-core computer: 2.9 times faster in the test gave 2.0 to 2.2
# times faster graded and composed 4K renders.
WORKLOADS = ("cut", "filtered")
SOFTWARE_MARGIN = {"cut": 1.25, "filtered": 1.75}

CACHE_NAME = "encoder-choice.json"
CACHE_VERSION = 3
KEEP_SEC = 30 * 86400
KEEP_BUSY_SEC = 86400
KEEP_SOURCES = 200            # answers for kinds of recording kept in the file, newest first
SAMPLE_SEC = 2.0              # how much of a recording the test reads
SAMPLE_MIN_SOURCE_SEC = 20.0  # a shorter recording renders faster than its own test would pay back
LOCK_WAIT_SEC = 60.0          # how long a render waits for another render's encoder test
LOCK_STALE_SEC = 300.0        # a lock left behind by a render that was stopped

_memo: dict[tuple[Any, Any], dict[str, Any]] = {}
_failed: set[str] = set()
_warned: set[str] = set()


def _warn_once(message: str) -> None:
    if message not in _warned:
        _warned.add(message)
        log(message)


# --------------------------------------------------------------------------- settings

def software_args() -> list[str]:
    return ["-c:v", "libx264", "-preset", "veryfast", "-crf", "17", "-pix_fmt", "yuv420p"]


def plain_args() -> list[str]:
    """For an FFmpeg built without libx264."""
    return ["-c:v", "mpeg4", "-q:v", "2", "-pix_fmt", "yuv420p"]


def rate_cap(width: int, height: int, fps: float) -> int:
    """Upper bound in bits per second for a constant-quality NVENC encode.

    Constant quality spends what the picture asks for, and heavy grain asks for several times the
    rate of ordinary footage. The cap stays inside the H.264 level each size is written at.
    """
    return max(8_000_000, min(120_000_000, int(width * height * max(fps, 24.0) * 0.4)))


def candidate_args(cid: str, width: int, height: int, fps: float) -> list[str]:
    """Settings that give about the same picture quality from each encoder."""
    cap = rate_cap(width, height, fps)
    if cid == "videotoolbox":
        # Constant quality with no rate limit. On talking-head footage the average-bitrate mode spends
        # far fewer bits than asked and the picture is softer than the software encoder's. A rate limit
        # is not a ceiling on this encoder: measured at 1080p and 4K it made clean footage about 70 %
        # larger and grainy footage softer (VMAF 70 against the software encoder's 76), while without
        # one the size and the quality stay within a few percent of the software encoder's.
        return ["-c:v", "h264_videotoolbox", "-q:v", "77", "-allow_sw", "1", "-pix_fmt", "yuv420p", "-tag:v", "avc1"]
    if cid == "videotoolbox-bitrate":
        # For Macs whose encoder has no constant-quality mode.
        bits = max(4_000_000, int(width * height * max(fps, 24.0) * 0.2))
        return ["-c:v", "h264_videotoolbox", "-b:v", str(bits), "-maxrate", str(int(bits * 1.5)),
                "-bufsize", str(bits * 2), "-allow_sw", "1", "-pix_fmt", "yuv420p", "-tag:v", "avc1"]
    if cid == "nvenc":
        return ["-c:v", "h264_nvenc", "-preset", "p6", "-tune", "hq", "-rc", "vbr", "-cq", "19", "-b:v", "0",
                "-maxrate", str(cap), "-bufsize", str(cap * 2), "-profile:v", "high", "-pix_fmt", "yuv420p"]
    if cid == "qsv":
        return ["-c:v", "h264_qsv", "-preset", "slow", "-global_quality", "20", "-pix_fmt", "nv12"]
    if cid == "amf":
        return ["-c:v", "h264_amf", "-quality", "quality", "-rc", "cqp", "-qp_i", "18", "-qp_p", "18",
                "-pix_fmt", "yuv420p"]
    return software_args()


_TRUE = ("1", "true", "yes", "on")


def _mode() -> str:
    if (os.environ.get("VIBE_NO_HW") or "").strip().lower() in _TRUE:
        return "software"
    raw = (os.environ.get("VIBE_ENCODER") or "auto").strip().lower()
    if raw in MODES:
        return raw
    _warn_once(f"VIBE_ENCODER={raw} is not auto, software or hardware. Using auto.")
    return "auto"


def _candidates(mode: str | None = None) -> list[str]:
    """Hardware candidates that may be used now, in order of trial."""
    mode = mode or _mode()
    if mode == "software" or (common._PLATFORM not in MEASURED_PLATFORMS and mode != "hardware"):
        return []
    have = common.encoders()
    failed = _failed | _saved_failures()
    return [cid for cid, (name, platforms) in HARDWARE.items()
            if common._PLATFORM in platforms and name in have and cid not in failed]


def _even(value: int, fallback: int) -> int:
    value = int(value or fallback)
    return max(2, value - value % 2)


# --------------------------------------------------------------------------- saved answers

def _busy() -> bool:
    try:
        return os.getloadavg()[0] > (os.cpu_count() or 1) * 0.6
    except (AttributeError, OSError):
        return False


def _machine_key() -> str:
    """Changes when FFmpeg, its encoders or the processor change, so old answers are measured again."""
    binary = shutil.which(common.FFMPEG) or common.FFMPEG
    try:
        stat = os.stat(binary)
        binary = f"{binary}|{stat.st_size}|{int(stat.st_mtime)}"
    except OSError:
        pass
    names = ",".join(sorted(name for name in common.encoders() if "264" in name))
    return f"{binary}|{hashlib.sha1(names.encode()).hexdigest()[:10]}|{os.cpu_count()}|{platform.machine()}"


def cache_file() -> Path:
    """In the library's cache folder. An engine run outside a library keeps it in the temporary folder."""
    home = os.environ.get("VIBE_EDIT_HOME")
    if home:
        return Path(home) / "cache" / CACHE_NAME
    return Path(tempfile.gettempdir()) / "vibe-edit" / CACHE_NAME


_SECTIONS = ("sizes", "sources", "decoders", "failed")


def _load() -> dict[str, dict[str, Any]]:
    """The saved answers for this FFmpeg and processor. Anything unreadable counts as nothing saved."""
    empty: dict[str, dict[str, Any]] = {name: {} for name in _SECTIONS}
    try:
        data = json.loads(cache_file().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return empty
    if not isinstance(data, dict) or data.get("version") != CACHE_VERSION or data.get("machine") != _machine_key():
        return empty
    return {name: data[name] if isinstance(data.get(name), dict) else {} for name in _SECTIONS}


def _save(change: Callable[[dict[str, dict[str, Any]]], None]) -> None:
    """Read the file again, apply one change and replace it, so two renders do not drop each other's answers."""
    path = cache_file()
    tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    try:
        data = _load()
        change(data)
        newest = sorted(data["sources"].items(), key=lambda item: -_number(item[1], "at"))
        data["sources"] = dict(newest[:KEEP_SOURCES])
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp.write_text(json.dumps({"version": CACHE_VERSION, "machine": _machine_key(), **data}, indent=2),
                       encoding="utf-8")
        os.replace(tmp, path)
    except OSError:
        pass  # the measurement still serves this run
    finally:
        try:
            tmp.unlink()
        except OSError:
            pass


def _number(entry: Any, key: str) -> float:
    try:
        value = float(entry.get(key)) if isinstance(entry, dict) else float(entry)
    except (TypeError, ValueError):
        return 0.0
    return value if value == value and abs(value) != float("inf") else 0.0


def _fresh(entry: Any, now: float) -> bool:
    if not isinstance(entry, dict):
        return False
    age = now - _number(entry, "at")
    return -60 < age < (KEEP_BUSY_SEC if entry.get("busy") else KEEP_SEC)


def _speeds(entry: Any) -> dict[str, float] | None:
    """The measured speeds in a saved entry, or None when the entry is not usable."""
    fps = entry.get("fps") if isinstance(entry, dict) else None
    if not isinstance(fps, dict):
        return None
    clean = {cid: _number(speed, "") for cid, speed in fps.items() if cid == SOFTWARE or cid in HARDWARE}
    return {cid: speed for cid, speed in clean.items() if speed > 0}


def _tried(entry: Any) -> list[str]:
    tried = entry.get("tried") if isinstance(entry, dict) else None
    return [cid for cid in tried if isinstance(cid, str)] if isinstance(tried, list) else []


def _saved_failures() -> set[str]:
    key = ("failed", 0)
    if key not in _memo:
        now = time.time()
        _memo[key] = {cid: at for cid, at in _load()["failed"].items()
                      if cid in HARDWARE and -60 < now - _number(at, "") < KEEP_BUSY_SEC}
    return set(_memo[key])


# --------------------------------------------------------------------------- encoder test

def _test_frames(width: int, height: int) -> int:
    return max(36, min(180, round(2.4e8 / max(1, width * height))))


def _sample(src: str | Path | None, info: dict[str, Any] | None, decode: list[str] | None) -> dict[str, Any] | None:
    """The stretch of a recording the test reads, or None when there is no recording worth a test.

    The answer is kept for the kind of recording, not the one file: the same codec, size, pixel
    format and frame rate at about the same data rate. A camera set up the same way is tested once,
    and a clean screen recording at the same size is a different kind because it needs far fewer bits.
    """
    if not src:
        return None
    path = Path(src)
    try:
        size = path.stat().st_size
        if info is None:
            info = common.probe(path)
    except (OSError, common.EngineError):
        return None
    duration = float(info.get("durationSec") or 0.0)
    if not info.get("hasVideo") or duration < SAMPLE_MIN_SOURCE_SEC:
        return None
    decode = list(decode or [])
    rate = float(info.get("fps") or 30.0)
    width, height = int(info.get("width") or 0), int(info.get("height") or 0)
    per_pixel = size * 8 / duration / max(1.0, width * height * rate)
    kind = (f"{info.get('videoCodec')}:{width}x{height}:{info.get('pixFmt')}:{rate:.0f}fps:"
            f"r{round(math.log2(max(per_pixel, 1e-6)))}" + (":hw" if decode else ""))
    return {"path": str(path), "start": max(0.0, min(duration * 0.1, duration - SAMPLE_SEC)), "seconds": SAMPLE_SEC,
            "fps": rate, "width": width, "height": height, "decode": decode, "key": kind}


def _warm(path: str, start: float, seconds: float) -> None:
    """Read the stretch once so the first timed run does not also pay for the disk."""
    try:
        run([common.FFMPEG, "-hide_banner", "-nostdin", "-loglevel", "error", "-ss", f"{start:.3f}",
             "-t", f"{seconds:.1f}", "-i", path, "-map", "0:v:0", "-c", "copy", "-f", "null", "-"],
            check=False, timeout=60)
    except common.EngineError:
        pass


def _encode_seconds(cid: str, width: int, height: int, sample: dict[str, Any] | None, frames: int) -> float | None:
    """Wall time of one test encode of `frames` frames, or None when the encoder fails."""
    if sample:
        rate = sample["fps"]
        source = [*sample["decode"], "-ss", f"{sample['start']:.3f}", "-t", f"{sample['seconds']:.1f}",
                  "-i", sample["path"], "-map", "0:v:0"]
        if (sample["width"], sample["height"]) != (width, height):
            source += ["-vf", f"scale={width}:{height}"]
    else:
        rate = 30.0
        source = ["-f", "lavfi", "-i", f"testsrc2=size={width}x{height}:rate=30"]
    cmd = [common.FFMPEG, "-hide_banner", "-nostdin", "-loglevel", "error", *source, "-frames:v", str(frames), "-an",
           *candidate_args(cid, width, height, rate), "-f", "null", "-"]
    started = time.perf_counter()
    try:
        proc = run(cmd, check=False, timeout=90)
    except common.EngineError:
        return None
    elapsed = time.perf_counter() - started
    return elapsed if proc.returncode == 0 and elapsed > 0 else None


def _steady(first: float, whole: float) -> bool:
    """False when the start-up time is most of the run, so the steady rate would be timing noise."""
    return whole - first >= whole * 0.2


def _time_encode(cid: str, width: int, height: int, sample: dict[str, Any] | None = None,
                 timings: dict[str, tuple[float, float, int]] | None = None) -> float | None:
    """Frames per second for a short encode at this size, or None when the encoder fails.

    With a sample the frames come from that recording, decoded and scaled as a render would. Without
    one they come from a generated clip. Starting an encoder takes a fixed moment that a real render
    pays once, and a hardware encoder takes longer to start, so a one-frame run is timed first and
    taken off: what is compared is the steady rate. The raw times go into `timings` so `measure`
    can compare every encoder by the same rule.
    """
    frames = max(2, round(sample["seconds"] * sample["fps"])) if sample else _test_frames(width, height)
    first = _encode_seconds(cid, width, height, sample, 1)
    if first is None:
        return None
    whole = _encode_seconds(cid, width, height, sample, frames)
    if whole is None:
        return None
    if timings is not None:
        timings[cid] = (first, whole, frames)
    if not _steady(first, whole):  # timing noise on a very fast encode: fall back to the plain rate
        return round(frames / whole, 1)
    return round((frames - 1) / (whole - first), 1)


def _one_rule(fps: dict[str, float], timings: dict[str, tuple[float, float, int]]) -> dict[str, float]:
    """Speeds measured the same way for every encoder.

    The steady rate leaves the start-up time out and the plain rate keeps it in. Mixing the two in one
    comparison favours whichever encoder got the steady rate, so when one encoder was too quick for
    it, every encoder is compared by the plain rate.
    """
    if all(_steady(first, whole) for first, whole, _ in timings.values()):
        return fps
    return {cid: round(timings[cid][2] / timings[cid][1], 1) if cid in timings else speed
            for cid, speed in fps.items()}


@contextmanager
def _measuring() -> Iterator[None]:
    """One encoder test at a time on this computer.

    Two renders that start together would test at the same moment, slow each other and both save a
    wrong answer. The second one waits here, then finds the first one's answer saved. A render never
    fails or waits long because of the lock: after the wait it measures anyway.
    """
    path = cache_file().with_suffix(".lock")
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
    except OSError:
        # A file in place of the cache folder is not a competing render.
        yield
        return
    deadline = time.monotonic() + LOCK_WAIT_SEC
    held = False
    while time.monotonic() < deadline:
        try:
            os.close(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY))
            held = True
            break
        except FileExistsError:
            pass
        except OSError:
            break
        try:
            info = path.lstat()
            if not stat.S_ISREG(info.st_mode):
                break
            if time.time() - info.st_mtime > LOCK_STALE_SEC:
                path.unlink()
                continue
        except FileNotFoundError:
            continue  # the other render released it
        except OSError:
            break  # unreadable or stuck lock, measure without waiting
        time.sleep(0.2)
    try:
        yield
    finally:
        if held:
            try:
                path.unlink()
            except OSError:
                pass


def measure(width: int, height: int, src: str | Path | None = None, info: dict[str, Any] | None = None,
            decode: list[str] | None = None) -> dict[str, Any]:
    """Speed of each working encoder at this size: {"fps": {id: frames per second}, "at": time, "busy": bool}.

    With `src` the test runs on that recording and the answer is kept for that kind of recording.
    `decode` holds the input options the render will use for it.
    """
    width, height = _even(width, 1920), _even(height, 1080)
    sample = _sample(src, info, decode)
    section = "sources" if sample else "sizes"
    name = f"{width}x{height}" + (f"@{sample['key']}" if sample else "")
    key = (section, name)
    if key in _memo:
        return _memo[key]
    entry = _load()[section].get(name)
    now = time.time()
    candidates = _candidates()
    # A saved answer serves only when it tried every encoder that may be used now.
    if _fresh(entry, now) and _speeds(entry) is not None and set(candidates) <= set(_tried(entry)):
        _memo[key] = entry
        return entry
    with _measuring():
        entry = _load()[section].get(name)  # another render may have saved the answer during the wait
        now = time.time()
        if _fresh(entry, now) and _speeds(entry) is not None and set(candidates) <= set(_tried(entry)):
            _memo[key] = entry
            return entry
        busy = _busy()
        if sample and candidates:
            _warm(sample["path"], sample["start"], sample["seconds"])
        fps: dict[str, float] = {}
        timings: dict[str, tuple[float, float, int]] = {}
        for cid in candidates:
            if cid == "videotoolbox-bitrate" and "videotoolbox" in fps:
                continue  # only needed when the constant-quality mode is refused
            speed = _time_encode(cid, width, height, sample, timings)
            if speed:
                fps[cid] = speed
        if fps and "libx264" in common.encoders():
            speed = _time_encode(SOFTWARE, width, height, sample, timings)
            if speed:
                fps[SOFTWARE] = speed
        fps = _one_rule(fps, timings)
        entry = {"fps": fps, "tried": candidates, "at": round(now, 3), "busy": busy or _busy()}
        _memo[key] = entry
        _save(lambda data: data[section].__setitem__(name, entry))
    if fps:
        what = "this recording" if sample else "a generated clip"
        log(f"encoder test at {width}x{height} on {what}: "
            + ", ".join(f"{cid} {speed:.0f} fps" for cid, speed in fps.items()))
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


def _usable(entry: Any, candidates: list[str]) -> dict[str, float]:
    """Saved speeds without encoders that may not be used now (refused in a render, or not offered here)."""
    return {cid: speed for cid, speed in (_speeds(entry) or {}).items() if cid == SOFTWARE or cid in candidates}


def choose(width: int, height: int, workload: str = "filtered", src: str | Path | None = None,
           info: dict[str, Any] | None = None, decode: list[str] | None = None) -> str:
    mode = _mode()
    candidates = _candidates(mode)
    if not candidates:
        return SOFTWARE
    return decide(_usable(measure(width, height, src, info, decode), candidates), workload, mode)


def expected(width: int, height: int, workload: str = "filtered", src: str | Path | None = None,
             info: dict[str, Any] | None = None) -> str:
    """The encoder a render at this size would use, read from the saved answer without running a test."""
    mode = _mode()
    candidates = _candidates(mode)
    if not candidates:
        return SOFTWARE
    width, height = _even(width, 1920), _even(height, 1080)
    name = f"{width}x{height}"
    saved = _load()
    sample = _sample(src, info, None)
    entries = [saved["sources"].get(f"{name}@{sample['key']}")] if sample else []
    for entry in (*entries, _memo.get(("sizes", name)), saved["sizes"].get(name)):
        speeds = _usable(entry, candidates)
        if speeds:
            return decide(speeds, workload, mode)
    return candidates[0]


def encoder_args(width: int, height: int, fps: float, prefer_hw: bool = True, workload: str = "filtered",
                 src: str | Path | None = None, info: dict[str, Any] | None = None,
                 decode: list[str] | None = None) -> list[str]:
    cid = choose(width, height, workload, src, info, decode) if prefer_hw else SOFTWARE
    if cid == SOFTWARE and "libx264" not in common.encoders():
        return plain_args()
    return candidate_args(cid, width, height, fps)


# --------------------------------------------------------------------------- decoder

# Hardware decode is used when it is not slower. It also leaves the processor to the encoder: on one
# 10-bit HEVC recording the software encoder ran a third faster behind the hardware decoder.
DECODE_MARGIN = 1.05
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
    real file and kept per codec, size and pixel format. The stretch is read once before timing so
    neither decoder pays for the disk, and a close result is timed again in the other order.
    FFmpeg returns to software decode by itself when the hardware refuses a stream.
    """
    if common._PLATFORM != "macos" or _mode() == "software" or not info.get("hasVideo"):
        return []
    width, height = int(info.get("width") or 0), int(info.get("height") or 0)
    name = f"{info.get('videoCodec')}:{width}x{height}:{info.get('pixFmt')}"
    key = ("decoders", name)
    hardware = ["-hwaccel", "videotoolbox"]
    if key in _memo:
        return hardware if _memo[key].get("hardware") else []
    entry = _load()["decoders"].get(name)
    now = time.time()
    if _fresh(entry, now) and "hardware" in entry:
        _memo[key] = entry
        return hardware if entry.get("hardware") else []
    with _measuring():
        entry = _load()["decoders"].get(name)
        now = time.time()
        if _fresh(entry, now) and "hardware" in entry:
            _memo[key] = entry
            return hardware if entry.get("hardware") else []
        duration = float(info.get("durationSec") or 0.0)
        start = max(0.0, min(duration * 0.1, duration - DECODE_TEST_SEC))
        busy = _busy()
        _warm(str(src), start, DECODE_TEST_SEC)
        soft = _time_decode(str(src), start, [])
        hard = _time_decode(str(src), start, hardware) if soft else None
        if soft and hard and hard * 0.7 < soft < hard * 1.7:
            again_hard = _time_decode(str(src), start, hardware)
            again_soft = _time_decode(str(src), start, [])
            hard = min(hard, again_hard or hard)
            soft = min(soft, again_soft or soft)
        entry = {"hardware": bool(soft and hard and soft >= hard * DECODE_MARGIN), "softwareSec": soft and round(soft, 3),
                 "hardwareSec": hard and round(hard, 3), "at": round(now, 3), "busy": busy or _busy()}
        _memo[key] = entry
        _save(lambda data: data["decoders"].__setitem__(name, entry))
    if soft and hard:
        log(f"decoder test for {info.get('videoCodec')} {width}x{height}: software {soft:.2f} s, hardware {hard:.2f} s")
    return hardware if entry["hardware"] else []


# --------------------------------------------------------------------------- fallback

_NAMES = {name for name, _ in HARDWARE.values()}
_SIZE_VALUES = ("-b:v", "-maxrate", "-bufsize")
# Words FFmpeg and the encoders use when an encoder will not start or stops part way.
_TROUBLE = ("error", "fail", "cannot", "can't", "could not", "unsupported", "not supported", "no capable",
            "unable", "invalid", "not available")
_OPEN_ERRORS = ("error while opening encoder", "could not open encoder", "error initializing output stream")
_NON_VIDEO_STREAMS = ("aost#", "sost#", "/aac", "/pcm_", "/libmp3", "/libopus", "/flac")
_OUT_STREAM = re.compile(r"output stream\s+#?(\d+):(\d+)")


def encoder_refused(message: str, name: str) -> bool:
    """True when FFmpeg's error text says the hardware encoder `name` would not start or stopped working.

    A render can fail for many reasons a second run cannot cure: a missing file, a full disk, a
    filter error, or a person cancelling it. Only an encoder failure is worth the software encoder.
    """
    text = (message or "").lower()
    if "received signal" in text or "exiting normally" in text:
        return False
    for line in text.splitlines():
        if f"{name} @" in line and any(word in line for word in _TROUBLE):
            return True
        if any(phrase in line for phrase in _OPEN_ERRORS):
            if any(tag in line for tag in _NON_VIDEO_STREAMS):
                continue
            if "vost#" in line:
                return True
            match = _OUT_STREAM.search(line)
            if match:
                out_idx, stream_idx = match.groups()
                if (out_idx, stream_idx) == ("0", "0") or name in line:
                    return True
                continue
            return True
    return False


def failure_summary(message: str, args: list[str] | None = None, limit: int = 600) -> str:
    """Keep the lines that explain why the hardware encoder failed, even when trailing output is long."""
    if not message:
        return ""
    found = _find_block(args) if args else None
    name = HARDWARE[found[2]][0] if found else None
    lines = [line.strip() for line in message.splitlines() if line.strip()]
    picked = [line for line in lines
              if (name and name in line.lower())
              or any(phrase in line.lower() for phrase in _OPEN_ERRORS)]
    if picked:
        return "\n".join(picked)[:limit]
    return message[-limit:]


def _hardware_block(args: list[str], start: int) -> tuple[int, str] | None:
    """End index and candidate id of a block written by candidate_args for a hardware encoder at `start`."""
    for cid in HARDWARE:
        shape = candidate_args(cid, 1920, 1080, 30.0)
        block = args[start:start + len(shape)]
        if len(block) != len(shape):
            continue
        same = True
        for i in range(0, len(shape), 2):
            if block[i] != shape[i]:
                same = False
            elif shape[i] in _SIZE_VALUES and shape[i + 1] != "0":
                same = same and block[i + 1].isdigit()  # these follow the picture size
            elif block[i + 1] != shape[i + 1]:
                same = False
        if same:
            return start + len(shape), cid
    return None


def _find_block(args: list[str]) -> tuple[int, int, str] | None:
    for i in range(len(args) - 1):
        if args[i] == "-c:v" and args[i + 1] in _NAMES:
            found = _hardware_block(args, i)
            if found:
                return i, found[0], found[1]
    return None


def software_fallback(args: list[str]) -> list[str] | None:
    """The same command with its hardware encoder settings swapped for the software encoder.

    Only settings written by this module are swapped. A command that sets its own bitrate for a
    hardware encoder is left alone, because the software settings here would drop that limit.
    """
    found = _find_block(args)
    if not found:
        return None
    start, end, _ = found
    have = common.encoders()
    return [*args[:start], *(software_args() if "libx264" in have else plain_args()), *args[end:]]


def retry_args(args: list[str], message: str) -> list[str] | None:
    """The command to run instead after a failure, or None when a second run would not help.

    A second run is offered only when the first one used hardware settings written here and its
    error names an encoder failure. The refused encoder is then left out for a day.
    """
    found = _find_block(args)
    if not found or not message.startswith("command failed"):
        return None
    if not encoder_refused(message, HARDWARE[found[2]][0]):
        return None
    note_failure(args)
    return software_fallback(args)


def note_failure(args: list[str]) -> None:
    """Stop offering a hardware encoder once a real render refused it: for this run, and for a day after."""
    found = _find_block(args)
    if not found:
        return
    cid = found[2]
    _failed.add(cid)
    _memo.pop(("failed", 0), None)
    now = round(time.time(), 3)
    _save(lambda data: data["failed"].__setitem__(cid, now))


def main() -> None:
    """Print what this computer would use: python3 -m engine.encode_choice [width height [recording]]."""
    width = int(sys.argv[1]) if len(sys.argv) > 2 else 1920
    height = int(sys.argv[2]) if len(sys.argv) > 2 else 1080
    src = sys.argv[3] if len(sys.argv) > 3 else None
    info = common.probe(src) if src else None
    decode = decoder_args(src, info) if src and info else []
    entry = measure(width, height, src, info, decode)
    common.emit({"width": width, "height": height, "fps": entry["fps"], "busy": entry["busy"], "mode": _mode(),
                 "onRecording": bool(_sample(src, info, decode)), "decode": decode,
                 "cut": choose(width, height, "cut", src, info, decode),
                 "filtered": choose(width, height, "filtered", src, info, decode),
                 "cache": str(cache_file())})


if __name__ == "__main__":
    main()
