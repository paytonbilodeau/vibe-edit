"""Creative Stack doctor, install recipes, starters and test plates for Vibe Edit.

  python3 -m engine.setup_tools check [--grouped]            -> full doctor report (JSON)
  python3 -m engine.setup_tools install ID|recommended        -> dry run: the exact commands, nothing runs
  python3 -m engine.setup_tools install ID --confirm          -> runs the commands, streams progress, verifies
        [--method auto|package_manager|pip|npm|download]
  python3 -m engine.setup_tools scaffold TEMPLATE --out DIR  (html | threejs | blender | hyperframes | remotion)
  python3 -m engine.setup_tools render-starter DIR [--out FILE]  -> renders the starter's 3 second test plate
  python3 -m engine.setup_tools paths                         -> app data, Python environment and node tools folders

Safety rules for installs:
  * Nothing runs without --confirm.
  * Commands run with no stdin and no terminal, so a password prompt can never hang the call. A step that
    needs sudo or a password is not run; the exact command comes back for the user to run.
  * Blender, DaVinci Resolve and CUDA return the official download link and a verify step unless the caller
    asks for the package manager with --method package_manager.
  * Python packages go into the managed Vibe Edit environment. VIBE_EDIT_PYTHON selects an interpreter
    for running the engine only. Node libraries and CLIs go into the Vibe Edit node tools folder.
    Neither install needs admin rights.
  * Doctor says ready only when FFmpeg can draw captions and titles and a speech model is installed.
"""

from __future__ import annotations

import argparse
import concurrent.futures as cf
import hashlib
import http.client
import json
import ntpath
import os
import platform
import plistlib
import posixpath
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import zipfile
from pathlib import Path
from typing import Any, Callable, NamedTuple

from engine.common import FFMPEG, FULL_FFMPEG_DIRS, app_data_path, emit, log, media_pins, progress

SETUP_DOCS = "https://github.com/paytonbilodeau/vibe-edit/blob/main/docs/SETUP.md"
STARTER_TEMPLATES = ("html", "threejs", "blender", "hyperframes", "remotion")
PLATE_SECONDS = 3.0
PLATE_FPS = 30
THREE_CDN_VERSION = "0.187.0"
REMOTION_VERSION = "4.0.551"
REACT_VERSION = "19.3.1"
HYPERFRAMES_VERSION = "0.10.63"
RENDER_ENV = {"HYPERFRAMES_NO_UPDATE_CHECK": "1", "HYPERFRAMES_NO_TELEMETRY": "1",
              "DO_NOT_TRACK": "1", "CI": "1"}

# The server's key for this run's reports (WORKER lines). Read once at startup and removed from the environment, so no
# step, and nothing a step starts, can print a line the server would take as a report.
CONTROL_TOKEN_ENV = "VIBE_EDIT_CONTROL_TOKEN"
_CONTROL_TOKEN = os.environ.pop(CONTROL_TOKEN_ENV, "")

# ---------------------------------------------------------------------------------------------- system


def _os_name(plat: str) -> str:
    if plat == "darwin":
        return "macos"
    if plat.startswith("win"):
        return "windows"
    return "linux"


def _arch(machine: str) -> str:
    m = machine.lower()
    if m in ("arm64", "aarch64"):
        return "arm64"
    if m in ("x86_64", "amd64", "x64"):
        return "x86_64"
    return m or "unknown"


def _norm_dist(name: str) -> str:
    return re.sub(r"[-_.]+", "-", name).lower()


def _externally_managed() -> bool:
    """PEP 668: a system Python that refuses pip installs outside a virtual environment."""
    if sys.prefix != getattr(sys, "base_prefix", sys.prefix):
        return False
    try:
        import sysconfig
        stdlib = sysconfig.get_paths().get("stdlib")
        return bool(stdlib) and (Path(stdlib) / "EXTERNALLY-MANAGED").exists()
    except Exception:  # pragma: no cover - defensive
        return False


DIST_DUMP = ("import importlib.metadata as m, json, re, sys\n"
             "out = {}\n"
             "for d in m.distributions():\n"
             "    n = d.metadata.get('Name') or ''\n"
             "    if n: out[re.sub(r'[-_.]+', '-', n).lower()] = d.version\n"
             "print(json.dumps({'dists': out, 'version': '.'.join(map(str, sys.version_info[:3]))}))\n")

# Loads the bundled face model and runs it on a small blank image, in a fresh process so an install made a moment
# ago is the one checked. OpenCV 5 builds have no CascadeClassifier, so they import fine but cannot find faces.
FACE_PROBE = ("import json\n"
              "try:\n"
              "    import os, cv2, numpy as np\n"
              "    v = getattr(cv2, '__version__', '')\n"
              "    if not hasattr(cv2, 'CascadeClassifier'):\n"
              "        raise RuntimeError(f'OpenCV {v} has no CascadeClassifier')\n"
              "    clf = cv2.CascadeClassifier(os.path.join(cv2.data.haarcascades, "
              "'haarcascade_frontalface_default.xml'))\n"
              "    if clf.empty():\n"
              "        raise RuntimeError('the bundled face model did not load')\n"
              "    clf.detectMultiScale(np.zeros((64, 64), dtype=np.uint8))\n"
              "    print(json.dumps({'ok': True, 'version': v}))\n"
              "except Exception as e:\n"
              "    print(json.dumps({'ok': False, 'error': f'{type(e).__name__}: {e}'}))\n")


class System:
    """Everything detection touches about the machine. Tests replace it with a fake."""

    def __init__(self, env: dict[str, str] | None = None) -> None:
        self.os = _os_name(sys.platform)
        self.arch = _arch(platform.machine())
        self.env: dict[str, str] = dict(os.environ if env is None else env)
        self.home = str(Path.home())
        self.python_exe = sys.executable
        self.python_version = platform.python_version()
        self.python_prefix = sys.prefix
        self.in_venv = sys.prefix != getattr(sys, "base_prefix", sys.prefix) or bool(self.env.get("CONDA_PREFIX"))
        self.externally_managed = _externally_managed()
        self.is_root = hasattr(os, "geteuid") and os.geteuid() == 0
        self._cache: dict[Any, Any] = {}
        self._lock = threading.Lock()
        self._dists: dict[str, str] | None = None

    def fresh(self) -> "System":
        """A new view of the machine (no cached command output), used to verify after an install."""
        return System(env=self.env)

    def is_link(self, p: str) -> bool:
        return os.path.islink(p) or getattr(os.path, "isjunction", lambda _: False)(p)

    # paths
    def join(self, *parts: str) -> str:
        return (ntpath if self.os == "windows" else posixpath).join(*parts)

    def dirname(self, p: str) -> str:
        return (ntpath if self.os == "windows" else posixpath).dirname(p)

    def realpath(self, p: str) -> str:
        try:
            return os.path.realpath(p)
        except OSError:
            return p

    # filesystem
    def exists(self, p: str) -> bool:
        return os.path.exists(p)

    def is_file(self, p: str) -> bool:
        return os.path.isfile(p)

    def listdir(self, p: str) -> list[str]:
        try:
            return sorted(os.listdir(p))
        except OSError:
            return []

    def read_text(self, p: str) -> str | None:
        try:
            return Path(p).read_text(encoding="utf-8", errors="replace")
        except OSError:
            return None

    def write_text(self, p: str, text: str) -> None:
        """Atomic write; tests replace it so nothing touches the real disk."""
        target = Path(p)
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp = target.with_name(target.name + f".{os.getpid()}.tmp")
        tmp.write_text(text, encoding="utf-8")
        os.replace(tmp, target)

    def writable(self, p: str) -> bool:
        cur = p
        for _ in range(12):
            if os.path.exists(cur):
                return os.access(cur, os.W_OK)
            parent = os.path.dirname(cur)
            if parent == cur:
                break
            cur = parent
        return False

    def plist_version(self, app: str) -> str | None:
        try:
            with open(os.path.join(app, "Contents", "Info.plist"), "rb") as fh:
                info = plistlib.load(fh)
            return str(info.get("CFBundleShortVersionString") or info.get("CFBundleVersion") or "") or None
        except (OSError, ValueError, plistlib.InvalidFileException):
            return None

    # processes
    def which(self, name: str) -> str | None:
        return shutil.which(name, path=self.env.get("PATH"))

    def run(self, cmd: list[str], timeout: float = 20.0, env: dict[str, str] | None = None,
            cwd: str | None = None) -> tuple[int, str]:
        key = (tuple(cmd), json.dumps(env or {}, sort_keys=True), cwd)
        with self._lock:
            if key in self._cache:
                return self._cache[key]
        try:
            proc = subprocess.run(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                  text=True, errors="replace", timeout=timeout, cwd=cwd,
                                  env={**self.env, **(env or {})})
            res = (proc.returncode, proc.stdout or "")
        except FileNotFoundError:
            res = (127, "not found")
        except subprocess.TimeoutExpired:
            res = (124, f"timed out after {timeout:.0f}s")
        except OSError as exc:
            res = (126, str(exc))
        with self._lock:
            self._cache[key] = res
        return res

    # python packages
    def dists(self) -> dict[str, str]:
        if self._dists is None:
            import importlib.metadata as md
            found: dict[str, str] = {}
            for d in md.distributions():
                name = d.metadata.get("Name") or ""
                if name:
                    found[_norm_dist(name)] = d.version
            self._dists = found
        return self._dists

    def env_dists(self, python: str) -> dict[str, str] | None:
        code, out = self.run([python, "-I", "-c", DIST_DUMP], timeout=30)
        if code != 0:
            return None
        try:
            return dict(json.loads(out.strip().splitlines()[-1])["dists"])
        except (ValueError, KeyError, IndexError):
            return None

    def module_origin(self, module: str) -> str | None:
        import importlib.util
        try:
            spec = importlib.util.find_spec(module)
        except (ImportError, ValueError):
            return None
        if not spec:
            return None
        if spec.origin and spec.origin not in ("namespace", "built-in"):
            return spec.origin
        locs = list(spec.submodule_search_locations or [])
        return locs[0] if locs else None


# ---------------------------------------------------------------------------------------------- folders


def app_data_dir(sx: System) -> str:
    return app_data_path(sx.os, sx.home, sx.env)


def python_env_dir(sx: System) -> str:
    return sx.env.get("VIBE_EDIT_PYTHON_ENV") or sx.join(app_data_dir(sx), "python-env")


def env_python(sx: System, env_dir: str) -> str:
    return sx.join(env_dir, "Scripts", "python.exe") if sx.os == "windows" else sx.join(env_dir, "bin", "python3")


def node_tools_dir(sx: System) -> str:
    return sx.env.get("VIBE_EDIT_NODE_TOOLS") or sx.join(app_data_dir(sx), "node-tools")


def render_env() -> dict[str, str]:
    """Make a downloaded FFmpeg visible to the local renderer without editing shell settings."""
    env = {**os.environ, **RENDER_ENV}
    if os.path.isabs(FFMPEG):
        env["PATH"] = os.path.dirname(FFMPEG) + os.pathsep + env.get("PATH", "")
    return env


def engine_uses_env(sx: System) -> bool:
    env_dir = python_env_dir(sx)
    return sx.realpath(sx.python_prefix) == sx.realpath(env_dir)


def npm_global_root(sx: System) -> str | None:
    npm = sx.which("npm")
    if not npm:
        return None
    code, out = sx.run([npm, "root", "-g"], timeout=20,
                       env={"npm_config_update_notifier": "false", "npm_config_logs_max": "0"})
    line = next((ln.strip() for ln in out.splitlines() if ln.strip()), "")
    return line if code == 0 and line else None


def node_module_paths(sx: System | None = None) -> list[str]:
    """Where Vibe Edit looks for Node libraries: its node tools folder, then the global npm root."""
    sx = sx or System()
    paths = [sx.join(node_tools_dir(sx), "node_modules")]
    root = npm_global_root(sx)
    if root:
        paths.append(root)
    return paths


# ---------------------------------------------------------------------------------------------- versions


def parse_version(text: str | None) -> str | None:
    if not text:
        return None
    m = re.search(r"(\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.]+)?)", text)
    return m.group(1) if m else None


def version_tuple(v: str | None) -> tuple[int, ...]:
    if not v:
        return ()
    nums = re.findall(r"\d+", v.split("-")[0])
    return tuple(int(n) for n in nums[:4])


def at_least(v: str | None, minimum: str) -> bool:
    have, need = version_tuple(v), version_tuple(minimum)
    if not have:
        return False
    return have + (0,) * (len(need) - len(have)) >= need


def _first_line(text: str) -> str:
    return next((ln.strip() for ln in text.splitlines() if ln.strip()), "")


def ffmpeg_version(text: str) -> str | None:
    m = re.search(r"ff(?:mpeg|probe) version (\S+)", text)
    if not m:
        return None
    v = m.group(1)
    num = re.match(r"^n?(\d+(?:\.\d+)+)", v)
    # Builds append vendor text ("7.1.1-tessus", "9.0.2-https://..."); git builds have no number ("N-118000-g...").
    return num.group(1) if num else v[:32]


# ---------------------------------------------------------------------------------------------- tool table


def T(tid: str, name: str, group: str, **kw: Any) -> dict[str, Any]:
    return {"id": tid, "name": name, "group": group, **kw}


GROUPS: list[dict[str, str]] = [
    {"id": "core", "title": "Core",
     "description": "Required to cut, master, grade and export, plus the engine's own Python and hardware encoders."},
    {"id": "audio_speech", "title": "Speech and audio",
     "description": "Local transcription, word alignment, voice detection, denoise and stem separation."},
    {"id": "motion_3d", "title": "Motion and 3D",
     "description": "Code-driven graphics and 3D: HyperFrames, Remotion, Three.js, Playwright and Blender."},
    {"id": "pro_media", "title": "Framing and sources",
     "description": "Face and pose framing, image tools, reference downloads and NLE handoff."},
]

