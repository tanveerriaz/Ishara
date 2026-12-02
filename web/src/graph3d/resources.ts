/**
 * Shared GPU resources for the 3D graph.
 *
 * three-forcegraph disposes the geometry, material and texture of every node
 * object it removes. That is correct for per-node resources but would destroy
 * the shared ones we reuse across all nodes (forcing a shader re-link on every
 * refocus). `protect()` turns `dispose()` into a no-op for shared resources;
 * `disposeProtected()` really frees them when the view unmounts.
 */
import {
  CanvasTexture,
  SphereGeometry,
  type BufferGeometry,
  type Material,
  type Texture,
} from 'three'

type Disposable = BufferGeometry | Material | Texture

const realDispose = new Map<Disposable, () => void>()

export function protect<T extends Disposable>(resource: T): T {
  if (realDispose.has(resource)) return resource
  realDispose.set(resource, resource.dispose.bind(resource))
  resource.dispose = () => {}
  return resource
}

export function disposeProtected(): void {
  for (const [resource, dispose] of realDispose) {
    resource.dispose = dispose
    dispose()
  }
  realDispose.clear()
  sphere = null
  glow = null
  ring = null
}

function paintedTexture(size: number, paint: (ctx: CanvasRenderingContext2D, size: number) => void): CanvasTexture {
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')
  if (ctx) paint(ctx, size)
  return protect(new CanvasTexture(canvas))
}

let sphere: SphereGeometry | null = null
let glow: CanvasTexture | null = null
let ring: CanvasTexture | null = null

/** Unit sphere shared by every node core and hit target (scaled per node). */
export function unitSphere(): SphereGeometry {
  sphere ??= protect(new SphereGeometry(1, 22, 16))
  return sphere
}

/** Soft white radial falloff; tinted per node through the sprite material colour. */
export function glowTexture(): CanvasTexture {
  glow ??= paintedTexture(128, (ctx, size) => {
    const c = size / 2
    const g = ctx.createRadialGradient(c, c, 0, c, c, c)
    g.addColorStop(0, 'rgba(255,255,255,1)')
    g.addColorStop(0.1, 'rgba(255,255,255,0.62)')
    g.addColorStop(0.28, 'rgba(255,255,255,0.2)')
    g.addColorStop(0.55, 'rgba(255,255,255,0.055)')
    g.addColorStop(1, 'rgba(255,255,255,0)')
    ctx.fillStyle = g
    ctx.fillRect(0, 0, size, size)
  })
  return glow
}

/** Thin feathered ring used for the focus / hover selection marker. */
export function ringTexture(): CanvasTexture {
  ring ??= paintedTexture(128, (ctx, size) => {
    const c = size / 2
    ctx.lineCap = 'round'
    ctx.strokeStyle = 'rgba(255,255,255,0.22)'
    ctx.lineWidth = size * 0.085
    ctx.beginPath()
    ctx.arc(c, c, size * 0.4, 0, Math.PI * 2)
    ctx.stroke()
    ctx.strokeStyle = 'rgba(255,255,255,0.98)'
    ctx.lineWidth = size * 0.03
    ctx.beginPath()
    ctx.arc(c, c, size * 0.4, 0, Math.PI * 2)
    ctx.stroke()
  })
  return ring
}
