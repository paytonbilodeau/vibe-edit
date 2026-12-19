"""Facts about this computer for `vibe-edit bench`, read without loading or downloading anything.

Usage:  python3 -m engine.bench info
        python3 -m engine.bench probe RECORDING

`info` prints the FFmpeg in use and the speech recognizer a first cut would try first. The recognizer is
found by looking for the installed package, in the same order the first cut uses, so no model is
loaded and nothing is fetched. `probe` prints the picture size and codec a render of that
recording works with.
"""

from __future__ import annotations

import importlib.util
import os
import re
import shutil
import sys
from typing import Any, Callable, Mapping

from engine import common
from engine.common import emit, run

DEFAULT_MODELS = {"mlx-whisper": "mlx-community/whisper-large-v3-turbo", "faster-whisper": "small"}


def speech_backend(env: Mapping[str, str] | None = None,
                   find: Callable[[str], Any] = importlib.util.find_spec,
                   which: Callable[[str], str | None] = shutil.which) -> dict[str, str]:
    """The recognizer the first cut tries first: {"backend", "model"} or {"backend": "acoustic", "reason"}."""
    env = os.environ if env is None else env
    choice = env.get("VIBE_EDIT_TRANSCRIBER", "auto").lower()
    if choice in ("none", "acoustic", "off"):
        return {"backend": "acoustic", "reason": "Speech is turned off with VIBE_EDIT_TRANSCRIBER, so cuts use sound only."}
    model = env.get("VIBE_WHISPER_MODEL")
    for backend, package in (("mlx-whisper", "mlx_whisper"), ("faster-whisper", "faster_whisper")):
        if choice in ("auto", backend) and find(package):
            return {"backend": backend, "model": model or DEFAULT_MODELS[backend]}
    cpp_model = env.get("VIBE_WHISPER_CPP_MODEL")
    if choice in ("auto", "whisper-cli") and which("whisper-cli") and cpp_model:
        return {"backend": "whisper-cli", "model": cpp_model}
    return {"backend": "acoustic",
            "reason": "No speech package is installed, so cuts use sound only. Install one with: vibe-edit setup --confirm"}


def ffmpeg_version(text: str) -> str:
    """The version from the first line of `ffmpeg -version`."""
    match = re.match(r"ffmpeg version (\S+)", text.strip())
    return match.group(1) if match else "unknown"


def info() -> dict[str, Any]:
    path = shutil.which(common.FFMPEG) or common.FFMPEG
    try:
        version = ffmpeg_version(run([common.FFMPEG, "-hide_banner", "-version"], check=False, timeout=20).stdout or "")
    except common.EngineError:
        version = "unknown"
    return {"ffmpeg": {"path": path, "version": version}, "speech": speech_backend(),
            "python": sys.version.split()[0]}


def main() -> None:
    args = sys.argv[1:]
    if args == ["info"]:
        emit(info())
    elif len(args) == 2 and args[0] == "probe":
        media = common.probe(args[1])
        emit({key: media.get(key) for key in ("width", "height", "videoCodec", "hasVideo", "durationSec")})
    else:
        raise SystemExit("usage: python3 -m engine.bench info | probe RECORDING")


if __name__ == "__main__":
    main()
