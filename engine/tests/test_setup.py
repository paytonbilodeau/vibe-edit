"""Creative Stack doctor, install recipes, safe runner and starters (setup lane).

Detection runs against a fake system per platform (mocked `which`, command output, files and app bundles),
so these tests check macOS, Windows and Linux behaviour on any machine.
"""

from __future__ import annotations

import json
import os
import py_compile
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

from engine import setup_tools as st

ENCODERS_MAC = """Encoders:
 V..... = Video
 ------
 V....D libx264              libx264 H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10 (codec h264)
 V....D h264_videotoolbox    VideoToolbox H.264 Encoder (codec h264)
 V....D hevc_videotoolbox    VideoToolbox H.265 Encoder (codec hevc)
 A....D aac                  AAC (Advanced Audio Coding)
"""
ENCODERS_WIN = """Encoders:
 V....D libx264              libx264 H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10 (codec h264)
 V....D h264_nvenc           NVIDIA NVENC H.264 encoder (codec h264)
 V....D hevc_nvenc           NVIDIA NVENC hevc encoder (codec hevc)
 V....D h264_amf             AMD AMF H.264 Encoder (codec h264)
"""


FILTERS_FULL = (" ... ass               V->V       Render ASS subtitles.\n"
                " ... subtitles         V->V       Render text subtitles.\n"
                " ... drawtext          V->V       Draw text on top of video frames.\n")
FILTERS_SLIM = " ... scale             V->V       Scale the input video size.\n"


class FakeSystem(st.System):
    """Mocked machine: `bins` answers which(), `outputs` answers run() by longest command prefix."""

    def __init__(self, os_name: str, *, arch: str = "x86_64", bins: dict[str, str] | None = None,
                 outputs: dict[tuple[str, ...], tuple[int, str]] | None = None, files: list[str] | None = None,
                 dirs: dict[str, list[str]] | None = None, plists: dict[str, str] | None = None,
                 dists: dict[str, str] | None = None, env_dists: dict[str, dict[str, str]] | None = None,
                 env: dict[str, str] | None = None, in_venv: bool = False, python_version: str = "3.12.4",
                 writable: set[str] | None = None, is_root: bool = False, links: set[str] | None = None) -> None:
        self.os = os_name
        self.arch = arch
        self.env = {"PATH": "", **(env or {})}
        self.home = {"windows": "D:\\Home\\ed", "macos": "/home-mac/ed", "linux": "/home/ed"}[os_name]
        self.python_exe = {"windows": "C:\\Python312\\python.exe", "macos": "/opt/homebrew/bin/python3",
                           "linux": "/usr/bin/python3"}[os_name]
        self.python_version = python_version
        self.python_prefix = self.dirname(self.dirname(self.python_exe))
        self.in_venv = in_venv
        self.externally_managed = False
        self.is_root = is_root
        self._cache = {}
        self._lock = threading.Lock()
        self._dists = {st._norm_dist(k): v for k, v in (dists or {}).items()}
        self.bins = bins or {}
        self.outputs = outputs or {}
        # The face detection probe answers like a working OpenCV 4 unless a test says otherwise.
        self.outputs.setdefault((self.python_exe, "-c", st.FACE_PROBE), (0, '{"ok": true, "version": "4.10.0"}'))
        self.files = set(files or [])
        self.dirs = dirs or {}
        self.plists = plists or {}
        self.env_dist_map = env_dists or {}
        self.writable_paths = writable or set()
        self.links = links or set()
        self.calls: list[list[str]] = []

    def fresh(self) -> "FakeSystem":
        self._cache = {}
        return self

    def realpath(self, p: str) -> str:
        return p

    def is_link(self, p: str) -> bool:
        return p in self.links

    def which(self, name: str) -> str | None:
        return self.bins.get(name)

    def run(self, cmd, timeout=20.0, env=None, cwd=None):
        self.calls.append(list(cmd))
        best = None
        for prefix, res in self.outputs.items():
            if tuple(cmd[:len(prefix)]) == prefix and (best is None or len(prefix) > len(best[0])):
                best = (prefix, res)
        return best[1] if best else (127, "not found")

    def exists(self, p: str) -> bool:
        return p in self.files or p in self.dirs or p in self.plists

    def is_file(self, p: str) -> bool:
        return p in self.files

    def listdir(self, p: str) -> list[str]:
        return sorted(self.dirs.get(p, []))

    def read_text(self, p: str) -> str | None:
        return None

    def writable(self, p: str) -> bool:
        return p in self.writable_paths

    def plist_version(self, app: str) -> str | None:
        return self.plists.get(app)

    def dists(self) -> dict[str, str]:
        return self._dists

    def env_dists(self, python: str) -> dict[str, str] | None:
        return self.env_dist_map.get(python)

    def module_origin(self, module: str) -> str | None:
        return f"/site-packages/{module}/__init__.py"


def rows(sx: FakeSystem) -> dict[str, dict]:
    return {r["id"]: r for r in st.check_all(sx)}


def mac_system(**kw) -> FakeSystem:
    ff, fp, node, brew = "/opt/homebrew/bin/ffmpeg", "/opt/homebrew/bin/ffprobe", "/opt/homebrew/bin/node", \
        "/opt/homebrew/bin/brew"
    base = dict(
        arch="arm64",
        bins={"ffmpeg": ff, "ffprobe": fp, "node": node, "npm": "/opt/homebrew/bin/npm", "brew": brew},
        outputs={
            (ff, "-version"): (0, "ffmpeg version 7.1.1 Copyright (c) 2000-2025 the FFmpeg developers\n"),
            (fp, "-version"): (0, "ffprobe version 7.1.1 Copyright (c) 2007-2025 the FFmpeg developers\n"),
            (node, "--version"): (0, "v22.12.0\n"),
            (ff, "-hide_banner", "-filters"): (0, FILTERS_FULL),
            (ff, "-hide_banner", "-encoders"): (0, ENCODERS_MAC),
            (ff, "-hide_banner", "-nostdin"): (0, ""),
            ("/opt/homebrew/bin/npm", "root", "-g"): (0, "/opt/homebrew/lib/node_modules\n"),
            (node, "-e"): (0, json.dumps({"three": None, "playwright": None})),
        },
        plists={"/Applications/Blender.app": "4.3.2", "/Applications/DaVinci Resolve/DaVinci Resolve.app": "19.1.3",
                "/Applications/Google Chrome.app": "131.0.6778.86"},
        dists={"mlx-whisper": "0.4.2", "opencv-python-headless": "4.10.0.84"},
        writable={"/opt/homebrew/lib/node_modules"},
    )
    base.update(kw)
    return FakeSystem("macos", **base)


