/**
 * Obsidian-style 3D graph. Lazy-loaded (see GraphView.tsx) so three.js and
 * force-graph-3d stay out of the main bundle for 2D users.
 *
 * React owns data + props. Everything per-frame (hover fades, labels, camera,
 * rotation) lives in `graph3d/GraphScene`, so hovering never re-renders the tree.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import ForceGraph3D, { type ForceGraphMethods } from 'react-force-graph-3d'
import {
  buildAdj,
  degreeMap,
  capsFor,
  directShownNote,
  hashId,
  linkEndId,
  quranNodes as selectQuranNodes,
  selectVisibleGraph,
  type GraphViewProps,
  type VisibleGraph,
} from './graphShared'
import { installDebug } from './debugHooks'
import { GraphChip } from './GraphChip'
import { GraphLegend } from './GraphLegend'
import { GraphScene, type Link3D } from './graph3d/GraphScene'
import { ensureLabelFonts } from './graph3d/labels'
import { linkMaterialFor, SCENE_BG } from './graph3d/materials'
import { createNodeObject, nodeRadius, type Node3D } from './graph3d/nodeObjects'
import { initialStep, readDevice, settingsFor, type QualitySettings } from './graph3d/quality'

type Props = GraphViewProps & {
  /** The WebGL context was lost; the wrapper falls back to the 2D view. */
  onFatal?: () => void
}

type ForceTuner = {
  strength?: (n: number) => unknown
  distance?: (n: number) => unknown
  distanceMax?: (n: number) => unknown
}

const RENDERER_CONFIG = { alpha: false, antialias: true, powerPreference: 'high-performance' } as const

const PARTICLE_LINK_CAP = 24
const HOVER_PARTICLE_DELAY_MS = 140

/** Phone-sized layout (narrow viewport or touch-first pointer). Drives label sizing only. */
const COMPACT_MQ = '(max-width: 900px), (pointer: coarse)'

function useCompactViewport(): boolean {
  const [compact, setCompact] = useState(() => window.matchMedia(COMPACT_MQ).matches)
  useEffect(() => {
    const mq = window.matchMedia(COMPACT_MQ)
    const sync = () => setCompact(mq.matches)
    sync()
    mq.addEventListener('change', sync)
    return () => mq.removeEventListener('change', sync)
  }, [])
  return compact
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  useEffect(() => {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    const sync = () => setReduced(mq.matches)
    mq.addEventListener('change', sync)
    return () => mq.removeEventListener('change', sync)
  }, [])
  return reduced
}

/** Offset a new node a short, deterministic distance from its parent. */
function seedNear(id: string, parent: Node3D): { x: number; y: number; z: number } {
  const h = hashId(id)
  const u = ((h & 0xffff) / 0xffff) * 2 - 1
  const phi = (((h >>> 16) & 0xffff) / 0xffff) * Math.PI * 2
  const s = Math.sqrt(1 - u * u)
  const r = 14 + ((h >>> 8) % 12)
  return {
    x: (parent.x ?? 0) + Math.cos(phi) * s * r,
    y: (parent.y ?? 0) + u * r,
    z: (parent.z ?? 0) + Math.sin(phi) * s * r,
  }
}

/**
 * Turn the visible graph into force-graph data, reusing node objects that were
 * already on screen (so their positions and meshes persist) and seeding new
 * nodes next to a neighbour that was.
 */
