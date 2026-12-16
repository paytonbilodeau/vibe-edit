"""Environment doctor, Creative Stack setup, starter scaffolders, and safe installers.

  python3 -m engine.setup_tools check                       -> {"tools": ToolCheckResult[]}
  python3 -m engine.setup_tools check --grouped             -> {"tools": ..., "categories": ..., "aiPrompts": ...}
  python3 -m engine.setup_tools install ID [--dry-run]
  python3 -m engine.setup_tools scaffold TEMPLATE --out DIR (threejs | html | blender | hyperframes | remotion)

Installers only run fixed, non-sudo commands from the table below (Homebrew, winget, pip,
npm -g). Anything needing admin rights or a manual download returns a clear hint instead.
"""

from __future__ import annotations

import argparse
import importlib.util
import os
import platform
import re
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

BLENDER_PATHS = [
    "/Applications/Blender.app/Contents/MacOS/Blender",
    r"C:\Program Files\Blender Foundation\Blender 4.3\blender.exe",
    r"C:\Program Files\Blender Foundation\Blender 4.2\blender.exe",
    "/usr/bin/blender",
]

RESOLVE_PATHS = [
    "/Applications/DaVinci Resolve/DaVinci Resolve.app",
    r"C:\Program Files\Blackmagic Design\DaVinci Resolve\Resolve.exe",
    "/opt/resolve/bin/resolve",
]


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
    try:
        spec = importlib.util.find_spec(name)
        return spec.origin if spec and spec.origin else None
    except (ImportError, ValueError):
        return None


