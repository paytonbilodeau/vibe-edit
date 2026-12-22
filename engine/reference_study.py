"""Sample a local video for an original style study. All media stays in memory."""

from __future__ import annotations

import argparse
import base64
import json
import math
import subprocess
import sys
import time
from array import array
from pathlib import Path
from statistics import median
from typing import Any

from engine.common import EngineError, FFMPEG, FFPROBE, emit, install_cancel_handler, log
from engine.inspect_media import _display_aspect, sheet_cell

FPS = 8
SAMPLE_RATE = 8000
WINDOW_LENGTHS = (4, 4, 8, 4, 4)
MAX_SECONDS = sum(WINDOW_LENGTHS)
MAX_STILLS = 12
EXTENSIONS = {".mp4", ".m4v", ".mov", ".mkv", ".webm", ".avi", ".mxf", ".mts", ".m2ts", ".mpg", ".mpeg", ".ogv"}
# A file: protocol restriction alone still allows local playlists and concat scripts.
INPUT_FLAGS = [
    "-protocol_whitelist", "file", "-format_whitelist", "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mxf,mpegts,mpeg,ogg",
    "-max_streams", "64", "-max_pixels", "35500000", "-probesize", "5000000", "-analyzeduration", "3000000", "-threads", "2",
]


def _local_file(name: str) -> Path:
    def local(p: Path) -> bool:
        return (p.is_absolute() and not str(p).startswith(("//", "\\\\")) and ".." not in p.parts
                and ":" not in str(p)[len(p.anchor):] and p.suffix.lower() in EXTENSIONS)

    path = Path(name)
    if (any(ord(c) < 32 for c in name) or not local(path) or path.is_symlink()
            or not path.is_file() or not path.stat().st_size):
        raise EngineError("Choose a nonempty local video file by its absolute path.")
    resolved = path.resolve(strict=True)
    if not local(resolved):
        raise EngineError("Choose a local video file.")
    return resolved


def _run(command: list[str], deadline: float, data: bytes | None = None) -> bytes:
    # Keep child processes in the engine's group for cancellation. Discard source metadata and decoder logs.
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise EngineError("Reference analysis timed out. Try a shorter range.")
    try:
        result = subprocess.run(command, input=data, stdin=subprocess.DEVNULL if data is None else None,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=min(20, remaining))
    except subprocess.TimeoutExpired as exc:
        raise EngineError("Reference analysis timed out. Choose a shorter range or a smaller local copy.") from exc
    except OSError as exc:
        raise EngineError("Check that FFmpeg and ffprobe are installed and executable.") from exc
    if result.returncode:
        raise EngineError("Could not decode the local video. Use a self-contained video such as MP4 or WebM.")
    return result.stdout


def _probe(file: Path, deadline: float) -> dict[str, Any]:
    entries = ("stream=index,codec_type,width,height,duration,sample_aspect_ratio,start_time"
               ":stream_disposition=attached_pic:stream_side_data=rotation:format=duration,start_time")
    info = json.loads(_run([FFPROBE, "-v", "error", *INPUT_FLAGS, "-show_entries", entries,
                            "-of", "json", "-i", str(file)], deadline))
    streams = info.get("streams", [])
    video = next((s for s in streams if s.get("codec_type") == "video" and not s.get("disposition", {}).get("attached_pic")), None)
    if not video or not video.get("width") or not video.get("height"):
        raise EngineError("The reference needs a video track. A cover image alone cannot establish timing.")
    audio = next((s for s in streams if s.get("codec_type") == "audio"), None)
    container = info.get("format", {})
    epoch = float(container.get("start_time", 0))
    offset = max(0.0, float(video.get("start_time", epoch)) - epoch)
    duration = float(video["duration"]) if video.get("duration") else float(container.get("duration", 0)) - offset
    if not math.isfinite(duration) or not 0 < duration <= 86400 or not math.isfinite(offset):
        raise EngineError("Choose a video with a known duration of at most 24 hours.")
    aspect = _display_aspect({**video, "raw": {"streams": [video]}})
    return {"duration": duration, "offset": offset, "video": video["index"], "aspect": aspect,
            "audio": audio["index"] if audio else None,
            "audioStart": float(audio.get("start_time", epoch)) - epoch - offset if audio else None}


