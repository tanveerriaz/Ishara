import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import ForceGraph2D, { type ForceGraphMethods } from 'react-force-graph-2d'
import { hideChip, newChipState, showChip } from './chipDom'
import { installDebug, findNode } from './debugHooks'
import { GraphChip } from './GraphChip'
import {
  buildAdj,
  directShownNote,
  displayLabel,
  GHOST_CAP,
  hashId,
  hexToRgba,
  linkEndId,
  NODE_COLORS,
  nodeColor,
  pairKey,
  planExpansion,
  quranNodes as selectQuranNodes,
  selectVisibleGraph,
  type Expansion,
  type GraphViewProps,
} from './graphShared'
import type { GraphLink, GraphNode } from './types'
import { GraphLegend } from './GraphLegend'

type SimNode = GraphNode & {
  x?: number
  y?: number
  vx?: number
  vy?: number
  fx?: number | null
  fy?: number | null
  __userPinned?: boolean
  __ring?: 0 | 1 | 2 | 9
}

type LabelBox = {
  x1: number
  y1: number
  x2: number
  y2: number
}

/** While a node is probed, everything that is not its neighbour is drawn this much smaller and fainter, so a dense core does not pile up into a solid mass. */
const DIM_SIZE = 0.55
const DIM_ALPHA = 0.16

/** Tier of a link end once force-graph has swapped the id for the node object. */
function ringOfEnd(end: unknown): number | undefined {
  return end && typeof end === 'object' ? (end as { __ring?: number }).__ring : undefined
}

/** A label that passed collision in the node pass; drawn in the post pass so no later node paints over it. */
type PendingLabel = { text: string; x: number; y: number; font: string; fill: string; box: LabelBox; pad: number }

function seedXY(id: string): { x: number; y: number } {
  const h = hashId(id)
  return { x: (h % 900) - 450, y: ((h >>> 10) % 700) - 350 }
}

function refreshGraph(fg: ForceGraphMethods | undefined) {
  try {
    ;(fg as { refresh?: () => void } | undefined)?.refresh?.()
  } catch {
    /* ignore */
  }
}

/**
 * Ask force-graph for one repaint. Its canvas pauses redraws once the layout has cooled, and
 * force-graph 2D has no `refresh()`; setting the zoom (to itself) flags the canvas as dirty.
 */
function redraw(fg: ForceGraphMethods | undefined) {
  try {
    const k = fg?.zoom()
    if (fg && typeof k === 'number') fg.zoom(k)
  } catch {
    /* ignore */
  }
}

