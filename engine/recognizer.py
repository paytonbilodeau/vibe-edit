"""Local command adapter. Only the process environment selects an executable."""
import json
import math
import os
import re
import shlex
import subprocess
import wave
from pathlib import Path

from engine.common import EngineError


def arguments(command: str) -> list[str]:
    try:
        args = shlex.split(command)
    except ValueError as exc:
        raise EngineError(f"Check quotes in VIBE_EDIT_TRANSCRIBER_COMMAND: {exc}") from exc
    if not args or not args[0]:
        raise EngineError("Set VIBE_EDIT_TRANSCRIBER_COMMAND to a local program and its arguments.")
    return args


def decode(wav: Path, language: str, timeout=None):
    args = arguments(os.environ.get("VIBE_EDIT_TRANSCRIBER_COMMAND", ""))
    if not any("{wav}" in arg for arg in args):
        args.append("{wav}")
    args = [arg.replace("{language}", language).replace("{wav}", str(wav)) for arg in args]
    with wave.open(str(wav)) as source:
        duration = source.getnframes() / source.getframerate()
    limit = timeout if timeout is not None else 60 + 3 * duration
    # Inherit stderr and the engine process group so job logs and cancellation work as usual.
    env = os.environ.copy()
    env.pop("VIBE_EDIT_CONTROL_TOKEN", None)
    try:
        result = subprocess.run(args, stdout=subprocess.PIPE, stdin=subprocess.DEVNULL, timeout=limit, env=env)
    except subprocess.TimeoutExpired as exc:
        raise EngineError(f"Recognizer timed out after {limit:g} seconds. Check it on a shorter file.") from exc
    except OSError as exc:
        raise EngineError(f"Cannot start recognizer. Check VIBE_EDIT_TRANSCRIBER_COMMAND ({exc.strerror}).") from exc
    raw = result.stdout.decode("utf-8", errors="replace")

    def bad(reason):
        raise EngineError(f"Recognizer {reason}. Check its JSON output. Received: {raw[:200]!r}")

    if result.returncode:
        bad(f"exited with status {result.returncode}")
    try:
        data = json.loads(raw)
    except ValueError:
        bad("did not return JSON")
    if not isinstance(data, dict) or not isinstance(data.get("language"), str) or not re.fullmatch(
            "[a-z]{2,3}", data["language"]):
        bad("needs a language code")
    if not isinstance(data.get("words"), list):
        bad("needs a words array")
    words = []
    for i, item in enumerate(data["words"]):
        label = f"words[{i}]"
        if not isinstance(item, dict) or not isinstance(item.get("text"), str) or not item["text"].strip():
            bad(f"{label}.text must be a nonempty string")
        for key in ("start", "end", "confidence"):
            value = item.get(key, 1 if key == "confidence" else None)
            if type(value) not in (float, int) or (isinstance(value, float) and not math.isfinite(value)):
                bad(f"{label}.{key} must be a finite number")
        a, b, confidence = item["start"], item["end"], item.get("confidence", 1)
        if not 0 <= a < b <= duration:
            bad(f"{label} needs 0 <= start < end <= {duration:g}")
        if words and a < words[-1]["start"]:
            bad(f"{label} starts before the previous word")
        if not 0 <= confidence <= 1:
            bad(f"{label}.confidence must be between 0 and 1")
        words.append(dict(word=item["text"].strip(), start=a, end=b, confidence=confidence))
    return data["language"], words
