/**
 * Logic shared by the 2D and 3D graph views: which nodes are visible for a
 * given focus/mode, how they are labelled and which colour each type gets.
 * Keeping it here means both renderers always show the same local graph.
 */
import { formatSurahLabel } from './display'
import type { GraphData, GraphLink, GraphNode, NodeType } from './types'
import type { InsetStore } from './visibleInsets'

export const NODE_COLORS: Record<NodeType, string> = {
  word: '#e15a2b',
  root: '#f6c945',
  surah: '#3fa7d6',
}

export type GraphMode = 'local' | 'global'

export type GraphViewProps = {
  graph: GraphData
  focusId: string | null
  mode: GraphMode
  onSelect: (id: string) => void
  lowPower?: boolean
  /** Obsidian-like Animate: soft glow, particles, gentle drift. */
  animate?: boolean
  /** Arabic lemma of the focused node (from the evidence panel); shown on 3D labels. */
  focusLemma?: string
  /** True while something else animates (the bottom sheet is dragged): 3D skips frame-time judging. */
  measurePaused?: boolean
  /** How much of the pane the search bar and the bottom sheet cover; the graph centres in the rest. */
  insets?: InsetStore
  /** A tap on empty graph (not on a node, not the first half of a double-tap, never a drag). */
  onBackgroundTap?: () => void
}

export type VisibleGraph = { nodes: GraphNode[]; links: GraphLink[] }

/** Node/link budget for a renderer. Omit to get the 2D defaults. */
export type GraphCaps = {
  localMax: number
  global: { words: number; roots: number; surahs: number; maxLinks: number }
}

export function nodeColor(type: GraphNode['type']): string {
  return NODE_COLORS[type] ?? NODE_COLORS.word
}

export function hexToRgba(hex: string, a: number): string {
  const h = hex.replace('#', '')
  const n = parseInt(h.length === 3 ? h.split('').map((c) => c + c).join('') : h, 16)
  const r = (n >> 16) & 255
  const g = (n >> 8) & 255
  const b = n & 255
  return `rgba(${r},${g},${b},${a})`
}

