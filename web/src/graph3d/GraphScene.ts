/**
 * Imperative scene logic for the 3D graph. React owns the data and props;
 * this class owns everything that must change every frame without re-rendering:
 * eased hover/focus emphasis, label placement, camera framing, idle rotation,
 * picking and teardown.
 */
import type { ForceGraphMethods } from 'react-force-graph-3d'
import {
  AdditiveBlending,
  Color,
  NoColorSpace,
  Raycaster,
  SRGBColorSpace,
  Sprite,
  SpriteMaterial,
  Vector2,
  Vector3,
  type Material,
  type Object3D,
  type PerspectiveCamera,
  type Points,
} from 'three'
import type { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { spacedRoot } from '../display'
import { hideChip, newChipState, showChip, type ChipRect } from '../chipDom'
import {
  displayLabel,
  GHOST_CAP,
  linkEndId,
  NODE_COLORS,
  pairKey,
  planExpansion,
  type GraphMode,
} from '../graphShared'
import { findNode, type IsharaDebug } from '../debugHooks'
import type { GraphNode } from '../types'
import {
  LabelLayer,
  setLabelColorSpace,
  type LabelAnchor,
  type LabelContent,
  type LabelRequest,
} from './labels'
import {
  applyLinkDensity,
  IVORY,
  LINK_EMPHASIS,
  linkLevelFor,
  linkMaterials,
  resetMaterialRamps,
  SCENE_BG,
} from './materials'
import {
  applyEmphasis,
  applyScale,
  FOCUS_R,
  HOVER_GROW,
  hitMinFor,
  resetNodeResources,
  type Node3D,
  type NodeVisual,
} from './nodeObjects'
import { HoverOverlay } from './hoverOverlay'
import { BloomPipeline } from './pipeline'
import { disposeProtected, glowTexture, protect, ringTexture } from './resources'
import { createLighting, createStarfield } from './scenery'

export type FG = ForceGraphMethods

export type Link3D = {
  source: string | Node3D
  target: string | Node3D
  __lineObj?: Object3D
  /** Eased link emphasis, where it is heading, and the material rung applied. */
  __emph?: number
  __target?: number
  __level?: number
}

export type SceneOptions = {
  lowPower: boolean
  live: boolean
  reducedMotion: boolean
  coarsePointer: boolean
  onContextLost: () => void
}

/** Idle time before the slow orbit resumes after the user lets go. */
const IDLE_MS = 6000
const LABEL_CAPACITY = 16
/** Neighbour labels shown besides the focus and hovered node. */
const NEIGHBOUR_LABELS = { desktop: 10, phone: 5 } as const
/** The related tier (two hops from the focus): smaller, about half as bright, with dimmer links. */
const RING2 = { emph: 0.34, scale: 0.72, link: 0.5 } as const
/** Phones get a smaller focus label so it stays in proportion to the graph. */
const PHONE_FOCUS_LABEL_SCALE = 0.8

/** How much of the narrower viewport dimension the cluster's bounding sphere fills. */
const FILL_LOCAL = 0.7
const FILL_GLOBAL = 0.8
const MIN_FRAME_RADIUS = 30
/** Ease-in/out duration of the move to a new focus. */
const FLY_MS = 900
/** After the layout stops, keep tracking its final extent this long. */
const SETTLE_MS = 700
/** Safety stop for the follower if the simulation never reports it has cooled. */
const FOLLOW_MAX_MS = 6500
/** Time constant of the follower once the eased fly has finished. */
const FOLLOW_TAU_S = 0.24
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))
const smootherstep = (t: number) => t * t * t * (t * (t * 6 - 15) + 10)

/**
 * The camera keeps framing the cluster while the force layout settles: the layout
 * expands for ~2 s after new data, so a single fly-to computed up front would end up
 * inside it. The follower re-fits every frame instead and ends exactly on the final size.
 */
type Follow = {
  startedAt: number
  /** Ease-in/out length; 0 snaps straight to the fit (first view, reduced motion). */
  duration: number
  from: { target: Vector3; dist: number }
  until: number
  snapPending: boolean
}

function marker(texture: SpriteMaterial['map'], color: string, opacity: number): Sprite {
  const material = protect(
    new SpriteMaterial({
      map: texture,
      color: new Color(color),
      blending: AdditiveBlending,
      transparent: true,
      depthWrite: false,
      toneMapped: false,
      opacity,
    }),
  )
  const sprite = new Sprite(material)
  sprite.raycast = () => {}
  sprite.renderOrder = 3
  sprite.visible = false
  return sprite
}

