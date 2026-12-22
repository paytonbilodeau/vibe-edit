"""Run the POSIX installer and bootstrap offline with a miniature, test-pinned release."""

import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from scripts import pack_runtime


SCRIPTS = Path(__file__).resolve().parents[2] / "scripts"

# Stand in for the built CLI and the sample edit. The launcher actually runs the
# installed CLI, so checking its version also verifies the previous release survived.
CLI = r"""
const fs = require("node:fs");
const path = process.env.HOME + "/launcher";
const command = process.argv[2];
if (command === "--version") console.log(require("../../../package.json").version);
else if (command === "launcher") {
  if (!process.argv.includes("--dry-run")) {
    fs.writeFileSync(path, '#!/bin/sh\n# Vibe Edit launcher.\nexec node "' + __filename + '" "$@"\n', {mode: 0o755});
  }
  console.log(JSON.stringify({path}));
} else if (command === "setup" && process.argv.includes("--basic")) {
  const ok = !process.env.FAIL_SAMPLE;
  console.log(JSON.stringify({ok, basicVerified: ok}));
  if (!ok) process.exitCode = 1;
} else throw Error("Unexpected command " + command);
"""


@unittest.skipUnless(os.name == "posix" and shutil.which("node"), "needs sh and Node")
class InstallerTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name).resolve() / "test home"
        self.tools = self.home / "tools"
        self.tools.mkdir(parents=True)
        self.root = self.home / "install dir"
        self.command = self.home / ".local/bin/vibe-edit"
        self.launcher = self.home / "launcher"
        self.installer = self.home / "install.sh"
        self.archive = self.home / "runtime.tgz"
        self.requests = self.home / "requests"
        self.env = {
            "PATH": str(self.tools), "HOME": str(self.home), "TMPDIR": str(self.home),
            "XDG_CONFIG_HOME": str(self.home / ".config"), "XDG_DATA_HOME": str(self.home / ".local/share"),
            "XDG_CACHE_HOME": str(self.home / ".cache"),
            "VIBE_EDIT_DIR": str(self.root), "VIBE_EDIT_HOME": str(self.home / "library"),
            "VIBE_EDIT_ARCHIVE": str(self.archive), "REAL_NODE": shutil.which("node"),
        }

        # No system PATH fallback. Bootstrap prepends the directory of process.execPath,
        # so make the real Node process report its test wrapper as its executable too.
        for name in ("mkdir", "mktemp", "rm", "cp", "tar", "gzip", "sha256sum", "shasum", "openssl"):
            if exe := shutil.which(name):
                (self.tools / name).symlink_to(exe)
        (self.home / "isolate.cjs").write_text('process.execPath = process.env.HOME + "/tools/node";')
        self.script("node", 'exec "$REAL_NODE" --require "$HOME/isolate.cjs" "$@"')
        for name in ("python3", "ffmpeg", "ffprobe"):
            self.script(name, "exit 0")
        self.script("uname", 'case "$1" in -s) echo Linux;; -m) echo x86_64;; esac')
        self.script("curl", r"""
printf '%s\n' "$@" >> "$HOME/requests"
echo 'curl: (22) The requested URL returned error: 404' >&2
exit 22
""")
        self.pin("1.0.0")

    def script(self, name, body):
        file = self.tools / name
        file.write_text("#!/bin/sh\nset -eu\n" + body + "\n")
        file.chmod(0o755)

    def pin(self, version):
        (self.home / "package.json").write_text(json.dumps({"version": version}))
        (self.home / "cli.js").write_text(CLI)
        (self.home / "prerequisites.json").write_text("{}")
        (self.home / "paths.js").write_text("exports.resolvePaths = x => x;")
        (self.home / "cli-update.js").write_text("exports.activateInstall = async (p, fn) => fn();")
        files = {
            "packages/server/dist/paths.js": self.home / "paths.js",
            "packages/server/dist/cli-update.js": self.home / "cli-update.js",
            "package.json": self.home / "package.json",
            "scripts/bootstrap.mjs": SCRIPTS / "bootstrap.mjs",
            "scripts/prerequisites.json": self.home / "prerequisites.json",
            "packages/server/dist/cli.js": self.home / "cli.js",
        }
        with patch.object(pack_runtime, "files", return_value=files):
            digest = pack_runtime.write_archive(self.archive)
        script = (SCRIPTS / "install.sh").read_text()
        for key, value in (("RELEASE", "v" + version), ("ARCHIVE_SHA256", digest)):
            script, count = re.subn(rf'^{key}="[^"]*"$', f'{key}="{value}"', script, flags=re.M)
            self.assertEqual(count, 1)
        self.installer.write_text(script)
        self.release = self.root / "releases" / digest

    def install(self, *, success=True, **env):
        result = subprocess.run(["/bin/sh", self.installer, "--basic", "--client", "cli"],
                                cwd=self.home, env={**self.env, **env}, timeout=30, capture_output=True, text=True)
        self.assertEqual(result.returncode == 0, success, result)
        self.assertEqual(list(self.root.glob(".install.*")), [])
        if success:
            self.assertTrue(json.loads(result.stdout)["ok"], result)
        return result

    def version(self, command):
        return subprocess.check_output([command, "--version"], cwd=self.home, env=self.env, timeout=10, text=True).strip()

    def test_retry_reuses_verified_release_and_failed_update_keeps_working_command(self):
        self.install()
        self.assertEqual(self.version(self.command), "1.0.0")
        original = self.release
        inode = original.stat().st_ino
        self.install()
        self.assertEqual(list(original.parent.iterdir()), [original])
        self.assertEqual(original.stat().st_ino, inode)

        self.pin("2.0.0")
        failed = self.install(success=False, FAIL_SAMPLE="1")
        self.assertFalse(json.loads(failed.stdout)["basic"]["basicVerified"])
        self.assertEqual(self.version(self.command), "1.0.0")
        self.install()
        self.assertEqual(self.version(self.command), "2.0.0")
        self.assertTrue(original.is_dir())
        self.assertFalse(self.requests.exists())

    def test_repair_preserves_customized_release_and_reuses_verified_copy(self):
        self.install()
        extra = self.release / "local_note.txt"
        extra.write_text("keep this")
        self.install()
        copies = set(self.release.parent.iterdir()) - {self.release}
        self.assertEqual(len(copies), 1)
        repaired = copies.pop()
        self.assertFalse((repaired / extra.name).exists())
        self.assertIn(str(repaired), self.launcher.read_text())
        self.install()
        self.assertEqual(set(self.release.parent.iterdir()), {self.release, repaired})
        self.assertEqual(extra.read_text(), "keep this")
        self.assertIn(str(repaired), self.launcher.read_text())
        self.assertEqual(self.version(self.command), "1.0.0")

    def test_unrelated_command_is_kept_and_new_launcher_works(self):
        self.command.parent.mkdir(parents=True)
        self.command.write_text("#!/bin/sh\necho unrelated\n")
        self.command.chmod(0o755)
        self.install()
        self.assertEqual(self.version(self.command), "unrelated")
        self.assertEqual(self.version(self.launcher), "1.0.0")

    def test_unrelated_launcher_blocks_install(self):
        self.launcher.write_text("keep this")
        failed = self.install(success=False)
        self.assertIn("unrelated", failed.stderr)
        self.assertEqual(self.launcher.read_text(), "keep this")
        self.assertFalse(self.command.exists())

    def test_download_error_and_bad_checksum_keep_previous_release(self):
        self.install()
        self.pin("2.0.0")
        failed = self.install(success=False, VIBE_EDIT_ARCHIVE="")
        self.assertIn("Could not download", failed.stderr)
        request = self.requests.read_text().splitlines()
        self.assertIn("--fail", request)
        self.assertEqual(request[request.index("--proto") + 1], "=https")
        self.assertEqual(request[request.index("--proto-redir") + 1], "=https")
        self.assertTrue(request[-1].startswith("https://github.com/"))
        self.assertTrue(request[-1].endswith("/v2.0.0/vibe-edit-runtime.tar.gz"))
        self.assertEqual(self.version(self.command), "1.0.0")

        self.archive.write_bytes(self.archive.read_bytes() + b"changed")
        failed = self.install(success=False)
        self.assertIn("Checksum mismatch", failed.stderr)
        self.assertFalse(self.release.exists())
        self.assertEqual(self.version(self.command), "1.0.0")

    def test_missing_node_download_fails_without_running_bootstrap(self):
        (self.tools / "node").rename(self.home / "unavailable")
        failed = self.install(success=False)
        self.assertIn("Could not download", failed.stderr)
        self.assertIn("https://nodejs.org/dist/", self.requests.read_text())
        self.assertFalse(self.release.exists())
        self.assertFalse(self.command.exists())

    def test_missing_python_without_a_private_build_keeps_working_command(self):
        self.install()
        self.pin("2.0.0")
        (self.tools / "python3").rename(self.home / "unavailable")
        failed = self.install(success=False)
        self.assertIn("install python", failed.stderr.lower())
        self.assertEqual(self.version(self.command), "1.0.0")
        self.assertFalse(self.requests.exists())