export function hashId(id: string): number {
  let h = 2166136261
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

/** Force-graph rewrites link ends from ids into node objects; read either. */
export function linkEndId(end: unknown): string {
  if (end && typeof end === 'object') return String((end as { id: string | number }).id)
  return String(end)
}

export function buildAdj(links: GraphLink[]): Map<string, Set<string>> {
  const adj = new Map<string, Set<string>>()
  for (const l of links) {
    const s = linkEndId(l.source)
    const t = linkEndId(l.target)
    if (!adj.has(s)) adj.set(s, new Set())
    if (!adj.has(t)) adj.set(t, new Set())
    adj.get(s)!.add(t)
    adj.get(t)!.add(s)
  }
  return adj
}

export function degreeMap(links: GraphLink[]): Map<string, number> {
  const degree = new Map<string, number>()
  for (const l of links) {
    degree.set(l.source, (degree.get(l.source) ?? 0) + 1)
    degree.set(l.target, (degree.get(l.target) ?? 0) + 1)
  }
  return degree
}

/**
 * Local cluster: focus + its root/word neighbors + sibling lemmas via root,
 * plus a capped set of surahs. Avoids BFS-through-surahs (explodes via hubs
 * and, under maxNodes, drops real neighbors — leaving only focus+root).
 */
export function localCluster(
  focusId: string,
  adj: Map<string, Set<string>>,
  nodes: GraphNode[],
  maxNodes: number,
): Set<string> {
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const keep = new Set<string>([focusId])

  for (const n of adj.get(focusId) ?? []) {
    const t = byId.get(n)?.type
    if (t === 'word' || t === 'root') keep.add(n)
  }

  const roots = [...keep].filter((id) => byId.get(id)?.type === 'root')
  if (byId.get(focusId)?.type === 'root') roots.push(focusId)
  for (const rid of new Set(roots)) {
    keep.add(rid)
    for (const n of adj.get(rid) ?? []) {
      if (byId.get(n)?.type === 'word') keep.add(n)
    }
  }

  // Prefer surahs directly linked to the focus (all of them if they fit),
  // then fill remaining budget from sibling words' surahs.
  const surahBudget = Math.min(32, Math.max(8, Math.floor(maxNodes * 0.55)))
  const surahs: string[] = []
  const addSurah = (id: string) => {
    if (byId.get(id)?.type !== 'surah' || surahs.includes(id)) return
    surahs.push(id)
  }
  for (const n of adj.get(focusId) ?? []) addSurah(n)
  if (surahs.length < surahBudget) {
    for (const id of [...keep]) {
      if (byId.get(id)?.type !== 'word') continue
      for (const n of adj.get(id) ?? []) {
        addSurah(n)
        if (surahs.length >= surahBudget) break
      }
      if (surahs.length >= surahBudget) break
    }
  }
  for (const s of surahs.slice(0, surahBudget)) keep.add(s)

  if (keep.size <= maxNodes) return keep

  // Prefer focus, then its direct neighbors, then roots/words/surahs.
  const direct = adj.get(focusId) ?? new Set()
  const typeRank = (t: GraphNode['type'] | undefined) =>
    t === 'root' ? 0 : t === 'word' ? 1 : t === 'surah' ? 2 : 3
  return new Set(
    [...keep]
      .sort((a, b) => {
        if (a === focusId) return -1
        if (b === focusId) return 1
        const da = direct.has(a) ? 0 : 1
        const db = direct.has(b) ? 0 : 1
        if (da !== db) return da - db
        return typeRank(byId.get(a)?.type) - typeRank(byId.get(b)?.type)
      })
      .slice(0, maxNodes),
  )
}

export function connectedSubgraph<N extends GraphNode>(
  nodes: N[],
  links: GraphLink[],
  focusId?: string | null,
): { nodes: N[]; links: GraphLink[] } {
  const used = new Set<string>()
  for (const l of links) {
    used.add(l.source)
    used.add(l.target)
  }
  if (focusId) used.add(focusId)
  return {
    nodes: nodes.filter((n) => used.has(n.id)),
    links: links.filter((l) => used.has(l.source) && used.has(l.target)),
  }
}

function topByDegree(nodes: GraphNode[], type: NodeType, degree: Map<string, number>, cap: number) {
  return nodes
    .filter((n) => n.type === type)
    .sort((a, b) => (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0))
    .slice(0, cap)
}

export function globalKeepIds(
  nodes: GraphNode[],
  links: GraphLink[],
  lowPower: boolean,
  caps?: GraphCaps['global'],
): Set<string> {
  const degree = degreeMap(links)
  const keep = new Set<string>()
  if (caps) {
    for (const type of ['word', 'root', 'surah'] as const) {
      const cap = type === 'word' ? caps.words : type === 'root' ? caps.roots : caps.surahs
      for (const n of topByDegree(nodes, type, degree, cap)) keep.add(n.id)
    }
    return keep
  }
  if (!lowPower) {
    for (const n of nodes) {
      if (n.type !== 'word') keep.add(n.id)
      else if ((degree.get(n.id) ?? 0) >= 8) keep.add(n.id)
    }
    return keep
  }
  for (const n of topByDegree(nodes, 'word', degree, 180)) keep.add(n.id)
  for (const n of topByDegree(nodes, 'root', degree, 100)) keep.add(n.id)
  for (const n of nodes) if (n.type === 'surah') keep.add(n.id)
  return keep
}

export function prioritizeMobileLinks(
  links: GraphLink[],
  degree: Map<string, number>,
  maxLinks: number,
): GraphLink[] {
  const ranked = [...links].sort((a, b) => {
    const aScore = (degree.get(a.source) ?? 0) + (degree.get(a.target) ?? 0)
    const bScore = (degree.get(b.source) ?? 0) + (degree.get(b.target) ?? 0)
    return bScore - aScore
  })
  const selected: GraphLink[] = []
  const selectedKeys = new Set<string>()
  const covered = new Set<string>()
  const add = (link: GraphLink) => {
    const key = `${link.source}\u0000${link.target}`
    if (selectedKeys.has(key)) return
    selectedKeys.add(key)
    selected.push({ ...link })
    covered.add(link.source)
    covered.add(link.target)
  }

  for (const link of ranked) {
    if (!covered.has(link.source) || !covered.has(link.target)) add(link)
  }
  for (const link of ranked) {
    if (selected.length >= maxLinks) break
    add(link)
  }
  return selected
}

/**
 * Which nodes/links a view should draw for the current focus and mode.
 * Links are fresh copies — force-graph mutates them in place.
 */
export function selectVisibleGraph(input: {
  nodes: GraphNode[]
  links: GraphLink[]
  adj: Map<string, Set<string>>
  focusId: string | null
  mode: GraphMode
  lowPower: boolean
  caps?: GraphCaps
}): VisibleGraph {
  const { nodes, links, adj, focusId, mode, lowPower, caps } = input

  if (mode === 'global') {
    const keep = globalKeepIds(nodes, links, lowPower, caps?.global)
    const degree = degreeMap(links)
    const eligible = links.filter((l) => keep.has(l.source) && keep.has(l.target))
    const maxLinks = caps?.global.maxLinks ?? (lowPower ? 1800 : null)
    const picked =
      maxLinks != null ? prioritizeMobileLinks(eligible, degree, maxLinks) : eligible.map((l) => ({ ...l }))
    return connectedSubgraph(
      nodes.filter((n) => keep.has(n.id)),
      picked,
      null,
    )
  }

  if (!focusId) return { nodes: [], links: [] }
  const maxNodes = caps?.localMax ?? (lowPower ? 110 : 120)
  const keep = localCluster(focusId, adj, nodes, maxNodes)
  return connectedSubgraph(
    nodes.filter((n) => keep.has(n.id)),
    links.filter((l) => keep.has(l.source) && keep.has(l.target)).map((l) => ({ ...l })),
    focusId,
  )
}

/** Human label for a node; surah numbers lose their zero padding (`2 Al-Baqarah`). */
export function displayLabel(node: GraphNode): string {
  if (node.type === 'surah') {
    return formatSurahLabel((node.label || node.title || node.slug || '').trim())
  }
  const raw = (node.label || '').trim()
  const title = node.title || node.slug || ''
  const parts = title.includes(' - ') ? title.split(' - ') : null
  const meaningFromTitle = parts ? parts.slice(1).join(' - ').trim() : ''
  const bwHead = parts ? parts[0].trim() : ''
  const looksBw =
    /^[A-Za-z$'>]{2,8}$/.test(raw) &&
    (!/[aeiouAEIOU]/.test(raw) || raw.toLowerCase() === bwHead.toLowerCase())
  if (looksBw && meaningFromTitle && meaningFromTitle.toLowerCase() !== raw.toLowerCase()) {
    return meaningFromTitle
  }
  if (bwHead && raw === bwHead && meaningFromTitle) return meaningFromTitle
  return raw || meaningFromTitle || title
}

/** Only the Qur'an node types are drawn; `color` is overwritten with the current palette. */
export function quranNodes(graph: GraphData): GraphNode[] {
  return graph.nodes
    .filter((n) => n.type === 'word' || n.type === 'root' || n.type === 'surah')
    .map((n) => ({ ...n, color: nodeColor(n.type) }))
}
