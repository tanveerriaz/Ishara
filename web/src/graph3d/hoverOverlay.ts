/**
 * Transient picture of ALL direct links of the hovered / selected node (Explore all).
 *
 * The base graph draws a thinned subset of links, so a hub can look like it has one. While a
 * node is expanded this overlay adds, without touching the force simulation or graphData:
 *   strong — thick ivory lines to every neighbour that is already drawn (also where the base
 *            picture had dropped that link)
 *   ghosts — translucent spheres for neighbours that are not drawn at all, placed on a sphere
 *            around the node, with thinner type-coloured lines to it
 * Everything is a pooled Mesh/Sprite on shared geometry + a single LineSegments2 per kind, so a
 * hover allocates nothing; `dispose()` frees what the overlay itself created.
 */
import {
  AdditiveBlending,
  Color,
  Group,
  Mesh,
  MeshBasicMaterial,
  Sprite,
  SpriteMaterial,
  Vector2,
  Vector3,
  type PerspectiveCamera,
} from 'three'
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js'
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js'
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js'
import { GHOST_CAP, hashId, NODE_COLORS, type Expansion } from '../graphShared'
import type { GraphNode, NodeType } from '../types'
import { IVORY } from './materials'
import { nodeRadius } from './nodeObjects'
import { glowTexture, unitSphere } from './resources'

const TYPES: NodeType[] = ['word', 'root', 'surah']
const STRONG_PX = 2.4
const GHOST_LINE_PX = 1.6
const OPACITY = { strong: 0.92, ghostLine: 0.7, ghostCore: 0.6, ghostHalo: 0.4 } as const
/** Ghost sphere = this fraction of the radius the same node would have in the graph. */
const GHOST_SIZE = 0.8
/** Ring radius on screen when the ghosts are placed (px), converted to world units at that depth. */
const RING_PX = { desktop: 150, lowPower: 104 } as const
/** Above this many drawn neighbours the highlight lines start to thin; fully thin CROWD_SPAN later. */
const CROWD_FROM = 14
const CROWD_SPAN = 100
const MIN_RING = 36
const MAX_RING = 190
const GOLDEN = Math.PI * (3 - Math.sqrt(5))

type Segments = {
  mesh: LineSegments2
  geometry: LineSegmentsGeometry
  material: LineMaterial
  positions: Float32Array
  colors: Float32Array
  capacity: number
}

function makeSegments(capacity: number, widthPx: number, renderOrder: number): Segments {
  const positions = new Float32Array(capacity * 6)
  const colors = new Float32Array(capacity * 6)
  const geometry = new LineSegmentsGeometry()
  // The arrays are adopted, not copied, so refilling them and flagging the buffer is enough.
  geometry.setPositions(positions)
  geometry.setColors(colors)
  geometry.instanceCount = 0
  const material = new LineMaterial({
    color: 0xffffff,
    linewidth: widthPx,
    vertexColors: true,
    transparent: true,
    opacity: 0,
    depthWrite: false,
  })
  const mesh = new LineSegments2(geometry, material)
  mesh.frustumCulled = false
  mesh.renderOrder = renderOrder
  mesh.raycast = () => {} // never a pick target
  mesh.visible = false
  return { mesh, geometry, material, positions, colors, capacity }
}

type Ghost = { id: string; type: NodeType; offset: Vector3; world: Vector3; radius: number }

export type OverlayContext = {
  camera: PerspectiveCamera
  /** Renderer height in CSS px (to convert the on-screen ring radius to world units). */
  height: number
  lowPower: boolean
  lookup: (id: string) => GraphNode | undefined
  degreeOf: (id: string) => number
}

export class HoverOverlay {
  readonly group = new Group()
  private plan: Expansion | null = null
  private wanted: Expansion | null = null
  private fade = 0
  private ghosts: Ghost[] = []
  private ghostById = new Map<string, Ghost>()
  private readonly cores: Mesh[] = []
  private readonly halos: Sprite[] = []
  private readonly coreMats: Record<NodeType, MeshBasicMaterial>
  private readonly haloMats: Record<NodeType, SpriteMaterial>
  private strong: Segments
  private ghostLines: Segments
  private readonly res = new Vector2()
  private readonly ivory = new Color(IVORY)
  private readonly tint = new Color()
  private readonly basis = { u: new Vector3(), v: new Vector3(), w: new Vector3() }
  /** Own copy of the anchor: `positionOf` hands out a shared scratch vector. */
  private readonly anchorPos = new Vector3()
  private readonly tmp = new Vector3()

