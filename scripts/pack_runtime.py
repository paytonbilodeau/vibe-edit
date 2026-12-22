"""Build the portable, AI-only release from a clean npm ci and TypeScript build."""
from __future__ import annotations

import argparse
import gzip
import hashlib
import io
import json
from pathlib import Path
import re
import tarfile

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / "build"
BUNDLE = "vibe-edit-runtime.tar.gz"


def files() -> dict[str, Path]:
    items: dict[str, Path] = {}

    def add(source: str, name: str | None = None):
        path = ROOT / source
        if path.is_symlink() or not path.is_file() or path.resolve() != path:
            raise ValueError(f"Expected a regular file in the build: {source}")
        dest = name or source
        if dest in items or dest.startswith("/") or "\\" in dest or ".." in dest.split("/"):
            raise ValueError(f"Unexpected archive name: {dest}")
        items[dest] = path

    for item in ["package.json", "LICENSE", "NOTICE.md", "AGENTS.md", "README.md",
                 "scripts/bootstrap.mjs", "scripts/prerequisites.json",
                 "assets/field-notes.mp4", "assets/setup-speech.mp4", "skills/retired.json", "skills/README.md"]:
        add(item)
    for pattern in ["engine/*.py", "skills/vibe-edit*/SKILL.md", "library/**/*", "docs/*.md", "docs/vibe-note.schema.json"]:
        for file in ROOT.glob(pattern):
            if file.is_file() and not file.name.startswith("."):
                add(file.relative_to(ROOT).as_posix())
    for package in ["server", "mcp", "shared"]:
        prefix = f"packages/{package}"
        for file in [ROOT / prefix / "package.json", *(ROOT / prefix / "dist").rglob("*")]:
            if not file.is_file() or file.suffix not in {".json", ".js"} or "__tests__" in file.parts:
                continue
            rel = file.relative_to(ROOT / prefix).as_posix()
            # The entry point lives at the same path as in a checkout. All workspace
            # imports also have a real package, including on systems without symlinks.
            if package == "server":
                add(f"{prefix}/{rel}")
            add(f"{prefix}/{rel}", f"node_modules/@vibe-edit/{package}/{rel}")
    lock = json.loads((ROOT / "package-lock.json").read_text(encoding="utf-8"))
    for name, entry in lock["packages"].items():
        if not name.startswith("node_modules/") or entry.get("dev") or entry.get("link"):
            continue
        module = ROOT / name
        if not entry.get("integrity") or json.loads((module / "package.json").read_text(encoding="utf-8"))["version"] != entry["version"]:
            raise ValueError(f"Run npm ci before packaging {name}")
        for file in module.rglob("*"):
            rel = file.relative_to(module)
            if "node_modules" in rel.parts or any(part.startswith(".") for part in rel.parts):
                continue
            if file.is_file() and not file.name.endswith((".map", ".ts", ".mts", ".cts")):
                add(file.relative_to(ROOT).as_posix())
    for required in ["packages/server/dist/cli.js", "node_modules/@vibe-edit/mcp/dist/index.js",
                     "skills/vibe-edit/SKILL.md", "engine/cut_engine.py"]:
        if required not in items:
            raise ValueError(f"Missing release file: {required}")
    verify_inventory(items)
    return items


def inventory(items: dict[str, Path]) -> dict:
    # A checked-in list protects the release from private files and stale compiler
    # output. Check the bytes of all npm files too, including nested dependencies.
    sources, deps = [], {}
    for name, file in sorted(items.items()):
        if name.startswith("node_modules/") and not name.startswith("node_modules/@vibe-edit/"):
            deps[name] = hashlib.sha256(file.read_bytes()).hexdigest()
        else:
            sources.append(name)
    encoded = json.dumps(deps, sort_keys=True, separators=(",", ":")).encode()
    return {"sources": sources, "dependencies": hashlib.sha256(encoded).hexdigest()}


def verify_inventory(items: dict[str, Path]):
    approved = json.loads((ROOT / "scripts/release-files.json").read_text(encoding="utf-8"))
    actual = inventory(items)
    if actual["sources"] != approved["sources"]:
        extra = len(set(actual["sources"]) - set(approved["sources"]))
        missing = len(set(approved["sources"]) - set(actual["sources"]))
        raise ValueError(f"Unexpected runtime inventory ({extra} extra, {missing} missing). "
                         "Use a clean checkout and review scripts/release-files.json.")
    if actual["dependencies"] != approved["dependencies"]:
        raise ValueError("Dependency files differ from the reviewed installation. Run npm ci --ignore-scripts.")


def write_archive(target: Path) -> str:
    def insert(tar, name: str, data: bytes):
        info = tarfile.TarInfo(name)
        info.size = len(data)
        info.mode = 0o644
        tar.addfile(info, io.BytesIO(data))

    # Stable metadata, no device files, no links and no workspace paths.
    manifest = {}
    selected = files()
    with target.open("wb") as out, gzip.GzipFile(filename="", mode="wb", fileobj=out, mtime=0, compresslevel=6) as gz:
        with tarfile.open(fileobj=gz, mode="w", format=tarfile.PAX_FORMAT) as tar:
            for name, file in sorted(selected.items()):
                data = file.read_bytes()
                insert(tar, name, data)
                manifest[name] = hashlib.sha256(data).hexdigest()
            insert(tar, "manifest.json", (json.dumps(manifest, indent=2, sort_keys=True) + "\n").encode())
    with tarfile.open(target, "r:gz") as tar:
        members = tar.getmembers()
        if [m.name for m in members] != [*sorted(selected), "manifest.json"] or not all(m.isfile() for m in members):
            raise ValueError("Unexpected member in the finished archive.")
        if json.load(tar.extractfile("manifest.json")) != manifest:
            raise ValueError("Runtime manifest changed while packing.")
        for member in members[:-1]:
            if hashlib.sha256(tar.extractfile(member).read()).hexdigest() != manifest[member.name]:
                raise ValueError("Runtime bytes changed while packing.")
    return hashlib.sha256(target.read_bytes()).hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pin", action="store_true", help="Update both source installers for a new version")
    parser.add_argument("--check", action="store_true", help="Compare the freshly built archive with the installer pins")
    args = parser.parse_args()
    OUTPUT.mkdir(exist_ok=True)
    version = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise ValueError("Use a stable release version")
    digest = write_archive(OUTPUT / BUNDLE)
    rows = [f"{digest}  {BUNDLE}"]
    for name in ["install.sh", "install.ps1"]:
        src = ROOT / "scripts" / name
        text = src.read_text(encoding="utf-8")
        for key, value in [("RELEASE", f"v{version}"), ("ARCHIVE_SHA256", digest)]:
            text, n = re.subn(rf'(?m)^(\$?{key} *= *)"[^"]*"$', rf'\g<1>"{value}"', text)
            if n != 1:
                raise ValueError(f"Missing {key} in {name}")
        if args.pin:
            src.write_text(text, encoding='utf-8', newline='\n')
        if args.check and src.read_text(encoding="utf-8") != text:
            raise ValueError(f"Stale {name} pin. Build from a clean checkout and compare release bytes.")
        (OUTPUT / name).write_text(text, encoding='utf-8', newline='\n')
        rows.append(f"{hashlib.sha256(text.encode()).hexdigest()}  {name}")
    (OUTPUT / "SHA256SUMS").write_text("\n".join(rows) + "\n", encoding="utf-8", newline="\n")
    print("\n".join(rows))


if __name__ == "__main__":
    main()
