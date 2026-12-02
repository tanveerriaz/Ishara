/**
 * Test hooks, installed ONLY when the URL contains `debug=1`. They let a browser script hover a
 * specific node deterministically and read what the view is highlighting.
 */
import type { GraphNode } from './types'

export type IsharaDebug = {
  dim: '2d' | '3d'
  /** Client (page) coordinates of a drawn node, found by id, exact label, or slug prefix such as "109". */
  nodeScreenPos: (key: string) => { x: number; y: number; id: string } | null
  /** Client coordinates of every drawn node (lets a test choose one that is not buried in a cluster). */
  screenPositions?: () => Array<{ id: string; x: number; y: number }>
  /** Id of the node the view currently treats as hovered. */
  hoverId: () => string | null
  /** Hover a node programmatically (same path as a real hover). For nodes the pointer cannot reach. */
  setHover: (id: string | null) => void
  /**
   * What the current hover/selection expansion highlights: one link per neighbour, so
   * `highlighted` = drawn neighbours + ghosts, and `hidden` = neighbours the ghost cap left out.
   * `degree` is the node's full-graph direct-link count.
   */
  expansion: () => {
    id: string
    degree: number
    drawn: number
    ghosts: number
    hidden: number
    highlighted: number
    labelled: number
  } | null
  highlightedLinkCount: () => number
  /** Drawn nodes / links and the tier counts, for local-view assertions. */
  stats: () => { nodes: number; links: number; ringCounts: Record<string, number> }
}

declare global {
  interface Window {
    __ishara?: IsharaDebug
  }
}

export function debugEnabled(): boolean {
  return typeof window !== 'undefined' && /[?&]debug=1(?:&|$)/.test(window.location.search)
}

/** Registers the hooks (when enabled) and returns the cleanup. */
export function installDebug(api: IsharaDebug): () => void {
  if (!debugEnabled()) return () => {}
  window.__ishara = api
  return () => {
    if (window.__ishara === api) delete window.__ishara
  }
}

/** Find a node by exact id, display label, or slug prefix (e.g. `109` → `109 Al-Kafirun`). */
export function findNode(
  nodes: Iterable<GraphNode>,
  key: string,
  label: (n: GraphNode) => string,
): GraphNode | undefined {
  const k = key.trim().toLowerCase()
  let prefix: GraphNode | undefined
  for (const n of nodes) {
    if (n.id.toLowerCase() === k || label(n).toLowerCase() === k) return n
    if (!prefix && n.type === 'surah' && n.slug.toLowerCase().startsWith(k)) prefix = n
  }
  return prefix
}