  constructor() {
    this.coreMats = Object.fromEntries(
      TYPES.map((t) => [
        t,
        new MeshBasicMaterial({ color: NODE_COLORS[t], transparent: true, opacity: 0, depthWrite: false }),
      ]),
    ) as Record<NodeType, MeshBasicMaterial>
    this.haloMats = Object.fromEntries(
      TYPES.map((t) => [
        t,
        new SpriteMaterial({
          map: glowTexture(),
          color: NODE_COLORS[t],
          blending: AdditiveBlending,
          transparent: true,
          depthWrite: false,
          toneMapped: false,
          opacity: 0,
        }),
      ]),
    ) as Record<NodeType, SpriteMaterial>

    for (let i = 0; i < GHOST_CAP.desktop; i++) {
      const core = new Mesh(unitSphere(), this.coreMats.word)
      core.renderOrder = 3
      core.raycast = () => {}
      core.visible = false
      const halo = new Sprite(this.haloMats.word)
      halo.renderOrder = 2
      halo.raycast = () => {}
      halo.visible = false
      this.cores.push(core)
      this.halos.push(halo)
      this.group.add(halo, core)
    }
    this.strong = makeSegments(96, STRONG_PX, 4)
    this.ghostLines = makeSegments(GHOST_CAP.desktop, GHOST_LINE_PX, 3)
    this.group.add(this.strong.mesh, this.ghostLines.mesh)
    this.group.visible = false
  }

  /** Neighbours the overlay is showing right now (what "N direct links" refers to). */
  get shownCount(): number {
    return this.wanted ? this.wanted.drawn.length + this.wanted.ghosts.length : 0
  }

  get current(): Expansion | null {
    return this.wanted
  }

  isGhost(id: string): boolean {
    return this.wanted !== null && this.ghostById.has(id)
  }

  /** World position and size of a ghost, for label placement. */
  ghostAnchor(id: string): { position: Vector3; radius: number } | null {
    const g = this.wanted ? this.ghostById.get(id) : undefined
    return g ? { position: g.world, radius: g.radius } : null
  }

  /**
   * Expand a node (or clear with null). A new node resets the fade so its picture eases in;
   * the same node again is a no-op, so labels and ghosts never jump.
   */
  setPlan(plan: Expansion | null, ctx?: OverlayContext, anchor?: Vector3 | null): void {
    if (!plan) {
      this.wanted = null
      return
    }
    if (this.wanted?.id === plan.id && this.plan === plan) return
    this.wanted = plan
    this.plan = plan
    this.fade = 0
    if (ctx && anchor) this.layoutGhosts(plan, ctx, anchor)
  }

  /**
   * Ghosts sit on a Fibonacci sphere around the node. Its pole points at the camera (as it was
   * when the hover began), so the highest-degree ghosts form the equatorial ring in the screen
   * plane — where their labels read best — and the rest fill the front and back caps.
   */
  private layoutGhosts(plan: Expansion, ctx: OverlayContext, anchor: Vector3): void {
    const { camera, height, lowPower, lookup, degreeOf } = ctx
    const dist = Math.max(1, camera.position.distanceTo(anchor))
    const worldPerPx = (2 * dist * Math.tan((camera.fov * Math.PI) / 360)) / Math.max(1, height)
    const ring = Math.min(MAX_RING, Math.max(MIN_RING, (lowPower ? RING_PX.lowPower : RING_PX.desktop) * worldPerPx))

    const { u, v, w } = this.basis
    w.copy(camera.position).sub(anchor).normalize()
    u.set(0, 1, 0).cross(w)
    if (u.lengthSq() < 1e-6) u.set(1, 0, 0)
    u.normalize()
    v.copy(w).cross(u)

    // A node near the pane edge would push half its ghosts off screen: slide the sphere's centre
    // toward the view centre (in the screen plane) as the node nears the edge.
    const ndc = this.tmp.copy(anchor).project(camera)
    const edge = Math.min(1, Math.max(0, (Math.max(Math.abs(ndc.x), Math.abs(ndc.y)) - 0.3) / 0.6))
    const centre = new Vector3()
      .addScaledVector(u, -ndc.x * ring * edge)
      .addScaledVector(v, -ndc.y * ring * edge)

    const n = plan.ghosts.length
    const spin = ((hashId(plan.id) % 3600) / 3600) * Math.PI * 2
    const slots = Array.from({ length: n }, (_, i) => {
      const z = n === 1 ? 0 : 1 - (2 * (i + 0.5)) / n
      const r = Math.sqrt(Math.max(0, 1 - z * z))
      const a = i * GOLDEN + spin
      return { x: Math.cos(a) * r, y: Math.sin(a) * r, z }
    }).sort((a, b) => Math.abs(a.z) - Math.abs(b.z) || a.x - b.x || a.y - b.y)

    this.ghosts = plan.ghosts.map((id, i) => {
      const s = slots[i]
      const node = lookup(id)
      const type: NodeType = node?.type ?? 'word'
      const offset = centre
        .clone()
        .addScaledVector(u, s.x * ring)
        .addScaledVector(v, s.y * ring)
        .addScaledVector(w, s.z * ring)
      const radius = (node ? nodeRadius(node, degreeOf(id)) : 2.6) * GHOST_SIZE
      return { id, type, offset, world: anchor.clone().add(offset), radius }
    })
    this.ghostById = new Map(this.ghosts.map((g) => [g.id, g]))

    this.ghosts.forEach((g, i) => {
      this.cores[i].material = this.coreMats[g.type]
      this.halos[i].material = this.haloMats[g.type]
    })
  }