function buildGraphData(
  visible: VisibleGraph,
  pool: Map<string, Node3D>,
  adj: Map<string, Set<string>>,
  degree: Map<string, number>,
): { nodes: Node3D[]; links: Link3D[] } {
  const ids = new Set(visible.nodes.map((n) => n.id))
  for (const id of [...pool.keys()]) if (!ids.has(id)) pool.delete(id)

  const fresh: Node3D[] = []
  const nodes = visible.nodes.map((n) => {
    let node = pool.get(n.id)
    if (node) {
      // Release any drag pin from the previous view so the layout can re-settle.
      delete node.fx
      delete node.fy
      delete node.fz
    } else {
      node = { ...n }
      pool.set(n.id, node)
      fresh.push(node)
    }
    node.__baseR = nodeRadius(n, degree.get(n.id) ?? 0)
    node.__dense = visible.nodes.length > 200
    return node
  })

  const placed = new Set(nodes.filter((n) => n.x !== undefined && !fresh.includes(n)).map((n) => n.id))
  for (const node of fresh) {
    const parentId = [...(adj.get(node.id) ?? [])].find((id) => placed.has(id))
    const parent = parentId ? pool.get(parentId) : undefined
    if (parent) Object.assign(node, seedNear(node.id, parent))
  }

  return { nodes, links: visible.links.map((l) => ({ source: l.source, target: l.target })) }
}

function tuneForces(fg: ForceGraphMethods, mode: Props['mode'], lowPower: boolean): void {
  const global = mode === 'global'
  const charge = fg.d3Force('charge') as ForceTuner | undefined
  charge?.strength?.(global ? -130 : -80)
  charge?.distanceMax?.(global ? 420 : 320)
  const link = fg.d3Force('link') as ForceTuner | undefined
  link?.distance?.(global ? (lowPower ? 34 : 44) : 48)
  const center = fg.d3Force('center') as ForceTuner | undefined
  center?.strength?.(global ? 0.05 : 0.08)
}

/** Links worth animating: the focus's and the hovered node's, capped. */
function particleLinks(links: Link3D[], focusId: string | null, hoverId: string | null): Set<Link3D> {
  const picked = new Set<Link3D>()
  const take = (id: string | null) => {
    if (!id) return
    for (const link of links) {
      if (picked.size >= PARTICLE_LINK_CAP) return
      if (linkEndId(link.source) === id || linkEndId(link.target) === id) picked.add(link)
    }
  }
  take(hoverId)
  take(focusId)
  return picked
}