def _node_pkg(pkg: str) -> tuple[str | None, str | None]:
    """Check if an npm package is resolvable globally or locally via node."""
    node = shutil.which("node")
    if not node:
        return None, None
    try:
        proc = subprocess.run(
            [node, "-e", f"console.log(require.resolve('{pkg}/package.json'))"],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, timeout=8,
        )
        if proc.returncode == 0 and proc.stdout.strip():
            p = Path(proc.stdout.strip())
            if p.exists():
                import json
                ver = json.loads(p.read_text(encoding="utf-8", errors="ignore")).get("version")
                return str(p.parent), str(ver) if ver else "installed"
    except (OSError, subprocess.TimeoutExpired, ValueError):
        pass
    # Also check global npm root
    npm = shutil.which("npm")
    if npm:
        try:
            proc = subprocess.run([npm, "root", "-g"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, timeout=8)
            groot = Path(proc.stdout.strip()) / pkg / "package.json"
            if proc.returncode == 0 and groot.exists():
                import json
                ver = json.loads(groot.read_text(encoding="utf-8", errors="ignore")).get("version")
                return str(groot.parent), str(ver) if ver else "installed"
        except (OSError, subprocess.TimeoutExpired, ValueError):
            pass
    return None, None


def _chromium() -> str | None:
    for name in ("chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "chrome"):
        found = shutil.which(name)
        if found:
            return found
    env = os.environ.get("CHROME_PATH") or os.environ.get("PUPPETEER_EXECUTABLE_PATH")
    if env and Path(env).exists():
        return env
    return next((p for p in CHROME_PATHS if Path(p).exists()), None)


def _blender() -> tuple[str | None, str | None]:
    found = shutil.which("blender") or next((p for p in BLENDER_PATHS if Path(p).exists()), None)
    if not found:
        return None, None
    return found, _version([found, "--version"]) or "installed"


def _resolve() -> tuple[str | None, str | None]:
    found = next((p for p in RESOLVE_PATHS if Path(p).exists()), None)
    return (found, "installed") if found else (None, None)


def _whisper() -> tuple[str | None, str | None]:
    for mod, label in (("mlx_whisper", "mlx-whisper"), ("faster_whisper", "faster-whisper")):
        origin = _module(mod)
        if origin:
            return origin, label
    cli = shutil.which("whisper-cli")
    return (cli, "whisper-cli") if cli else (None, None)


TOOLS: list[dict[str, Any]] = [
    # Core engine (required)
    {"id": "ffmpeg", "name": "FFmpeg", "required": True, "bin": "ffmpeg", "ver": ["-version"],
     "license": "LGPL-2.1+ / GPL (build dependent), user-installed",
     "hint": "macOS: brew install ffmpeg | Windows: winget install Gyan.FFmpeg | Linux: sudo apt install ffmpeg"},
    {"id": "ffprobe", "name": "FFprobe", "required": True, "bin": "ffprobe", "ver": ["-version"],
     "license": "LGPL-2.1+ / GPL (ships with FFmpeg)", "hint": "Installed together with FFmpeg"},
    {"id": "python3", "name": "Python 3", "required": True, "bin": "python3", "ver": ["--version"],
     "license": "PSF", "hint": "https://www.python.org/downloads/ (3.9+) or brew install python"},
    {"id": "node", "name": "Node.js", "required": True, "bin": "node", "ver": ["--version"],
     "license": "MIT", "hint": "https://nodejs.org (20+) or brew install node"},

    # Speech & Audio AI (free local)
    {"id": "whisper", "name": "Whisper transcription", "required": False, "license": "MIT",
     "hint": "Apple Silicon: pip install mlx-whisper | others: pip install faster-whisper. "
             "Without it, cutting runs on the acoustic detector."},
    {"id": "silero-vad", "name": "Silero VAD", "required": False, "license": "MIT",
     "hint": "pip install silero-vad soundfile (optional neural voice activity detector)"},
    {"id": "deep-filter", "name": "DeepFilterNet3 (deep-filter)", "required": False, "bin": "deep-filter",
     "ver": ["--version"], "license": "MIT / Apache-2.0",
     "hint": "Download the deep-filter binary for your OS from github.com/Rikorose/DeepFilterNet/releases "
             "and put it on PATH. Without it, mastering uses FFmpeg's denoiser."},
    {"id": "earshot", "name": "Earshot SFX", "required": False, "bin": "earshot", "ver": ["--version"],
     "license": "MIT", "hint": "See github.com/Leonxlnx/earshot. Built-in procedural SFX work without it."},

    # Motion Graphics & 3D Creative Stack
    {"id": "hyperframes", "name": "HyperFrames CLI", "required": False, "bin": "hyperframes", "ver": ["--version"],
     "license": "Apache-2.0", "hint": "npm install -g hyperframes (deterministic HTML/GSAP/Canvas video engine)"},
    {"id": "remotion", "name": "Remotion CLI", "required": False, "bin": "remotion", "ver": ["--version"],
     "license": "Remotion License: free for individuals and companies up to 3 people; larger companies need "
                "a paid company license",
     "hint": "npm install -g @remotion/cli (review remotion.dev/license before team use)"},
    {"id": "threejs", "name": "Three.js (WebGL 3D graphics)", "required": False, "license": "MIT",
     "hint": "npm install -g three (pairs with Playwright/Chromium for deterministic 3D ProRes 4444 alpha plates)"},
    {"id": "blender", "name": "Blender 3D", "required": False, "license": "GPL-3.0 (external CLI)",
     "hint": "macOS: brew install --cask blender | Windows: winget install BlenderFoundation.Blender | blender.org"},
    {"id": "playwright", "name": "Playwright (HTML/Three.js renderer)", "required": False, "license": "Apache-2.0",
     "hint": "npm install -g playwright && npx playwright install chromium"},
    {"id": "chromium", "name": "Chromium / Chrome (headless renders)", "required": False, "license": "BSD-3-Clause",
     "hint": "Install Google Chrome, or run: npx playwright install chromium"},

    # Pro NLE & Media Utilities
    {"id": "opencv", "name": "OpenCV (face-anchored framing)", "required": False, "license": "Apache-2.0",
     "hint": "pip install opencv-python-headless (enables eye-line face detection for punch-ins & 9:16 crops)"},
    {"id": "pillow", "name": "Pillow (image & thumbnail tools)", "required": False, "license": "HPND",
     "hint": "pip install Pillow"},
    {"id": "yt-dlp", "name": "yt-dlp (reference media & subtitles)", "required": False, "bin": "yt-dlp",
     "ver": ["--version"], "license": "Unlicense",
     "hint": "macOS: brew install yt-dlp | cross-platform: pip install yt-dlp"},
    {"id": "resolve", "name": "DaVinci Resolve (NLE handoff)", "required": False, "license": "Proprietary (free tier available, external app)",
     "hint": "Download DaVinci Resolve from blackmagicdesign.com to open Vibe Edit FCPXML, OTIO, EDL & .cube LUTs"},
]

TOOL_CATEGORIES: dict[str, str] = {
    "ffmpeg": "core", "ffprobe": "core", "python3": "core", "node": "core",
    "whisper": "audio_speech", "silero-vad": "audio_speech", "deep-filter": "audio_speech", "earshot": "audio_speech",
    "hyperframes": "motion_3d", "remotion": "motion_3d", "threejs": "motion_3d",
    "blender": "motion_3d", "playwright": "motion_3d", "chromium": "motion_3d",
    "opencv": "pro_media", "pillow": "pro_media", "yt-dlp": "pro_media", "resolve": "pro_media",
}

AI_SETUP_PROMPTS: dict[str, str] = {
    "full_stack": (
        "Set up my local AI video editing stack for Vibe Edit. Check `vibe-edit doctor --json` and install the "
        "free tools I'm missing: FFmpeg, Python 3, Whisper, HyperFrames, Remotion, Three.js, Playwright+Chromium, "
        "Blender, OpenCV, and yt-dlp. Connect the Vibe Edit MCP server to my AI client and install Vibe Edit's "
        "editing skills with `vibe-edit install-skills`. Ask before installing any large desktop apps like Blender."
    ),
    "motion_3d": (
        "Set up my local motion graphics and 3D rendering stack for Vibe Edit: HyperFrames CLI, Remotion CLI, "
        "Three.js, Playwright Chromium, and Blender. Verify each tool with `vibe-edit doctor` and scaffold a "
        "starter Three.js seekable scene with `python3 -m engine.setup_tools scaffold threejs --out ./starter-3d`."
    ),
    "mcp_and_skills": (
        "Connect the Vibe Edit local MCP server (`vibe-edit connect-mcp <my-client>`) and install all Vibe Edit "
        "editing skills (`vibe-edit install-skills <my-client>`), then call `vibe_status` to verify the tools work."
    ),
}


def check_tool(t: dict[str, Any]) -> dict[str, Any]:
    path: str | None = None
    version: str | None = None
    tid = t["id"]
    if tid == "whisper":
        path, version = _whisper()
    elif tid == "chromium":
        path = _chromium()
        version = "found" if path else None
    elif tid == "python3":
        path, version = sys.executable, f"Python {platform.python_version()}"
    elif tid == "blender":
        path, version = _blender()
    elif tid == "resolve":
        path, version = _resolve()
    elif tid == "threejs":
        path, version = _node_pkg("three")
    elif tid == "playwright":
        path, version = _node_pkg("playwright")
        if not path:
            path, version = _node_pkg("playwright-core")
    elif tid == "silero-vad":
        path = _module("silero_vad")
        version = "installed" if path else None
    elif tid == "opencv":
        path = _module("cv2")
        version = "installed" if path else None
    elif tid == "pillow":
        path = _module("PIL")
        version = "installed" if path else None
    else:
        path = shutil.which(t["bin"])
        if path:
            version = _version([path, *t["ver"]])
    return {"id": tid, "name": t["name"], "installed": bool(path), "version": version, "path": path,
            "required": t["required"], "installHint": t["hint"], "license": t["license"]}


def check_all() -> list[dict[str, Any]]:
    return [check_tool(t) for t in TOOLS]


def install_plan(tool_id: str) -> list[list[str]]:
    """Fixed, non-sudo commands only. Empty list means manual install (see the hint)."""
    mac, win = sys.platform == "darwin", sys.platform.startswith("win")
    brew, winget, npm = shutil.which("brew"), shutil.which("winget"), shutil.which("npm")
    npx = shutil.which("npx") or "npx"
    py = [sys.executable, "-m", "pip", "install", "--upgrade"]
    plans: dict[str, list[list[str]]] = {
        "ffmpeg": [[brew, "install", "ffmpeg"]] if mac and brew else
                  [[winget, "install", "-e", "--id", "Gyan.FFmpeg"]] if win and winget else [],
        "node": [[brew, "install", "node"]] if mac and brew else
                [[winget, "install", "-e", "--id", "OpenJS.NodeJS.LTS"]] if win and winget else [],
        "whisper": [py + ["mlx-whisper"]] if mac and platform.machine() == "arm64" else [py + ["faster-whisper"]],
        "silero-vad": [py + ["silero-vad", "soundfile"]],
        "hyperframes": [[npm, "install", "-g", "hyperframes"]] if npm else [],
        "remotion": [[npm, "install", "-g", "@remotion/cli"]] if npm else [],
        "threejs": [[npm, "install", "-g", "three"]] if npm else [],
        "playwright": [[npm, "install", "-g", "playwright"], [npx, "--yes", "playwright", "install", "chromium"]] if npm else [],
        "chromium": [[npx, "--yes", "playwright", "install", "chromium"]] if npm else [],
        "blender": [[brew, "install", "--cask", "blender"]] if mac and brew else
                   [[winget, "install", "-e", "--id", "BlenderFoundation.Blender"]] if win and winget else [],
        "opencv": [py + ["opencv-python-headless"]],
        "pillow": [py + ["Pillow"]],
        "yt-dlp": [[brew, "install", "yt-dlp"]] if mac and brew else [py + ["yt-dlp"]],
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


def scaffold_starter(template: str, out_dir: Path) -> dict[str, Any]:
    """Generate a ready-to-render starter template for Three.js, HTML seekable graphic, Blender 3D, HyperFrames, or Remotion."""
    out_dir.mkdir(parents=True, exist_ok=True)
    files: list[str] = []
    if template == "html":
        f = out_dir / "index.html"
        f.write_text(
            "<!doctype html>\n<html><head><meta charset='utf-8'><style>\n"
            "html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent;font-family:system-ui,sans-serif}\n"
            ".card{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%) scale(0.9);opacity:0;"
            "padding:36px 56px;border-radius:20px;background:rgba(14,17,22,0.92);border:2px solid #72DFA5;"
            "color:#F4F1EA;text-align:center;box-shadow:0 24px 64px rgba(0,0,0,0.45)}\n"
            "h1{margin:0;font-size:72px;color:#72DFA5}p{margin:12px 0 0;font-size:28px;color:#C8D0D8}\n"
            "</style></head><body>\n"
            "<div class='card' id='card'><h1>Vibe Edit</h1><p>Deterministic HTML alpha overlay</p></div>\n"
            "<script>\n"
            "const card = document.getElementById('card');\n"
            "window.vibeSeek = (t) => {\n"
            "  const enter = Math.min(1, Math.max(0, t / 0.35));\n"
            "  const ease = 1 - Math.pow(1 - enter, 3);\n"
            "  card.style.opacity = ease.toFixed(4);\n"
            "  card.style.transform = `translate(-50%, ${(-50 + (1 - ease) * 18).toFixed(2)}%) scale(${(0.92 + 0.08 * ease).toFixed(4)})`;\n"
            "};\n"
            "window.vibeSeek(0);\n"
            "</script></body></html>\n"
        )
        files.append(str(f))
        cmd = f"vibe-edit render-html {f} --duration 3.0 --fps 30 --out {out_dir / 'plate.mov'}"
    elif template == "threejs":
        f = out_dir / "scene.html"
        f.write_text(
            "<!doctype html>\n<html><head><meta charset='utf-8'><style>\n"
            "html,body,canvas{margin:0;width:100%;height:100%;overflow:hidden;background:transparent}\n"
            "</style></head><body>\n"
            "<script type='module'>\n"
            "import * as THREE from 'https://unpkg.com/three@0.170.0/build/three.module.js';\n"
            "const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });\n"
            "renderer.setSize(window.innerWidth, window.innerHeight);\n"
            "document.body.appendChild(renderer.domElement);\n"
            "const scene = new THREE.Scene();\n"
            "const camera = new THREE.PerspectiveCamera(42, window.innerWidth / window.innerHeight, 0.1, 100);\n"
            "camera.position.set(0, 0.4, 4.2);\n"
            "scene.add(new THREE.AmbientLight(0xffffff, 0.7));\n"
            "const key = new THREE.DirectionalLight(0x72dfa5, 2.2); key.position.set(3, 5, 4); scene.add(key);\n"
            "const mesh = new THREE.Mesh(\n"
            "  new THREE.IcosahedronGeometry(1.1, 1),\n"
            "  new THREE.MeshStandardMaterial({ color: 0x0f583d, metalness: 0.45, roughness: 0.25 })\n"
            ");\n"
            "scene.add(mesh);\n"
            "window.vibeSeek = (sec) => {\n"
            "  mesh.rotation.y = sec * 1.4;\n"
            "  mesh.rotation.x = Math.sin(sec * 1.1) * 0.4;\n"
            "  renderer.render(scene, camera);\n"
            "};\n"
            "window.vibeSeek(0);\n"
            "</script></body></html>\n"
        )
        files.append(str(f))
        cmd = f"vibe-edit render-html {f} --duration 3.0 --fps 30 --out {out_dir / 'threejs-plate.mov'}"
    elif template == "blender":
        f = out_dir / "scene.py"
        f.write_text(
            '"""Headless Blender 3D starter scene for Vibe Edit (`vibe-edit render-blender --script scene.py`)."""\n'
            "import math, bpy\n"
            "bpy.ops.wm.read_factory_settings(use_empty=True)\n"
            "scene = bpy.context.scene\n"
            "scene.render.engine = 'BLENDER_EEVEE_NEXT' if 'BLENDER_EEVEE_NEXT' in {i.identifier for i in scene.render.bl_rna.properties['engine'].enum_items} else 'CYCLES'\n"
            "scene.render.resolution_x, scene.render.resolution_y = 1920, 1080\n"
            "scene.render.film_transparent = True\n"
            "scene.render.image_settings.color_mode = 'RGBA'\n"
            "bpy.ops.mesh.primitive_cube_add(size=1.8, location=(0, 0, 0))\n"
            "cube = bpy.context.active_object\n"
            "mat = bpy.data.materials.new('VibeGreen')\n"
            "mat.use_nodes = True\n"
            "bsdf = mat.node_tree.nodes.get('Principled BSDF')\n"
            "if bsdf:\n"
            "    bsdf.inputs['Base Color'].default_value = (0.059, 0.345, 0.239, 1.0)\n"
            "    bsdf.inputs['Metallic'].default_value = 0.5\n"
            "    bsdf.inputs['Roughness'].default_value = 0.25\n"
            "cube.data.materials.append(mat)\n"
            "for frame in (1, 90):\n"
            "    cube.rotation_euler = (0.4, 0.0, (frame - 1) / 89.0 * math.pi * 2.0)\n"
            "    cube.keyframe_insert('rotation_euler', frame=frame)\n"
            "bpy.ops.object.light_add(type='AREA', location=(4, -4, 5))\n"
            "bpy.context.active_object.data.energy = 800\n"
            "bpy.ops.object.camera_add(location=(0, -5.5, 1.8), rotation=(math.radians(74), 0, 0))\n"
            "scene.camera = bpy.context.active_object\n"
        )
        files.append(str(f))
        cmd = f"vibe-edit render-blender --script {f} --end-frame 90 --fps 30 --alpha --out {out_dir / 'blender-plate.mov'}"
    elif template == "hyperframes":
        f = out_dir / "index.html"
        f.write_text(
            "<!doctype html>\n<html><head><meta charset='utf-8'><style>\n"
            "body{margin:0;width:1920px;height:1080px;display:grid;place-items:center;background:#0E1116;color:#72DFA5;font-family:system-ui}\n"
            "</style></head><body><div data-composition-id='main' data-start='0' data-duration='3'><h1>Vibe Edit + HyperFrames</h1></div></body></html>\n"
        )
        files.append(str(f))
        cmd = f"hyperframes render {out_dir} -o {out_dir / 'hyperframes.mp4'}"
    elif template == "remotion":
        pkg = out_dir / "README.md"
        pkg.write_text(
            "# Remotion Starter for Vibe Edit\n\n"
            "Run `npx create-video@latest` in this folder, then render any composition into Vibe Edit:\n\n"
            "```bash\n"
            "npx remotion render src/index.ts MainComp out/graphic.mov --codec=prores --prores-profile=4444 --pixel-format=yuva444p10le\n"
            "```\n"
        )
        files.append(str(pkg))
        cmd = f"cd {out_dir} && npx create-video@latest"
    else:
        return {"ok": False, "message": f"unknown template {template!r}; use html, threejs, blender, hyperframes, or remotion"}
    return {"ok": True, "template": template, "outDir": str(out_dir), "files": files, "nextCommand": cmd}


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    ck = sub.add_parser("check")
    ck.add_argument("--grouped", action="store_true")
    i = sub.add_parser("install")
    i.add_argument("tool")
    i.add_argument("--dry-run", action="store_true")
    sc = sub.add_parser("scaffold")
    sc.add_argument("template", choices=["html", "threejs", "blender", "hyperframes", "remotion"])
    sc.add_argument("--out", required=True)
    args = ap.parse_args()
    if args.cmd == "check":
        payload: dict[str, Any] = {"tools": check_all()}
        if args.grouped:
            payload["categories"] = TOOL_CATEGORIES
            payload["aiPrompts"] = AI_SETUP_PROMPTS
        emit(payload)
    elif args.cmd == "scaffold":
        res = scaffold_starter(args.template, Path(args.out))
        emit(res)
        if not res["ok"]:
            sys.exit(2)
    else:
        result = install(args.tool, args.dry_run)
        emit(result)
        if not result["ok"]:
            sys.exit(2)


if __name__ == "__main__":
    main()
