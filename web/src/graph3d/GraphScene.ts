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
  Quaternion,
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
import { HandControls, lookFromQuaternion, type HandCallbacks, type PointerKind } from './handControls'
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
  type Node3D,
  type NodeVisual,
} from './nodeObjects'
import { HoverOverlay } from './hoverOverlay'
import { BloomPipeline } from './pipeline'
import {
  PerfOverlay,
  QualityController,
  readDevice,
  wantsPerfOverlay,
  type QualitySettings,
} from './quality'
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
  /** Phone-sized layout: smaller labels, fewer neighbour labels. (GPU load is `quality`'s job.) */
  compact: boolean
  live: boolean
  reducedMotion: boolean
  /** Receives `data-quality` / `data-dpr` and the `?perf=1` overlay. */
  container: HTMLElement | null
  /** Where on the quality ladder to begin; see `initialStep`. */
  startStep: number
  onContextLost: () => void
  /** The tier, particle or node budget changed (not fired for pixel-ratio-only tweaks). */
  onQualityChange: (settings: QualitySettings) => void
  /** A tap / click landed on a node. */
  onSelect: (id: string) => void
  /** The mouse moved onto (or off) a node. Never fires for touch. */
  onHover: (id: string | null) => void
  /** A tap landed on empty space and no second tap followed (so not a double-tap, never a drag). */
  onBackgroundTap?: () => void
}

/** Idle time before the slow orbit resumes after the user lets go. */
const IDLE_MS = 6000
const LABEL_CAPACITY = 16
/** Pick radius floor in CSS px: 22 on touch (a 44 px target), 12 with a mouse (24 px). */
const HIT_MIN_RADIUS_PX: Record<PointerKind, number> = { touch: 22, pen: 18, mouse: 12 }
/** Neighbour labels shown besides the focus and hovered node. */
const NEIGHBOUR_LABELS = { desktop: 10, phone: 6 } as const
/** The related tier (two hops from the focus): smaller, about half as bright, with dimmer links. */
const RING2 = { emph: 0.34, scale: 0.72, link: 0.5 } as const
/**
 * Phones get larger labels, rasterised at the larger size: the focus label's English line is
 * 16 x 1.15 = 18.4 px (Arabic 32 px, 1.75x), neighbours 14 x 1.08 = 15 px.
 */
const PHONE_LABEL_SIZE = { focus: 1.15, other: 1.08 } as const
/** How often neighbour labels are re-ranked by distance from the camera (ms). */
const RANK_EVERY_MS = 350
/** A neighbour that already has a label keeps it unless another beats it by this much (no flicker). */
const RANK_HYSTERESIS = 0.15
/** The focus ring: brighter than the hover ring, with a 1 Hz, 6% pulse when the camera is at rest. */
const RING_BRIGHT = '#fffdf2'
const PULSE_HZ = 1
const PULSE_DEPTH = 0.06
/** Camera speed (relative units/s) above which the ghost ring shows, and the speed at which it is fullest. */
const GHOST_MIN_SPEED = 0.12
const GHOST_FULL_SPEED = 0.9

