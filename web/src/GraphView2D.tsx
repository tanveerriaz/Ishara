import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import ForceGraph2D, { type ForceGraphMethods } from 'react-force-graph-2d'
import {
  buildAdj,
  displayLabel,
  hashId,
  hexToRgba,
  NODE_COLORS,
  nodeColor,
  quranNodes as selectQuranNodes,
  selectVisibleGraph,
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

export function GraphView2D({
  graph,
  focusId,
  mode,
  onSelect,
  lowPower = false,
  animate = true,
  insets,
  onBackgroundTap,
}: GraphViewProps) {
  const fgRef = useRef<ForceGraphMethods | undefined>(undefined)
  const containerRef = useRef<HTMLDivElement>(null)
  const posCache = useRef(new Map<string, { x: number; y: number }>())
  const hoverIdRef = useRef<string | null>(null)
  const labelBoxesRef = useRef<{ firstId: string | null; scale: number; boxes: LabelBox[] }>({
    firstId: null,
    scale: 0,
    boxes: [],
  })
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
    })
    const nodes: GraphNode[] = withCachedPos(visible.nodes)
    return { nodes, links: visible.links as GraphLink[] }
  }, [graph.links, focusId, mode, quranNodes, adj, lowPower])

  const firstNodeId = (data.nodes[0] as SimNode | undefined)?.id ?? null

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
      refreshGraph(fgRef.current)
    },
    [],
  )

  const paint = useCallback(
    (node: SimNode, ctx: CanvasRenderingContext2D, globalScale: number) => {
      const scale = Math.max(globalScale, 0.05)
      if (node.id === firstNodeId || Math.abs(labelBoxesRef.current.scale - scale) > 0.03) {
        labelBoxesRef.current = { firstId: firstNodeId, scale, boxes: [] }
      }
      const x = node.x ?? 0
      const y = node.y ?? 0
      const color = nodeColor(node.type)
      const isFocus = node.id === focusId
      const isHover = node.id === hoverIdRef.current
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
            : node.type === 'root'
              ? 7 * sizeFactor
              : node.type === 'word'
                ? 6 * sizeFactor
                : 6.5 * sizeFactor
      const baseR = screenR / scale
      const h = hashId(node.id)
      const t = performance.now() / 1000
      const pulse = liveAnimate ? 0.5 + 0.5 * Math.sin(t * 1.05 + (h % 360) * 0.017) : 0
      const r = isFocus || isHover ? baseR + (2.4 + pulse * 0.5) / scale : baseR

      if (liveAnimate) {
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
      ctx.fillStyle = hexToRgba(color, ring >= 2 && !isHover ? 0.78 : 1)
      ctx.fill()

      if (isFocus || isHover) {
        ctx.strokeStyle = 'rgba(244,244,240,0.92)'
        ctx.lineWidth = 1.8 / scale
        ctx.stroke()
      }

      const zoomRevealsLabel =
        mode === 'global' && lowPower
          ? globalScale > (node.type === 'surah' ? 0.78 : 1.42)
          : globalScale > (mode === 'local' ? (lowPower ? 0.82 : 0.72) : 1.05)
      const showLabel =
        isFocus ||
        isHover ||
        (ring <= 1 && (!lowPower || globalScale > 0.34)) ||
        zoomRevealsLabel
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
      if (overlaps && !isFocus && !isHover) return
      labelBoxesRef.current.boxes.push(box)
      ctx.textAlign = 'center'
      ctx.textBaseline = 'top'
      ctx.fillStyle = 'rgba(25,25,25,0.62)'
      ctx.fillRect(box.x1, box.y1 - 2 / scale, box.x2 - box.x1, box.y2 - box.y1)
      ctx.fillStyle = `rgba(250,242,214,${isFocus || isHover ? 0.96 : ring <= 1 ? 0.82 : 0.56})`
      ctx.fillText(label, x, y + r + 6 / scale)
      // `node.lemma` (Arabic, now exported on word/root nodes) is deliberately not
      // drawn here: the 2D view keeps its English-only labels; only the 3D view shows it.
    },
    [firstNodeId, focusId, liveAnimate, lowPower, mode],
  )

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
          const source = typeof link.source === 'object' ? (link.source as GraphNode).id : String(link.source)
          const target = typeof link.target === 'object' ? (link.target as GraphNode).id : String(link.target)
          return source === focusId || target === focusId ? 'rgba(244,244,240,0.34)' : 'rgba(246,201,69,0.16)'
        }}
        linkWidth={(link) => {
          const source = typeof link.source === 'object' ? (link.source as GraphNode).id : String(link.source)
          const target = typeof link.target === 'object' ? (link.target as GraphNode).id : String(link.target)
          return source === focusId || target === focusId ? 1.25 : 0.75
        }}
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
      <GraphLegend />
    </div>
  )
}