TOOLS: list[dict[str, Any]] = [
    # ---- core
    T("ffmpeg", "FFmpeg", "core", required=True, recommended=True, kind="binary", bins=["ffmpeg"],
      unlocks="Every cut, master, grade and export runs on FFmpeg.",
      docs="https://ffmpeg.org/download.html", license="LGPL-2.1+ or GPL, depending on the build",
      pm={"macos": ("brew", "ffmpeg-full"), "windows": ("winget", "Gyan.FFmpeg"), "linux": ("apt", "ffmpeg")},
      verify="ffmpeg -version"),
    T("ffprobe", "FFprobe", "core", required=True, kind="binary", bins=["ffprobe"], install_as="ffmpeg",
      unlocks="Reads durations, frame rates and streams so cuts land on exact frames.",
      docs="https://ffmpeg.org/ffprobe.html", license="Ships with FFmpeg",
      pm={"macos": ("brew", "ffmpeg-full"), "windows": ("winget", "Gyan.FFmpeg"), "linux": ("apt", "ffmpeg")},
      verify="ffprobe -version"),
    T("python3", "Python 3", "core", required=True, kind="python-runtime", min_version="3.10",
      unlocks="Runs the Vibe Edit engine: cutting, audio, color, inspection and QA.",
      docs="https://www.python.org/downloads/", license="PSF",
      pm={"macos": ("brew", "python@3.12"), "windows": ("winget", "Python.Python.3.12"),
          "linux": ("apt", "python3 python3-venv")},
      verify="python3 --version"),
    T("node", "Node.js", "core", required=True, recommended=True, kind="binary", bins=["node"], min_version="22.6",
      unlocks="Runs the CLI, the MCP server and HTML or Three.js renders.",
      docs="https://nodejs.org/en/download", download="https://nodejs.org/en/download", license="MIT",
      pm={"macos": ("brew", "node"), "windows": ("winget", "OpenJS.NodeJS.LTS"), "linux": ("apt", "nodejs npm")},
      verify="node --version"),
    T("python-env", "Vibe Edit Python environment", "core", recommended=True, kind="env",
      unlocks="A private Python for the engine, so speech and vision packages install without admin rights.",
      docs=SETUP_DOCS + "#managed-python-environment", license="Your files",
      verify="python -c \"import sys; print(sys.prefix)\" inside the environment"),
    T("hw-encoders", "Hardware video encoders", "core", kind="hardware",
      unlocks="Faster H.264 and HEVC encodes. Exports on macOS use VideoToolbox when it works.",
      docs="https://trac.ffmpeg.org/wiki/HWAccelIntro", license="Built into FFmpeg and your GPU driver"),

    # ---- speech and audio
    T("mlx-whisper", "MLX Whisper", "audio_speech", kind="python", dists=["mlx-whisper"], module="mlx_whisper",
      pip=["mlx-whisper"], only=("macos", "arm64"), used_by=["cut engine transcription"],
      unlocks="Fast local transcription on Apple Silicon. The cut engine uses it first.",
      docs="https://github.com/ml-explore/mlx-examples/tree/main/whisper", license="MIT",
      size_note="Downloads the Whisper model on first use (about 1.6 GB)."),
    T("faster-whisper", "faster-whisper", "audio_speech", kind="python", dists=["faster-whisper"],
      module="faster_whisper", pip=["av<19", "faster-whisper"], used_by=["cut engine transcription"],
      unlocks="Local transcription on any CPU or NVIDIA GPU. The cut engine uses it when MLX is not there.",
      docs="https://github.com/SYSTRAN/faster-whisper", license="MIT",
      size_note="Downloads the Whisper model on first use."),
    T("whisperx", "WhisperX", "audio_speech", kind="python", dists=["whisperx"], module="whisperx", pip=["whisperx"],
      unlocks="Word-level alignment for frame-tight captions and cut points: whisperx clip.wav --compute_type int8.",
      docs="https://github.com/m-bain/whisperX", license="BSD-2-Clause",
      size_note="Pulls PyTorch (about 1 GB)."),
    T("silero-vad", "Silero VAD", "audio_speech", kind="python", dists=["silero-vad"], module="silero_vad",
      pip=["silero-vad", "soundfile"],
      unlocks="Neural speech detection that holds up in noisy rooms where level gates miss quiet words.",
      docs="https://github.com/snakers4/silero-vad", license="MIT", size_note="Pulls PyTorch (about 1 GB)."),
    T("deep-filter", "DeepFilterNet (deep-filter)", "audio_speech", kind="binary", bins=["deep-filter"],
      used_by=["audio mastering denoise"],
      unlocks="Neural noise removal while mastering. Without it the master uses FFmpeg's denoiser.",
      docs="https://github.com/Rikorose/DeepFilterNet/releases", license="MIT or Apache-2.0",
      download="https://github.com/Rikorose/DeepFilterNet/releases",
      manual_steps="Download the deep-filter binary for your system from the releases page, rename it to "
                   "deep-filter (deep-filter.exe on Windows), make it executable and put it on your PATH.",
      verify="deep-filter --version"),
    T("demucs", "Demucs", "audio_speech", kind="python", dists=["demucs"], module="demucs", pip=["demucs"],
      unlocks="Separates voice from music, so a song under dialogue can be removed or ducked: "
              "demucs --two-stems vocals clip.wav.",
      docs="https://pypi.org/project/demucs/", license="MIT", size_note="Pulls PyTorch (about 1 GB)."),
    T("cuda", "NVIDIA CUDA Toolkit", "audio_speech", kind="app", large=True, only=("windows", "linux"),
      unlocks="GPU speed for faster-whisper, WhisperX and Demucs on NVIDIA cards.",
      docs="https://developer.nvidia.com/cuda-downloads", license="NVIDIA EULA",
      download="https://developer.nvidia.com/cuda-downloads",
      pm={"windows": ("winget", "Nvidia.CUDA"), "linux": ("apt", "nvidia-cuda-toolkit")},
      verify="nvcc --version"),
    T("earshot", "Earshot SFX", "audio_speech", kind="binary", bins=["earshot"],
      unlocks="Extra sound effects. Built-in procedural SFX work without it.",
      docs="https://github.com/Leonxlnx/earshot", license="MIT", download="https://github.com/Leonxlnx/earshot",
      manual_steps="Follow the install steps in the Earshot README, then check that earshot is on your PATH.",
      verify="earshot --version"),

    # ---- motion and 3d
    T("hyperframes", "HyperFrames CLI", "motion_3d", kind="node-cli", bins=["hyperframes"], package="hyperframes",
      node_tools=[f"hyperframes@{HYPERFRAMES_VERSION}", "gsap@3.15.1"], min_node="22.19",
      unlocks="Deterministic HTML and GSAP videos. Renders HyperFrames beats and the HyperFrames starter.",
      docs="https://github.com/heygen-com/hyperframes", license="Apache-2.0", verify="hyperframes --version"),
    T("remotion", "Remotion", "motion_3d", kind="node-cli", bins=["remotion"], package="@remotion/cli",
      node_tools=[f"@remotion/cli@{REMOTION_VERSION}", f"remotion@{REMOTION_VERSION}",
                  f"react@{REACT_VERSION}", f"react-dom@{REACT_VERSION}"],
      unlocks="React motion graphics rendered to ProRes 4444 alpha. The Remotion starter installs its own copy.",
      docs="https://www.remotion.dev/docs/", verify="remotion versions",
      license="Remotion 4 Free License covers individuals, nonprofits, for-profits with up to 3 employees "
              "and noncommercial evaluation. Check eligibility before use at https://www.remotion.dev/license."),
    T("threejs", "Three.js", "motion_3d", kind="node-lib", package="three", node_tools=["three"],
      unlocks="WebGL 3D titles and objects rendered as alpha plates. The Three.js starter copies it locally.",
      docs="https://threejs.org/docs/", license="MIT"),
    T("playwright", "Playwright with Chromium", "motion_3d", kind="node-lib", package="playwright",
      node_tools=["playwright"],
      unlocks="Headless Chromium that renders HTML and Three.js graphics frame by frame to ProRes 4444.",
      docs="https://playwright.dev/docs/browsers", license="Apache-2.0"),
    T("chromium", "Chrome or Chromium", "motion_3d", kind="app",
      unlocks="A system browser for HyperFrames renders and previews.",
      docs="https://www.google.com/chrome/", license="BSD-3-Clause (Chromium)",
      pm={"macos": ("brew-cask", "google-chrome"), "windows": ("winget", "Google.Chrome"),
          "linux": ("apt", "chromium")},
      download="https://www.google.com/chrome/"),
    T("blender", "Blender", "motion_3d", kind="app", large=True,
      unlocks="Real 3D scenes and physics rendered headless to ProRes 4444 alpha plates.",
      docs="https://docs.blender.org/manual/en/latest/advanced/command_line/render.html",
      license="GPL-3.0 (external app)", download="https://www.blender.org/download/",
      pm={"macos": ("brew-cask", "blender"), "windows": ("winget", "BlenderFoundation.Blender"),
          "linux": ("snap", "blender --classic")},
      verify="blender --version"),

    # ---- framing and sources
    # OpenCV 5 dropped the Haar face model the engine uses, so installs stay on 4.x.
    T("opencv", "OpenCV", "pro_media", kind="python", module="cv2", pip=["opencv-python-headless<5"],
      dists=["opencv-python-headless", "opencv-python", "opencv-contrib-python", "opencv-contrib-python-headless"],
      used_by=["face-anchored punch-ins", "face detection"],
      unlocks="Face detection that keeps eyes on the third line in punch-ins and 9:16 crops.",
      docs="https://pypi.org/project/opencv-python-headless/", license="Apache-2.0"),
    T("mediapipe", "MediaPipe", "pro_media", kind="python", dists=["mediapipe"], module="mediapipe",
      pip=["mediapipe"],
      unlocks="Face and pose landmarks for tracking reframes and gesture-timed graphics.",
      docs="https://ai.google.dev/edge/mediapipe/solutions/guide", license="Apache-2.0"),
    T("pillow", "Pillow", "pro_media", kind="python", dists=["pillow"], module="PIL", pip=["Pillow"],
      unlocks="Image work for stills, thumbnails and frame grabs in Python scripts.",
      docs="https://pillow.readthedocs.io/", license="MIT-CMU (HPND)"),
    T("imagemagick", "ImageMagick", "pro_media", kind="binary", bins=["magick"],
      unlocks="Batch image conversion, resizing and compositing from the command line.",
      docs="https://imagemagick.org/script/download.php", license="ImageMagick License",
      download="https://imagemagick.org/script/download.php",
      pm={"macos": ("brew", "imagemagick"), "windows": ("winget", "ImageMagick.ImageMagick"),
          "linux": ("apt", "imagemagick")},
      verify="magick -version"),
    T("yt-dlp", "yt-dlp", "pro_media", kind="binary", bins=["yt-dlp"], dists=["yt-dlp"], module="yt_dlp",
      unlocks="Downloads reference videos and subtitles you have the rights to use.",
      docs="https://github.com/yt-dlp/yt-dlp", license="Unlicense",
      pm={"macos": ("brew", "yt-dlp"), "windows": ("winget", "yt-dlp.yt-dlp")}, pip=["yt-dlp[default]"],
      verify="yt-dlp --ignore-config --no-plugin-dirs --version"),
    T("resolve", "DaVinci Resolve", "pro_media", kind="app", large=True,
      unlocks="Opens Vibe Edit FCPXML, OTIO, EDL and .cube LUTs for finishing; scriptable from Python.",
      docs="https://www.blackmagicdesign.com/products/davinciresolve",
      license="Proprietary (free version available, external app)",
      download="https://www.blackmagicdesign.com/products/davinciresolve",
      verify="vibe-edit doctor"),
]

TOOL_BY_ID = {t["id"]: t for t in TOOLS}
ALIASES = {"whisper": None}  # resolved per platform in resolve_tool_id
# The core set. The speech model for this platform and face detection are added by recommended_ids().
RECOMMENDED = ["ffmpeg", "node", "python-env"]
# Face detection for 9:16 crops and punch-ins. Without it framing falls back to a fixed center crop.
FACE_TOOL = "opencv"
# Transcribers the cut engine uses for words, retakes, fillers and captions.
TRANSCRIBERS = ("mlx-whisper", "faster-whisper")
# Speech and vision wheels arrive late for brand-new Python versions, so the environment prefers these.
GOOD_PYTHONS = ("3.12", "3.11")


def speech_model_id(sx: "System") -> str:
    """Respect the selected backend. Auto uses MLX Whisper on Apple Silicon and faster-whisper elsewhere."""
    selected = sx.env.get("VIBE_EDIT_TRANSCRIBER", "auto").lower()
    if selected in TRANSCRIBERS:
        return selected
    return "mlx-whisper" if sx.os == "macos" and sx.arch == "arm64" else "faster-whisper"

TOOL_CATEGORIES: dict[str, str] = {t["id"]: t["group"] for t in TOOLS}

# Notes shown on a row in addition to the install recipe.
EXTRA_NOTES: dict[str, list[dict[str, Any]]] = {
    "hyperframes": [{
        "id": "agent-skills", "label": "HyperFrames agent skills",
        "description": "Public skills that teach your AI the HyperFrames composition rules.",
        "docs": "https://github.com/heygen-com/hyperframes",
    }],
    "remotion": [{
        "id": "agent-skills", "label": "Remotion agent skills",
        "description": "Public skills that teach your AI Remotion best practices.",
        "docs": "https://www.remotion.dev/docs/ai/skills",
    }],
    "blender": [{
        "id": "mcp", "label": "Blender MCP",
        "description": "Vibe Edit renders Blender headless and does not need an add-on. To let an AI drive a "
                       "running Blender window, install an MCP add-on from a source you trust and connect it "
                       "in your AI client.",
        "docs": "https://docs.blender.org/manual/en/latest/advanced/command_line/index.html",
    }],
    "resolve": [{
        "id": "scripting", "label": "Scripting connection",
        "description": "Optional for a requested Resolve scripting connection only. Check the installed edition "
                       "and get permission before changing scripting preferences. File export needs no connection.",
        "env": {
            "macos": {
                "RESOLVE_SCRIPT_API": "/Library/Application Support/Blackmagic Design/DaVinci Resolve/Developer/Scripting",
                "RESOLVE_SCRIPT_LIB": "/Applications/DaVinci Resolve/DaVinci Resolve.app/Contents/Libraries/Fusion/fusionscript.so",
                "PYTHONPATH": "$PYTHONPATH:$RESOLVE_SCRIPT_API/Modules/",
            },
            "windows": {
                "RESOLVE_SCRIPT_API": "%PROGRAMDATA%\\Blackmagic Design\\DaVinci Resolve\\Support\\Developer\\Scripting",
                "RESOLVE_SCRIPT_LIB": "C:\\Program Files\\Blackmagic Design\\DaVinci Resolve\\fusionscript.dll",
                "PYTHONPATH": "%PYTHONPATH%;%RESOLVE_SCRIPT_API%\\Modules\\",
            },
            "linux": {
                "RESOLVE_SCRIPT_API": "/opt/resolve/Developer/Scripting",
                "RESOLVE_SCRIPT_LIB": "/opt/resolve/libs/Fusion/fusionscript.so",
                "PYTHONPATH": "$PYTHONPATH:$RESOLVE_SCRIPT_API/Modules/",
            },
        },
        "docs": "https://www.blackmagicdesign.com/developer/",
    }],
}

# ---------------------------------------------------------------------------------------------- detection

KNOWN_BIN_DIRS = {
    "macos": ["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin"],
    "linux": ["/usr/local/bin", "/usr/bin", "/snap/bin"],
    "windows": [],
}


def found(status: str, path: str | None = None, version: str | None = None, detail: str = "") -> dict[str, Any]:
    return {"status": status, "path": path, "version": version, "detail": detail}


def _off_path(sx: System, name: str) -> str | None:
    """A binary that exists in a usual folder but is not on PATH (common for apps launched from the Dock)."""
    exe = name + (".exe" if sx.os == "windows" else "")
    for d in KNOWN_BIN_DIRS.get(sx.os, []):
        p = sx.join(d, exe)
        if sx.is_file(p):
            return p
    return None


def _bin(sx: System, name: str, args: list[str], parse: Callable[[str], str | None] = parse_version,
         timeout: float = 20.0) -> dict[str, Any]:
    path = sx.which(name)
    if not path:
        other = _off_path(sx, name)
        if other:
            return found("inactive", other, None, f"Found at {other} but not on PATH, so Vibe Edit cannot run it. "
                                                  "Add its folder to PATH or start Vibe Edit from a terminal.")
        return found("missing")
    code, out = sx.run([path, *args], timeout=timeout)
    version = parse(out) if code == 0 else None
    if code != 0:
        return found("broken", path, None, f"{name} is on PATH but failed to run ({_first_line(out)[:120] or code}).")
    return found("ok", path, version or "installed")


def _python_pkg(sx: System, tool: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any]:
    target = ctx.get("target_env")
    dists = (ctx.get("env_dists") or {}) if target else sx.dists()
    for dist in tool["dists"]:
        v = dists.get(_norm_dist(dist))
        if v:
            # Through faster-whisper 1.2.1, decode_audio passes metadata_errors to av.open.
            # PyAV 19 removed that keyword. Both imports succeed, but every transcription fails.
            if tool["id"] == "faster-whisper" and version_tuple(v) <= (1, 2, 1) and at_least(dists.get("av"), "19"):
                return found("broken", target or sx.python_exe, v,
                             f"faster-whisper {v} cannot decode audio with PyAV {dists['av']}. "
                             "Run vibe-edit setup faster-whisper --confirm to install a compatible version.")
            if target:
                return found("ok", target, v)
            origin = sx.module_origin(tool["module"]) if tool.get("module") else None
            return found("ok", origin or sx.python_exe, v)
    env_d = ctx.get("env_dists")
    if env_d:
        for dist in tool["dists"]:
            v = env_d.get(_norm_dist(dist))
            if v:
                return found("inactive", python_env_dir(sx), v,
                             "Installed in the Vibe Edit Python environment, but the engine runs on "
                             f"{sx.python_exe}. Restart Vibe Edit or unset VIBE_EDIT_PYTHON so it uses the environment.")
    return found("missing")


FACE_FIX = "vibe-edit setup opencv --confirm"


def _detect_opencv(sx: System, tool: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any]:
    """Installed is not enough: the engine Python must load the face model and run it."""
    res = _python_pkg(sx, tool, ctx)
    if res["status"] != "ok":
        return res
    code, out = sx.run([ctx.get("target_env") or sx.python_exe, "-c", FACE_PROBE], timeout=60)
    try:
        probe = json.loads(out.strip().splitlines()[-1])
    except (ValueError, IndexError):
        probe = {"ok": False, "error": _first_line(out)[:160] or f"exit code {code}"}
    if probe.get("ok"):
        return res
    return found("broken", res["path"], res["version"],
                 f"Installed but face detection is unavailable ({probe.get('error') or 'unknown error'}), so 9:16 "
                 f"crops and punch-ins use a fixed center crop. Fix: {FACE_FIX} (installs OpenCV 4, which has the "
                 "face model).")


NODE_RESOLVE_JS = r"""
const { createRequire } = require('module');
const path = require('path');
const fs = require('fs');
const req = createRequire(path.join(process.cwd(), 'vibe-edit-resolve.js'));
const out = {};
function pkgJson(name) {
  try { return req.resolve(name + '/package.json'); } catch (e) {}
  let dir;
  try { dir = path.dirname(req.resolve(name)); } catch (e) { return null; }
  for (let i = 0; i < 8; i++) {
    const p = path.join(dir, 'package.json');
    try { if (JSON.parse(fs.readFileSync(p, 'utf8')).name === name) return p; } catch (e) {}
    const up = path.dirname(dir); if (up === dir) break; dir = up;
  }
  return null;
}
for (const name of JSON.parse(process.argv[1])) {
  const pj = pkgJson(name);
  if (!pj) { out[name] = null; continue; }
  try { out[name] = { dir: path.dirname(pj), version: JSON.parse(fs.readFileSync(pj, 'utf8')).version || null }; }
  catch (e) { out[name] = null; }
}
try {
  const pw = req('playwright');
  const exe = pw.chromium.executablePath();
  out.__chromium = { path: exe, exists: fs.existsSync(exe) };
} catch (e) {}
console.log(JSON.stringify(out));
"""

NODE_PACKAGES = ["three", "playwright", "playwright-core", "hyperframes", "@remotion/cli"]


def node_packages(sx: System, ctx: dict[str, Any]) -> dict[str, Any]:
    """Resolve Node libraries the same way the HTML renderer does (CommonJS with NODE_PATH)."""
    with sx._lock:
        if "node_pkgs" in ctx:
            return ctx["node_pkgs"]
    node = sx.which("node")
    result: dict[str, Any] = {}
    if node:
        paths = node_module_paths(sx)
        sep = ";" if sx.os == "windows" else ":"
        code, out = sx.run([node, "-e", NODE_RESOLVE_JS, json.dumps(NODE_PACKAGES)], timeout=30,
                           env={"NODE_PATH": sep.join(paths)}, cwd=sx.home)
        if code == 0:
            try:
                result = json.loads(_first_line(out[::-1])[::-1] if False else out.strip().splitlines()[-1])
            except (ValueError, IndexError):
                result = {}
    with sx._lock:
        ctx["node_pkgs"] = result
    return result


def _node_lib(sx: System, tool: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any]:
    if not sx.which("node"):
        return found("missing", detail="Needs Node.js first.")
    pkgs = node_packages(sx, ctx)
    info = pkgs.get(tool["package"])
    if tool["id"] == "playwright" and not info:
        info = pkgs.get("playwright-core")
    if not info:
        return found("missing")
    if tool["id"] == "playwright":
        chrome = pkgs.get("__chromium") or {}
        if not chrome.get("exists"):
            system = system_chrome(sx)
            if system:
                return found("ok", info["dir"], info.get("version"),
                             f"Renders with the installed browser at {system}. Playwright's own Chromium is not "
                             "downloaded; renders still work.")
            return found("broken", info["dir"], info.get("version"),
                         "The Playwright library is installed but no Chromium or Chrome was found. Run Repair.")
    return found("ok", info["dir"], info.get("version") or "installed")


