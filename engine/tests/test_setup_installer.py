"""Exercise installer failure and retry without modifying the host or reaching the network."""

import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


@unittest.skipUnless(os.name == "posix" and shutil.which("node"), "needs sh and Node")
class InstallerTest(unittest.TestCase):
    def test_update_failure_preserves_previous_command_and_retry_reuses_build(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tools = root / "tools"
            tools.mkdir()
            for name, exe in (("python3", sys.executable), ("node", shutil.which("node"))):
                (tools / name).symlink_to(exe)

            def script(name, body):
                file = tools / name
                file.write_text("#!/bin/sh\nset -eu\n" + body)
                file.chmod(0o755)

            script("uname", "echo Darwin")
            script("git", """
case "$1" in
  ls-remote) echo "$REVISION refs/heads/main" ;;
  clone) for dir do :; done
         echo '{"version":"1.0.0"}' > "$dir/package.json" ;;
  -C) echo "$REVISION" ;;
  *) exit 2 ;;
esac
""")
            script("npm", """
[ -z "$FAIL" ] || exit 4
if [ "$1" = run ]; then
  mkdir -p packages/server/dist
  cat > packages/server/dist/cli.js <<'JS'
const fs = require("node:fs");
if (process.argv[2] === "--version") console.log("1.0.0");
else {
  const path = process.env.HOME + "/launcher";
  if (!process.argv.includes("--dry-run")) fs.writeFileSync(path, "#!/bin/sh\\necho 1.0.0\\n", { mode: 0o755 });
  console.log(JSON.stringify({ path }));
}
JS
fi
""")
            source = root / "test source"
            command = root / "bin" / "vibe-edit"
            installer = Path(__file__).resolve().parents[2] / "scripts" / "install.sh"

            def run(revision, fail):
                return subprocess.run(["/bin/sh", str(installer)], env={
                    "PATH": f"{tools}:/usr/bin:/bin", "HOME": tmp, "VIBE_EDIT_DIR": str(source),
                    "VIBE_EDIT_BIN_DIR": str(command.parent), "REVISION": revision * 40, "FAIL": fail,
                }, capture_output=True, text=True, timeout=30)

            first = run("a", "")
            self.assertEqual(first.returncode, 0, first.stderr)
            previous = command.read_bytes()
            self.assertEqual(run("a", "no rebuild").returncode, 0)
            self.assertNotEqual(run("b", "failed install").returncode, 0)
            self.assertEqual(command.read_bytes(), previous)
            self.assertEqual(subprocess.check_output([command, "--version"], text=True).strip(), "1.0.0")
            self.assertEqual([p.name for p in (source / "builds").iterdir()], ["a" * 40])