class MacDetectionTest(unittest.TestCase):
    def test_saved_media_tools_in_engine_and_encoder_check(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            ff, fp = str(Path(root, "ffmpeg")), str(Path(root, "ffprobe"))
            Path(ff).touch()
            Path(fp).touch()
            Path(root, "toolchain.json").write_text(json.dumps({"ffmpeg": ff, "ffprobe": fp}))
            sx = mac_system(env={"VIBE_EDIT_APP_DATA": root})
            st.detect_encoders(sx)
            self.assertIn([ff, "-hide_banner", "-encoders"], sx.calls)
            env = {**os.environ, "VIBE_EDIT_APP_DATA": root}
            env.pop("VIBE_FFMPEG", None)
            env.pop("VIBE_FFPROBE", None)
            cmd = [sys.executable, "-c", "from engine.common import FFMPEG, FFPROBE; print(FFMPEG); print(FFPROBE)"]
            self.assertEqual(subprocess.check_output(cmd, env=env, text=True).splitlines(), [ff, fp])
            sx.env["VIBE_FFPROBE"] = "custom"
            self.assertEqual(st._full_ffmpeg(sx, "ffprobe"), "custom")
            Path(fp).unlink()
            self.assertEqual(st.media_pins(root), {})

    def test_node_minimum(self) -> None:
        sx = mac_system()
        for version, status in (("22.5.9", "outdated"), ("22.6.0", "ok"), ("23.0.0", "ok")):
            sx.outputs[(sx.which("node"), "--version")] = (0, f"v{version}\n")
            self.assertEqual(rows(sx)["node"]["status"], status)

    def test_node_fix_uses_an_available_installer(self) -> None:
        self.assertIn("macOS installer (.pkg)", st._node_fix(mac_system(bins={})))
        self.assertIn("brew install node", st._node_fix(mac_system()))
        self.assertIn("Windows installer (.msi)", st._node_fix(FakeSystem("windows")))
        self.assertEqual(st._node_fix(FakeSystem("windows", bins={"winget": "winget.exe"})),
                         "winget install --id OpenJS.NodeJS.LTS -e")
        linux = FakeSystem("linux", files=["/home/ed/.nvm/nvm.sh"])
        self.assertIn("nvm install 22", st._node_fix(linux))
        self.assertIn("Linux instructions", st._node_fix(FakeSystem("linux")))

    def test_full_mac_report(self) -> None:
        sx = mac_system()
        r = rows(sx)
        self.assertEqual((r["ffmpeg"]["status"], r["ffmpeg"]["version"]), ("ok", "7.1.1"))
        self.assertEqual(r["node"]["version"], "22.12.0")
        self.assertEqual(r["blender"]["status"], "ok")
        self.assertEqual(r["blender"]["version"], "4.3.2")
        self.assertEqual(r["blender"]["path"], "/Applications/Blender.app/Contents/MacOS/Blender")
        self.assertEqual(r["resolve"]["version"], "19.1.3")
        self.assertEqual(r["chromium"]["version"], "131.0.6778.86")
        self.assertEqual(r["hw-encoders"]["status"], "ok")
        self.assertIn("VideoToolbox", r["hw-encoders"]["version"])
        self.assertEqual(r["mlx-whisper"]["status"], "ok")
        self.assertEqual(r["opencv"]["version"], "4.10.0.84")
        self.assertEqual(r["cuda"]["status"], "not_applicable")
        self.assertEqual(r["imagemagick"]["status"], "missing")
        self.assertEqual(r["imagemagick"]["install"]["commandLines"], ["/opt/homebrew/bin/brew install imagemagick"])
        for row in r.values():
            self.assertTrue(row["unlocks"], row["id"])
            self.assertTrue(row["docsUrl"], row["id"])

    def test_off_path_binary_is_flagged_not_hidden(self) -> None:
        sx = mac_system(bins={"node": "/opt/homebrew/bin/node"}, files=["/opt/homebrew/bin/ffmpeg"])
        r = rows(sx)
        self.assertEqual(r["ffmpeg"]["status"], "inactive")
        self.assertIn("not on PATH", r["ffmpeg"]["detail"])
        self.assertFalse(r["ffmpeg"]["installed"])

    def test_large_apps_default_to_download_link(self) -> None:
        sx = mac_system(plists={})
        r = rows(sx)
        plan = r["blender"]["install"]
        self.assertEqual(plan["method"], "download")
        self.assertEqual(plan["commandLines"], [])
        self.assertEqual(plan["downloadUrl"], "https://www.blender.org/download/")
        self.assertEqual(r["blender"]["packageManagerInstall"]["commandLines"],
                         ["/opt/homebrew/bin/brew install --cask blender"])
        res = st.install("blender", confirm=True, sx=sx)
        self.assertTrue(res["manual"])
        self.assertFalse(res["ok"])
        self.assertIn("blender.org", res["message"])

    def test_without_homebrew_points_to_download(self) -> None:
        sx = mac_system(bins={"node": "/opt/homebrew/bin/node"})
        plan = st.plan_for(sx, st.TOOL_BY_ID["ffmpeg"])
        self.assertEqual(plan["method"], "download")
        self.assertTrue(plan["available"])
        self.assertIn("GPL", plan["notes"][0])
        plan = st.plan_for(sx, st.TOOL_BY_ID["ffmpeg"], "package_manager")
        self.assertFalse(plan["available"])
        self.assertTrue(any("brew.sh" in n for n in plan["notes"]))

    def test_whisper_alias_follows_platform(self) -> None:
        self.assertEqual(st.resolve_tool_id(mac_system(), "whisper"), "mlx-whisper")
        self.assertEqual(st.resolve_tool_id(FakeSystem("windows"), "whisper"), "faster-whisper")


class WindowsDetectionTest(unittest.TestCase):
    def setUp(self) -> None:
        ff = "C:\\ffmpeg\\bin\\ffmpeg.exe"
        bf = "C:\\Program Files\\Blender Foundation"
        chrome = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
        self.bf = bf
        self.sx = FakeSystem(
            "windows",
            env={"LOCALAPPDATA": "D:\\Home\\ed\\AppData\\Local", "PROGRAMFILES": "C:\\Program Files"},
            bins={"ffmpeg": ff, "convert": "C:\\Windows\\System32\\convert.exe", "winget": "C:\\winget.exe",
                  "nvidia-smi": "C:\\Windows\\System32\\nvidia-smi.exe", "node": "C:\\node\\node.exe",
                  "npm": "C:\\node\\npm.cmd"},
            outputs={
                (ff, "-version"): (0, "ffmpeg version 2024-12-01-git-abc-full_build-www.gyan.dev Copyright\n"),
                (ff, "-hide_banner", "-filters"): (0, FILTERS_FULL),
                (ff, "-hide_banner", "-encoders"): (0, ENCODERS_WIN),
                (ff, "-hide_banner", "-nostdin", "-loglevel", "error", "-f", "lavfi", "-i",
                 "color=c=black:s=256x256:r=30:d=0.2", "-frames:v", "3", "-pix_fmt", "nv12", "-c:v", "h264_nvenc"):
                    (1, "OpenEncodeSessionEx failed: unsupported device (2)\n"),
                (ff, "-hide_banner", "-nostdin", "-loglevel", "error", "-f", "lavfi", "-i",
                 "color=c=black:s=256x256:r=30:d=0.2", "-frames:v", "3", "-pix_fmt", "nv12", "-c:v", "h264_amf"):
                    (0, ""),
                ("C:\\Windows\\System32\\nvidia-smi.exe",): (0, "NVIDIA GeForce RTX 4070\n"),
                ("C:\\node\\node.exe", "--version"): (0, "v22.6.0\n"),
                ("C:\\node\\npm.cmd", "root", "-g"): (0, "D:\\Home\\ed\\AppData\\Roaming\\npm\\node_modules\n"),
                ("C:\\node\\node.exe", "-e"): (0, "{}"),
                (bf + "\\Blender 4.3\\blender.exe", "--version"): (0, "Blender 4.3.2\nbuild date: 2024-12-17\n"),
            },
            files=[chrome, bf + "\\Blender 4.2\\blender.exe", bf + "\\Blender 4.3\\blender.exe"],
            dirs={"C:\\Program Files\\Google\\Chrome\\Application": ["131.0.6778.86", "SetupMetrics", "chrome.exe"],
                  bf: ["Blender 4.2", "Blender 4.3"]},
        )

    def test_windows_rows(self) -> None:
        r = rows(self.sx)
        self.assertEqual(r["ffmpeg"]["status"], "ok")
        self.assertTrue(r["ffmpeg"]["version"].startswith("2024-12-01-git"))
        self.assertEqual(r["chromium"]["version"], "131.0.6778.86")
        self.assertEqual(r["blender"]["version"], "4.3")  # installer folder, no app launch
        self.assertFalse(any(cmd[0].endswith("blender.exe") for cmd in self.sx.calls))
        self.assertTrue(r["blender"]["path"].endswith("Blender 4.3\\blender.exe"))
        self.assertEqual(r["mlx-whisper"]["status"], "not_applicable")
        self.assertEqual(r["cuda"]["status"], "missing")
        self.assertIn("RTX 4070", r["cuda"]["detail"])
        self.assertEqual(r["node"]["status"], "ok")
        self.assertEqual(r["hyperframes"]["status"], "missing")

    def test_windows_convert_is_not_imagemagick(self) -> None:
        r = rows(self.sx)
        self.assertEqual(r["imagemagick"]["status"], "missing")
        self.assertFalse(any(c[0].endswith("convert.exe") for c in self.sx.calls), "never runs Windows convert.exe")

    def test_windows_encoders(self) -> None:
        encs = {e["id"]: e for e in st.check_report(self.sx)["encoders"]}
        self.assertEqual(set(encs), {"nvenc", "qsv", "amf"})
        self.assertFalse(encs["nvenc"]["usable"])
        self.assertIn("did not accept", encs["nvenc"]["detail"])
        self.assertTrue(encs["amf"]["usable"])
        self.assertEqual(encs["qsv"]["compiled"], [])

    def test_winget_recipe_and_env_paths(self) -> None:
        self.assertEqual(st.plan_for(self.sx, st.TOOL_BY_ID["ffmpeg"])["method"], "download")
        plan = st.plan_for(self.sx, st.TOOL_BY_ID["ffmpeg"], "package_manager")
        cmd = plan["steps"][0]["cmd"]
        self.assertEqual(cmd[:4], ["C:\\winget.exe", "install", "--id", "Gyan.FFmpeg"])
        self.assertIn("--disable-interactivity", cmd)
        self.assertIn("--accept-package-agreements", cmd)
        self.assertEqual(st.python_env_dir(self.sx),
                         "D:\\Home\\ed\\AppData\\Local\\com.vibeeditors.vibeedit\\python-env")
        self.assertEqual(st.env_python(self.sx, st.python_env_dir(self.sx)),
                         "D:\\Home\\ed\\AppData\\Local\\com.vibeeditors.vibeedit\\python-env\\Scripts\\python.exe")
        line = st.plan_preview(st.plan_for(self.sx, st.TOOL_BY_ID["whisperx"]))["commandLines"][0]
        self.assertEqual(line, "C:\\Python312\\python.exe -m venv --prompt vibe-edit "
                               "D:\\Home\\ed\\AppData\\Local\\com.vibeeditors.vibeedit\\python-env")
        self.assertEqual(st._q(["C:\\Program Files\\x.exe", "a b"], "windows"), '"C:\\Program Files\\x.exe" "a b"')
        self.assertEqual(st._q(["/opt/x y/bin", "a"], "macos"), "'/opt/x y/bin' a")

    def test_pip_creates_env_when_engine_is_system_python(self) -> None:
        plan = st.plan_for(self.sx, st.TOOL_BY_ID["faster-whisper"])
        labels = [s["label"] for s in plan["steps"]]
        self.assertEqual(labels[0], "Create the Vibe Edit Python environment on Python 3.12")
        self.assertEqual(plan["steps"][-1]["cmd"][-1], "faster-whisper")
        self.assertTrue(plan["steps"][-1]["cmd"][0].endswith("python-env\\Scripts\\python.exe"))


class LinuxDetectionTest(unittest.TestCase):
    def sys_(self, **kw) -> FakeSystem:
        ff, node, npm = "/usr/bin/ffmpeg", "/usr/bin/node", "/usr/bin/npm"
        base = dict(
            bins={"ffmpeg": ff, "ffprobe": "/usr/bin/ffprobe", "node": node, "npm": npm, "apt-get": "/usr/bin/apt-get",
                  "convert": "/usr/bin/convert", "snap": "/usr/bin/snap"},
            outputs={
                (ff, "-version"): (1, "ffmpeg: error while loading shared libraries: libavdevice.so.60\n"),
                ("/usr/bin/ffprobe", "-version"): (0, "ffprobe version 6.1.1-3ubuntu5 Copyright\n"),
                (node, "--version"): (0, "v18.19.1\n"),
                ("/usr/bin/convert", "-version"): (0, "Version: ImageMagick 6.9.12-98 Q16 x86_64 18038\n"),
                (npm, "root", "-g"): (0, "/usr/lib/node_modules\n"),
                (node, "-e"): (0, "{}"),
                ("/snap/bin/blender", "--version"): (0, "Blender 4.2.3 LTS\n"),
                ("sudo", "-n", "true"): (1, "sudo: a password is required\n"),
            },
            files=["/snap/bin/blender"],
            env={"XDG_DATA_HOME": "/home/ed/.data"},
        )
        base.update(kw)
        return FakeSystem("linux", **base)

    def test_linux_rows(self) -> None:
        r = rows(self.sys_())
        self.assertEqual(r["ffmpeg"]["status"], "broken")
        self.assertEqual(r["ffmpeg"]["action"], "repair")
        self.assertEqual(r["ffprobe"]["version"], "6.1.1")
        self.assertEqual(r["node"]["status"], "outdated")
        self.assertIn("22.6 or newer", r["node"]["detail"])
        self.assertIn("Node.js 22 LTS", r["node"]["detail"])
        self.assertEqual((r["imagemagick"]["status"], r["imagemagick"]["version"]), ("ok", "6.9.12-98"))
        self.assertEqual((r["blender"]["status"], r["blender"]["version"]), ("ok", "installed"))
        self.assertEqual(r["cuda"]["status"], "not_applicable")
        self.assertEqual(r["hw-encoders"]["status"], "missing")

    def test_apt_needs_sudo_and_root_does_not(self) -> None:
        plan = st.plan_for(self.sys_(), st.TOOL_BY_ID["ffmpeg"])
        self.assertTrue(plan["needsSudo"])
        self.assertEqual(plan["steps"][0]["cmd"], ["sudo", "apt-get", "install", "-y", "ffmpeg"])
        root = st.plan_for(self.sys_(is_root=True), st.TOOL_BY_ID["ffmpeg"])
        self.assertEqual(root["steps"][0]["cmd"], ["apt-get", "install", "-y", "ffmpeg"])

    def test_sudo_step_is_never_run_without_cached_credentials(self) -> None:
        sx = self.sys_()
        ran: list[list[str]] = []

        class Spy:
            def run(self, cmd, cwd=None, extra_env=None):
                ran.append(cmd)
                return {"code": 0, "tail": [], "prompt": False, "timedOut": False}

        res = st.execute_plan(sx, st.plan_for(sx, st.TOOL_BY_ID["ffmpeg"]), on_line=lambda _l: None, runner=Spy())
        self.assertEqual(ran, [])
        self.assertTrue(res["needsUser"])
        self.assertEqual(res["userCommand"], "sudo apt-get install -y ffmpeg")

    def test_npm_global_without_write_access_uses_private_folder(self) -> None:
        sx = self.sys_()
        self.assertFalse(st.plan_for(sx, st.TOOL_BY_ID["hyperframes"])["available"], "Node 18 is too old")
        sx.outputs[("/usr/bin/node", "--version")] = (0, "v22.19.0")
        plan = st.plan_for(sx, st.TOOL_BY_ID["hyperframes"])
        self.assertFalse(plan["needsSudo"])
        self.assertEqual(plan["steps"][0]["cmd"][:4], ["/usr/bin/npm", "install", "--prefix", st.node_tools_dir(sx)])
        self.assertNotIn("npm config set", str(plan))

    def test_linux_ytdlp_uses_pip_and_env_path(self) -> None:
        sx = self.sys_()
        plan = st.plan_for(sx, st.TOOL_BY_ID["yt-dlp"])
        self.assertEqual(plan["method"], "pip")
        self.assertEqual(st.python_env_dir(sx), "/home/ed/.data/com.vibeeditors.vibeedit/python-env")

    def test_python_packages_in_unused_env_are_inactive(self) -> None:
        env_py = "/home/ed/.data/com.vibeeditors.vibeedit/python-env/bin/python3"
        sx = self.sys_(files=["/snap/bin/blender", env_py], env_dists={env_py: {"whisperx": "3.3.1"}})
        r = rows(sx)
        self.assertEqual(r["whisperx"]["status"], "inactive")
        self.assertEqual(r["whisperx"]["version"], "3.3.1")
        self.assertEqual(r["python-env"]["status"], "broken")  # its python did not answer in the fake

    def test_old_python_is_outdated(self) -> None:
        r = rows(self.sys_(python_version="3.8.10"))
        self.assertEqual(r["python3"]["status"], "outdated")


class NodeLibraryTest(unittest.TestCase):
    def test_playwright_needs_its_browser(self) -> None:
        node = "/opt/homebrew/bin/node"
        pkgs = {"playwright": {"dir": "/x/node_modules/playwright", "version": "1.66.0"},
                "three": {"dir": "/x/node_modules/three", "version": "0.187.0"},
                "__chromium": {"path": "/cache/chromium", "exists": False}}
        sx = mac_system(plists={})  # no Chrome either
        sx.outputs[(node, "-e")] = (0, json.dumps(pkgs))
        r = rows(sx)
        self.assertEqual(r["playwright"]["status"], "broken")
        self.assertEqual(r["playwright"]["action"], "repair")
        self.assertEqual(r["threejs"]["version"], "0.187.0")
        sx = mac_system()  # an installed Chrome is enough to render
        sx.outputs[(node, "-e")] = (0, json.dumps(pkgs))
        r = rows(sx)
        self.assertEqual(r["playwright"]["status"], "ok")
        self.assertIn("Google Chrome", r["playwright"]["detail"])
        pkgs["__chromium"]["exists"] = True
        sx = mac_system(plists={})
        sx.outputs[(node, "-e")] = (0, json.dumps(pkgs))
        self.assertEqual(rows(sx)["playwright"]["status"], "ok")

    def test_hyperframes_needs_node_22(self) -> None:
        node = "/opt/homebrew/bin/node"
        sx = mac_system()
        sx.bins["hyperframes"] = "/opt/homebrew/bin/hyperframes"
        sx.outputs[(node, "--version")] = (0, "v20.11.0\n")
        sx.outputs[(node, "-e")] = (0, json.dumps({"hyperframes": {"dir": "/g/hyperframes", "version": "0.10.46"}}))
        r = rows(sx)
        self.assertEqual(r["hyperframes"]["status"], "outdated")
        self.assertIn("22.19", r["hyperframes"]["detail"])

    def test_node_tools_recipe_installs_browser_only_when_needed(self) -> None:
        plan = st.plan_for(mac_system(plists={}), st.TOOL_BY_ID["playwright"])
        self.assertEqual(plan["method"], "node_tools")
        self.assertIn("--prefix", plan["steps"][0]["cmd"])
        self.assertEqual(plan["steps"][1]["cmd"][-2:], ["install", "chromium"])
        with_chrome = st.plan_for(mac_system(), st.TOOL_BY_ID["playwright"])
        self.assertEqual(len(with_chrome["steps"]), 1)
        self.assertTrue(any("installed browser" in n for n in with_chrome["notes"]))
        self.assertEqual(st.system_chrome(mac_system()),
                         "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")


class InstallFlowTest(unittest.TestCase):
    def test_dry_run_is_default_and_runs_nothing(self) -> None:
        sx = mac_system()
        res = st.install("imagemagick", sx=sx)
        self.assertTrue(res["dryRun"])
        self.assertEqual(res["commandLines"], ["/opt/homebrew/bin/brew install imagemagick"])
        self.assertFalse(any("imagemagick" in " ".join(c) for c in sx.calls))

    def test_confirm_runs_then_verifies(self) -> None:
        sx = mac_system()
        ran: list[list[str]] = []

        class Installer:
            def run(self, cmd, cwd=None, extra_env=None):
                ran.append(cmd)
                sx.bins["magick"] = "/opt/homebrew/bin/magick"
                sx.outputs[("/opt/homebrew/bin/magick", "-version")] = (0, "Version: ImageMagick 7.1.1-41 Q16-HDRI\n")
                return {"code": 0, "tail": ["ok"], "prompt": False, "timedOut": False}

        res = st.install("imagemagick", confirm=True, sx=sx, runner=Installer())
        self.assertEqual(ran, [["/opt/homebrew/bin/brew", "install", "imagemagick"]])
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["tool"]["version"], "7.1.1-41")

    def test_prompt_mid_install_returns_command(self) -> None:
        sx = mac_system()

        class Prompting:
            def run(self, cmd, cwd=None, extra_env=None):
                return {"code": -15, "tail": ["==> Downloading", "Password:"], "prompt": True, "timedOut": False}

        res = st.install("imagemagick", confirm=True, sx=sx, runner=Prompting())
        self.assertFalse(res["ok"])
        self.assertTrue(res["needsUser"])
        self.assertEqual(res["userCommand"], "/opt/homebrew/bin/brew install imagemagick")

    def test_recommended_dry_run_lists_missing_core(self) -> None:
        sx = mac_system(bins={"brew": "/opt/homebrew/bin/brew"})
        res = st.install("recommended", sx=sx)
        self.assertTrue(res["dryRun"])
        ids = [t["toolId"] for t in res["tools"]]
        # Neither the system speech package nor OpenCV will follow the engine into a fresh environment.
        self.assertEqual(ids, ["ffmpeg", "node", "python-env", "mlx-whisper", "opencv"])
        self.assertIn("vibe-edit setup ffmpeg --method download --confirm", res["commandLines"])
        for archive in st.MEDIA_ARCHIVES["macos", "arm64"]:
            self.assertIn(archive.sha256, " ".join(res["notes"]))

    def test_linked_env_is_never_cleared(self) -> None:
        sx = mac_system()
        env_dir = st.python_env_dir(sx)
        sx.links.add(env_dir)
        plan = st.plan_for(sx, st.TOOL_BY_ID["python-env"], repair=True)
        self.assertEqual(plan["steps"], [])
        self.assertFalse(any("--clear" in " ".join(s["cmd"]) for s in plan["steps"]))

    def test_unknown_tool(self) -> None:
        res = st.install("nope", sx=mac_system())
        self.assertFalse(res["ok"])

    def test_preview_checks_the_requested_tool_and_skips_unrelated_probes(self) -> None:
        sx = mac_system()
        sx.files.add(st.env_python(sx, st.python_env_dir(sx)))
        seen: list[str] = []
        sx.env_dists = lambda python: seen.append(python) or {}
        for tid in ("blender", "resolve", "chromium", "node", "python3", "ffmpeg", "ffprobe", "hw-encoders"):
            with self.subTest(tid=tid):
                res = st.install(tid, sx=sx)
                self.assertTrue(res["dryRun"])
                self.assertTrue(res["skipped"])
                self.assertIn("already installed", res["message"])
                self.assertFalse(res["manual"])
                self.assertFalse(res.get("downloadUrl"))
                self.assertEqual(res["commandLines"], [])
        self.assertEqual(seen, [], "no managed Python check")
        sx.calls.clear()
        res = st.install("imagemagick", sx=sx)
        self.assertTrue(res["commandLines"])
        self.assertFalse(sx.calls, "no encoder or Node probe for a missing executable")


