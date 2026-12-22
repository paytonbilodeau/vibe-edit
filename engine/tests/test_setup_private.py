"""Private setup and optional CLI checks. All installers, renderers and network calls are synthetic."""

from __future__ import annotations

import io
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from engine import motion_render, setup_tools as st, sources
from engine.common import EngineError
from engine.tests.test_setup import FakeSystem, mac_system, mac_with

STEP_OK = {"code": 0, "tail": [], "prompt": False, "timedOut": False}


class PrivateSetupTest(unittest.TestCase):
    def test_doctor_does_not_save_a_pin_or_launch_a_gui(self):
        sx = FakeSystem("linux", bins={name: "/bin/" + name for name in
                                       ("chromium", "blender", "node", "remotion", "hyperframes")})
        with patch.object(st, "System", return_value=sx), patch.object(st, "ensure_pinned") as pin, \
                patch.object(st, "emit") as emit, patch.object(st, "install_cancel_handlers"), \
                patch.object(sys, "argv", ["setup_tools", "check"]):
            st.main()
        pin.assert_not_called()
        self.assertIn("summary", emit.call_args.args[0])
        self.assertTrue(all(cmd[0] == "/bin/node" for cmd in sx.calls), sx.calls)

    def test_override_cannot_be_cleared_or_modified(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            cfg = root / "pyvenv.cfg"
            cfg.write_text("include-system-site-packages = false\nprompt = 'other'\n")
            sx = st.System({"VIBE_EDIT_PYTHON_ENV": folder, "PATH": ""})
            sx.fresh = lambda: sx
            sx._dists = {}
            runner = Mock()
            for tid in ("python-env", "pillow", "opencv", "yt-dlp"):
                with self.subTest(tool=tid):
                    res = st.install(tid, sx=sx, rebuild=True, confirm=True, runner=runner)
                    self.assertFalse(res["ok"])
                    self.assertEqual(res["commands"], [])
                    self.assertIn("ownership", res["message"])
            runner.run.assert_not_called()
            self.assertIn("other", cfg.read_text())
            cfg.write_text("include-system-site-packages = false\nprompt = 'vibe-edit'\n")
            self.assertIsNone(st._env_blocker(sx, clear=True))
            cfg.write_text("include-system-site-packages = true\nprompt = 'vibe-edit'\n")
            self.assertIsNotNone(st._env_blocker(sx))

    def test_linked_environment_blocks_package_writes_too(self):
        sx = mac_system()
        sx.links.add(st.python_env_dir(sx))
        self.assertEqual(st.install("pillow", sx=sx)["commands"], [])

    def test_pip_cannot_inherit_an_external_install_destination(self):
        sx = FakeSystem("linux", env={k: "/other" for k in
                        ("PIP_USER", "PIP_TARGET", "PIP_PREFIX", "PIP_CONFIG_FILE", "PIP_PYTHON", "PYTHONPATH")})
        with patch.object(st.subprocess, "Popen", side_effect=FileNotFoundError) as spawn:
            st.StepRunner(sx, lambda _: None).run(["private-python", "-m", "pip", "install", "sample"])
        env = spawn.call_args.kwargs["env"]
        self.assertEqual(env["PIP_REQUIRE_VIRTUALENV"], "1")
        self.assertEqual(env["PIP_CONFIG_FILE"], os.devnull)
        self.assertNotIn("/other", env.values())

    def test_fresh_environment_cannot_borrow_system_speech_or_vision(self):
        sx = mac_with(dists={"mlx-whisper": "0.4", "opencv-python-headless": "4.12"})
        py = st.env_python(sx, st.python_env_dir(sx))
        sx.outputs[(py, "-c", st.FACE_PROBE)] = (0, '{"ok": true}')
        sx.outputs[(py, "-c")] = (0, "3.12.4")
        dry = st.install("recommended", sx=sx)
        calls = []

        def run(cmd):
            calls.append(cmd)
            if "venv" in cmd:
                sx.files.add(py)
                sx.env_dist_map[py] = {}
            else:
                self.assertEqual(cmd[0], py)
                sx.env_dist_map[py][cmd[-1].split("<")[0]] = "1.0"
            return STEP_OK

        with patch.object(st, "log"), patch.object(st, "progress"):
            result = st.install("recommended", confirm=True, sx=sx, runner=Mock(run=run))
        self.assertTrue(result["ok"], result)
        self.assertEqual(calls, dry["commands"])
        self.assertIn("mlx-whisper", sx.env_dist_map[py])
        self.assertIn("opencv-python-headless", sx.env_dist_map[py])
        self.assertIn([py, "-c", st.FACE_PROBE], sx.calls)
        self.assertEqual(st.install("recommended", sx=sx)["commands"], [])
        self.assertTrue(st.install("python-env", sx=sx)["skipped"])

    def test_known_pyav_breakage_is_repaired_on_rerun(self):
        sx = mac_with(arch="x86_64", dists={"faster-whisper": "1.2.1", "av": "19.1.0",
                                              "opencv-python-headless": "4.12"})
        sx.python_prefix = st.python_env_dir(sx)
        sx.python_exe = st.env_python(sx, sx.python_prefix)
        sx.outputs[(sx.python_exe, "-c", st.FACE_PROBE)] = (0, '{"ok": true}')
        report = st.check_report(sx)
        self.assertFalse(report["summary"]["speechReady"])
        self.assertIn("PyAV 19.1.0", report["summary"]["nextFix"]["message"])
        dry = st.install("recommended", sx=sx)
        self.assertEqual(dry["commands"], [[sx.python_exe, "-m", "pip", "install", "--upgrade",
                                            "av<19", "faster-whisper"]])
        sx._dists["av"] = "18.0.0"
        self.assertTrue(st.check_report(sx)["summary"]["speechReady"])
        self.assertEqual(st.install("recommended", sx=sx)["commands"], [])
        sx._dists.update({"av": "19.1.0", "faster-whisper": "1.3.0"})
        self.assertEqual(st.verify_tool("faster-whisper", sx)["status"], "ok")

    def test_admin_command_is_never_run_even_with_cached_authority(self):
        sx = FakeSystem("linux", bins={"apt-get": "/bin/apt-get"}, outputs={("sudo", "-n", "true"): (0, "")})
        runner = Mock()
        with patch.object(st, "log"), patch.object(st, "progress"):
            res = st.install("ffmpeg", sx=sx, method="package_manager", confirm=True, runner=runner)
        self.assertTrue(res["needsUser"])
        runner.run.assert_not_called()

    def test_selection_wins_over_a_working_default_backend(self):
        sx = mac_system(env={"VIBE_EDIT_TRANSCRIBER": "faster-whisper"})
        sx.python_prefix = st.python_env_dir(sx)
        self.assertEqual(st.install("recommended", sx=sx)["tools"][0]["toolId"], "faster-whisper")
        self.assertEqual(st.resolve_tool_id(sx, "whisper"), "faster-whisper")
        for choice in ("command", "whisper-cli", "acoustic", "none", "off"):
            sx.env["VIBE_EDIT_TRANSCRIBER"] = choice
            self.assertFalse(set(st.recommended_ids(sx)) & set(st.TRANSCRIBERS))


class OptionalToolTest(unittest.TestCase):
    def test_foreign_npm_project_is_left_alone(self):
        sx = mac_system(env={"VIBE_EDIT_NODE_TOOLS": "/foreign"}, dirs={"/foreign": ["package.json", "src"]})
        res = st.install("remotion", sx=sx)
        self.assertEqual(res["commands"], [])
        self.assertIn("existing project", res["message"])
        self.assertEqual(st.install("pillow", method="npm", sx=sx)["commands"], [])
        sx.dirs["/foreign"] = ["package.json"]
        sx.read_text = lambda _: '{"dependencies":{"unrelated":"1.0"}}'
        self.assertEqual(st.install("remotion", sx=sx)["commands"], [])
        sx.read_text = lambda _: '{"dependencies":{"@remotion/cli":"4.0.551","remotion":"4.0.551"}}'
        self.assertTrue(st.install("remotion", sx=sx)["commands"])
        with tempfile.TemporaryDirectory() as folder:
            package = Path(folder, "package.json")
            package.write_text('{"name":"existing-project"}')
            self.assertFalse(st.scaffold_starter("remotion", Path(folder), sx)["ok"])
            self.assertIn("existing-project", package.read_text())

    def test_private_npm_and_yt_dlp_paths_work_on_all_platforms(self):
        for platform in ("linux", "windows", "macos"):
            sx = FakeSystem(platform, bins={"node": "node", "npm": "npm", "brew": "brew", "winget": "winget"},
                            outputs={("node", "--version"): (0, "v22.19.0")})
            for tool in ("hyperframes", "remotion"):
                with self.subTest(platform=platform, tool=tool):
                    plan = st.install(tool, sx=sx)
                    cmd, = plan["commands"]
                    self.assertEqual(cmd[:4], ["npm", "install", "--prefix", st.node_tools_dir(sx)])
                    self.assertIn("--no-global", cmd)
                    self.assertIn("--ignore-scripts", cmd)
                    self.assertNotIn("-g", cmd)
                    self.assertNotIn(tool, st.recommended_ids(sx))
                    exe = sx.join(st.node_tools_dir(sx), "node_modules", ".bin",
                                  tool + (".cmd" if platform == "windows" else ""))
                    sx.files.add(exe)
                    self.assertEqual(st.verify_tool(tool, sx)["path"], exe)
                    self.assertTrue(st.install(tool, sx=sx)["skipped"])
            sx._dists["yt-dlp"] = "2026.1.1"  # No executable yet.
            plan = st.install("yt-dlp", sx=sx)
            py = st.env_python(sx, st.python_env_dir(sx))
            self.assertEqual(plan["commands"][-1], [py, "-m", "pip", "install", "--upgrade", "yt-dlp[default]"])
            exe = sx.join(sx.dirname(py), "yt-dlp.exe" if platform == "windows" else "yt-dlp")
            sx.files.add(exe)
            sx.outputs[(exe, "--ignore-config", "--no-plugin-dirs", "--version")] = (0, "2026.1.1")
            self.assertTrue(st.install("yt-dlp", sx=sx)["skipped"])
            sx.env["VIBE_YTDLP"] = "/missing"
            self.assertIsNone(st.ytdlp_bin(sx))
            self.assertEqual(st.install("yt-dlp", sx=sx)["commands"], [])

    def test_ytdlp_import_disables_personal_config_and_plugins(self):
        proc = Mock(stdout=io.StringIO(), wait=Mock(return_value=0))
        with tempfile.TemporaryDirectory() as folder, patch.object(sources, "ytdlp_bin", return_value="yt-dlp"), \
                patch.object(sources.shutil, "which", return_value="node"), \
                patch.object(sources.subprocess, "Popen", return_value=proc) as spawn:
            sources._ytdlp_run(["https://youtu.be/example"], Path(folder), Mock())
        cmd = spawn.call_args.args[0]
        self.assertEqual(cmd[:3], ["yt-dlp", "--ignore-config", "--no-plugin-dirs"])
        self.assertEqual(cmd[-3:-1], ["--js-runtimes", "node"])
        self.assertNotIn("cookies", " ".join(cmd))

    def test_renderers_use_private_clis_without_npx(self):
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, {"VIBE_EDIT_NODE_TOOLS": folder}):
            base = Path(folder)
            bins = base / "node_modules" / ".bin"
            bins.mkdir(parents=True)
            for tool in ("hyperframes", "remotion"):
                exe = bins / (tool + (".cmd" if os.name == "nt" else ""))
                exe.touch()
                scene = {"id": "card", "project": "scene", "entry": "index.ts", "composition": "Plate"}
                with patch.object(motion_render, "run", return_value=Mock(returncode=0, stderr="")) as run, \
                        patch.object(motion_render, "log"), patch.object(st, "FFMPEG", str(base / "ffmpeg")):
                    motion_render.external_render(scene, tool, base, 30)
                    self.assertEqual(run.call_args.args[0][0], str(exe))
                    env = run.call_args.kwargs["env"]
                    self.assertEqual(env["DO_NOT_TRACK"], "1")
                    self.assertEqual(env["PATH"].split(os.pathsep)[0], str(base))

    def test_remotion_starter_uses_only_its_project_install(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(st, "_stream_cmd") as stream, \
                patch.object(st, "verify_plate", return_value={"ok": True}):
            root = Path(folder)
            sx = mac_system()
            st.scaffold_starter("remotion", root, sx)
            st.render_starter(root, sx=sx)
            install, render = (call.args[0] for call in stream.call_args_list)
            self.assertEqual(install[:4], [sx.which("npm"), "install", "--prefix", folder])
            self.assertIn("--ignore-scripts", install)
            self.assertEqual(render[:3], [sx.which("node"), str(root / "node_modules/@remotion/cli/remotion-cli.js"),
                                          "render"])

    def test_starter_does_not_fetch_an_unrequested_cli(self):
        sx = mac_system()
        sx.outputs[(sx.which("node"), "--version")] = (0, "v22.19.0")
        sx.bins["npx"] = "/bin/npx"
        with tempfile.TemporaryDirectory() as folder, patch.object(st, "_stream_cmd") as stream:
            sx.env["VIBE_EDIT_NODE_TOOLS"] = str(Path(folder, "tools"))
            root = Path(folder, "starter")
            st.scaffold_starter("hyperframes", root, sx)
            self.assertNotIn("https://", (root / "index.html").read_text())
            with self.assertRaisesRegex(EngineError, "setup hyperframes"):
                st.render_starter(root, sx=sx)
            stream.assert_not_called()
            gsap = Path(folder, "tools/node_modules/gsap/dist/gsap.min.js")
            gsap.parent.mkdir(parents=True)
            gsap.write_text("// local fixture")
            sx.bins["hyperframes"] = "/bin/hyperframes"
            with patch.object(st, "verify_plate", return_value={"ok": True}):
                st.render_starter(root, sx=sx)
            self.assertEqual(stream.call_args.args[0][:2], ["/bin/hyperframes", "render"])
            self.assertEqual((root / "gsap.min.js").read_text(), gsap.read_text())