export class GraphScene {
  private opts: SceneOptions
  private fg: FG | null = null
  private nodes: Node3D[] = []
  private links: Link3D[] = []
  private nodeById = new Map<string, Node3D>()
  private adj = new Map<string, Set<string>>()
  private visuals = new Map<string, NodeVisual>()
  private hitCache: Object3D[] | null = null
  private dense = false
  private mode: GraphMode = 'local'
  /** Many-node clusters get larger nodes so they stay legible at the fitted distance. */
  private sizeMul = 1
  private auraFor: string | null = null
  private focusId: string | null = null
  private focusLemma: string | undefined
  private hoverId: string | null = null
  /** Every Qur'an node (drawn or not): ghost neighbours and labels are looked up here. */
  private lookup = new Map<string, GraphNode>()
  private drawnLinkKeys = new Set<string>()
  /** The graph changed since the expansion was last planned. */
  private planStale = true
  private chip: HTMLElement | null = null
  private readonly chipState = newChipState()
  private chipRect: ChipRect | null = null

  private readonly labels = new LabelLayer(LABEL_CAPACITY)
  private readonly overlay = new HoverOverlay()
  private readonly lighting = createLighting()
  private readonly aura = marker(glowTexture(), IVORY, 0.2)
  private readonly focusRing = marker(ringTexture(), IVORY, 0.9)
  private readonly hoverRing = marker(ringTexture(), IVORY, 0.7)
  private stars: Points | null = null
  private bloom: BloomPipeline | null = null
  private controls: OrbitControls | null = null

  private raf = 0
  private lastT = 0
  private dirty = true
  private needTargets = true
  private disposed = false
  private cleanups: Array<() => void> = []

  private lastInteraction = 0
  private userActive = false
  private flyUntil = 0
  private framed = false
  private follow: Follow | null = null
  private lastFollowT = 0

  private readonly raycaster = new Raycaster()
  private readonly ndc = new Vector2()
  private readonly viewport = new Vector2()
  private readonly origin = new Vector3()
  private readonly scratch = new Vector3()
  private readonly dirVec = new Vector3()
  private readonly posVec = new Vector3()
  private readonly targetVec = new Vector3()
  private readonly relVec = new Vector3()

  constructor(opts: SceneOptions) {
    this.opts = opts
    // Start the idle clock a little in, so the opening constellation drifts soon.
    this.lastInteraction = performance.now() - IDLE_MS + 1600
  }

  // ───────────────────────────── lifecycle ─────────────────────────────

  attach(fg: FG): void {
    this.fg = fg
    const renderer = fg.renderer()
    const camera = fg.camera() as PerspectiveCamera
    const canvas = renderer.domElement

    fg.lights(this.lighting.lights)
    // A background Color (not just the clear colour) is converted per render target by
    // three.js; UnrealBloomPass otherwise leaves a stale sRGB-encoded clear colour behind
    // that later float-target clears reuse, lifting the near-black to mid grey.
    fg.scene().background = new Color(SCENE_BG)
    this.stars = createStarfield(this.opts.lowPower ? 220 : 520)
    fg.scene().add(this.stars)
    for (const m of [this.aura, this.focusRing, this.hoverRing]) fg.scene().add(m)
    fg.scene().add(this.overlay.group)

    this.bloom = new BloomPipeline(fg.postProcessingComposer(), renderer, camera)
    this.configureControls(fg.controls() as OrbitControls)
    this.syncRenderQuality()

    const lost = (e: Event) => {
      e.preventDefault()
      this.opts.onContextLost()
    }
    canvas.addEventListener('webglcontextlost', lost)
    this.cleanups.push(() => canvas.removeEventListener('webglcontextlost', lost))

    this.raf = requestAnimationFrame(this.step)
  }

  dispose(): void {
    this.disposed = true
    cancelAnimationFrame(this.raf)
    this.follow = null
    for (const undo of this.cleanups) undo()
    this.cleanups = []

    const renderer = this.fg?.renderer()
    this.controls?.removeEventListener('start', this.onControlsStart)
    this.controls?.removeEventListener('end', this.onControlsEnd)
    if (this.controls) this.controls.autoRotate = false

    if (this.fg) this.fg.scene().background = null
    this.bloom?.dispose()
    this.labels.dispose()
    this.overlay.dispose()
    for (const m of [this.aura, this.focusRing, this.hoverRing]) m.removeFromParent()
    if (this.stars) {
      this.stars.removeFromParent()
      this.stars.geometry.dispose()
      ;(this.stars.material as Material).dispose()
    }
    disposeProtected()
    resetMaterialRamps()
    resetNodeResources()
    this.visuals.clear()

    // React StrictMode runs a throwaway mount/unmount cycle in dev: only release
    // the GL context if the canvas really left the document.
    if (renderer) {
      window.setTimeout(() => {
        if (!renderer.domElement.isConnected) renderer.forceContextLoss()
      }, 60)
    }
    this.fg = null
  }

