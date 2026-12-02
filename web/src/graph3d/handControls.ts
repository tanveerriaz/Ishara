/**
 * "Object held in the palm" camera controls.
 *
 * The scene is treated like a globe in your hand: wherever you put a finger (or the
 * mouse) it grabs the point under it and turns the whole thing so that point stays
 * under the finger. All orientation maths is quaternions — no Euler angles, so there
 * is no gimbal lock, no flip at the poles and no roll drift from accumulated rounding.
 *
 *   state   pivot (world) · camera orientation q · depth `distance` · `pan` (where the
 *           pivot sits on screen, in half-viewport-heights)
 *   camera  position = pivot + q·(−pan·k, distance),  quaternion = q,  k = distance·tan(fov/2)
 *
 * Gestures (Pointer Events on the canvas, `setPointerCapture`, `touch-action: none`):
 *   1 finger / left button   arcball rotate — Shoemake/Bell-style virtual trackball (sphere,
 *                            then a slope-matched sheet; see `ballVec`), re-baselined at every grab so the
 *                            grabbed point follows 1:1; release keeps the angular velocity
 *                            of the last ~80 ms and decays it frame-rate-independently
 *   2 fingers                pinch = dolly toward the pivot, midpoint drag = pan (no twist)
 *   right/middle/shift-drag  pan
 *   mouse wheel              dolly toward the pivot, one notch = 12 % of the distance
 *   trackpad pinch           dolly toward the pivot (Chrome/Firefox: ctrl+wheel · Safari: gesture* events)
 *   trackpad 2-finger scroll orbit, same virtual-trackball scale as a drag; shift + scroll pans
 *   tap · double tap         reported to the scene (select · re-centre)
 *
 * Which device sent a `wheel` event is decided by `wheelKind.ts` (a pure, unit-tested classifier);
 * the table of what each kind does lives in `onWheel`.
 *
 * The class owns input and pose only. What to frame, where the limits are and what a tap
 * means is the scene's business (see `HandCallbacks`).
 */
import { Matrix4, Quaternion, Vector2, Vector3, type PerspectiveCamera } from 'three'
import { classifyWheel, initialWheelStream, type WheelKind } from './wheelKind'

export type PointerKind = 'mouse' | 'touch' | 'pen'

export type HandCallbacks = {
  /** First pointer went down: stop anything the scene is animating on its own. */
  gestureStart: () => void
  /** The last pointer lifted (or the gesture was cancelled). */
  gestureEnd: () => void
  /** A wheel notch / trackpad pinch (counts as user activity, never starts a "gesture"). */
  activity: () => void
  tap: (clientX: number, clientY: number, kind: PointerKind) => void
  doubleTap: (clientX: number, clientY: number, kind: PointerKind) => void
  /** Mouse moved with no button down; `null` when it left the canvas. */
  hover: (clientX: number, clientY: number, kind: PointerKind) => void
  hoverEnd: () => void
  /** Zoom limits and the visible cluster's radius (world units), for pan clamp and ball size. */
  limits: () => { min: number; max: number; radius: number }
}

export type HandOptions = {
  /** Momentum after release. Off for `prefers-reduced-motion`. */
  inertia: boolean
}

// ───────────────────────────── tuning ─────────────────────────────

/** A finger/mouse must travel this far (CSS px) before a press becomes a drag. */
export const DRAG_SLOP_PX: Record<PointerKind, number> = { mouse: 6, pen: 6, touch: 8 }
const TAP_MAX_MS = 350
const DOUBLE_TAP_MS = 320
const DOUBLE_TAP_SLOP_PX: Record<PointerKind, number> = { mouse: 10, pen: 14, touch: 36 }

/**
 * The virtual ball is the visible cluster: its on-screen radius is the cluster's bounding
 * sphere, bounded to a fraction of the short viewport side so a drag never feels
 * twitchy (tiny ball) or sluggish (huge ball). At the framed distance this is ~0.35.
 */
export const BALL_MIN_FRAC = 0.28
export const BALL_MAX_FRAC = 0.38

/** Radius (in ball radii) where the exact sphere hands over to the linear continuation: 45°. */
const SPHERE_EDGE = Math.SQRT1_2

/** Spin decay per 60 Hz frame; applied as `pow(FRICTION, dt * 60)` so it is frame-rate independent. */
export const FRICTION = 0.945
/** Angular speed (rad/s) below which a coasting spin stops dead. */
const STOP_OMEGA = 0.03
/** A release slower than this is a placement, not a flick. */
const MIN_FLING = 0.25
const MAX_OMEGA = 14
const VELOCITY_WINDOW_MS = 80
/** Held still this long before lifting: no momentum. */
const HELD_STILL_MS = 100

