/**
 * Text labels as THREE sprites with canvas textures.
 *
 * - Textures are cached by text + style (small LRU), never per node.
 * - A fixed pool of sprites is re-assigned to whichever nodes currently deserve
 *   a label (focus, hover, strongest neighbours), so cost does not grow with the
 *   graph.
 * - Placement happens in screen space each frame: sized in world units so labels
 *   follow perspective, clamped so they stay legible, with greedy overlap
 *   avoidance (below the node, else beside it, else hidden).
 */
import {
  CanvasTexture,
  Group,
  LinearFilter,
  NoColorSpace,
  SRGBColorSpace,
  Sprite,
  SpriteMaterial,
  Vector3,
  type ColorSpace,
  type PerspectiveCamera,
} from 'three'
import { IVORY } from './materials'

export type LabelContent = {
  text: string
  /** Arabic line drawn above the English one (focus, hover and neighbours; none for surahs). */
  arabic?: string
  /** Visual tier: focus > hover > neighbours. */
  tone: 'focus' | 'hover' | 'normal'
  /**
   * Font-size multiplier baked into the texture (phones use > 1). Rasterising at the final size,
   * instead of scaling a smaller texture up, is what keeps the text crisp.
   */
  size?: number
}

export type LabelRequest = {
  id: string
  content: LabelContent
  /** Focus/hover labels are never dropped for overlapping something else. */
  must: boolean
}

export type LabelAnchor = { position: Vector3; radius: number; emphasis: number }

type LabelTexture = { texture: CanvasTexture; cssW: number; cssH: number }

const UI_FONT = '"DM Sans", "Avenir Next", system-ui, sans-serif'
const AR_FONT = 'Amiri, "Noto Naskh Arabic", "Traditional Arabic", serif'
const MAX_CACHED = 96
const GAP_PX = 5
/** Fallback Arabic line box (x font size) when the browser cannot measure glyph ink. */
const ARABIC_LINE = 1.65
/**
 * Font sizes (CSS px) per label tier. The Arabic line is always at least 1.3x the English one
 * (it carries diacritics that vanish when small): 16 → 28, 15 → 21, 14 → 19.
 */
const ENGLISH_PX = { focus: 16, hover: 15, normal: 14 } as const
const ARABIC_PX = { focus: 28, hover: 21, normal: 19 } as const

const cache = new Map<string, LabelTexture>()
let textureColorSpace: ColorSpace = SRGBColorSpace
let scratch: CanvasRenderingContext2D | null = null

/** Web fonts must be ready before rasterising, or canvas silently uses a fallback. */
export function ensureLabelFonts(): Promise<void> {
  if (typeof document === 'undefined' || !('fonts' in document)) return Promise.resolve()
  return Promise.all([
    document.fonts.load(`700 16px ${UI_FONT}`),
    document.fonts.load(`600 14px ${UI_FONT}`),
    document.fonts.load(`28px ${AR_FONT}`, 'بسم الله'),
  ]).then(
    () => undefined,
    () => undefined,
  )
}

/**
 * Labels drawn after the bloom pass are written raw into the buffer, so their
 * texture must not be colour-converted; labels in the main scene must be.
 */
export function setLabelColorSpace(space: ColorSpace): void {
  if (space === textureColorSpace) return
  textureColorSpace = space
  clearLabelCache()
}

export function clearLabelCache(): void {
  for (const entry of cache.values()) entry.texture.dispose()
  cache.clear()
}

export const LABEL_COLOR_SPACE = { inBloomPass: NoColorSpace, inScene: SRGBColorSpace } as const

function measure(): CanvasRenderingContext2D {
  if (!scratch) scratch = document.createElement('canvas').getContext('2d')
  if (!scratch) throw new Error('2D canvas unavailable')
  return scratch
}