  private configureControls(controls: OrbitControls): void {
    this.controls = controls
    controls.enableDamping = !this.opts.reducedMotion
    controls.dampingFactor = 0.09
    controls.rotateSpeed = 0.7
    controls.zoomSpeed = 0.9
    controls.panSpeed = 0.8
    controls.screenSpacePanning = true
    controls.minDistance = 24
    controls.maxDistance = 2200
    controls.autoRotateSpeed = 0.6
    controls.addEventListener('start', this.onControlsStart)
    controls.addEventListener('end', this.onControlsEnd)
  }

  // ───────────────────────────── options ─────────────────────────────

  setOptions(next: Partial<Pick<SceneOptions, 'lowPower' | 'live' | 'reducedMotion'>>): void {
    const before = this.opts
    this.opts = { ...before, ...next }
    if (next.lowPower !== undefined && next.lowPower !== before.lowPower) this.syncRenderQuality()
    if (next.reducedMotion !== undefined && this.controls) {
      this.controls.enableDamping = !next.reducedMotion
    }
    if (!this.opts.live && this.controls) this.controls.autoRotate = false
    this.requestLabels()
  }

  /** Pixel ratio and bloom follow the low-power flag (no bloom, DPR ≤ 1.5). */
  private syncRenderQuality(): void {
    const fg = this.fg
    if (!fg || !this.bloom) return
    const { lowPower } = this.opts
    const dpr = window.devicePixelRatio || 1
    const ratio = lowPower ? Math.min(1.5, dpr) : Math.min(2, dpr)
    fg.renderer().setPixelRatio(ratio)
    fg.postProcessingComposer().setPixelRatio(ratio)

    if (lowPower) {
      this.bloom.disable()
      setLabelColorSpace(SRGBColorSpace)
      fg.scene().add(this.labels.group)
    } else {
      this.bloom.enable()
      this.bloom.setDense(this.dense)
      setLabelColorSpace(NoColorSpace)
      this.bloom.labelScene.add(this.labels.group)
    }
    this.labels.refresh()
  }

  refreshLabels(): void {
    this.labels.refresh()
  }

  // ───────────────────────────── data ─────────────────────────────

  /** Called whenever React hands the force graph new data. */
  setGraph(nodes: Node3D[], links: Link3D[], adj: Map<string, Set<string>>, mode: GraphMode): void {
    this.nodes = nodes
    this.links = links
    this.adj = adj
    this.mode = mode
    this.nodeById = new Map(nodes.map((n) => [n.id, n]))
    this.drawnLinkKeys = new Set(links.map((l) => pairKey(linkEndId(l.source), linkEndId(l.target))))
    this.planStale = true
    for (const id of [...this.visuals.keys()]) {
      if (!this.nodeById.has(id)) this.visuals.delete(id)
    }
    for (const node of nodes) {
      const vis = this.visuals.get(node.id)
      if (vis && node.__baseR) vis.baseR = node.__baseR
    }
    this.hitCache = null
    this.needTargets = true
    this.dirty = true
    const dense = nodes.length > 200
    applyLinkDensity(dense)
    this.dense = dense
    this.bloom?.setDense(dense)
    if (this.controls) this.controls.autoRotateSpeed = mode === 'global' ? 0.9 : 0.6
    if (this.framed) this.lastInteraction = performance.now() // let the new view read before drifting
    this.beginFollow()
  }

  setFocus(id: string | null, lemma: string | undefined): void {
    this.focusId = id
    this.focusLemma = lemma
    this.needTargets = true
    this.dirty = true
  }

  /** All nodes of the loaded graph, so neighbours that are not drawn can still be named. */
  setLookup(nodes: GraphNode[]): void {
    this.lookup = new Map(nodes.map((n) => [n.id, n]))
  }

  setChip(el: HTMLElement | null): void {
    this.chip = el
  }

  setHover(id: string | null): void {
    if (id === this.hoverId) return
    this.hoverId = id
    if (id === null) this.lastInteraction = performance.now()
    this.needTargets = true
    this.dirty = true
  }

  /**
   * Adopt visuals that `createNodeObject` attached to nodes (force-graph builds them
   * in its own digest, possibly before this controller exists).
   */
  private syncVisuals(): void {
    if (this.visuals.size === this.nodes.length) return
    let added = false
    for (const node of this.nodes) {
      if (node.__vis && !this.visuals.has(node.id)) {
        this.visuals.set(node.id, node.__vis)
        added = true
      }
    }
    if (added) {
      this.hitCache = null
      this.needTargets = true
      this.dirty = true
    }
  }

  /** The layout has cooled: track its final extent for a moment, then let go. */
  onEngineStop(): void {
    if (this.follow) this.follow.until = performance.now() + SETTLE_MS
  }

  private hitMin(): number {
    return hitMinFor(this.opts.coarsePointer)
  }

  // ───────────────────────────── per frame ─────────────────────────────