const ZOOM_TAU = { pinch: 0.05, wheel: 0.11, settle: 0.09 } as const

// ── wheel / trackpad ──
/** Mouse wheel: one detent (deltaY 100 px, or 3 lines) changes the distance by this fraction. */
export const WHEEL_NOTCH = 0.12
const WHEEL_NOTCH_PX = 100
const WHEEL_LINES_PER_NOTCH = 3
/** A discrete wheel event always moves the camera visibly, even if the OS reports a small tick. */
const WHEEL_MIN_NOTCHES = 0.25
const WHEEL_MAX_NOTCHES = 3
/** Trackpad pinch (ctrl+wheel): distance × exp(deltaY · gain). Spreading the fingers gives deltaY < 0. */
export const PINCH_GAIN = 0.01
/**
 * Trackpad two-finger scroll orbits the scene. Each pixel of scroll turns it by the angle one pixel of
 * drag turns it at the centre of the virtual ball (1/ρ rad), with content following the fingers as
 * delivered: macOS has already applied the user's "natural scrolling" choice, so we only negate the
 * deltas (a page scrolls opposite to its deltas; the scene should follow the fingers like a drag).
 */
export const SCROLL_ROTATE_GAIN = 1
/** Smoothing of event bursts into frames (time constant, s). */
const SCROLL_SMOOTH_TAU = 0.04
/** No event for this long (ms): the stream is over. */
const SCROLL_END_MS = 110
/** One event can't move the scene by more than this many drag-pixels (a stray spike never whips it). */
const SCROLL_MAX_EVENT_PX = 240
/** Window (ms) and speed (px/s) of the final events that decide whether a stream ended abruptly. */
const SCROLL_END_WINDOW_MS = 90
const SCROLL_ABRUPT_PX_PER_S = 700
/** Pan may carry the pivot at most this fraction of the cluster radius off centre. */
const PAN_LIMIT = 0.9

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

/** Event time on the `performance.now()` clock (synthetic events can report 0 or an epoch). */
function stamp(e: Event): number {
  const t = e.timeStamp
  return t > 0 && t < 1e11 ? t : performance.now()
}

function kindOf(e: PointerEvent): PointerKind {
  return e.pointerType === 'touch' ? 'touch' : e.pointerType === 'pen' ? 'pen' : 'mouse'
}

type Ptr = {
  id: number
  x: number
  y: number
  sx: number
  sy: number
  kind: PointerKind
  button: number
  shift: boolean
}

type Sample = { t: number; q: Quaternion }

type Mode = 'idle' | 'rotate' | 'pan' | 'pinch'

/** Quaternion of a camera at `eye` looking at the origin with +Y up. */
export function lookFromQuaternion(eye: Vector3, out = new Quaternion()): Quaternion {
  const m = new Matrix4().lookAt(eye, new Vector3(), new Vector3(0, 1, 0))
  return out.setFromRotationMatrix(m)
}

export class HandControls {
  /** Rotation / zoom centre, world space. */
  readonly target = new Vector3()
  /** Camera orientation (camera looks down its local −Z). */
  readonly quaternion = new Quaternion()
  /** Where the pivot sits on screen: x right, y up, in half-viewport-heights. */
  readonly pan = new Vector2()
  /**
   * The scene shifts the lens up by this many CSS px (so the pivot sits above a bottom sheet). It is not
   * part of the pose; it only moves the virtual ball's centre so a grab still follows the finger 1:1.
   */
  viewShiftY = 0
  /** Depth of the pivot in front of the camera. Eased toward `goal`; see `setDistance`. */
  distance = 400
  private goal = 400
  private zoomTau: number = ZOOM_TAU.settle

  autoRotate = false
  /** rad/s about the camera's own up axis. */
  autoRotateRate = 0.063

  private opts: HandOptions
  private readonly camera: PerspectiveCamera
  private readonly dom: HTMLElement
  private readonly cb: HandCallbacks

  private readonly ptrs = new Map<number, Ptr>()
  private mode: Mode = 'idle'
  private moved = false
  private multi = false
  private downAt = 0
  private lastTap: { t: number; x: number; y: number } | null = null
  private hoverPointer = false

