"""3D LUT files: validate .cube LUTs and convert .3dl LUTs to .cube.

A .3dl file stores an optional input shaper row (one code value per grid point), then one
"R G B" row of integer output code values per grid point with blue changing fastest.
A .cube file stores normalized floats with red changing fastest. Non-uniform shapers are
resampled onto a uniform grid with trilinear interpolation.

Usage:
  python3 -m engine.lut_io check <file.cube|file.3dl>
  python3 -m engine.lut_io convert <in.3dl> --out <out.cube> [--title NAME]
"""

from __future__ import annotations

import argparse
import math
import re
import sys
from pathlib import Path
from typing import Any

from engine.common import EngineError, emit, log

MAX_LUT_BYTES = 32 * 1024 * 1024
MAX_POINTS = 129
_CODE_DEPTHS = (1023, 4095, 16383, 65535)
_NUMERIC = re.compile(r"^[-+0-9.eE\s]+$")


def _read_text(path: Path) -> str:
    if not path.is_file():
        raise EngineError(f"LUT not found: {path}")
    size = path.stat().st_size
    if size > MAX_LUT_BYTES:
        raise EngineError("LUT is larger than 32 MB")
    if size < 16:
        raise EngineError("LUT file is empty")
    raw = path.read_bytes()
    for enc in ("utf-8-sig", "latin-1"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    raise EngineError("LUT is not a text file")


def _lines(text: str) -> list[str]:
    out = []
    for line in text.splitlines():
        line = line.split("#", 1)[0].strip()
        if line:
            out.append(line)
    return out


def _code_max(values: list[float]) -> float:
    top = max(values) if values else 0.0
    if top <= 1.0 + 1e-6:
        return 1.0
    return float(next((d for d in _CODE_DEPTHS if top <= d), max(top, 1.0)))


def parse_3dl(text: str) -> dict[str, Any]:
    """Return {"size", "table": [(r, g, b) normalized, red fastest], "shaper": [...], "outMax"}."""
    lines = _lines(text)
    out_bits: int | None = None
    rows: list[list[float]] = []
    for line in lines:
        if _NUMERIC.match(line):
            try:
                rows.append([float(x) for x in line.split()])
            except ValueError as exc:
                raise EngineError(f"Line '{line[:60]}' is not numbers") from exc
            continue
        m = re.match(r"(?i)^mesh\s+(\d+)\s+(\d+)", line)
        if m:
            out_bits = int(m.group(2))
        # 3DMESH, LUT8, gamma and other header words carry nothing the grid needs.
    if not rows:
        raise EngineError("No LUT rows found in this .3dl file")
    shaper: list[float] | None = None
    if len(rows[0]) != 3:
        shaper = rows.pop(0)
    else:
        n_with = round((len(rows) - 1) ** (1 / 3)) if len(rows) > 1 else 0
        n_without = round(len(rows) ** (1 / 3))
        # A three-point LUT's shaper is also three numbers: only the row count tells them apart.
        if n_with == 3 and n_with ** 3 == len(rows) - 1 and n_without ** 3 != len(rows):
            shaper = rows.pop(0)
    if any(len(r) != 3 or not all(math.isfinite(v) for v in r) for r in rows):
        raise EngineError("Every .3dl row after the shaper must hold three numbers")
    n = round(len(rows) ** (1 / 3))
    if n < 2 or n ** 3 != len(rows):
        raise EngineError(f"A .3dl LUT needs a cube of rows (such as 17x17x17); this one has {len(rows)}")
    if n > MAX_POINTS:
        raise EngineError(f"LUT grid {n} is larger than {MAX_POINTS} points")
    if shaper is not None and len(shaper) != n:
        raise EngineError(f"The shaper row has {len(shaper)} values but the grid has {n} points")
    flat = [v for r in rows for v in r]
    out_max = float((1 << out_bits) - 1) if out_bits and 8 <= out_bits <= 16 else _code_max(flat)
    if min(flat) < 0 or max(flat) > out_max * 1.0001:
        raise EngineError("LUT values fall outside the declared output range")
    # .3dl order: blue fastest, so row index = (r * n + g) * n + b.
    def at(ri: int, gi: int, bi: int) -> tuple[float, float, float]:
        r, g, b = rows[(ri * n + gi) * n + bi]
        return (r / out_max, g / out_max, b / out_max)

    grid = None
    if shaper is not None:
        in_max = _code_max(shaper)
        pos = [v / in_max for v in shaper]
        if any(b <= a for a, b in zip(pos, pos[1:])):
            raise EngineError("The shaper row must increase from left to right")
        uniform = all(abs(p - i / (n - 1)) <= 2.5 / max(in_max, 255.0) for i, p in enumerate(pos))
        grid = None if uniform else pos
    table: list[tuple[float, float, float]] = []
    if grid is None:
        for bi in range(n):
            for gi in range(n):
                for ri in range(n):
                    table.append(at(ri, gi, bi))
    else:
        table = _resample(at, grid, n)
    return {"size": n, "table": table, "shaper": shaper, "outMax": out_max, "resampled": grid is not None}


def _locate(grid: list[float], t: float) -> tuple[int, float]:
    """Fractional index of t on a monotonic grid, clamped to its ends."""
    if t <= grid[0]:
        return 0, 0.0
    if t >= grid[-1]:
        return len(grid) - 2, 1.0
    lo, hi = 0, len(grid) - 1
    while hi - lo > 1:
        mid = (lo + hi) // 2
        if grid[mid] <= t:
            lo = mid
        else:
            hi = mid
    return lo, (t - grid[lo]) / (grid[lo + 1] - grid[lo])


def _resample(at, grid: list[float], n: int) -> list[tuple[float, float, float]]:
    locs = [_locate(grid, i / (n - 1)) for i in range(n)]
    table = []
    for bi in range(n):
        b0, bf = locs[bi]
        for gi in range(n):
            g0, gf = locs[gi]
            for ri in range(n):
                r0, rf = locs[ri]
                acc = [0.0, 0.0, 0.0]
                for dr, wr in ((0, 1 - rf), (1, rf)):
                    for dg, wg in ((0, 1 - gf), (1, gf)):
                        for db, wb in ((0, 1 - bf), (1, bf)):
                            w = wr * wg * wb
                            if w == 0.0:
                                continue
                            v = at(r0 + dr, g0 + dg, b0 + db)
                            acc[0] += w * v[0]
                            acc[1] += w * v[1]
                            acc[2] += w * v[2]
                table.append((acc[0], acc[1], acc[2]))
    return table


def write_cube(path: Path, size: int, table: list[tuple[float, float, float]], title: str = "Vibe Edit LUT") -> Path:
    if len(table) != size ** 3:
        raise EngineError("LUT table size does not match its grid")
    safe_title = re.sub(r'["\r\n]', "", title)[:120] or "Vibe Edit LUT"
    lines = [f'TITLE "{safe_title}"', f"LUT_3D_SIZE {size}", "DOMAIN_MIN 0.0 0.0 0.0", "DOMAIN_MAX 1.0 1.0 1.0"]
    lines += [f"{min(max(r, 0.0), 1.0):.6f} {min(max(g, 0.0), 1.0):.6f} {min(max(b, 0.0), 1.0):.6f}" for r, g, b in table]
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(lines) + "\n")
    return path


