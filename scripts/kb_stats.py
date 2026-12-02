#!/usr/bin/env python3
"""Measure the Ishara knowledge base: vault size, link count and web-export size.

Usage:
    python3 scripts/kb_stats.py            # human-readable table
    python3 scripts/kb_stats.py --json     # machine-readable (for before/after diffs)

Definitions (kept identical to the vault builder's own summary):
- files      : *.md files under vault/ excluding vault/.obsidian
- wikilinks  : occurrences of the two-character string "[[" in those files
- vault_bytes: summed byte size of those same markdown files
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
VAULT = ROOT / "vault"
WEB_DATA = ROOT / "web" / "public" / "data"


def md_files() -> list[Path]:
    return sorted(p for p in VAULT.rglob("*.md") if ".obsidian" not in p.parts)


def dir_bytes(path: Path) -> int:
    return sum(p.stat().st_size for p in path.rglob("*") if p.is_file())


def collect() -> dict:
    files = md_files()
    sizes = [p.stat().st_size for p in files]
    links = sum(p.read_text(encoding="utf-8").count("[[") for p in files)
    words = [p for p in files if p.parent.name == "Words"]
    roots = [p for p in files if p.parent.name == "Roots"]
    out = {
        "files": len(files),
        "words": len(words),
        "roots": len(roots),
        "wikilinks": links,
        "vault_bytes": sum(sizes),
        "mean_note_bytes": round(sum(sizes) / len(sizes)) if sizes else 0,
        "mean_word_bytes": round(sum(p.stat().st_size for p in words) / len(words)) if words else 0,
        "mean_root_bytes": round(sum(p.stat().st_size for p in roots) / len(roots)) if roots else 0,
    }
    for name in ("graph.json", "search.json"):
        p = WEB_DATA / name
        out[f"{name}_bytes"] = p.stat().st_size if p.exists() else None
    for sub in ("notes", "neighborhoods"):
        p = WEB_DATA / sub
        out[f"web_{sub}_bytes"] = dir_bytes(p) if p.exists() else None
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--json", action="store_true", help="print JSON instead of a table")
    args = ap.parse_args()
    stats = collect()
    if args.json:
        print(json.dumps(stats, indent=2))
        return
    width = max(len(k) for k in stats)
    for k, v in stats.items():
        print(f"{k:<{width}}  {v:>14,}" if isinstance(v, int) else f"{k:<{width}}  {v}")


if __name__ == "__main__":
    main()
