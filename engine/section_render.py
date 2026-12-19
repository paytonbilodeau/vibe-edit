"""Reuse verified, closed-GOP pictures across revisions of a cut."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from fractions import Fraction
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
from tempfile import TemporaryDirectory

from engine import common, encode_choice
from engine.common import FFPROBE, EngineError, ffmpeg, log, progress, run

VERSION = 1
Piece = tuple[int, int]


def _key(pieces, encoder, decode, rate, width, height):
    # The parent directory already identifies the recording by path, size and mtime.
    data = [VERSION, pieces, encoder, decode, rate, width, height]
    return hashlib.sha256(json.dumps(data).encode()).hexdigest()


def _count(path: Path) -> int:
    result = run([FFPROBE, "-v", "error", "-select_streams", "v:0", "-count_packets",
                  "-show_entries", "stream=nb_read_packets", "-of", "csv=p=0", str(path)])
    if result.stderr:
        raise ValueError("unreadable picture packets")
    return int(result.stdout.strip())


def _grid(path: Path, info: dict, fps: Fraction) -> tuple[Fraction, int, int]:
    raw = info["raw"]
    video = next(s for s in raw["streams"] if s["codec_type"] == "video")
    if ("mov" not in raw["format"]["format_name"].split(",")
            or video["codec_name"] not in ("h264", "hevc") or video["pix_fmt"] != "yuv420p"
            or video.get("field_order", "unknown") not in ("progressive", "unknown")
            or video.get("tags", {}).get("rotate")
            or any("rotation" in s for s in video.get("side_data_list", []))
            or not 0 <= (info["videoStart"] - float(raw["format"].get("start_time", 0))) * fps < 0.95):
        raise ValueError("unsupported picture format or start time")
    tb = Fraction(video["time_base"])
    step = 1 / (fps * tb)
    if step.denominator != 1 or not 1 <= fps <= 120:
        raise ValueError("unknown frame grid")
    result = run([FFPROBE, "-v", "error", "-select_streams", "v:0", "-show_packets",
                  "-show_entries", "packet=pts,flags", "-of", "csv=p=0", str(path)])
    start_pts = int(video["start_pts"])
    pts, preroll, seen = [], 0, 0
    for line in result.stdout.splitlines():
        stamp, flags = line.split(",")
        t = int(stamp)
        if "C" in flags or (seen == 0 and "K" not in flags):
            raise ValueError("discarded, damaged or incomplete picture")
        seen += 1
        if "D" in flags:
            # An MP4 edit list can carry leading B-frame pre-roll before start_pts.
            if t < start_pts and not pts:
                preroll += 1
                continue
            raise ValueError("discarded, damaged or incomplete picture")
        pts.append(t)
    # B-frames are stored in decode order.
    pts.sort()
    if (result.stderr or not pts or len(pts) + preroll != int(video["nb_frames"])
            or int(video["duration_ts"]) != len(pts) * step
            or any(t != start_pts + i * int(step) for i, t in enumerate(pts))):
        raise ValueError("variable frame rate or missing frames")
    return tb, int(step), len(pts)


def _frames(kept, tb: Fraction, step: int, total: int) -> list[Piece]:
    # trim parses decimal seconds as microseconds and rounds to the nearest stream tick.
    def frame(t):
        ticks = int(Fraction(f"{t:.6f}") / tb + Fraction(1, 2))
        return (ticks + step - 1) // step

    pieces = [(frame(a), frame(b)) for a, b in kept]
    if any(not 0 <= a < b <= total for a, b in pieces):
        raise ValueError("cut falls outside the frame grid")
    return pieces


def _length(pieces: list[Piece]) -> int:
    return sum(b - a for a, b in pieces)


def _plan(pieces: list[Piece], fps: Fraction) -> list[list[Piece]]:
    merged = []
    for a, b in pieces:
        if merged and merged[-1][1] == a:
            a = merged.pop()[0]
        merged.append((a, b))

    # Assign by midpoint to fixed source-time buckets. Deleting a word does not
    # move all subsequent cuts. Split long takes at those same fixed boundaries.
    span = max(1, round(35 * fps))
    groups = []
    previous = None
    for a, b in merged:
        ends = []
        if b - a > 60 * fps:
            ends = range((a // span + 1) * span, b, span)
        for end in [*ends, b]:
            bucket = (a + end) // (2 * span)
            if bucket != previous and (not groups or _length(groups[-1]) >= 12):
                groups.append([])
            groups[-1].append((a, end))
            previous = bucket
            a = end
    if len(groups) > 1 and _length(groups[-1]) < 12:
        tail = groups.pop()
        groups[-1].extend(tail)
    return groups


def _encode(src, dest, pieces, fps, tb, step, encoder, decode, delay):
    inputs, graph, runs = [], [], []
    for a, b in pieces:
        if not runs or a - runs[-1][-1][1] > 2 * fps:
            runs.append([])
        runs[-1].append((a, b))
    labels = []
    for i, group in enumerate(runs):
        # Seek one frame early. Leave half a frame on each trim threshold so
        # rounding the seek to microseconds cannot drop the intended first frame.
        us = int(max(0, group[0][0] - 1) * 1_000_000 / fps)
        offset = int(Fraction(us, 1_000_000) / tb + Fraction(1, 2))
        inputs.extend([*decode, "-ss", f"{us / 1e6:.6f}", "-i", str(src)])
        names = [f"[r{i}_{j}]" for j in range(len(group))]
        graph.append(f"[{i}:v:0]split={len(group)}" + "".join(names))
        for name, (a, b) in zip(names, group):
            start, stop = [float((n * step + delay - offset - step / 2) * tb) for n in (a, b)]
            label = f"[p{len(labels)}]"
            graph.append(f"{name}trim=start={start:.6f}:end={stop:.6f},setpts=PTS-STARTPTS{label}")
            labels.append(label)
    graph.append("".join(labels) + f"concat=n={len(labels)}:v=1:a=0,"
                 f"settb=expr={fps.denominator}/{fps.numerator},setpts=N[vout]")
    ffmpeg(["-xerror", *inputs, "-filter_complex", ";".join(graph), "-map", "[vout]",
            *encoder, "-flags", "+cgop", "-force_key_frames", "0", "-r", str(fps), "-an", str(dest)])
    if _count(dest) != _length(pieces):
        raise ValueError("section frame count mismatch")


def _sound(kept, pieces, fps, fade_ms, wav):
    from engine.cut_engine import filter_graph
    # concat pads sound to picture boundaries. Small synthetic frames reproduce
    # the original timing without decoding or encoding the recording again.
    graph = filter_graph(kept, False, True, fade_ms).rsplit(";", 1)[0]
    labels = []
    for i, (a, b) in enumerate(pieces):
        graph += f";color=s=16x16:r={fps},trim=end_frame={b-a}[v{i}]"
        labels.append(f"[v{i}][a{i}]")
    graph += ";" + "".join(labels) + f"concat=n={len(kept)}:v=1:a=1[picture][sound];[picture]nullsink"
    return graph + (";[sound]asplit=2[aout][awav]" if wav else ";[sound]anull[aout]")


def _cancelled(exc: Exception) -> bool:
    return bool(re.search(r"command failed \((?:-2|-15|130|143)\)|received signal|cancelled", str(exc), re.I))


def _evict(cache, active, per_source, total):
    entries = []
    for path in cache.parent.glob("sections-*/*.mp4"):
        if not re.fullmatch(r"sections-[0-9a-f]{64}", path.parent.name) or path.parent.is_symlink():
            continue
        if not re.fullmatch(r"[0-9a-f]{64}\.mp4", path.name):
            continue
        try:
            stat = path.stat()
        except FileNotFoundError:
            continue
        entries.append((stat.st_mtime_ns, path, stat.st_size))
    entries.sort()
    if total is None:
        # Let a large disk keep several hour-long versions, but leave at
        # least three quarters of available space for exports and other work.
        available = shutil.disk_usage(cache).free + sum(row[2] for row in entries)
        total = min(240_000_000_000, available // 4)
        per_source = total // 2
    for folder, limit in ((cache, per_source), (None, total)):
        candidates = [row for row in entries if folder is None or row[1].parent == folder]
        size = sum(row[2] for row in candidates)
        for row in candidates:
            if size <= limit:
                break
            _, path, length = row
            if path not in active and path.stat().st_nlink == 1:
                path.unlink(missing_ok=True)
                size -= length
                entries.remove(row)


def _pictures(src, cache, work, groups, fps, tb, step, encoder, decode, info):
    paths = [cache / (_key(group, encoder, decode, str(fps), info["width"], info["height"]) + ".mp4")
             for group in groups]
    missing = []
    for i, path in enumerate(paths):
        try:
            if path.is_file() and _count(path) == _length(groups[i]):
                os.utime(path, None)
                continue
        except (EngineError, ValueError, OSError) as exc:
            if _cancelled(exc):
                raise
        missing.append(i)

    def build(i):
        tmp = work / paths[i].name
        delay = round((info["videoStart"] - float(info["raw"]["format"]["start_time"])) / tb)
        _encode(src, tmp, groups[i], fps, tb, step, encoder, decode, delay)
        tmp.replace(paths[i])

    done = len(paths) - len(missing)
    progress(75 + 13 * done / len(paths), f"Reusing {done} of {len(paths)} sections")
    workers = 2 if (os.cpu_count() or 1) >= 8 and "libx264" in encoder else 1
    with ThreadPoolExecutor(max_workers=workers) as pool:
        # As in motion_render, cancellation leaves at most the current pair running.
        for i in range(0, len(missing), workers):
            batch = missing[i:i + workers]
            results = pool.map(build, batch) if workers == 2 else map(build, batch)
            for _ in results:
                done += 1
                progress(75 + 13 * done / len(paths), f"Rendering section {done} of {len(paths)}")
    return paths


def _render(src, kept, out, info, wav, fade_ms, cache):
    fps = Fraction(info["fpsRational"])
    tb, step, total = _grid(src, info, fps)
    pieces = _frames(kept, tb, step, total)
    # Whole-cut concat stretches a piece to the longer stream. Accumulated
    # sub-frame audio overhang can force CFR to duplicate a picture.
    if any(abs(t * fps - n) > 0.0001 for pair, frames in zip(kept, pieces)
           for t, n in zip(pair, frames)):
        raise ValueError("cut is not on frame boundaries")
    groups = _plan(pieces, fps)
    decode = encode_choice.decoder_args(src, info)
    encoder = common.video_encoder_args(info["width"], info["height"], info["fps"],
                                        workload="cut", src=src, info=info, decode=decode)
    if decode or "libx264" not in encoder:
        raise ValueError("hardware seeking or encoding is unverified")
    setting = os.getenv("VIBE_EDIT_SECTION_CACHE_GB")
    limit = max(0, int(float(setting) * 1_000_000_000)) if setting else None
    cache.mkdir(parents=True, exist_ok=True)
    with ExitStack() as stack:
        # Run last, after releasing all temporary links, even on cancellation.
        stack.callback(_trim_cache, cache, limit)
        work = Path(stack.enter_context(TemporaryDirectory(dir=cache)))
        dest = Path(stack.enter_context(TemporaryDirectory(dir=out.parent))) / "cut.mp4"
        sound = Path(stack.enter_context(TemporaryDirectory(dir=wav.parent))) / "cut.wav" if wav else None
        paths = _pictures(src, cache, work, groups, fps, tb, step, encoder, decode, info)
        # Hold the verified files through the join, even if another job evicts
        # or replaces a cache entry while the demuxer is still reading.
        for path in paths:
            os.link(path, work / path.name)
        listing = work / "join.txt"
        listing.write_text("ffconcat version 1.0\n" + "".join(
            f"file '{path.name}'\nduration {float(_length(group)/fps):.9f}\n"
            for path, group in zip(paths, groups)))
        progress(89, "Joining picture and sound")
        args = []
        if info["hasAudio"]:
            args.extend(["-i", str(src), "-filter_complex", _sound(kept, pieces, fps, fade_ms, wav)])
        args.extend(["-f", "concat", "-safe", "0", "-i", str(listing),
                     "-map", "1:v:0" if info["hasAudio"] else "0:v:0", "-c:v", "copy"])
        if info["hasAudio"]:
            args.extend(["-map", "[aout]", *common.audio_encoder_args(), "-ar", "48000"])
        args.extend(["-movflags", "+faststart", str(dest)])
        if sound:
            args.extend(["-map", "[awav]", "-c:a", "pcm_s24le", "-ar", "48000", str(sound)])
        result = ffmpeg(args)
        if re.search(r"non[- ]?monoton", result.stderr, re.I):
            raise ValueError("non-monotonic join timestamps")
        output = common.probe(dest)
        count = _length(pieces)
        if (_count(dest) != count or output["hasAudio"] != info["hasAudio"]
                or abs(output["videoDuration"] * float(fps) - count) > 1):
            raise ValueError("joined duration or frame count mismatch")
        _grid(dest, output, fps)
        if sound:
            sound.replace(wav)
        dest.replace(out)


def _trim_cache(cache, limit):
    try:
        _evict(cache, set(), limit // 2 if limit is not None else None, limit)
    except OSError:
        log("Could not trim the section cache. Check library permissions.")


def try_render(src: Path, kept: list[tuple[float, float]], out: Path, info: dict,
               wav: Path | None, fade_ms: float) -> bool:
    from engine.cut_engine import _cache_file
    mode = os.getenv("VIBE_EDIT_SECTIONS", "auto").lower()
    if (mode == "off" or not info["hasVideo"] or len(kept) < 2 or out.suffix.lower() != ".mp4"
            or (mode != "on" and sum(b - a for a, b in kept) < 45)):
        return False
    try:
        cache = _cache_file(src, "sections")
        if cache is None:
            return False
        _render(src, kept, out, info, wav if info["hasAudio"] else None, fade_ms, cache)
        return True
    except Exception as exc:
        if _cancelled(exc):
            raise
        reason = str(exc).strip() or type(exc).__name__
        log(f"Rendering the whole cut instead: {reason.splitlines()[-1][:160]}")
        return False