def node_cli_bin(name: str, sx: System | None = None) -> str | None:
    """Use the private npm shim without changing PATH. Keep global and repo installs usable."""
    sx = sx or System()
    exe = name + (".cmd" if sx.os == "windows" else "")
    private = sx.join(node_tools_dir(sx), "node_modules", ".bin", exe)
    if sx.is_file(private):
        return private
    local = sx.join(str(Path(__file__).resolve().parents[1]), "node_modules", ".bin", exe)
    return sx.which(name) or (local if sx.is_file(local) else None)


def _node_cli(sx: System, tool: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any]:
    path = node_cli_bin(tool["id"], sx)
    if not sx.which("node"):
        return found("missing", path, detail="Needs Node.js first.")
    pkg = node_packages(sx, ctx).get(tool["package"])
    if not path:
        if pkg:
            return found("inactive", pkg["dir"], pkg.get("version"), "Package found but its CLI is missing.")
        return found("missing")
    # Some CLI entry points open an editor when called without a recognized subcommand.
    res = found("ok", path, (pkg or {}).get("version") or "installed", "CLI found. Rendering has not been tested.")
    need = tool.get("min_node")
    node_v = ctx.get("node_version")
    if res["status"] == "ok" and need and node_v and not at_least(node_v, need):
        res["status"] = "outdated"
        res["detail"] = f"Needs Node.js {need} or newer; this machine has {node_v}."
    return res


def _detect_python(sx: System, tool: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any]:
    v = sx.python_version
    where = "the Vibe Edit Python environment" if engine_uses_env(sx) else (
        "a virtual environment" if sx.in_venv else "the system Python")
    if not at_least(v, tool["min_version"]):
        return found("outdated", sx.python_exe, v, f"The engine needs Python {tool['min_version']} or newer.")
    return found("ok", sx.python_exe, v, f"The engine runs on {where}.")


def _python_note(version: str | None) -> str:
    """Say which Python the environment uses, and warn when it is too new or too old for speech wheels."""
    if not version:
        return ""
    minor = ".".join(version.split(".")[:2])
    note = f" It uses Python {version}."
    if minor not in GOOD_PYTHONS and (version_tuple(version) >= (3, 14) or version_tuple(version) < (3, 10)):
        note += (" Speech and vision packages often have no build for this Python yet. If an install fails, "
                 "rebuild the environment on Python 3.12: vibe-edit setup python-env --confirm --rebuild")
    return note


def _pinned_python(sx: System) -> bool:
    """A launcher can also specify a bare command or a symlink, not just an absolute path."""
    return bool(sx.env.get("VIBE_EDIT_PYTHON")) and not engine_uses_env(sx)


def _detect_env(sx: System, tool: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any]:
    env_dir = python_env_dir(sx)
    py = env_python(sx, env_dir)
    if engine_uses_env(sx):
        return found("ok", env_dir, sx.python_version,
                     "The engine runs in this environment." + _python_note(sx.python_version))
    if sx.is_file(py):
        code, out = sx.run([py, "-c", "import sys; print('.'.join(map(str, sys.version_info[:3])))"], timeout=20)
        if code != 0:
            return found("broken", env_dir, None, "The environment exists but its Python does not start. Run Repair.")
        version = parse_version(out)
        if sx.env.get("VIBE_EDIT_PYTHON"):
            msg = f"Ready, but the engine runs on {sx.python_exe} because VIBE_EDIT_PYTHON points somewhere else."
        else:
            msg = "Ready. New Vibe Edit commands use it. Reconnect an older MCP session after current work finishes."
        return found("inactive", env_dir, version, msg + _python_note(version))
    if sx.in_venv and not _pinned_python(sx):
        return found("missing", None, None,
                     f"Recommended: the engine is running on your own virtual environment ({sx.python_prefix}). "
                     "Vibe Edit keeps its packages in its own environment, so that project stays untouched.")
    if _pinned_python(sx):
        return found("missing", None, None,
                     f"VIBE_EDIT_PYTHON selects {sx.python_exe} for execution only. Setup leaves it unchanged.")
    return found("missing", None, None,
                 "Recommended: the engine runs on the system Python, which often refuses pip installs.")


HW_FAMILIES = [
    ("videotoolbox", "VideoToolbox (Apple)", ["h264_videotoolbox", "hevc_videotoolbox", "prores_videotoolbox"],
     ("macos",)),
    ("nvenc", "NVENC (NVIDIA)", ["h264_nvenc", "hevc_nvenc", "av1_nvenc"], ("windows", "linux")),
    ("qsv", "Quick Sync (Intel)", ["h264_qsv", "hevc_qsv", "av1_qsv"], ("windows", "linux")),
    ("amf", "AMF (AMD)", ["h264_amf", "hevc_amf", "av1_amf"], ("windows", "linux")),
]


def detect_encoders(sx: System) -> list[dict[str, Any]]:
    ffmpeg = _full_ffmpeg(sx, "ffmpeg") or sx.which("ffmpeg")
    families = [f for f in HW_FAMILIES if sx.os in f[3]]
    if not ffmpeg:
        return [{"id": fid, "name": name, "compiled": [], "usable": False, "usedByEngine": False,
                 "detail": "FFmpeg is not installed."} for fid, name, _, _ in families]
    code, out = sx.run([ffmpeg, "-hide_banner", "-encoders"], timeout=20)
    names = set(re.findall(r"^\s*[VAS][.A-Z]{5}\s+(\S+)", out, flags=re.M)) if code == 0 else set()

    def probe_family(fam: tuple[str, str, list[str], tuple[str, ...]]) -> dict[str, Any]:
        fid, name, encs, _ = fam
        compiled = [e for e in encs if e in names]
        entry = {"id": fid, "name": name, "compiled": compiled, "usable": False,
                 "usedByEngine": fid == "videotoolbox", "detail": ""}
        if not compiled:
            entry["detail"] = "Not in this FFmpeg build."
            return entry
        test = compiled[0]
        rc, msg = sx.run([ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error", "-f", "lavfi", "-i",
                          "color=c=black:s=256x256:r=30:d=0.2", "-frames:v", "3", "-pix_fmt", "nv12",
                          "-c:v", test, "-f", "null", "-"], timeout=25)
        entry["usable"] = rc == 0
        entry["detail"] = (f"{test} encoded a test frame." if rc == 0 else
                           f"{test} is compiled in but the hardware did not accept a test frame: "
                           f"{_first_line(msg)[:140]}")
        return entry

    with cf.ThreadPoolExecutor(max_workers=4) as pool:
        return list(pool.map(probe_family, families))


def _detect_hw(sx: System, tool: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any]:
    encs = ctx.get("encoders") or []
    usable = [e["name"] for e in encs if e["usable"]]
    if usable:
        return found("ok", None, ", ".join(usable), "Hardware encoding works.")
    if not (_full_ffmpeg(sx, "ffmpeg") or sx.which("ffmpeg")):
        return found("missing", detail="Install FFmpeg first.")
    return found("missing", None, None, "No working hardware encoder. Exports use libx264, which is slower but fine.")


def _chrome_candidates(sx: System) -> list[str]:
    if sx.os == "macos":
        apps = ["/Applications/Google Chrome.app", "/Applications/Chromium.app",
                sx.join(sx.home, "Applications", "Google Chrome.app")]
        return apps
    if sx.os == "windows":
        roots = [sx.env.get("PROGRAMFILES") or "C:\\Program Files",
                 sx.env.get("PROGRAMFILES(X86)") or "C:\\Program Files (x86)",
                 sx.env.get("LOCALAPPDATA") or sx.join(sx.home, "AppData", "Local")]
        return [sx.join(r, "Google", "Chrome", "Application", "chrome.exe") for r in roots]
    return []


def _detect_chrome(sx: System, tool: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any]:
    env_path = sx.env.get("CHROME_PATH") or sx.env.get("PUPPETEER_EXECUTABLE_PATH")
    if sx.os == "macos":
        for app in _chrome_candidates(sx):
            if sx.exists(app):
                exe = sx.join(app, "Contents", "MacOS", "Google Chrome" if "Chrome" in app else "Chromium")
                return found("ok", exe, sx.plist_version(app) or "installed")
    elif sx.os == "windows":
        for exe in _chrome_candidates(sx):
            if sx.is_file(exe):
                # chrome.exe prints nothing for --version; the version is the sibling folder name.
                vers = [d for d in sx.listdir(sx.dirname(exe)) if re.match(r"^\d+\.\d+\.\d+\.\d+$", d)]
                vers.sort(key=version_tuple)
                return found("ok", exe, vers[-1] if vers else "installed")
    for name in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser"):
        p = sx.which(name)
        if p:
            return found("ok", p, "installed", "Executable found. Browser was not launched.")
    if env_path and sx.exists(env_path):
        return found("ok", env_path, "installed", "From CHROME_PATH.")
    return found("missing")


def system_chrome(sx: System | None = None) -> str | None:
    """Path of an installed Chrome or Chromium that Playwright can drive, or None."""
    sx = sx or System()
    res = _detect_chrome(sx, TOOL_BY_ID["chromium"], {})
    return res["path"] if res["status"] == "ok" and res.get("path") else None


def _blender_candidates(sx: System) -> list[str]:
    if sx.os == "macos":
        return ["/Applications/Blender.app", sx.join(sx.home, "Applications", "Blender.app")]
    if sx.os == "windows":
        root = sx.join(sx.env.get("PROGRAMFILES") or "C:\\Program Files", "Blender Foundation")
        dirs = [d for d in sx.listdir(root) if d.lower().startswith("blender")]
        dirs.sort(key=lambda d: version_tuple(d) or (0,), reverse=True)
        return [sx.join(root, d, "blender.exe") for d in dirs]
    return ["/usr/bin/blender", "/snap/bin/blender", "/usr/local/bin/blender"]


def _detect_blender(sx: System, tool: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any]:
    if sx.os == "macos":
        for app in _blender_candidates(sx):
            if sx.exists(app):
                return found("ok", sx.join(app, "Contents", "MacOS", "Blender"), sx.plist_version(app) or "installed")
    candidates = [p for p in [sx.which("blender")] if p] + [p for p in _blender_candidates(sx) if sx.is_file(p)]
    if not candidates:
        return found("missing")
    path = candidates[0]
    return found("ok", path, parse_version(sx.dirname(path)) or "installed", "Executable found. Blender was not launched.")


def _detect_resolve(sx: System, tool: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any]:
    if sx.os == "macos":
        app = "/Applications/DaVinci Resolve/DaVinci Resolve.app"
        if sx.exists(app):
            return found("ok", app, sx.plist_version(app) or "installed",
                         "Application found. Scripting access was not tested.")
    elif sx.os == "windows":
        exe = sx.join(sx.env.get("PROGRAMFILES") or "C:\\Program Files", "Blackmagic Design", "DaVinci Resolve",
                      "Resolve.exe")
        if sx.is_file(exe):
            return found("ok", exe, "installed")
    else:
        for exe in ("/opt/resolve/bin/resolve",):
            if sx.is_file(exe):
                return found("ok", exe, "installed")
    return found("missing")


def _detect_cuda(sx: System, tool: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any]:
    smi = sx.which("nvidia-smi")
    if not smi and sx.os == "windows":
        guess = "C:\\Windows\\System32\\nvidia-smi.exe"
        smi = guess if sx.is_file(guess) else None
    nvcc = sx.which("nvcc")
    if not nvcc and sx.os == "linux" and sx.is_file("/usr/local/cuda/bin/nvcc"):
        nvcc = "/usr/local/cuda/bin/nvcc"
    if nvcc:
        code, out = sx.run([nvcc, "--version"], timeout=20)
        m = re.search(r"release\s+(\d+\.\d+)", out)
        if code == 0:
            return found("ok", nvcc, m.group(1) if m else "installed")
    if not smi:
        return found("not_applicable", None, None, "No NVIDIA GPU driver found (nvidia-smi). CPU paths still work.")
    code, out = sx.run([smi, "--query-gpu=name", "--format=csv,noheader"], timeout=20)
    gpu = _first_line(out) if code == 0 else "NVIDIA GPU"
    return found("missing", None, None, f"{gpu} found. The CUDA toolkit is optional; most pip packages bring "
                                        "their own CUDA runtime.")


def _detect_imagemagick(sx: System, tool: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any]:
    parse = (lambda out: (re.search(r"ImageMagick\s+(\S+)", out) or [None, None])[1])
    res = _bin(sx, "magick", ["-version"], parse)
    if res["status"] != "missing" or sx.os == "windows":
        # On Windows `convert` is a disk utility, never ImageMagick.
        return res
    conv = sx.which("convert")
    if not conv:
        return res
    code, out = sx.run([conv, "-version"], timeout=20)
    if code == 0 and "ImageMagick" in out:
        return found("ok", conv, parse(out) or "installed", "ImageMagick 6 (convert).")
    return res


def ytdlp_bin(sx: System | None = None) -> str | None:
    """Resolve exactly the executable used by public video imports."""
    sx = sx or System()
    override = sx.env.get("VIBE_YTDLP")
    if override:
        return override if sx.is_file(override) else sx.which(override)
    scripts = sx.dirname(env_python(sx, python_env_dir(sx)))
    exe = sx.join(scripts, "yt-dlp.exe" if sx.os == "windows" else "yt-dlp")
    return exe if sx.is_file(exe) else sx.which("yt-dlp")


def _detect_ytdlp(sx: System, tool: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any]:
    exe = ytdlp_bin(sx)
    if not exe:
        return found("missing", detail="VIBE_YTDLP selects a missing executable." if sx.env.get("VIBE_YTDLP") else "")
    code, out = sx.run([exe, "--ignore-config", "--no-plugin-dirs", "--version"])
    if code:
        return found("broken", exe, detail="The yt-dlp command failed its configuration-free version check.")
    return found("ok", exe, _first_line(out) or "installed")


CAPTION_FILTERS = ("ass", "subtitles", "drawtext")


class MediaArchive(NamedTuple):
    url: str
    size: int
    sha256: str
    mirror: str | None = None


# Fixed inputs only. A plan or an API caller cannot supply a download URL or a digest.
MEDIA_ARCHIVES = {
    ("macos", "arm64"): (
        MediaArchive("https://ffmpeg.martin-riedl.de/download/macos/arm64/1789931890_9.0.2/ffmpeg.zip",
                     28395699, "c8ed4c4e6978a03c485edbfe4e0a5dc2380f8a30bba5150531b31b094492d924"),
        MediaArchive("https://ffmpeg.martin-riedl.de/download/macos/arm64/1789931890_9.0.2/ffprobe.zip",
                     28317701, "fcbe839537485eaee7a7a8bc5cbc0f90d53617e80943e8a5b2e31cb851197ea6"),
    ),
    ("macos", "x86_64"): (
        MediaArchive("https://ffmpeg.martin-riedl.de/download/macos/amd64/1789931006_9.0.2/ffmpeg.zip",
                     33816391, "7c6b4125b191cbf773832dc51f424cf2b6bb7da43007d1e066f95909e47cacd4"),
        MediaArchive("https://ffmpeg.martin-riedl.de/download/macos/amd64/1789931006_9.0.2/ffprobe.zip",
                     33719233, "2322438ed2f6319a691291b247d09c69dcaa3a982460d1f269a7e1af335cfdfd"),
    ),
    ("windows", "x86_64"): (
        MediaArchive("https://www.gyan.dev/ffmpeg/builds/packages/ffmpeg-9.0.2-essentials_build.zip",
                     114768076, "60f467265b1e312373dbcd92200c2618a74850f98d3d078e94296bb3fa2047ba",
                     "https://github.com/GyanD/codexffmpeg/releases/download/9.0.2/ffmpeg-9.0.2-essentials_build.zip"),
    ),
}


def _fetch_archive(archive: MediaArchive, dest: Path, start: float, span: float) -> None:
    """Retry a short read at the exact offset. A server can ignore Range and start over."""
    error = ""
    for url in (archive.url, archive.mirror or archive.url, archive.url):
        offset = dest.stat().st_size if dest.exists() else 0
        headers = {"User-Agent": "Vibe-Edit/setup"}
        if offset:
            headers["Range"] = f"bytes={offset}-"
        _progress(start + span * offset / archive.size, f"Downloading {url.rsplit('/', 1)[-1]}")
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=30) as response:
                if response.status == 206:
                    expected = f"bytes {offset}-{archive.size - 1}/{archive.size}"
                    if response.getheader("Content-Range") != expected:
                        dest.unlink(missing_ok=True)
                        error = "Incomplete or incorrect download range."
                        continue
                elif response.status == 200:
                    offset = 0
                else:
                    raise OSError(f"Unexpected HTTP status {response.status}.")
                with dest.open("ab" if offset else "wb") as out:
                    while chunk := response.read(512 * 1024):
                        if out.tell() + len(chunk) > archive.size:
                            raise ValueError("Download exceeds the expected archive size.")
                        out.write(chunk)
                        _progress(start + span * out.tell() / archive.size,
                                  f"FFmpeg tools: {out.tell() / 1e6:.1f} of {archive.size / 1e6:.1f} MB")
        except (OSError, http.client.HTTPException) as exc:
            error = str(exc)
            if getattr(exc, "code", None) == 416:
                dest.unlink(missing_ok=True)
            continue
        if dest.stat().st_size != archive.size:
            error = f"Download stopped at {dest.stat().st_size} of {archive.size} bytes."
            continue
        digest = hashlib.sha256()
        with dest.open("rb") as inp:
            for block in iter(lambda: inp.read(1024 * 1024), b""):
                digest.update(block)
        if digest.hexdigest() == archive.sha256:
            return
        dest.unlink()
        error = f"SHA-256 mismatch for {archive.url}."
        if not offset:
            break
    raise ValueError(f"Could not verify {archive.url}. {error}")