/** How much of the narrower viewport dimension the cluster's bounding sphere fills. */
const FILL_LOCAL = 0.7
const FILL_GLOBAL = 0.8
const MIN_FRAME_RADIUS = 30
/** Time constant of the slide that recentres the view when the covered part of the pane changes (≈ 250 ms to settle). */
const VIEW_SHIFT_TAU_S = 0.075
/** A tap on empty space waits this long for a second tap before it counts as a background tap. */
const BG_TAP_WAIT_MS = 330
/** Ease-in/out duration of the move to a new focus. */
const FLY_MS = 900
/** Double-tap / double-click: glide back to the framed view. */
const RECENTRE_MS = 800
/** Cluster-sized rotation speed of the idle drift, rad/s about the camera's up axis. */
const DRIFT_RATE = { local: 0.063, global: 0.094 } as const
/** A gentle three-quarter view: depth reads from the first frame, and it is where a reset lands. */
const HOME_DIR = new Vector3(0.22, 0.14, 1).normalize()
/** Frame times in the opening of a camera fly say nothing about the device; skip them. */
const FLY_QUALITY_PAUSE_MS = 300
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
  from: { target: Vector3; dist: number; pan: Vector2; q: Quaternion }
  until: number
  snapPending: boolean
  /** Set by a double-tap: also turn (slerp) to this view direction, not just re-centre. */
  toQuat?: Quaternion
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
  private readonly hoverOverlay = new HoverOverlay()
  private readonly lighting = createLighting()
  private readonly aura = marker(glowTexture(), IVORY, 0.2)
  private readonly focusRing = marker(ringTexture(), RING_BRIGHT, 1)
  /** A fainter, larger copy of the focus ring that shows only while the camera moves: a trail to follow by eye. */
  private readonly ghostRing = marker(ringTexture(), IVORY, 0)
  private readonly hoverRing = marker(ringTexture(), IVORY, 0.7)
  private stars: Points | null = null
  private bloom: BloomPipeline | null = null
  private hand: HandControls | null = null
  private quality: QualityController | null = null
  private overlay: PerfOverlay | null = null
  private reported: QualitySettings | null = null
  private bloomApplied: boolean | null = null

  private raf = 0
  private lastT = 0
  private dirty = true
  private needTargets = true
  private disposed = false
  private cleanups: Array<() => void> = []

  private lastInteraction = 0
  private userActive = false
  private sheetDragging = false
  /** Parts of the pane the search bar (top) and bottom sheet (bottom) cover, CSS px. */
  private insets = { top: 0, bottom: 0 }
  private settledInsets = { top: 0, bottom: 0 }
  /** Lens shift (CSS px, + = scene moves up) that puts the pivot in the middle of the uncovered area. */
  private viewShift = 0
  private viewShiftGoal = 0
  private lastView = { w: 0, h: 0, shift: Number.NaN }
  private bgTapTimer = 0
  private lastTickAt = 0
  private lastCamT = 0
  private fixedDt: number | null = null
  /** Latest mouse position waiting to be picked (null = left the canvas, undefined = nothing pending). */
  private hoverPoint: { x: number; y: number } | null | undefined = undefined
  private readonly homeQuat = lookFromQuaternion(HOME_DIR)
  private sphereCache: { at: number; focusId: string | null; nodes: Node3D[]; value: { center: Vector3; radius: number } } | null =
    null
  private flyUntil = 0
  private framed = false
  private follow: Follow | null = null
  private lastFollowT = 0
  /** Smoothed camera speed (rotation + travel + zoom, relative to the view distance), per second. */
  private camSpeed = 0
  private readonly prevQuat = new Quaternion()
  private readonly prevTarget = new Vector3()
  private prevDist = 0
  private pulseAmt = 0
  private ghostAmt = 0
  private lastRank = 0
  private shownNeighbours = new Set<string>()

  private readonly pickVec = new Vector3()
  private readonly viewport = new Vector2()
  private readonly scratch = new Vector3()
  private readonly dirVec = new Vector3()
  private readonly targetVec = new Vector3()
  private readonly rightVec = new Vector3()
  private readonly upVec = new Vector3()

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

    const device = readDevice()
    const size = renderer.getSize(this.viewport)
    this.quality = new QualityController({
      startStep: this.opts.startStep,
      env: { dpr: device.dpr, area: size.x * size.y, compact: this.opts.compact },
      onApply: (settings) => this.applyQuality(settings),
    })
    if (this.opts.container && wantsPerfOverlay()) this.overlay = new PerfOverlay(this.opts.container)

    fg.lights(this.lighting.lights)
    // A background Color (not just the clear colour) is converted per render target by
    // three.js; UnrealBloomPass otherwise leaves a stale sRGB-encoded clear colour behind
    // that later float-target clears reuse, lifting the near-black to mid grey.
    fg.scene().background = new Color(SCENE_BG)
    this.stars = createStarfield(this.quality.settings.reducedGraph ? 220 : 520)
    fg.scene().add(this.stars)
    for (const m of [this.aura, this.focusRing, this.ghostRing, this.hoverRing]) fg.scene().add(m)
    fg.scene().add(this.hoverOverlay.group)

    this.bloom = new BloomPipeline(fg.postProcessingComposer(), renderer, camera)
    // The library's own OrbitControls stay constructed but switched off (the React wrapper also
    // passes `enableNavigationControls={false}`); the hand-held controller below replaces them.
    ;(fg.controls() as { enabled: boolean }).enabled = false
    this.hand = new HandControls(camera, canvas, this.handCallbacks, { inertia: !this.opts.reducedMotion })
    // Tick from inside the library's render so camera, labels and nodes are all from the same
    // instant (a rAF callback registered after the library's would draw one frame late).
    fg.scene().onBeforeRender = this.onBeforeRender
    this.exposeDebug()
    this.quality.begin()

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
    window.clearTimeout(this.bgTapTimer)
    cancelAnimationFrame(this.raf)
    this.follow = null
    for (const undo of this.cleanups) undo()
    this.cleanups = []
    this.quality?.dispose()
    this.overlay?.dispose()
    this.overlay = null

    const renderer = this.fg?.renderer()
    this.hand?.dispose()
    this.hand = null
    if (this.fg) {
      this.fg.scene().onBeforeRender = () => {}
      this.fg.scene().background = null
    }
    this.removeDebug()
    this.bloom?.dispose()
    this.labels.dispose()
    this.hoverOverlay.dispose()
    for (const m of [this.aura, this.focusRing, this.ghostRing, this.hoverRing]) m.removeFromParent()
    if (this.stars) {
      this.stars.removeFromParent()
      this.stars.geometry.dispose()
      ;(this.stars.material as Material).dispose()
    }
    disposeProtected()
    resetMaterialRamps()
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

  // ───────────────────────────── options ─────────────────────────────

  setOptions(next: Partial<Pick<SceneOptions, 'compact' | 'live' | 'reducedMotion'>>): void {
    this.opts = { ...this.opts, ...next }
    if (next.compact !== undefined) this.quality?.setEnv({ compact: next.compact })
    if (next.reducedMotion !== undefined) this.hand?.setOptions({ inertia: !next.reducedMotion })
    if (!this.opts.live && this.hand) this.hand.autoRotate = false
    this.requestLabels()
  }

  /** Pause frame-time judging while something else (the bottom sheet) is animating. */
  /**
   * The part of the pane that is covered (search bar on top, bottom sheet below). The view slides so the
   * pivot sits in the middle of what is left; when the covered area has come to rest at a new size
   * (`settled`), the cluster is also re-fitted to the visible height.
   */
  setInsets(next: { top: number; bottom: number; settled: boolean }): void {
    this.insets = { top: next.top, bottom: next.bottom }
    this.viewShiftGoal = (next.bottom - next.top) / 2
    this.dirty = true
    if (!next.settled) return
    const prev = this.settledInsets
    if (Math.abs(prev.bottom - next.bottom) < 1 && Math.abs(prev.top - next.top) < 1) return
    this.settledInsets = { top: next.top, bottom: next.bottom }
    if (this.framed && this.nodes.length && !this.userActive && this.focusId) this.beginFollow()
  }

  setMeasurePaused(paused: boolean): void {
    this.quality?.setPaused('sheet', paused)
    // Dragging the bottom sheet is not "idle": no drift under the user's thumb.
    this.sheetDragging = paused
    if (!paused) this.lastInteraction = performance.now()
  }

  /**
   * Push a quality step into the renderer: pixel ratio, bloom (on / lite / off) and its
   * MSAA. Tier-level changes (particles, node budget) are React's business and are
   * reported through `onQualityChange`.
   */
  private applyQuality(settings: QualitySettings): void {
    const fg = this.fg
    if (!fg || !this.bloom) return
    const bloomChanged = this.bloomApplied !== settings.bloom

    if (settings.bloom) {
      this.bloom.enable({ samples: settings.msaa, scale: settings.bloomScale })
      this.bloom.setDense(this.dense)
    } else {
      this.bloom.disable()
    }
    if (bloomChanged) {
      this.bloomApplied = settings.bloom
      // Labels are drawn after the bloom, in linear space; without bloom they join the main scene.
      setLabelColorSpace(settings.bloom ? NoColorSpace : SRGBColorSpace)
      if (settings.bloom) this.bloom.labelScene.add(this.labels.group)
      else fg.scene().add(this.labels.group)
      this.labels.refresh()
    }
    // Last, so the composer resizes every pass (and its targets) once, at the final ratio.
    fg.renderer().setPixelRatio(settings.pixelRatio)
    fg.postProcessingComposer().setPixelRatio(settings.pixelRatio)
    this.dirty = true

    const el = this.opts.container
    if (el) {
      el.dataset.quality = settings.tier
      el.dataset.qualityStep = String(settings.step)
      el.dataset.dpr = settings.pixelRatio.toFixed(2)
    }

    const prev = this.reported
    this.reported = settings
    if (
      !prev ||
      prev.tier !== settings.tier ||
      prev.particles !== settings.particles ||
      prev.reducedGraph !== settings.reducedGraph
    ) {
      this.opts.onQualityChange(settings)
    }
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
    this.needTargets = true
    this.dirty = true
    const dense = nodes.length > 200
    applyLinkDensity(dense)
    this.dense = dense
    this.bloom?.setDense(dense)
    if (this.hand) this.hand.autoRotateRate = mode === 'global' ? DRIFT_RATE.global : DRIFT_RATE.local
    if (this.framed) this.lastInteraction = performance.now() // let the new view read before drifting
    this.beginFollow()
    // A new graph means a layout settling and a camera fly: load that is not the device's fault.
    this.quality?.noteTransient()
    if (nodes.length > 0) this.quality?.start()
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
      this.needTargets = true
      this.dirty = true
    }
  }

  /** The layout has cooled: track its final extent for a moment, then let go. */
  onEngineStop(): void {
    if (this.follow) this.follow.until = performance.now() + SETTLE_MS
  }

  // ───────────────────────────── per frame ─────────────────────────────

  /**
   * Called by three.js at the start of the main scene's render, so the camera pose, the
   * lighting and the label layout are all computed for the instant that is about to be drawn.
   * Only things that are safe inside a render call live here; anything that can resize
   * targets or swap composer passes (the quality controller) waits for `step`.
   */
  private onBeforeRender = (): void => {
    if (!this.disposed) this.cameraStep(performance.now())
  }

  private cameraStep(now: number): void {
    const fg = this.fg
    const hand = this.hand
    if (!fg || !hand) return
    const dt = this.fixedDt !== null ? this.fixedDt / 1000 : this.lastCamT ? clamp((now - this.lastCamT) / 1000, 0.001, 0.25) : 0.016
    this.lastCamT = now
    this.lastTickAt = now
    const camera = fg.camera() as PerspectiveCamera

    this.flushHover()
    this.stepFollow(now)
    this.updateAutoRotate(now)
    hand.update(dt)
    this.stepViewShift(dt, camera)
    this.trackCameraSpeed(dt)
    this.reRankNeighbours(now)
    this.lighting.follow(camera, hand.target)

    const size = fg.renderer().getSize(this.viewport)
    // Explore all: the hovered/selected node's ghost neighbours and its "N direct links" chip ride on
    // this frame's camera, and the labels keep clear of the chip.
    this.hoverOverlay.update(dt, this.nodePosition, size.x, size.y)
    this.chipRect = this.updateChip(camera, size.x, size.y)
    this.labels.update(dt, {
      camera,
      width: size.x,
      height: size.y,
      refDistance: Math.max(60, hand.distance),
      scale: { focus: 1, other: 1 }, // sizes are baked into the label textures (see `contentFor`)
      locate: (id) => this.locate(id),
      avoid: this.chipRect ? [this.chipRect] : undefined,
    })
  }

  /** Slide the lens so the pivot stays centred in the uncovered part of the pane (see `setInsets`). */
  private stepViewShift(dt: number, camera: PerspectiveCamera): void {
    const hand = this.hand
    if (!hand || !this.fg) return
    const size = this.fg.renderer().getSize(this.viewport)
    const gap = this.viewShiftGoal - this.viewShift
    if (this.opts.reducedMotion || Math.abs(gap) < 0.05) this.viewShift = this.viewShiftGoal
    else this.viewShift += gap * (1 - Math.exp(-dt / VIEW_SHIFT_TAU_S))
    hand.viewShiftY = this.viewShift
    const v = this.lastView
    if (v.shift === this.viewShift && v.w === size.x && v.h === size.y) return
    if (Math.abs(this.viewShift) < 0.05) camera.clearViewOffset()
    else camera.setViewOffset(size.x, size.y, 0, this.viewShift, size.x, size.y)
    this.lastView = { w: size.x, h: size.y, shift: this.viewShift }
    this.dirty = true
  }

  private step = (now: number): void => {
    if (this.disposed) return
    this.raf = requestAnimationFrame(this.step)
    const fg = this.fg
    if (!fg) return
    const dt = this.fixedDt !== null ? this.fixedDt / 1000 : clamp((now - this.lastT) / 1000 || 0.016, 0.001, 0.25)
    this.lastT = now
    // The library normally renders (and so runs `cameraStep`) before this callback; if it did
    // not (animation paused), keep the camera alive from here.
    if (performance.now() - this.lastTickAt > 80) this.cameraStep(performance.now())

    this.syncVisuals()
    if (this.needTargets) {
      this.needTargets = false
      this.recomputeTargets()
    }
    if (this.dirty) this.ease(dt)
    this.syncMarkers(now, dt)

    const size = fg.renderer().getSize(this.viewport)
    this.quality?.frame(now)
    this.quality?.setEnv({ area: size.x * size.y })
    if (this.overlay && this.quality) this.overlay.update(now, this.quality.snapshot())
  }

  private locate(id: string): LabelAnchor | null {
    const ghost = this.hoverOverlay.ghostAnchor(id)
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
      this.hoverOverlay.setPlan(null)
      return
    }
    const cur = this.hoverOverlay.current
    if (cur && cur.id === probe && !this.planStale) return
    // Phone-sized layouts and the reduced quality tiers get the smaller ghost budget (#12's tier feeds #11's cap).
    const lean = this.opts.compact || (this.quality?.settings.reducedGraph ?? false)
    const degreeOf = (id: string) => this.lookup.get(id)?.degree ?? this.adj.get(id)?.size ?? 0
    const plan = planExpansion({
      id: probe,
      adj: this.adj,
      drawnNodes: new Set(this.nodeById.keys()),
      drawnLinks: this.drawnLinkKeys,
      degreeOf,
      ghostCap: lean ? GHOST_CAP.lowPower : GHOST_CAP.desktop,
    })
    const anchor = this.nodePosition(probe)?.clone() ?? null
    this.hoverOverlay.setPlan(plan, {
      camera: fg.camera() as PerspectiveCamera,
      height: fg.renderer().getSize(this.viewport).y,
      lowPower: lean,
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
        applyScale(vis)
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
      applyScale(vis)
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

  /** How fast the view is changing (rotation + travel + zoom, relative to the view distance), smoothed over ~120 ms. */
  private trackCameraSpeed(dt: number): void {
    const hand = this.hand
    if (!hand) return
    const rot = this.prevQuat.angleTo(hand.quaternion)
    const travel = this.prevTarget.distanceTo(hand.target) / Math.max(hand.distance, 1)
    const zoom = Math.abs(hand.distance - this.prevDist) / Math.max(hand.distance, 1)
    this.prevQuat.copy(hand.quaternion)
    this.prevTarget.copy(hand.target)
    this.prevDist = hand.distance
    const inst = (rot + travel + zoom) / Math.max(dt, 1e-3)
    this.camSpeed += (inst - this.camSpeed) * (1 - Math.exp(-dt / 0.12))
  }

  /** Aura, focus ring, ghost ring and hover ring ride along on their node's group. */
  private syncMarkers(now: number, dt: number): void {
    const focus = this.focusId ? this.visuals.get(this.focusId) : undefined
    const hover = this.hoverId && this.hoverId !== this.focusId ? this.visuals.get(this.hoverId) : undefined

    const focusR = FOCUS_R * this.sizeMul
    this.attachMarker(this.aura, focus, focusR * 5.4)
    this.attachMarker(this.focusRing, focus, focusR * 3.7)
    this.attachMarker(this.ghostRing, focus, focusR * 3.7)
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
    if (!focus) {
      this.ghostRing.visible = false
      return
    }

    // Idle pulse: 1 Hz, +6% scale, only while the camera is at rest and the user is not touching.
    const still = this.camSpeed < 0.05 && !this.userActive && this.opts.live && !this.opts.reducedMotion
    this.pulseAmt += ((still ? 1 : 0) - this.pulseAmt) * (1 - Math.exp(-dt / 0.25))
    const wave = 0.5 + 0.5 * Math.sin(2 * Math.PI * PULSE_HZ * (now / 1000))
    this.focusRing.scale.setScalar(focusR * 3.7 * (1 + PULSE_DEPTH * this.pulseAmt * wave))
    this.focusRing.material.opacity = 1 - 0.14 * this.pulseAmt * (1 - wave)

    // Ghost ring: a faint, larger echo that fades in with camera speed and lingers briefly after.
    const moving = this.camSpeed > GHOST_MIN_SPEED
    const target = moving ? 0.1 + 0.26 * Math.min(1, this.camSpeed / GHOST_FULL_SPEED) : 0
    this.ghostAmt += (target - this.ghostAmt) * (1 - Math.exp(-dt / (target > this.ghostAmt ? 0.1 : 0.4)))
    this.ghostRing.material.opacity = this.ghostAmt
    this.ghostRing.scale.setScalar(focusR * 3.7 * (1.32 + 0.5 * this.ghostAmt))
    this.ghostRing.visible = this.ghostAmt > 0.01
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

  /**
   * The neighbours worth a label: ranked by degree (hubs first) and by how close they are to
   * the camera (nearer ones read better and are less likely to be hidden behind others).
   * Labels already showing get a head start so rotating does not make them flicker.
   */
  private pickNeighbours(): string[] {
    const { focusId } = this
    if (!focusId) return []
    const cap = this.opts.compact ? NEIGHBOUR_LABELS.phone : NEIGHBOUR_LABELS.desktop
    const camPos = this.fg?.camera().position
    const ids = [...(this.adj.get(focusId) ?? [])].filter((id) => this.nodeById.has(id) && this.visuals.has(id))
    let maxDeg = 1
    let dMin = Infinity
    let dMax = 0
    const dist = new Map<string, number>()
    for (const id of ids) {
      maxDeg = Math.max(maxDeg, this.adj.get(id)?.size ?? 0)
      const pos = this.visuals.get(id)?.group.position
      const d = camPos && pos ? camPos.distanceTo(pos) : 0
      dist.set(id, d)
      dMin = Math.min(dMin, d)
      dMax = Math.max(dMax, d)
    }
    const span = Math.max(1e-6, dMax - dMin)
    const typeRank = { root: 0, word: 1, surah: 2 } as const
    const scored = ids.map((id) => {
      const node = this.nodeById.get(id) as Node3D
      const degree = (this.adj.get(id)?.size ?? 0) / maxDeg
      const near = 1 - ((dist.get(id) ?? 0) - dMin) / span
      const keep = this.shownNeighbours.has(id) ? RANK_HYSTERESIS : 0
      // node size and type break ties, as before
      const tie = (node.__baseR ?? 0) * 1e-3 - typeRank[node.type] * 1e-4
      return { id, score: 0.6 * degree + 0.4 * near + keep + tie }
    })
    scored.sort((a, b) => b.score - a.score)
    return scored.slice(0, cap).map((x) => x.id)
  }

  /** The camera moved, so the nearest neighbours change: re-rank a few times a second, not every frame. */
  private reRankNeighbours(now: number): void {
    if (!this.focusId || now - this.lastRank < RANK_EVERY_MS) return
    this.lastRank = now
    const next = this.pickNeighbours()
    if (next.length === this.shownNeighbours.size && next.every((id) => this.shownNeighbours.has(id))) return
    this.requestLabels()
  }

  private requestLabels(): void {
    const { focusId, hoverId } = this
    const list: LabelRequest[] = []
    const seen = new Set<string>()
    const add = (id: string, must: boolean): boolean => {
      const ghost = this.hoverOverlay.isGhost(id)
      const node = this.nodeById.get(id) ?? (ghost ? this.lookup.get(id) : undefined)
      if (!node || seen.has(id) || !(ghost || this.visuals.has(id))) return false
      seen.add(id)
      list.push({ id, must, content: this.contentFor(node) })
      return true
    }
    // Priority order: hovered, focus, then the best-ranked neighbours.
    if (hoverId) add(hoverId, true)
    // Explore all: name the highest-degree neighbours of the hovered/selected node, drawn or ghost.
    const probe = this.probeId()
    const expansion = this.hoverOverlay.current
    if (probe && expansion && expansion.id === probe) {
      add(probe, true)
      for (const id of expansion.labelled) add(id, false)
    }
    this.shownNeighbours = new Set()
    if (focusId) {
      add(focusId, true)
      for (const id of this.pickNeighbours()) if (add(id, false)) this.shownNeighbours.add(id)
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
      size: this.opts.compact ? (focus ? PHONE_LABEL_SIZE.focus : PHONE_LABEL_SIZE.other) : 1,
    }
  }

  // ───────────────────────────── camera ─────────────────────────────

  /** What the hand-held controller needs from the scene. */
  private readonly handCallbacks: HandCallbacks = {
    gestureStart: () => {
      window.clearTimeout(this.bgTapTimer)
      this.userActive = true
      this.flyUntil = 0
      this.follow = null // the user took the wheel: any fly-to or settling follow stops dead
      this.hoverPoint = null
      this.lastInteraction = performance.now()
    },
    gestureEnd: () => {
      this.userActive = false
      this.lastInteraction = performance.now()
    },
    activity: () => {
      this.flyUntil = 0
      this.follow = null
      this.lastInteraction = performance.now()
    },
    tap: (x, y, kind) => this.onTap(x, y, kind),
    doubleTap: (x, y, kind) => this.onDoubleTap(x, y, kind),
    hover: (x, y) => {
      this.hoverPoint = { x, y }
    },
    hoverEnd: () => {
      this.hoverPoint = null
    },
    limits: () => this.limits(),
  }

  private updateAutoRotate(now: number): void {
    const hand = this.hand
    if (!hand) return
    const idle = now - this.lastInteraction > IDLE_MS && now > this.flyUntil + 400
    hand.autoRotate =
      this.opts.live &&
      !this.opts.reducedMotion &&
      !this.userActive &&
      !this.sheetDragging &&
      !this.hoverId &&
      !this.follow &&
      idle
  }

  /** Tap / click: select the node under the finger (nothing happens on empty space). */
  private onTap(x: number, y: number, kind: PointerKind): void {
    const id = this.pickNode(x, y, kind)
    window.clearTimeout(this.bgTapTimer)
    if (id) {
      this.opts.onSelect(id)
      return
    }
    // Empty space. It is a background tap only if no second tap follows (that would be a double-tap, which re-centres).
    this.bgTapTimer = window.setTimeout(() => this.opts.onBackgroundTap?.(), BG_TAP_WAIT_MS)
  }

  /** Double-tap / double-click: on a different node it is just a second tap; otherwise re-centre. */
  private onDoubleTap(x: number, y: number, kind: PointerKind): void {
    window.clearTimeout(this.bgTapTimer)
    const id = this.pickNode(x, y, kind)
    if (id && id !== this.focusId) this.opts.onSelect(id)
    else this.recentre()
  }

  /** Mouse hover is resolved once per frame, however many pointermoves arrived. */
  private flushHover(): void {
    const point = this.hoverPoint
    if (point === undefined) return
    this.hoverPoint = undefined
    const id = point && !this.hand?.gestureActive ? this.pickNode(point.x, point.y, 'mouse') : null
    this.hand?.setHoverPointer(id !== null)
    if (id !== this.hoverId) {
      this.setHover(id)
      this.opts.onHover(id)
    }
  }

  /**
   * Bounding sphere of the visible nodes, in world units, centred on the focused node (the
   * thing the user is holding) or, with no focus, on the cluster. The few outermost nodes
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
    const focus = this.focusId ? this.nodeById.get(this.focusId) : undefined
    const center =
      focus && focus.x !== undefined
        ? new Vector3(focus.x, focus.y ?? 0, focus.z ?? 0)
        : new Vector3(
            mid(placed.map((n) => n.x ?? 0)),
            mid(placed.map((n) => n.y ?? 0)),
            mid(placed.map((n) => n.z ?? 0)),
          )
    const reach = placed.map(
      (n) => this.scratch.set(n.x ?? 0, n.y ?? 0, n.z ?? 0).distanceTo(center) + (n.__baseR ?? 3) * this.sizeMul,
    )
    return { center, radius: Math.max(MIN_FRAME_RADIUS, pick(reach, hi)) }
  }

  /** `boundingSphere` at most ~4 times a second: gestures ask for it on every event. */
  private sphereNow(): { center: Vector3; radius: number } | null {
    const now = performance.now()
    const c = this.sphereCache
    if (c && c.focusId === this.focusId && c.nodes === this.nodes && now - c.at < 250) return c.value
    const value = this.boundingSphere()
    this.sphereCache = value ? { at: now, focusId: this.focusId, nodes: this.nodes, value } : null
    return value
  }

  /**
   * Zoom limits for the controller. Never closer than the cluster's radius × 0.35 plus a
   * node's own radius, so a node can never clip through the camera. The far limit is 6 × the
   * radius, but never tighter than 2.4 × the framed distance: on a portrait phone the framed
   * distance alone is ~5.5 × the radius, and a literal 6× would leave no room to zoom out.
   */
  private limits(): { min: number; max: number; radius: number } {
    const sphere = this.sphereNow()
    const radius = sphere?.radius ?? 100
    const margin = FOCUS_R * this.sizeMul + 4
    return {
      min: radius * 0.35 + margin,
      max: Math.max(radius * 6, this.fitDistance(radius) * 2.4),
      radius,
    }
  }

  /** Share of the canvas height that is not covered by the search bar or the sheet (never below half). */
  private visibleFraction(): number {
    const h = this.fg?.renderer().getSize(this.viewport).y || 0
    if (h <= 0) return 1
    return clamp((h - this.insets.top - this.insets.bottom) / h, 0.5, 1)
  }

  /**
   * Camera distance at which a sphere of `radius` fills `FILL_*` of the *narrower*
   * viewport dimension (width on a phone, height on a desktop pane), from the fov and aspect.
   */
  private fitDistance(radius: number): number {
    const camera = this.fg?.camera() as PerspectiveCamera | undefined
    if (!camera) return radius * 3
    const tanV = Math.tan((camera.fov * Math.PI) / 360) * this.visibleFraction()
    const tanNarrow = Math.min(tanV, tanV * camera.aspect)
    const fill = this.mode === 'global' ? FILL_GLOBAL : FILL_LOCAL
    return clamp(radius / Math.sin(Math.atan(fill * tanNarrow)), 60, 2000)
  }

  /**
   * Tighter than the sphere: the distance at which the nodes' *projected* extent (seen from
   * the view orientation `q`) fills the same fraction of each screen axis. A flat or
   * elongated cluster is smaller on screen than its bounding sphere, so the sphere alone
   * would leave it floating in empty space. The sphere distance stays the upper bound,
   * and the fit never goes closer than 82% of it, so rotating to reveal the long axis
   * keeps every node in frame.
   */
  private projectedFit(sphere: { center: Vector3; radius: number }, q: Quaternion, sphereDist: number): number {
    const camera = this.fg?.camera() as PerspectiveCamera | undefined
    const placed = this.nodes.filter((n) => n.x !== undefined)
    if (!camera || placed.length < 4) return sphereDist
    const tanFull = Math.tan((camera.fov * Math.PI) / 360)
    const tanV = tanFull * this.visibleFraction() // the cluster must fit the uncovered height
    const tanH = tanFull * camera.aspect
    const fill = this.mode === 'global' ? FILL_GLOBAL : FILL_LOCAL
    const dir = this.dirVec.set(0, 0, 1).applyQuaternion(q) // toward the camera
    const right = this.rightVec.set(1, 0, 0).applyQuaternion(q) // the camera's real axes: the view may be rolled
    const up = this.upVec.set(0, 1, 0).applyQuaternion(q)
    const needs = placed.map((n) => {
      const px = (n.x ?? 0) - sphere.center.x
      const py = (n.y ?? 0) - sphere.center.y
      const pz = (n.z ?? 0) - sphere.center.z
      const r = (n.__baseR ?? 3) * this.sizeMul
      const depth = px * dir.x + py * dir.y + pz * dir.z
      const across = Math.abs(px * right.x + py * right.y + pz * right.z) + r
      const vertical = Math.abs(px * up.x + py * up.y + pz * up.z) + r
      return depth + Math.max(across / (fill * tanH), vertical / (fill * tanV))
    })
    needs.sort((a, b) => a - b)
    const robust = needs[Math.min(needs.length - 1, Math.round(0.96 * (needs.length - 1)))]
    return clamp(robust, sphereDist * 0.82, sphereDist)
  }

  /** Start following the cluster from wherever the camera is now (first view snaps; later ones ease). */
  private beginFollow(toQuat?: Quaternion, duration = FLY_MS): void {
    const hand = this.hand
    if (!hand || !this.nodes.length) {
      this.follow = null
      return
    }
    const now = performance.now()
    const first = !this.framed
    if (first) hand.quaternion.copy(this.homeQuat)
    const snap = first || this.opts.reducedMotion
    this.follow = {
      startedAt: now,
      duration: snap ? 0 : duration,
      from: { target: hand.target.clone(), dist: hand.distance, pan: hand.pan.clone(), q: hand.quaternion.clone() },
      until: now + (toQuat ? duration + 500 : FOLLOW_MAX_MS),
      snapPending: snap,
      toQuat,
    }
    this.lastFollowT = now
    this.framed = true
    if (!first) this.quality?.pauseFor(FLY_QUALITY_PAUSE_MS, now)
  }

  /**
   * One frame of the follower. The view direction is kept (so rotation and the user's
   * angle survive); the pivot (the focused node, or the cluster) and distance move —
   * ease-in/out toward a goal that is itself still moving as the layout settles, with any
   * pan eased back to centre. A double-tap's follower also slerps to the home orientation.
   * The camera is never allowed inside the cluster's bounding sphere.
   */
  private stepFollow(now: number): void {
    const follow = this.follow
    const hand = this.hand
    if (!follow || !hand) return
    if (this.userActive || now > follow.until) {
      this.follow = null
      return
    }
    const sphere = this.boundingSphere()
    if (!sphere) return
    const wallDt = clamp((now - this.lastFollowT) / 1000, 0, 0.25)
    this.lastFollowT = now

    const goalQ = follow.toQuat ?? hand.quaternion
    const goalDist = this.projectedFit(sphere, goalQ, this.fitDistance(sphere.radius))
    const curDist = hand.distance

    const target = this.targetVec
    let dist: number
    const t = follow.duration > 0 ? clamp((now - follow.startedAt) / follow.duration, 0, 1) : 1
    if (t < 1) {
      const e = smootherstep(t)
      target.lerpVectors(follow.from.target, sphere.center, e)
      dist = follow.from.dist + (goalDist - follow.from.dist) * e
      hand.pan.copy(follow.from.pan).multiplyScalar(1 - e)
      if (follow.toQuat) hand.quaternion.slerpQuaternions(follow.from.q, follow.toQuat, e)
    } else {
      const k = follow.snapPending ? 1 : 1 - Math.exp(-wallDt / FOLLOW_TAU_S)
      follow.snapPending = false
      target.copy(hand.target).lerp(sphere.center, k)
      dist = curDist + (goalDist - curDist) * k
      hand.pan.multiplyScalar(1 - k)
      if (follow.toQuat) hand.quaternion.copy(follow.toQuat)
    }
    // Approaching a pivot that is off the sphere's centre: still stay outside the sphere.
    dist = Math.max(dist, sphere.radius * 1.1 - target.distanceTo(sphere.center))
    hand.target.copy(target)
    hand.setDistance(dist)
    hand.stopInertia()
    hand.apply()
  }

  /** Double-tap: glide back to the framed view — pivot on the focus, home orientation, no pan. */
  recentre(): void {
    this.hand?.stopInertia()
    this.quality?.noteTransient()
    this.quality?.pauseFor(FLY_QUALITY_PAUSE_MS)
    this.beginFollow(this.homeQuat.clone(), RECENTRE_MS)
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
    if (this.hoverOverlay.current?.id === id && this.mode === 'global') shown = this.hoverOverlay.shownCount
    else if (this.mode === 'local') shown = [...(this.adj.get(id) ?? [])].filter((n) => this.nodeById.has(n)).length
    const dist = camera.position.distanceTo(vis.group.position)
    const worldPerPx = (2 * dist * Math.tan((camera.fov * Math.PI) / 360)) / Math.max(1, height)
    return showChip(this.chip, this.chipState, node, degree, shown, {
      sx: (ndc.x * 0.5 + 0.5) * width,
      sy: (-ndc.y * 0.5 + 0.5) * height,
      rPx: (vis.baseR * vis.scale) / worldPerPx,
      paneW: width,
      paneH: height,
      // Keep the chip out of the search bar (top) and the bottom sheet (bottom).
      top: this.insets.top,
      bottom: this.insets.bottom,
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
        const e = this.hoverOverlay.current
        if (!e) return null
        return {
          id: e.id,
          degree: e.degree,
          drawn: e.drawn.length,
          ghosts: e.ghosts.length,
          hidden: e.hidden,
          highlighted: this.hoverOverlay.shownCount,
          labelled: e.labelled.length,
        }
      },
      highlightedLinkCount: () => this.hoverOverlay.shownCount,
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

  /**
   * Which node is under a press? Resolved in screen space rather than by ray-casting the
   * small meshes: every node centre is projected, and the nearest one within its hit radius
   * wins. The radius is the node's own on-screen size, but never under 22 px on touch
   * (a 44 px target) or 12 px with a mouse (24 px), so a fingertip does not have to be
   * pixel-accurate. Where discs overlap, the nearer-to-camera one (the one drawn on top)
   * wins a close call. Used for tap/click selection and for mouse hover alike.
   */
  pickNode(clientX: number, clientY: number, kind: PointerKind = 'mouse'): string | null {
    const fg = this.fg
    if (!fg) return null
    const camera = fg.camera() as PerspectiveCamera
    const rect = fg.renderer().domElement.getBoundingClientRect()
    camera.updateMatrixWorld()
    const tanHalf = Math.tan((camera.fov * Math.PI) / 360)
    const minR = HIT_MIN_RADIUS_PX[kind]
    let bestId: string | null = null
    let bestScore = Infinity
    let bestDepth = Infinity
    for (const [id, vis] of this.visuals) {
      if (vis.group.parent === null) continue
      const v = this.pickVec.copy(vis.group.position).applyMatrix4(camera.matrixWorldInverse)
      const depth = -v.z
      if (depth < camera.near) continue // behind the camera
      const sx = rect.left + (v.x / (depth * tanHalf * camera.aspect) * 0.5 + 0.5) * rect.width
      const sy = rect.top + (-v.y / (depth * tanHalf) * 0.5 + 0.5) * rect.height - this.viewShift
      const dx = sx - clientX
      const dy = sy - clientY
      if (Math.abs(dx) > 120 || Math.abs(dy) > 120) continue
      const rPx = (vis.baseR * vis.scale * rect.height) / (2 * depth * tanHalf)
      const hitR = Math.max(rPx * 1.35, minR)
      const d = Math.hypot(dx, dy)
      if (d > hitR) continue
      const score = d / hitR
      if (score < bestScore - 0.15 || (score < bestScore + 0.15 && depth < bestDepth)) {
        bestId = id
        bestScore = Math.min(score, bestScore)
        bestDepth = depth
      }
    }
    return bestId
  }

  // ───────────────────────────── debug hook ─────────────────────────────

  /**
   * `?debug=1` exposes `window.__ishara3d` so test scripts can check the navigation
   * numerically (camera pose, where a node is on screen, spin speed). Off by default; it
   * only reads state, except `setFixedDt`, which pins the frame step for deterministic runs.
   */
  private exposeDebug(): void {
    if (new URLSearchParams(window.location.search).get('debug') !== '1') return
    const toArr = (v: { x: number; y: number; z: number }) => [v.x, v.y, v.z]
    const api = {
      getCameraState: () => {
        const hand = this.hand
        const camera = this.fg?.camera()
        if (!hand || !camera) return null
        const up = new Vector3(0, 1, 0).applyQuaternion(camera.quaternion)
        const q = camera.quaternion
        return {
          position: toArr(camera.position),
          quaternion: [q.x, q.y, q.z, q.w],
          up: toArr(up),
          target: toArr(hand.target),
          distance: hand.distance,
          goalDistance: hand.goalDistance,
          pan: [hand.pan.x, hand.pan.y],
          angularSpeed: hand.angularSpeed,
          wheel: hand.wheelInfo(),
          viewShift: this.viewShift,
          insets: { ...this.insets },
          pointers: hand.pointerCount,
          following: this.follow !== null,
          autoRotating: hand.autoRotate,
          focusId: this.focusId,
          hoverId: this.hoverId,
          limits: this.limits(),
          ball: hand.ballNow(),
          fov: (camera as PerspectiveCamera).fov,
          aspect: (camera as PerspectiveCamera).aspect,
          home: [this.homeQuat.x, this.homeQuat.y, this.homeQuat.z, this.homeQuat.w],
          focusWorld: this.focusWorld(),
          sphereCenter: this.sphereNow() ? toArr(this.sphereNow()!.center) : null,
          t: performance.now(),
        }
      },
      projectNode: (id: string) => this.screenOf(id),
      pick: (x: number, y: number, kind: PointerKind = 'mouse') => this.pickNode(x, y, kind),
      nodes: () => {
        const out: Array<{ id: string; x: number; y: number; r: number; depth: number; type: string }> = []
        for (const id of this.visuals.keys()) {
          const p = this.screenOf(id)
          const node = this.nodeById.get(id)
          if (p && node) out.push({ id, ...p, type: node.type })
        }
        return out
      },
      setFixedDt: (ms: number | null) => {
        this.fixedDt = ms
      },
    }
    ;(window as unknown as { __ishara3d?: typeof api }).__ishara3d = api
  }

  private focusWorld(): number[] | null {
    const vis = this.focusId ? this.visuals.get(this.focusId) : undefined
    return vis ? [vis.group.position.x, vis.group.position.y, vis.group.position.z] : null
  }

  private removeDebug(): void {
    delete (window as unknown as { __ishara3d?: unknown }).__ishara3d
  }

  /** Screen position of a node in client CSS px, its on-screen radius and depth; null if behind the camera. */
  private screenOf(id: string): { x: number; y: number; r: number; depth: number } | null {
    const fg = this.fg
    const vis = this.visuals.get(id)
    if (!fg || !vis || vis.group.parent === null) return null
    const camera = fg.camera() as PerspectiveCamera
    const rect = fg.renderer().domElement.getBoundingClientRect()
    camera.updateMatrixWorld()
    const p = this.scratch.copy(vis.group.position).project(camera)
    if (p.z > 1) return null
    const depth = camera.position.distanceTo(vis.group.position)
    const worldPerPx = (2 * depth * Math.tan((camera.fov * Math.PI) / 360)) / rect.height
    return {
      x: rect.left + (p.x * 0.5 + 0.5) * rect.width,
      y: rect.top + (-p.y * 0.5 + 0.5) * rect.height,
      r: (vis.baseR * vis.scale) / worldPerPx,
      depth,
    }
  }
}