@unittest.skipUnless(os.name == "posix", "process-group behaviour is POSIX")
class StepRunnerTest(unittest.TestCase):
    def runner(self) -> tuple[st.StepRunner, list[str]]:
        lines: list[str] = []
        return st.StepRunner(st.System(), lines.append, idle_timeout=20, total_timeout=30), lines

    def test_streams_lines(self) -> None:
        r, lines = self.runner()
        res = r.run([sys.executable, "-c", "print('one'); print('two')"])
        self.assertEqual(res["code"], 0)
        self.assertEqual(lines, ["one", "two"])

    def test_password_prompt_without_newline_is_stopped_fast(self) -> None:
        r, _ = self.runner()
        script = "import sys, time; sys.stdout.write('Password: '); sys.stdout.flush(); time.sleep(30)"
        t0 = time.monotonic()
        res = r.run([sys.executable, "-c", script])
        self.assertTrue(res["prompt"])
        self.assertEqual(res["tail"], ["Password:"])
        self.assertLess(time.monotonic() - t0, 10)

    def test_stdin_reads_get_eof_instead_of_hanging(self) -> None:
        r, _ = self.runner()
        t0 = time.monotonic()
        res = r.run([sys.executable, "-c", "import sys; data = sys.stdin.read(); print('eof', len(data))"])
        self.assertEqual(res["code"], 0)
        self.assertIn("eof 0", res["tail"])
        self.assertLess(time.monotonic() - t0, 10)

    def test_no_controlling_terminal(self) -> None:
        r, _ = self.runner()
        res = r.run([sys.executable, "-c", "import os\ntry:\n    open('/dev/tty')\n    print('tty')\n"
                                           "except OSError:\n    print('no tty')"])
        self.assertIn("no tty", res["tail"])

    def test_missing_binary(self) -> None:
        r, _ = self.runner()
        self.assertEqual(r.run(["definitely-not-a-real-binary-vibe"])["code"], 127)


class StarterTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="vibe-starter-test-"))

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_every_template_writes_manifest_and_readme(self) -> None:
        sx = mac_system()
        for tpl in st.STARTER_TEMPLATES:
            out = self.tmp / tpl
            res = st.scaffold_starter(tpl, out, sx=sx)
            self.assertTrue(res["ok"], tpl)
            man = json.loads((out / "vibe-starter.json").read_text())
            self.assertEqual(man["template"], tpl)
            self.assertEqual(man["durationSec"], 3.0)
            self.assertTrue((out / man["entry"]).is_file(), tpl)
            self.assertIn("render-starter", (out / "README.md").read_text())
            self.assertTrue(res["nextCommand"].startswith("vibe-edit render-starter"))

    def test_template_contents(self) -> None:
        sx = mac_system()
        st.scaffold_starter("html", self.tmp / "h", sx=sx)
        self.assertIn("window.vibeSeek", (self.tmp / "h" / "index.html").read_text())
        st.scaffold_starter("hyperframes", self.tmp / "hf", sx=sx)
        hf = (self.tmp / "hf" / "index.html").read_text()
        self.assertIn('data-composition-id="main"', hf)
        self.assertIn('window.__timelines["main"] = tl', hf)
        self.assertIn('data-duration="3"', hf)
        st.scaffold_starter("remotion", self.tmp / "r", sx=sx)
        pkg = json.loads((self.tmp / "r" / "package.json").read_text())
        self.assertIn("--prores-profile=4444", pkg["scripts"]["plate"])
        self.assertEqual(pkg["dependencies"]["remotion"], pkg["dependencies"]["@remotion/cli"])
        self.assertIn("durationInFrames={90}", (self.tmp / "r" / "src" / "Root.tsx").read_text())
        st.scaffold_starter("blender", self.tmp / "b", sx=sx)
        py_compile.compile(str(self.tmp / "b" / "scene.py"), doraise=True)

    def test_threejs_uses_local_copy_when_found(self) -> None:
        build = self.tmp / "three" / "build"
        build.mkdir(parents=True)
        (build / "three.module.js").write_text("export * from './three.core.js';\n")
        (build / "three.core.js").write_text("export const REVISION = '187';\n")
        node = "/opt/homebrew/bin/node"
        sx = mac_system()
        sx.files.add(str(build / "three.module.js"))
        sx.outputs[(node, "-e")] = (0, json.dumps({"three": {"dir": str(self.tmp / "three"), "version": "0.187.0"}}))
        res = st.scaffold_starter("threejs", self.tmp / "t", sx=sx)
        self.assertEqual(res["warnings"], [])
        self.assertTrue((self.tmp / "t" / "vendor" / "three.core.js").is_file())
        self.assertIn('"three": "./vendor/three.module.js"', (self.tmp / "t" / "scene.html").read_text())
        cdn = st.scaffold_starter("threejs", self.tmp / "t2", sx=mac_system())
        self.assertTrue(cdn["warnings"])
        self.assertIn("cdn.jsdelivr.net", (self.tmp / "t2" / "scene.html").read_text())

    def test_unknown_template(self) -> None:
        self.assertFalse(st.scaffold_starter("flash", self.tmp / "x")["ok"])

    def test_render_without_manifest_is_a_clear_error(self) -> None:
        from engine.common import EngineError
        with self.assertRaises(EngineError):
            st.render_starter(self.tmp)

    @unittest.skipUnless(shutil.which("ffmpeg"), "needs ffmpeg")
    def test_verify_plate_checks_duration_and_alpha(self) -> None:
        plate = self.tmp / "plate.mov"
        subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i",
                        "testsrc2=s=320x180:r=30:d=3", "-vf", "format=yuva444p10le", "-c:v", "prores_ks",
                        "-profile:v", "4444", "-pix_fmt", "yuva444p10le", str(plate)], check=True)
        info = st.verify_plate(plate, 3.0)
        self.assertTrue(info["ok"], info)
        self.assertTrue(info["alpha"])
        short = st.verify_plate(plate, 5.0)
        self.assertFalse(short["ok"])