function drawLabel(content: LabelContent): LabelTexture {
  const { tone } = content
  const mul = content.size ?? 1
  // Neighbours are semibold at rest (never a hairline). Arabic steps down with the tier but
  // never below ARABIC_PX.normal: smaller Arabic loses its diacritics.
  const enPx = ENGLISH_PX[tone] * mul
  const arPx = content.arabic ? ARABIC_PX[tone] * mul : 0
  const enFont = `${tone === 'normal' ? 600 : 700} ${enPx}px ${UI_FONT}`
  const arFont = `400 ${arPx}px ${AR_FONT}`
  const padX = 10
  const padY = 6
  const lineGap = content.arabic && arPx ? 2 : 0

  const m = measure()
  m.font = enFont
  const enW = m.measureText(content.text).width
  // Arabic line box, sized from the glyphs' real ink: stacked marks (hamza + damma,
  // shadda + fatha, dagger alif) rise to ~1.2em above the centre line and kasra/tanwin
  // dip ~0.8em below it, which a fixed multiple of the font size would clip.
  const arLineWidth = Math.max(4, arPx * 0.18) // dark halo, scaled with the glyphs
  let arW = 0
  let arUp = 0 // box height above the text's centre line
  let arDown = 0 // ...and below it
  if (content.arabic && arPx) {
    m.font = arFont
    m.textBaseline = 'middle' // same alignment as the draw below
    m.direction = 'rtl'
    const t = m.measureText(content.arabic)
    m.direction = 'ltr'
    m.textBaseline = 'alphabetic'
    const inkW = t.actualBoundingBoxLeft + t.actualBoundingBoxRight
    arW = Math.max(t.width, Number.isFinite(inkW) ? inkW : 0)
    const halo = arLineWidth / 2 + 2 // stroke half-width plus a little of the shadow blur
    const fixed = (arPx * ARABIC_LINE) / 2
    arUp = Number.isFinite(t.actualBoundingBoxAscent) ? Math.max(t.actualBoundingBoxAscent, arPx * 0.5) + halo : fixed
    arDown = Number.isFinite(t.actualBoundingBoxDescent) ? Math.max(t.actualBoundingBoxDescent, arPx * 0.3) + halo : fixed
  }
  const cssW = Math.ceil(Math.max(enW, arW) + padX * 2)
  const cssH = Math.ceil((arW ? arUp + arDown + lineGap : 0) + enPx * 1.3 + padY * 2)

  // Rasterise at the device's pixel ratio (cap 3), with a little headroom (x1.25) because the
  // sprite is scaled up to 1.25x by perspective; never under 2, so a 1x screen still gets a
  // supersampled, smooth edge.
  const density = Math.min(3, Math.max(2, (window.devicePixelRatio || 1) * 1.25))
  const canvas = document.createElement('canvas')
  canvas.width = Math.ceil(cssW * density)
  canvas.height = Math.ceil(cssH * density)
  const ctx = canvas.getContext('2d')
  if (ctx) {
    ctx.scale(density, density)
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.lineJoin = 'round'
    ctx.miterLimit = 2
    ctx.strokeStyle = 'rgba(10,10,10,0.96)'
    ctx.shadowColor = 'rgba(0,0,0,0.78)'
    ctx.shadowBlur = 6 * mul

    let y = padY
    if (arW) {
      ctx.font = arFont
      ctx.direction = 'rtl'
      ctx.lineWidth = arLineWidth
      ctx.fillStyle = '#e8d49a'
      ctx.strokeText(content.arabic ?? '', cssW / 2, y + arUp)
      ctx.fillText(content.arabic ?? '', cssW / 2, y + arUp)
      ctx.direction = 'ltr'
      y += arUp + arDown + lineGap
    }
    const h = enPx * 1.3
    ctx.font = enFont
    ctx.lineWidth = Math.max(4.5, enPx * 0.32) // dark outline: readable on any node colour behind it
    ctx.fillStyle = tone === 'normal' ? 'rgba(250,242,214,0.98)' : tone === 'hover' ? '#ffffff' : IVORY
    ctx.strokeText(content.text, cssW / 2, y + h / 2)
    ctx.fillText(content.text, cssW / 2, y + h / 2)
  }

  const texture = new CanvasTexture(canvas)
  texture.colorSpace = textureColorSpace
  texture.minFilter = LinearFilter
  texture.generateMipmaps = false
  return { texture, cssW, cssH }
}

function labelKey(c: LabelContent): string {
  return `${c.tone}|${c.size ?? 1}|${c.text}|${c.arabic ?? ''}|${textureColorSpace}|${Math.round((window.devicePixelRatio || 1) * 4)}`
}