  // single-pointer grab baselines
  private ball = { cx: 0, cy: 0, rho: 1 }
  private readonly v0 = new Vector3()
  private readonly q0 = new Quaternion()
  private panGrab = { x: 0, y: 0, px: 0, py: 0 }
  private pinch = { a: -1, b: -1, d0: 1, mx: 0, my: 0, dist0: 1, px: 0, py: 0 }

  // wheel / trackpad
  private wheelStream = initialWheelStream()
  private lastWheelKind: WheelKind | null = null
  private wheelEvents = 0
  /** Pending two-finger-scroll motion in drag-equivalent px, consumed smoothly each frame. */
  private scroll = {
    rx: 0,
    ry: 0,
    px: 0,
    py: 0,
    active: false,
    lastT: 0,
    hist: [] as Array<{ t: number; x: number; y: number }>,
  }
  /** Safari's pinch gesture: `base` is the distance goal at gesturestart. */
  private gesture = { active: false, base: 1, endT: -Infinity }

  // momentum
  private samples: Sample[] = []
  private omega = 0
  private readonly axis = new Vector3(0, 1, 0)

  private readonly s1 = new Vector3()
  private readonly sq = new Quaternion()
  private readonly sq2 = new Quaternion()
  private disposed = false

  constructor(camera: PerspectiveCamera, dom: HTMLElement, cb: HandCallbacks, opts: HandOptions) {
    this.camera = camera
    this.dom = dom
    this.cb = cb
    this.opts = opts

    // Adopt the camera as it is now, so attaching never jumps the view.
    this.quaternion.copy(camera.quaternion)
    this.distance = this.goal = Math.max(1, camera.position.length())
    this.target.set(0, 0, 0)

    dom.style.touchAction = 'none'
    dom.style.overscrollBehavior = 'none'
    dom.style.setProperty('-webkit-user-select', 'none')
    dom.style.setProperty('-webkit-touch-callout', 'none')
    dom.addEventListener('pointerdown', this.onDown)
    dom.addEventListener('pointermove', this.onMove)
    dom.addEventListener('pointerup', this.onUp)
    dom.addEventListener('pointercancel', this.onUp)
    dom.addEventListener('lostpointercapture', this.onLost)
    dom.addEventListener('pointerleave', this.onLeave)
    dom.addEventListener('wheel', this.onWheel, { passive: false })
    dom.addEventListener('contextmenu', this.onContext)
    // Safari's own pinch-to-zoom gesture events: the graph owns pinch.
    dom.addEventListener('gesturestart', this.onGesture as EventListener, { passive: false })
    dom.addEventListener('gesturechange', this.onGesture as EventListener, { passive: false })
    dom.addEventListener('gestureend', this.onGesture as EventListener, { passive: false })
    this.refreshCursor()
  }

  dispose(): void {
    this.disposed = true
    const dom = this.dom
    dom.removeEventListener('pointerdown', this.onDown)
    dom.removeEventListener('pointermove', this.onMove)
    dom.removeEventListener('pointerup', this.onUp)
    dom.removeEventListener('pointercancel', this.onUp)
    dom.removeEventListener('lostpointercapture', this.onLost)
    dom.removeEventListener('pointerleave', this.onLeave)
    dom.removeEventListener('wheel', this.onWheel)
    dom.removeEventListener('contextmenu', this.onContext)
    dom.removeEventListener('gesturestart', this.onGesture as EventListener)
    dom.removeEventListener('gesturechange', this.onGesture as EventListener)
    dom.removeEventListener('gestureend', this.onGesture as EventListener)
    dom.style.cursor = ''
    this.ptrs.clear()
  }

  setOptions(next: Partial<HandOptions>): void {
    this.opts = { ...this.opts, ...next }
    if (!this.opts.inertia) this.omega = 0
  }

  // ───────────────────────────── pose ─────────────────────────────

  get pointerCount(): number {
    return this.ptrs.size
  }

  /** Angular speed of the coasting spin, rad/s (0 when at rest). */
  get angularSpeed(): number {
    return this.omega
  }

  get gestureActive(): boolean {
    return this.ptrs.size > 0
  }

  get goalDistance(): number {
    return this.goal
  }

  /** What the last wheel event was taken for, and how many there have been. For tests. */
  wheelInfo(): { kind: WheelKind | null; count: number; scrolling: boolean } {
    return { kind: this.lastWheelKind, count: this.wheelEvents, scrolling: this.scroll.active }
  }