class LiveMachineTest(unittest.TestCase):
    def test_real_report_shape(self) -> None:
        report = st.check_report()
        ids = [t["id"] for t in report["tools"]]
        self.assertEqual(len(ids), len(set(ids)))
        self.assertEqual({g["id"] for g in report["groups"]}, {"core", "audio_speech", "motion_3d", "pro_media"})
        for t in report["tools"]:
            self.assertIn(t["status"], {"ok", "missing", "outdated", "broken", "inactive", "not_applicable"})
        if shutil.which("ffmpeg"):
            ffmpeg = next(t for t in report["tools"] if t["id"] == "ffmpeg")
            self.assertIn(ffmpeg["status"], {"ok", "outdated"}, ffmpeg)
            filters = subprocess.check_output([ffmpeg["path"], "-hide_banner", "-filters"],
                                              stderr=subprocess.STDOUT, text=True, timeout=20)
            available = {line.split()[1] for line in filters.splitlines() if "->" in line and len(line.split()) > 2}
            self.assertTrue(available, "FFmpeg did not list any filters")
            missing = [name for name in st.CAPTION_FILTERS if name not in available]
            self.assertEqual(ffmpeg["status"], "outdated" if missing else "ok", ffmpeg)
            if missing:
                self.assertIn(f"has no {', '.join(missing)} filter", ffmpeg["detail"])
        py = next(t for t in report["tools"] if t["id"] == "python3")
        self.assertEqual(py["path"], sys.executable)


if __name__ == "__main__":
    unittest.main()


class FfmpegFilterCheckTest(unittest.TestCase):
    """Homebrew's slim ffmpeg has no libass/freetype: Setup must say so instead of reporting ready."""

    def test_missing_caption_filters_is_outdated(self) -> None:
        class Sx:
            os = "macos"
            env: dict = {}
            home = "/h"

            def __init__(self):
                self._cache = {}

            def which(self, name):
                return "/opt/homebrew/bin/" + name

            def join(self, *parts):
                return "/".join(parts)

            def dirname(self, p):
                return p.rsplit("/", 1)[0]

            def is_file(self, p):
                return False

            def run(self, cmd, timeout=20.0, env=None, cwd=None):
                if cmd[-1] == "-version":
                    return 0, "ffmpeg version 8.0 Copyright"
                return 0, " ... scale             V->V       Scale the input video size.\n ... crop V->V Crop."

        res = st._detect_ffmpeg(Sx())
        self.assertEqual(res["status"], "outdated")
        self.assertIn("ffmpeg-full", res["detail"])


class CapturingSystem(FakeSystem):
    """FakeSystem that records file writes instead of touching the disk."""

    def __init__(self, *a, **kw) -> None:
        super().__init__(*a, **kw)
        self.written: dict[str, str] = {}

    def write_text(self, p: str, text: str) -> None:
        self.written[p] = text