function labelTexture(content: LabelContent): LabelTexture {
  const key = labelKey(content)
  const hit = cache.get(key)
  if (hit) {
    cache.delete(key)
    cache.set(key, hit) // refresh LRU position
    return hit
  }
  const made = drawLabel(content)
  cache.set(key, made)
  if (cache.size > MAX_CACHED) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) {
      cache.get(oldest)?.texture.dispose()
      cache.delete(oldest)
    }
  }
  return made
}

type Slot = {
  sprite: Sprite
  material: SpriteMaterial
  id: string | null
  key: string
  tex: LabelTexture | null
  opacity: number
  target: number
}

export type Rect = { x0: number; x1: number; y0: number; y1: number }
type Placement = 'below' | 'beside' | 'above' | 'left'

const overlaps = (a: Rect, b: Rect) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))
/** 0 below `lo`, 1 above `hi`, smooth between. */
const smooth = (lo: number, hi: number, v: number) => {
  const t = clamp((v - lo) / (hi - lo), 0, 1)
  return t * t * (3 - 2 * t)
}

export type LabelFrame = {
  camera: PerspectiveCamera
  width: number
  height: number
  /** Camera→orbit-target distance; labels are sized relative to it. */
  refDistance: number
  /** Extra size multiplier per tier (e.g. a smaller focus label on phones). */
  scale: { focus: number; other: number }
  locate: (id: string) => LabelAnchor | null
  /** Screen rectangles (px) that non-essential labels keep clear of, e.g. the hover chip. */
  avoid?: Rect[]
}

export class LabelLayer {
  readonly group = new Group()
  private slots: Slot[]
  private requests: LabelRequest[] = []
  private readonly up = new Vector3()
  private readonly right = new Vector3()
  private readonly ndc = new Vector3()
  private readonly offset = new Vector3()

  constructor(capacity: number) {
    this.slots = Array.from({ length: capacity }, () => {
      const material = new SpriteMaterial({
        transparent: true,
        depthTest: false,
        depthWrite: false,
        toneMapped: false,
        opacity: 0,
      })
      const sprite = new Sprite(material)
      sprite.renderOrder = 100
      sprite.visible = false
      sprite.raycast = () => {}
      this.group.add(sprite)
      return { sprite, material, id: null, key: '', tex: null, opacity: 0, target: 0 }
    })
  }

  get capacity(): number {
    return this.slots.length
  }

  /** Replace the wanted labels (highest priority first). */
  request(list: LabelRequest[]): void {
    this.requests = list.slice(0, this.slots.length)
    const wanted = new Set(this.requests.map((r) => r.id))
    for (const slot of this.slots) {
      if (slot.id && !wanted.has(slot.id)) slot.target = 0
    }
    for (const req of this.requests) {
      let slot = this.slots.find((s) => s.id === req.id)
      if (!slot) {
        slot =
          this.slots.find((s) => s.id === null) ??
          this.slots
            .filter((s) => s.id && !wanted.has(s.id))
            .sort((a, b) => a.opacity - b.opacity)[0]
        if (!slot) continue
        slot.id = req.id
        slot.opacity = 0
      }
      this.assignTexture(slot, req.content)
    }
  }

  /** Re-rasterise (e.g. once web fonts finish loading). */
  refresh(): void {
    for (const slot of this.slots) slot.key = ''
    this.request(this.requests)
  }

  private assignTexture(slot: Slot, content: LabelContent): void {
    const key = labelKey(content)
    if (slot.key === key && slot.tex) return
    const hadMap = slot.material.map !== null
    slot.tex = labelTexture(content)
    slot.key = key
    slot.material.map = slot.tex.texture
    if (!hadMap) slot.material.needsUpdate = true
  }