def _install_media(sx: System) -> dict[str, Any]:
    """Only the final atomic pin makes this private pair visible to jobs."""
    archives = MEDIA_ARCHIVES[sx.os, sx.arch]
    tools = Path(app_data_dir(sx)).resolve() / "tools"
    folder = None
    pinned = False
    try:
        tools.mkdir(parents=True, exist_ok=True)
        folder = Path(tempfile.mkdtemp(prefix="ffmpeg-9.0.2-", dir=tools))
        windows = sx.os == "windows"
        prefix = "ffmpeg-9.0.2-essentials_build/bin/" if windows else ""
        names = ["ffmpeg.exe", "ffprobe.exe"] if windows else ["ffmpeg", "ffprobe"]
        for i, archive in enumerate(archives):
            dest = folder / "download.zip"
            _fetch_archive(archive, dest, 90 * i / len(archives), 90 / len(archives))
            with zipfile.ZipFile(dest) as package:
                # Never extract paths, links or additional files from the archive.
                for name in names if windows else [names[i]]:
                    with package.open(prefix + name) as src, (folder / name).open("xb") as out:
                        shutil.copyfileobj(src, out)
                    (folder / name).chmod(0o755)
            dest.unlink()
        _progress(95, "Checking FFmpeg, FFprobe and caption filters")
        result = pin_toolchain(str(folder / names[0]), sx)
        pinned = result["ok"]
        return result
    except (OSError, ValueError, KeyError, zipfile.BadZipFile, RuntimeError) as exc:
        return {"ok": False, "message": f"FFmpeg setup failed. {exc} No new pair was pinned."}
    finally:
        if folder and not pinned:
            shutil.rmtree(folder, ignore_errors=True)


def _full_ffmpeg(sx: System, name: str) -> str | None:
    """An explicit override, the saved pair or the full Homebrew build."""
    explicit = sx.env.get("VIBE_" + name.upper())
    if explicit:
        return explicit
    pinned = media_pins(app_data_dir(sx)).get(name)
    if pinned:
        return pinned
    if sx.os == "macos":
        for d in FULL_FFMPEG_DIRS:
            p = sx.join(d, name)
            if os.access(p, os.X_OK):
                return p
    return None


def _filters(sx: System, ffmpeg_bin: str) -> set[str]:
    code, out = sx.run([ffmpeg_bin, "-hide_banner", "-filters"], timeout=20)
    return {ln.split()[1] for ln in out.splitlines() if len(ln.split()) > 2 and "->" in ln} if code == 0 else set()


def _ffmpeg_candidates(sx: System) -> list[str]:
    """Every FFmpeg on this machine Vibe Edit could use: ffmpeg-full, each one on PATH, then the usual folders."""
    exe = "ffmpeg.exe" if sx.os == "windows" else "ffmpeg"
    out: list[str] = []
    if sx.os == "macos":
        out += [sx.join(d, exe) for d in FULL_FFMPEG_DIRS]
    sep = ";" if sx.os == "windows" else ":"
    out += [sx.join(d, exe) for d in (sx.env.get("PATH") or "").split(sep) if d]
    out += [sx.join(d, exe) for d in KNOWN_BIN_DIRS.get(sx.os, [])]
    if sx.os != "windows":
        out.append(sx.join(sx.home, ".local", "bin", exe))
    seen: list[str] = []
    for p in out:
        if p not in seen:
            seen.append(p)
    return seen


def find_capable_ffmpeg(sx: System, skip: str | None = None) -> str | None:
    """The first FFmpeg (with an ffprobe beside it) that has every caption and title filter."""
    key = ("capable_ffmpeg", skip)
    if key in sx._cache:
        return sx._cache[key]
    hit = None
    for p in _ffmpeg_candidates(sx):
        if p == skip or not sx.is_file(p):
            continue
        probe = sx.join(sx.dirname(p), "ffprobe.exe" if sx.os == "windows" else "ffprobe")
        if not sx.is_file(probe):
            continue
        if (set(CAPTION_FILTERS) <= _filters(sx, p) and sx.run([p, "-version"])[0] == 0
                and sx.run([probe, "-version"])[0] == 0):
            hit = p
            break
    sx._cache[key] = hit
    return hit


def _detect_ffmpeg(sx: System) -> dict[str, Any]:
    """FFmpeg must also have the caption and title filters, or plan renders fail at the last step."""
    full = _full_ffmpeg(sx, "ffmpeg")
    if full:
        code, out = sx.run([full, "-version"], timeout=20)
        res = found("ok", full, ffmpeg_version(out) or "installed") if code == 0 else \
            found("broken", full, None, f"{full} failed to run.")
    else:
        res = _bin(sx, "ffmpeg", ["-version"], ffmpeg_version)
    if res["status"] != "ok":
        return res
    have = _filters(sx, res["path"])
    missing = [f for f in CAPTION_FILTERS if f not in have]
    if missing:
        res["status"] = "outdated"
        other = find_capable_ffmpeg(sx, skip=res["path"])
        if other:
            fix = (f"A full FFmpeg is already at {other}. Run vibe-edit setup ffmpeg --confirm so the app, the CLI "
                   "and every job use it.")
        elif sx.os in ("macos", "windows"):
            fix = "Run vibe-edit setup ffmpeg --confirm for a full build."
            if sx.os == "macos":
                fix += " Homebrew users can also install ffmpeg-full."
        else:
            fix = "Install an FFmpeg build with libass and freetype, then run vibe-edit doctor again."
        res["detail"] = (f"This FFmpeg has no {', '.join(missing)} filter, so captions and titles cannot render. "
                         + fix)
    return res


# ---------------------------------------------------------------------------------------------- toolchain pin

TOOLCHAIN_FILE = "toolchain.json"


def toolchain_path(sx: System) -> str:
    """Shared configuration keeps FFmpeg consistent between the CLI and MCP server."""
    return sx.join(app_data_dir(sx), TOOLCHAIN_FILE)


def pin_toolchain(ffmpeg_bin: str, sx: System | None = None) -> dict[str, Any]:
    """Record a verified FFmpeg and its ffprobe. Only pins a build that has every caption and title filter."""
    sx = sx or System()
    probe = sx.join(sx.dirname(ffmpeg_bin), "ffprobe.exe" if sx.os == "windows" else "ffprobe")
    if not sx.is_file(ffmpeg_bin) or not sx.is_file(probe):
        return {"ok": False, "message": f"No FFmpeg and ffprobe pair at {ffmpeg_bin}."}
    filters = _filters(sx, ffmpeg_bin)
    missing = [f for f in CAPTION_FILTERS if f not in filters]
    if missing:
        return {"ok": False, "message": f"{ffmpeg_bin} has no {', '.join(missing)} filter, so it was not pinned."}
    for executable in (ffmpeg_bin, probe):
        if sx.run([executable, "-version"])[0] != 0:
            return {"ok": False, "message": f"{executable} failed to run. No new pair was pinned."}
    data = {"ffmpeg": ffmpeg_bin, "ffprobe": probe, "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%S")}
    target = toolchain_path(sx)
    sx.write_text(target, json.dumps(data, indent=2) + "\n")
    return {"ok": True, "path": target, **data,
            "message": f"The app, the CLI and every job now use {ffmpeg_bin}."}


def ensure_pinned(sx: System) -> dict[str, Any] | None:
    """Pin a caption-capable FFmpeg when none is saved yet.

    AI apps start Vibe Edit through the launcher, which puts Node's folder first on PATH. Without a saved pair, that
    PATH order could pick a plainer FFmpeg than the one a terminal finds. Pinning the verified build here means every
    process runs the same FFmpeg. An FFmpeg the user chose with VIBE_FFMPEG is left alone.
    """
    if sx.env.get("VIBE_FFMPEG") or sx.env.get("VIBE_FFPROBE") or media_pins(app_data_dir(sx)):
        return None
    row = _detect_ffmpeg(sx)
    candidate = row.get("path") if row.get("status") == "ok" else find_capable_ffmpeg(sx, skip=row.get("path"))
    if not candidate:
        return None
    res = pin_toolchain(candidate, sx)
    return res if res.get("ok") else None


def _node_fix(sx: System) -> str:
    if sx.os == "macos" and _brew(sx):
        return _q([_brew(sx), "install", "node"], sx.os)
    if sx.os == "windows" and sx.which("winget"):
        return "winget install --id OpenJS.NodeJS.LTS -e"
    if sx.os == "linux" and sx.is_file(sx.join(sx.env.get("NVM_DIR") or sx.join(sx.home, ".nvm"), "nvm.sh")):
        return '. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm install 22'
    target = {"macos": "macOS installer (.pkg)", "windows": "Windows installer (.msi)"}.get(sx.os, "Linux instructions")
    return f"Use the LTS {target} at {TOOL_BY_ID['node']['download']}"


def _detect_tool(sx: System, tool: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any]:
    tid = tool["id"]
    if tid == "ffmpeg":
        return _detect_ffmpeg(sx)
    if tid == "ffprobe":
        full = _full_ffmpeg(sx, "ffprobe")
        if full:
            code, out = sx.run([full, "-version"], timeout=20)
            if code == 0:
                return found("ok", full, ffmpeg_version(out) or "installed")
        return _bin(sx, "ffprobe", ["-version"], ffmpeg_version)
    if tid == "node":
        res = _bin(sx, "node", ["--version"])
        if res["status"] == "ok" and not at_least(res["version"], tool["min_version"]):
            res["status"] = "outdated"
        if res["status"] != "ok":
            res["detail"] = (f"Vibe Edit needs Node.js {tool['min_version']} or newer. "
                             f"Node.js 22 LTS or a newer LTS includes npm. {_node_fix(sx)}")
        return res
    if tid == "python3":
        return _detect_python(sx, tool, ctx)
    if tid == "python-env":
        return _detect_env(sx, tool, ctx)
    if tid == "hw-encoders":
        return _detect_hw(sx, tool, ctx)
    if tid == "chromium":
        return _detect_chrome(sx, tool, ctx)
    if tid == "blender":
        return _detect_blender(sx, tool, ctx)
    if tid == "resolve":
        return _detect_resolve(sx, tool, ctx)
    if tid == "cuda":
        return _detect_cuda(sx, tool, ctx)
    if tid == "imagemagick":
        return _detect_imagemagick(sx, tool, ctx)
    if tid == "yt-dlp":
        return _detect_ytdlp(sx, tool, ctx)
    if tid == "opencv":
        return _detect_opencv(sx, tool, ctx)
    kind = tool.get("kind")
    if kind == "python":
        return _python_pkg(sx, tool, ctx)
    if kind == "node-lib":
        return _node_lib(sx, tool, ctx)
    if kind == "node-cli":
        return _node_cli(sx, tool, ctx)
    if kind == "binary":
        return _bin(sx, tool["bins"][0], ["--version"])
    return found("missing")


def applicable(sx: System, tool: dict[str, Any]) -> tuple[bool, str]:
    only = tool.get("only")
    if not only:
        return True, ""
    if only == ("macos", "arm64"):
        ok = sx.os == "macos" and sx.arch == "arm64"
        return ok, "" if ok else "Only for Apple Silicon Macs. Use faster-whisper here."
    ok = sx.os in only
    return ok, "" if ok else "Not used on this platform."


# ---------------------------------------------------------------------------------------------- recipes


def _q(cmd: list[str], os_name: str | None = None) -> str:
    """One command line the user can paste into their shell."""
    if not cmd:
        return ""
    if (os_name or _os_name(sys.platform)) == "windows":
        return subprocess.list2cmdline(cmd)
    return " ".join(shlex.quote(c) if re.search(r"[^\w@%+=:,./\\-]", c) else c for c in cmd)


def _brew(sx: System) -> str | None:
    return sx.which("brew") or next((p for p in ("/opt/homebrew/bin/brew", "/usr/local/bin/brew") if sx.is_file(p)),
                                    None)


def _sudo(sx: System, cmd: list[str]) -> list[str]:
    return cmd if sx.is_root else ["sudo", *cmd]


def _pip_target(sx: System) -> tuple[str, list[dict[str, Any]], str]:
    """Where Python packages go. Never into a virtual environment the user activated for another project."""
    env_dir = python_env_dir(sx)
    py = env_python(sx, env_dir)
    if engine_uses_env(sx):
        return sx.python_exe, [], "Installs into the Vibe Edit Python environment."
    if sx.is_file(py):
        return py, [], "Installs into the Vibe Edit Python environment."
    note = "Creates the Vibe Edit Python environment, then installs into it."
    if sx.in_venv:
        note += " Your own virtual environment is not touched."
    return py, _env_steps(sx, env_dir), note


def _env_blocker(sx: System, *, clear: bool = False) -> str | None:
    """An interpreter override grants no write access. Custom environments need our creation marker."""
    if _pinned_python(sx):
        return (f"VIBE_EDIT_PYTHON selects {sx.python_exe}, which Vibe Edit does not manage. "
                "Run setup without that override for this process to use the private environment.")
    folder = python_env_dir(sx)
    config = sx.join(folder, "pyvenv.cfg")
    if any(sx.is_link(p) for p in (folder, config, sx.dirname(env_python(sx, folder)), sx.join(folder, "lib"))):
        return "The Python environment contains a linked folder or configuration. Choose a fresh private folder."
    if not sx.exists(folder) or (not clear and not sx.is_file(folder) and not sx.listdir(folder)):
        return None
    cfg = sx.read_text(config) or ""
    # Older releases created unmarked virtual environments in this one app-owned location.
    default = sx.join(app_data_dir(sx), "python-env")
    marked = bool(re.search(r"(?m)^prompt\s*=\s*['\"]?vibe-edit['\"]?\s*$", cfg))
    if (not re.search(r"(?im)^include-system-site-packages\s*=\s*false\s*$", cfg)
            or (not marked and (folder != default or clear))):
        return (f"Setup cannot verify ownership of {folder}. Nothing there was changed. "
                "Choose a new, empty VIBE_EDIT_PYTHON_ENV for this process.")
    return None


def _is_venv_python(sx: System, exe: str) -> bool:
    return sx.exists(sx.join(sx.dirname(sx.dirname(exe)), "pyvenv.cfg"))


def base_python(sx: System) -> tuple[list[str], str | None, list[dict[str, Any]]]:
    """The existing interpreter to build the environment from, its version and legacy prerequisite list.

    Python 3.12 or 3.11 when present, because speech and vision wheels arrive late for brand-new versions.
    """
    if "base_python" in sx._cache:
        return sx._cache["base_python"]
    current = ".".join(sx.python_version.split(".")[:2])
    if current == GOOD_PYTHONS[0] and not sx.in_venv and not engine_uses_env(sx):
        return [sx.python_exe], current, []
    found_py: tuple[list[str], str | None, list[dict[str, Any]]] | None = None
    for v in GOOD_PYTHONS:
        if sx.os == "windows":
            break
        cands = [sx.which(f"python{v}")]
        if sx.os == "macos":
            cands += [f"/opt/homebrew/opt/python@{v}/bin/python{v}", f"/usr/local/opt/python@{v}/bin/python{v}",
                      f"/Library/Frameworks/Python.framework/Versions/{v}/bin/python{v}"]
        else:
            cands += [f"/usr/bin/python{v}", f"/usr/local/bin/python{v}"]
        hit = next((c for c in cands if c and sx.is_file(c) and not _is_venv_python(sx, c)), None)
        if hit:
            found_py = ([hit], v, [])
            break
    # A Windows launcher can install a requested but missing version, even during a probe.
    if found_py is None:
        found_py = ([sx.python_exe], current, [])
    sx._cache["base_python"] = found_py
    return found_py


def _env_steps(sx: System, env_dir: str, clear: bool = False) -> list[dict[str, Any]]:
    py = env_python(sx, env_dir)
    base, version, pre = base_python(sx)
    label = ("Recreate the environment from scratch" if clear else "Create the Vibe Edit Python environment") + \
        (f" on Python {version}" if version else "")
    return [
        *pre,
        {"label": label, "cmd": [*base, "-m", "venv", "--prompt", "vibe-edit", *(["--clear"] if clear else []), env_dir]},
        {"label": "Update pip inside it", "cmd": [py, "-m", "pip", "install", "--upgrade", "pip"]},
    ]


def _step(label: str, cmd: list[str], sudo: bool = False) -> dict[str, Any]:
    return {"label": label, "cmd": cmd, "sudo": sudo}


