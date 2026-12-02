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

/**
 * What the local view draws around the focus:
 *   direct  — the focus and ALL of its direct neighbours (so the count matches "N direct links")
 *   related — those plus the wider cluster (siblings via a root, surahs of those words), shown as a dimmer tier
 */
export type LocalScope = 'direct' | 'related'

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
  /** Local view only: direct neighbours (default) or the wider related cluster. */
  scope?: LocalScope
  /** True while something else animates (the bottom sheet is dragged): 3D skips frame-time judging. */
  measurePaused?: boolean
  /** How much of the pane the search bar and the bottom sheet cover; the graph centres in the rest. */
  insets?: InsetStore
  /** A tap on empty graph (not on a node, not the first half of a double-tap, never a drag). */
  onBackgroundTap?: () => void
  /**
   * 3D only: the node/link budget follows the render-quality tier (graph3d/quality.ts), which only the
   * 3D view knows. It reports `true` while the reduced budget is in force, so the scope control
   * counts exactly what is drawn.
   */
  onGraphBudget?: (reduced: boolean) => void
}

export type VisibleGraph = { nodes: GraphNode[]; links: GraphLink[] }

/** Node/link budget for a renderer. Omit to get the 2D defaults. */
export type GraphCaps = {
  localMax: number
  global: {
    words: number
    roots: number
    surahs: number
    maxLinks: number
    /** Links each surah/root keeps when the picture is thinned; defaults to `HUB_LINKS`. */
    hubLinks?: number
  }
}

// Fewer nodes and links in 3D than 2D: each node is a mesh + glow sprite, each link a draw call.
export const CAPS_3D_DESKTOP: GraphCaps = {
  localMax: 120,
  global: { words: 200, roots: 80, surahs: 114, maxLinks: 1500 },
}
export const CAPS_3D_LOW_POWER: GraphCaps = {
  localMax: 70,
  global: { words: 70, roots: 30, surahs: 40, maxLinks: 380 },
}

/**
 * Caps of a renderer (2D uses the built-in defaults, so it has none). In 3D `lowPower` means "the
 * reduced budget": the quality tier says so (graph3d/quality.ts `reducedGraph`), not the device guess.
 */
export function capsFor(dim: '2d' | '3d', lowPower: boolean): GraphCaps | undefined {
  if (dim === '2d') return undefined
  return lowPower ? CAPS_3D_LOW_POWER : CAPS_3D_DESKTOP
}