  private step = (now: number): void => {
    if (this.disposed) return
    this.raf = requestAnimationFrame(this.step)
    const fg = this.fg
    if (!fg) return
    const dt = clamp((now - this.lastT) / 1000 || 0.016, 0.001, 0.05)
    this.lastT = now
    const camera = fg.camera() as PerspectiveCamera
    const controls = this.controls
    const target = controls?.target ?? this.origin

    this.syncVisuals()
    if (this.needTargets) {
      this.needTargets = false
      this.recomputeTargets()
    }
    if (this.dirty) this.ease(dt)
    this.stepFollow(now)
    this.syncMarkers(now)
    this.lighting.follow(camera, target)
    this.updateAutoRotate(now)

    const size = fg.renderer().getSize(this.viewport)
    this.overlay.update(dt, this.nodePosition, size.x, size.y)
    this.chipRect = this.updateChip(camera, size.x, size.y)
    const phone = this.opts.lowPower
    this.labels.update(dt, {
      camera,
      width: size.x,
      height: size.y,
      refDistance: Math.max(60, camera.position.distanceTo(target)),
      scale: { focus: phone ? PHONE_FOCUS_LABEL_SCALE : 1, other: 1 },
      locate: (id) => this.locate(id),
      avoid: this.chipRect ? [this.chipRect] : undefined,
    })
  }

  private locate(id: string): LabelAnchor | null {
    const ghost = this.overlay.ghostAnchor(id)
    if (ghost) return { position: ghost.position, radius: ghost.radius, emphasis: 1 }
    const vis = this.visuals.get(id)
    if (!vis || vis.group.parent === null) return null
    // Labels sit outside the focus / hover ring, not just outside the sphere.
    const ring = id === this.focusId ? 1.5 : id === this.hoverId ? 1.35 : 1
    return { position: vis.group.position, radius: vis.baseR * vis.scale * ring, emphasis: vis.emph }
  }

  /**
   * The node whose neighbourhood is spotlighted: the hovered one, else — in Explore all only —
   * the selected one (touch has no hover). In the local view the focus is always lit anyway.
   */
  private probeId(): string | null {
    return this.hoverId ?? (this.mode === 'global' ? this.focusId : null)
  }

  /** 0 focus, 1 direct neighbour, 2 related (two hops), 9 = no tiers (Explore all / no focus). */
  private ringOf(id: string): 0 | 1 | 2 | 9 {
    if (this.mode !== 'local' || !this.focusId) return 9
    if (id === this.focusId) return 0
    return this.adj.get(this.focusId)?.has(id) ? 1 : 2
  }

  private readonly nodePosition = (id: string): Vector3 | null => {
    const n = this.nodeById.get(id)
    return n && n.x !== undefined ? this.scratchPos.set(n.x, n.y ?? 0, n.z ?? 0) : null
  }
  private readonly scratchPos = new Vector3()

  /** Show all direct links of the probed node as transient ghosts + highlight lines (Explore all). */
  private syncExpansion(probe: string | null): void {
    const fg = this.fg
    const node = probe ? this.nodeById.get(probe) : undefined
    if (!fg || !probe || !node || this.mode !== 'global') {
      this.overlay.setPlan(null)
      return
    }
    const cur = this.overlay.current
    if (cur && cur.id === probe && !this.planStale) return
    const degreeOf = (id: string) => this.lookup.get(id)?.degree ?? this.adj.get(id)?.size ?? 0
    const plan = planExpansion({
      id: probe,
      adj: this.adj,
      drawnNodes: new Set(this.nodeById.keys()),
      drawnLinks: this.drawnLinkKeys,
      degreeOf,
      ghostCap: this.opts.lowPower ? GHOST_CAP.lowPower : GHOST_CAP.desktop,
    })
    const anchor = this.nodePosition(probe)?.clone() ?? null
    this.overlay.setPlan(plan, {
      camera: fg.camera() as PerspectiveCamera,
      height: fg.renderer().getSize(this.viewport).y,
      lowPower: this.opts.lowPower,
      lookup: (id) => this.lookup.get(id),
      degreeOf,
    }, anchor)
    this.planStale = false
  }