def plan_for(sx: System, tool: dict[str, Any], method: str = "auto", repair: bool = False) -> dict[str, Any]:
    """Build the exact commands for one tool. Detection only, no installs."""
    tid = tool["id"]
    plan: dict[str, Any] = {
        "toolId": tid, "method": "none", "manager": None, "steps": [], "needsSudo": False, "manual": False,
        "downloadUrl": tool.get("download"), "notes": [], "verify": tool.get("verify"),
        "action": "repair" if repair else "install", "available": True, "platform": sx.os,
    }
    if tool.get("size_note"):
        plan["notes"].append(tool["size_note"])
    ok, why = applicable(sx, tool)
    if not ok:
        plan.update(available=False, manual=True, notes=[why])
        return plan
    if tool.get("install_as"):
        inner = plan_for(sx, TOOL_BY_ID[tool["install_as"]], method, repair)
        inner["toolId"] = tid
        return inner

    if tid == "hw-encoders":
        plan.update(available=False, manual=True,
                    notes=["Comes with FFmpeg and your graphics driver. Update the driver or use an FFmpeg build "
                           "with hardware encoders (Homebrew and Gyan builds include them)."])
        return plan
    if tid == "python-env":
        env_dir = python_env_dir(sx)
        blocker = _env_blocker(sx, clear=repair)
        if blocker:
            return _unavailable(plan, blocker)
        steps = _env_steps(sx, env_dir, clear=repair)
        steps.append(_step("Install numpy for faster audio analysis",
                           [env_python(sx, env_dir), "-m", "pip", "install", "--upgrade", "numpy"]))
        _, version, _ = base_python(sx)
        notes = [f"Location: {env_dir}", "New Vibe Edit commands use this environment by default."]
        if version:
            notes.insert(1, f"Built on Python {version}.")
        if repair:
            notes.append("Rebuilding removes the packages inside it. Install the speech model again afterwards "
                         "with vibe-edit setup.")
        plan.update(method="venv", manager="python", steps=steps, notes=notes)
        return plan
    if tid == "ffmpeg" and method in ("auto", "download"):
        other = find_capable_ffmpeg(sx)
        if other:
            plan.update(method="pin", manager="vibe-edit", steps=[
                _step(f"Use the full FFmpeg at {other} for the app, the CLI and every job",
                      [sx.python_exe, "-m", "engine.setup_tools", "pin-ffmpeg", other])])
            plan["notes"].append(f"Saved in {toolchain_path(sx)}. Nothing is downloaded.")
            return plan

        archives = MEDIA_ARCHIVES.get((sx.os, sx.arch))
        if archives:
            plan.update(method="download", manager="vibe-edit", steps=[
                _step("Download and verify FFmpeg and FFprobe",
                      ["vibe-edit", "setup", "ffmpeg", "--method", "download", "--confirm"])])
            plan["notes"] = [f"FFmpeg and FFprobe 9.0.2 (GPL v3 or later) go in {sx.join(app_data_dir(sx), 'tools')}."]
            for archive in archives:
                plan["notes"].append(f"{archive.url} ({archive.size:,} bytes, SHA-256 {archive.sha256})")
                if archive.mirror:
                    plan["notes"].append(f"Mirror with the same SHA-256: {archive.mirror}")
            return plan

    large = bool(tool.get("large"))
    if method == "auto":
        if large or tid in ("node", "python3", "chromium"):
            method = "download"
        elif tool.get("pip"):
            method = "pip"
        elif tool.get("node_tools"):
            method = "node_tools"
        elif tool.get("pm", {}).get(sx.os):
            method = "package_manager"
        else:
            method = "download"

    if method == "download":
        plan.update(method="download", manual=True)
        if tid == "node":
            plan["notes"].append(_node_fix(sx))
        if tool.get("manual_steps"):
            plan["notes"].append(tool["manual_steps"])
        elif large:
            plan["notes"].append("Large app: download it from the official page, install it, then run Verify. "
                                 "Ask for the package manager route if you prefer it.")
        if not plan["downloadUrl"]:
            plan["downloadUrl"] = tool.get("docs")
        return plan

    if method == "pip":
        if not tool.get("pip"):
            return _unavailable(plan, f"{tool['name']} has no pip package.")
        if tid == "yt-dlp" and sx.env.get("VIBE_YTDLP"):
            return _unavailable(plan, "VIBE_YTDLP overrides the private executable. Check the override first.")
        blocker = _env_blocker(sx)
        if blocker:
            return _unavailable(plan, blocker)
        py, pre, note = _pip_target(sx)
        pkgs = list(tool["pip"])
        if tid == "opencv" and repair:
            # Any OpenCV build owns the same cv2 folder, so remove the ones there before installing 4.x.
            dists = sx.dists() if py == sx.python_exe else {}
            if py != sx.python_exe and sx.is_file(py):
                dists = sx.env_dists(py) or {}
            have = [d for d in tool["dists"] if dists.get(_norm_dist(d))]
            if have:
                pre = pre + [_step(f"Remove the OpenCV build without face detection ({', '.join(have)})",
                                   [py, "-m", "pip", "uninstall", "-y", *have])]
        plan.update(method="pip", manager="pip", steps=pre + [
            _step(f"Install {', '.join(pkgs)}", [py, "-m", "pip", "install", "--upgrade", *pkgs])])
        plan["notes"].append(note)
        return plan

    if method in ("npm", "node_tools"):
        pkgs = tool.get("node_tools")
        if not pkgs:
            return _unavailable(plan, f"{tool['name']} has no npm package.")
        npm = sx.which("npm")
        node = sx.which("node")
        if not npm or not node:
            return _unavailable(plan, "Install Node.js first (it includes npm).")
        need = tool.get("min_node")
        if need and not at_least(parse_version(sx.run([node, "--version"])[1]), need):
            return _unavailable(plan, f"{tool['name']} needs Node.js {need} or newer.")
        if tid == "remotion":
            plan["notes"].append(tool["license"])
        tools_dir = node_tools_dir(sx)
        if sx.is_link(tools_dir) or sx.is_link(sx.join(tools_dir, "node_modules")):
            return _unavailable(plan, "Choose an unlinked Vibe Edit node tools folder.")
        if sx.env.get("VIBE_EDIT_NODE_TOOLS") and sx.listdir(tools_dir):
            # A private npm prefix contains only npm's generated files and the requested dependencies.
            try:
                pkg = json.loads(sx.read_text(sx.join(tools_dir, "package.json")) or "{}")
            except ValueError:
                pkg = {}
            allowed = {re.sub(r"@[^/]+$", "", dep) for t in TOOLS for dep in t.get("node_tools", [])}
            if (set(sx.listdir(tools_dir)) - {"node_modules", "package.json", "package-lock.json"}
                    or not isinstance(pkg, dict) or set(pkg) != {"dependencies"}
                    or not isinstance(pkg["dependencies"], dict) or set(pkg["dependencies"]) - allowed):
                return _unavailable(plan, "VIBE_EDIT_NODE_TOOLS points to an existing project. Choose an empty folder.")
        steps = [_step(f"Install {', '.join(pkgs)} into the Vibe Edit node tools folder",
                       [npm, "install", "--prefix", tools_dir, "--no-global", "--ignore-scripts",
                        "--no-audit", "--no-fund", "--save-exact", *pkgs])]
        if tid == "playwright":
            cli = sx.join(tools_dir, "node_modules", "playwright", "cli.js")
            system = None if repair else system_chrome(sx)
            if system:
                plan["notes"].append(f"Renders will use the installed browser at {system}, so no extra browser "
                                     f"download is needed. For Playwright's own Chromium: {node} {cli} install chromium")
            else:
                steps.append(_step("Download Playwright's Chromium", [node, cli, "install", "chromium"]))
            if not system and sx.os == "linux":
                plan["notes"].append("On a fresh Linux machine Chromium may also need system libraries.")
        plan.update(method=method, manager="npm", steps=steps,
                    notes=plan["notes"] + [f"Location: {tools_dir}. No admin rights needed."])
        return plan

    if method == "package_manager":
        spec = tool.get("pm", {}).get(sx.os)
        if not spec:
            return _unavailable(plan, f"No package manager recipe for {tool['name']} on this platform.")
        mgr, pkg = spec
        pkgs = pkg.split()
        if mgr in ("brew", "brew-cask"):
            brew = _brew(sx)
            if not brew:
                plan["notes"].append("Homebrew is not installed. Get it from https://brew.sh or use the download link.")
                return _unavailable(plan, "Homebrew not found.", keep_notes=True)
            # Repair reinstalls a formula that is already there; a missing one (ffmpeg-full in place of the
            # slim ffmpeg, for example) is a plain install.
            have = mgr == "brew-cask" or sx.exists(sx.join(sx.dirname(sx.dirname(brew)), "opt", pkgs[0]))
            verb = "reinstall" if repair and have else "install"
            cmd = [brew, verb, *(["--cask"] if mgr == "brew-cask" else []), *pkgs]
            plan.update(method="package_manager", manager="brew", steps=[_step(f"brew {verb} {pkg}", cmd)])
            return plan
        if mgr == "winget":
            winget = sx.which("winget")
            if not winget:
                return _unavailable(plan, "winget is not available. Install App Installer from the Microsoft Store "
                                          "or use the download link.")
            verb = "upgrade" if repair else "install"
            cmd = [winget, verb, "--id", pkg, "-e", "--source", "winget", "--accept-package-agreements",
                   "--accept-source-agreements", "--disable-interactivity"]
            plan.update(method="package_manager", manager="winget", steps=[_step(f"winget {verb} {pkg}", cmd)])
            plan["notes"].append("Windows may show an administrator prompt for some packages.")
            return plan
        if mgr == "apt":
            if not sx.which("apt-get"):
                return _unavailable(plan, "apt-get is not available. Install it with your distribution's package "
                                          f"manager ({pkg}) or use the download link.")
            cmd = _sudo(sx, ["apt-get", "install", "-y", *pkgs])
            plan.update(method="package_manager", manager="apt", steps=[_step(f"apt-get install {pkg}", cmd,
                                                                              sudo=not sx.is_root)],
                        needsSudo=not sx.is_root)
            plan["notes"].append("If apt cannot find the package, run sudo apt-get update first.")
            return plan
        if mgr == "snap":
            if not sx.which("snap"):
                return _unavailable(plan, "snap is not available. Use the download link.")
            cmd = _sudo(sx, ["snap", "install", *pkgs])
            plan.update(method="package_manager", manager="snap", steps=[_step(f"snap install {pkg}", cmd,
                                                                               sudo=not sx.is_root)],
                        needsSudo=not sx.is_root)
            return plan
    return _unavailable(plan, f"Unknown install method {method}.")


def _into_new_env(sx: System, plan: dict[str, Any]) -> dict[str, Any]:
    """A pip plan without the environment steps, for when python-env is created earlier in the same run."""
    env_py = env_python(sx, python_env_dir(sx))
    steps = [st for st in plan["steps"] if st["cmd"] and st["cmd"][0] == env_py and "pip" in st["cmd"]
             and "--upgrade" in st["cmd"] and st["cmd"][-1] != "pip"]
    return {**plan, "steps": steps or plan["steps"]}


def _unavailable(plan: dict[str, Any], reason: str, keep_notes: bool = False) -> dict[str, Any]:
    plan.update(available=False, manual=True, method=plan.get("method") if keep_notes else "download")
    plan["notes"] = (plan["notes"] if keep_notes else plan["notes"]) + ([reason] if reason not in plan["notes"] else [])
    return plan


def plan_preview(plan: dict[str, Any]) -> dict[str, Any]:
    """JSON-friendly plan with readable command lines."""
    os_name = plan.get("platform")
    out = {k: v for k, v in plan.items() if k != "steps"}
    out["steps"] = [{"label": s["label"], "command": _q(s["cmd"], os_name), "argv": s["cmd"],
                     "sudo": s.get("sudo", False)} for s in plan["steps"]]
    out["commands"] = [s["cmd"] for s in plan["steps"]]
    out["commandLines"] = [_q(s["cmd"], os_name) for s in plan["steps"]]
    return out


def resolve_tool_id(sx: System, tool_id: str) -> str:
    if tool_id == "whisper":
        return speech_model_id(sx)
    return tool_id


# ---------------------------------------------------------------------------------------------- check


def check_report(sx: System | None = None) -> dict[str, Any]:
    """Full doctor report: tool rows, groups, encoders, folders, recommended set and summary."""
    sx = sx or System()
    ctx: dict[str, Any] = {}
    if not engine_uses_env(sx) and sx.is_file(env_python(sx, python_env_dir(sx))):
        ctx["env_dists"] = sx.env_dists(env_python(sx, python_env_dir(sx)))
    node = sx.which("node")
    if node:
        _, out = sx.run([node, "--version"])
        ctx["node_version"] = parse_version(out)
    with cf.ThreadPoolExecutor(max_workers=8) as pool:
        enc_future = pool.submit(detect_encoders, sx)
        if node:
            pool.submit(node_packages, sx, ctx)
        ctx["encoders"] = enc_future.result()

        def one(tool: dict[str, Any]) -> dict[str, Any]:
            ok, why = applicable(sx, tool)
            res = _detect_tool(sx, tool, ctx) if ok else found("not_applicable", detail=why)
            return _row(sx, tool, res)

        rows = list(pool.map(one, TOOLS))
    by_id = {r["id"]: r for r in rows}
    # A new private environment will not inherit packages from the interpreter that ran setup.
    target_rows = by_id.copy()
    if not engine_uses_env(sx) and not _pinned_python(sx):
        target_ctx = {**ctx, "target_env": env_python(sx, python_env_dir(sx))}
        for tid in (*TRANSCRIBERS, FACE_TOOL):
            tool = TOOL_BY_ID[tid]
            if applicable(sx, tool)[0]:
                target_rows[tid] = _detect_tool(sx, tool, target_ctx)
    auto_speech = sx.env.get("VIBE_EDIT_TRANSCRIBER", "auto").lower() == "auto"
    recommended_missing = [tid for tid in recommended_ids(sx) if not _satisfied(target_rows, tid, auto_speech)]
    req_missing = [r["id"] for r in rows if r["required"] and r["status"] not in ("ok",)]
    return {
        "platform": {"os": sx.os, "arch": sx.arch, "python": sx.python_exe, "pythonVersion": sx.python_version,
                     "inVirtualEnv": sx.in_venv, "externallyManaged": sx.externally_managed,
                     "packageManager": _package_manager_name(sx)},
        "tools": rows,
        "groups": [{**g, "tools": [t["id"] for t in TOOLS if t["group"] == g["id"]]} for g in GROUPS],
        "categories": TOOL_CATEGORIES,
        "encoders": ctx["encoders"],
        "folders": {"appData": app_data_dir(sx), "pythonEnv": python_env_dir(sx),
                    "pythonEnvPython": env_python(sx, python_env_dir(sx)), "engineUsesPythonEnv": engine_uses_env(sx),
                    "nodeTools": node_tools_dir(sx), "nodeSearchPaths": node_module_paths(sx)},
        "recommended": {"ids": recommended_ids(sx), "missing": recommended_missing},
        "summary": readiness(sx, by_id, req_missing),
        "toolchain": {"file": toolchain_path(sx), "ffmpeg": (by_id.get("ffmpeg") or {}).get("path"),
                      "ffprobe": (by_id.get("ffprobe") or {}).get("path"), "python": sx.python_exe,
                      "pythonVersion": sx.python_version},
        "aiPrompts": AI_SETUP_PROMPTS,
    }


def _satisfied(by_id: dict[str, dict[str, Any]], tid: str, auto_speech: bool = True) -> bool:
    """Good enough for the recommended set. An environment that exists but is not in use, or runs a Python
    that is newer than speech wheels, is not rebuilt automatically; doctor lists it under needs attention."""
    if tid == "ffmpeg" and by_id.get("ffprobe", {}).get("status") != "ok":
        return False
    if tid in TRANSCRIBERS and auto_speech:
        return any(by_id.get(t, {}).get("status") == "ok" for t in TRANSCRIBERS)
    status = by_id.get(tid, {}).get("status")
    if tid == "python-env":
        return status in ("ok", "inactive")
    return status == "ok"


FIX_COMMANDS = {"python3": None, "python-env": "vibe-edit setup python-env --confirm"}


def readiness(sx: System, by_id: dict[str, dict[str, Any]], req_missing: list[str]) -> dict[str, Any]:
    """Ready only when the required tools work, FFmpeg can draw captions and titles, and a speech model is in.

    The one fix names the first thing to do; `vibe-edit setup` does all of them at once.
    """
    rows = list(by_id.values())
    speech_id = speech_model_id(sx)
    choice = sx.env.get("VIBE_EDIT_TRANSCRIBER", "auto").lower()
    available = [t for t in TRANSCRIBERS if by_id.get(t, {}).get("status") == "ok"]
    cpp = sx.env.get("VIBE_WHISPER_CPP_MODEL")
    if cpp and sx.is_file(cpp) and sx.which("whisper-cli"):
        available.append("whisper-cli")
    selected = (available[0] if available else "acoustic") if choice == "auto" else choice
    speech_ok = selected in available
    if selected == "command":
        from engine.recognizer import arguments
        from engine.common import EngineError
        try:
            speech_ok = bool(sx.which(arguments(sx.env.get("VIBE_EDIT_TRANSCRIBER_COMMAND", ""))[0]))
        except EngineError:
            speech_ok = False
    if selected in TRANSCRIBERS:
        speech_id = selected
    ffmpeg = by_id.get("ffmpeg") or {}
    captions_ok = ffmpeg.get("status") == "ok"
    fix: dict[str, Any] | None = None
    for tid in req_missing:
        row = by_id[tid]
        if tid == "ffmpeg" and row["status"] == "outdated":
            why = "This FFmpeg cannot draw captions or titles."
        elif tid in ("ffmpeg", "ffprobe") and row["status"] == "inactive":
            why = f"{row['name']} is outside PATH. Setup will check for a working pair before installing."
        elif row["status"] == "missing":
            why = f"{row['name']} is not installed."
        else:
            why = row.get("detail") or f"{row['name']} needs attention."
        cmd = FIX_COMMANDS.get(tid, f"vibe-edit setup {tid} --confirm")
        if tid in ("ffmpeg", "ffprobe") and sx.env.get("VIBE_" + tid.upper()):
            key = "VIBE_" + tid.upper()
            if sx.env[key] != media_pins(app_data_dir(sx)).get(tid):
                why = f"{key} selects a build that does not work."
                cmd = f"Remove-Item Env:{key}" if sx.os == "windows" else f"unset {key}"
        if tid == "node":
            why = "Vibe Edit needs Node.js 22.6 or newer and npm."
            cmd = _node_fix(sx)
        if tid == "python3":
            why = row.get("detail") or "Python 3.10 or newer is needed to run the engine."
            cmd = None
        fix = {"id": tid, "message": why, "command": cmd, "url": row.get("docsUrl") if cmd is None else None}
        break
    face_row = by_id.get(FACE_TOOL) or {}
    face_ok = face_row.get("status") == "ok"
    face_msg = ("Face framing is center only: 9:16 crops and punch-ins use a fixed center crop until "
                "OpenCV is installed.")
    if face_row.get("status") == "broken":
        face_msg = (f"Face framing is center only: OpenCV {face_row.get('version') or ''} is installed but face "
                    "detection is unavailable, so 9:16 crops and punch-ins use a fixed center crop.").replace("  ", " ")
    if fix is None and not speech_ok and selected == "command":
        fix = {"id": "command", "command": "Check VIBE_EDIT_TRANSCRIBER_COMMAND and run vibe-edit doctor again.", "message": "Set VIBE_EDIT_TRANSCRIBER_COMMAND to an executable program."}
    if fix is None and choice in ("none", "off", "acoustic"):
        fix = {"id": "speech", "command": "vibe-edit setup --basic", "message": "VIBE_EDIT_TRANSCRIBER disables speech."}
    if fix is None and not speech_ok and choice == "whisper-cli":
        fix = {"id": "whisper-cli", "command": None, "message": "Check whisper-cli and VIBE_WHISPER_CPP_MODEL."}
    if fix is None and not speech_ok:
        name = TOOL_BY_ID[speech_id]["name"]
        fix = {"id": speech_id, "command": f"vibe-edit setup {speech_id} --confirm",
               "message": (by_id[speech_id]["detail"] if by_id[speech_id]["status"] == "broken" else
                           f"No speech model, so the cut is sound only: no words, retakes, fillers or captions. "
                           f"Install {name}.")}
        blocker = _env_blocker(sx)
        if blocker:
            fix.update(message=blocker, command=None)
    state = "ready" if not req_missing and speech_ok else ("sound_only" if not req_missing else "not_ready")
    return {
        "ready": state == "ready",
        "state": state,
        "requiredMissing": req_missing,
        "speechReady": speech_ok,
        "speechModel": selected if speech_ok else speech_id,
        "recognizer": selected,
        "captionsReady": captions_ok,
        "faceFramingReady": face_ok,
        "faceFraming": None if face_ok else {
            "id": FACE_TOOL, "command": f"vibe-edit setup {FACE_TOOL} --confirm", "message": face_msg},
        "nextFix": fix,
        "setupCommand": "vibe-edit setup",
        "ok": sum(1 for r in rows if r["status"] == "ok"),
        "missing": sum(1 for r in rows if r["status"] == "missing"),
        "needsAttention": [r["id"] for r in rows if r["status"] in ("broken", "outdated", "inactive")],
    }


