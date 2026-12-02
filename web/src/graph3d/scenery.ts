/** Lighting and the faint starfield that gives the scene its depth. */
import {
  Color,
  DirectionalLight,
  HemisphereLight,
  BufferGeometry,
  Float32BufferAttribute,
  Points,
  PointsMaterial,
  type Camera,
  type Light,
  Vector3,
} from 'three'
import { IVORY } from './materials'

export type Lighting = {
  lights: Light[]
  /** Re-aim the key light so shading stays consistent as the camera orbits. */
  follow: (camera: Camera, target: Vector3) => void
}

const keyOffset = new Vector3()
const camUp = new Vector3()
const camRight = new Vector3()

export function createLighting(): Lighting {
  const fill = new HemisphereLight(new Color(IVORY), new Color('#1a1a1a'), 1.15)
  const key = new DirectionalLight(0xffffff, 1.5)
  return {
    lights: [fill, key],
    follow(camera, target) {
      camUp.set(0, 1, 0).applyQuaternion(camera.quaternion)
      camRight.set(1, 0, 0).applyQuaternion(camera.quaternion)
      keyOffset.copy(camUp).multiplyScalar(60).addScaledVector(camRight, -40)
      key.position.copy(camera.position).add(keyOffset)
      key.target.position.copy(target)
      key.target.updateMatrixWorld()
    },
  }
}

/** Deterministic PRNG so the sky looks identical on every load. */
function mulberry32(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function createStarfield(count: number): Points {
  const rand = mulberry32(0x15ba2a)
  const positions = new Float32Array(count * 3)
  for (let i = 0; i < count; i++) {
    const u = rand() * 2 - 1
    const phi = rand() * Math.PI * 2
    const s = Math.sqrt(1 - u * u)
    const radius = 1200 + rand() * 1400
    positions[i * 3] = Math.cos(phi) * s * radius
    positions[i * 3 + 1] = u * radius
    positions[i * 3 + 2] = Math.sin(phi) * s * radius
  }
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3))
  const material = new PointsMaterial({
    color: new Color(IVORY),
    size: 1.3,
    sizeAttenuation: false,
    transparent: true,
    opacity: 0.32,
    depthWrite: false,
    fog: false,
  })
  const stars = new Points(geometry, material)
  stars.frustumCulled = false
  stars.raycast = () => {}
  return stars
}