def check_cube(text: str) -> dict[str, Any]:
    size = None
    rows = 0
    for line in _lines(text):
        word = re.match(r"^[A-Za-z_][A-Za-z0-9_]*", line)
        if word:
            key = word.group(0).upper()
            if key == "LUT_1D_SIZE":
                raise EngineError("This is a 1D LUT. Vibe Edit applies 3D LUTs (LUT_3D_SIZE).")
            if key == "LUT_3D_SIZE":
                try:
                    size = int(line.split()[1])
                except (IndexError, ValueError) as exc:
                    raise EngineError("LUT_3D_SIZE must be a whole number") from exc
            continue
        vals = line.split()
        try:
            if len(vals) != 3 or not all(math.isfinite(float(v)) for v in vals):
                raise ValueError
        except ValueError as exc:
            raise EngineError(f"Line '{line[:60]}' is not three numbers") from exc
        rows += 1
    if size is None:
        raise EngineError("No LUT_3D_SIZE line: this is not a 3D .cube LUT")
    if not 2 <= size <= 256:
        raise EngineError("LUT_3D_SIZE must be between 2 and 256")
    if rows != size ** 3:
        raise EngineError(f"A {size}-point LUT has {size ** 3} rows; this one has {rows}")
    return {"size": size, "format": "cube"}


def check(path: Path) -> dict[str, Any]:
    ext = path.suffix.lower()
    text = _read_text(path)
    if ext == ".cube":
        return {**check_cube(text), "path": str(path)}
    if ext == ".3dl":
        parsed = parse_3dl(text)
        return {"size": parsed["size"], "format": "3dl", "path": str(path), "resampled": parsed["resampled"]}
    raise EngineError("A LUT must be a .cube or .3dl file")


def convert_3dl(src: Path, out: Path, title: str | None = None) -> dict[str, Any]:
    parsed = parse_3dl(_read_text(src))
    write_cube(out, parsed["size"], parsed["table"], title or src.stem)
    check_cube(out.read_text())
    return {"inputPath": str(src), "outputPath": str(out), "size": parsed["size"],
            "outputBits": int(round(math.log2(parsed["outMax"] + 1))) if parsed["outMax"] > 1 else None,
            "resampled": parsed["resampled"], "format": "cube"}


def to_cube(src: Path, dest_dir: Path, stem: str = "staged-lut") -> Path:
    """Return a .cube path for a .cube or .3dl input; .3dl is converted into dest_dir."""
    ext = src.suffix.lower()
    if ext == ".cube":
        check_cube(_read_text(src))
        return src
    if ext == ".3dl":
        out = dest_dir / f"{stem}.cube"
        convert_3dl(src, out)
        return out
    raise EngineError("A LUT must be a .cube or .3dl file")


def main() -> None:
    from engine.common import install_cancel_handler
    install_cancel_handler()
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("check")
    c.add_argument("path")
    v = sub.add_parser("convert")
    v.add_argument("path")
    v.add_argument("--out", required=True)
    v.add_argument("--title")
    args = ap.parse_args()
    try:
        if args.cmd == "check":
            emit(check(Path(args.path)))
        else:
            src = Path(args.path)
            if src.suffix.lower() != ".3dl":
                raise EngineError("convert reads a .3dl file")
            emit(convert_3dl(src, Path(args.out), args.title))
    except EngineError as exc:
        log(f"ERROR {exc}")
        sys.exit(1)


if __name__ == "__main__":
    main()