def check_all(sx: System | None = None) -> list[dict[str, Any]]:
    """Tool rows only (kept for callers of the older API)."""
    return check_report(sx)["tools"]


def recommended_ids(sx: System) -> list[str]:
    """FFmpeg with caption filters, Node, the managed Python environment, this platform's speech model and face
    detection for 9:16 framing."""
    ids = ["ffmpeg", "node"]
    if not _pinned_python(sx):
        ids.append("python-env")
    if sx.env.get("VIBE_EDIT_TRANSCRIBER", "auto").lower() in ("auto", *TRANSCRIBERS):
        ids.append(speech_model_id(sx))
    ids.append(FACE_TOOL)
    return ids


def _package_manager_name(sx: System) -> str | None:
    if sx.os == "macos":
        return "brew" if _brew(sx) else None
    if sx.os == "windows":
        return "winget" if sx.which("winget") else None
    return "apt" if sx.which("apt-get") else None


def _row(sx: System, tool: dict[str, Any], res: dict[str, Any]) -> dict[str, Any]:
    status = res["status"]
    repair = status in ("broken", "outdated", "inactive") and tool["id"] != "python-env"
    plan = plan_preview(plan_for(sx, tool, "auto", repair=repair)) if status != "not_applicable" else None
    alt = None
    if (tool.get("large") or (tool["id"] in ("ffmpeg", "ffprobe") and plan and plan["method"] == "download")) \
            and tool.get("pm", {}).get(sx.os) and status != "not_applicable":
        alt = plan_preview(plan_for(sx, tool, "package_manager", repair=repair))
    hint = (plan["commandLines"][-1] if plan and plan["commandLines"] else
            (plan or {}).get("downloadUrl") or tool.get("docs") or "")
    installed = status in ("ok", "outdated")
    extras = []
    for e in EXTRA_NOTES.get(tool["id"], []):
        item = {k: v for k, v in e.items() if k != "env"}
        if "env" in e:
            item["env"] = e["env"].get(sx.os, {})
        extras.append(item)
    return {
        "id": tool["id"], "name": tool["name"], "group": tool["group"], "status": status,
        "installed": installed, "version": res.get("version"), "path": res.get("path"), "detail": res.get("detail", ""),
        "required": bool(tool.get("required")), "recommended": tool["id"] in recommended_ids(sx),
        "unlocks": tool["unlocks"], "docsUrl": tool.get("docs"), "license": tool.get("license", ""),
        "usedBy": tool.get("used_by", []), "large": bool(tool.get("large")),
        "action": "none" if status in ("ok", "not_applicable") else ("repair" if repair else "install"),
        "installHint": hint, "install": plan, "packageManagerInstall": alt, "extras": extras,
        "verify": tool.get("verify"),
    }


AI_SETUP_PROMPTS: dict[str, str] = {
    "full_stack": (
        "Set up Vibe Edit for this AI. Check `vibe-edit doctor --json` and preview `vibe-edit setup --dry-run`. "
        "Run the free private setup with --confirm within the permission already given. Leave other apps and "
        "settings alone. Ask only for missing access or a decision. Verify the sample and report what worked."
    ),
    "motion_3d": (
        "Check the renderer requested for this project with `vibe-edit doctor --json`. Preview only its missing "
        "dependencies with `vibe-edit setup <id> --dry-run`. Install with --confirm when authorized and free "
        "for this use. Verify the CLI. Render a test plate only if requested."
    ),
    "mcp_and_skills": (
        "Preview `vibe-edit connect <client> --dry-run` for this client only. Apply the requested connection "
        "within existing permission. Report any restart needed, then verify with vibe_status when available."
    ),
}


# ---------------------------------------------------------------------------------------------- installer

PROMPT_PATTERNS = [
    r"\[sudo\] password", r"^password\s*:", r"password for ", r"a terminal is required", r"a password is required",
    r"no tty present", r"askpass", r"enter passphrase", r"administrator privileges", r"need sudo access",
    r"\(y/n\)", r"\[y/n\]", r"ok to proceed\?",
]
PERMISSION_PATTERNS = [r"permission denied", r"eacces", r"operation not permitted", r"access is denied",
                       r"are you root\?", r"could not open lock file"]
NONINTERACTIVE_ENV = {
    "DEBIAN_FRONTEND": "noninteractive", "NONINTERACTIVE": "1", "HOMEBREW_NO_AUTO_UPDATE": "1",
    "HOMEBREW_NO_ENV_HINTS": "1", "PIP_NO_INPUT": "1", "PIP_DISABLE_PIP_VERSION_CHECK": "1",
    "npm_config_yes": "false", "npm_config_fund": "false", "npm_config_audit": "false",
    "npm_config_update_notifier": "false",
    "GIT_TERMINAL_PROMPT": "0", "SUDO_ASKPASS": "/bin/false", "CI": "1",
    **RENDER_ENV,
}


def looks_like_prompt(text: str) -> bool:
    t = text.strip().lower()
    return any(re.search(p, t, flags=re.M) for p in PROMPT_PATTERNS)


def looks_like_permission_error(text: str) -> bool:
    t = text.lower()
    return any(re.search(p, t) for p in PERMISSION_PATTERNS)


# Installer steps this engine started. Each runs in its own process group (posix) or process group with children
# (Windows), so a cancel that only stopped this engine would leave them running. On cancel the engine ends every
# group itself: a polite stop, a short wait, then a forced stop of whatever is left.
_ACTIVE: set[subprocess.Popen] = set()
_ACTIVE_LOCK = threading.Lock()
CANCEL_GRACE_SEC = 1.5
# Threads inside a section that holds _ACTIVE_LOCK (starting a step and listing it, or unlisting it). A cancel
# signal handler runs on the main thread between two Python steps, possibly inside that section, so it must never
# wait for the lock there. It records the signal instead and the section delivers the cancel when it leaves.
# Both are changed without a lock: a set add or discard and a list item store are single steps in CPython.
_IN_SECTION: set[int] = set()
_PENDING_CANCEL: list[int] = []
_CANCELLING: list[bool] = []


def _taskkill_tree(pid: int, force: bool, run: Callable[[list[str]], int | None]) -> str | None:
    """Windows: end a step and everything it started with taskkill /T. Exit 0 means stopped and 128 means
    nothing was left to stop. A polite request that fails is repeated with /F. Returns a plain warning when the
    forced request fails too. `run` gives taskkill's exit code, or None if it could not start."""
    def args(f: bool) -> list[str]:
        return ["taskkill", "/PID", str(pid), "/T", *(["/F"] if f else [])]

    code = run(args(force))
    if code not in (0, 128) and not force:
        code = run(args(True))
    if code in (0, 128):
        return None
    outcome = "did not start" if code is None else f"exited {code}"
    return (f"Could not stop process {pid} and the processes it started (taskkill {outcome}). "
            "If they keep running, end them in Task Manager.")


def _run_taskkill(cmd: list[str]) -> int | None:  # pragma: no cover - windows only
    try:
        return subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False).returncode
    except OSError:
        return None


def _report_worker(proc: subprocess.Popen, state: str) -> None:
    """Tell the server a step's process group started or ended. The server lists it with its worker groups, so
    the app can still stop the step if this engine stops responding."""
    log(f"WORKER {_CONTROL_TOKEN} " + json.dumps({"worker": proc.pid, "state": state}))


def _end_group(proc: subprocess.Popen, force: bool) -> None:
    try:
        if os.name == "posix":
            os.killpg(proc.pid, 9 if force else 15)
        else:  # pragma: no cover - windows only
            warning = _taskkill_tree(proc.pid, force, _run_taskkill)
            if warning:
                log(warning)
    except OSError:
        pass


class _Registry:
    """Hold _ACTIVE_LOCK while marking this thread as inside the section, then deliver a deferred cancel."""

    def __enter__(self) -> None:
        _IN_SECTION.add(threading.get_ident())
        _ACTIVE_LOCK.acquire()

    def __exit__(self, *_exc: object) -> None:
        _ACTIVE_LOCK.release()
        _IN_SECTION.discard(threading.get_ident())
        if _PENDING_CANCEL:
            _cancel_now(_PENDING_CANCEL[0])