  private ensure(seg: Segments, count: number, widthPx: number, order: number): Segments {
    if (count <= seg.capacity) return seg
    this.group.remove(seg.mesh)
    seg.geometry.dispose()
    seg.material.dispose()
    const next = makeSegments(Math.ceil(count * 1.5), widthPx, order)
    this.group.add(next.mesh)
    return next
  }

  /** Per frame: ease the fade, follow the anchor and neighbours as the layout moves, refill the lines. */
  update(dt: number, positionOf: (id: string) => Vector3 | null, width: number, height: number): void {
    const target = this.wanted ? 1 : 0
    this.fade += (target - this.fade) * (1 - Math.exp(-dt / 0.07))
    if (Math.abs(target - this.fade) < 0.01) this.fade = target
    const plan = this.plan
    const at = plan ? positionOf(plan.id) : null
    if (!plan || !at || (this.fade === 0 && !this.wanted)) {
      if (this.group.visible) this.clear()
      return
    }
    const anchor = this.anchorPos.copy(at)
    this.group.visible = true
    this.res.set(width, height)
    const f = this.fade

    // thick ivory lines to every drawn neighbour (the base link, where it exists, glows beneath)
    this.strong = this.ensure(this.strong, plan.drawn.length, STRONG_PX, 4)
    const strong = this.strong
    let ns = 0
    for (const id of plan.drawn) {
      const p = positionOf(id)
      if (!p) continue
      const o = ns * 6
      strong.positions[o] = anchor.x
      strong.positions[o + 1] = anchor.y
      strong.positions[o + 2] = anchor.z
      strong.positions[o + 3] = p.x
      strong.positions[o + 4] = p.y
      strong.positions[o + 5] = p.z
      strong.colors[o] = strong.colors[o + 3] = this.ivory.r
      strong.colors[o + 1] = strong.colors[o + 4] = this.ivory.g
      strong.colors[o + 2] = strong.colors[o + 5] = this.ivory.b
      ns++
    }
    // Many links converge on a hub and add up to a solid wash under bloom: thin them out with count.
    const crowd = Math.min(1, Math.max(0, (plan.drawn.length - CROWD_FROM) / CROWD_SPAN))
    strong.material.linewidth = STRONG_PX * (1 - 0.55 * crowd)
    this.flush(strong, ns, OPACITY.strong * (1 - 0.62 * crowd) * f)

    // ghosts: follow the anchor, one thin type-coloured line each
    const gl = this.ghostLines
    this.ghosts.forEach((g, i) => {
      g.world.copy(anchor).add(g.offset)
      const core = this.cores[i]
      const halo = this.halos[i]
      core.position.copy(g.world)
      core.scale.setScalar(g.radius)
      halo.position.copy(g.world)
      halo.scale.setScalar(g.radius * 4)
      core.visible = halo.visible = true
      const o = i * 6
      gl.positions[o] = anchor.x
      gl.positions[o + 1] = anchor.y
      gl.positions[o + 2] = anchor.z
      gl.positions[o + 3] = g.world.x
      gl.positions[o + 4] = g.world.y
      gl.positions[o + 5] = g.world.z
      this.tint.set(NODE_COLORS[g.type])
      gl.colors[o] = gl.colors[o + 3] = this.tint.r
      gl.colors[o + 1] = gl.colors[o + 4] = this.tint.g
      gl.colors[o + 2] = gl.colors[o + 5] = this.tint.b
    })
    for (let i = this.ghosts.length; i < this.cores.length; i++) this.cores[i].visible = this.halos[i].visible = false
    this.flush(gl, this.ghosts.length, OPACITY.ghostLine * f)
    for (const t of TYPES) {
      this.coreMats[t].opacity = OPACITY.ghostCore * f
      this.haloMats[t].opacity = OPACITY.ghostHalo * f
    }
    this.strong.material.resolution.copy(this.res)
    gl.material.resolution.copy(this.res)
  }

  private flush(seg: Segments, count: number, opacity: number): void {
    seg.geometry.instanceCount = count
    const buffers = [seg.geometry.attributes.instanceStart, seg.geometry.attributes.instanceColorStart] as const
    for (const attr of buffers) {
      const data = (attr as unknown as { data?: { needsUpdate: boolean } }).data
      if (data) data.needsUpdate = true
    }
    seg.material.opacity = opacity
    seg.mesh.visible = count > 0 && opacity > 0.005
  }

  /** Fully faded out: hide everything and drop the plan. */
  private clear(): void {
    this.group.visible = false
    this.plan = null
    this.ghosts = []
    this.ghostById.clear()
    for (const c of this.cores) c.visible = false
    for (const h of this.halos) h.visible = false
    this.strong.mesh.visible = false
    this.ghostLines.mesh.visible = false
  }

  dispose(): void {
    this.wanted = null
    this.plan = null
    this.group.removeFromParent()
    for (const seg of [this.strong, this.ghostLines]) {
      seg.geometry.dispose()
      seg.material.dispose()
    }
    for (const t of TYPES) {
      this.coreMats[t].dispose()
      this.haloMats[t].dispose()
    }
    this.group.clear()
  }
}