  /** Jump (not ease) to a depth; used by the scene's framing and fly-to. */
  setDistance(d: number): void {
    this.distance = this.goal = d
  }

  stopInertia(): void {
    this.omega = 0
    this.samples.length = 0
  }

  private tanHalf(): number {
    return Math.tan((this.camera.fov * Math.PI) / 360)
  }

  /** Write the pose to the camera. Cheap; called after every change. */
  apply(): void {
    if (this.disposed) return
    const k = this.distance * this.tanHalf()
    this.s1.set(-this.pan.x * k, -this.pan.y * k, this.distance).applyQuaternion(this.quaternion)
    this.camera.quaternion.copy(this.quaternion)
    this.camera.position.copy(this.target).add(this.s1)
    this.camera.updateMatrixWorld()
  }

  /** One frame: momentum / idle drift, zoom easing, limits. */
  update(dt: number): void {
    if (this.disposed) return
    const touching = this.ptrs.size > 0
    this.updateScroll(dt, touching)
    if (!touching && !this.scroll.active) {
      if (this.omega > STOP_OMEGA) {
        this.sq.setFromAxisAngle(this.axis, this.omega * dt)
        this.quaternion.premultiply(this.sq)
        this.omega *= Math.pow(FRICTION, dt * 60)
      } else {
        this.omega = 0
        if (this.autoRotate) {
          this.sq.setFromAxisAngle(this.s1.set(0, 1, 0), this.autoRotateRate * dt)
          this.quaternion.multiply(this.sq) // about the camera's own up: always a gentle left-to-right drift
        }
      }
    }

    const { min, max } = this.cb.limits()
    this.goal = clamp(this.goal, min, max)
    const gap = this.goal - this.distance
    if (Math.abs(gap) > 1e-4 * this.goal) {
      this.distance += gap * (1 - Math.exp(-dt / this.zoomTau))
    } else {
      this.distance = this.goal
    }
    this.distance = clamp(this.distance, Math.min(min, this.distance), Math.max(max, this.distance))
    this.clampPan()
    this.quaternion.normalize()
    this.apply()
  }

  /**
   * Two-finger scroll: feed the pending pixels to the scene a little each frame (so a burst of
   * events at 120 Hz and a 60 Hz screen look the same), and notice when the stream has ended.
   * macOS keeps sending a decaying momentum tail after the fingers lift, so while events keep
   * coming we add no inertia of our own; only a stream that stops dead at speed gets one.
   */
  private updateScroll(dt: number, touching: boolean): void {
    const sc = this.scroll
    if (!sc.active && sc.rx === 0 && sc.ry === 0 && sc.px === 0 && sc.py === 0) return
    const ended = sc.active && performance.now() - sc.lastT > SCROLL_END_MS
    // On the last frame of a stream take all that is left, so the final pose is exactly the input's.
    const k = ended ? 1 : 1 - Math.exp(-dt / SCROLL_SMOOTH_TAU)
    if (!touching) {
      if (sc.rx !== 0 || sc.ry !== 0) {
        this.rotateByPixels(sc.rx * k, sc.ry * k)
        this.apply()
      }
      if (sc.px !== 0 || sc.py !== 0) {
        const half = this.dom.getBoundingClientRect().height / 2
        this.pan.x += (sc.px * k) / half
        this.pan.y -= (sc.py * k) / half
        this.clampPan()
      }
    }
    sc.rx -= sc.rx * k
    sc.ry -= sc.ry * k
    sc.px -= sc.px * k
    sc.py -= sc.py * k
    if (Math.abs(sc.rx) + Math.abs(sc.ry) < 1e-4) sc.rx = sc.ry = 0
    if (Math.abs(sc.px) + Math.abs(sc.py) < 1e-4) sc.px = sc.py = 0
    if (ended) {
      sc.active = false
      this.endScroll()
    }
  }

  /** The stream stopped. If it was still going fast, keep spinning with our own decay; if it died away (macOS momentum), stop. */
  private endScroll(): void {
    const sc = this.scroll
    const hist = sc.hist
    sc.hist = []
    this.samples.length = 0
    if (!this.opts.inertia || hist.length < 3) return
    const last = hist[hist.length - 1]
    const recent = hist.filter((h) => last.t - h.t <= SCROLL_END_WINDOW_MS)
    if (recent.length < 3) return
    const spanS = Math.max(0.03, (last.t - recent[0].t) / 1000 + 0.012)
    let sx = 0
    let sy = 0
    for (const h of recent) {
      sx += h.x
      sy += h.y
    }
    const speed = Math.hypot(sx, sy) / spanS // px/s of drag-equivalent motion over the closing window
    if (speed < SCROLL_ABRUPT_PX_PER_S) return
    const { rho } = this.computeBall()
    // Drag-equivalent direction (sx, sy) turns the scene about the camera-space axis (sy, sx, 0); in the
    // world frame the camera then turns the opposite way (see rotateByPixels).
    this.axis.set(sy, sx, 0).normalize().applyQuaternion(this.quaternion).negate()
    this.omega = Math.min(MAX_OMEGA, (speed * SCROLL_ROTATE_GAIN) / rho)
    if (this.omega < MIN_FLING) this.omega = 0
  }

