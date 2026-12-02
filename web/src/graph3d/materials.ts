/**
 * Shared material ramps. Instead of one material per node/link we keep a small
 * ladder of materials per node type (brightness) and per link (emphasis) and
 * swap between rungs while eased values fade — smooth dimming with a fixed,
 * tiny number of materials and shader programs.
 */
import { Color, LineBasicMaterial, MeshStandardMaterial } from 'three'
import { NODE_COLORS } from '../graphShared'
import type { NodeType } from '../types'
import { protect } from './resources'

/** Scene background; also what dimmed nodes blend toward. */
export const SCENE_BG = '#141414'
export const IVORY = '#faf2d6'

export const CORE_LEVELS = 7
export const LINK_LEVELS = 11

/** Dimmed nodes keep this fraction of their colour (≈ the 0.15–0.2 opacity ask). */
const MIN_BRIGHTNESS = 0.2

/** Emphasis anchors for links: dim → idle → focus-adjacent → hovered. */
export const LINK_EMPHASIS = { dim: 0, idle: 0.4, focus: 0.72, active: 1 } as const

let cores: Record<NodeType, MeshStandardMaterial[]> | null = null
let focusCores: Record<NodeType, MeshStandardMaterial> | null = null
let links: LineBasicMaterial[] | null = null

export function brightnessAt(level: number): number {
  return MIN_BRIGHTNESS + (1 - MIN_BRIGHTNESS) * (level / (CORE_LEVELS - 1))
}

function buildCoreRamp(type: NodeType): MeshStandardMaterial[] {
  const bg = new Color(SCENE_BG)
  const base = new Color(NODE_COLORS[type])
  return Array.from({ length: CORE_LEVELS }, (_, level) => {
    const b = brightnessAt(level)
    return protect(
      new MeshStandardMaterial({
        color: bg.clone().lerp(base, b),
        emissive: base.clone().multiplyScalar(0.16 * b),
        roughness: 0.52,
        metalness: 0.08,
      }),
    )
  })
}

/** `CORE_LEVELS` opaque sphere materials for a node type, dimmest first. */
export function coreMaterials(type: NodeType): MeshStandardMaterial[] {
  cores ??= {
    word: buildCoreRamp('word'),
    root: buildCoreRamp('root'),
    surah: buildCoreRamp('surah'),
  }
  return cores[type]
}

function buildFocusCore(type: NodeType): MeshStandardMaterial {
  const base = new Color(NODE_COLORS[type])
  return protect(
    new MeshStandardMaterial({
      color: base,
      emissive: base.clone().multiplyScalar(0.5),
      roughness: 0.38,
      metalness: 0.05,
    }),
  )
}

/**
 * The focused node is the brightest, most saturated thing on screen: full-strength
 * colour plus strong emissive, so its shaded side never goes muddy.
 */
export function focusCoreMaterial(type: NodeType): MeshStandardMaterial {
  focusCores ??= {
    word: buildFocusCore('word'),
    root: buildFocusCore('root'),
    surah: buildFocusCore('surah'),
  }
  return focusCores[type]
}

type LinkStop = { at: number; opacity: number; mix: number }

// DESIGN-SCHEME: link default rgba(248,205,55,0.24); active rgba(244,244,240,0.52).
// Idle links sit below that default: in a 3D close-up dozens of long hairlines cross the
// view, so quiet ones recede while focus/hover links carry the brightness.
const LINK_STOPS: LinkStop[] = [
  { at: LINK_EMPHASIS.dim, opacity: 0.035, mix: 0 },
  { at: LINK_EMPHASIS.idle, opacity: 0.14, mix: 0 },
  { at: LINK_EMPHASIS.focus, opacity: 0.5, mix: 0.6 },
  { at: LINK_EMPHASIS.active, opacity: 0.66, mix: 1 },
]

function stopAt(emphasis: number): { opacity: number; mix: number } {
  for (let i = 1; i < LINK_STOPS.length; i++) {
    const a = LINK_STOPS[i - 1]
    const b = LINK_STOPS[i]
    if (emphasis <= b.at) {
      const t = (emphasis - a.at) / (b.at - a.at)
      return { opacity: a.opacity + (b.opacity - a.opacity) * t, mix: a.mix + (b.mix - a.mix) * t }
    }
  }
  const last = LINK_STOPS[LINK_STOPS.length - 1]
  return { opacity: last.opacity, mix: last.mix }
}

export function linkLevelFor(emphasis: number): number {
  return Math.round(Math.min(1, Math.max(0, emphasis)) * (LINK_LEVELS - 1))
}

/** Translucent hairline materials from dim (0) to active (`LINK_LEVELS - 1`). */
export function linkMaterials(): LineBasicMaterial[] {
  links ??= Array.from({ length: LINK_LEVELS }, (_, level) => {
    const { opacity, mix } = stopAt(level / (LINK_LEVELS - 1))
    return protect(
      new LineBasicMaterial({
        color: new Color('#f8cd37').lerp(new Color('#f4f4f0'), mix),
        transparent: true,
        opacity,
        depthWrite: false,
      }),
    )
  })
  return links
}

/**
 * Hundreds of translucent hairlines converging on a hub add up to a solid wash, so
 * dense graphs draw idle/dim links fainter. Hover/focus emphasis stays at full strength.
 */
export function applyLinkDensity(dense: boolean): void {
  const idleScale = dense ? 0.36 : 1
  linkMaterials().forEach((material, level) => {
    const emphasis = level / (LINK_LEVELS - 1)
    const scale =
      emphasis <= LINK_EMPHASIS.idle
        ? idleScale
        : idleScale + (1 - idleScale) * ((emphasis - LINK_EMPHASIS.idle) / (1 - LINK_EMPHASIS.idle))
    material.opacity = stopAt(emphasis).opacity * scale
  })
}

/** `linkMaterial` accessor: the rung matching a link's eased emphasis (dim until the scene adopts it). */
export function linkMaterialFor(link: { __level?: number }): LineBasicMaterial {
  return linkMaterials()[link.__level ?? 0]
}

/** Called after `disposeProtected()` so a remount rebuilds the ladders. */
export function resetMaterialRamps(): void {
  cores = null
  focusCores = null
  links = null
}
