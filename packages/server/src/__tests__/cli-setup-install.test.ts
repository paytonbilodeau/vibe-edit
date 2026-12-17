import assert from "node:assert/strict";
import { test } from "node:test";
// The command table loads first, as it does in the CLI, so the two modules that import each other resolve.
import "../cli-ext.js";
import { installLines } from "../cli-setup.js";
import type { InstallResult } from "../wf-setup.js";

/** `vibe-edit setup <tool>` prints each plan note in a dry run, so a change to a Python the user set shows first. */

test("a dry run prints the commands, the plan notes and the confirm command", () => {
  const res: InstallResult = {
    ok: true, toolId: "opencv", dryRun: true, message: "Dry run. Nothing was installed.",
    commandLines: ["/py/bin/python3 -m pip uninstall -y opencv-contrib-python",
      "/py/bin/python3 -m pip install --upgrade 'opencv-contrib-python<5'"],
    notes: ["/py/bin/python3 is the Python set in VIBE_EDIT_PYTHON, which Vibe Edit does not manage.",
      "Installs into the Python set in VIBE_EDIT_PYTHON."],
  };
  const lines = installLines(res, "opencv", "auto", false);
  assert.deepEqual(lines, [
    "Dry run. These commands would run:",
    "  /py/bin/python3 -m pip uninstall -y opencv-contrib-python",
    "  /py/bin/python3 -m pip install --upgrade 'opencv-contrib-python<5'",
    "Note: /py/bin/python3 is the Python set in VIBE_EDIT_PYTHON, which Vibe Edit does not manage.",
    "Note: Installs into the Python set in VIBE_EDIT_PYTHON.",
    "Run them with: vibe-edit setup opencv --confirm",
  ]);
});

test("a confirmed run prints its message and keeps the method and rebuild flags in a dry run", () => {
  const done: InstallResult = { ok: true, toolId: "opencv", dryRun: false, message: "Installed and verified." };
  assert.deepEqual(installLines(done, "opencv", "auto", false), ["Installed and verified."]);
  const dry: InstallResult = { ok: true, toolId: "ffmpeg", dryRun: true, message: "", commandLines: ["brew install ffmpeg"] };
  assert.equal(installLines(dry, "ffmpeg", "package_manager", true).at(-1),
    "Run them with: vibe-edit setup ffmpeg --confirm --method package_manager --rebuild");
});

test("a dry run for a tool that already works prints that nothing would run", () => {
  const res: InstallResult = {
    ok: true, toolId: "opencv", dryRun: true, skipped: true, commandLines: [],
    message: "OpenCV is already installed (4.10.0.84). Nothing would run.",
  };
  assert.deepEqual(installLines(res, "opencv", "auto", false), ["OpenCV is already installed (4.10.0.84). Nothing would run."]);
});