def mac_with(**kw) -> CapturingSystem:
    base = mac_system()
    sx = CapturingSystem("macos", arch=kw.pop("arch", "arm64"), bins=kw.pop("bins", base.bins),
                         outputs=kw.pop("outputs", dict(base.outputs)), files=kw.pop("files", []),
                         dists=kw.pop("dists", {"opencv-python-headless": "4.10.0.84"}), **kw)
    return sx


class ReadinessTest(unittest.TestCase):
    """Doctor never says ready without a speech model or an FFmpeg that can draw captions and titles."""

    def full_ffmpeg(self, sx: FakeSystem) -> None:
        sx.outputs[("/opt/homebrew/bin/ffmpeg", "-hide_banner", "-filters")] = (0, FILTERS_FULL)

    def test_speech_model_is_recommended_per_platform(self) -> None:
        self.assertIn("mlx-whisper", st.recommended_ids(mac_system()))
        self.assertIn("faster-whisper", st.recommended_ids(mac_system(arch="x86_64")))
        self.assertIn("faster-whisper", st.recommended_ids(FakeSystem("windows")))
        self.assertIn("python-env", st.recommended_ids(mac_system(in_venv=True)))

    def test_sound_only_until_a_speech_model_is_in(self) -> None:
        sx = mac_with()
        self.full_ffmpeg(sx)
        report = st.check_report(sx)
        s = report["summary"]
        self.assertFalse(s["ready"])
        self.assertEqual(s["state"], "sound_only")
        self.assertFalse(s["speechReady"])
        self.assertEqual(s["nextFix"]["id"], "mlx-whisper")
        self.assertEqual(s["nextFix"]["command"], "vibe-edit setup mlx-whisper --confirm")
        self.assertIn("sound only", s["nextFix"]["message"])
        self.assertIn("mlx-whisper", report["recommended"]["missing"])

        sx2 = mac_with(dists={"mlx-whisper": "0.4.3"})
        self.full_ffmpeg(sx2)
        s2 = st.check_report(sx2)["summary"]
        self.assertTrue(s2["ready"])
        self.assertEqual(s2["state"], "ready")
        self.assertIsNone(s2["nextFix"])

    def test_faster_whisper_also_counts_on_apple_silicon(self) -> None:
        sx = mac_with(dists={"faster-whisper": "1.1.0"})
        sx.python_prefix = st.python_env_dir(sx)
        sx.python_exe = st.env_python(sx, sx.python_prefix)
        self.full_ffmpeg(sx)
        report = st.check_report(sx)
        self.assertTrue(report["summary"]["speechReady"])
        self.assertNotIn("mlx-whisper", report["recommended"]["missing"])

    def test_ffmpeg_without_caption_filters_is_not_ready(self) -> None:
        sx = mac_with(dists={"mlx-whisper": "0.4.3"})
        sx.outputs[("/opt/homebrew/bin/ffmpeg", "-hide_banner", "-filters")] = (0, FILTERS_SLIM)
        s = st.check_report(sx)["summary"]
        self.assertFalse(s["ready"])
        self.assertFalse(s["captionsReady"])
        self.assertEqual(s["state"], "not_ready")
        self.assertEqual(s["nextFix"]["id"], "ffmpeg")
        self.assertIn("captions or titles", s["nextFix"]["message"])
        self.assertEqual(s["nextFix"]["command"], "vibe-edit setup ffmpeg --confirm")

    def test_broken_override_needs_to_be_unset_before_an_install(self) -> None:
        sx = mac_with(env={"VIBE_FFMPEG": "/invalid/ffmpeg"})
        self.assertEqual(st.check_report(sx)["summary"]["nextFix"]["command"], "unset VIBE_FFMPEG")

    def test_ffmpeg_full_is_installed_not_reinstalled(self) -> None:
        sx = mac_with()
        sx.outputs[("/opt/homebrew/bin/ffmpeg", "-hide_banner", "-filters")] = (0, FILTERS_SLIM)
        plan = st.plan_for(sx, st.TOOL_BY_ID["ffmpeg"], "package_manager", repair=True)
        self.assertEqual(plan["steps"][0]["cmd"], ["/opt/homebrew/bin/brew", "install", "ffmpeg-full"])
        sx.dirs["/opt/homebrew/opt/ffmpeg-full"] = []
        plan = st.plan_for(sx, st.TOOL_BY_ID["ffmpeg"], "package_manager", repair=True)
        self.assertEqual(plan["steps"][0]["cmd"], ["/opt/homebrew/bin/brew", "reinstall", "ffmpeg-full"])

    def test_a_full_ffmpeg_elsewhere_is_pinned_not_downloaded(self) -> None:
        local = "/home-mac/ed/.local/bin/ffmpeg"
        sx = mac_with(files=[local, "/home-mac/ed/.local/bin/ffprobe", "/opt/homebrew/bin/ffmpeg",
                             "/opt/homebrew/bin/ffprobe"])
        sx.outputs[("/opt/homebrew/bin/ffmpeg", "-hide_banner", "-filters")] = (0, FILTERS_SLIM)
        sx.outputs[(local, "-hide_banner", "-filters")] = (0, FILTERS_FULL)
        sx.outputs[(local, "-version")] = (0, "ffmpeg version 9.0.2")
        sx.outputs[("/home-mac/ed/.local/bin/ffprobe", "-version")] = (0, "ffprobe version 9.0.2")
        row = rows(sx)["ffmpeg"]
        self.assertEqual(row["status"], "outdated")
        self.assertIn(local, row["detail"])
        plan = st.plan_for(sx, st.TOOL_BY_ID["ffmpeg"], repair=True)
        self.assertEqual(plan["method"], "pin")
        self.assertEqual(plan["steps"][0]["cmd"][-2:], ["pin-ffmpeg", local])
        res = st.pin_toolchain(local, sx)
        self.assertTrue(res["ok"])
        target = st.toolchain_path(sx)
        self.assertTrue(target.endswith("com.vibeeditors.vibeedit/toolchain.json"))
        data = json.loads(sx.written[target])
        self.assertEqual((data["ffmpeg"], data["ffprobe"]), (local, "/home-mac/ed/.local/bin/ffprobe"))
        refused = st.pin_toolchain("/opt/homebrew/bin/ffmpeg", sx)
        self.assertFalse(refused["ok"])
        self.assertIn("drawtext", refused["message"])