  private recomputeTargets(): void {
    const { hoverId, focusId } = this
    const probe = this.probeId()
    const near = probe ? this.adj.get(probe) : undefined
    // A hub's many highlighted base links would add up to a white wash; the next rung down keeps them readable.
    const crowded = (near?.size ?? 0) > 40
    // Bigger clusters sit farther from the camera once fitted; grow nodes with them
    // (≈ cube root of the node count, since layouts fill a volume).
    this.sizeMul = this.mode === 'local' ? clamp(Math.cbrt(this.nodes.length / 34), 1, 1.55) : 1
    for (const vis of this.visuals.values()) {
      const focused = vis.id === focusId
      if (vis.focused !== focused) {
        vis.focused = focused
        applyEmphasis(vis)
        applyScale(vis, this.hitMin())
      }
      // The focus stays at full brightness even while something else is hovered; the related tier rests dimmer.
      const ring = this.ringOf(vis.id)
      vis.emphTarget = focused ? 1 : !probe ? (ring === 2 ? RING2.emph : 1) : vis.id === probe || near?.has(vis.id) ? 1 : 0
      const grow = focused ? Math.max(1, FOCUS_R / vis.baseR) : vis.id === hoverId ? HOVER_GROW : 1
      const tier = ring === 2 && vis.id !== hoverId ? RING2.scale : 1
      vis.scaleTarget = grow * this.sizeMul * tier
    }
    for (const link of this.links) {
      const s = linkEndId(link.source)
      const t = linkEndId(link.target)
      link.__target = probe
        ? s === probe || t === probe
          ? crowded
            ? LINK_EMPHASIS.focus * 0.8
            : LINK_EMPHASIS.active
          : LINK_EMPHASIS.dim
        : focusId && (s === focusId || t === focusId)
          ? LINK_EMPHASIS.focus
          : this.ringOf(s) === 2 || this.ringOf(t) === 2
            ? LINK_EMPHASIS.idle * RING2.link
            : LINK_EMPHASIS.idle
    }
    this.syncExpansion(probe)
    this.requestLabels()
  }

  private ease(dt: number): void {
    const calm = this.opts.reducedMotion
    const kEmph = 1 - Math.exp(-dt / (calm ? 0.04 : 0.13))
    const kScale = 1 - Math.exp(-dt / (calm ? 0.04 : 0.17))
    let moving = false

    for (const vis of this.visuals.values()) {
      const de = vis.emphTarget - vis.emph
      const ds = vis.scaleTarget - vis.scale
      if (Math.abs(de) < 0.004 && Math.abs(ds) < 0.002) {
        if (de === 0 && ds === 0) continue
        vis.emph = vis.emphTarget
        vis.scale = vis.scaleTarget
      } else {
        vis.emph += de * kEmph
        vis.scale += ds * kScale
        moving = true
      }
      applyEmphasis(vis)
      applyScale(vis, this.hitMin())
    }

    const ramp = linkMaterials()
    for (const link of this.links) {
      const target = link.__target ?? LINK_EMPHASIS.idle
      let emph = link.__emph ?? 0
      const de = target - emph
      if (Math.abs(de) < 0.01) emph = target
      else {
        emph += de * kEmph
        moving = true
      }
      link.__emph = emph
      const level = linkLevelFor(emph)
      if (level !== link.__level) {
        link.__level = level
        const line = link.__lineObj as (Object3D & { material?: Material }) | undefined
        if (line) line.material = ramp[level]
      }
    }
    this.dirty = moving
  }

  /** Aura, focus ring and hover ring ride along on their node's group. */
  private syncMarkers(now: number): void {
    const focus = this.focusId ? this.visuals.get(this.focusId) : undefined
    const hover = this.hoverId && this.hoverId !== this.focusId ? this.visuals.get(this.hoverId) : undefined

    const focusR = FOCUS_R * this.sizeMul
    this.attachMarker(this.aura, focus, focusR * 5.4)
    this.attachMarker(this.focusRing, focus, focusR * 3.7)
    this.attachMarker(this.hoverRing, hover, hover ? hover.baseR * hover.scale * 3.3 : 0)
    if (focus && this.auraFor !== focus.id) {
      // The aura glows in the focused node's own hue (the ring stays ivory).
      this.aura.material.color.set(NODE_COLORS[focus.type])
      this.auraFor = focus.id
    }
    if (focus && this.opts.live) {
      const breathe = 0.5 + 0.5 * Math.sin(now / 1100)
      this.aura.material.opacity = 0.26 + 0.08 * breathe
      this.aura.scale.setScalar(focusR * (5.2 + 0.4 * breathe))
    } else if (focus) {
      this.aura.material.opacity = 0.3
    }
  }

  private attachMarker(sprite: Sprite, vis: NodeVisual | undefined, size: number): void {
    if (!vis) {
      sprite.visible = false
      return
    }
    if (sprite.parent !== vis.group) vis.group.add(sprite)
    if (!(sprite === this.aura && this.opts.live)) sprite.scale.setScalar(size)
    sprite.visible = true
  }