def _ranges(start: float, end: float) -> list[tuple[float, float]]:
    """Include both ends. Never infer motion, cuts or holds between noncontiguous samples."""
    span = end - start
    if span <= MAX_SECONDS:
        return [(start, end)]
    # Place the longer middle window across the exact midpoint, even on very long videos.
    gap = (span - MAX_SECONDS) / (len(WINDOW_LENGTHS) - 1)
    ranges = []
    for length in WINDOW_LENGTHS:
        ranges.append((start, start + length))
        start += length + gap
    return ranges


def _db(amplitude: float) -> float:
    return round(20 * math.log10(max(1, amplitude) / 32768), 1)


def _sound(raw: bytes, start: float) -> dict[str, Any]:
    if not raw:
        return {"status": "no_samples"}
    samples = array("h", raw)
    if sys.byteorder != "little":
        samples.byteswap()
    step = SAMPLE_RATE // 10
    levels = []
    energy = 0
    for i in range(0, len(samples), step):
        chunk = samples[i:i + step]
        power = sum(x * x for x in chunk)
        levels.append(_db(math.sqrt(power / len(chunk))))
        energy += power
    end = start + len(samples) / SAMPLE_RATE
    quiet = []
    rises = []
    since = None
    for i, level in enumerate(levels + [0]):
        at = min(start + i / 10, end)
        if level < -40:
            if since is None:
                since = at
        elif since is not None:
            if at - since >= 0.3 - 1e-6:
                quiet.append([round(since, 3), round(at, 3)])
            since = None
        if 0 < i < len(levels) and level >= -30 and level - levels[i - 1] >= 9:
            rises.append({"atSec": round(at, 3), "riseDb": round(level - levels[i - 1], 1)})
    return {"status": "measured", "startSec": round(start, 3), "endSec": round(end, 3),
            "rmsDbfs": _db(math.sqrt(energy / len(samples))), "peakDbfs": _db(max(map(abs, samples))),
            "quietSpansSec": quiet, "levelRises": rises}