export default function GraphView3D({
  graph,
  focusId,
  mode,
  onSelect,
  lowPower = false,
  animate = true,
  focusLemma,
  scope = 'direct',
  onGraphBudget,
  measurePaused = false,
  insets,
  onBackgroundTap,
  onFatal,
}: Props) {
  const fgRef = useRef<ForceGraphMethods | undefined>(undefined)
  const sceneRef = useRef<GraphScene | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const chipRef = useRef<HTMLDivElement>(null)
  const poolRef = useRef(new Map<string, Node3D>())
  const hasData = useRef(false)
  const hoverTimer = useRef(0)
  const [size, setSize] = useState({ w: 600, h: 500 })
  const [particleHover, setParticleHover] = useState<string | null>(null)

  const reducedMotion = usePrefersReducedMotion()
  const live = animate && !reducedMotion
  const compact = useCompactViewport()
  // Where on the quality ladder this device starts; GraphScene then adapts it to measured
  // frame times and reports tier changes back here (node budget, particles).
  const startStep = useMemo(() => initialStep(readDevice()), [])
  const [quality, setQuality] = useState<QualitySettings>(() =>
    settingsFor(startStep, { dpr: window.devicePixelRatio || 1, area: 0, compact }),
  )
  const onSelectRef = useRef(onSelect)
  onSelectRef.current = onSelect
  const onFatalRef = useRef(onFatal)
  onFatalRef.current = onFatal
  const onBackgroundTapRef = useRef(onBackgroundTap)
  onBackgroundTapRef.current = onBackgroundTap
  const onGraphBudgetRef = useRef(onGraphBudget)
  onGraphBudgetRef.current = onGraphBudget

  // Tell the app which node budget is in force, so "Direct · N / + Related · M" count what is drawn.
  useEffect(() => {
    onGraphBudgetRef.current?.(quality.reducedGraph)
  }, [quality.reducedGraph])

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth || 600, h: el.clientHeight || 500 }))
    ro.observe(el)
    setSize({ w: el.clientWidth || 600, h: el.clientHeight || 500 })
    return () => ro.disconnect()
  }, [])

  // The canvas handles its own wheel and gesture events (graph3d/handControls). The overlays on top
  // of it (legend, hint) must not let a pinch zoom the page or a sideways swipe go back a page
  // either, so the pane swallows whatever reaches it. The note panel / sheet are not inside this
  // pane, so they keep scrolling normally.
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const swallow = (e: Event) => e.preventDefault()
    const types = ['wheel', 'gesturestart', 'gesturechange', 'gestureend'] as const
    for (const t of types) el.addEventListener(t, swallow, { passive: false })
    return () => {
      for (const t of types) el.removeEventListener(t, swallow)
    }
  }, [])

  // Scene controller: created once the force graph's renderer exists.
  useLayoutEffect(() => {
    const fg = fgRef.current
    if (!fg) return
    const scene = new GraphScene({
      compact,
      live,
      reducedMotion,
      container: containerRef.current,
      startStep,
      onContextLost: () => onFatalRef.current?.(),
      onQualityChange: setQuality,
      onSelect: (id) => onSelectRef.current(id),
      onBackgroundTap: () => onBackgroundTapRef.current?.(),
      onHover: (id) => {
        window.clearTimeout(hoverTimer.current)
        hoverTimer.current = window.setTimeout(() => setParticleHover(id), HOVER_PARTICLE_DELAY_MS)
      },
    })
    scene.attach(fg)
    scene.setChip(chipRef.current)
    sceneRef.current = scene
    void ensureLabelFonts().then(() => sceneRef.current?.refreshLabels())
    return () => {
      scene.dispose()
      if (sceneRef.current === scene) sceneRef.current = null
    }
    // Created once; option changes are pushed through `setOptions` below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    sceneRef.current?.setOptions({ compact, live, reducedMotion })
  }, [compact, live, reducedMotion])

  useEffect(() => {
    sceneRef.current?.setMeasurePaused(measurePaused)
  }, [measurePaused])

  // The covered parts of the pane (search bar, bottom sheet) arrive without a React render per frame.
  useEffect(() => {
    if (!insets) return
    sceneRef.current?.setInsets(insets.get())
    return insets.subscribe((v) => sceneRef.current?.setInsets(v))
  }, [insets])

  const adj = useMemo(() => buildAdj(graph.links), [graph.links])
  const degree = useMemo(() => degreeMap(graph.links), [graph.links])
  const quran = useMemo(() => selectQuranNodes(graph), [graph])

  // Explore all names neighbours that are not drawn (ghosts): the scene needs every node.
  useLayoutEffect(() => {
    sceneRef.current?.setLookup(quran)
  }, [quran])

  // Test hooks, only with `?debug=1`.
  useEffect(() => {
    const d = () => sceneRef.current?.debug()
    return installDebug({
      dim: '3d',
      nodeScreenPos: (key) => d()?.nodeScreenPos(key) ?? null,
      hoverId: () => d()?.hoverId() ?? null,
      setHover: (id) => d()?.setHover(id),
      expansion: () => d()?.expansion() ?? null,
      highlightedLinkCount: () => d()?.highlightedLinkCount() ?? 0,
      stats: () => d()?.stats() ?? { nodes: 0, links: 0, ringCounts: {} },
    })
  }, [])

  const visible = useMemo(
    () =>
      selectVisibleGraph({
        nodes: quran,
        links: graph.links,
        adj,
        focusId,
        mode,
        // The tier (not the "phone-like" flag) decides the budget; it also picks the hub-link fallback.
        lowPower: quality.reducedGraph,
        caps: capsFor('3d', quality.reducedGraph),
        scope,
      }),
    [quran, graph.links, adj, focusId, mode, quality.reducedGraph, scope],
  )

  const data = useMemo(
    () => buildGraphData(visible, poolRef.current, adj, degree),
    [visible, adj, degree],
  )
  // Warm up the layout only for the very first dataset; later ones should morph visibly.
  const warmupTicks = hasData.current ? 0 : 36
  useEffect(() => {
    hasData.current = data.nodes.length > 0
  }, [data])

  useLayoutEffect(() => {
    sceneRef.current?.setGraph(data.nodes, data.links, adj, mode)
  }, [data, adj, mode])

  useLayoutEffect(() => {
    sceneRef.current?.setFocus(focusId, focusLemma)
  }, [focusId, focusLemma, data])

  useEffect(() => {
    const fg = fgRef.current
    if (fg) tuneForces(fg, mode, lowPower)
  }, [mode, lowPower])

  useEffect(() => () => window.clearTimeout(hoverTimer.current), [])

  // ───────────── force-graph accessors (kept referentially stable) ─────────────

  const nodeThreeObject = useCallback((node: object) => createNodeObject(node as Node3D), [])
  const linkMaterial = useCallback((link: object) => linkMaterialFor(link as Link3D), [])

  const particleSet = useMemo(
    () =>
      live && quality.particles ? particleLinks(data.links, focusId, particleHover) : new Set<Link3D>(),
    [live, quality.particles, data.links, focusId, particleHover],
  )
  const linkParticles = useCallback((link: object) => (particleSet.has(link as Link3D) ? 2 : 0), [particleSet])

  const nodeCount = data.nodes.length
  const directNote = useMemo(
    () => directShownNote(focusId, mode, quran.find((n) => n.id === focusId), adj, visible.nodes),
    [focusId, mode, quran, adj, visible.nodes],
  )

  return (
    <div
      className="graph-pane graph-pane--3d"
      ref={containerRef}
      role="application"
      aria-label={`3D meaning graph with ${nodeCount} nodes. Drag anywhere to turn it like an object in your hand, pinch or scroll to zoom, two fingers or right-drag to move it, double-tap to re-centre, tap a node to focus it.`}
      data-node-count={nodeCount}
      data-dim="3d"
      data-scope={mode === 'local' ? scope : undefined}
    >
      {!focusId && mode === 'local' && (
        <div className="hint">Click a node (or search) — Local graph opens like Obsidian, with details on the side.</div>
      )}
      <ForceGraph3D
        ref={fgRef}
        graphData={data}
        width={size.w}
        height={size.h}
        // The camera is driven by graph3d/handControls (an arcball on the canvas); the library's
        // own controls, node dragging and ray-cast hover are switched off, and the scene picks
        // nodes itself (see GraphScene.pickNode).
        enableNavigationControls={false}
        enablePointerInteraction={false}
        enableNodeDrag={false}
        rendererConfig={RENDERER_CONFIG}
        backgroundColor={SCENE_BG}
        showNavInfo={false}
        nodeLabel={() => ''}
        nodeThreeObject={nodeThreeObject}
        nodeThreeObjectExtend={false}
        linkWidth={0}
        linkMaterial={linkMaterial}
        linkDirectionalParticles={linkParticles}
        linkDirectionalParticleSpeed={0.006}
        linkDirectionalParticleWidth={1.2}
        linkDirectionalParticleResolution={4}
        linkDirectionalParticleColor={() => '#f6e7a5'}
        d3AlphaDecay={lowPower ? 0.06 : 0.045}
        d3VelocityDecay={0.38}
        cooldownTicks={mode === 'global' ? 150 : 110}
        cooldownTime={4500}
        warmupTicks={warmupTicks}
        onEngineStop={() => sceneRef.current?.onEngineStop()}
      />
      <div className="graph3d-vignette" aria-hidden="true" />
      <GraphChip chipRef={chipRef} />
      <GraphLegend related={mode === 'local' && scope === 'related' && !!focusId} note={directNote} />
    </div>
  )
}
