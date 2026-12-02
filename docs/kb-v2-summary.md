# Knowledge base v2 — summary

> Branch `feat/knowledge-base-v2` (GitHub issue #7). Two goals: **search results never look identical**, and
> **Word/Root notes carry real, checkable counts and related items** — without making the Obsidian vault slower.

<!-- TODO: capture — the search dropdown showing `good · Hsn · حَسَن` vs `good · Hsn · حُسْن`.
     Not captured: this was built in a sandbox with no browser. Run `npm --prefix web run dev`,
     type "good", and screenshot the result list into docs/images/. -->

## 🎯 What changed

- 🔎 **Search labels** — 266 `type::label` groups collide; 11 of them (23 docs) still displayed identically even
  after the existing `meaning · Buckwalter` fix. A four-step ladder now ends at **0 identical labels**.
- 📒 **Richer notes** — all 1,888 Word and 973 Root notes gained front matter (`root`, `root_ar`, counts,
  `cssclasses`, `aliases`) and an **At a glance** section with *Top 5 related words / roots*.
- 🔁 **Reproducible builds** — the vault builder and web exporter were not byte-reproducible; both are now.
- ✅ **Checkable** — `scripts/verify_kb_notes.py` re-derives every number from raw data: **44,803 checks over all
  2,861 notes, 0 failed**.

## 🏗 How the pieces fit

```mermaid
%%{init: {'theme':'base','themeVariables':{'primaryColor':'#242424','primaryTextColor':'#faf2d6','primaryBorderColor':'#3d3d3d','lineColor':'#bdae93','fontFamily':'ui-sans-serif, system-ui'}}}%%
flowchart LR
    SRC["Corpus data<br/>morphology · word-by-word<br/>translations"]:::src
    BUILD["build_full_quran_vault.py"]:::script
    VAULT["vault/<br/>Words · Roots · surah hubs"]:::vault
    CACHE["data/word_verses_full.json"]:::src
    EXPORT["export_web_graph.py"]:::script
    WEB["web/public/data<br/>graph · search · notes"]:::web
    UI["Search UI<br/>searchLabels.ts"]:::web
    AUDIT["audit_search_labels.py"]:::check
    VERIFY["verify_kb_notes.py"]:::check

    SRC --> BUILD --> VAULT
    BUILD --> CACHE
    VAULT --> EXPORT --> WEB --> UI
    CACHE --> EXPORT
    WEB -. "0 identical labels?" .-> AUDIT
    SRC -. "recompute & compare" .-> VERIFY
    VAULT -. "notes under test" .-> VERIFY

    classDef src fill:#2a2a2a,stroke:#bdae93,color:#faf2d6
    classDef script fill:#3a2a12,stroke:#f8cd37,color:#faf2d6
    classDef vault fill:#3a1c10,stroke:#e15a2b,color:#faf2d6
    classDef web fill:#10303f,stroke:#3fa7d6,color:#faf2d6
    classDef check fill:#17331f,stroke:#5fbf7a,color:#faf2d6
```

*(Diagram syntax was written to Mermaid rules but not render-checked in this sandbox.)*

## 📊 Before / after

Measured with `python3 scripts/kb_stats.py` and `python3 scripts/audit_search_labels.py`.
"Before" is the tree at `b8cfd159`; "after" is `HEAD` of this branch.

| Metric | Before | After | Change |
|---|---:|---:|---:|
| Markdown files (excl. `.obsidian`) | 2,979 | 2,979 | 0 |
| Word notes | 1,888 | 1,888 | 0 |
| Root notes | 973 | 973 | 0 |
| `[[` wikilinks | 42,526 | 42,526 | **0 (0.0 %)** |
| Vault size (bytes) | 22,157,880 | 25,162,518 | +3,004,638 (+13.6 %) |
| Mean note size (bytes) | 7,438 | 8,447 | +1,009 (+13.6 %) |
| &nbsp;&nbsp;mean Word note | 11,354 | 12,422 | +1,068 (+9.4 %) |
| &nbsp;&nbsp;mean Root note | 411 | 1,437 | +1,026 (≈ 3.5×) |
| `graph.json` (bytes) | 2,359,805 | 2,392,243 | +32,438 (+1.4 %) |
| `search.json` (bytes) | 1,116,502 | 1,183,065 | +66,563 (+6.0 %) |
| `notes/` total (bytes) | 166,187,575 | 166,154,363 | −33,212 |
| `neighborhoods/` total (bytes) | 23,305,565 | 23,469,608 | +164,043 |
| Graph links | 23,791 | 24,243 | +452 |
| `type::label` collision groups | 266 (616 docs) | 266 (616 docs) | 0 — labels are unchanged in the data |
| Groups still **displayed identically** | **11 (23 docs)** | **0** | −11 |

Why the sizes moved:

- **Vault +13.6 %** is the new front matter and *At a glance* text (about 1 KB per note). It adds **no** wikilinks, so
  Obsidian's startup link resolution does not grow.
- **`search.json` +6 %** is the Arabic `lemma` on each of the 2,861 word/root docs. `graph.json` and the neighborhoods do
  **not** carry it.
- **`graph.json` / neighborhoods** moved because the surah-hub ranking was fixed (see *Method → Determinism*), not because
  of the note changes.
- **`notes/` did not grow** because *At a glance* is kept vault-only in the web export (details below).

## 🔎 Search label audit

Ladder, applied only to docs whose label still collides (same node type):

| Step | Shows | Example |
|---|---|---|
| 0 | meaning | `good` |
| 1 | meaning · Buckwalter head *(the previous UI)* | `good · Hsn` |
| 2 | … · Arabic lemma *(new; from vault front matter)* | `good · Hsn · حَسَن` |
| 3 | … · sense number from the slug suffix *(only if still identical)* | `good · Hsn · حَسَن · 2` |

Real output of `python3 scripts/audit_search_labels.py` on the regenerated index:

```text
Search label audit  web/public/data/search.json  (2975 docs)
------------------------------------------------------------------------
0  meaning only            (type::label)         266 groups    616 docs
1  meaning · BW            (UI before)            11 groups     23 docs
2  + Arabic lemma                                  0 groups      0 docs
3  + sense number          (UI after)              0 groups      0 docs
------------------------------------------------------------------------
docs that show a lemma: 23    docs that also show a sense number: 0
word/root docs without a lemma field: 0

OK: 0 identical displayed labels within a node type.
```

The lemma step alone resolved all 23 docs (every sense-split pair has distinct lemma vowels, e.g. `Hsn - good` → حَسَن,
`Hsn - good 2` → حُسْن, `Hsn - good 3` → حَسُنَ), so the sense-number step is a safety net that is not used on today's data.
The script exits non-zero if any identical labels remain.

Parity: `web/src/searchLabels.ts` (what the UI runs) and the Python audit produce the same label for all 2,975 docs
(0 mismatches; checked by running the TypeScript module under Node against `audit_search_labels.py --json`).
MiniSearch `fields`/`storeFields` and ranking were not touched; `lemma` is not searched.

## 🧪 Method

### Notes (what was added, and from where)

| Front matter | Source |
|---|---|
| `root` | Buckwalter head of the Root note's slug (unique across all 973 roots) |
| `root_ar` (words only) | the corpus `ROOT:` string from `quran-morphology.txt` |
| `surah_count`, `ayah_count` | distinct surahs / ayahs containing the lemma (words) or any lemma of the root (roots) |
| `occurrence_count` | token count in the morphology ∩ word-by-word data |
| `word_count` (roots) | Word notes under that root |
| `cssclasses`, `aliases` | `ishara-word` / `ishara-root`; Arabic lemma or root, with and without vowels |
| *existing* `type`, `lemma`, `arabic_root`, `slug`, `tags`, counts | unchanged |

*At a glance* holds the counts, the root's corpus-wide totals, and:

- **Top related words** — (a) same-root words ranked by ayah count; (b) words of *other* roots ranked by number of
  shared ayahs.
- **Top related roots** — roots ranked by number of shared ayahs.

Top N is 5; ties break by slug. Related items are plain text/inline code with their count, never `[[wikilinks]]`. Every
item named has a note in the vault. No meaning or gloss is generated.

### Determinism

Run twice on an unchanged tree, the **original** tools disagreed:

- the vault builder rewrote 115 files differently (114 surah hubs + `Word Index.md`);
- the web exporter wrote 659 different `neighborhoods/*.json`.

Cause: iterating Python `set`s in hash-seed order. Fixes (commit `8bf0634c`): explicit tie-breaks in the builder, sorted iteration in the exporter, and the surah
hubs' "Words in this surah" now rank by the **exact number of that surah's ayahs containing the lemma** (previously: matches
inside each lemma's first-10 sample verses — mostly 1s, so the top 25 was an arbitrary draw). After the fix: identical vault
tree hash across runs, and 0 differing web files across runs. Words/ and Roots/ notes were already reproducible (0 files
differed), so this commit is separate and the enrichment diff stays focused on notes.

### Web export

`export_web_graph.py` still parses the notes unchanged. `NotePanel` renders word/root notes from structured JSON fields and
only falls back to the `html` field when those are missing, which never happens for word/root notes. So the exporter drops
*At a glance* from `html` (`strip_md_noise`). Result against the previous commit: **every web file is byte-identical
except the 973 root notes' `html`, which differ only by the surah list losing its leading zeros** (`001, 002` → `1, 2`).

### Verification

`scripts/verify_kb_notes.py` re-derives every count and top-5 list from `quran-morphology.txt`, `chapters_wbw/*.json` and
`word_verses_full.json` without importing the builder, then compares to the note text. It also checks: no new wikilinks in
*At a glance*, no zero-padded numbers in its prose, front-matter keys, and slug/filename agreement. Negative control: two
deliberately corrupted notes (one front-matter count, one related-list count) were each reported as failures, and
regeneration restored them.

## 🔬 Spot-check: 10 notes against source data

Notes: five **words** (including the sense-split `Hsn - good 2` and its sibling `Hsn - good`), three **roots** (including the
`allah - God` hub and the small hub root `$TT - exceed just limit`), and two **high-frequency** notes, the word `rb - lord`
and the root `rbb - Lord`. Each row's *In note* and *Source* values are compared as exact text; ✅ means identical.
(Words and roots can share a slug, such as `Hsn - good`; the `(word)` / `(root)` tag disambiguates.)

Regenerate with `python3 scripts/verify_kb_notes.py --brief`.

| Note | Field | In note | Source data (location → value) | OK? |
|---|---|---|---|---|
| `Hsn - good 2` (word) | surah_count | 9 | 9 ← morphology+wbw: distinct surahs of حسن / حُسْن | ✅ |
| `Hsn - good 2` (word) | ayah_count | 13 | 13 ← morphology+wbw distinct ayahs | ✅ |
| `Hsn - good 2` (word) | ayah_count vs word_verses_full | 13 | 13 ← word_verses_full.json['Hsn - good 2'] ref count | ✅ |
| `Hsn - good 2` (word) | occurrence_count | 13 | 13 ← morphology+wbw token count | ✅ |
| `Hsn - good 2` (word) | glance counts (surah,ayah,occ,forms) | [9, 13, 13, 9] | [9, 13, 13, 9] ← wbw text_uthmani distinct forms | ✅ |
| `Hsn - good 2` (word) | glance root ayahs/surahs | [177, 50] | [177, 50] ← morphology+wbw all tokens of root حسن | ✅ |
| `Hsn - good 2` (word) | top same-root words | mHsn - good-doers 38; >Hsn - best 36; Hsnp - good 30; Hsn - good 20; >Hsn - do good 19 | mHsn - good-doers 38; >Hsn - best 36; Hsnp - good 30; Hsn - good 20; >Hsn - do good 19 ← word_verses_full ayah counts of same-root notes | ✅ |
| `Hsn - good 2` (word) | top co-occurring words | End - near 5; mAb - place return 5; Eml - do 3; qAl - say 3; Amn - believe 2 | End - near 5; mAb - place return 5; Eml - do 3; qAl - say 3; Amn - believe 2 ← word_verses_full ayah-set intersections (other roots) | ✅ |
| `Hsn - good 2` (word) | top co-occurring roots | allah - God 6; >wb - place return 5; End - near 5; Eml - do 4; >ns - people 3 | allah - God 6; >wb - place return 5; End - near 5; Eml - do 4; >ns - people 3 ← morphology roots per ayah (kept roots) | ✅ |
| `Hsn - good` (word) | surah_count | 16 | 16 ← morphology+wbw: distinct surahs of حسن / حَسَن | ✅ |
| `Hsn - good` (word) | ayah_count | 20 | 20 ← morphology+wbw distinct ayahs | ✅ |
| `Hsn - good` (word) | ayah_count vs word_verses_full | 20 | 20 ← word_verses_full.json['Hsn - good'] ref count | ✅ |
| `Hsn - good` (word) | occurrence_count | 21 | 21 ← morphology+wbw token count | ✅ |
| `Hsn - good` (word) | glance counts (surah,ayah,occ,forms) | [16, 20, 21, 9] | [16, 20, 21, 9] ← wbw text_uthmani distinct forms | ✅ |
| `Hsn - good` (word) | glance root ayahs/surahs | [177, 50] | [177, 50] ← morphology+wbw all tokens of root حسن | ✅ |
| `Hsn - good` (word) | top same-root words | mHsn - good-doers 38; >Hsn - best 36; Hsnp - good 30; >Hsn - do good 19; HsnY - best 17 | mHsn - good-doers 38; >Hsn - best 36; Hsnp - good 30; >Hsn - do good 19; HsnY - best 17 ← word_verses_full ayah counts of same-root notes | ✅ |
| `Hsn - good` (word) | top co-occurring words | >qrD - you loan 6; qrD - loan 6; >jr - reward 5; qAl - say 5; rb - lord 5 | >qrD - you loan 6; qrD - loan 6; >jr - reward 5; qAl - say 5; rb - lord 5 ← word_verses_full ayah-set intersections (other roots) | ✅ |
| `Hsn - good` (word) | top co-occurring roots | allah - God 13; qwm - upright 8; qrD - loan 6; >jr - reward 5; qwl - say 5 | allah - God 13; qwm - upright 8; qrD - loan 6; >jr - reward 5; qwl - say 5 ← morphology roots per ayah (kept roots) | ✅ |
| `ywm - day` (word) | surah_count | 80 | 80 ← morphology+wbw: distinct surahs of يوم / يَوْم | ✅ |
| `ywm - day` (word) | ayah_count | 437 | 437 ← morphology+wbw distinct ayahs | ✅ |
| `ywm - day` (word) | ayah_count vs word_verses_full | 437 | 437 ← word_verses_full.json['ywm - day'] ref count | ✅ |
| `ywm - day` (word) | occurrence_count | 475 | 475 ← morphology+wbw token count | ✅ |
| `ywm - day` (word) | glance counts (surah,ayah,occ,forms) | [80, 437, 475, 51] | [80, 437, 475, 51] ← wbw text_uthmani distinct forms | ✅ |
| `ywm - day` (word) | glance root ayahs/surahs | [437, 80] | [437, 80] ← morphology+wbw all tokens of root يوم | ✅ |
| `ywm - day` (word) | top same-root words | (none) | (none) ← word_verses_full ayah counts of same-root notes | ✅ |
| `ywm - day` (word) | top co-occurring words | qAl - say 95; kAn - is 92; qyAmp - resurrection 70; E*Ab - punishment 51; rb - lord 49 | qAl - say 95; kAn - is 92; qyAmp - resurrection 70; E*Ab - punishment 51; rb - lord 49 ← word_verses_full ayah-set intersections (other roots) | ✅ |
| `ywm - day` (word) | top co-occurring roots | allah - God 132; qwm - upright 104; qwl - say 97; kwn - is 93; >mn - believe 63 | allah - God 132; qwm - upright 104; qwl - say 97; kwn - is 93; >mn - believe 63 ← morphology roots per ayah (kept roots) | ✅ |
| `Ebd - worship` (word) | surah_count | 43 | 43 ← morphology+wbw: distinct surahs of عبد / عَبَدَ | ✅ |
| `Ebd - worship` (word) | ayah_count | 111 | 111 ← morphology+wbw distinct ayahs | ✅ |
| `Ebd - worship` (word) | ayah_count vs word_verses_full | 111 | 111 ← word_verses_full.json['Ebd - worship'] ref count | ✅ |
| `Ebd - worship` (word) | occurrence_count | 122 | 122 ← morphology+wbw token count | ✅ |
| `Ebd - worship` (word) | glance counts (surah,ayah,occ,forms) | [43, 111, 122, 44] | [43, 111, 122, 44] ← wbw text_uthmani distinct forms | ✅ |
| `Ebd - worship` (word) | glance root ayahs/surahs | [251, 57] | [251, 57] ← morphology+wbw all tokens of root عبد | ✅ |
| `Ebd - worship` (word) | top same-root words | Ebd - slaves 126; EAbd - worshippers 11; EbAdt - worship 9 | Ebd - slaves 126; EAbd - worshippers 11; EbAdt - worship 9 ← word_verses_full ayah counts of same-root notes | ✅ |
| `Ebd - worship` (word) | top co-occurring words | qAl - say 51; kAn - is 28; rb - lord 28; dwn - besides 24; qwm - people 16 | qAl - say 51; kAn - is 28; rb - lord 28; dwn - besides 24; qwm - people 16 ← word_verses_full ayah-set intersections (other roots) | ✅ |
| `Ebd - worship` (word) | top co-occurring roots | allah - God 68; qwl - say 51; kwn - is 29; rbb - Lord 28; qwm - upright 25 | allah - God 68; qwl - say 51; kwn - is 29; rbb - Lord 28; qwm - upright 25 ← morphology roots per ayah (kept roots) | ✅ |
| `rHym - merciful` (word) | surah_count | 42 | 42 ← morphology+wbw: distinct surahs of رحم / رَحِيم | ✅ |
| `rHym - merciful` (word) | ayah_count | 116 | 116 ← morphology+wbw distinct ayahs | ✅ |
| `rHym - merciful` (word) | ayah_count vs word_verses_full | 116 | 116 ← word_verses_full.json['rHym - merciful'] ref count | ✅ |
| `rHym - merciful` (word) | occurrence_count | 116 | 116 ← morphology+wbw token count | ✅ |
| `rHym - merciful` (word) | glance counts (surah,ayah,occ,forms) | [42, 116, 116, 12] | [42, 116, 116, 12] ← wbw text_uthmani distinct forms | ✅ |
| `rHym - merciful` (word) | glance root ayahs/surahs | [313, 62] | [313, 62] ← morphology+wbw all tokens of root رحم | ✅ |
| `rHym - merciful` (word) | top same-root words | rHmp - mercy 112; rHmn - gracious 56; rHm - receive mercy 28; >rHAm - wombs 12; rAHm - merciful 6 | rHmp - mercy 112; rHmn - gracious 56; rHm - receive mercy 28; >rHAm - wombs 12; rAHm - merciful 6 ← word_verses_full ayah counts of same-root notes | ✅ |
| `rHym - merciful` (word) | top co-occurring words | gfwr - oft-forgiving 72; rb - lord 30; kAn - is 26; tAb - repent 23; Amn - believe 15 | gfwr - oft-forgiving 72; rb - lord 30; kAn - is 26; tAb - repent 23; Amn - believe 15 ← word_verses_full ayah-set intersections (other roots) | ✅ |
| `rHym - merciful` (word) | top co-occurring roots | gfr - oft-forgiving 76; allah - God 74; rbb - Lord 31; kwn - is 26; twb - repent 26 | gfr - oft-forgiving 76; allah - God 74; rbb - Lord 31; kwn - is 26; twb - repent 26 ← morphology roots per ayah (kept roots) | ✅ |
| `rb - lord` (word) | surah_count | 94 | 94 ← morphology+wbw: distinct surahs of ربب / رَبّ | ✅ |
| `rb - lord` (word) | ayah_count | 866 | 866 ← morphology+wbw distinct ayahs | ✅ |
| `rb - lord` (word) | ayah_count vs word_verses_full | 866 | 866 ← word_verses_full.json['rb - lord'] ref count | ✅ |
| `rb - lord` (word) | occurrence_count | 975 | 975 ← morphology+wbw token count | ✅ |
| `rb - lord` (word) | glance counts (surah,ayah,occ,forms) | [94, 866, 975, 170] | [94, 866, 975, 170] ← wbw text_uthmani distinct forms | ✅ |
| `rb - lord` (word) | glance root ayahs/surahs | [871, 94] | [871, 94] ← morphology+wbw all tokens of root ربب | ✅ |
| `rb - lord` (word) | top same-root words | (none) | (none) ← word_verses_full ayah counts of same-root notes | ✅ |
| `rb - lord` (word) | top co-occurring words | qAl - say 320; kAn - is 154; Amn - believe 90; qwm - people 67; End - near 61 | qAl - say 320; kAn - is 154; Amn - believe 90; qwm - people 67; End - near 61 ← word_verses_full ayah-set intersections (other roots) | ✅ |
| `rb - lord` (word) | top co-occurring roots | qwl - say 327; allah - God 194; kwn - is 155; Elm - knowledge 128; >mn - believe 112 | qwl - say 327; allah - God 194; kwn - is 155; Elm - knowledge 128; >mn - believe 112 ← morphology roots per ayah (kept roots) | ✅ |
| `Hsn - good` (root) | surah_count | 50 | 50 ← morphology+wbw distinct surahs | ✅ |
| `Hsn - good` (root) | ayah_count | 177 | 177 ← morphology+wbw distinct ayahs | ✅ |
| `Hsn - good` (root) | occurrence_count | 194 | 194 ← morphology+wbw token count | ✅ |
| `Hsn - good` (root) | word_count | 9 | 9 ← Words/*.md with root_ar == arabic_root | ✅ |
| `Hsn - good` (root) | glance counts (surah,ayah,occ) | [50, 177, 194] | [50, 177, 194] ← same as front matter | ✅ |
| `Hsn - good` (root) | glance lemmas (corpus, notes[, covered ayahs]) | [11, 9, 175] | [11, 9, 175] ← distinct (root,lemma); union of word refs | ✅ |
| `Hsn - good` (root) | top words of root | mHsn - good-doers 38; >Hsn - best 36; Hsnp - good 30; Hsn - good 20; >Hsn - do good 19 | mHsn - good-doers 38; >Hsn - best 36; Hsnp - good 30; Hsn - good 20; >Hsn - do good 19 ← word_verses_full ayah counts | ✅ |
| `Hsn - good` (root) | top co-occurring words | qAl - say 40; kAn - is 34; rb - lord 29; Eml - do 25; >jr - reward 22 | qAl - say 40; kAn - is 34; rb - lord 29; Eml - do 25; >jr - reward 22 ← word_verses_full intersections with root's ayahs (other roots) | ✅ |
| `Hsn - good` (root) | top co-occurring roots | allah - God 85; qwl - say 41; kwn - is 36; Eml - do 31; rbb - Lord 29 | allah - God 85; qwl - say 41; kwn - is 36; Eml - do 31; rbb - Lord 29 ← morphology roots per ayah (kept roots) | ✅ |
| `allah - God` (root) | surah_count | 85 | 85 ← morphology+wbw distinct surahs | ✅ |
| `allah - God` (root) | ayah_count | 1825 | 1825 ← morphology+wbw distinct ayahs | ✅ |
| `allah - God` (root) | occurrence_count | 2704 | 2704 ← morphology+wbw token count | ✅ |
| `allah - God` (root) | word_count | 0 | 0 ← Words/*.md with root_ar == arabic_root | ✅ |
| `allah - God` (root) | glance counts (surah,ayah,occ) | [85, 1825, 2704] | [85, 1825, 2704] ← same as front matter | ✅ |
| `allah - God` (root) | glance lemmas (corpus, notes[, covered ayahs]) | [1, 0] | [1, 0] ← distinct (root,lemma); union of word refs | ✅ |
| `allah - God` (root) | top words of root | (none) | (none) ← word_verses_full ayah counts | ✅ |
| `allah - God` (root) | top co-occurring words | qAl - say 471; kAn - is 428; Amn - believe 252; >rD - earth 211; Elm - know 205 | qAl - say 471; kAn - is 428; Amn - believe 252; >rD - earth 211; Elm - know 205 ← word_verses_full intersections with root's ayahs (other roots) | ✅ |
| `allah - God` (root) | top co-occurring roots | qwl - say 486; kwn - is 433; Elm - knowledge 403; >mn - believe 368; $y> - thing 276 | qwl - say 486; kwn - is 433; Elm - knowledge 403; >mn - believe 368; $y> - thing 276 ← morphology roots per ayah (kept roots) | ✅ |
| `$TT - exceed just limit` (root) | surah_count | 3 | 3 ← morphology+wbw distinct surahs | ✅ |
| `$TT - exceed just limit` (root) | ayah_count | 3 | 3 ← morphology+wbw distinct ayahs | ✅ |
| `$TT - exceed just limit` (root) | occurrence_count | 3 | 3 ← morphology+wbw token count | ✅ |
| `$TT - exceed just limit` (root) | word_count | 0 | 0 ← Words/*.md with root_ar == arabic_root | ✅ |
| `$TT - exceed just limit` (root) | glance counts (surah,ayah,occ) | [3, 3, 3] | [3, 3, 3] ← same as front matter | ✅ |
| `$TT - exceed just limit` (root) | glance lemmas (corpus, notes[, covered ayahs]) | [2, 0] | [2, 0] ← distinct (root,lemma); union of word refs | ✅ |
| `$TT - exceed just limit` (root) | top words of root | (none) | (none) ← word_verses_full ayah counts | ✅ |
| `$TT - exceed just limit` (root) | top co-occurring words | qAl - say 3; <lh - god 1; >rD - earth 1; Hkm - judge 1; Hq - truth 1 | qAl - say 3; <lh - god 1; >rD - earth 1; Hkm - judge 1; Hq - truth 1 ← word_verses_full intersections with root's ayahs (other roots) | ✅ |
| `$TT - exceed just limit` (root) | top co-occurring roots | qwl - say 3; >lh - god 1; >rD - earth 1; Hkm - all-wise 1; Hqq - truth 1 | qwl - say 3; >lh - god 1; >rD - earth 1; Hkm - all-wise 1; Hqq - truth 1 ← morphology roots per ayah (kept roots) | ✅ |
| `rbb - Lord` (root) | surah_count | 94 | 94 ← morphology+wbw distinct surahs | ✅ |
| `rbb - Lord` (root) | ayah_count | 871 | 871 ← morphology+wbw distinct ayahs | ✅ |
| `rbb - Lord` (root) | occurrence_count | 980 | 980 ← morphology+wbw token count | ✅ |
| `rbb - Lord` (root) | word_count | 1 | 1 ← Words/*.md with root_ar == arabic_root | ✅ |
| `rbb - Lord` (root) | glance counts (surah,ayah,occ) | [94, 871, 980] | [94, 871, 980] ← same as front matter | ✅ |
| `rbb - Lord` (root) | glance lemmas (corpus, notes[, covered ayahs]) | [4, 1, 866] | [4, 1, 866] ← distinct (root,lemma); union of word refs | ✅ |
| `rbb - Lord` (root) | top words of root | rb - lord 866 | rb - lord 866 ← word_verses_full ayah counts | ✅ |
| `rbb - Lord` (root) | top co-occurring words | qAl - say 321; kAn - is 158; Amn - believe 90; qwm - people 67; End - near 61 | qAl - say 321; kAn - is 158; Amn - believe 90; qwm - people 67; End - near 61 ← word_verses_full intersections with root's ayahs (other roots) | ✅ |
| `rbb - Lord` (root) | top co-occurring roots | qwl - say 329; allah - God 198; kwn - is 159; Elm - knowledge 129; >mn - believe 112 | qwl - say 329; allah - God 198; kwn - is 159; Elm - knowledge 129; >mn - believe 112 ← morphology roots per ayah (kept roots) | ✅ |

**Result: 156 / 156 checks pass across the 10 notes** (and 44,803 / 44,803 across all 2,861 notes with `--all`).

<details>
<summary>Every check for the 10 notes (156 rows — adds front-matter, filename, tag and no-wikilink checks)</summary>

| Note | Field | In note | Source data (location → value) | OK? |
|---|---|---|---|---|
| `Hsn - good 2` (word) | type/tags/cssclasses | word\|[word, meaning]\|[ishara-word] | word\|[word, meaning]\|[ishara-word] ← template | ✅ |
| `Hsn - good 2` (word) | slug==filename | Hsn - good 2 | Hsn - good 2 ← filename | ✅ |
| `Hsn - good 2` (word) | root (BW head) | Hsn | Hsn ← Roots/Hsn - good.md slug head | ✅ |
| `Hsn - good 2` (word) | root_ar in corpus | True | True ← quran-morphology.txt ROOT | ✅ |
| `Hsn - good 2` (word) | surah_count | 9 | 9 ← morphology+wbw: distinct surahs of حسن / حُسْن | ✅ |
| `Hsn - good 2` (word) | ayah_count | 13 | 13 ← morphology+wbw distinct ayahs | ✅ |
| `Hsn - good 2` (word) | ayah_count vs word_verses_full | 13 | 13 ← word_verses_full.json['Hsn - good 2'] ref count | ✅ |
| `Hsn - good 2` (word) | ayah set | True | True ← word_verses_full refs == morphology ayahs | ✅ |
| `Hsn - good 2` (word) | occurrence_count | 13 | 13 ← morphology+wbw token count | ✅ |
| `Hsn - good 2` (word) | glance counts (surah,ayah,occ,forms) | [9, 13, 13, 9] | [9, 13, 13, 9] ← wbw text_uthmani distinct forms | ✅ |
| `Hsn - good 2` (word) | glance root ayahs/surahs | [177, 50] | [177, 50] ← morphology+wbw all tokens of root حسن | ✅ |
| `Hsn - good 2` (word) | top same-root words | mHsn - good-doers 38 … | mHsn - good-doers 38 … ← word_verses_full ayah counts of same-root notes (5/5 entries + counts identical) | ✅ |
| `Hsn - good 2` (word) | top co-occurring words | End - near 5 … | End - near 5 … ← word_verses_full ayah-set intersections (other roots) (5/5 entries + counts identical) | ✅ |
| `Hsn - good 2` (word) | top co-occurring roots | allah - God 6 … | allah - God 6 … ← morphology roots per ayah (kept roots) (5/5 entries + counts identical) | ✅ |
| `Hsn - good 2` (word) | no new wikilinks in glance | False | False ← text scan | ✅ |
| `Hsn - good 2` (word) | no zero-padded numbers in prose | False | False ← regex scan | ✅ |
| `Hsn - good` (word) | type/tags/cssclasses | word\|[word, meaning]\|[ishara-word] | word\|[word, meaning]\|[ishara-word] ← template | ✅ |
| `Hsn - good` (word) | slug==filename | Hsn - good | Hsn - good ← filename | ✅ |
| `Hsn - good` (word) | root (BW head) | Hsn | Hsn ← Roots/Hsn - good.md slug head | ✅ |
| `Hsn - good` (word) | root_ar in corpus | True | True ← quran-morphology.txt ROOT | ✅ |
| `Hsn - good` (word) | surah_count | 16 | 16 ← morphology+wbw: distinct surahs of حسن / حَسَن | ✅ |
| `Hsn - good` (word) | ayah_count | 20 | 20 ← morphology+wbw distinct ayahs | ✅ |
| `Hsn - good` (word) | ayah_count vs word_verses_full | 20 | 20 ← word_verses_full.json['Hsn - good'] ref count | ✅ |
| `Hsn - good` (word) | ayah set | True | True ← word_verses_full refs == morphology ayahs | ✅ |
| `Hsn - good` (word) | occurrence_count | 21 | 21 ← morphology+wbw token count | ✅ |
| `Hsn - good` (word) | glance counts (surah,ayah,occ,forms) | [16, 20, 21, 9] | [16, 20, 21, 9] ← wbw text_uthmani distinct forms | ✅ |
| `Hsn - good` (word) | glance root ayahs/surahs | [177, 50] | [177, 50] ← morphology+wbw all tokens of root حسن | ✅ |
| `Hsn - good` (word) | top same-root words | mHsn - good-doers 38 … | mHsn - good-doers 38 … ← word_verses_full ayah counts of same-root notes (5/5 entries + counts identical) | ✅ |
| `Hsn - good` (word) | top co-occurring words | >qrD - you loan 6 … | >qrD - you loan 6 … ← word_verses_full ayah-set intersections (other roots) (5/5 entries + counts identical) | ✅ |
| `Hsn - good` (word) | top co-occurring roots | allah - God 13 … | allah - God 13 … ← morphology roots per ayah (kept roots) (5/5 entries + counts identical) | ✅ |
| `Hsn - good` (word) | no new wikilinks in glance | False | False ← text scan | ✅ |
| `Hsn - good` (word) | no zero-padded numbers in prose | False | False ← regex scan | ✅ |
| `ywm - day` (word) | type/tags/cssclasses | word\|[word, meaning]\|[ishara-word] | word\|[word, meaning]\|[ishara-word] ← template | ✅ |
| `ywm - day` (word) | slug==filename | ywm - day | ywm - day ← filename | ✅ |
| `ywm - day` (word) | root (BW head) | ywm | ywm ← Roots/ywm - day.md slug head | ✅ |
| `ywm - day` (word) | root_ar in corpus | True | True ← quran-morphology.txt ROOT | ✅ |
| `ywm - day` (word) | surah_count | 80 | 80 ← morphology+wbw: distinct surahs of يوم / يَوْم | ✅ |
| `ywm - day` (word) | ayah_count | 437 | 437 ← morphology+wbw distinct ayahs | ✅ |
| `ywm - day` (word) | ayah_count vs word_verses_full | 437 | 437 ← word_verses_full.json['ywm - day'] ref count | ✅ |
| `ywm - day` (word) | ayah set | True | True ← word_verses_full refs == morphology ayahs | ✅ |
| `ywm - day` (word) | occurrence_count | 475 | 475 ← morphology+wbw token count | ✅ |
| `ywm - day` (word) | glance counts (surah,ayah,occ,forms) | [80, 437, 475, 51] | [80, 437, 475, 51] ← wbw text_uthmani distinct forms | ✅ |
| `ywm - day` (word) | glance root ayahs/surahs | [437, 80] | [437, 80] ← morphology+wbw all tokens of root يوم | ✅ |
| `ywm - day` (word) | top same-root words | (none) | (none) ← word_verses_full ayah counts of same-root notes | ✅ |
| `ywm - day` (word) | top co-occurring words | qAl - say 95 … | qAl - say 95 … ← word_verses_full ayah-set intersections (other roots) (5/5 entries + counts identical) | ✅ |
| `ywm - day` (word) | top co-occurring roots | allah - God 132 … | allah - God 132 … ← morphology roots per ayah (kept roots) (5/5 entries + counts identical) | ✅ |
| `ywm - day` (word) | no new wikilinks in glance | False | False ← text scan | ✅ |
| `ywm - day` (word) | no zero-padded numbers in prose | False | False ← regex scan | ✅ |
| `Ebd - worship` (word) | type/tags/cssclasses | word\|[word, meaning]\|[ishara-word] | word\|[word, meaning]\|[ishara-word] ← template | ✅ |
| `Ebd - worship` (word) | slug==filename | Ebd - worship | Ebd - worship ← filename | ✅ |
| `Ebd - worship` (word) | root (BW head) | Ebd | Ebd ← Roots/Ebd - worship.md slug head | ✅ |
| `Ebd - worship` (word) | root_ar in corpus | True | True ← quran-morphology.txt ROOT | ✅ |
| `Ebd - worship` (word) | surah_count | 43 | 43 ← morphology+wbw: distinct surahs of عبد / عَبَدَ | ✅ |
| `Ebd - worship` (word) | ayah_count | 111 | 111 ← morphology+wbw distinct ayahs | ✅ |
| `Ebd - worship` (word) | ayah_count vs word_verses_full | 111 | 111 ← word_verses_full.json['Ebd - worship'] ref count | ✅ |
| `Ebd - worship` (word) | ayah set | True | True ← word_verses_full refs == morphology ayahs | ✅ |
| `Ebd - worship` (word) | occurrence_count | 122 | 122 ← morphology+wbw token count | ✅ |
| `Ebd - worship` (word) | glance counts (surah,ayah,occ,forms) | [43, 111, 122, 44] | [43, 111, 122, 44] ← wbw text_uthmani distinct forms | ✅ |
| `Ebd - worship` (word) | glance root ayahs/surahs | [251, 57] | [251, 57] ← morphology+wbw all tokens of root عبد | ✅ |
| `Ebd - worship` (word) | top same-root words | Ebd - slaves 126; EAbd - worshippers 11; EbAdt - worship 9 | Ebd - slaves 126; EAbd - worshippers 11; EbAdt - worship 9 ← word_verses_full ayah counts of same-root notes | ✅ |
| `Ebd - worship` (word) | top co-occurring words | qAl - say 51 … | qAl - say 51 … ← word_verses_full ayah-set intersections (other roots) (5/5 entries + counts identical) | ✅ |
| `Ebd - worship` (word) | top co-occurring roots | allah - God 68 … | allah - God 68 … ← morphology roots per ayah (kept roots) (5/5 entries + counts identical) | ✅ |
| `Ebd - worship` (word) | no new wikilinks in glance | False | False ← text scan | ✅ |
| `Ebd - worship` (word) | no zero-padded numbers in prose | False | False ← regex scan | ✅ |
| `rHym - merciful` (word) | type/tags/cssclasses | word\|[word, meaning]\|[ishara-word] | word\|[word, meaning]\|[ishara-word] ← template | ✅ |
| `rHym - merciful` (word) | slug==filename | rHym - merciful | rHym - merciful ← filename | ✅ |
| `rHym - merciful` (word) | root (BW head) | rHm | rHm ← Roots/rHm - mercy.md slug head | ✅ |
| `rHym - merciful` (word) | root_ar in corpus | True | True ← quran-morphology.txt ROOT | ✅ |
| `rHym - merciful` (word) | surah_count | 42 | 42 ← morphology+wbw: distinct surahs of رحم / رَحِيم | ✅ |
| `rHym - merciful` (word) | ayah_count | 116 | 116 ← morphology+wbw distinct ayahs | ✅ |
| `rHym - merciful` (word) | ayah_count vs word_verses_full | 116 | 116 ← word_verses_full.json['rHym - merciful'] ref count | ✅ |
| `rHym - merciful` (word) | ayah set | True | True ← word_verses_full refs == morphology ayahs | ✅ |
| `rHym - merciful` (word) | occurrence_count | 116 | 116 ← morphology+wbw token count | ✅ |
| `rHym - merciful` (word) | glance counts (surah,ayah,occ,forms) | [42, 116, 116, 12] | [42, 116, 116, 12] ← wbw text_uthmani distinct forms | ✅ |
| `rHym - merciful` (word) | glance root ayahs/surahs | [313, 62] | [313, 62] ← morphology+wbw all tokens of root رحم | ✅ |
| `rHym - merciful` (word) | top same-root words | rHmp - mercy 112 … | rHmp - mercy 112 … ← word_verses_full ayah counts of same-root notes (5/5 entries + counts identical) | ✅ |
| `rHym - merciful` (word) | top co-occurring words | gfwr - oft-forgiving 72 … | gfwr - oft-forgiving 72 … ← word_verses_full ayah-set intersections (other roots) (5/5 entries + counts identical) | ✅ |
| `rHym - merciful` (word) | top co-occurring roots | gfr - oft-forgiving 76 … | gfr - oft-forgiving 76 … ← morphology roots per ayah (kept roots) (5/5 entries + counts identical) | ✅ |
| `rHym - merciful` (word) | no new wikilinks in glance | False | False ← text scan | ✅ |
| `rHym - merciful` (word) | no zero-padded numbers in prose | False | False ← regex scan | ✅ |
| `rb - lord` (word) | type/tags/cssclasses | word\|[word, meaning]\|[ishara-word] | word\|[word, meaning]\|[ishara-word] ← template | ✅ |
| `rb - lord` (word) | slug==filename | rb - lord | rb - lord ← filename | ✅ |
| `rb - lord` (word) | root (BW head) | rbb | rbb ← Roots/rbb - Lord.md slug head | ✅ |
| `rb - lord` (word) | root_ar in corpus | True | True ← quran-morphology.txt ROOT | ✅ |
| `rb - lord` (word) | surah_count | 94 | 94 ← morphology+wbw: distinct surahs of ربب / رَبّ | ✅ |
| `rb - lord` (word) | ayah_count | 866 | 866 ← morphology+wbw distinct ayahs | ✅ |
| `rb - lord` (word) | ayah_count vs word_verses_full | 866 | 866 ← word_verses_full.json['rb - lord'] ref count | ✅ |
| `rb - lord` (word) | ayah set | True | True ← word_verses_full refs == morphology ayahs | ✅ |
| `rb - lord` (word) | occurrence_count | 975 | 975 ← morphology+wbw token count | ✅ |
| `rb - lord` (word) | glance counts (surah,ayah,occ,forms) | [94, 866, 975, 170] | [94, 866, 975, 170] ← wbw text_uthmani distinct forms | ✅ |
| `rb - lord` (word) | glance root ayahs/surahs | [871, 94] | [871, 94] ← morphology+wbw all tokens of root ربب | ✅ |
| `rb - lord` (word) | top same-root words | (none) | (none) ← word_verses_full ayah counts of same-root notes | ✅ |
| `rb - lord` (word) | top co-occurring words | qAl - say 320 … | qAl - say 320 … ← word_verses_full ayah-set intersections (other roots) (5/5 entries + counts identical) | ✅ |
| `rb - lord` (word) | top co-occurring roots | qwl - say 327 … | qwl - say 327 … ← morphology roots per ayah (kept roots) (5/5 entries + counts identical) | ✅ |
| `rb - lord` (word) | no new wikilinks in glance | False | False ← text scan | ✅ |
| `rb - lord` (word) | no zero-padded numbers in prose | False | False ← regex scan | ✅ |
| `Hsn - good` (root) | type/tags/cssclasses | root\|[root, meaning]\|[ishara-root] | root\|[root, meaning]\|[ishara-root] ← template | ✅ |
| `Hsn - good` (root) | slug==filename | Hsn - good | Hsn - good ← filename | ✅ |
| `Hsn - good` (root) | root (BW head) | Hsn | Hsn ← Buckwalter of arabic_root | ✅ |
| `Hsn - good` (root) | slug head == BW | Hsn | Hsn ← Buckwalter of arabic_root | ✅ |
| `Hsn - good` (root) | surah_count | 50 | 50 ← morphology+wbw distinct surahs | ✅ |
| `Hsn - good` (root) | ayah_count | 177 | 177 ← morphology+wbw distinct ayahs | ✅ |
| `Hsn - good` (root) | occurrence_count | 194 | 194 ← morphology+wbw token count | ✅ |
| `Hsn - good` (root) | word_count | 9 | 9 ← Words/*.md with root_ar == arabic_root | ✅ |
| `Hsn - good` (root) | glance counts (surah,ayah,occ) | [50, 177, 194] | [50, 177, 194] ← same as front matter | ✅ |
| `Hsn - good` (root) | glance lemmas (corpus, notes[, covered ayahs]) | [11, 9, 175] | [11, 9, 175] ← distinct (root,lemma); union of word refs | ✅ |
| `Hsn - good` (root) | top words of root | mHsn - good-doers 38 … | mHsn - good-doers 38 … ← word_verses_full ayah counts (5/5 entries + counts identical) | ✅ |
| `Hsn - good` (root) | top co-occurring words | qAl - say 40; kAn - is 34; rb - lord 29; Eml - do 25; >jr - reward 22 | qAl - say 40; kAn - is 34; rb - lord 29; Eml - do 25; >jr - reward 22 ← word_verses_full intersections with root's ayahs (other roots) | ✅ |
| `Hsn - good` (root) | top co-occurring roots | allah - God 85; qwl - say 41; kwn - is 36; Eml - do 31; rbb - Lord 29 | allah - God 85; qwl - say 41; kwn - is 36; Eml - do 31; rbb - Lord 29 ← morphology roots per ayah (kept roots) | ✅ |
| `Hsn - good` (root) | no new wikilinks in glance | False | False ← text scan | ✅ |
| `Hsn - good` (root) | no zero-padded numbers in prose | False | False ← regex scan | ✅ |
| `allah - God` (root) | type/tags/cssclasses | root\|[root, meaning]\|[ishara-root] | root\|[root, meaning]\|[ishara-root] ← template | ✅ |
| `allah - God` (root) | slug==filename | allah - God | allah - God ← filename | ✅ |
| `allah - God` (root) | root (BW head) | allah | allah ← Buckwalter of arabic_root | ✅ |
| `allah - God` (root) | slug head == BW | allah | allah ← Buckwalter of arabic_root | ✅ |
| `allah - God` (root) | surah_count | 85 | 85 ← morphology+wbw distinct surahs | ✅ |
| `allah - God` (root) | ayah_count | 1825 | 1825 ← morphology+wbw distinct ayahs | ✅ |
| `allah - God` (root) | occurrence_count | 2704 | 2704 ← morphology+wbw token count | ✅ |
| `allah - God` (root) | word_count | 0 | 0 ← Words/*.md with root_ar == arabic_root | ✅ |
| `allah - God` (root) | glance counts (surah,ayah,occ) | [85, 1825, 2704] | [85, 1825, 2704] ← same as front matter | ✅ |
| `allah - God` (root) | glance lemmas (corpus, notes[, covered ayahs]) | [1, 0] | [1, 0] ← distinct (root,lemma); union of word refs | ✅ |
| `allah - God` (root) | top words of root | (none) | (none) ← word_verses_full ayah counts | ✅ |
| `allah - God` (root) | top co-occurring words | qAl - say 471 … | qAl - say 471 … ← word_verses_full intersections with root's ayahs (other roots) (5/5 entries + counts identical) | ✅ |
| `allah - God` (root) | top co-occurring roots | qwl - say 486 … | qwl - say 486 … ← morphology roots per ayah (kept roots) (5/5 entries + counts identical) | ✅ |
| `allah - God` (root) | no new wikilinks in glance | False | False ← text scan | ✅ |
| `allah - God` (root) | no zero-padded numbers in prose | False | False ← regex scan | ✅ |
| `$TT - exceed just limit` (root) | type/tags/cssclasses | root\|[root, meaning]\|[ishara-root] | root\|[root, meaning]\|[ishara-root] ← template | ✅ |
| `$TT - exceed just limit` (root) | slug==filename | $TT - exceed just limit | $TT - exceed just limit ← filename | ✅ |
| `$TT - exceed just limit` (root) | root (BW head) | $TT | $TT ← Buckwalter of arabic_root | ✅ |
| `$TT - exceed just limit` (root) | slug head == BW | $TT | $TT ← Buckwalter of arabic_root | ✅ |
| `$TT - exceed just limit` (root) | surah_count | 3 | 3 ← morphology+wbw distinct surahs | ✅ |
| `$TT - exceed just limit` (root) | ayah_count | 3 | 3 ← morphology+wbw distinct ayahs | ✅ |
| `$TT - exceed just limit` (root) | occurrence_count | 3 | 3 ← morphology+wbw token count | ✅ |
| `$TT - exceed just limit` (root) | word_count | 0 | 0 ← Words/*.md with root_ar == arabic_root | ✅ |
| `$TT - exceed just limit` (root) | glance counts (surah,ayah,occ) | [3, 3, 3] | [3, 3, 3] ← same as front matter | ✅ |
| `$TT - exceed just limit` (root) | glance lemmas (corpus, notes[, covered ayahs]) | [2, 0] | [2, 0] ← distinct (root,lemma); union of word refs | ✅ |
| `$TT - exceed just limit` (root) | top words of root | (none) | (none) ← word_verses_full ayah counts | ✅ |
| `$TT - exceed just limit` (root) | top co-occurring words | qAl - say 3; <lh - god 1; >rD - earth 1; Hkm - judge 1; Hq - truth 1 | qAl - say 3; <lh - god 1; >rD - earth 1; Hkm - judge 1; Hq - truth 1 ← word_verses_full intersections with root's ayahs (other roots) | ✅ |
| `$TT - exceed just limit` (root) | top co-occurring roots | qwl - say 3 … | qwl - say 3 … ← morphology roots per ayah (kept roots) (5/5 entries + counts identical) | ✅ |
| `$TT - exceed just limit` (root) | no new wikilinks in glance | False | False ← text scan | ✅ |
| `$TT - exceed just limit` (root) | no zero-padded numbers in prose | False | False ← regex scan | ✅ |
| `rbb - Lord` (root) | type/tags/cssclasses | root\|[root, meaning]\|[ishara-root] | root\|[root, meaning]\|[ishara-root] ← template | ✅ |
| `rbb - Lord` (root) | slug==filename | rbb - Lord | rbb - Lord ← filename | ✅ |
| `rbb - Lord` (root) | root (BW head) | rbb | rbb ← Buckwalter of arabic_root | ✅ |
| `rbb - Lord` (root) | slug head == BW | rbb | rbb ← Buckwalter of arabic_root | ✅ |
| `rbb - Lord` (root) | surah_count | 94 | 94 ← morphology+wbw distinct surahs | ✅ |
| `rbb - Lord` (root) | ayah_count | 871 | 871 ← morphology+wbw distinct ayahs | ✅ |
| `rbb - Lord` (root) | occurrence_count | 980 | 980 ← morphology+wbw token count | ✅ |
| `rbb - Lord` (root) | word_count | 1 | 1 ← Words/*.md with root_ar == arabic_root | ✅ |
| `rbb - Lord` (root) | glance counts (surah,ayah,occ) | [94, 871, 980] | [94, 871, 980] ← same as front matter | ✅ |
| `rbb - Lord` (root) | glance lemmas (corpus, notes[, covered ayahs]) | [4, 1, 866] | [4, 1, 866] ← distinct (root,lemma); union of word refs | ✅ |
| `rbb - Lord` (root) | top words of root | rb - lord 866 | rb - lord 866 ← word_verses_full ayah counts | ✅ |
| `rbb - Lord` (root) | top co-occurring words | qAl - say 321 … | qAl - say 321 … ← word_verses_full intersections with root's ayahs (other roots) (5/5 entries + counts identical) | ✅ |
| `rbb - Lord` (root) | top co-occurring roots | qwl - say 329 … | qwl - say 329 … ← morphology roots per ayah (kept roots) (5/5 entries + counts identical) | ✅ |
| `rbb - Lord` (root) | no new wikilinks in glance | False | False ← text scan | ✅ |
| `rbb - Lord` (root) | no zero-padded numbers in prose | False | False ← regex scan | ✅ |

</details>

## ⚠️ Limitations

1. **Co-occurrence is raw, not normalised.** "Same ayah" lists rank by shared-ayah count as specified, so very frequent
   items (`qAl - say`, `kAn - is`, `Amn - believe`, `allah - God`) dominate many lists. It shows *what appears alongside*,
   not *what is semantically related*. A lift/PMI ranking would surface more specific neighbours; it was not applied.
2. **Vault and web disagree on root counts (pre-existing).** Front-matter/*At a glance* root counts are corpus-wide (all
   lemmas of the root). The web panel derives root counts only from linked word notes, so it is lower for **725 of 973
   roots** (never higher), e.g. `rbb - Lord` 871 vs 866 ayahs, and `allah - God` shows **0** in the web (no linked words)
   against 1,825. Left unchanged because `NotePanel` behaviour was out of scope. Fix would be to have the exporter read the
   root counts from front matter; this changes the numbers users see, so it needs your call.
3. **`occurrence_count`, not `verse_count`.** `ayah_count` already is the number of verses, so a second `verse_count` would
   duplicate it. The brief's "(occurrences)" meant token occurrences, hence `occurrence_count`. Trivial to rename.
4. **Surah-hub contents changed** (determinism fix): hubs now list each surah's most frequent words by true count. 274
   surah→word links were dropped and 684 added, plus 42 surah→`allah - God` links. Counts stay at 25 words per hub, so the
   wikilink total is unchanged.
5. **Not viewed in a browser.** The label UI is verified by `tsc`, `oxlint`, `vite build`, and exact parity with the audit,
   not by looking at it; there is no screenshot (see the TODO at the top). The Arabic lemma is wrapped in a
   `dir="rtl" lang="ar"` span with the existing Arabic font variable.
6. **Obsidian was not opened.** `cssclasses` have no matching CSS snippet yet, and no Bases view was created, so those
   properties enable Bases/graph colouring but nothing uses them. `aliases` are untested in the quick switcher. Existing
   graph colour groups (`path:` / `tag:`) are unchanged.
7. **`allah - God` is a vault special case.** Its `arabic_root: "الله"` is a name hub, not the corpus root (`أله`), so Word
   notes never carry a `root_ar` for it and its Root note says "0 with a word note here".
8. **Duplicate basenames pre-exist.** A Root and a Word can share a slug (`Hsn - good`). Related lists name items in plain
   text, so the section heading says which kind they are.
9. **Cached data only.** `data/` (gitignored) was used as given; nothing was fetched. `word_verses_full.json` and
   `gloss_urdu_map.json` are regenerated by the builder and not committed.
10. **No repo `AGENTS.md`.** The worktree has none, so the preferences in the task brief were applied directly.

## 🚀 Reproduce

```bash
python3 scripts/build_full_quran_vault.py        # cached data only; ~7 s
python3 scripts/export_web_graph.py              # ~5 s
python3 scripts/audit_search_labels.py           # exit 1 if identical labels remain
python3 scripts/verify_kb_notes.py --all         # recompute every note's numbers from raw data
python3 scripts/kb_stats.py                      # the before/after table's numbers
npm --prefix web run lint && npm --prefix web run build
```

Running the first two twice and hashing `vault/` and `web/public/data/` gives identical results both times.