def _visual(grid: bytes, at: float) -> dict[str, Any]:
    """Use the same 36 by 24 RGB grid for each point, independent of image attachment."""
    colors: dict[int, list[int]] = {}
    luma = []
    edges = [0] * 9
    for i, (r, g, b) in enumerate(zip(grid[::3], grid[1::3], grid[2::3])):
        key = (r // 32) * 64 + (g // 32) * 8 + b // 32
        bucket = colors.setdefault(key, [0, 0, 0, 0])
        bucket[0] += 1
        bucket[1] += r
        bucket[2] += g
        bucket[3] += b
        y = (54 * r + 183 * g + 19 * b) // 256
        luma.append(y)
        if (i % 36 and abs(y - luma[i - 1]) >= 32) or (i >= 36 and abs(y - luma[i - 36]) >= 32):
            edges[(i // 36 // 8) * 3 + (i % 36 // 12)] += 1
    swatches = []
    for count, *rgb in sorted(colors.values(), reverse=True)[:3]:
        swatches.append({"hex": "#" + "".join(f"{round(v / count):02X}" for v in rgb),
                         "sharePct": round(count * 100 / len(luma), 1)})
    return {"atSec": round(at, 3), "meanLuma255": round(sum(luma) / len(luma)),
            "swatches": swatches, "edgePct3x3": [round(n * 100 / 96) for n in edges]}


def _cuts(deltas: list[float], start: float) -> list[dict[str, float]]:
    # A spike relative to its neighbours is more useful than flagging every frame of a pan.
    cuts = []
    for i, change in enumerate(deltas):
        nearby = deltas[max(0, i - 4):i] + deltas[i + 1:i + 5]
        if change < max(0.12, 2.4 * median(nearby or [0])):
            continue
        if (i and deltas[i - 1] >= change) or (i + 1 < len(deltas) and deltas[i + 1] > change):
            continue
        cuts.append({"atSec": round(start + (i + 1) / FPS, 3), "rgbDeltaPct": round(100 * change, 1)})
    return cuts


def _picture(raw: bytes, size: tuple[int, int], start: float, still_count: int,
             stills: list[bytes] | None) -> dict[str, Any]:
    w, h = size
    stride = w * h * 3
    count = len(raw) // stride
    if not count or len(raw) % stride:
        raise EngineError("No complete video frames in this range. Check the clip or choose another range.")
    indices = {round(i * (count - 1) / (still_count - 1)) for i in range(still_count)}
    positions = [3 * (int((y + 0.5) * h / 24) * w + int((x + 0.5) * w / 36)) for y in range(24) for x in range(36)]
    previous = None
    deltas = []
    points = []
    for i in range(count):
        frame = raw[i * stride:(i + 1) * stride]
        grid = b"".join(frame[k:k + 3] for k in positions)
        if previous is not None:
            deltas.append(sum(abs(a - b) for a, b in zip(previous, grid)) / (255 * len(grid)))
        if i in indices:
            points.append(_visual(grid, start + i / FPS))
            if stills is not None:
                stills.append(frame)
        previous = grid
    cuts = _cuts(deltas, start)
    cut_times = {c["atSec"] for c in cuts}
    # Point the host at smaller changes worth inspecting, such as a caption or a moving control.
    changes = [(delta, round(start + i / FPS, 3)) for i, delta in enumerate(deltas, 1)
               if delta >= 0.01 and round(start + i / FPS, 3) not in cut_times]
    peak = None
    if changes:
        delta, at = max(changes)
        peak = {"atSec": at, "rgbDeltaPct": round(delta * 100, 1)}
    return {"frames": count, "cutCandidates": cuts, "visuals": points, "largestOtherChange": peak,
            "medianFrameDeltaPct": round(100 * median(deltas), 2) if deltas else None}


def _window(file: Path, info: dict[str, Any], size: tuple[int, int], start: float, end: float,
            still_count: int, stills: list[bytes] | None, deadline: float) -> dict[str, Any]:
    def decode(at: float, stream: int, options: list[str]) -> bytes:
        # An explicit zero seek can discard the AAC priming packet and shift the sound evidence.
        seek = at + info["offset"]
        args = ["-ss", f"{seek:.6f}"] if seek else []
        return _run([FFMPEG, "-v", "error", "-nostdin", "-filter_threads", "1", *INPUT_FLAGS,
                     *args, "-i", str(file), "-t", f"{end - at:.6f}",
                     "-map", f"0:{stream}", "-threads", "1", *options, "pipe:1"], deadline)

    limit = math.ceil((end - start) * FPS - 1e-7)
    frames = decode(start, info["video"], [
        "-vf", f"fps={FPS}:start_time=0:round=up,scale={size[0]}:{size[1]}:flags=area",
        "-pix_fmt", "rgb24", "-frames:v", str(limit), "-f", "rawvideo",
    ])
    picture = _picture(frames, size, start, still_count, stills)
    del frames
    stop = min(end, start + picture["frames"] / FPS)
    sound = {"status": "no_track"}
    if info["audio"] is not None:
        at = max(start, info["audioStart"])
        sound = _sound(decode(at, info["audio"], [
            "-ac", "1", "-ar", str(SAMPLE_RATE), "-c:a", "pcm_s16le", "-f", "s16le",
        ]) if at < end else b"", at)
    return {"startSec": round(start, 3), "endSec": round(stop, 3), **picture, "sound": sound}


def _sheet(stills: list[bytes], size: tuple[int, int], deadline: float) -> dict[str, Any]:
    w, h = size
    columns = min(len(stills), 4 if h > w else 3)
    rows = math.ceil(len(stills) / columns)
    jpeg = _run([FFMPEG, "-v", "error", "-nostdin", "-f", "rawvideo", "-pix_fmt", "rgb24",
                 "-s", f"{w}x{h}", "-i", "pipe:0", "-vf", f"tile={columns}x{rows}:padding=2",
                 "-frames:v", "1", "-threads", "1", "-q:v", "3", "-f", "mjpeg", "pipe:1"],
                deadline, b"".join(stills))
    if not jpeg or len(jpeg) > 1_500_000:
        raise EngineError("Could not prepare the reference sheet. Try the text-only study.")
    return {"sheet": {"columns": columns, "rows": rows, "order": "visuals in source order, left to right then down"},
            "sheetJpegBase64": base64.b64encode(jpeg).decode("ascii")}


def _pacing(windows: list[dict[str, Any]]) -> dict[str, Any]:
    intervals = []
    cuts = 0
    for window in windows:
        times = [c["atSec"] for c in window["cutCandidates"]]
        cuts += len(times)
        intervals.extend(b - a for a, b in zip(times, times[1:]))
    return {"candidateCount": cuts, "completeIntervals": len(intervals),
            "medianBetweenCutsSec": round(median(intervals), 3) if intervals else None}


def study(reference_path: str, start: float = 0, end: float | None = None, include_image: bool = False) -> dict[str, Any]:
    deadline = time.monotonic() + 75
    file = _local_file(reference_path)
    info = _probe(file, deadline)
    if end is None:
        end = info["duration"]
    if not 0 <= start < end <= info["duration"] or end - start < 1 / FPS:
        raise EngineError("Choose a range inside the reference at least 0.125 seconds long.")
    ranges = _ranges(start, end)
    size = sheet_cell(info["aspect"])
    stills: list[bytes] | None = [] if include_image else None
    windows = []
    for a, b in ranges:
        count = MAX_STILLS if len(ranges) == 1 else round((b - a) * MAX_STILLS / MAX_SECONDS)
        windows.append(_window(file, info, size, a, b, count, stills, deadline))
    sampled = sum(w["endSec"] - w["startSec"] for w in windows)
    report = {
        "durationSec": round(info["duration"], 3), "displayAspect": round(info["aspect"], 4),
        "sampling": {"startSec": round(start, 3), "endSec": round(end, 3), "sampledSec": round(sampled, 3),
                     "fps": FPS, "windowCount": len(windows), "unobservedSec": round(max(0, end - start - sampled), 3)},
        "pacing": _pacing(windows), "windows": windows,
        "limits": [
            "Times are approximate seconds from the video track start at 8 fps. Never infer cuts or holds across gaps.",
            "Cut candidates are abrupt RGB changes. Flashes or motion can trigger them. Gradual or similar shots may be missed.",
            "Swatches are approximate image colors, especially for HDR. Edge percentages run left to right, top to bottom. Low detail does not prove free space.",
            "First audio track only, 8 kHz mono. Quiet spans stay below -40 dBFS for 0.3 s or more. Rises gain at least 9 dB in 100 ms to -30 dBFS or louder. Levels bottom out at -90.3 dBFS.",
        ],
        "handoff": [
            "Compare recurring choices with isolated events. Cite times and mark unseen or unheard details as unknown.",
            "Check framing, caption holds, motion and sound against the creator's message. Level rises alone cannot identify effects, music or speech.",
            "Test an original treatment on the creator's material. Use vibe-edit-reverse-style and vibe-edit-style-lock, then vibe_save_style_pack only on request.",
        ],
    }
    if stills:
        report.update(_sheet(stills, size, deadline))
    return report


def main() -> None:
    install_cancel_handler()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("reference")
    parser.add_argument("--start", type=float, default=0)
    parser.add_argument("--end", type=float)
    parser.add_argument("--include-image", action="store_true")
    args = parser.parse_args()
    try:
        emit(study(args.reference, args.start, args.end, args.include_image))
    except EngineError as exc:
        log(str(exc))
        raise SystemExit(1)
    except (OSError, ValueError, KeyError, TypeError, OverflowError, RuntimeError):
        log("Could not read this video. Check its format, location and permissions.")
        raise SystemExit(1)


if __name__ == "__main__":
    main()