class PinAndFaceFramingTest(unittest.TestCase):
    """Setup and doctor save the verified FFmpeg, and doctor says when framing is center only."""

    def test_doctor_pins_the_capable_ffmpeg_when_none_is_saved(self) -> None:
        local = "/home-mac/ed/.local/bin/ffmpeg"
        sx = mac_with(files=[local, "/home-mac/ed/.local/bin/ffprobe", "/opt/homebrew/bin/ffmpeg",
                             "/opt/homebrew/bin/ffprobe"], env={"PATH": "/opt/homebrew/bin:/home-mac/ed/.local/bin"})
        sx.outputs[("/opt/homebrew/bin/ffmpeg", "-hide_banner", "-filters")] = (0, FILTERS_SLIM)
        sx.outputs[(local, "-hide_banner", "-filters")] = (0, FILTERS_FULL)
        sx.outputs[(local, "-version")] = (0, "ffmpeg version 9.0.2")
        sx.outputs[("/home-mac/ed/.local/bin/ffprobe", "-version")] = (0, "ffprobe version 9.0.2")
        res = st.ensure_pinned(sx)
        self.assertTrue(res and res["ok"])
        data = json.loads(sx.written[st.toolchain_path(sx)])
        self.assertEqual(data["ffmpeg"], local)

    def test_a_working_ffmpeg_is_pinned_where_it_is(self) -> None:
        sx = mac_with(files=["/opt/homebrew/bin/ffmpeg", "/opt/homebrew/bin/ffprobe"])
        sx.outputs[("/opt/homebrew/bin/ffmpeg", "-hide_banner", "-filters")] = (0, FILTERS_FULL)
        res = st.ensure_pinned(sx)
        self.assertEqual(res["ffmpeg"], "/opt/homebrew/bin/ffmpeg")

    def test_a_user_choice_or_saved_pair_is_left_alone(self) -> None:
        sx = mac_with(files=["/opt/homebrew/bin/ffmpeg", "/opt/homebrew/bin/ffprobe"],
                      env={"VIBE_FFMPEG": "/custom/ffmpeg"})
        sx.outputs[("/opt/homebrew/bin/ffmpeg", "-hide_banner", "-filters")] = (0, FILTERS_FULL)
        self.assertIsNone(st.ensure_pinned(sx))
        self.assertEqual(sx.written, {})
        with tempfile.TemporaryDirectory() as root:
            ff, fp = str(Path(root, "ffmpeg")), str(Path(root, "ffprobe"))
            Path(ff).touch()
            Path(fp).touch()
            Path(root, "toolchain.json").write_text(json.dumps({"ffmpeg": ff, "ffprobe": fp}))
            sx = mac_with(files=["/opt/homebrew/bin/ffmpeg", "/opt/homebrew/bin/ffprobe"],
                          env={"VIBE_EDIT_APP_DATA": root})
            self.assertIsNone(st.ensure_pinned(sx))
            self.assertEqual(sx.written, {})

    def test_no_capable_ffmpeg_means_no_pin(self) -> None:
        sx = mac_with(files=["/opt/homebrew/bin/ffmpeg", "/opt/homebrew/bin/ffprobe"])
        sx.outputs[("/opt/homebrew/bin/ffmpeg", "-hide_banner", "-filters")] = (0, FILTERS_SLIM)
        self.assertIsNone(st.ensure_pinned(sx))
        self.assertEqual(sx.written, {})

    def test_opencv_is_core_and_doctor_names_center_only_framing(self) -> None:
        sx = mac_with(dists={"mlx-whisper": "0.4.3"})
        sx.outputs[("/opt/homebrew/bin/ffmpeg", "-hide_banner", "-filters")] = (0, FILTERS_FULL)
        self.assertIn("opencv", st.recommended_ids(sx))
        report = st.check_report(sx)
        s = report["summary"]
        self.assertTrue(s["ready"])
        self.assertFalse(s["faceFramingReady"])
        self.assertIn("center", s["faceFraming"]["message"])
        self.assertEqual(s["faceFraming"]["command"], "vibe-edit setup opencv --confirm")
        self.assertIn("opencv", report["recommended"]["missing"])
        sx2 = mac_with(dists={"mlx-whisper": "0.4.3", "opencv-python-headless": "4.10.0.84"})
        sx2.outputs[("/opt/homebrew/bin/ffmpeg", "-hide_banner", "-filters")] = (0, FILTERS_FULL)
        s2 = st.check_report(sx2)["summary"]
        self.assertTrue(s2["faceFramingReady"])
        self.assertIsNone(s2["faceFraming"])

    def test_opencv_installs_into_the_new_environment(self) -> None:
        sx = mac_with(bins={"brew": "/opt/homebrew/bin/brew"}, dists={})
        res = st.install("recommended", sx=sx)
        ids = [t["toolId"] for t in res["tools"]]
        self.assertEqual(ids, ["ffmpeg", "node", "python-env", "mlx-whisper", "opencv"])
        self.assertEqual(len([ln for ln in res["commandLines"] if " -m venv " in ln]), 1, res["commandLines"])
        self.assertTrue(res["commandLines"][-1].endswith("-m pip install --upgrade 'opencv-python-headless<5'"))

    def opencv5(self) -> CapturingSystem:
        sx = mac_with(dists={"mlx-whisper": "0.4.3", "opencv-python-headless": "5.1.0.95"})
        sx.outputs[("/opt/homebrew/bin/ffmpeg", "-hide_banner", "-filters")] = (0, FILTERS_FULL)
        # The engine runs in the managed environment, as it does after setup.
        sx.python_prefix = st.python_env_dir(sx)
        sx.python_exe = st.env_python(sx, sx.python_prefix)
        sx.outputs[(sx.python_exe, "-c", st.FACE_PROBE)] = (
            0, '{"ok": false, "error": "RuntimeError: OpenCV 5.1.0 has no CascadeClassifier"}')
        return sx

    def test_opencv_without_face_detection_is_broken_not_ok(self) -> None:
        sx = self.opencv5()
        report = st.check_report(sx)
        row = {r["id"]: r for r in report["tools"]}["opencv"]
        self.assertEqual(row["status"], "broken")
        self.assertEqual(row["version"], "5.1.0.95")
        self.assertIn("face detection is unavailable", row["detail"])
        self.assertIn("no CascadeClassifier", row["detail"])
        self.assertIn("vibe-edit setup opencv --confirm", row["detail"])
        s = report["summary"]
        self.assertFalse(s["faceFramingReady"])
        self.assertIn("is installed but face detection is unavailable", s["faceFraming"]["message"])
        self.assertIn("opencv", s["needsAttention"])
        self.assertIn("opencv", report["recommended"]["missing"], "setup --confirm repairs it")

    def test_probe_that_cannot_run_counts_as_broken(self) -> None:
        sx = self.opencv5()
        sx.outputs[(sx.python_exe, "-c", st.FACE_PROBE)] = (139, "Segmentation fault")
        row = rows(sx)["opencv"]
        self.assertEqual(row["status"], "broken")
        self.assertIn("Segmentation fault", row["detail"])

    def test_setup_opencv_confirm_replaces_an_incompatible_build(self) -> None:
        sx = self.opencv5()
        ran: list[list[str]] = []

        class Installer:
            def run(self, cmd, cwd=None, extra_env=None):
                ran.append(cmd)
                if "install" in cmd:
                    sx._dists["opencv-python-headless"] = "4.12.0.88"
                    sx.outputs[(sx.python_exe, "-c", st.FACE_PROBE)] = (0, '{"ok": true, "version": "4.12.0"}')
                return {"code": 0, "tail": ["ok"], "prompt": False, "timedOut": False}

        res = st.install("opencv", confirm=True, sx=sx, runner=Installer())
        self.assertNotIn("already installed", res["message"])
        py = sx.python_exe
        self.assertEqual(ran, [[py, "-m", "pip", "uninstall", "-y", "opencv-python-headless"],
                               [py, "-m", "pip", "install", "--upgrade", "opencv-python-headless<5"]])
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["tool"]["status"], "ok")
        self.assertEqual(res["tool"]["version"], "4.12.0.88")

    def recorder(self, sx: CapturingSystem, after: str) -> tuple[list[list[str]], object]:
        ran: list[list[str]] = []

        class Installer:
            def run(self, cmd, cwd=None, extra_env=None):
                ran.append(cmd)
                if "install" in cmd:
                    sx._dists = {"mlx-whisper": "0.4.3", after: "4.12.0.88"}
                    sx.outputs[(sx.python_exe, "-c", st.FACE_PROBE)] = (0, '{"ok": true, "version": "4.12.0"}')
                return {"code": 0, "tail": ["ok"], "prompt": False, "timedOut": False}

        return ran, Installer()

    def test_opencv_dry_run_shows_the_same_removal_as_the_confirmed_run(self) -> None:
        sx = self.opencv5()
        sx._dists = {"mlx-whisper": "0.4.3", "opencv-contrib-python": "5.1.0.95"}
        dry = st.install("opencv", sx=sx)
        self.assertTrue(dry["dryRun"])
        self.assertEqual(dry["action"], "repair")
        py = sx.python_exe
        expected = [[py, "-m", "pip", "uninstall", "-y", "opencv-contrib-python"],
                    [py, "-m", "pip", "install", "--upgrade", "opencv-python-headless<5"]]
        self.assertEqual(dry["commands"], expected)
        ran, runner = self.recorder(sx, "opencv-python-headless")
        res = st.install("opencv", confirm=True, sx=sx, runner=runner)
        self.assertTrue(res["ok"], res)
        self.assertEqual(ran, expected)

    def test_python_set_by_the_user_keeps_its_contrib_and_window_build(self) -> None:
        sx = mac_with(dists={"mlx-whisper": "0.4.3", "opencv-contrib-python": "5.1.0.95"})
        sx.env["VIBE_EDIT_PYTHON"] = sx.python_exe
        sx.outputs[(sx.python_exe, "-c", st.FACE_PROBE)] = (
            0, '{"ok": false, "error": "RuntimeError: OpenCV 5.1.0 has no CascadeClassifier"}')
        dry = st.install("opencv", sx=sx)
        self.assertEqual(dry["commands"], [])
        note = " ".join(dry["notes"])
        self.assertIn(sx.python_exe, note)
        self.assertIn("VIBE_EDIT_PYTHON", note)
        self.assertIn("does not manage", note)
        ran, runner = self.recorder(sx, "opencv-contrib-python")
        res = st.install("opencv", confirm=True, sx=sx, runner=runner)
        self.assertFalse(res["ok"])
        self.assertEqual(ran, [])
        self.assertEqual(sx._dists["opencv-contrib-python"], "5.1.0.95")

    def test_build_kept_for_a_python_set_by_the_user(self) -> None:
        for dist in st.TOOL_BY_ID["opencv"]["dists"]:
            sx = mac_with(dists={dist: "5.1"})
            sx.env["VIBE_EDIT_PYTHON"] = sx.python_exe
            self.assertEqual(st.install("opencv", rebuild=True, sx=sx)["commands"], [])

    def test_working_opencv_stays_already_installed(self) -> None:
        sx = mac_with(dists={"mlx-whisper": "0.4.3", "opencv-python-headless": "4.10.0.84"})

        class Never:
            def run(self, cmd, cwd=None, extra_env=None):
                raise AssertionError("nothing should run")

        res = st.install("opencv", confirm=True, sx=sx, runner=Never())
        self.assertTrue(res["skipped"])
        self.assertIn("already installed", res["message"])

    def test_working_opencv_previews_already_installed(self) -> None:
        managed = mac_with(dists={"mlx-whisper": "0.4.3", "opencv-python-headless": "4.10.0.84"})
        managed.python_prefix = st.python_env_dir(managed)
        managed.python_exe = st.env_python(managed, managed.python_prefix)
        managed.outputs[(managed.python_exe, "-c", st.FACE_PROBE)] = (0, '{"ok": true, "version": "4.10.0"}')
        for sx in (mac_with(dists={"mlx-whisper": "0.4.3", "opencv-python-headless": "4.10.0.84"}), managed):
            dry = st.install("opencv", sx=sx)
            self.assertTrue(dry["dryRun"])
            self.assertTrue(dry["skipped"], dry)
            self.assertEqual((dry["commands"], dry["commandLines"], dry["steps"]), ([], [], []))
            self.assertIn("already installed", dry["message"])
            self.assertIn([sx.python_exe, "-c", st.FACE_PROBE], sx.calls)


