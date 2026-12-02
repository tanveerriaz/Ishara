/**
 * Search-result labels. Two results of the same node type must never display identically.
 *
 * Ladder (each rung is applied only to docs whose label still collides):
 *   0. meaning                      "good"
 *   1. meaning · BW                 "good · Hsn"          (Buckwalter head of the slug)
 *   2. meaning · BW · lemma         "good · Hsn · حَسَن"    (Arabic lemma from vault front matter)
 *   3. meaning · BW · lemma · sense "good · Hsn · حَسَن · 2" (sense number from the slug suffix)
 *
 * Keep in lock-step with scripts/audit_search_labels.py (`python3 scripts/audit_search_labels.py`),
 * which fails when any identical labels remain. This module never touches ranking.
 */
import { displaySlug } from './display.ts'
import type { SearchDoc } from './types.ts'

export type LabelParts = {
  meaning: string
  /** Buckwalter head, only when needed to disambiguate. */
  bw?: string
  /** Arabic lemma, only when still needed after the BW head. */
  lemma?: string
  /** 1-based sense number from the slug suffix, only when still needed after the lemma. */
  sense?: number
}

/** English meaning label for a search doc (unpadded surah; gloss for word/root). */
export function searchDisplayLabel(r: Pick<SearchDoc, 'label' | 'title' | 'slug'>): string {
  return displaySlug(r.label || r.title || r.slug).trim()
}

/** Buckwalter / slug head before ` - ` (e.g. wqt from `wqt - time`). */
function slugBw(slug: string): string {
  const i = slug.indexOf(' - ')
  return (i > 0 ? slug.slice(0, i) : slug).trim()
}

/** `Hsn - good` → 1, `Hsn - good 2` → 2 (suffix appended by the vault's unique_slug). */
function senseNumber(slug: string): number {
  const m = slug.match(/\s(\d+)$/)
  return m ? Number(m[1]) : 1
}

/** Plain-text form of a label (what the user reads, and what the audit compares). */
export function labelText(p: LabelParts): string {
  const out = [p.meaning]
  if (p.bw) out.push(p.bw)
  if (p.lemma) out.push(p.lemma)
  if (p.sense != null) out.push(String(p.sense))
  return out.join(' · ')
}

function groupKey(doc: SearchDoc, p: LabelParts): string {
  return `${doc.type}::${labelText(p).normalize('NFC').toLowerCase()}`
}

function collidingKeys(docs: SearchDoc[], parts: Map<string, LabelParts>): Set<string> {
  const counts = new Map<string, number>()
  for (const d of docs) {
    const key = groupKey(d, parts.get(d.id)!)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const out = new Set<string>()
  for (const [key, n] of counts) {
    if (n > 1) out.add(key)
  }
  return out
}

/** id → label parts for every doc. Cheap: a handful of linear passes over the index. */
export function buildResultLabels(docs: SearchDoc[]): Map<string, LabelParts> {
  const parts = new Map<string, LabelParts>()
  for (const d of docs) parts.set(d.id, { meaning: searchDisplayLabel(d) })

  let hot = collidingKeys(docs, parts)
  for (const d of docs) {
    const p = parts.get(d.id)!
    if (!hot.has(groupKey(d, p))) continue
    const bw = slugBw(d.slug)
    if (bw && bw.toLowerCase() !== p.meaning.toLowerCase()) p.bw = bw
  }

  hot = collidingKeys(docs, parts)
  for (const d of docs) {
    const p = parts.get(d.id)!
    if (!hot.has(groupKey(d, p))) continue
    const lemma = (d.lemma ?? '').normalize('NFC').trim()
    if (lemma) p.lemma = lemma
  }

  hot = collidingKeys(docs, parts)
  for (const d of docs) {
    const p = parts.get(d.id)!
    if (hot.has(groupKey(d, p))) p.sense = senseNumber(d.slug)
  }
  return parts
}