  update(dt: number, frame: LabelFrame): void {
    const { camera, width, height, refDistance, scale, locate, avoid } = frame
    camera.updateMatrixWorld()
    this.up.set(0, 1, 0).applyQuaternion(camera.quaternion)
    this.right.set(1, 0, 0).applyQuaternion(camera.quaternion)
    const tanHalf = Math.tan((camera.fov * Math.PI) / 360)
    const placed: Rect[] = avoid ? [...avoid] : []

    for (const req of this.requests) {
      const slot = this.slots.find((s) => s.id === req.id)
      if (!slot?.tex) continue
      const anchor = locate(req.id)
      if (!anchor) {
        slot.target = 0
        continue
      }
      this.ndc.copy(anchor.position).project(camera)
      if (this.ndc.z > 1 || Math.abs(this.ndc.x) > 1.08 || Math.abs(this.ndc.y) > 1.08) {
        slot.target = 0
        continue
      }
      const dist = camera.position.distanceTo(anchor.position)
      const worldPerPx = (2 * dist * tanHalf) / height
      // Perspective still scales labels a little, but never below ~13px for neighbours.
      const tier = req.content.tone === 'focus' ? scale.focus : scale.other
      const kRaw = Math.pow(refDistance / dist, 0.5)
      const k = clamp(kRaw, 0.92, 1.25) * tier
      const wPx = slot.tex.cssW * k
      const hPx = slot.tex.cssH * k
      const rPx = anchor.radius / worldPerPx
      const sx = (this.ndc.x * 0.5 + 0.5) * width
      const sy = (-this.ndc.y * 0.5 + 0.5) * height

      // Preferred spot first (below the node); crowded centres fall back to the other sides.
      const reach = rPx + GAP_PX
      const candidates: Array<[Placement, Rect]> = [
        ['below', { x0: sx - wPx / 2, x1: sx + wPx / 2, y0: sy + reach, y1: sy + reach + hPx }],
        ['beside', { x0: sx + reach, x1: sx + reach + wPx, y0: sy - hPx / 2, y1: sy + hPx / 2 }],
        ['above', { x0: sx - wPx / 2, x1: sx + wPx / 2, y0: sy - reach - hPx, y1: sy - reach }],
        ['left', { x0: sx - reach - wPx, x1: sx - reach, y0: sy - hPx / 2, y1: sy + hPx / 2 }],
      ]
      const chosen = req.must ? candidates[0] : candidates.find(([, rect]) => !placed.some((r) => overlaps(r, rect)))
      if (!chosen) {
        slot.target = 0
        continue
      }
      const [placement, rect] = chosen
      placed.push(rect)
      // Labelled nodes are obstacles too, so later labels never print over them.
      const d = rPx * (req.must ? 1.3 : 1.15)
      placed.push({ x0: sx - d, x1: sx + d, y0: sy - d, y1: sy + d })

      const gap = anchor.radius + GAP_PX * worldPerPx
      if (placement === 'below') {
        slot.sprite.center.set(0.5, 1)
        this.offset.copy(this.up).multiplyScalar(-gap)
      } else if (placement === 'above') {
        slot.sprite.center.set(0.5, 0)
        this.offset.copy(this.up).multiplyScalar(gap)
      } else if (placement === 'left') {
        slot.sprite.center.set(1, 0.5)
        this.offset.copy(this.right).multiplyScalar(-gap)
      } else {
        slot.sprite.center.set(0, 0.5)
        this.offset.copy(this.right).multiplyScalar(gap)
      }
      slot.sprite.position.copy(anchor.position).add(this.offset)
      slot.sprite.scale.set(wPx * worldPerPx, hPx * worldPerPx, 1)
      // focus = hover = 1; neighbours stay clearly readable (0.8–0.96), fading only with hover-dimming.
      // Neighbours never shrink below ~13 px; instead they fade when their node is far past the
      // pivot (perspective would make the text tiny) or is itself a sub-pixel speck on screen.
      const farFade = smooth(0.6, 0.86, kRaw)
      const speckFade = smooth(1.2, 2.6, rPx)
      slot.target = req.must
        ? 1
        : clamp(1.12 - dist / (refDistance * 2.6), 0.8, 0.96) * (0.15 + 0.85 * anchor.emphasis) * farFade * speckFade
    }

    const ease = 1 - Math.exp(-dt / 0.1)
    for (const slot of this.slots) {
      slot.opacity += (slot.target - slot.opacity) * ease
      if (slot.target === 0 && slot.opacity < 0.02) {
        slot.opacity = 0
        if (!this.requests.some((r) => r.id === slot.id)) slot.id = null
      }
      slot.material.opacity = slot.opacity
      slot.sprite.visible = slot.opacity > 0.01 && slot.tex !== null
    }
  }

  dispose(): void {
    for (const slot of this.slots) {
      slot.material.map = null
      slot.material.dispose()
    }
    this.group.clear()
    clearLabelCache()
  }
}
