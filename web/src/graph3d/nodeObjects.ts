/**
 * One graph node = a Group holding
 *   core  — sphere on the shared unit geometry + shared material ladder
 *   halo  — additive glow sprite (the only per-node material; shared texture)
 *   hit   — invisible, slightly larger sphere used for hover/click picking
 */
import { AdditiveBlending, Group, Mesh, MeshBasicMaterial, Sprite, SpriteMaterial } from 'three'
import { NODE_COLORS } from '../graphShared'
import type { GraphNode, NodeType } from '../types'
import { CORE_LEVELS, coreMaterials, focusCoreMaterial } from './materials'
import { glowTexture, protect, unitSphere } from './resources'

export type NodeVisual = {
  id: string
  type: NodeType
  baseR: number
  group: Group
  core: Mesh
  halo: Sprite
  haloMat: SpriteMaterial
  hit: Mesh
  haloBase: number
  /** The focused node gets a dedicated bright material and a stronger halo. */
  focused: boolean
  /** Eased 0 (dimmed) … 1 (full brightness) and where it is heading. */
  emph: number
  emphTarget: number
  level: number
  /** Eased radius multiplier (focus / hover grow) and its target. */
  scale: number
  scaleTarget: number
}

export type Node3D = GraphNode & {
  x?: number
  y?: number
  z?: number
  vx?: number
  vy?: number
  vz?: number
  fx?: number
  fy?: number
  fz?: number
  /** Resting world radius, assigned when the node is added to the pool. */
  __baseR?: number
  /** Many-node view: halos are dimmer so overlapping glows do not wash out. */
  __dense?: boolean
  /** Set by `createNodeObject`; the scene adopts it on the next frame. */
  __vis?: NodeVisual
}

export const R_MIN = 2.6
export const R_MAX = 7.2
/** The focused node is always the largest thing in the scene. */
export const FOCUS_R = 10.8
export const HOVER_GROW = 1.18
const HALO_K = 3.8
const HALO_K_FOCUS = 5.4
/** `NodeVisual.level` while showing the focus material (ramp rungs are >= 0). */
const FOCUS_LEVEL = -2

let hitMaterial: MeshBasicMaterial | null = null
function sharedHitMaterial(): MeshBasicMaterial {
  hitMaterial ??= protect(new MeshBasicMaterial({ visible: false }))
  return hitMaterial
}

export function resetNodeResources(): void {
  hitMaterial = null
}

/** sqrt-scaled importance in roughly [0, 10.7] from how widely a node occurs. */
function importance(node: GraphNode, degree: number): number {
  if (node.type === 'surah') return Math.sqrt(Math.min(degree, 400)) / 2
  const surahs = Math.sqrt(node.surahCount ?? 1)
  const ayahs = Math.sqrt(node.ayahCount ?? node.surahCount ?? 1) / 2.7
  return (surahs + ayahs) / 2
}

export function nodeRadius(node: GraphNode, degree: number): number {
  const base = node.type === 'surah' ? 2.9 : 2.3
  return Math.min(R_MAX, Math.max(R_MIN, base + importance(node, degree) * 0.5))
}

/** Minimum pick radius in world units; larger for fingers than for a mouse. */
export function hitMinFor(coarsePointer: boolean): number {
  return coarsePointer ? 9 : 5.2
}

export function hitRadius(v: NodeVisual, hitMin: number): number {
  return Math.max(v.baseR * v.scale * 1.4, hitMin)
}

export function applyScale(v: NodeVisual, hitMin: number): void {
  v.core.scale.setScalar(v.baseR * v.scale)
  v.halo.scale.setScalar(v.baseR * v.scale * (v.focused ? HALO_K_FOCUS : HALO_K))
  v.hit.scale.setScalar(hitRadius(v, hitMin))
}

/** Push eased emphasis onto the material rung and halo opacity. */
export function applyEmphasis(v: NodeVisual): void {
  const level = v.focused ? FOCUS_LEVEL : Math.round(v.emph * (CORE_LEVELS - 1))
  if (level !== v.level) {
    v.level = level
    v.core.material = v.focused ? focusCoreMaterial(v.type) : coreMaterials(v.type)[level]
  }
  v.haloMat.opacity = v.haloBase * (v.focused ? 2.1 : 1) * Math.pow(v.emph, 1.6)
}

/**
 * `nodeThreeObject` accessor. Deliberately independent of the scene controller:
 * force-graph may run its first digest before React has committed the effect that
 * creates the controller, which then adopts `node.__vis` on its next frame.
 */
export function createNodeObject(node: Node3D, hitMin: number): Group {
  const vis = createNodeVisual(node, hitMin)
  node.__vis = vis
  return vis.group
}

function createNodeVisual(node: Node3D, hitMin: number): NodeVisual {
  const baseR = node.__baseR ?? R_MIN
  const type = node.type
  const group = new Group()

  const core = new Mesh(unitSphere(), coreMaterials(type)[0])
  const hit = new Mesh(unitSphere(), sharedHitMaterial())
  hit.userData.id = node.id

  const haloMat = new SpriteMaterial({
    map: glowTexture(),
    color: NODE_COLORS[type],
    blending: AdditiveBlending,
    transparent: true,
    depthWrite: false,
    toneMapped: false,
  })
  const halo = new Sprite(haloMat)
  halo.raycast = () => {} // the glow is decoration, never a pick target
  halo.renderOrder = 2

  group.add(core, halo, hit)

  const visual: NodeVisual = {
    id: node.id,
    type,
    baseR,
    group,
    core,
    halo,
    haloMat,
    hit,
    haloBase: node.__dense ? 0.06 : 0.3,
    focused: false,
    // New nodes grow in from nothing; the scene sets their real targets next frame.
    emph: 0,
    emphTarget: 1,
    level: -1,
    scale: 0.2,
    scaleTarget: 1,
  }
  applyScale(visual, hitMin)
  applyEmphasis(visual)
  return visual
}