  private requestLabels(): void {
    const { focusId, hoverId } = this
    const list: LabelRequest[] = []
    const seen = new Set<string>()
    const add = (id: string, must: boolean): boolean => {
      const ghost = this.overlay.isGhost(id)
      const node = this.nodeById.get(id) ?? (ghost ? this.lookup.get(id) : undefined)
      if (!node || seen.has(id) || !(ghost || this.visuals.has(id))) return false
      seen.add(id)
      list.push({ id, must, content: this.contentFor(node) })
      return true
    }
    // Priority order: hovered, focus, then the most important neighbours.
    if (hoverId) add(hoverId, true)
    // Explore all: name the highest-degree neighbours of the hovered/selected node, drawn or ghost.
    const probe = this.probeId()
    const expansion = this.overlay.current
    if (probe && expansion && expansion.id === probe) {
      add(probe, true)
      for (const id of expansion.labelled) add(id, false)
    }
    if (focusId) {
      add(focusId, true)
      const cap = this.opts.lowPower ? NEIGHBOUR_LABELS.phone : NEIGHBOUR_LABELS.desktop
      const typeRank = { root: 0, word: 1, surah: 2 } as const
      const ranked = [...(this.adj.get(focusId) ?? [])]
        .map((id) => this.nodeById.get(id))
        .filter((n): n is Node3D => Boolean(n))
        .sort(
          (a, b) =>
            (b.__baseR ?? 0) - (a.__baseR ?? 0) || typeRank[a.type] - typeRank[b.type],
        )
      let shown = 0
      for (const n of ranked) {
        if (shown >= cap) break
        if (add(n.id, false)) shown++
      }
    }
    this.labels.request(list)
  }

  private contentFor(node: Node3D): LabelContent {
    const focus = node.id === this.focusId
    // The focused node prefers the loaded note's lemma; every other label (neighbours,
    // hover) uses the lemma exported on the graph node. Surahs have none, so no Arabic line.
    const lemma = (focus ? this.focusLemma : undefined) || node.lemma
    return {
      text: displayLabel(node),
      // Root letters read as letters, not as a word: عذب → ع ذ ب (as in the note panel).
      arabic: lemma ? (node.type === 'root' ? spacedRoot(lemma) || lemma : lemma) : undefined,
      tone: focus ? 'focus' : node.id === this.hoverId ? 'hover' : 'normal',
    }
  }

  // ───────────────────────────── camera ─────────────────────────────

  private onControlsStart = (): void => {
    this.userActive = true
    this.flyUntil = 0
    this.follow = null // the user took the wheel
    if (this.controls) this.controls.autoRotate = false
  }

  private onControlsEnd = (): void => {
    this.userActive = false
    this.lastInteraction = performance.now()
  }

  private updateAutoRotate(now: number): void {
    const controls = this.controls
    if (!controls) return
    const idle = now - this.lastInteraction > IDLE_MS && now > this.flyUntil + 400
    controls.autoRotate =
      this.opts.live && !this.opts.reducedMotion && !this.userActive && !this.hoverId && !this.follow && idle
  }