  /** Turn the scene by a drag of (dx, dy) screen px at the ball's centre: the camera turns by the inverse, in its own frame. */
  private rotateByPixels(dx: number, dy: number): void {
    const len = Math.hypot(dx, dy)
    if (len < 1e-9) return
    const { rho } = this.computeBall()
    this.sq.setFromAxisAngle(this.s1.set(dy / len, dx / len, 0), (len * SCROLL_ROTATE_GAIN) / rho)
    this.quaternion.multiply(this.sq.invert()).normalize()
  }

  private clampPan(): void {
    const { radius } = this.cb.limits()
    const limit = (PAN_LIMIT * radius) / (Math.max(this.distance, 1) * this.tanHalf())
    const len = this.pan.length()
    if (len > limit) this.pan.multiplyScalar(limit / len)
  }

  // ───────────────────────────── ball geometry ─────────────────────────────

  private computeBall(): { cx: number; cy: number; rho: number } {
    const rect = this.dom.getBoundingClientRect()
    const half = rect.height / 2
    const { radius } = this.cb.limits()
    const screenR = (radius / (Math.max(this.distance, 1) * this.tanHalf())) * half
    const min = Math.min(rect.width, rect.height)
    return {
      cx: rect.left + rect.width / 2 + this.pan.x * half,
      cy: rect.top + half - this.pan.y * half - this.viewShiftY,
      rho: Math.max(8, clamp(screenR, BALL_MIN_FRAC * min, BALL_MAX_FRAC * min)),
    }
  }

  private grabBall(): void {
    this.ball = this.computeBall()
  }

  /** The virtual ball a grab made right now would use (centre and radius, client px). For tests. */
  ballNow(): { cx: number; cy: number; rho: number } {
    return this.computeBall()
  }

  /**
   * Virtual-trackball projection of a screen point onto the unit ball (camera space).
   *
   * Inside 45° (d ≤ ρ/√2) it is the exact sphere, so a grab near the pivot is 1:1 with the
   * visible cluster, as in Shoemake's/Bell's arcball. Outside, Bell's hyperbolic sheet is
   * replaced by an arc-length-linear continuation with the *same slope* (C¹): the sheet
   * flattens toward the pole and would cap even a full-pane drag near 130°, while this one
   * keeps turning at a steady rate, so a drag across the pane is ~180–200° on a phone.
   * Either way the grabbed point is carried exactly under the finger (in this ball's terms).
   */
  private ballVec(x: number, y: number, out: Vector3): Vector3 {
    const { cx, cy, rho } = this.ball
    const px = (x - cx) / rho
    const py = -(y - cy) / rho
    const u = Math.hypot(px, py)
    if (u < 1e-9) return out.set(0, 0, 1)
    const theta = u <= SPHERE_EDGE ? Math.asin(u) : Math.PI / 4 + (u - SPHERE_EDGE) * Math.SQRT2
    const s = Math.sin(theta)
    return out.set((px / u) * s, (py / u) * s, Math.cos(theta))
  }

  /** Re-baseline the arcball at a pointer's current position (grab, and 2 → 1 fingers). */
  private beginRotate(p: Ptr): void {
    this.grabBall()
    this.ballVec(p.x, p.y, this.v0)
    this.q0.copy(this.quaternion)
    this.samples.length = 0
  }

  private rotateTo(x: number, y: number, t: number): void {
    const v1 = this.ballVec(x, y, this.s1)
    // Rotation (in the grab-time camera frame) that carries the grabbed point to the finger.
    this.sq.setFromUnitVectors(this.v0, v1)
    // The scene turns by `sq`, so the camera turns by its inverse in its own frame.
    this.quaternion.copy(this.q0).multiply(this.sq.invert()).normalize()
    this.samples.push({ t, q: this.quaternion.clone() })
    if (this.samples.length > 16) this.samples.shift()
    this.apply()
  }

