#!/usr/bin/env python3
"""Audit the search-result labels the web UI shows for web/public/data/search.json.

The result list shows one label per search doc. Two docs of the same node type that
display the same text are indistinguishable to the user. This script applies the same
disambiguation ladder as web/src/searchLabels.ts and fails (exit 1) if any identical
displayed labels remain within a node type.

Ladder (each rung is applied only to docs whose label still collides):
  0. meaning                      e.g. "good"
  1. meaning · BW                 e.g. "good · Hsn"        (the pre-existing UI behaviour)
  2. meaning · BW · lemma         e.g. "good · Hsn · حَسَن"  (Arabic lemma from vault front matter)
  3. meaning · BW · lemma · sense e.g. "good · Hsn · حَسَن · 2"  (sense number from slug suffix)

Keep this file and web/src/searchLabels.ts in lock-step. `--json` dumps the final
labels as {id: text} so the two implementations can be diffed (see docs/kb-v2-summary.md).

Usage:
    python3 scripts/audit_search_labels.py                 # report, exit 1 if identical labels remain
    python3 scripts/audit_search_labels.py --list          # also list every group that needed lemma/sense
    python3 scripts/audit_search_labels.py --json > labels.json
    python3 scripts/audit_search_labels.py --search path/to/search.json
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import unicodedata
from collections import Counter, defaultdict
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_SEARCH = ROOT / "web" / "public" / "data" / "search.json"

SEP = " · "
SURAH_LABEL = re.compile(r"^0*(\d{1,3})\s+(.+)$")
SENSE_SUFFIX = re.compile(r"\s(\d+)$")


# --- mirrors web/src/display.ts ------------------------------------------------------

def format_surah_label(slug: str) -> str:
    m = SURAH_LABEL.match(slug)
    return f"{int(m.group(1))} {m.group(2)}" if m else slug


def display_slug(slug: str) -> str:
    surah = format_surah_label(slug)
    if surah != slug:
        return surah
    i = slug.find(" - ")
    if i < 0:
        return slug
    meaning = slug[i + 3 :].strip()
    return meaning or slug


# --- mirrors web/src/searchLabels.ts -------------------------------------------------

def search_display_label(doc: dict) -> str:
    return display_slug(doc.get("label") or doc.get("title") or doc["slug"]).strip()


def slug_bw(slug: str) -> str:
    i = slug.find(" - ")
    return (slug[:i] if i > 0 else slug).strip()


def sense_number(slug: str) -> int:
    """`Hsn - good` -> 1, `Hsn - good 2` -> 2 (suffix added by the vault's unique_slug)."""
    m = SENSE_SUFFIX.search(slug)
    return int(m.group(1)) if m else 1


@dataclass
class Parts:
    meaning: str
    bw: str = ""
    lemma: str = ""
    sense: int | None = None

    def text(self) -> str:
        out = [self.meaning]
        if self.bw:
            out.append(self.bw)
        if self.lemma:
            out.append(self.lemma)
        if self.sense is not None:
            out.append(str(self.sense))
        return SEP.join(out)


def _key(doc: dict, parts: Parts) -> tuple[str, str]:
    return (doc["type"], unicodedata.normalize("NFC", parts.text()).lower())


def _colliding(docs: list[dict], parts: dict[str, Parts]) -> set[tuple[str, str]]:
    counts = Counter(_key(d, parts[d["id"]]) for d in docs)
    return {k for k, n in counts.items() if n > 1}


def build_labels(docs: list[dict], max_rung: int = 3) -> dict[str, Parts]:
    """Apply ladder rungs 0..max_rung. max_rung=1 reproduces the pre-lemma UI."""
    parts = {d["id"]: Parts(meaning=search_display_label(d)) for d in docs}
    if max_rung >= 1:
        hot = _colliding(docs, parts)
        for d in docs:
            p = parts[d["id"]]
            if _key(d, p) not in hot:
                continue
            bw = slug_bw(d["slug"])
            if bw and bw.lower() != p.meaning.lower():
                p.bw = bw
    if max_rung >= 2:
        hot = _colliding(docs, parts)
        for d in docs:
            p = parts[d["id"]]
            if _key(d, p) not in hot:
                continue
            lemma = unicodedata.normalize("NFC", (d.get("lemma") or "").strip())
            if lemma:
                p.lemma = lemma
    if max_rung >= 3:
        hot = _colliding(docs, parts)
        for d in docs:
            p = parts[d["id"]]
            if _key(d, p) in hot:
                p.sense = sense_number(d["slug"])
    return parts


# --- reporting -----------------------------------------------------------------------

def groups_of(docs: list[dict], parts: dict[str, Parts]) -> dict[tuple[str, str], list[dict]]:
    g: dict[tuple[str, str], list[dict]] = defaultdict(list)
    for d in docs:
        g[_key(d, parts[d["id"]])].append(d)
    return {k: v for k, v in g.items() if len(v) > 1}


def summarize(label: str, g: dict) -> str:
    docs = sum(len(v) for v in g.values())
    return f"{label:<46} {len(g):>5} groups  {docs:>5} docs"


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--search", type=Path, default=DEFAULT_SEARCH, help="search.json to audit")
    ap.add_argument("--list", action="store_true", help="list groups that needed lemma/sense, and any failures")
    ap.add_argument("--json", action="store_true", help="print final {id: label} JSON and nothing else")
    args = ap.parse_args()

    docs = json.loads(args.search.read_text(encoding="utf-8"))
    final = build_labels(docs, 3)
    if args.json:
        print(json.dumps({d["id"]: final[d["id"]].text() for d in docs}, ensure_ascii=False, indent=0))
        return 0

    rung0 = build_labels(docs, 0)
    rung1 = build_labels(docs, 1)
    rung2 = build_labels(docs, 2)
    g0, g1, g2, g3 = (groups_of(docs, p) for p in (rung0, rung1, rung2, final))
    n_lemma = sum(1 for d in docs if final[d["id"]].lemma)
    n_sense = sum(1 for d in docs if final[d["id"]].sense is not None)

    print(f"Search label audit  {args.search}  ({len(docs)} docs)")
    print("-" * 72)
    print(summarize("0  meaning only            (type::label)", g0))
    print(summarize("1  meaning · BW            (UI before)", g1))
    print(summarize("2  + Arabic lemma", g2))
    print(summarize("3  + sense number          (UI after)", g3))
    print("-" * 72)
    print(f"docs that show a lemma: {n_lemma}    docs that also show a sense number: {n_sense}")
    missing = sum(1 for d in docs if d["type"] in ("word", "root") and not d.get("lemma"))
    print(f"word/root docs without a lemma field: {missing}")

    if args.list:
        print("\nGroups that still collided after rung 1 (needed lemma/sense):")
        for (typ, _), members in sorted(g1.items()):
            for d in members:
                print(f"  {typ:<5} {d['slug']!r:<28} -> {final[d['id']].text()}")
        if g3:
            print("\nIDENTICAL after rung 3:")
            for (typ, text), members in sorted(g3.items()):
                print(f"  {typ} {text!r}: {[d['slug'] for d in members]}")

    if g3:
        print(f"\nFAIL: {len(g3)} group(s) of identical displayed labels remain.")
        return 1
    print("\nOK: 0 identical displayed labels within a node type.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