def stop_installers(grace: float = CANCEL_GRACE_SEC) -> None:
    """End every installer step this engine started, with its whole process group, and reap them."""
    with _ACTIVE_LOCK:
        procs = list(_ACTIVE)
    for proc in procs:
        _end_group(proc, force=False)
    deadline = time.monotonic() + grace
    for proc in procs:
        try:
            proc.wait(timeout=max(0.0, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            pass
    # Children of a step can outlive it, so the group is always forced after the wait.
    for proc in procs:
        _end_group(proc, force=True)
        try:
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            pass


def _cancel_now(signum: int) -> None:
    # A second signal, or another thread, during the cancel must not start a second one: stop_installers may be
    # holding the lock on this very thread.
    if _CANCELLING:
        return
    _CANCELLING.append(True)
    stop_installers()
    os._exit(128 + signum)


def _cancel_handler(signum: int, _frame: Any) -> None:
    if not _PENDING_CANCEL:
        _PENDING_CANCEL.append(signum)
    # Interrupted inside the section: this thread holds the lock, so waiting for it here would never end.
    # Leaving the section delivers the cancel, after the step it was starting is listed and can be stopped.
    if threading.get_ident() in _IN_SECTION:
        return
    _cancel_now(_PENDING_CANCEL[0])


def install_cancel_handlers() -> None:
    """On a cancel (SIGTERM, SIGINT, SIGHUP or Ctrl+Break), end every installer step first, then exit."""
    for name in ("SIGTERM", "SIGINT", "SIGHUP", "SIGBREAK"):
        sig = getattr(signal, name, None)
        if sig is None:
            continue
        try:
            signal.signal(sig, _cancel_handler)
        except (OSError, ValueError):
            pass


class StepRunner:
    """Runs one command with no stdin and no terminal, streaming output and stopping on any prompt."""

    def __init__(self, sx: System, on_line: Callable[[str], None], idle_timeout: float = 600.0,
                 total_timeout: float = 3600.0) -> None:
        self.sx, self.on_line = sx, on_line
        self.idle_timeout, self.total_timeout = idle_timeout, total_timeout

    def run(self, cmd: list[str], cwd: str | None = None, extra_env: dict[str, str] | None = None) -> dict[str, Any]:
        env = {**self.sx.env, **NONINTERACTIVE_ENV, **(extra_env or {})}
        env.pop(CONTROL_TOKEN_ENV, None)
        if cmd[1:3] in (["-m", "pip"], ["-m", "venv"]):
            # Inherited pip targets and config files can redirect an otherwise private install.
            for key in list(env):
                if key.upper() in {"PIP_TARGET", "PIP_USER", "PIP_ROOT", "PIP_PREFIX", "PIP_PYTHON",
                                   "PIP_REQUIREMENT", "PIP_BREAK_SYSTEM_PACKAGES", "PYTHONPATH", "PYTHONHOME",
                                   "VIRTUAL_ENV", "__PYVENV_LAUNCHER__"}:
                    env.pop(key)
            env.update(PIP_CONFIG_FILE=os.devnull, PIP_REQUIRE_VIRTUALENV="1", PYTHONNOUSERSITE="1")
        kwargs: dict[str, Any] = {}
        if os.name == "posix":
            kwargs["start_new_session"] = True  # no controlling terminal: sudo cannot open /dev/tty to prompt
        else:  # pragma: no cover - windows only
            kwargs["creationflags"] = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
        try:
            with _Registry():
                if _PENDING_CANCEL:
                    # Cancelled while waiting for the lock: start nothing new. Leaving the section stops the rest.
                    return {"code": 130, "tail": ["Cancelled"], "prompt": False, "timedOut": False}
                proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                        cwd=cwd, env=env, **kwargs)
                _ACTIVE.add(proc)
                _report_worker(proc, "start")
        except FileNotFoundError:
            return {"code": 127, "tail": [f"{cmd[0]} not found"], "prompt": False, "timedOut": False}
        except OSError as exc:
            return {"code": 126, "tail": [str(exc)], "prompt": False, "timedOut": False}
        try:
            return self._follow(proc)
        finally:
            with _Registry():
                _ACTIVE.discard(proc)
            _report_worker(proc, "end")

    def _follow(self, proc: subprocess.Popen) -> dict[str, Any]:
        tail: list[str] = []
        partial = {"text": ""}
        last = {"t": time.monotonic()}
        lock = threading.Lock()
        prompt = {"hit": False}

        def reader() -> None:
            assert proc.stdout is not None
            fd = proc.stdout.fileno()
            while True:
                try:
                    chunk = os.read(fd, 4096)
                except OSError:
                    break
                if not chunk:
                    break
                with lock:
                    last["t"] = time.monotonic()
                    partial["text"] += chunk.decode("utf-8", errors="replace").replace("\r\n", "\n").replace("\r", "\n")
                    *lines, partial["text"] = partial["text"].split("\n")
                for ln in lines:
                    if not ln.strip():
                        continue
                    tail.append(ln)
                    del tail[:-40]
                    self.on_line(ln)
                    if looks_like_prompt(ln):
                        prompt["hit"] = True

        th = threading.Thread(target=reader, daemon=True)
        th.start()
        start = time.monotonic()
        timed_out = False
        while proc.poll() is None:
            time.sleep(0.2)
            with lock:
                pending = partial["text"]
                idle = time.monotonic() - last["t"]
            # A prompt printed without a newline ("Password:") shows up as a stale partial line.
            if pending.strip() and idle > 2.0 and (looks_like_prompt(pending) or pending.rstrip().endswith(("?", ":"))):
                prompt["hit"] = True
            if prompt["hit"] or idle > self.idle_timeout or time.monotonic() - start > self.total_timeout:
                timed_out = not prompt["hit"]
                self._kill(proc)
                break
        th.join(timeout=5)
        if partial["text"].strip():
            tail.append(partial["text"].strip())
        code = proc.wait()
        if proc.stdout is not None:
            proc.stdout.close()
        return {"code": code, "tail": tail[-40:], "prompt": prompt["hit"], "timedOut": timed_out}

    @staticmethod
    def _kill(proc: subprocess.Popen) -> None:
        try:
            if os.name == "posix":
                os.killpg(proc.pid, 15)
            else:  # pragma: no cover
                proc.terminate()
        except OSError:
            pass
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            try:
                if os.name == "posix":
                    os.killpg(proc.pid, 9)
                else:  # pragma: no cover
                    proc.kill()
            except OSError:
                pass


# One progress number for a whole install: a recommended run scales each tool into its share of 0 to 100.
_SCALE = {"start": 0.0, "span": 100.0}
DOWNLOAD_RE = re.compile(r"Downloading\s+(?:\S*/)?([A-Za-z0-9_.+]+?)(?:-\d[^\s/]*)?(?:\.whl|\.tar\.gz|\.zip)?"
                         r"\s+\(([\d.,]+\s*[kMG]?i?B)\)")


def _progress(pct: float, label: str) -> None:
    progress(_SCALE["start"] + _SCALE["span"] * max(0.0, min(100.0, pct)) / 100.0, label)


def download_label(line: str) -> str | None:
    """pip and Homebrew download lines as a short label: "Downloading torch (63.1 MB)"."""
    m = DOWNLOAD_RE.search(line)
    return f"Downloading {m.group(1)} ({m.group(2)})" if m else None


def execute_plan(sx: System, plan: dict[str, Any], on_line: Callable[[str], None] | None = None,
                 runner: StepRunner | None = None) -> dict[str, Any]:
    on_line = on_line or (lambda ln: log(ln))
    steps = plan["steps"]
    span = {"lo": 10.0, "hi": 90.0, "n": 0, "label": ""}

    def stream(ln: str) -> None:
        on_line(ln)
        label = download_label(ln)
        if label:
            # Each download moves the number a little inside this step, so a long install never looks frozen.
            span["n"] += 1
            done = min(0.9, span["n"] * 0.06)
            _progress(span["lo"] + (span["hi"] - span["lo"]) * done, f"{span['label']}: {label}")

    runner = runner or StepRunner(sx, stream)
    logs: list[str] = []
    for i, st in enumerate(steps):
        cmd = st["cmd"]
        line = _q(cmd, sx.os)
        span.update(lo=10 + 80 * i / max(1, len(steps)), hi=10 + 80 * (i + 1) / max(1, len(steps)), n=0,
                    label=st["label"])
        _progress(span["lo"], st["label"])
        on_line(f"$ {line}")
        if cmd and cmd[0] == "sudo":
            remaining = [_q(s["cmd"], sx.os) for s in steps[i:]]
            return {"ok": False, "needsUser": True, "userCommands": remaining, "userCommand": "\n".join(remaining),
                    "completedSteps": i, "message": "This step needs an administrator password. Run the command "
                                                    "below in a terminal, then run Verify.", "log": logs}
        res = runner.run(cmd)
        logs.extend(res["tail"][-12:])
        if res["prompt"] or (res["code"] != 0 and looks_like_permission_error("\n".join(res["tail"]))):
            remaining = [_q(s["cmd"], sx.os) for s in steps[i:]]
            return {"ok": False, "needsUser": True, "userCommands": remaining, "userCommand": "\n".join(remaining),
                    "completedSteps": i,
                    "message": "The installer asked for input or a password, so Vibe Edit stopped it. Run the "
                               "command below in a terminal yourself, then run Verify.", "log": logs}
        if res["timedOut"]:
            return {"ok": False, "completedSteps": i, "message": f"Stopped: no progress from `{line}` for too long.",
                    "log": logs}
        if res["code"] != 0:
            hint = ""
            joined = "\n".join(res["tail"]).lower()
            if "ensurepip is not available" in joined or "python3-venv" in joined:
                hint = " Use the private Python runtime with venv support, then retry setup."
            elif "externally-managed-environment" in joined:
                hint = " This Python refuses pip installs; install the Vibe Edit Python environment first."
            elif "no matching distribution" in joined or "could not find a version that satisfies" in joined:
                hint = (" This package has no build for this Python yet. Rebuild the Vibe Edit Python environment on "
                        "Python 3.12 with vibe-edit setup python-env --confirm --rebuild, then try again.")
            return {"ok": False, "completedSteps": i, "message": f"`{line}` exited with {res['code']}.{hint}",
                    "log": logs}
    return {"ok": True, "completedSteps": len(steps), "log": logs}


def verify_tool(tool_id: str, sx: System | None = None, *, managed: bool = False) -> dict[str, Any]:
    fresh = sx.fresh() if sx else System()
    tool = TOOL_BY_ID[tool_id]
    ctx: dict[str, Any] = {}
    if tool_id == "hw-encoders":
        ctx["encoders"] = detect_encoders(fresh)
    if tool.get("kind") == "python" and not engine_uses_env(fresh):
        py = env_python(fresh, python_env_dir(fresh))
        if fresh.is_file(py):
            ctx["env_dists"] = fresh.env_dists(py)
        if managed and not _pinned_python(fresh):
            ctx["target_env"] = py
    node = fresh.which("node")
    if node and tool.get("min_node"):
        ctx["node_version"] = parse_version(fresh.run([node, "--version"])[1])
    ok, why = applicable(fresh, tool)
    res = _detect_tool(fresh, tool, ctx) if ok else found("not_applicable", detail=why)
    return _row(fresh, tool, res)


def install(tool_id: str, confirm: bool = False, method: str = "auto", sx: System | None = None,
            runner: StepRunner | None = None, dry_run: bool | None = None, rebuild: bool = False,
            managed: bool = False) -> dict[str, Any]:
    """Dry run unless confirm is true. dry_run=True always wins (older API). rebuild forces a repair plan."""
    if dry_run:
        confirm = False
    sx = sx or System()
    tool_id = resolve_tool_id(sx, tool_id)
    if tool_id in ("recommended", "speech"):
        if tool_id == "speech":
            tool_id = speech_model_id(sx)
        else:
            return install_recommended(confirm, sx, runner)
    tool = TOOL_BY_ID.get(tool_id)
    if tool is None:
        return {"ok": False, "toolId": tool_id, "dryRun": not confirm, "commands": [], "commandLines": [],
                "message": f"Unknown tool {tool_id}. Run vibe-edit doctor to see the tool ids."}
    current = verify_tool(tool_id, sx, managed=managed)
    repair = rebuild or (tool_id != "python-env" and current["status"] in ("broken", "outdated", "inactive"))
    pair = tool_id in ("ffmpeg", "ffprobe")
    skip = current["status"] == "ok" and method == "auto" and not rebuild
    if tool_id == "python-env" and current["status"] == "inactive" and not rebuild:
        skip = True
    if pair and current["status"] == "ok":
        partner = verify_tool("ffprobe" if tool_id == "ffmpeg" else "ffmpeg", sx)
        skip = partner["status"] == "ok"
    if skip:
        if confirm and pair:
            ensure_pinned(sx)
        version = current.get("version")
        suffix = f" ({version})" if version and version != "installed" else ""
        message = f"{tool['name']} is already installed{suffix}."
        return {"toolId": tool_id, "platform": sx.os, "dryRun": not confirm, "ok": True, "skipped": True,
                "tool": current, "steps": [], "commands": [], "commandLines": [], "notes": [], "action": "none",
                "manual": False, "needsSudo": False, "message": message if confirm else message + " Nothing would run."}
    raw_plan = plan_for(sx, tool, method, repair=repair)
    plan = plan_preview(raw_plan)
    base = {"toolId": tool_id, "platform": sx.os, "dryRun": not confirm, **plan}
    if not plan["steps"]:
        msg = "; ".join(plan["notes"]) or "Nothing to run."
        if plan.get("downloadUrl"):
            msg = f"Download from {plan['downloadUrl']}. " + msg
        return {**base, "ok": not confirm or bool(current and current["status"] == "ok"), "manual": True,
                "message": msg, "tool": current}
    if not confirm:
        return {**base, "ok": True,
                "message": "Dry run. Nothing was installed. Run again with confirm to execute these commands."}
    if pair and plan["method"] == "download":
        pinned = _install_media(sx)
        _progress(100, pinned["message"])
        return {**base, "ok": pinned["ok"], "message": pinned["message"], "tool": verify_tool(tool_id, sx),
                **({"pinned": pinned} if pinned["ok"] else {})}
    res = execute_plan(sx, raw_plan, runner=runner)
    _progress(95, f"Checking {tool['name']}")
    after = verify_tool(tool_id, sx, managed=managed)
    ok = res["ok"] and (after["status"] == "ok" or (
        after["status"] == "inactive" and tool.get("kind") in ("env", "python")))
    msg = res.get("message") or ("Installed and verified." if after["status"] == "ok" else
                                 after.get("detail") or "The installer finished but the tool was not found yet. "
                                 "Open a new terminal or restart Vibe Edit, then run Verify.")
    if ok and tool.get("kind") == "node-cli":
        msg = after["detail"]
    pinned = None
    if ok and tool_id in ("ffmpeg", "ffprobe"):
        ff = verify_tool("ffmpeg", sx)
        if ff["status"] == "ok" and ff.get("path"):
            pinned = pin_toolchain(ff["path"], sx.fresh())
    _progress(100, f"{tool['name']} done")
    return {**base, **res, "ok": ok, "dryRun": False, "tool": after, "message": msg,
            **({"pinned": pinned} if pinned else {})}


def install_recommended(confirm: bool, sx: System, runner: StepRunner | None = None) -> dict[str, Any]:
    """FFmpeg with caption filters, Node, the managed environment, the speech model and OpenCV, in that order."""
    report = check_report(sx)
    by_id = {r["id"]: r for r in report["tools"]}
    todo = list(report["recommended"]["missing"])
    if not todo:
        return {"ok": True, "toolId": "recommended", "dryRun": not confirm, "tools": [], "commands": [],
                "commandLines": [], "message": "The recommended core set is already installed."}
    if not confirm:
        previews = []
        for tid in todo:
            plan = by_id[tid]["install"] or {}
            if TOOL_BY_ID[tid].get("kind") == "python" and not engine_uses_env(sx):
                if "python-env" in todo:
                    # Once the environment exists the speech model and OpenCV install straight into it.
                    plan = plan_preview(_into_new_env(sx, plan_for(sx, TOOL_BY_ID[tid])))
                else:
                    plan = verify_tool(tid, sx, managed=True)["install"] or {}
            previews.append({"toolId": tid, **plan})
        lines = [ln for p in previews for ln in p.get("commandLines", [])]
        notes = [n for p in previews if p["toolId"] == "ffmpeg" for n in p.get("notes", [])]
        return {"ok": True, "toolId": "recommended", "dryRun": True, "tools": previews, "notes": notes,
                "commands": [c for p in previews for c in p.get("commands", [])], "commandLines": lines,
                "message": f"Dry run for {', '.join(todo)}. Nothing was installed."}
    results = []
    for i, tid in enumerate(todo):
        _SCALE.update(start=100.0 * i / len(todo), span=100.0 / len(todo))
        try:
            results.append(install(tid, confirm=True, sx=sx.fresh() if i else sx, runner=runner, managed=True))
        finally:
            _SCALE.update(start=0.0, span=100.0)
        if results[-1].get("needsUser") or (tid == "python-env" and not results[-1]["ok"]):
            break
    ok = all(r["ok"] for r in results) and len(results) == len(todo)
    needs = next((r for r in results if r.get("needsUser")), None)
    return {"ok": ok, "toolId": "recommended", "dryRun": False, "tools": results,
            "needsUser": bool(needs), "userCommand": needs.get("userCommand") if needs else None,
            "commands": [c for r in results for c in r.get("commands", [])],
            "commandLines": [c for r in results for c in r.get("commandLines", [])],
            "message": "Recommended core set installed." if ok else
            (needs["message"] if needs else " ".join(r["message"] for r in results if not r["ok"]))}


# ---------------------------------------------------------------------------------------------- starters

CARD_CSS = ("html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent;"
            "font-family:system-ui,-apple-system,'Segoe UI',sans-serif}\n")


def _manifest(template: str, entry: str, output: str, alpha: bool, render: str, requires: list[str]) -> dict[str, Any]:
    return {"template": template, "entry": entry, "durationSec": PLATE_SECONDS, "fps": PLATE_FPS,
            "width": 1920, "height": 1080, "output": output, "alpha": alpha, "requires": requires,
            "render": render}


def _readme(title: str, body: str, render: str, requires: list[str]) -> str:
    return (f"# {title}\n\n{body}\n\n## Render the 3 second test plate\n\n```bash\n{render}\n```\n\n"
            f"Needs: {', '.join(requires)}. Check them with `vibe-edit doctor`.\n\n"
            "## Use the plate in a project\n\n"
            "Render straight into a project with `vibe-edit render-starter . --project <projectId>`, or call the MCP "
            "tool `vibe_render_starter` with `projectId`. The plate lands in the project's exports and works as an "
            "overlay with `vibe_compose_pip`.\n")


def _find_three(sx: System) -> str | None:
    info = node_packages(sx, {}).get("three") if sx.which("node") else None
    if not info:
        return None
    build = sx.join(info["dir"], "build")
    return build if sx.is_file(sx.join(build, "three.module.js")) else None


def scaffold_starter(template: str, out_dir: Path, sx: System | None = None) -> dict[str, Any]:
    """Write a starter that renders a 3 second test plate with one command."""
    if template not in STARTER_TEMPLATES:
        return {"ok": False, "message": f"unknown template {template!r}; use {', '.join(STARTER_TEMPLATES)}"}
    sx = sx or System()
    if out_dir.exists() and (not out_dir.is_dir() or any(out_dir.iterdir())):
        return {"ok": False, "message": "Choose an empty starter folder. Existing files were left unchanged."}
    out_dir.mkdir(parents=True, exist_ok=True)
    render = f"vibe-edit render-starter {shlex.quote(str(out_dir))}"
    files: list[Path] = []
    warnings: list[str] = []
    if template == "html":
        entry = out_dir / "index.html"
        entry.write_text(_html_starter(), encoding="utf-8")
        requires = ["Node.js", "Playwright with Chromium", "FFmpeg"]
        man = _manifest("html", "index.html", "plate.mov", True, render, requires)
        readme = _readme("HTML graphic starter", "A lower third drawn with HTML and CSS. `window.vibeSeek(t)` sets "
                         "the frame for time t in seconds, so every render is identical.", render, requires)
        files.append(entry)
    elif template == "threejs":
        entry = out_dir / "scene.html"
        build = _find_three(sx)
        if build:
            vendor = out_dir / "vendor"
            vendor.mkdir(exist_ok=True)
            for name in ("three.module.js", "three.core.js"):
                src = Path(build) / name
                if src.exists():
                    shutil.copyfile(src, vendor / name)
                    files.append(vendor / name)
            three_url = "./vendor/three.module.js"
        else:
            three_url = f"https://cdn.jsdelivr.net/npm/three@{THREE_CDN_VERSION}/build/three.module.js"
            warnings.append("Three.js was not found locally, so the scene loads it from a CDN and the render needs "
                            "internet. Run `vibe-edit setup threejs --confirm` and scaffold again to work offline.")
        entry.write_text(_threejs_starter(three_url), encoding="utf-8")
        requires = ["Node.js", "Playwright with Chromium", "FFmpeg", "Three.js"]
        man = _manifest("threejs", "scene.html", "plate.mov", True, render, requires)
        readme = _readme("Three.js starter", "A lit 3D object on a transparent background. `window.vibeSeek(t)` "
                         "poses the scene for time t, so frames are deterministic.", render, requires)
        files.insert(0, entry)
    elif template == "blender":
        entry = out_dir / "scene.py"
        entry.write_text(_blender_starter(), encoding="utf-8")
        requires = ["Blender", "FFmpeg"]
        man = _manifest("blender", "scene.py", "plate.mov", True, render, requires)
        readme = _readme("Blender starter", "A Python scene for Blender: a bevelled cube turning once under an area "
                         "light, rendered headless with a transparent background.", render, requires)
        files.append(entry)
    elif template == "hyperframes":
        entry = out_dir / "index.html"
        entry.write_text(_hyperframes_starter(), encoding="utf-8")
        gsap = Path(node_tools_dir(sx)) / "node_modules" / "gsap" / "dist" / "gsap.min.js"
        if gsap.is_file():
            files.append(Path(shutil.copyfile(gsap, out_dir / "gsap.min.js")))
        else:
            warnings.append("The starter needs local GSAP. Run `vibe-edit setup hyperframes --method npm --confirm` "
                            "before rendering, or supply gsap.min.js in the starter folder.")
        requires = ["Node.js 22.19+", "FFmpeg", "HyperFrames CLI", "local GSAP"]
        man = _manifest("hyperframes", "index.html", "plate.mp4", False, render, requires)
        readme = _readme("HyperFrames starter", "A one-scene HyperFrames composition: a GSAP timeline registered on "
                         "`window.__timelines`. The test plate is an opaque MP4.", render, requires)
        files.insert(0, entry)
    else:  # remotion
        for rel, text in _remotion_files().items():
            p = out_dir / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(text, encoding="utf-8")
            files.append(p)
        entry = out_dir / "src" / "index.ts"
        requires = ["Node.js", "npm (installs Remotion into this folder on first render)", "internet on first render"]
        man = _manifest("remotion", "src/index.ts", "plate.mov", True, render, requires)
        readme = _readme("Remotion starter", "A Remotion project with one composition, `Plate`, rendered to ProRes "
                         "4444 with alpha. " + TOOL_BY_ID["remotion"]["license"], render, requires)
    (out_dir / "vibe-starter.json").write_text(json.dumps(man, indent=2) + "\n", encoding="utf-8")
    (out_dir / "README.md").write_text(readme, encoding="utf-8")
    files += [out_dir / "vibe-starter.json", out_dir / "README.md"]
    return {"ok": True, "template": template, "outDir": str(out_dir), "entry": str(entry),
            "files": [str(f) for f in files], "nextCommand": render, "plate": str(out_dir / man["output"]),
            "requires": man["requires"], "warnings": warnings}


def _html_starter() -> str:
    return (
        "<!doctype html>\n<html><head><meta charset='utf-8'><title>Vibe Edit HTML starter</title><style>\n"
        + CARD_CSS +
        ".card{position:absolute;left:96px;bottom:120px;padding:28px 44px;border-radius:18px;"
        "background:rgba(14,17,22,0.9);border:2px solid #72DFA5;color:#F4F1EA;opacity:0}\n"
        "h1{margin:0;font-size:64px;color:#72DFA5;letter-spacing:-0.02em}p{margin:8px 0 0;font-size:28px;color:#C8D0D8}\n"
        "</style></head><body>\n"
        "<div class='card' id='card'><h1>Vibe Edit</h1><p>HTML starter, 3 second test plate</p></div>\n"
        "<script>\n"
        "const card = document.getElementById('card');\n"
        "const ease = (x) => 1 - Math.pow(1 - Math.min(1, Math.max(0, x)), 3);\n"
        "// Pose the graphic for time t (seconds). The renderer calls this once per frame.\n"
        "window.vibeSeek = (t) => {\n"
        "  const inK = ease(t / 0.45);\n"
        "  const outK = ease((t - 2.5) / 0.45);\n"
        "  const k = inK * (1 - outK);\n"
        "  card.style.opacity = k.toFixed(4);\n"
        "  card.style.transform = `translateY(${((1 - k) * 40).toFixed(2)}px)`;\n"
        "};\n"
        "window.vibeSeek(0);\n"
        "</script></body></html>\n"
    )


def _threejs_starter(three_url: str) -> str:
    return (
        "<!doctype html>\n<html><head><meta charset='utf-8'><title>Vibe Edit Three.js starter</title><style>\n"
        "html,body,canvas{margin:0;width:100%;height:100%;overflow:hidden;background:transparent}\n"
        "</style>\n"
        f"<script type='importmap'>{{\"imports\": {{\"three\": \"{three_url}\"}}}}</script>\n"
        "</head><body>\n<script type='module'>\n"
        "import * as THREE from 'three';\n"
        "const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true, preserveDrawingBuffer: true });\n"
        "renderer.setPixelRatio(1);\n"
        "renderer.setSize(window.innerWidth, window.innerHeight);\n"
        "renderer.setClearColor(0x000000, 0);\n"
        "document.body.appendChild(renderer.domElement);\n"
        "const scene = new THREE.Scene();\n"
        "const camera = new THREE.PerspectiveCamera(40, window.innerWidth / window.innerHeight, 0.1, 100);\n"
        "camera.position.set(0, 0.3, 4.4);\n"
        "scene.add(new THREE.AmbientLight(0xffffff, 0.6));\n"
        "const key = new THREE.DirectionalLight(0x72dfa5, 2.4); key.position.set(3, 4, 4); scene.add(key);\n"
        "const rim = new THREE.DirectionalLight(0xffffff, 1.2); rim.position.set(-4, 2, -3); scene.add(rim);\n"
        "const mesh = new THREE.Mesh(new THREE.TorusKnotGeometry(0.8, 0.26, 180, 24),\n"
        "  new THREE.MeshStandardMaterial({ color: 0x0f583d, metalness: 0.4, roughness: 0.3 }));\n"
        "scene.add(mesh);\n"
        "// Pose the scene for time t (seconds). The renderer calls this once per frame.\n"
        "window.vibeSeek = (t) => {\n"
        "  mesh.rotation.y = t * (Math.PI * 2 / 3);\n"
        "  mesh.rotation.x = Math.sin(t * 2.1) * 0.35;\n"
        "  const s = 0.85 + 0.15 * Math.min(1, t / 0.5);\n"
        "  mesh.scale.setScalar(s);\n"
        "  renderer.render(scene, camera);\n"
        "};\n"
        "window.vibeSeek(0);\n"
        "</script></body></html>\n"
    )


def _blender_starter() -> str:
    return (
        '"""Vibe Edit Blender starter: renders headless with `vibe-edit render-starter <folder>`."""\n'
        "import math\n\nimport bpy\n\n"
        "bpy.ops.wm.read_factory_settings(use_empty=True)\n"
        "scene = bpy.context.scene\n"
        "engines = {item.identifier for item in scene.render.bl_rna.properties['engine'].enum_items}\n"
        "for name in ('BLENDER_EEVEE_NEXT', 'BLENDER_EEVEE', 'CYCLES'):\n"
        "    if name in engines:\n"
        "        scene.render.engine = name\n"
        "        break\n"
        "if scene.render.engine.startswith('BLENDER_EEVEE'):\n"
        "    scene.eevee.taa_render_samples = 16\n"
        "else:\n"
        "    scene.cycles.samples = 16\n"
        "scene.render.resolution_x, scene.render.resolution_y = 1920, 1080\n"
        "scene.render.resolution_percentage = 100\n"
        "scene.render.fps = 30\n"
        "scene.frame_start, scene.frame_end = 1, 90\n"
        "scene.render.film_transparent = True\n"
        "scene.render.image_settings.color_mode = 'RGBA'\n\n"
        "bpy.ops.mesh.primitive_cube_add(size=1.6)\n"
        "cube = bpy.context.active_object\n"
        "bevel = cube.modifiers.new('Bevel', 'BEVEL')\n"
        "bevel.width, bevel.segments = 0.12, 4\n"
        "mat = bpy.data.materials.new('VibeGreen')\n"
        "mat.use_nodes = True\n"
        "bsdf = mat.node_tree.nodes.get('Principled BSDF')\n"
        "if bsdf:\n"
        "    bsdf.inputs['Base Color'].default_value = (0.059, 0.345, 0.239, 1.0)\n"
        "    bsdf.inputs['Metallic'].default_value = 0.4\n"
        "    bsdf.inputs['Roughness'].default_value = 0.3\n"
        "cube.data.materials.append(mat)\n"
        "# Linear keys give an even spin (works on Blender versions with and without layered actions).\n"
        "bpy.context.preferences.edit.keyframe_new_interpolation_type = 'LINEAR'\n"
        "for frame, turn in ((1, 0.0), (90, 1.0)):\n"
        "    cube.rotation_euler = (0.45, 0.0, turn * math.pi * 2.0)\n"
        "    cube.keyframe_insert('rotation_euler', frame=frame)\n\n"
        "world = bpy.data.worlds.new('VibeWorld')\n"
        "scene.world = world\n"
        "world.use_nodes = True\n"
        "background = world.node_tree.nodes.get('Background')\n"
        "if background:\n"
        "    background.inputs['Color'].default_value = (0.8, 0.85, 0.9, 1.0)\n"
        "    background.inputs['Strength'].default_value = 0.5  # soft fill; the film stays transparent\n"
        "bpy.ops.object.light_add(type='AREA', location=(4, -4, 5))\n"
        "light = bpy.context.active_object\n"
        "light.data.energy = 900\n"
        "light.data.size = 4\n"
        "bpy.ops.object.camera_add(location=(0, -8.5, 2.4))\n"
        "camera = bpy.context.active_object\n"
        "camera.rotation_euler = (math.radians(90) - math.atan2(2.4, 8.5), 0, 0)  # aimed at the cube\n"
        "scene.camera = camera\n"
    )


def _hyperframes_starter() -> str:
    return (
        "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"UTF-8\" />\n"
        "<meta name=\"viewport\" content=\"width=1920, height=1080\" />\n"
        "<script src=\"./gsap.min.js\"></script>\n"
        "<style>\n"
        "* { margin: 0; padding: 0; box-sizing: border-box; }\n"
        "html, body { width: 1920px; height: 1080px; overflow: hidden; background: #0E1116; }\n"
        "#root { width: 100%; height: 100%; display: flex; align-items: center; justify-content: center;\n"
        "  font-family: system-ui, sans-serif; }\n"
        "#title { color: #72DFA5; font-size: 96px; font-weight: 700; letter-spacing: -0.03em; }\n"
        "#sub { color: #C8D0D8; font-size: 36px; margin-top: 16px; }\n"
        "#card { text-align: center; }\n"
        "</style>\n</head>\n<body>\n"
        "<div id=\"root\" data-composition-id=\"main\" data-start=\"0\" data-duration=\"3\" data-width=\"1920\" "
        "data-height=\"1080\">\n"
        "  <div id=\"card\" class=\"clip\" data-start=\"0\" data-duration=\"3\" data-track-index=\"0\">\n"
        "    <h1 id=\"title\">Vibe Edit</h1>\n    <p id=\"sub\">HyperFrames starter, 3 second test plate</p>\n"
        "  </div>\n</div>\n"
        "<script>\n"
        "  const tl = gsap.timeline({ paused: true });\n"
        "  tl.fromTo(\"#title\", { opacity: 0, y: 40 }, { opacity: 1, y: 0, duration: 0.5, ease: \"power3.out\" }, 0.1);\n"
        "  tl.fromTo(\"#sub\", { opacity: 0, y: 24 }, { opacity: 1, y: 0, duration: 0.5, ease: \"power3.out\" }, 0.35);\n"
        "  tl.to(\"#card\", { scale: 1.04, duration: 2.0, ease: \"none\" }, 0.9);\n"
        "  window.__timelines = window.__timelines || {};\n"
        "  window.__timelines[\"main\"] = tl;\n"
        "  tl.seek(0);\n"
        "</script>\n</body>\n</html>\n"
    )


def _remotion_files() -> dict[str, str]:
    pkg = {
        "name": "vibe-edit-remotion-starter", "private": True, "version": "1.0.0",
        "scripts": {
            "plate": "remotion render src/index.ts Plate plate.mov --codec=prores --prores-profile=4444 "
                     "--pixel-format=yuva444p10le --image-format=png",
            "studio": "remotion studio src/index.ts",
        },
        "dependencies": {"@remotion/cli": REMOTION_VERSION, "remotion": REMOTION_VERSION,
                         "react": REACT_VERSION, "react-dom": REACT_VERSION},
        "devDependencies": {"@types/react": "^19.0.0", "typescript": "^5.6.0"},
    }
    return {
        "package.json": json.dumps(pkg, indent=2) + "\n",
        "tsconfig.json": json.dumps({"compilerOptions": {"target": "ES2022", "module": "ES2022",
                                                         "moduleResolution": "bundler", "jsx": "react-jsx",
                                                         "strict": True, "skipLibCheck": True}}, indent=2) + "\n",
        ".gitignore": "node_modules/\nout/\n*.mov\n",
        "src/index.ts": "import { registerRoot } from 'remotion';\nimport { RemotionRoot } from './Root';\n\n"
                        "registerRoot(RemotionRoot);\n",
        "src/Root.tsx": (
            "import { Composition } from 'remotion';\nimport { Plate } from './Plate';\n\n"
            "export const RemotionRoot: React.FC = () => (\n"
            "  <Composition id=\"Plate\" component={Plate} durationInFrames={90} fps={30} width={1920} height={1080} />\n"
            ");\n"),
        "src/Plate.tsx": (
            "import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from 'remotion';\n\n"
            "export const Plate: React.FC = () => {\n"
            "  const frame = useCurrentFrame();\n"
            "  const { fps, durationInFrames } = useVideoConfig();\n"
            "  const enter = spring({ frame, fps, config: { damping: 18 } });\n"
            "  const exit = interpolate(frame, [durationInFrames - 15, durationInFrames], [1, 0], "
            "{ extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });\n"
            "  return (\n"
            "    <AbsoluteFill style={{ justifyContent: 'flex-end', padding: 120 }}>\n"
            "      <div style={{ opacity: enter * exit, transform: `translateY(${(1 - enter) * 40}px)`,\n"
            "        background: 'rgba(14,17,22,0.9)', border: '2px solid #72DFA5', borderRadius: 18,\n"
            "        padding: '28px 44px', alignSelf: 'flex-start', fontFamily: 'system-ui, sans-serif' }}>\n"
            "        <div style={{ color: '#72DFA5', fontSize: 64, fontWeight: 700 }}>Vibe Edit</div>\n"
            "        <div style={{ color: '#C8D0D8', fontSize: 28, marginTop: 8 }}>Remotion starter, 3 second test plate</div>\n"
            "      </div>\n"
            "    </AbsoluteFill>\n"
            "  );\n"
            "};\n"),
    }


def _stream_cmd(cmd: list[str], cwd: str, label: str, pct: int, extra_env: dict[str, str] | None = None,
                sx: System | None = None) -> None:
    from engine.common import EngineError
    sx = sx or System()
    progress(pct, label)
    log(f"$ {_q(cmd, sx.os)}")
    res = StepRunner(sx, log, idle_timeout=600, total_timeout=3600).run(cmd, cwd=cwd, extra_env=extra_env)
    if res["prompt"]:
        raise EngineError(f"`{_q(cmd, sx.os)}` asked for input. Run it yourself in {cwd}.")
    if res["code"] != 0:
        raise EngineError(f"`{_q(cmd, sx.os)}` failed ({res['code']}): " + " | ".join(res["tail"][-6:]))


def render_starter(starter_dir: Path, out: Path | None = None, sx: System | None = None) -> dict[str, Any]:
    """Render a scaffolded starter's 3 second test plate and check it with ffprobe."""
    from engine import motion_render
    from engine.common import EngineError, probe
    sx = sx or System()
    man_path = starter_dir / "vibe-starter.json"
    if not man_path.is_file():
        raise EngineError(f"{starter_dir} has no vibe-starter.json. Create one with vibe-edit scaffold <template>.")
    man = json.loads(man_path.read_text(encoding="utf-8"))
    template = man.get("template")
    entry = starter_dir / man.get("entry", "")
    out = out or (starter_dir / man.get("output", "plate.mov"))
    out.parent.mkdir(parents=True, exist_ok=True)
    dur, fps = float(man.get("durationSec", PLATE_SECONDS)), int(man.get("fps", PLATE_FPS))
    w, h = int(man.get("width", 1920)), int(man.get("height", 1080))
    progress(5, f"Rendering the {template} starter")
    if template in ("html", "threejs"):
        motion_render.render_html_graphic(entry, out, width=w, height=h, fps=fps, duration_sec=dur,
                                          alpha=bool(man.get("alpha", True)))
    elif template == "blender":
        motion_render.render_blender_scene(out, script_file=entry, start_frame=1, end_frame=int(round(dur * fps)),
                                           fps=fps, alpha=bool(man.get("alpha", True)))
    elif template == "hyperframes":
        node = sx.which("node")
        if not node:
            raise EngineError("HyperFrames needs Node.js 22.19 or newer.")
        node_v = parse_version(sx.run([node, "--version"])[1])
        if not at_least(node_v, "22.19"):
            raise EngineError(f"HyperFrames needs Node.js 22.19 or newer; this machine has {node_v}.")
        hf = node_cli_bin("hyperframes", sx)
        if not hf:
            raise EngineError("Install the HyperFrames CLI with `vibe-edit setup hyperframes --confirm`.")
        local = starter_dir / "gsap.min.js"
        if "local GSAP" in man.get("requires", []) and not local.is_file():
            gsap = Path(node_tools_dir(sx)) / "node_modules" / "gsap" / "dist" / "gsap.min.js"
            if not gsap.is_file():
                raise EngineError("Install the private starter dependencies with "
                                  "`vibe-edit setup hyperframes --method npm --confirm`.")
            shutil.copyfile(gsap, local)
        _stream_cmd([hf, "render", "--quality", "draft", "-o", str(out)], str(starter_dir),
                    "Rendering with HyperFrames", 20, render_env(), sx)
    elif template == "remotion":
        npm, node = sx.which("npm"), sx.which("node")
        if not npm or not node:
            raise EngineError("The Remotion starter needs Node.js with npm.")
        cli = starter_dir / "node_modules" / "@remotion" / "cli" / "remotion-cli.js"
        if not cli.is_file():
            _stream_cmd([npm, "install", "--prefix", str(starter_dir), "--no-global", "--ignore-scripts",
                         "--no-audit", "--no-fund"], str(starter_dir),
                        "Installing Remotion into the starter folder", 10, None, sx)
        _stream_cmd([node, str(cli), "render", "src/index.ts", "Plate", str(out), "--codec=prores",
                     "--prores-profile=4444", "--pixel-format=yuva444p10le", "--image-format=png"],
                    str(starter_dir), "Rendering with Remotion", 40, render_env(), sx)
    else:
        raise EngineError(f"Unknown starter template {template!r}.")
    progress(96, "Checking the plate")
    info = verify_plate(out, dur)
    progress(100, "Test plate ready")
    return {"ok": info["ok"], "template": template, "starterDir": str(starter_dir), **info}


def verify_plate(out: Path, expected_sec: float = PLATE_SECONDS) -> dict[str, Any]:
    from engine.common import EngineError, probe
    if not out.is_file() or out.stat().st_size == 0:
        raise EngineError(f"The render did not write {out}.")
    info = probe(out)
    pix = str(info.get("pixFmt") or info.get("pix_fmt") or "")
    duration = float(info.get("durationSec") or info.get("duration") or 0)
    has_alpha = bool(re.search(r"(yuva|rgba|argb|bgra|abgr|gbrap|ya)", pix))
    ok = duration > 0 and abs(duration - expected_sec) <= 0.25 and bool(info.get("width"))
    return {"ok": ok, "outputPath": str(out), "durationSec": round(duration, 3), "width": info.get("width"),
            "height": info.get("height"), "fps": info.get("fps"), "pixFmt": pix, "alpha": has_alpha,
            "sizeBytes": out.stat().st_size,
            "message": "Plate verified." if ok else f"The plate is {duration:.2f}s; expected {expected_sec:.2f}s."}


# ---------------------------------------------------------------------------------------------- cli


def main() -> None:
    from engine.common import EngineError
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    ck = sub.add_parser("check")
    ck.add_argument("--grouped", action="store_true", help="kept for compatibility; the report is always grouped")
    ck.add_argument("--tool")
    i = sub.add_parser("install")
    i.add_argument("tool")
    i.add_argument("--confirm", action="store_true", help="run the commands (default is a dry run)")
    i.add_argument("--dry-run", action="store_true", help="the default; kept for compatibility")
    i.add_argument("--method", default="auto", choices=["auto", "package_manager", "pip", "npm", "node_tools", "download"])
    i.add_argument("--rebuild", action="store_true", help="repair even when the tool looks fine (python-env: rebuild "
                                                           "on Python 3.12)")
    pf = sub.add_parser("pin-ffmpeg", help="use this FFmpeg (it must have caption and title filters) everywhere")
    pf.add_argument("ffmpeg")
    sc = sub.add_parser("scaffold")
    sc.add_argument("template", choices=list(STARTER_TEMPLATES))
    sc.add_argument("--out", required=True)
    rs = sub.add_parser("render-starter")
    rs.add_argument("dir")
    rs.add_argument("--out")
    sub.add_parser("paths")
    args = ap.parse_args()
    install_cancel_handlers()
    try:
        if args.cmd == "check":
            if args.tool:
                tid = resolve_tool_id(System(), args.tool)
                if tid not in TOOL_BY_ID:
                    raise EngineError(f"Unknown tool {args.tool}. Run vibe-edit doctor to see the tool ids.")
                emit(verify_tool(tid))
            else:
                emit(check_report())
        elif args.cmd == "scaffold":
            res = scaffold_starter(args.template, Path(args.out).resolve())
            emit(res)
            if not res["ok"]:
                sys.exit(2)
        elif args.cmd == "render-starter":
            emit(render_starter(Path(args.dir).resolve(), Path(args.out).resolve() if args.out else None))
        elif args.cmd == "paths":
            sx = System()
            emit({"appData": app_data_dir(sx), "pythonEnv": python_env_dir(sx), "toolchain": toolchain_path(sx),
                  "pythonEnvPython": env_python(sx, python_env_dir(sx)), "nodeTools": node_tools_dir(sx),
                  "nodeSearchPaths": node_module_paths(sx), "engineUsesPythonEnv": engine_uses_env(sx)})
        elif args.cmd == "pin-ffmpeg":
            res = pin_toolchain(args.ffmpeg)
            emit(res)
            if not res["ok"]:
                sys.exit(2)
        else:
            # Always exit 0 here: the JSON carries ok, needsUser and the exact commands for the caller.
            confirm = args.confirm and not args.dry_run
            res = install(args.tool, confirm=confirm, method=args.method, rebuild=args.rebuild)
            pinned = ensure_pinned(System()) if confirm and res["ok"] and args.tool in ("recommended", "ffmpeg", "ffprobe") else None
            emit({**res, "pinned": pinned} if pinned else res)
    except EngineError as exc:
        print(str(exc), file=sys.stderr)
        emit({"ok": False, "message": str(exc)})
        sys.exit(2)


if __name__ == "__main__":
    main()