  /**
   * Bounding sphere of the visible nodes, in world units. The few outermost nodes
   * (4% each side) are trimmed so one stray surah cannot shrink the whole cluster.
   */
  private boundingSphere(): { center: Vector3; radius: number } | null {
    const placed = this.nodes.filter((n) => n.x !== undefined)
    if (!placed.length) return null
    const trim = placed.length >= 12
    const lo = trim ? 0.04 : 0
    const hi = trim ? 0.96 : 1
    const pick = (values: number[], p: number) => {
      const sorted = [...values].sort((a, b) => a - b)
      return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(p * (sorted.length - 1))))]
    }
    const mid = (values: number[]) => (pick(values, lo) + pick(values, hi)) / 2
    const center = new Vector3(
      mid(placed.map((n) => n.x ?? 0)),
      mid(placed.map((n) => n.y ?? 0)),
      mid(placed.map((n) => n.z ?? 0)),
    )
    const reach = placed.map(
      (n) => this.scratch.set(n.x ?? 0, n.y ?? 0, n.z ?? 0).distanceTo(center) + (n.__baseR ?? 3) * this.sizeMul,
    )
    return { center, radius: Math.max(MIN_FRAME_RADIUS, pick(reach, hi)) }
  }

  /**
   * Camera distance at which a sphere of `radius` fills `FILL_*` of the *narrower*
   * viewport dimension (width on a phone, height on a desktop pane), from the fov and aspect.
   */
  private fitDistance(radius: number): number {
    const camera = this.fg?.camera() as PerspectiveCamera | undefined
    if (!camera) return radius * 3
    const tanV = Math.tan((camera.fov * Math.PI) / 360)
    const tanNarrow = Math.min(tanV, tanV * camera.aspect)
    const fill = this.mode === 'global' ? FILL_GLOBAL : FILL_LOCAL
    return clamp(radius / Math.sin(Math.atan(fill * tanNarrow)), 60, 2000)
  }

  /**
   * Tighter than the sphere: the distance at which the nodes' *projected* extent (from
   * the current view direction) fills the same fraction of each screen axis. A flat or
   * elongated cluster is smaller on screen than its bounding sphere, so the sphere alone
   * would leave it floating in empty space. The sphere distance stays the upper bound,
   * and the fit never goes closer than 82% of it, so rotating to reveal the long axis
   * keeps every node in frame.
   */
  private projectedFit(sphere: { center: Vector3; radius: number }, dir: Vector3, sphereDist: number): number {
    const camera = this.fg?.camera() as PerspectiveCamera | undefined
    const placed = this.nodes.filter((n) => n.x !== undefined)
    if (!camera || placed.length < 4) return sphereDist
    const tanV = Math.tan((camera.fov * Math.PI) / 360)
    const tanH = tanV * camera.aspect
    const fill = this.mode === 'global' ? FILL_GLOBAL : FILL_LOCAL
    const right = this.scratch.set(0, 1, 0).cross(dir).normalize() // camera looks along -dir
    const rx = right.x
    const ry = right.y
    const rz = right.z
    const upX = dir.y * rz - dir.z * ry
    const upY = dir.z * rx - dir.x * rz
    const upZ = dir.x * ry - dir.y * rx
    const needs = placed.map((n) => {
      const px = (n.x ?? 0) - sphere.center.x
      const py = (n.y ?? 0) - sphere.center.y
      const pz = (n.z ?? 0) - sphere.center.z
      const r = (n.__baseR ?? 3) * this.sizeMul
      const depth = px * dir.x + py * dir.y + pz * dir.z // toward the camera
      const across = Math.abs(px * rx + py * ry + pz * rz) + r
      const vertical = Math.abs(px * upX + py * upY + pz * upZ) + r
      return depth + Math.max(across / (fill * tanH), vertical / (fill * tanV))
    })
    needs.sort((a, b) => a - b)
    const robust = needs[Math.min(needs.length - 1, Math.round(0.96 * (needs.length - 1)))]
    return clamp(robust, sphereDist * 0.82, sphereDist)
  }

  /** Start following the cluster from wherever the camera is now (first view snaps; later ones ease). */
  private beginFollow(): void {
    const camera = this.fg?.camera()
    const controls = this.controls
    if (!camera || !controls || !this.nodes.length) {
      this.follow = null
      return
    }
    const now = performance.now()
    const first = !this.framed
    this.follow = {
      startedAt: now,
      duration: first || this.opts.reducedMotion ? 0 : FLY_MS,
      from: { target: controls.target.clone(), dist: camera.position.distanceTo(controls.target) },
      until: now + FOLLOW_MAX_MS,
      snapPending: first || this.opts.reducedMotion,
    }
    this.lastFollowT = now
    this.framed = true
  }

  /**
   * One frame of the follower. The view direction is kept (so rotation and the user's
   * angle survive); only the pivot and distance move — ease-in/out toward a goal that is
   * itself still moving as the layout settles. The camera is never allowed inside the
   * cluster's bounding sphere, so a fly-to always approaches from outside.
   */
  private stepFollow(now: number): void {
    const follow = this.follow
    const fg = this.fg
    const controls = this.controls
    if (!follow || !fg || !controls) return
    if (this.userActive || now > follow.until) {
      this.follow = null
      return
    }
    const sphere = this.boundingSphere()
    if (!sphere) return
    const camera = fg.camera()
    const wallDt = clamp((now - this.lastFollowT) / 1000, 0, 0.25)
    this.lastFollowT = now

    const dir = this.dirVec.copy(camera.position).sub(controls.target)
    const curDist = dir.length()
    if (curDist < 1e-3) dir.set(0.35, 0.22, 1)
    dir.normalize()
    const goalDist = this.projectedFit(sphere, dir, this.fitDistance(sphere.radius))

    const target = this.targetVec
    let dist: number
    const t = follow.duration > 0 ? clamp((now - follow.startedAt) / follow.duration, 0, 1) : 1
    if (t < 1) {
      const s = smootherstep(t)
      target.lerpVectors(follow.from.target, sphere.center, s)
      dist = follow.from.dist + (goalDist - follow.from.dist) * s
    } else {
      const k = follow.snapPending ? 1 : 1 - Math.exp(-wallDt / FOLLOW_TAU_S)
      follow.snapPending = false
      target.copy(controls.target).lerp(sphere.center, k)
      dist = curDist + (goalDist - curDist) * k
    }

    const pos = this.posVec.copy(target).addScaledVector(dir, dist)
    const rel = this.relVec.copy(pos).sub(sphere.center)
    const clearance = sphere.radius * 1.1
    if (rel.length() < clearance) {
      if (rel.lengthSq() < 1e-6) rel.copy(dir)
      pos.copy(sphere.center).addScaledVector(rel.normalize(), clearance)
    }
    controls.target.copy(target)
    camera.position.copy(pos)
  }

  /** Double-tap on empty space: glide toward that point, like the 2D view's zoom. */
  zoomToward(clientX: number, clientY: number): void {
    const fg = this.fg
    const controls = this.controls
    if (!fg || !controls) return
    const camera = fg.camera() as PerspectiveCamera
    this.follow = null
    this.pointerNdc(clientX, clientY)
    this.raycaster.setFromCamera(this.ndc, camera)
    const distance = camera.position.distanceTo(controls.target)
    const point = this.raycaster.ray.at(distance, new Vector3())
    const next = Math.max(controls.minDistance * 1.5, distance / 1.65)
    const pos = camera.position.clone().sub(point).normalize().multiplyScalar(next).add(point)
    this.flyUntil = performance.now() + 360
    fg.cameraPosition({ x: pos.x, y: pos.y, z: pos.z }, { x: point.x, y: point.y, z: point.z }, this.opts.reducedMotion ? 0 : 360)
  }

  // ───────────────────────────── chip + debug ─────────────────────────────

  /** The `<label> · N direct links` chip rides beside the probed node (hover, or selection in Explore all). */
  private updateChip(camera: PerspectiveCamera, width: number, height: number): ChipRect | null {
    const id = this.probeId()
    const vis = id ? this.visuals.get(id) : undefined
    const node = id ? this.nodeById.get(id) : undefined
    if (!id || !vis || !node || vis.group.parent === null) {
      hideChip(this.chip, this.chipState)
      return null
    }
    const ndc = this.scratch.copy(vis.group.position).project(camera)
    if (ndc.z > 1 || Math.abs(ndc.x) > 1.05 || Math.abs(ndc.y) > 1.05) {
      hideChip(this.chip, this.chipState)
      return null
    }
    const degree = node.degree ?? this.adj.get(id)?.size ?? 0
    let shown = degree
    if (this.overlay.current?.id === id && this.mode === 'global') shown = this.overlay.shownCount
    else if (this.mode === 'local') shown = [...(this.adj.get(id) ?? [])].filter((n) => this.nodeById.has(n)).length
    const dist = camera.position.distanceTo(vis.group.position)
    const worldPerPx = (2 * dist * Math.tan((camera.fov * Math.PI) / 360)) / Math.max(1, height)
    return showChip(this.chip, this.chipState, node, degree, shown, {
      sx: (ndc.x * 0.5 + 0.5) * width,
      sy: (-ndc.y * 0.5 + 0.5) * height,
      rPx: (vis.baseR * vis.scale) / worldPerPx,
      paneW: width,
      paneH: height,
    })
  }

  /** `window.__ishara` accessors (only installed with `?debug=1`). */
  debug(): Omit<IsharaDebug, 'dim'> {
    return {
      nodeScreenPos: (key) => {
        const fg = this.fg
        const node = findNode(this.nodes, key, displayLabel)
        const vis = node ? this.visuals.get(node.id) : undefined
        if (!fg || !node || !vis) return null
        const rect = fg.renderer().domElement.getBoundingClientRect()
        const ndc = new Vector3().copy(vis.group.position).project(fg.camera())
        return {
          id: node.id,
          x: rect.left + (ndc.x * 0.5 + 0.5) * rect.width,
          y: rect.top + (-ndc.y * 0.5 + 0.5) * rect.height,
        }
      },
      hoverId: () => this.hoverId,
      setHover: (id) => this.setHover(id),
      expansion: () => {
        const e = this.overlay.current
        if (!e) return null
        return {
          id: e.id,
          degree: e.degree,
          drawn: e.drawn.length,
          ghosts: e.ghosts.length,
          hidden: e.hidden,
          highlighted: this.overlay.shownCount,
          labelled: e.labelled.length,
        }
      },
      highlightedLinkCount: () => this.overlay.shownCount,
      stats: () => {
        const ringCounts: Record<string, number> = {}
        for (const n of this.nodes) {
          const ring = String(this.ringOf(n.id))
          ringCounts[ring] = (ringCounts[ring] ?? 0) + 1
        }
        return { nodes: this.nodes.length, links: this.links.length, ringCounts }
      },
    }
  }

  // ───────────────────────────── picking ─────────────────────────────

  private pointerNdc(clientX: number, clientY: number): void {
    const rect = this.fg?.renderer().domElement.getBoundingClientRect()
    if (!rect) return
    this.ndc.set(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1)
  }

  /** Fresh raycast at click time (the library's hover pick can be a frame stale on touch). */
  pickNode(clientX: number, clientY: number): string | null {
    const fg = this.fg
    if (!fg) return null
    this.hitCache ??= [...this.visuals.values()].map((v) => v.hit)
    this.pointerNdc(clientX, clientY)
    this.raycaster.setFromCamera(this.ndc, fg.camera())
    const hit = this.raycaster.intersectObjects(this.hitCache, false)[0]
    return hit ? String(hit.object.userData.id) : null
  }
}
