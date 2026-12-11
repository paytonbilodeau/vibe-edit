"""Environment doctor and safe installers for Vibe Edit's free editing tools.

  python3 -m engine.setup_tools check                -> {"tools": ToolCheckResult[]}
  python3 -m engine.setup_tools install ID [--dry-run]

Installers only run fixed, non-sudo commands from the table below (Homebrew, winget, pip
--user style installs into the current Python, npm -g). Anything needing admin rights or a
manual download returns a hint instead of running.
"""

from __future__ import annotations

import argparse
import importlib.util
import os
import platform
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

from engine.common import emit

CHROME_PATHS = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
]


import re


def _version(cmd: list[str]) -> str | None:
    try:
        proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=15)
    except (OSError, subprocess.TimeoutExpired):
        return None
    line = next((ln.strip() for ln in (proc.stdout or "").splitlines() if ln.strip()), "")
    line = re.sub(r"\s*Copyright\b.*$", "", line, flags=re.IGNORECASE).strip()
    m = re.match(r"^(?:ffmpeg|ffprobe)\s+version\s+([^\s-]+)", line, flags=re.IGNORECASE)
    if m:
        return m.group(1)
    return line[:64] or None


def _module(name: str) -> str | None:
    spec = importlib.util.find_spec(name)
    return spec.origin if spec and spec.origin else None


