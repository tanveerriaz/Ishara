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
  arabic?: string
  tone: 'focus' | 'normal'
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
/** Line box for Arabic: tall enough that stacked diacritics are never clipped. */
const ARABIC_LINE = 1.65

const cache = new Map<string, LabelTexture>()
let textureColorSpace: ColorSpace = SRGBColorSpace
let scratch: CanvasRenderingContext2D | null = null

/** Web fonts must be ready before rasterising, or canvas silently uses a fallback. */
export function ensureLabelFonts(): Promise<void> {
  if (typeof document === 'undefined' || !('fonts' in document)) return Promise.resolve()
  return Promise.all([
    document.fonts.load(`600 16px ${UI_FONT}`),
    document.fonts.load(`500 13px ${UI_FONT}`),
    document.fonts.load(`30px ${AR_FONT}`, 'بسم الله'),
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
  const focus = content.tone === 'focus'
  const enPx = focus ? 16 : 13
  const arPx = focus ? 30 : 0
  const enFont = `${focus ? 600 : 500} ${enPx}px ${UI_FONT}`
  const arFont = `400 ${arPx}px ${AR_FONT}`
  const padX = 10
  const padY = 6
  const lineGap = content.arabic && arPx ? 2 : 0

  const m = measure()
  m.font = enFont
  const enW = m.measureText(content.text).width
  let arW = 0
  if (content.arabic && arPx) {
    m.font = arFont
    arW = m.measureText(content.arabic).width
  }
  const cssW = Math.ceil(Math.max(enW, arW) + padX * 2)
  const cssH = Math.ceil((arW ? arPx * ARABIC_LINE + lineGap : 0) + enPx * 1.3 + padY * 2)

  const density = Math.min(3, Math.max(2, (window.devicePixelRatio || 1) * 1.5))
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
    ctx.strokeStyle = 'rgba(14,14,14,0.94)'
    ctx.shadowColor = 'rgba(0,0,0,0.7)'
    ctx.shadowBlur = 5

    let y = padY
    if (arW) {
      const h = arPx * ARABIC_LINE
      ctx.font = arFont
      ctx.direction = 'rtl'
      ctx.lineWidth = 5
      ctx.fillStyle = '#e8d49a'
      ctx.strokeText(content.arabic ?? '', cssW / 2, y + h / 2)
      ctx.fillText(content.arabic ?? '', cssW / 2, y + h / 2)
      ctx.direction = 'ltr'
      y += h + lineGap
    }
    const h = enPx * 1.3
    ctx.font = enFont
    ctx.lineWidth = 4
    ctx.fillStyle = focus ? IVORY : 'rgba(250,242,214,0.92)'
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
  return `${c.tone}|${c.text}|${c.arabic ?? ''}|${textureColorSpace}`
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

type Rect = { x0: number; x1: number; y0: number; y1: number }

const overlaps = (a: Rect, b: Rect) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

export type LabelFrame = {
  camera: PerspectiveCamera
  width: number
  height: number
  /** Camera→orbit-target distance; labels are sized relative to it. */
  refDistance: number
  locate: (id: string) => LabelAnchor | null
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
    const { camera, width, height, refDistance, locate } = frame
    camera.updateMatrixWorld()
    this.up.set(0, 1, 0).applyQuaternion(camera.quaternion)
    this.right.set(1, 0, 0).applyQuaternion(camera.quaternion)
    const tanHalf = Math.tan((camera.fov * Math.PI) / 360)
    const placed: Rect[] = []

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
      const k = clamp(Math.pow(refDistance / dist, 0.6), 0.78, 1.12)
      const wPx = slot.tex.cssW * k
      const hPx = slot.tex.cssH * k
      const rPx = anchor.radius / worldPerPx
      const sx = (this.ndc.x * 0.5 + 0.5) * width
      const sy = (-this.ndc.y * 0.5 + 0.5) * height

      const below: Rect = { x0: sx - wPx / 2, x1: sx + wPx / 2, y0: sy + rPx + GAP_PX, y1: sy + rPx + GAP_PX + hPx }
      const beside: Rect = { x0: sx + rPx + GAP_PX, x1: sx + rPx + GAP_PX + wPx, y0: sy - hPx / 2, y1: sy + hPx / 2 }
      let placement: 'below' | 'beside' | null = null
      if (req.must || !placed.some((r) => overlaps(r, below))) placement = 'below'
      else if (!placed.some((r) => overlaps(r, beside))) placement = 'beside'
      if (!placement) {
        slot.target = 0
        continue
      }
      placed.push(placement === 'below' ? below : beside)
      // Focus / hover nodes are obstacles too, so other labels never print over them.
      if (req.must) {
        const d = rPx * 1.3
        placed.push({ x0: sx - d, x1: sx + d, y0: sy - d, y1: sy + d })
      }

      const gap = anchor.radius + GAP_PX * worldPerPx
      if (placement === 'below') {
        slot.sprite.center.set(0.5, 1)
        this.offset.copy(this.up).multiplyScalar(-gap)
      } else {
        slot.sprite.center.set(0, 0.5)
        this.offset.copy(this.right).multiplyScalar(gap)
      }
      slot.sprite.position.copy(anchor.position).add(this.offset)
      slot.sprite.scale.set(wPx * worldPerPx, hPx * worldPerPx, 1)
      slot.target = req.must ? 1 : clamp(1.28 - dist / (refDistance * 1.8), 0.5, 1) * (0.15 + 0.85 * anchor.emphasis)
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
