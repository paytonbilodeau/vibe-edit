"""Reject accidental local additions before assembling a public runtime."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from scripts import pack_runtime


class ReleaseInventoryTests(unittest.TestCase):
    def test_unexpected_inputs_are_rejected_without_echoing_a_private_name(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(pack_runtime, "ROOT", Path(tmp)):
            root = Path(tmp)
            (root / "scripts").mkdir()
            member = root / "normal.js"
            member.write_text("ok")
            items = {"engine/main.py": member, "node_modules/pkg/a.js": member}
            (root / "scripts/release-files.json").write_text(json.dumps(pack_runtime.inventory(items)))
            pack_runtime.verify_inventory(items)
            for extra in ["library/.local/recording.mp4", "library/unreleased.wav", "skills/vibe-edit-personal/SKILL.md",
                          "packages/server/dist/stale.js", "node_modules/@vibe-edit/server/dist/old.js"]:
                with self.assertRaisesRegex(ValueError, "Unexpected runtime inventory") as caught:
                    pack_runtime.verify_inventory({**items, extra: member})
                self.assertNotIn(extra, str(caught.exception))
            with self.assertRaisesRegex(ValueError, "missing"):
                pack_runtime.verify_inventory({"node_modules/pkg/a.js": member})
            member.write_text("different")
            with self.assertRaisesRegex(ValueError, "Dependency files differ"):
                pack_runtime.verify_inventory(items)