def _chromium() -> str | None:
    for name in ("chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "chrome"):
        found = shutil.which(name)
        if found:
            return found
    env = os.environ.get("CHROME_PATH") or os.environ.get("PUPPETEER_EXECUTABLE_PATH")
    if env and Path(env).exists():
        return env
    return next((p for p in CHROME_PATHS if Path(p).exists()), None)


def _whisper() -> tuple[str | None, str | None]:
    for mod, label in (("mlx_whisper", "mlx-whisper"), ("faster_whisper", "faster-whisper")):
        origin = _module(mod)
        if origin:
            return origin, label
    cli = shutil.which("whisper-cli")
    return (cli, "whisper-cli") if cli else (None, None)


TOOLS: list[dict[str, Any]] = [
    {"id": "ffmpeg", "name": "FFmpeg", "required": True, "bin": "ffmpeg", "ver": ["-version"],
     "license": "LGPL-2.1+ / GPL (build dependent), user-installed",
     "hint": "macOS: brew install ffmpeg | Windows: winget install Gyan.FFmpeg | Linux: sudo apt install ffmpeg"},
    {"id": "ffprobe", "name": "FFprobe", "required": True, "bin": "ffprobe", "ver": ["-version"],
     "license": "LGPL-2.1+ / GPL (ships with FFmpeg)", "hint": "Installed together with FFmpeg"},
    {"id": "python3", "name": "Python 3", "required": True, "bin": "python3", "ver": ["--version"],
     "license": "PSF", "hint": "https://www.python.org/downloads/ (3.9+)"},
    {"id": "node", "name": "Node.js", "required": True, "bin": "node", "ver": ["--version"],
     "license": "MIT", "hint": "https://nodejs.org (20+) or brew install node"},
    {"id": "whisper", "name": "Whisper transcription", "required": False, "license": "MIT",
     "hint": "Apple Silicon: pip install mlx-whisper | others: pip install faster-whisper. "
             "Without it, cutting runs on the acoustic detector."},
    {"id": "deep-filter", "name": "DeepFilterNet3 (deep-filter)", "required": False, "bin": "deep-filter",
     "ver": ["--version"], "license": "MIT / Apache-2.0",
     "hint": "Download the deep-filter binary for your OS from github.com/Rikorose/DeepFilterNet/releases "
             "and put it on PATH. Without it, mastering uses FFmpeg's denoiser."},
    {"id": "hyperframes", "name": "HyperFrames CLI", "required": False, "bin": "hyperframes", "ver": ["--version"],
     "license": "Apache-2.0", "hint": "npm install -g hyperframes (or run through npx hyperframes)"},
    {"id": "remotion", "name": "Remotion CLI", "required": False, "bin": "remotion", "ver": ["--version"],
     "license": "Remotion License: free for individuals and companies up to 3 people; larger companies need "
                "a paid company license",
     "hint": "npm install -g @remotion/cli (review remotion.dev/license before team use)"},
    {"id": "earshot", "name": "Earshot SFX", "required": False, "bin": "earshot", "ver": ["--version"],
     "license": "MIT", "hint": "See github.com/Leonxlnx/earshot. Built-in procedural SFX work without it."},
    {"id": "chromium", "name": "Chromium / Chrome (headless renders)", "required": False, "license": "BSD-3-Clause",
     "hint": "Install Google Chrome, or run: npx playwright install chromium"},
]


def check_tool(t: dict[str, Any]) -> dict[str, Any]:
    path: str | None
    version: str | None = None
    if t["id"] == "whisper":
        path, label = _whisper()
        version = label
    elif t["id"] == "chromium":
        path = _chromium()
        version = "found" if path else None
    elif t["id"] == "python3":
        path, version = sys.executable, f"Python {platform.python_version()}"
    else:
        path = shutil.which(t["bin"])
        if path:
            version = _version([path, *t["ver"]])
    return {"id": t["id"], "name": t["name"], "installed": bool(path), "version": version, "path": path,
            "required": t["required"], "installHint": t["hint"], "license": t["license"]}


def check_all() -> list[dict[str, Any]]:
    return [check_tool(t) for t in TOOLS]


def install_plan(tool_id: str) -> list[list[str]]:
    """Fixed commands only. Empty list means manual install (see the hint)."""
    mac, win = sys.platform == "darwin", sys.platform.startswith("win")
    brew, winget, npm = shutil.which("brew"), shutil.which("winget"), shutil.which("npm")
    py = [sys.executable, "-m", "pip", "install", "--upgrade"]
    plans: dict[str, list[list[str]]] = {
        "ffmpeg": [[brew, "install", "ffmpeg"]] if mac and brew else
                  [[winget, "install", "-e", "--id", "Gyan.FFmpeg"]] if win and winget else [],
        "node": [[brew, "install", "node"]] if mac and brew else
                [[winget, "install", "-e", "--id", "OpenJS.NodeJS.LTS"]] if win and winget else [],
        "whisper": [py + ["mlx-whisper"]] if mac and platform.machine() == "arm64" else [py + ["faster-whisper"]],
        "hyperframes": [[npm, "install", "-g", "hyperframes"]] if npm else [],
        "remotion": [[npm, "install", "-g", "@remotion/cli"]] if npm else [],
        "chromium": [[shutil.which("npx") or "npx", "--yes", "playwright", "install", "chromium"]] if npm else [],
    }
    plans["ffprobe"] = plans["ffmpeg"]
    return [[str(c) for c in cmd] for cmd in plans.get(tool_id, [])]


def install(tool_id: str, dry_run: bool = False) -> dict[str, Any]:
    tool = next((t for t in TOOLS if t["id"] == tool_id), None)
    if tool is None:
        return {"ok": False, "toolId": tool_id, "message": f"unknown tool {tool_id}", "commands": []}
    plan = install_plan(tool_id)
    if not plan:
        return {"ok": False, "toolId": tool_id, "manual": True, "message": tool["hint"], "commands": []}
    if dry_run:
        return {"ok": True, "toolId": tool_id, "dryRun": True, "commands": plan, "message": "dry run"}
    log_tail = []
    for cmd in plan:
        print(f"$ {' '.join(cmd)}", file=sys.stderr, flush=True)
        proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        log_tail.append((proc.stdout or "")[-1500:])
        if proc.returncode != 0:
            return {"ok": False, "toolId": tool_id, "commands": plan, "message": f"exit {proc.returncode}",
                    "log": log_tail}
    after = check_tool(tool)
    return {"ok": after["installed"], "toolId": tool_id, "commands": plan, "tool": after,
            "message": "installed" if after["installed"] else "installer finished but the tool is not on PATH yet",
            "log": log_tail}


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("check")
    i = sub.add_parser("install")
    i.add_argument("tool")
    i.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()
    if args.cmd == "check":
        emit({"tools": check_all()})
    else:
        result = install(args.tool, args.dry_run)
        emit(result)
        if not result["ok"]:
            sys.exit(2)


if __name__ == "__main__":
    main()