export function GraphView2D({
  graph,
  focusId,
  mode,
  onSelect,
  lowPower = false,
  animate = true,
  scope = 'direct',
  insets,
  onBackgroundTap,
}: GraphViewProps) {
  const fgRef = useRef<ForceGraphMethods | undefined>(undefined)
  const containerRef = useRef<HTMLDivElement>(null)
  const posCache = useRef(new Map<string, { x: number; y: number }>())
  const hoverIdRef = useRef<string | null>(null)
  const chipRef = useRef<HTMLDivElement>(null)
  const chipState = useRef(newChipState())
  /** The chip's footprint in graph coordinates, so the next frame's labels keep clear of it. */
  const chipBoxRef = useRef<LabelBox | null>(null)
  /** The node whose direct links are spotlighted (hovered, else selected) in Explore all. */
  const expandRef = useRef<{ plan: Expansion; near: Set<string>; labelled: Set<string> } | null>(null)
  const labelBoxesRef = useRef<{ firstId: string | null; scale: number; boxes: LabelBox[] }>({
    firstId: null,
    scale: 0,
    boxes: [],
  })
  const pendingLabelsRef = useRef<PendingLabel[]>([])
  const fittedFor = useRef<string | null>(null)
  const lastBackgroundTap = useRef<{ at: number; x: number; y: number } | null>(null)
  const [size, setSize] = useState({ w: 600, h: 500 })
  const liveAnimate = animate && !lowPower
  const bgTapTimer = useRef(0)
  const onBackgroundTapRef = useRef(onBackgroundTap)
  onBackgroundTapRef.current = onBackgroundTap
  const sizeRef = useRef(size)
  sizeRef.current = size

  /**
   * Fit the whole graph into the part of the pane that nothing covers (search bar on top, bottom sheet
   * below), centred in it. `zoomToFit` only takes symmetric padding, so the box is fitted by hand.
   */
  const fitVisible = useCallback(
    (ms: number, pad: number) => {
      const fg = fgRef.current as
        | (ForceGraphMethods & { getGraphBbox?: () => { x: [number, number]; y: [number, number] } | null })
        | undefined
      if (!fg) return
      const bb = fg.getGraphBbox?.()
      const { top, bottom } = insets?.get() ?? { top: 0, bottom: 0 }
      if (!bb || (top === 0 && bottom === 0)) {
        fg.zoomToFit(ms, pad)
        return
      }
      const { w, h } = sizeRef.current
      const bw = Math.max(1, bb.x[1] - bb.x[0])
      const bh = Math.max(1, bb.y[1] - bb.y[0])
      const visH = Math.max(120, h - top - bottom)
      const k = Math.min(8, Math.max(0.05, Math.min((w - 2 * pad) / bw, (visH - 2 * pad) / bh)))
      // The visible area's centre is (top − bottom)/2 px below the canvas centre; centerAt puts a graph point
      // at the canvas centre, so aim that many px above the box's centre.
      fg.zoom(k, ms)
      fg.centerAt((bb.x[0] + bb.x[1]) / 2, (bb.y[0] + bb.y[1]) / 2 - (top - bottom) / (2 * k), ms)
    },
    [insets],
  )

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const ro = new ResizeObserver(() => {
      setSize({ w: el.clientWidth || 600, h: el.clientHeight || 500 })
    })
    ro.observe(el)
    setSize({ w: el.clientWidth || 600, h: el.clientHeight || 500 })
    return () => ro.disconnect()
  }, [])

  // Obsidian “Animate”: soft redraw loop (no React setState).
  useEffect(() => {
    if (!liveAnimate) return
    let raf = 0
    let last = 0
    const tick = (now: number) => {
      if (now - last > 40) {
        last = now
        refreshGraph(fgRef.current)
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [liveAnimate])

  const quranNodes = useMemo(() => selectQuranNodes(graph), [graph])

  const adj = useMemo(() => buildAdj(graph.links), [graph.links])

  const data = useMemo(() => {
    const ringFor = (id: string): 0 | 1 | 2 | 9 => {
      if (mode !== 'local' || !focusId) return 9
      if (id === focusId) return 0
      if (adj.get(focusId)?.has(id)) return 1
      return 2
    }

    const withCachedPos = (nodes: GraphNode[]): SimNode[] =>
      nodes.map((n) => {
        const cached = posCache.current.get(n.id)
        const seed = seedXY(n.id)
        return {
          ...n,
          color: nodeColor(n.type),
          x: cached?.x ?? seed.x,
          y: cached?.y ?? seed.y,
          __ring: ringFor(n.id),
        }
      })

    const visible = selectVisibleGraph({
      nodes: quranNodes,
      links: graph.links,
      adj,
      focusId,
      mode,
      lowPower,
      scope,
    })
    const nodes: GraphNode[] = withCachedPos(visible.nodes)
    return { nodes, links: visible.links as GraphLink[] }
  }, [graph.links, focusId, mode, quranNodes, adj, lowPower, scope])

  const firstNodeId = (data.nodes[0] as SimNode | undefined)?.id ?? null
  const directNote = useMemo(
    () => directShownNote(focusId, mode, quranNodes.find((n) => n.id === focusId), adj, data.nodes),
    [focusId, mode, quranNodes, adj, data.nodes],
  )

  // Everything the hover expansion needs to know about what is (not) drawn.
  const drawn = useMemo(
    () => ({
      nodes: new Map((data.nodes as SimNode[]).map((n) => [n.id, n])),
      links: new Set(data.links.map((l) => pairKey(linkEndId(l.source), linkEndId(l.target)))),
    }),
    [data],
  )
  const lookup = useMemo(() => new Map(quranNodes.map((n) => [n.id, n])), [quranNodes])

  /** (Re)plan the expansion for `id` — hover or, failing that, the selected node in Explore all. */
  const expand = useCallback(
    (id: string | null) => {
      const target = mode === 'global' ? (id ?? focusId) : null
      if (!target || !drawn.nodes.has(target)) {
        expandRef.current = null
        return
      }
      if (expandRef.current?.plan.id === target) return
      const plan = planExpansion({
        id: target,
        adj,
        drawnNodes: new Set(drawn.nodes.keys()),
        drawnLinks: drawn.links,
        degreeOf: (n) => lookup.get(n)?.degree ?? adj.get(n)?.size ?? 0,
        ghostCap: lowPower ? GHOST_CAP.lowPower : GHOST_CAP.desktop,
      })
      expandRef.current = { plan, near: adj.get(target) ?? new Set(), labelled: new Set(plan.labelled) }
    },
    [adj, drawn, focusId, lookup, lowPower, mode],
  )

  // Data or selection changed: the plan (and any stale chip) is rebuilt on the next frame.
  useEffect(() => {
    expandRef.current = null
    expand(hoverIdRef.current)
    redraw(fgRef.current)
  }, [expand])

  // Persist positions so clicking another node doesn’t explode the layout.
  useEffect(() => {
    for (const n of data.nodes as SimNode[]) {
      if (n.x != null && n.y != null) posCache.current.set(n.id, { x: n.x, y: n.y })
    }
  })

  const onNodeHover = useCallback(
    (node: object | null) => {
      const n = node as SimNode | null
      hoverIdRef.current = n?.id ?? null
      expand(hoverIdRef.current)
      redraw(fgRef.current)
      // The chip is placed during that paint; repaint once more so labels can keep clear of it.
      requestAnimationFrame(() => redraw(fgRef.current))
    },
    [expand],
  )

  const onNodeHoverRef = useRef(onNodeHover)
  onNodeHoverRef.current = onNodeHover

  const paint = useCallback(
    (node: SimNode, ctx: CanvasRenderingContext2D, globalScale: number) => {
      const scale = Math.max(globalScale, 0.05)
      if (node.id === firstNodeId || Math.abs(labelBoxesRef.current.scale - scale) > 0.03) {
        const m = 8 / scale // breathing room around the chip (its shadow and pill edge are not part of its box)
        const chip = chipBoxRef.current
        labelBoxesRef.current = {
          firstId: firstNodeId,
          scale,
          boxes: chip ? [{ x1: chip.x1 - m, y1: chip.y1 - m, x2: chip.x2 + m, y2: chip.y2 + m }] : [],
        }
        pendingLabelsRef.current.length = 0
      }
      const x = node.x ?? 0
      const y = node.y ?? 0
      const color = nodeColor(node.type)
      const isFocus = node.id === focusId
      const isHover = node.id === hoverIdRef.current
      const ex = expandRef.current
      const isProbe = ex?.plan.id === node.id
      const dimmed = ex !== null && !isProbe && !ex.near.has(node.id)
      const ring = node.__ring ?? 9
      const sizeFactor = lowPower ? 0.76 : 1
      const screenR =
        ring === 0
          ? node.type === 'root'
            ? 18 * sizeFactor
            : node.type === 'word'
              ? 16 * sizeFactor
              : 15 * sizeFactor
          : ring === 1
            ? node.type === 'root'
              ? 11 * sizeFactor
              : node.type === 'word'
                ? 9.5 * sizeFactor
                : 8.5 * sizeFactor
            : // the related tier (local view, two hops out) is drawn smaller; Explore all keeps its original sizes
              node.type === 'root'
              ? (mode === 'local' ? 5.8 : 7) * sizeFactor
              : node.type === 'word'
                ? (mode === 'local' ? 5 : 6) * sizeFactor
                : (mode === 'local' ? 5.4 : 6.5) * sizeFactor
      const baseR = (dimmed ? screenR * DIM_SIZE : screenR) / scale
      const h = hashId(node.id)
      const t = performance.now() / 1000
      const pulse = liveAnimate ? 0.5 + 0.5 * Math.sin(t * 1.05 + (h % 360) * 0.017) : 0
      const r = isFocus || isHover || isProbe ? baseR + (2.4 + pulse * 0.5) / scale : baseR

      if (liveAnimate && !dimmed && !(mode === 'local' && ring === 2 && !isHover)) {
        const aura = r + (isFocus || isHover ? 14 + pulse * 8 : 4.5 + pulse * 1.6) / scale
        const grad = ctx.createRadialGradient(x, y, 0, x, y, aura)
        grad.addColorStop(0, hexToRgba(color, isFocus || isHover ? 0.36 : 0.18 + pulse * 0.04))
        grad.addColorStop(0.55, hexToRgba(color, isFocus || isHover ? 0.1 : 0.055))
        grad.addColorStop(1, hexToRgba(color, 0))
        ctx.beginPath()
        ctx.arc(x, y, aura, 0, Math.PI * 2)
        ctx.fillStyle = grad
        ctx.fill()
      }

      ctx.beginPath()
      ctx.arc(x, y, r, 0, Math.PI * 2)
      ctx.fillStyle = hexToRgba(color, dimmed ? DIM_ALPHA : mode === 'local' && ring === 2 && !isHover ? 0.45 : 1)
      ctx.fill()

      if (isFocus || isHover || isProbe) {
        ctx.strokeStyle = 'rgba(244,244,240,0.92)'
        ctx.lineWidth = 1.8 / scale
        ctx.stroke()
      } else if (ex !== null && ex.near.has(node.id)) {
        // a drawn neighbour of the probed node: ring it so it stays findable against the dimmed crowd
        ctx.strokeStyle = 'rgba(250,242,214,0.85)'
        ctx.lineWidth = 1.3 / scale
        ctx.stroke()
      }

      const zoomRevealsLabel =
        mode === 'global' && lowPower
          ? globalScale > (node.type === 'surah' ? 0.78 : 1.42)
          : globalScale > (mode === 'local' ? (lowPower ? 0.82 : 0.72) : 1.05)
      const showLabel =
        !dimmed &&
        (isFocus ||
          isHover ||
          isProbe ||
          Boolean(ex?.labelled.has(node.id)) ||
          (ring <= 1 && (!lowPower || globalScale > 0.34)) ||
          (ex === null && zoomRevealsLabel && !(mode === 'local' && ring === 2)))
      if (!showLabel) return

      const label = displayLabel(node)
      const fontSize = Math.max(((ring === 0 ? 14 : 11.5) * (lowPower ? 0.82 : 1)) / scale, 2.8)
      ctx.font = `${ring === 0 ? 600 : 500} ${fontSize}px "DM Sans", system-ui, sans-serif`
      const width = ctx.measureText(label).width
      const pad = 4.5 / scale
      const box: LabelBox = {
        x1: x - width / 2 - pad,
        y1: y + r + 6 / scale,
        x2: x + width / 2 + pad,
        y2: y + r + 6 / scale + fontSize * 1.25,
      }
      const overlaps = labelBoxesRef.current.boxes.some(
        (b) => box.x1 < b.x2 && box.x2 > b.x1 && box.y1 < b.y2 && box.y2 > b.y1,
      )
      if (overlaps && !isFocus && !isHover && !isProbe) return
      labelBoxesRef.current.boxes.push(box)
      // Drawn after every node (see flushLabels), so a later node's circle never paints over this text.
      pendingLabelsRef.current.push({
        text: label,
        x,
        y: y + r + 6 / scale,
        font: ctx.font,
        fill: `rgba(250,242,214,${isFocus || isHover || isProbe ? 0.96 : ring <= 1 || ex ? 0.88 : 0.56})`,
        box,
        pad: 2 / scale,
      })
      // `node.lemma` (Arabic, now exported on word/root nodes) is deliberately not
      // drawn here: the 2D view keeps its English-only labels; only the 3D view shows it.
    },
    [firstNodeId, focusId, liveAnimate, lowPower, mode],
  )

  /** Draws the labels the node pass accepted, on top of all nodes. */
  const flushLabels = useCallback((ctx: CanvasRenderingContext2D) => {
    const list = pendingLabelsRef.current
    if (list.length === 0) return
    ctx.textAlign = 'center'
    ctx.textBaseline = 'top'
    for (const l of list) {
      ctx.font = l.font
      ctx.fillStyle = 'rgba(25,25,25,0.62)'
      ctx.fillRect(l.box.x1, l.box.y1 - l.pad, l.box.x2 - l.box.x1, l.box.y2 - l.box.y1)
      ctx.fillStyle = l.fill
      ctx.fillText(l.text, l.x, l.y)
    }
    list.length = 0
  }, [])

  /**
   * After the nodes: everything the base picture left out for the probed node. Neighbours that are
   * drawn but whose link was thinned out get a bright line; neighbours that are not drawn at all
   * appear as ghosts on rings around the node (screen-sized, so they hold their shape while zooming).
   */
  const paintExpansion = useCallback(
    (ctx: CanvasRenderingContext2D, globalScale: number) => {
      const ex = expandRef.current
      const fg = fgRef.current
      const hub = ex ? drawn.nodes.get(ex.plan.id) : undefined
      const hubNode = hub ? lookup.get(hub.id) : undefined
      flushLabels(ctx)
      if (!ex || !fg || !hub || !hubNode || hub.x == null || hub.y == null) {
        hideChip(chipRef.current, chipState.current)
        chipBoxRef.current = null
        return
      }
      const scale = Math.max(globalScale, 0.05)
      const { plan } = ex
      const crowd = Math.min(1, Math.max(0, (plan.drawn.length - 14) / 100))

      ctx.lineCap = 'round'
      ctx.strokeStyle = `rgba(250,242,214,${0.9 - 0.4 * crowd})`
      ctx.lineWidth = (2.2 - 1.1 * crowd) / scale
      for (const id of plan.undrawnLinks) {
        const n = drawn.nodes.get(id)
        if (!n || n.x == null || n.y == null) continue
        ctx.beginPath()
        ctx.moveTo(hub.x, hub.y)
        ctx.lineTo(n.x, n.y)
        ctx.stroke()
      }

      // ghost rings: the highest-degree ghosts take the inner ring (12), then 24, then the rest
      const screen = (fg as unknown as { graph2ScreenCoords?: (x: number, y: number) => { x: number; y: number } })
        .graph2ScreenCoords?.(hub.x, hub.y)
      const nx = screen ? (screen.x / size.w) * 2 - 1 : 0
      const ny = screen ? (screen.y / size.h) * 2 - 1 : 0
      const edge = Math.min(1, Math.max(0, (Math.max(Math.abs(nx), Math.abs(ny)) - 0.3) / 0.6))
      const ringPx = lowPower ? 88 : 118
      const cx = hub.x - (nx * ringPx * 0.6 * edge) / scale
      const cy = hub.y - (ny * ringPx * 0.6 * edge) / scale
      const spin = ((hashId(plan.id) % 3600) / 3600) * Math.PI * 2
      const ringOf = (i: number) => (i < 12 ? 0 : i < 36 ? 1 : 2)
      const ringStart = [0, 12, 36]
      const ringSize = [Math.min(12, plan.ghosts.length), Math.min(24, Math.max(0, plan.ghosts.length - 12)), Math.max(0, plan.ghosts.length - 36)]
      const labelBoxes = labelBoxesRef.current.boxes
      const fontSize = Math.max((lowPower ? 9.6 : 11.5) / scale, 2.8)
      ctx.font = `500 ${fontSize}px "DM Sans", system-ui, sans-serif`
      ctx.textAlign = 'center'
      ctx.textBaseline = 'top'

      const placed = plan.ghosts.map((id, i) => {
        const k = ringOf(i)
        const idx = i - ringStart[k]
        const a = spin + k * 0.5 + (idx / Math.max(1, ringSize[k])) * Math.PI * 2
        const rad = (ringPx + k * 52) / scale
        const g = lookup.get(id)
        return { id, g, x: cx + Math.cos(a) * rad, y: cy + Math.sin(a) * rad }
      })
      for (const q of placed) {
        const color = nodeColor(q.g?.type ?? 'word')
        ctx.strokeStyle = hexToRgba(color, 0.62)
        ctx.lineWidth = 1.3 / scale
        ctx.beginPath()
        ctx.moveTo(hub.x, hub.y)
        ctx.lineTo(q.x, q.y)
        ctx.stroke()
      }
      for (const q of placed) {
        const color = nodeColor(q.g?.type ?? 'word')
        const rr = (q.g?.type === 'root' ? 5.6 : 5) / scale
        ctx.beginPath()
        ctx.arc(q.x, q.y, rr, 0, Math.PI * 2)
        ctx.fillStyle = hexToRgba(color, 0.62)
        ctx.fill()
        ctx.strokeStyle = 'rgba(244,244,240,0.55)'
        ctx.lineWidth = 1 / scale
        ctx.stroke()
      }
      for (const q of placed) {
        if (!q.g || !ex.labelled.has(q.id)) continue
        const text = displayLabel(q.g)
        const w = ctx.measureText(text).width
        const pad = 4.5 / scale
        const rr = (q.g.type === 'root' ? 5.6 : 5) / scale
        const box = { x1: q.x - w / 2 - pad, y1: q.y + rr + 5 / scale, x2: q.x + w / 2 + pad, y2: q.y + rr + 5 / scale + fontSize * 1.25 }
        if (labelBoxes.some((b) => box.x1 < b.x2 && box.x2 > b.x1 && box.y1 < b.y2 && box.y2 > b.y1)) continue
        labelBoxes.push(box)
        ctx.fillStyle = 'rgba(25,25,25,0.62)'
        ctx.fillRect(box.x1, box.y1 - 2 / scale, box.x2 - box.x1, box.y2 - box.y1)
        ctx.fillStyle = 'rgba(250,242,214,0.88)'
        ctx.fillText(text, q.x, q.y + rr + 5 / scale)
      }

      // chip: "<label> · N direct links"
      if (screen) {
        const rect = showChip(chipRef.current, chipState.current, hubNode, plan.degree, plan.drawn.length + plan.ghosts.length, {
          sx: screen.x,
          sy: screen.y,
          rPx: 16,
          paneW: size.w,
          paneH: size.h,
          // Keep the chip out of the search bar (top) and the bottom sheet (bottom).
          top: insets?.get().top,
          bottom: insets?.get().bottom,
        })
        const toGraph = (fg as unknown as { screen2GraphCoords?: (x: number, y: number) => { x: number; y: number } })
          .screen2GraphCoords
        if (rect && toGraph) {
          const a = toGraph.call(fg, rect.x0, rect.y0)
          const b = toGraph.call(fg, rect.x1, rect.y1)
          chipBoxRef.current = { x1: a.x, y1: a.y, x2: b.x, y2: b.y }
        }
      }
    },
    [drawn, lookup, lowPower, size.h, size.w, flushLabels, insets],
  )

  // Test hooks, only with `?debug=1`.
  useEffect(() => {
    return installDebug({
      dim: '2d',
      nodeScreenPos: (key) => {
        const fg = fgRef.current as unknown as {
          graph2ScreenCoords?: (x: number, y: number) => { x: number; y: number }
        } | undefined
        const node = findNode(drawn.nodes.values(), key, displayLabel) as SimNode | undefined
        const rect = containerRef.current?.getBoundingClientRect()
        if (!fg?.graph2ScreenCoords || !node || node.x == null || node.y == null || !rect) return null
        const p = fg.graph2ScreenCoords(node.x, node.y)
        return { id: node.id, x: rect.left + p.x, y: rect.top + p.y }
      },
      screenPositions: () => {
        const fg = fgRef.current as unknown as {
          graph2ScreenCoords?: (x: number, y: number) => { x: number; y: number }
        } | undefined
        const rect = containerRef.current?.getBoundingClientRect()
        if (!fg?.graph2ScreenCoords || !rect) return []
        const out: Array<{ id: string; x: number; y: number }> = []
        for (const n of drawn.nodes.values()) {
          if (n.x == null || n.y == null) continue
          const p = fg.graph2ScreenCoords(n.x, n.y)
          out.push({ id: n.id, x: rect.left + p.x, y: rect.top + p.y })
        }
        return out
      },
      hoverId: () => hoverIdRef.current,
      setHover: (id) => onNodeHoverRef.current(id ? (drawn.nodes.get(id) ?? null) : null),
      expansion: () => {
        const e = expandRef.current?.plan
        if (!e) return null
        return {
          id: e.id,
          degree: e.degree,
          drawn: e.drawn.length,
          ghosts: e.ghosts.length,
          hidden: e.hidden,
          highlighted: e.drawn.length + e.ghosts.length,
          labelled: e.labelled.length,
        }
      },
      highlightedLinkCount: () => {
        const e = expandRef.current?.plan
        return e ? e.drawn.length + e.ghosts.length : 0
      },
      stats: () => {
        const ringCounts: Record<string, number> = {}
        for (const n of drawn.nodes.values()) ringCounts[String(n.__ring ?? 'none')] = (ringCounts[String(n.__ring ?? 'none')] ?? 0) + 1
        return { nodes: drawn.nodes.size, links: data.links.length, ringCounts }
      },
    })
  }, [data.links.length, drawn])

  // Obsidian-like forces (mapped from graph.json) + one soft zoom fit.
  useEffect(() => {
    hoverIdRef.current = null
    const fg = fgRef.current
    if (!fg || !data.nodes.length) return

    // Obsidian: repelStrength 12, linkDistance 250, centerStrength 0.4, linkStrength 1
    // Canvas units are smaller — scale into a comfortable web range.
    const charge = mode === 'global' ? (lowPower ? -38 : -56) : lowPower ? -130 : -165
    const dist = mode === 'global' ? (lowPower ? 38 : 48) : lowPower ? 74 : 92
    fg.d3Force('charge')?.strength(charge)
    fg.d3Force('link')?.distance(dist)?.strength(mode === 'local' ? 0.62 : 0.5)
    const center = fg.d3Force('center') as { strength?: (n: number) => void } | undefined
    center?.strength?.(mode === 'global' ? 0.05 : 0.08)

    const fgExt = fg as ForceGraphMethods & {
      d3ReheatSimulation?: () => void
      d3AlphaTarget?: (n: number) => void
    }
    fgExt.d3AlphaTarget?.(0)
    fgExt.d3ReheatSimulation?.()

    const token = `${mode}:${focusId ?? 'none'}:${data.nodes.length}`
    const fitDelay = mode === 'local' ? 180 : 360
    const fitMs = mode === 'local' ? 720 : 860
    const t = window.setTimeout(() => {
      try {
        fitVisible(fitMs, mode === 'local' ? 52 : 40)
        fittedFor.current = token
        if (liveAnimate) fgExt.d3AlphaTarget?.(0.006)
      } catch {
        /* ignore */
      }
    }, fitDelay)

    return () => {
      clearTimeout(t)
      fgExt.d3AlphaTarget?.(0)
    }
  }, [focusId, mode, data.nodes.length, lowPower, liveAnimate, fitVisible])

  // When the sheet settles at a new height, refit into what is left.
  useEffect(() => {
    if (!insets) return
    let bottom = insets.get().bottom
    return insets.subscribe((v) => {
      if (!v.settled || Math.abs(v.bottom - bottom) < 1) return
      bottom = v.bottom
      if (fittedFor.current) fitVisible(320, mode === 'local' ? 52 : 40)
    })
  }, [insets, fitVisible, mode])

  const onBackgroundClick = useCallback((event: MouseEvent) => {
    const now = performance.now()
    const x = event.offsetX
    const y = event.offsetY
    const last = lastBackgroundTap.current
    lastBackgroundTap.current = { at: now, x, y }
    window.clearTimeout(bgTapTimer.current)
    if (!last || now - last.at > 340 || Math.hypot(x - last.x, y - last.y) > 42) {
      // Not (yet) a double-tap: report it as a background tap unless a second one follows.
      bgTapTimer.current = window.setTimeout(() => onBackgroundTapRef.current?.(), 340)
      return
    }
    const fg = fgRef.current as (ForceGraphMethods & {
      screen2GraphCoords?: (screenX: number, screenY: number) => { x: number; y: number }
    }) | undefined
    if (!fg?.screen2GraphCoords) return
    const point = fg.screen2GraphCoords(x, y)
    const nextZoom = Math.min(Math.max(fg.zoom() * 1.65, 1.15), 8)
    fg.centerAt(point.x, point.y, 360)
    fg.zoom(nextZoom, 360)
    lastBackgroundTap.current = null
  }, [])

  useEffect(() => () => window.clearTimeout(bgTapTimer.current), [])

  return (
    <div
      className="graph-pane"
      ref={containerRef}
      role="application"
      aria-label={`Meaning graph with ${data.nodes.length} nodes. Pinch or double-tap to zoom; drag to move.`}
      data-node-count={data.nodes.length}
      data-dim="2d"
      data-scope={mode === 'local' ? scope : undefined}
    >
      {!focusId && mode === 'local' && (
        <div className="hint">Click a node (or search) — Local graph opens like Obsidian, with details on the side.</div>
      )}
      <ForceGraph2D
        ref={fgRef}
        graphData={data}
        width={size.w}
        height={size.h}
        backgroundColor="rgba(0,0,0,0)"
        nodeCanvasObject={paint as never}
        nodeCanvasObjectMode={() => 'replace'}
        nodePointerAreaPaint={(node, color, ctx, globalScale) => {
          const n = node as SimNode
          const hitR = (lowPower ? 23 : 18) / Math.max(globalScale, 0.05)
          ctx.beginPath()
          ctx.arc(n.x ?? 0, n.y ?? 0, hitR, 0, 2 * Math.PI)
          ctx.fillStyle = color
          ctx.fill()
        }}
        linkColor={(link) => {
          const source = linkEndId(link.source)
          const target = linkEndId(link.target)
          const ex = expandRef.current
          if (ex) {
            const crowd = Math.min(1, Math.max(0, (ex.plan.drawn.length - 14) / 100))
            return source === ex.plan.id || target === ex.plan.id
              ? `rgba(250,242,214,${0.92 - 0.42 * crowd})`
              : 'rgba(246,201,69,0.04)'
          }
          if (source === focusId || target === focusId) return 'rgba(244,244,240,0.34)'
          // links into the related tier recede
          return mode === 'local' && (ringOfEnd(link.source) === 2 || ringOfEnd(link.target) === 2)
            ? 'rgba(246,201,69,0.07)'
            : 'rgba(246,201,69,0.16)'
        }}
        linkWidth={(link) => {
          const source = linkEndId(link.source)
          const target = linkEndId(link.target)
          const ex = expandRef.current
          if (ex) {
            const crowd = Math.min(1, Math.max(0, (ex.plan.drawn.length - 14) / 100))
            return source === ex.plan.id || target === ex.plan.id ? 2.2 - 1.1 * crowd : 0.5
          }
          if (source === focusId || target === focusId) return 1.25
          return mode === 'local' && (ringOfEnd(link.source) === 2 || ringOfEnd(link.target) === 2) ? 0.55 : 0.75
        }}
        onRenderFramePost={paintExpansion}
        linkDirectionalArrowLength={mode === 'local' ? 3.2 : 0}
        linkDirectionalArrowRelPos={1}
        linkDirectionalParticles={mode === 'local' && focusId && liveAnimate ? 1 : 0}
        linkDirectionalParticleSpeed={0.0028}
        linkDirectionalParticleWidth={1.35}
        linkDirectionalParticleColor={() => NODE_COLORS.root}
        cooldownTicks={lowPower ? 45 : mode === 'local' ? 80 : 90}
        d3AlphaDecay={lowPower ? 0.055 : 0.035}
        d3VelocityDecay={0.48}
        warmupTicks={lowPower ? 0 : 12}
        onNodeHover={onNodeHover as never}
        onNodeClick={(node) => onSelect((node as GraphNode).id)}
        onBackgroundClick={onBackgroundClick}
        onNodeDragEnd={(node) => {
          const n = node as SimNode
          n.__userPinned = true
          n.fx = n.x
          n.fy = n.y
          if (n.x != null && n.y != null) posCache.current.set(n.id, { x: n.x, y: n.y })
        }}
        enableNodeDrag={!lowPower}
        enableZoomInteraction
        enablePanInteraction
      />
      <GraphChip chipRef={chipRef} />
      <GraphLegend related={mode === 'local' && scope === 'related' && !!focusId} note={directNote} />
    </div>
  )
}