  private beginPan(p: Ptr): void {
    this.panGrab = { x: p.x, y: p.y, px: this.pan.x, py: this.pan.y }
  }

  private panTo(x: number, y: number): void {
    const half = this.dom.getBoundingClientRect().height / 2
    this.pan.set(this.panGrab.px + (x - this.panGrab.x) / half, this.panGrab.py - (y - this.panGrab.y) / half)
    this.clampPan()
    this.apply()
  }

  private beginPinch(): void {
    const [a, b] = [...this.ptrs.values()]
    this.pinch = {
      a: a.id,
      b: b.id,
      d0: Math.max(24, Math.hypot(a.x - b.x, a.y - b.y)),
      mx: (a.x + b.x) / 2,
      my: (a.y + b.y) / 2,
      dist0: this.distance,
      px: this.pan.x,
      py: this.pan.y,
    }
    this.goal = this.distance
    this.omega = 0
  }

  private pinchTo(): void {
    const a = this.ptrs.get(this.pinch.a)
    const b = this.ptrs.get(this.pinch.b)
    if (!a || !b) return
    const d = Math.max(24, Math.hypot(a.x - b.x, a.y - b.y))
    const { min, max } = this.cb.limits()
    // Fingers apart → closer. Ratio is of the distances at the pinch's start, so it is 1:1 and drift-free.
    this.goal = clamp((this.pinch.dist0 * this.pinch.d0) / d, min, max)
    this.zoomTau = ZOOM_TAU.pinch
    const half = this.dom.getBoundingClientRect().height / 2
    const mx = (a.x + b.x) / 2
    const my = (a.y + b.y) / 2
    this.pan.set(this.pinch.px + (mx - this.pinch.mx) / half, this.pinch.py - (my - this.pinch.my) / half)
    this.clampPan()
    this.apply()
  }

  // ───────────────────────────── pointer events ─────────────────────────────

  private onDown = (e: PointerEvent): void => {
    if (this.disposed) return
    const kind = kindOf(e)
    if (kind === 'mouse' && e.button > 2) return
    const t = stamp(e)
    if (kind === 'mouse') {
      // A stale mouse pointer (button released off-window) must not wedge the gesture state.
      for (const [id, q] of this.ptrs) if (q.kind === 'mouse') this.ptrs.delete(id)
    }
    if (this.ptrs.size === 0) {
      this.cb.gestureStart()
      this.stopInertia()
      this.moved = false
      this.multi = false
      this.downAt = t
    }
    this.ptrs.set(e.pointerId, {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      sx: e.clientX,
      sy: e.clientY,
      kind,
      button: e.button,
      shift: e.shiftKey,
    })
    try {
      this.dom.setPointerCapture(e.pointerId)
    } catch {
      /* synthetic or already-ended pointer: events still reach the canvas */
    }

    if (this.ptrs.size === 1) {
      const p = this.ptrs.get(e.pointerId) as Ptr
      if (kind === 'mouse' && (e.button !== 0 || e.shiftKey)) {
        this.mode = 'pan'
        this.beginPan(p)
      } else {
        this.mode = 'rotate'
        this.beginRotate(p)
      }
    } else if (this.ptrs.size === 2) {
      this.multi = true
      this.mode = 'pinch'
      this.beginPinch()
    }
    this.refreshCursor()
  }

  private onMove = (e: PointerEvent): void => {
    if (this.disposed) return
    const p = this.ptrs.get(e.pointerId)
    if (!p) {
      if (kindOf(e) === 'mouse' && this.ptrs.size === 0) this.cb.hover(e.clientX, e.clientY, 'mouse')
      return
    }
    p.x = e.clientX
    p.y = e.clientY
    const t = stamp(e)
    if (this.mode === 'pinch') {
      if (e.pointerId === this.pinch.a || e.pointerId === this.pinch.b) {
        this.moved = true
        this.pinchTo()
      }
      return
    }
    if (this.ptrs.size !== 1) return
    if (!this.moved) {
      if (Math.hypot(p.x - p.sx, p.y - p.sy) < DRAG_SLOP_PX[p.kind]) return
      this.moved = true
      this.refreshCursor()
    }
    if (this.mode === 'rotate') this.rotateTo(p.x, p.y, t)
    else if (this.mode === 'pan') this.panTo(p.x, p.y)
  }