class ManagedEnvTest(unittest.TestCase):
    """Packages never go into a virtual environment the user activated for another project."""

    def test_active_venv_is_left_alone(self) -> None:
        sx = mac_system(in_venv=True)
        py, pre, note = st._pip_target(sx)
        self.assertTrue(py.endswith("com.vibeeditors.vibeedit/python-env/bin/python3"))
        self.assertTrue(pre and pre[0]["cmd"][-1].endswith("python-env"))
        self.assertIn("not touched", note)
        env = rows(sx)["python-env"]
        self.assertEqual(env["status"], "missing")
        self.assertIn("Recommended", env["detail"])
        self.assertNotIn("Optional", env["detail"])
        plan = st.plan_for(sx, st.TOOL_BY_ID["faster-whisper"])
        self.assertFalse(any(s["cmd"][0] == sx.python_exe and "pip" in s["cmd"] for s in plan["steps"]))

    def test_explicit_vibe_edit_python_is_respected(self) -> None:
        sx = mac_system(in_venv=True, env={"VIBE_EDIT_PYTHON": "/opt/homebrew/bin/python3"})
        plan = st.install("pillow", sx=sx)
        self.assertEqual(plan["commands"], [])
        self.assertIn("VIBE_EDIT_PYTHON", plan["message"])
        self.assertNotIn("python-env", st.recommended_ids(sx))

    def test_environment_prefers_python_312_over_a_newer_default(self) -> None:
        good = "/opt/homebrew/opt/python@3.12/bin/python3.12"
        sx = mac_system(python_version="3.15.0", files=[good])
        base, version, pre = st.base_python(sx)
        self.assertEqual((base, version, pre), ([good], "3.12", []))
        step = st.plan_for(sx, st.TOOL_BY_ID["python-env"])["steps"][0]
        self.assertEqual(step["cmd"][:3], [good, "-m", "venv"])
        self.assertIn("Python 3.12", step["label"])

    def test_a_venv_python_is_not_used_as_the_base(self) -> None:
        venv_py = "/home-mac/ed/.venvs/proj/bin/python3.12"
        sx = mac_system(python_version="3.15.0", bins={**mac_system().bins, "python3.12": venv_py},
                        files=[venv_py, "/home-mac/ed/.venvs/proj/pyvenv.cfg",
                               "/opt/homebrew/opt/python@3.11/bin/python3.11"])
        base, version, _ = st.base_python(sx)
        self.assertEqual((base, version), (["/opt/homebrew/opt/python@3.11/bin/python3.11"], "3.11"))

    def test_only_a_new_python_never_installs_a_global_interpreter(self) -> None:
        sx = mac_system(python_version="3.15.0")
        steps = st.plan_for(sx, st.TOOL_BY_ID["python-env"])["steps"]
        self.assertEqual(steps[0]["cmd"][:3], [sx.python_exe, "-m", "venv"])
        self.assertNotIn("brew install", str(steps))
        env = st._detect_env(mac_system(python_version="3.15.0"), st.TOOL_BY_ID["python-env"], {})
        self.assertEqual(env["status"], "missing")

    def test_rebuild_recreates_the_environment(self) -> None:
        sx = mac_system()
        res = st.install("python-env", sx=sx, rebuild=True)
        self.assertTrue(res["dryRun"])
        self.assertIn("--clear", res["commandLines"][0])
        self.assertTrue(any("Rebuilding removes" in n for n in res["notes"]))

    def test_speech_alias_and_recommended_dry_run_skip_duplicate_env_steps(self) -> None:
        sx = mac_with(bins={"brew": "/opt/homebrew/bin/brew"})
        res = st.install("recommended", sx=sx)
        ids = [t["toolId"] for t in res["tools"]]
        self.assertEqual(ids, ["ffmpeg", "node", "python-env", "mlx-whisper", "opencv"])
        venv_lines = [ln for ln in res["commandLines"] if " -m venv " in ln]
        self.assertEqual(len(venv_lines), 1, res["commandLines"])
        self.assertTrue(res["commandLines"][-2].endswith("-m pip install --upgrade mlx-whisper"))
        self.assertEqual(st.install("speech", sx=sx)["toolId"], "mlx-whisper")


class InstallProgressTest(unittest.TestCase):
    def test_download_lines_become_short_labels(self) -> None:
        self.assertEqual(st.download_label("  Downloading torch-2.5.1-cp312-none-macosx_11_0_arm64.whl (63.1 MB)"),
                         "Downloading torch (63.1 MB)")
        self.assertEqual(st.download_label("Downloading mlx_whisper-0.4.3-py3-none-any.whl (782 kB)"),
                         "Downloading mlx_whisper (782 kB)")
        self.assertIsNone(st.download_label("Collecting numpy"))

    def test_recommended_progress_is_one_number(self) -> None:
        lines: list[str] = []
        orig = st.progress
        st.progress = lambda pct, label: lines.append(f"{pct:.0f} {label}")  # type: ignore[assignment]
        try:
            st._SCALE.update(start=50.0, span=25.0)
            st._progress(0, "a")
            st._progress(100, "b")
        finally:
            st._SCALE.update(start=0.0, span=100.0)
            st.progress = orig  # type: ignore[assignment]
        self.assertEqual(lines, ["50 a", "75 b"])
