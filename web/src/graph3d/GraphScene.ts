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
import { displayLabel, linkEndId, type GraphMode } from '../graphShared'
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
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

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
  private focusId: string | null = null
  private focusLemma: string | undefined
  private hoverId: string | null = null

  private readonly labels = new LabelLayer(LABEL_CAPACITY)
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
  private userMovedSinceData = false
  private flyUntil = 0
  private frameTimer = 0
  private framed = false

  private readonly raycaster = new Raycaster()
  private readonly ndc = new Vector2()
  private readonly viewport = new Vector2()
  private readonly origin = new Vector3()
  private readonly scratch = new Vector3()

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
    window.clearTimeout(this.frameTimer)
    for (const undo of this.cleanups) undo()
    this.cleanups = []

    const renderer = this.fg?.renderer()
    this.controls?.removeEventListener('start', this.onControlsStart)
    this.controls?.removeEventListener('end', this.onControlsEnd)
    if (this.controls) this.controls.autoRotate = false

    if (this.fg) this.fg.scene().background = null
    this.bloom?.dispose()
    this.labels.dispose()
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
    this.nodeById = new Map(nodes.map((n) => [n.id, n]))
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
    this.userMovedSinceData = false
    const dense = nodes.length > 200
    applyLinkDensity(dense)
    this.dense = dense
    this.bloom?.setDense(dense)
    if (this.controls) this.controls.autoRotateSpeed = mode === 'global' ? 0.9 : 0.6
    this.scheduleFrame(this.framed ? 280 : 90, this.framed ? 900 : 0)
  }

  setFocus(id: string | null, lemma: string | undefined): void {
    this.focusId = id
    this.focusLemma = lemma
    this.needTargets = true
    this.dirty = true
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

  onEngineStop(): void {
    if (this.userMovedSinceData || this.disposed) return
    this.scheduleFrame(0, this.opts.reducedMotion ? 0 : 800)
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
    this.syncMarkers(now)
    this.lighting.follow(camera, target)
    this.updateAutoRotate(now)

    const size = fg.renderer().getSize(this.viewport)
    this.labels.update(dt, {
      camera,
      width: size.x,
      height: size.y,
      refDistance: Math.max(60, camera.position.distanceTo(target)),
      locate: (id) => this.locate(id),
    })
  }

  private locate(id: string): LabelAnchor | null {
    const vis = this.visuals.get(id)
    if (!vis || vis.group.parent === null) return null
    // Labels sit outside the focus / hover ring, not just outside the sphere.
    const ring = id === this.focusId ? 1.5 : id === this.hoverId ? 1.35 : 1
    return { position: vis.group.position, radius: vis.baseR * vis.scale * ring, emphasis: vis.emph }
  }

  private recomputeTargets(): void {
    const { hoverId, focusId } = this
    const near = hoverId ? this.adj.get(hoverId) : undefined
    for (const vis of this.visuals.values()) {
      vis.emphTarget = hoverId ? (vis.id === hoverId || near?.has(vis.id) ? 1 : 0) : 1
      vis.scaleTarget =
        vis.id === focusId ? Math.max(1, FOCUS_R / vis.baseR) : vis.id === hoverId ? HOVER_GROW : 1
    }
    for (const link of this.links) {
      const s = linkEndId(link.source)
      const t = linkEndId(link.target)
      link.__target = hoverId
        ? s === hoverId || t === hoverId
          ? LINK_EMPHASIS.active
          : LINK_EMPHASIS.dim
        : focusId && (s === focusId || t === focusId)
          ? LINK_EMPHASIS.focus
          : LINK_EMPHASIS.idle
    }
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

    this.attachMarker(this.aura, focus, FOCUS_R * 5.4)
    this.attachMarker(this.focusRing, focus, FOCUS_R * 3.7)
    this.attachMarker(this.hoverRing, hover, hover ? hover.baseR * hover.scale * 3.3 : 0)
    if (focus && this.opts.live) {
      const breathe = 0.5 + 0.5 * Math.sin(now / 1100)
      this.aura.material.opacity = 0.16 + 0.07 * breathe
      this.aura.scale.setScalar(FOCUS_R * (5.2 + 0.4 * breathe))
    } else if (focus) {
      this.aura.material.opacity = 0.2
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
    const add = (id: string, must: boolean) => {
      const node = this.nodeById.get(id)
      if (!node || seen.has(id) || !this.visuals.has(id)) return
      seen.add(id)
      list.push({ id, must, content: this.contentFor(node) })
    }
    if (hoverId) add(hoverId, true)
    if (focusId) {
      add(focusId, true)
      const cap = this.opts.lowPower ? 9 : LABEL_CAPACITY - 1
      const typeRank = { root: 0, word: 1, surah: 2 } as const
      const ranked = [...(this.adj.get(focusId) ?? [])]
        .map((id) => this.nodeById.get(id))
        .filter((n): n is Node3D => Boolean(n))
        .sort(
          (a, b) =>
            (b.__baseR ?? 0) - (a.__baseR ?? 0) || typeRank[a.type] - typeRank[b.type],
        )
      for (const n of ranked) {
        if (list.length >= cap) break
        add(n.id, false)
      }
    }
    this.labels.request(list)
  }

  private contentFor(node: Node3D): LabelContent {
    const focus = node.id === this.focusId
    return {
      text: displayLabel(node),
      arabic: focus ? this.focusLemma : undefined,
      tone: focus ? 'focus' : 'normal',
    }
  }

  // ───────────────────────────── camera ─────────────────────────────

  private onControlsStart = (): void => {
    this.userActive = true
    this.userMovedSinceData = true
    this.flyUntil = 0
    window.clearTimeout(this.frameTimer)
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
    controls.autoRotate = this.opts.live && !this.opts.reducedMotion && !this.userActive && !this.hoverId && idle
  }

  /** Bounding sphere to frame: focus + neighbours (with the rest mostly in view), or everything. */
  private frameTarget(): { center: Vector3; radius: number } | null {
    const placed = this.nodes.filter((n) => n.x !== undefined)
    if (!placed.length) return null
    const focus = this.focusId ? this.nodeById.get(this.focusId) : undefined
    const at = (n: Node3D) => this.scratch.set(n.x ?? 0, n.y ?? 0, n.z ?? 0)

    if (focus && focus.x !== undefined) {
      const center = new Vector3(focus.x, focus.y ?? 0, focus.z ?? 0)
      const near = this.adj.get(focus.id)
      let ring = 0
      let all = 0
      for (const n of placed) {
        const d = at(n).distanceTo(center) + (n.__baseR ?? 3)
        all = Math.max(all, d)
        if (n.id === focus.id || near?.has(n.id)) ring = Math.max(ring, d)
      }
      return { center, radius: Math.max(40, Math.min(all, Math.max(ring * 1.08, all * 0.72))) }
    }

    const min = new Vector3(Infinity, Infinity, Infinity)
    const max = new Vector3(-Infinity, -Infinity, -Infinity)
    for (const n of placed) {
      min.min(at(n))
      max.max(at(n))
    }
    const center = min.clone().add(max).multiplyScalar(0.5)
    let radius = 0
    for (const n of placed) radius = Math.max(radius, at(n).distanceTo(center) + (n.__baseR ?? 3))
    return { center, radius: Math.max(40, radius) }
  }

  private fitDistance(radius: number): number {
    const camera = this.fg?.camera() as PerspectiveCamera | undefined
    if (!camera) return radius * 3
    const vFov = (camera.fov * Math.PI) / 180
    const hFov = 2 * Math.atan(Math.tan(vFov / 2) * camera.aspect)
    return clamp((radius / Math.sin(Math.min(vFov, hFov) / 2)) * 1.08, 70, 1800)
  }

  private scheduleFrame(delayMs: number, durationMs: number): void {
    window.clearTimeout(this.frameTimer)
    this.frameTimer = window.setTimeout(() => this.frame(durationMs), delayMs)
  }

  /** Fly (keeping the current viewing direction) so the target sphere fills the view. */
  private frame(durationMs: number): void {
    const fg = this.fg
    const target = this.frameTarget()
    if (!fg || !target || this.disposed || this.userActive) return
    const camera = fg.camera()
    const pivot = this.controls?.target ?? new Vector3()
    const dir = camera.position.clone().sub(pivot)
    if (dir.lengthSq() < 1e-3) dir.set(0.35, 0.22, 1)
    dir.normalize()
    const pos = target.center.clone().addScaledVector(dir, this.fitDistance(target.radius))
    const ms = this.opts.reducedMotion ? 0 : durationMs
    this.flyUntil = performance.now() + ms
    fg.cameraPosition(
      { x: pos.x, y: pos.y, z: pos.z },
      { x: target.center.x, y: target.center.y, z: target.center.z },
      ms,
    )
    this.framed = true
  }

  /** Double-tap on empty space: glide toward that point, like the 2D view's zoom. */
  zoomToward(clientX: number, clientY: number): void {
    const fg = this.fg
    const controls = this.controls
    if (!fg || !controls) return
    const camera = fg.camera() as PerspectiveCamera
    this.pointerNdc(clientX, clientY)
    this.raycaster.setFromCamera(this.ndc, camera)
    const distance = camera.position.distanceTo(controls.target)
    const point = this.raycaster.ray.at(distance, new Vector3())
    const next = Math.max(controls.minDistance * 1.5, distance / 1.65)
    const pos = camera.position.clone().sub(point).normalize().multiplyScalar(next).add(point)
    this.flyUntil = performance.now() + 360
    fg.cameraPosition({ x: pos.x, y: pos.y, z: pos.z }, { x: point.x, y: point.y, z: point.z }, this.opts.reducedMotion ? 0 : 360)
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