/** Most nodes the local view draws (focus included). */
export function localMaxFor(caps: GraphCaps | undefined, lowPower: boolean): number {
  return caps?.localMax ?? (lowPower ? 110 : 120)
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

/** Direct links of a node: the exported `degree`, else what the adjacency says. */
export function directDegree(node: GraphNode | undefined, adj: Map<string, Set<string>>): number {
  return node?.degree ?? (node ? (adj.get(node.id)?.size ?? 0) : 0)
}

/** Direct neighbours of the focus that exist in `byId`, highest degree first (ids break ties). */
export function directNeighbours(
  focusId: string,
  adj: Map<string, Set<string>>,
  byId: Map<string, GraphNode>,
): string[] {
  const degree = (id: string) => directDegree(byId.get(id), adj)
  return [...(adj.get(focusId) ?? [])]
    .filter((id) => byId.has(id))
    .sort((a, b) => degree(b) - degree(a) || (a < b ? -1 : a > b ? 1 : 0))
}

/**
 * Local view node set for a scope. `direct`: the focus and its direct neighbours, highest degree
 * first, up to `maxNodes` (so a hub with 320 neighbours shows the best of them and says so).
 * `related`: all of that plus the wider cluster from `localCluster`, which only fills what is left.
 */
export function localKeepIds(
  focusId: string,
  adj: Map<string, Set<string>>,
  nodes: GraphNode[],
  maxNodes: number,
  scope: LocalScope,
): Set<string> {
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const direct = directNeighbours(focusId, adj, byId).slice(0, Math.max(0, maxNodes - 1))
  const keep = new Set<string>([focusId, ...direct])
  if (scope === 'direct') return keep
  const near = new Set(direct)
  for (const id of localCluster(focusId, adj, nodes, maxNodes)) {
    if (keep.size >= maxNodes) break
    if (id !== focusId && !near.has(id)) keep.add(id)
  }
  return keep
}

/** "showing 119 of 320 direct links" when the local view had to leave some of the focus's links out. */
export function directShownNote(
  focusId: string | null,
  mode: GraphMode,
  focusNode: GraphNode | undefined,
  adj: Map<string, Set<string>>,
  visible: GraphNode[],
): string | null {
  if (mode !== 'local' || !focusId) return null
  const total = directDegree(focusNode, adj)
  const ids = new Set(visible.map((n) => n.id))
  let shown = 0
  for (const n of adj.get(focusId) ?? []) if (ids.has(n)) shown++
  if (shown >= total) return null
  return `showing ${shown.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} direct links`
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

/**
 * Links every surah/root hub keeps in Explore all (when it has that many): the picture
 * is thinned, but a hub that has 10 links must not look like it has 1.
 */
export const HUB_LINKS = { desktop: 6, lowPower: 4 } as const
/** Most nodes the hub guarantee may pull back in when a capped view filtered a hub's best neighbours. */
const EXTRA_HUB_NODES = 24

/** Order-independent key for the link between two nodes. */
export const pairKey = (a: string, b: string) => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`)

/** Highest degree first; ids break ties so the pick is the same on every run. */
function byDegreeDesc(degree: Map<string, number>) {
  return (a: string, b: string) => (degree.get(b) ?? 0) - (degree.get(a) ?? 0) || (a < b ? -1 : a > b ? 1 : 0)
}

/**
 * Pick the links Explore all draws.
 *
 *  1. Hub guarantee — each kept surah/root keeps min(degree, hubK) of its links, to its
 *     highest-degree neighbours (so the picture stays structured around the big nodes).
 *     A hub whose best neighbours were filtered out may pull a few of them back in
 *     (`extraIds`, at most `maxExtras` nodes in all; surahs go first).
 *  2. Cover — any other kept node that would otherwise float alone gets its best link.
 *  3. Fill — the rest of the budget, by endpoint-degree score.
 *
 * Only links with both endpoints in `keep ∪ extraIds` are returned, so nothing dangles.
 * `maxLinks` null = no budget (everything eligible is drawn). The guarantee is never cut
 * by the budget: the cap only limits step 3.
 */
export function sampleGlobalLinks(input: {
  links: GraphLink[]
  adj: Map<string, Set<string>>
  degree: Map<string, number>
  keep: Set<string>
  typeOf: (id: string) => NodeType | undefined
  hubK: number
  maxLinks: number | null
  maxExtras: number
}): { links: GraphLink[]; extraIds: Set<string> } {
  const { links, adj, degree, keep, typeOf, hubK, maxLinks, maxExtras } = input
  const rank = byDegreeDesc(degree)
  const linkByPair = new Map<string, GraphLink>()
  for (const l of links) linkByPair.set(pairKey(l.source, l.target), l)

  const picked = new Map<string, GraphLink>()
  const extraIds = new Set<string>()
  const covered = new Set<string>()
  const take = (a: string, b: string) => {
    const key = pairKey(a, b)
    const link = linkByPair.get(key)
    if (!link) return
    if (!picked.has(key)) picked.set(key, { ...link })
    covered.add(a)
    covered.add(b)
  }

  // 1. Hub guarantee: surahs first (the biggest hubs), then roots, each by degree.
  const hubs = [...keep]
    .filter((id) => typeOf(id) === 'surah' || typeOf(id) === 'root')
    .sort((a, b) => (typeOf(a) === typeOf(b) ? rank(a, b) : typeOf(a) === 'surah' ? -1 : 1))
  const guarantee = (hub: string, mayPullIn: boolean) => {
    const near = [...(adj.get(hub) ?? [])].sort(rank)
    const want = Math.min(near.length, hubK)
    const chosen = near.filter((id) => keep.has(id) || extraIds.has(id)).slice(0, want)
    for (const id of near) {
      if (!mayPullIn || chosen.length >= want || extraIds.size >= maxExtras) break
      // Never a surah: the surah cap is deliberate, and a lone pulled-in surah with one
      // link would look exactly like the bug this guarantee exists to remove.
      if (!keep.has(id) && !extraIds.has(id) && typeOf(id) !== 'surah') {
        chosen.push(id)
        extraIds.add(id)
      }
    }
    for (const id of chosen) take(hub, id)
  }
  for (const hub of hubs) guarantee(hub, true)
  // A root pulled in above is a hub as well: give it its own links, not just the one that pulled it in.
  for (const id of [...extraIds].filter((x) => typeOf(x) === 'root').sort(rank)) guarantee(id, false)

  const drawn = (id: string) => keep.has(id) || extraIds.has(id)

  // 2. Cover: a kept node with no link yet gets its best one to another kept node.
  for (const id of [...keep].sort(rank)) {
    if (covered.has(id)) continue
    const best = [...(adj.get(id) ?? [])].filter((n) => drawn(n)).sort(rank)[0]
    if (best) take(id, best)
  }

  // 3. Fill by score (or everything, with no budget).
  const eligible = links.filter((l) => drawn(l.source) && drawn(l.target))
  if (maxLinks == null) {
    for (const l of eligible) take(l.source, l.target)
  } else if (picked.size < maxLinks) {
    const score = (l: GraphLink) => (degree.get(l.source) ?? 0) + (degree.get(l.target) ?? 0)
    const ranked = eligible
      .filter((l) => !picked.has(pairKey(l.source, l.target)))
      .sort((a, b) => score(b) - score(a) || (pairKey(a.source, a.target) < pairKey(b.source, b.target) ? -1 : 1))
    for (const l of ranked) {
      if (picked.size >= maxLinks) break
      take(l.source, l.target)
    }
  }
  return { links: [...picked.values()], extraIds }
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
  scope?: LocalScope
}): VisibleGraph {
  const { nodes, links, adj, focusId, mode, lowPower, caps, scope = 'direct' } = input

  if (mode === 'global') {
    const keep = globalKeepIds(nodes, links, lowPower, caps?.global)
    const typeById = new Map(nodes.map((n) => [n.id, n.type]))
    const maxLinks = caps?.global.maxLinks ?? (lowPower ? 1800 : null)
    const sampled = sampleGlobalLinks({
      links,
      adj,
      degree: degreeMap(links),
      keep,
      typeOf: (id) => typeById.get(id),
      hubK: caps?.global.hubLinks ?? (lowPower ? HUB_LINKS.lowPower : HUB_LINKS.desktop),
      maxLinks,
      // Uncapped 2D keeps its node set (a hub's filtered-out low-degree words appear on hover instead).
      maxExtras: maxLinks == null ? 0 : EXTRA_HUB_NODES,
    })
    return connectedSubgraph(
      nodes.filter((n) => keep.has(n.id) || sampled.extraIds.has(n.id)),
      sampled.links,
      null,
    )
  }

  if (!focusId) return { nodes: [], links: [] }
  const maxNodes = localMaxFor(caps, lowPower)
  const keep = localKeepIds(focusId, adj, nodes, maxNodes, scope)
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

// ───────────────────────── hover / selection expansion (Explore all) ─────────────────────────

/** Ghost neighbours drawn around an expanded node, at most (the rest are only counted). */
export const GHOST_CAP = { desktop: 36, lowPower: 16 } as const
/** Neighbours that get a name label while a node is expanded, highest degree first. */
export const NEIGHBOUR_LABEL_CAP = 12

/**
 * Everything the picture needs to show ALL direct links of one node while it is hovered
 * (or selected) in Explore all, whatever the base sampling left out.
 */
export type Expansion = {
  id: string
  /** Direct links in the full graph. */
  degree: number
  /** Neighbours already in the drawn graph, highest degree first. */
  drawn: string[]
  /** The subset of `drawn` whose link to this node was thinned out of the base picture. */
  undrawnLinks: string[]
  /** Neighbours that are not drawn at all, shown as transient ghosts (capped, highest degree first). */
  ghosts: string[]
  /** Neighbours left out of the picture entirely by the ghost cap (still counted in `degree`). */
  hidden: number
  /** Highest-degree neighbours (drawn or ghost) that get a name label. */
  labelled: string[]
}

export function planExpansion(input: {
  id: string
  adj: Map<string, Set<string>>
  drawnNodes: Set<string>
  drawnLinks: Set<string>
  degreeOf: (id: string) => number
  ghostCap: number
  labelCap?: number
}): Expansion {
  const { id, adj, drawnNodes, drawnLinks, degreeOf, ghostCap, labelCap = NEIGHBOUR_LABEL_CAP } = input
  const byDegree = (a: string, b: string) => degreeOf(b) - degreeOf(a) || (a < b ? -1 : a > b ? 1 : 0)
  const near = [...(adj.get(id) ?? [])].sort(byDegree)
  const drawn = near.filter((n) => drawnNodes.has(n))
  const undrawnLinks = drawn.filter((n) => !drawnLinks.has(pairKey(id, n)))
  const notDrawn = near.filter((n) => !drawnNodes.has(n))
  const ghosts = notDrawn.slice(0, ghostCap)
  const labelled = [...drawn, ...ghosts].sort(byDegree).slice(0, labelCap)
  return {
    id,
    degree: near.length,
    drawn,
    undrawnLinks,
    ghosts,
    hidden: notDrawn.length - ghosts.length,
    labelled,
  }
}

/** `1 direct link`, `10 direct links`. */
export function directLinksText(n: number): string {
  return `${n.toLocaleString('en-US')} direct link${n === 1 ? '' : 's'}`
}

/** Text of the hover chip: `10 Al-Kafirun · 10 direct links`, plus how many of them are on screen. */
export function chipContent(node: GraphNode, degree: number, shown: number): { title: string; count: string; note: string } {
  return {
    title: displayLabel(node),
    count: directLinksText(degree),
    note: shown < degree ? `showing ${shown.toLocaleString('en-US')} of ${degree.toLocaleString('en-US')}` : '',
  }
}