  private onUp = (e: PointerEvent): void => {
    if (this.disposed) return
    const p = this.ptrs.get(e.pointerId)
    if (!p) return
    const t = stamp(e)
    const cancelled = e.type === 'pointercancel'
    this.ptrs.delete(e.pointerId)
    try {
      this.dom.releasePointerCapture(e.pointerId)
    } catch {
      /* not captured */
    }

    if (this.mode === 'pinch') {
      if (this.ptrs.size >= 2) {
        this.beginPinch() // 3 → 2 fingers: carry on pinching with the two that remain
      } else if (this.ptrs.size === 1) {
        // 2 → 1: re-baseline the arcball at the finger that is left, so nothing jumps.
        const rest = [...this.ptrs.values()][0]
        this.mode = 'rotate'
        this.moved = true
        this.beginRotate(rest)
      }
    } else if (this.ptrs.size === 0) {
      if (cancelled) {
        this.omega = 0
      } else if (!this.moved && !this.multi && t - this.downAt < TAP_MAX_MS) {
        this.handleTap(p, t)
      } else if (this.mode === 'rotate' && this.moved) {
        this.release(t)
      }
    }

    if (this.ptrs.size === 0) {
      this.mode = 'idle'
      this.moved = false
      this.zoomTau = ZOOM_TAU.settle
      this.cb.gestureEnd()
    }
    this.refreshCursor()
  }

  private onLost = (e: PointerEvent): void => {
    // Capture was taken away (element removed, another capture): treat as a cancel.
    if (this.ptrs.has(e.pointerId)) this.onUp(new PointerEvent('pointercancel', { pointerId: e.pointerId }))
  }

  private onLeave = (e: PointerEvent): void => {
    if (kindOf(e) === 'mouse' && this.ptrs.size === 0) this.cb.hoverEnd()
  }

  private handleTap(p: Ptr, t: number): void {
    const last = this.lastTap
    if (last && t - last.t < DOUBLE_TAP_MS && Math.hypot(p.x - last.x, p.y - last.y) <= DOUBLE_TAP_SLOP_PX[p.kind]) {
      this.lastTap = null
      this.cb.doubleTap(p.x, p.y, p.kind)
      return
    }
    this.lastTap = { t, x: p.x, y: p.y }
    this.cb.tap(p.x, p.y, p.kind)
  }

  /** Estimate the release angular velocity from the last ~80 ms of arcball samples. */
  private release(t: number): void {
    this.omega = 0
    const s = this.samples
    if (!this.opts.inertia || s.length < 2) return
    const last = s[s.length - 1]
    if (t - last.t > HELD_STILL_MS) return // paused before lifting: a placement, not a flick
    let i = s.length - 1
    while (i > 0 && last.t - s[i - 1].t <= VELOCITY_WINDOW_MS) i--
    if (i === s.length - 1) i = s.length - 2
    const first = s[i]
    const dtS = (last.t - first.t) / 1000
    if (dtS < 0.012) return
    // Camera's world-frame rotation between the two samples: last = dq · first.
    this.sq2.copy(first.q).invert()
    const dq = this.sq.copy(last.q).multiply(this.sq2)
    if (dq.w < 0) dq.set(-dq.x, -dq.y, -dq.z, -dq.w)
    const sinHalf = Math.hypot(dq.x, dq.y, dq.z)
    if (sinHalf < 1e-6) return
    const angle = 2 * Math.atan2(sinHalf, dq.w)
    const omega = Math.min(MAX_OMEGA, angle / dtS)
    if (omega < MIN_FLING) return
    this.axis.set(dq.x / sinHalf, dq.y / sinHalf, dq.z / sinHalf)
    this.omega = omega
  }

