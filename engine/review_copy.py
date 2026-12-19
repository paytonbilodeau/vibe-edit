"""Make a lightweight copy of a staged export without changing the original."""

import argparse
from pathlib import Path

from . import common, encode_choice
from .common import EngineError, emit, encoders, ffmpeg, log, probe


PHONE_LIMIT = 30_000_000


def _video(source: Path, out: Path, edge: int, bits: int, audio: list[str]) -> None:
    # Scale the short edge so portrait and landscape copies keep their framing.
    scale = f"scale=if(gt(iw\\,ih)\\,-2\\,{edge}):if(gt(iw\\,ih)\\,{edge}\\,-2)"
    available = encoders()
    mode = encode_choice._mode()
    allow_hw = mode == "hardware" or (mode == "auto" and common._PLATFORM == "macos")
    codecs = [
        codec for codec in ("h264_videotoolbox", "h264_nvenc", "h264_qsv", "h264_amf") if codec in available
    ] if allow_hw else []
    if "libx264" in available:
        codecs.append("libx264")
    if not codecs:
        raise EngineError("No H.264 encoder found. Install FFmpeg with libx264.")
    for codec in codecs:
        try:
            ffmpeg(["-i", str(source), "-map", "0:v:0", "-vf", scale, "-c:v", codec,
                    *(["-preset", "veryfast"] if codec == "libx264" else []),
                    "-pix_fmt", "yuv420p", "-b:v", str(bits), "-maxrate", str(bits),
                    "-bufsize", str(bits * 2), *audio, "-movflags", "+faststart", str(out)])
            return
        except EngineError:
            if codec == codecs[-1]:
                raise
            log(f"{codec} unavailable. Trying the next H.264 encoder.")


def make_copy(source: Path, out: Path, preset: str) -> dict:
    info = probe(source)
    duration = info["durationSec"]
    if duration <= 0 or not info["hasVideo"]:
        raise EngineError("Missing video or duration. Render a version first.")
    phone = preset == "phone"
    # Leave room for the container and bitrate variation. Verify the actual bytes below.
    budget = int(PHONE_LIMIT * 0.9 * 8 / duration)
    audio_bits = (96_000 if phone else 128_000) if info["hasAudio"] else 0
    video_bits = min(2_000_000, budget - audio_bits) if phone else 10_000_000
    edge = 540 if phone else 1080 if min(info["width"], info["height"]) >= 1080 else 720
    audio = ["-map", "0:a:0", "-ac", "1", "-c:a", "aac", "-b:a", str(audio_bits)] if audio_bits else ["-an"]
    audio_only = video_bits < 250_000
    if not audio_only:
        _video(source, out, edge, video_bits, audio)
        audio_only = phone and out.stat().st_size >= PHONE_LIMIT
    if audio_only:
        if not audio_bits or budget < 32_000:
            raise EngineError("This cut cannot fit under 30 MB. Export a shorter range.")
        log("Video would exceed the phone budget. Making a mono audio copy.")
        ffmpeg(["-i", str(source), "-vn", *audio[:-1], str(min(audio_bits, budget)),
                "-movflags", "+faststart", str(out)])
        if out.stat().st_size >= PHONE_LIMIT:
            raise EngineError("Audio exceeds 30 MB. Export a shorter range.")
    result = probe(out)
    if (abs(result["durationSec"] - duration) > 0.15
            or (audio_bits and result.get("channels") != 1)
            or (not audio_only and (result.get("videoCodec") != "h264"
                                    or abs(result["fps"] - info["fps"]) > 0.01))):
        raise EngineError("The copy failed its media check. Check the original export.")
    return {"audioOnly": audio_only, "channelCount": result.get("channels", 0),
            "width": result.get("width"), "height": result.get("height"), "fps": result.get("fps")}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--preset", choices=["review", "phone"], required=True)
    args = parser.parse_args()
    try:
        emit(make_copy(args.source, args.out, args.preset))
    except EngineError as exc:
        parser.error(str(exc))
