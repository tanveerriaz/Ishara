#!/usr/bin/env python3
"""Independently verify the numbers in vault/Words and vault/Roots notes.

Re-derives every count and "Top related" list from the raw cached sources and compares it
with what the note says. It does NOT import the vault builder, so a bug there cannot hide
here. Sources (all under data/, gitignored cache):
  - quran-morphology/quran-morphology.txt   token -> ROOT / LEM   (Quranic Arabic Corpus)
  - chapters_wbw/*.json                     word tokens + written (Uthmani) form per token
  - word_verses_full.json                   per word note: every ayah it occurs in

Rules re-implemented from the builder's documented behaviour:
  * a token's root is the ROOT of its first rooted morphology segment; a token whose lemma
    contains "الله" (any rooted segment) is the special root ALLAH;
  * a lemma is identified by (root, NFC lemma); a Words/ note exists per kept lemma;
  * related lists rank by (-count, slug); co-occurrence is by shared ayah.

Usage:
    python3 scripts/verify_kb_notes.py                 # spot-check set, human table
    python3 scripts/verify_kb_notes.py --md            # spot-check set, markdown table (every check)
    python3 scripts/verify_kb_notes.py --brief         # spot-check set, key fields only, full values
    python3 scripts/verify_kb_notes.py --all           # every Words/ and Roots/ note
    python3 scripts/verify_kb_notes.py --note "rb - lord" --note "rbb - Lord"
Exit status is 1 if any check fails.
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
DATA = ROOT / "data"
VAULT = ROOT / "vault"
TOP_N = 5

SPOT_WORDS = ["Hsn - good 2", "Hsn - good", "ywm - day", "Ebd - worship", "rHym - merciful", "rb - lord"]
SPOT_ROOTS = ["Hsn - good", "allah - God", "$TT - exceed just limit", "rbb - Lord"]
# Fields shown by --brief (prefix match on the check name)
BRIEF_FIELDS = (
    "surah_count", "ayah_count", "occurrence_count", "word_count", "glance", "top ",
)

AR_TO_BW = {
    "ء": "'", "آ": "A", "أ": ">", "ؤ": "&", "إ": "<", "ئ": "}", "ا": "A", "ب": "b", "ة": "p",
    "ت": "t", "ث": "v", "ج": "j", "ح": "H", "خ": "x", "د": "d", "ذ": "*", "ر": "r", "ز": "z",
    "س": "s", "ش": "$", "ص": "S", "ض": "D", "ط": "T", "ظ": "Z", "ع": "E", "غ": "g", "ف": "f",
    "ق": "q", "ك": "k", "ل": "l", "م": "m", "ن": "n", "ه": "h", "و": "w", "ى": "Y", "ي": "y",
}


def strip_marks(text: str) -> str:
    return "".join(ch for ch in text if unicodedata.category(ch) != "Mn")


def bw_head(root_ar: str) -> str:
    return "".join(AR_TO_BW.get(ch, "") for ch in strip_marks(root_ar))


# ------------------------------------------------------------------ raw-source model

@dataclass
class Source:
    # (root_key, lemma_key) -> aggregates
    lemma_tokens: Counter
    lemma_ayahs: dict
    lemma_surahs: dict
    lemma_forms: dict
    root_tokens: Counter
    root_ayahs: dict
    root_surahs: dict
    root_lemmas: dict
    roots_in_ayah: dict
    word_refs: dict  # word slug -> set("s:a")  (word_verses_full.json)


def load_source() -> Source:
    morph: dict[tuple[int, int, int], tuple[str, str]] = {}
    for line in (DATA / "quran-morphology" / "quran-morphology.txt").read_text(encoding="utf-8").splitlines():
        if not line or line.startswith("#") or "\t" not in line:
            continue
        loc, _form, _tag, feats = line.split("\t", 3)
        parts = loc.split(":")
        if len(parts) != 4:
            continue
        s, a, w, _seg = map(int, parts)
        root_m = re.search(r"ROOT:([^|]+)", feats)
        if not root_m:
            continue
        lem_m = re.search(r"LEM:([^|]+)", feats)
        lemma = lem_m.group(1) if lem_m else ""
        key = (s, a, w)
        if "الله" in strip_marks(lemma).replace("ٱ", "ا"):
            morph[key] = ("ALLAH", lemma or "الله")
        elif key not in morph:
            morph[key] = (root_m.group(1), lemma)

    lt, rt = Counter(), Counter()
    la, ls, lf = defaultdict(set), defaultdict(set), defaultdict(set)
    ra, rs, rl = defaultdict(set), defaultdict(set), defaultdict(set)
    roots_in_ayah: dict[str, set] = defaultdict(set)
    for ch in range(1, 115):
        for v in json.loads((DATA / "chapters_wbw" / f"{ch}.json").read_text(encoding="utf-8"))["verses"]:
            s, a = map(int, v["verse_key"].split(":"))
            for w in v["words"]:
                if w.get("char_type_name") != "word":
                    continue
                hit = morph.get((s, a, w["position"]))
                if not hit:
                    continue
                root_key, lemma = hit
                lk = "ALLAH" if root_key == "ALLAH" else (
                    root_key,
                    unicodedata.normalize("NFC", (lemma or "").strip()) or root_key,
                )
                ref = f"{s}:{a}"
                lt[lk] += 1
                la[lk].add(ref)
                ls[lk].add(s)
                lf[lk].add(w.get("text_uthmani") or w.get("text") or "")
                rt[root_key] += 1
                ra[root_key].add(ref)
                rs[root_key].add(s)
                rl[root_key].add(lk)
                roots_in_ayah[ref].add(root_key)
    word_refs = {
        slug: {v["ref"] for v in verses}
        for slug, verses in json.loads((DATA / "word_verses_full.json").read_text(encoding="utf-8")).items()
    }
    return Source(lt, la, ls, lf, rt, ra, rs, rl, roots_in_ayah, word_refs)


# ------------------------------------------------------------------ vault parsing

ITEM = re.compile(r"^- `([^`]+)` · `([^`]+)` · ([\d,]+) (?:shared )?ayahs?$")


@dataclass
class Note:
    kind: str  # word | root
    slug: str
    fm: dict
    glance: list[str]
    lists: dict  # label -> [(slug, arabic, count)]
    body: str


def parse_note(path: Path, kind: str) -> Note:
    text = path.read_text(encoding="utf-8")
    m = re.match(r"^---\n(.*?)\n---\n", text, re.S)
    fm = {}
    for line in (m.group(1) if m else "").splitlines():
        if ":" in line:
            k, v = line.split(":", 1)
            fm[k.strip()] = v.strip()
    body = text[m.end():] if m else text
    sec = re.search(r"(?ms)^## At a glance\n(.*?)(?=^## )", body)
    glance = sec.group(1).splitlines() if sec else []
    lists: dict[str, list] = {}
    section, label = "", ""
    for line in glance:
        if line.startswith("### "):
            section = line[4:].strip()
        elif line.startswith("**") and line.rstrip().endswith(":"):
            title = re.match(r"\*\*(.+?)\*\*", line)
            label = f"{section} / {title.group(1) if title else line}"
            lists[label] = []
        else:
            im = ITEM.match(line)
            if im and label:
                lists[label].append((im.group(1), im.group(2), int(im.group(3).replace(",", ""))))
    return Note(kind, path.stem, fm, glance, lists, body)


def unq(v: str) -> str:
    return v.strip().strip('"')


def nums(line: str) -> list[int]:
    return [int(x.replace(",", "")) for x in re.findall(r"(?<![\w`])(\d[\d,]*)(?=\s+(?:surah|ayah|occurrence|written|lemma|in the corpus|with a word))", line)]


# ------------------------------------------------------------------ checks

@dataclass
class Row:
    note: str
    field: str
    in_note: str
    expected: str
    source: str

    @property
    def ok(self) -> bool:
        return self.in_note == self.expected


def top_list(counter: dict, slug_of, n: int = TOP_N) -> list[tuple[str, int]]:
    return sorted(((slug_of(k), c) for k, c in counter.items()), key=lambda kv: (-kv[1], kv[0]))[:n]


def fmt(items: list[tuple[str, int]]) -> str:
    return "; ".join(f"{s} {c}" for s, c in items) or "(none)"


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--all", action="store_true", help="verify every Words/ and Roots/ note")
    ap.add_argument("--note", action="append", default=[], help="slug to verify (word and/or root); repeatable")
    ap.add_argument("--md", action="store_true", help="print a markdown table (every check)")
    ap.add_argument("--brief", action="store_true", help="markdown table of the key count/list fields only")
    args = ap.parse_args()

    src = load_source()
    words = {p.stem: parse_note(p, "word") for p in sorted((VAULT / "Words").glob("*.md"))}
    roots = {p.stem: parse_note(p, "root") for p in sorted((VAULT / "Roots").glob("*.md"))}

    def rkey(ar: str) -> str:
        return "ALLAH" if ar == "الله" else ar

    root_slug_by_key = {rkey(unq(n.fm["arabic_root"])): s for s, n in roots.items()}
    family: dict[str, list[str]] = defaultdict(list)  # root key -> word slugs
    for s, n in words.items():
        family[rkey(unq(n.fm["root_ar"]))].append(s)
    words_in_ayah: dict[str, list[str]] = defaultdict(list)
    for s in words:
        for ref in src.word_refs.get(s, ()):
            words_in_ayah[ref].append(s)
    kept_root_keys = set(root_slug_by_key)

    def related(ayahs: set, own_root: str):
        fam = set(family.get(own_root, ()))
        wc: Counter = Counter()
        rc: Counter = Counter()
        for ref in ayahs:
            for w in words_in_ayah.get(ref, ()):
                if w not in fam:
                    wc[w] += 1
            for r in src.roots_in_ayah.get(ref, ()):
                if r in kept_root_keys and r != own_root:
                    rc[r] += 1
        return (
            top_list(wc, lambda w: w),
            top_list(rc, lambda r: root_slug_by_key[r]),
        )

    def noted(n: Note, label_prefix: str, suffix: str) -> list[tuple[str, int]]:
        for label, items in n.lists.items():
            if label.startswith(label_prefix) and label.endswith(suffix):
                return [(s, c) for s, _ar, c in items]
        return []

    rows: list[Row] = []

    def add(n: Note, field: str, got, want, where: str) -> None:
        rows.append(Row(n.slug, f"{n.kind}:{field}", str(got), str(want), where))

    def verify_word(slug: str) -> None:
        n = words[slug]
        rk = rkey(unq(n.fm["root_ar"]))
        lk = (rk, unicodedata.normalize("NFC", unq(n.fm["lemma"])))
        refs = src.word_refs[slug]
        add(n, "type/tags/cssclasses", f"{n.fm.get('type')}|{n.fm.get('tags')}|{n.fm.get('cssclasses')}",
            "word|[word, meaning]|[ishara-word]", "template")
        add(n, "slug==filename", unq(n.fm["slug"]), slug, "filename")
        add(n, "root (BW head)", unq(n.fm["root"]), root_slug_by_key[rk].split(" - ", 1)[0],
            f"Roots/{root_slug_by_key[rk]}.md slug head")
        add(n, "root_ar in corpus", rk in src.root_tokens, True, "quran-morphology.txt ROOT")
        add(n, "surah_count", n.fm["surah_count"], len(src.lemma_surahs[lk]),
            f"morphology+wbw: distinct surahs of {lk[0]} / {lk[1]}")
        add(n, "ayah_count", n.fm["ayah_count"], len(src.lemma_ayahs[lk]), "morphology+wbw distinct ayahs")
        add(n, "ayah_count vs word_verses_full", n.fm["ayah_count"], len(refs),
            f"word_verses_full.json['{slug}'] ref count")
        add(n, "ayah set", sorted(refs) == sorted(src.lemma_ayahs[lk]), True, "word_verses_full refs == morphology ayahs")
        add(n, "occurrence_count", n.fm["occurrence_count"], src.lemma_tokens[lk], "morphology+wbw token count")
        c = nums(next((l for l in n.glance if l.startswith("- **Counts:**")), ""))
        add(n, "glance counts (surah,ayah,occ,forms)", c,
            [len(src.lemma_surahs[lk]), len(src.lemma_ayahs[lk]), src.lemma_tokens[lk], len(src.lemma_forms[lk])],
            "wbw text_uthmani distinct forms")
        rl = next((l for l in n.glance if l.startswith("- **Root:**")), "")
        rn = [int(x.replace(",", "")) for x in re.findall(r"in ([\d,]+) ayahs? \(([\d,]+) surahs?\)", rl)[0]]
        add(n, "glance root ayahs/surahs", rn, [len(src.root_ayahs[rk]), len(src.root_surahs[rk])],
            f"morphology+wbw all tokens of root {rk}")
        sib = {w: len(src.word_refs[w]) for w in family[rk] if w != slug}
        add(n, "top same-root words", fmt(noted(n, "Top related words / Other words of this root", "")),
            fmt(top_list(sib, lambda w: w)), "word_verses_full ayah counts of same-root notes")
        co_w, co_r = related(refs, rk)
        add(n, "top co-occurring words", fmt(noted(n, "Top related words / Same ayah", "")), fmt(co_w),
            "word_verses_full ayah-set intersections (other roots)")
        add(n, "top co-occurring roots", fmt(noted(n, "Top related roots", "")), fmt(co_r),
            "morphology roots per ayah (kept roots)")
        add(n, "no new wikilinks in glance", "[[" in "\n".join(n.glance), False, "text scan")
        prose = re.sub(r"`[^`]*`", "", "\n".join(n.glance))
        add(n, "no zero-padded numbers in prose", bool(re.search(r"(?<![\w.])0\d+\b", prose)), False, "regex scan")

    def verify_root(slug: str) -> None:
        n = roots[slug]
        rk = rkey(unq(n.fm["arabic_root"]))
        kept = family.get(rk, [])
        covered = set().union(*(src.word_refs[w] for w in kept)) if kept else set()
        add(n, "type/tags/cssclasses", f"{n.fm.get('type')}|{n.fm.get('tags')}|{n.fm.get('cssclasses')}",
            "root|[root, meaning]|[ishara-root]", "template")
        add(n, "slug==filename", unq(n.fm["slug"]), slug, "filename")
        want_head = "allah" if rk == "ALLAH" else bw_head(rk)
        add(n, "root (BW head)", unq(n.fm["root"]), want_head, "Buckwalter of arabic_root" )
        add(n, "slug head == BW", slug.split(" - ", 1)[0], want_head, "Buckwalter of arabic_root")
        add(n, "surah_count", n.fm["surah_count"], len(src.root_surahs[rk]), "morphology+wbw distinct surahs")
        add(n, "ayah_count", n.fm["ayah_count"], len(src.root_ayahs[rk]), "morphology+wbw distinct ayahs")
        add(n, "occurrence_count", n.fm["occurrence_count"], src.root_tokens[rk], "morphology+wbw token count")
        add(n, "word_count", n.fm["word_count"], len(kept), "Words/*.md with root_ar == arabic_root")
        c = nums(next((l for l in n.glance if l.startswith("- **Counts")), ""))
        add(n, "glance counts (surah,ayah,occ)", c,
            [len(src.root_surahs[rk]), len(src.root_ayahs[rk]), src.root_tokens[rk]], "same as front matter")
        ll = next((l for l in n.glance if l.startswith("- **Lemmas:**")), "")
        ln = [int(x.replace(",", "")) for x in re.findall(r"([\d,]+) (?:in the corpus|with a word note|ayahs?)", ll)]
        want = [len(src.root_lemmas[rk]), len(kept)] + ([len(covered)] if kept else [])
        add(n, "glance lemmas (corpus, notes[, covered ayahs])", ln, want, "distinct (root,lemma); union of word refs")
        fam_counts = {w: len(src.word_refs[w]) for w in kept}
        add(n, "top words of root", fmt(noted(n, "Top related words / Words of this root", "")),
            fmt(top_list(fam_counts, lambda w: w)), "word_verses_full ayah counts")
        co_w, co_r = related(src.root_ayahs[rk], rk)
        add(n, "top co-occurring words", fmt(noted(n, "Top related words / Same ayah", "")), fmt(co_w),
            "word_verses_full intersections with root's ayahs (other roots)")
        add(n, "top co-occurring roots", fmt(noted(n, "Top related roots", "")), fmt(co_r),
            "morphology roots per ayah (kept roots)")
        add(n, "no new wikilinks in glance", "[[" in "\n".join(n.glance), False, "text scan")
        prose = re.sub(r"`[^`]*`", "", "\n".join(n.glance))
        add(n, "no zero-padded numbers in prose", bool(re.search(r"(?<![\w.])0\d+\b", prose)), False, "regex scan")

    if args.all:
        targets = [("word", s) for s in words] + [("root", s) for s in roots]
    elif args.note:
        targets = [("word", s) for s in args.note if s in words] + [("root", s) for s in args.note if s in roots]
    else:
        targets = [("word", s) for s in SPOT_WORDS] + [("root", s) for s in SPOT_ROOTS]
    for kind, s in targets:
        (verify_word if kind == "word" else verify_root)(s)

    bad = [r for r in rows if not r.ok]
    if args.all:
        print(f"verified {len(targets)} notes, {len(rows)} checks, {len(bad)} failed")
    else:
        if args.md or args.brief:
            esc = lambda t: t.replace("|", "\\|")
            print("| Note | Field | In note | Source data (location → value) | OK? |")
            print("|---|---|---|---|---|")
            for r in rows:
                kind, fld = r.field.split(":", 1)
                if args.brief and not any(fld.startswith(p) for p in BRIEF_FIELDS):
                    continue
                if args.brief:
                    # full values, so a reader can compare them by eye
                    print(f"| `{esc(r.note)}` ({kind}) | {esc(fld)} | {esc(r.in_note)} | {esc(r.expected)} ← {esc(r.source)} | {'✅' if r.ok else '❌'} |")
                    continue
                shown = esc(r.in_note)
                if r.ok and len(r.in_note) >= 70:
                    shown = esc(r.in_note.split(";")[0]) + " …"
                    src_v = f"{esc(r.expected.split(';')[0])} … ← {esc(r.source)} (5/5 entries + counts identical)"
                else:
                    src_v = f"{esc(r.expected)} ← {esc(r.source)}"
                print(f"| `{esc(r.note)}` ({kind}) | {esc(fld)} | {shown} | {src_v} | {'✅' if r.ok else '❌'} |")
        else:
            for r in rows:
                print(f"{'OK  ' if r.ok else 'FAIL'} {r.field:<8} {r.note:<28} {r.in_note} == {r.expected}   [{r.source}]")
        print(f"\n{len(rows) - len(bad)}/{len(rows)} checks passed across {len(targets)} notes")
    for r in bad[:25]:
        print(f"FAIL {r.note} [{r.field}] note={r.in_note!r} source={r.expected!r} ({r.source})", file=sys.stderr)
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