  /**
   * Every wheel event over the canvas is ours (default prevented: no page zoom, no swipe-back, no scroll).
   * What it does depends on who sent it (`wheelKind.ts`):
   *
   *   mouse wheel       zoom toward the pivot, one notch = 12 % of the distance, eased ~110 ms
   *   trackpad pinch    zoom toward the pivot, distance × exp(deltaY · 0.01), eased ~50 ms
   *   trackpad scroll   orbit like a drag of the same pixels, smoothed; shift + scroll pans
   *
   * Safari reports the pinch as gesture* events instead (`onGesture`); a ctrl+wheel twin that
   * arrives while one is live is dropped, so the zoom is never applied twice.
   */
  private onWheel = (e: WheelEvent): void => {
    if (this.disposed) return
    e.preventDefault()
    const t = stamp(e)
    const verdict = classifyWheel(this.wheelStream, {
      t,
      deltaX: e.deltaX,
      deltaY: e.deltaY,
      deltaMode: e.deltaMode,
      ctrlKey: e.ctrlKey,
    })
    this.wheelStream = verdict.stream
    this.lastWheelKind = verdict.kind
    this.wheelEvents++
    this.cb.activity()
    this.stopInertia()

    const rect = this.dom.getBoundingClientRect()
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? rect.height : 1
    const { min, max } = this.cb.limits()

    if (verdict.kind === 'pinch') {
      if (this.gesture.active || t - this.gesture.endT < 150) return // Safari's own pinch is driving
      const dy = clamp(e.deltaY * unit, -50, 50)
      this.goal = clamp(this.goal * Math.exp(dy * PINCH_GAIN), min, max)
      this.zoomTau = ZOOM_TAU.pinch
      return
    }

    if (verdict.kind === 'mouse') {
      // Shift turns a wheel notch into horizontal scroll in some browsers: use whichever axis carries it.
      const raw = e.deltaY !== 0 ? e.deltaY : e.deltaX
      let notches =
        e.deltaMode === 1 ? raw / WHEEL_LINES_PER_NOTCH : e.deltaMode === 2 ? raw * WHEEL_LINES_PER_NOTCH : raw / WHEEL_NOTCH_PX
      if (notches === 0) return
      notches = Math.sign(notches) * clamp(Math.abs(notches), WHEEL_MIN_NOTCHES, WHEEL_MAX_NOTCHES)
      this.goal = clamp(this.goal * Math.pow(1 - WHEEL_NOTCH, -notches), min, max)
      this.zoomTau = ZOOM_TAU.wheel
      return
    }

    // Trackpad two-finger scroll. A pointer drag in progress owns the orientation, so it is ignored then.
    if (this.ptrs.size > 0) return
    const dx = -clamp(e.deltaX * unit, -SCROLL_MAX_EVENT_PX, SCROLL_MAX_EVENT_PX) // content follows the fingers
    const dy = -clamp(e.deltaY * unit, -SCROLL_MAX_EVENT_PX, SCROLL_MAX_EVENT_PX)
    const sc = this.scroll
    if (!sc.active) {
      sc.active = true
      sc.hist = []
    }
    sc.lastT = performance.now()
    sc.hist.push({ t: t, x: dx, y: dy })
    if (sc.hist.length > 40) sc.hist.shift()
    if (e.shiftKey) {
      sc.px += dx
      sc.py += dy
    } else {
      sc.rx += dx
      sc.ry += dy
    }
  }

  private onContext = (e: Event): void => {
    e.preventDefault()
  }

  /**
   * Safari desktop reports a trackpad pinch as gesturestart / gesturechange / gestureend with a
   * cumulative `scale` (and a `rotation`, which we ignore: the graph has no roll). iOS Safari fires
   * them too, on top of the pointer events that already drive the two-finger pinch, so while a
   * pointer pinch is running they are only default-prevented.
   */
  private onGesture = (e: Event): void => {
    e.preventDefault()
    if (this.disposed) return
    const now = performance.now()
    if (e.type === 'gestureend') {
      this.gesture.active = false
      this.gesture.endT = now
      return
    }
    if (e.type === 'gesturestart' || !this.gesture.active) {
      this.gesture = { active: true, base: this.goal, endT: -Infinity }
      this.cb.activity()
      this.stopInertia()
      if (e.type === 'gesturestart') return
    }
    if (this.mode === 'pinch' || this.ptrs.size > 1) return
    const scale = clamp((e as Event & { scale?: number }).scale ?? 1, 0.05, 20)
    const { min, max } = this.cb.limits()
    this.goal = clamp(this.gesture.base / scale, min, max)
    this.zoomTau = ZOOM_TAU.pinch
    this.cb.activity()
  }

  // ───────────────────────────── cursor ─────────────────────────────

  /** The scene says whether the mouse is over a node (pointer cursor) or empty space (grab). */
  setHoverPointer(over: boolean): void {
    if (over === this.hoverPointer) return
    this.hoverPointer = over
    this.refreshCursor()
  }

  private refreshCursor(): void {
    const p = this.ptrs.values().next().value as Ptr | undefined
    if (p && p.kind === 'touch') return
    this.dom.style.cursor = this.ptrs.size > 0 && this.moved ? 'grabbing' : this.hoverPointer ? 'pointer' : 'grab'
  }
}
