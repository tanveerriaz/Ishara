/**
 * Adaptive render quality for the 3D graph.
 *
 * Three public tiers — 'high' | 'medium' | 'low' — chosen from cheap device hints at
 * start-up, then corrected by what the device actually does: frame times are measured
 * from the scene's own requestAnimationFrame loop and the quality steps down when the
 * median stays slow.
 *
 * The ladder (index 0 is best). Each step sheds the most expensive thing first:
 *
 *   0  high    bloom (MSAA float targets), pixel ratio up to 3 (2.5 on big canvases),
 *              particles, full node budget
 *   1  medium  bloom-lite (quarter-res blur, little/no MSAA), pixel ratio ≤ 2,
 *              particles, full node budget
 *   2  low     no bloom, pixel ratio 1.25, no particles, small node budget
 *   3  low     same, pixel ratio 1.0 — the floor
 *
 * Guarantees (the part that is easy to get wrong, so it is written down):
 *  - Only a *sustained* slow median (> SLOW_MS over ~2 s) steps down; one hitch cannot.
 *  - A healthy device never steps down.
 *  - Total tier changes per session are capped (MAX_CHANGES), so it can never oscillate.
 *  - One step *up* is allowed per session, only after a step down that coincided with a
 *    transient (graph swap / camera fly), and only after STEP_UP_AFTER_MS of frames that
 *    hold the display's refresh rate.
 *  - Measuring pauses while the tab is hidden, while the bottom sheet is being dragged,
 *    and during the first 300 ms of a camera fly.
 */

export type Tier = 'high' | 'medium' | 'low'

export type DeviceInfo = {
  dpr: number
  cores: number | undefined
  memoryGb: number | undefined
  saveData: boolean
  /** iPhone / iPad, including iPadOS reporting itself as a Mac. */
  ios: boolean
}

export type QualityEnv = {
  dpr: number
  /** Canvas area in CSS pixels. */
  area: number
  /** Phone-sized layout; halves the bloom's working resolution even at 'high'. */
  compact: boolean
}

export type QualitySettings = {
  tier: Tier
  /** Position on the ladder, 0 = best. Exposed as `data-quality-step`. */
  step: number
  pixelRatio: number
  bloom: boolean
  /** Multiplier on the bloom's working resolution (1 = three.js default, 0.5 = quarter-res). */
  bloomScale: number
  /** MSAA samples on the composer's float targets (only used while bloom is on). */
  msaa: number
  particles: boolean
  /** Use the small node/link budget. */
  reducedGraph: boolean
}

// ───────────────────────────── tuning constants ─────────────────────────────

/** Canvas pixels (CSS area × ratio²) above which the pixel ratio is capped at 2.5. */
export const PIXEL_BUDGET = 4.5e6
const MAX_PIXEL_RATIO = 3
const BUDGET_PIXEL_RATIO = 2.5

const SLOW_MS = 24 // median frame time above this ≈ below 42 fps
const VERY_HEALTHY_MS = 17.5 // median at/under this = holding 60 Hz (or better)
const VERY_HEALTHY_P90_MS = 21
const STEADY_SPAN_MS = 2000
const CALIBRATION_MS = 2500
const CALIBRATION_SPAN_MS = 1500
const WARMUP_MS = 500 // shader compilation + first layout are not representative
const SETTLE_MS = 1200 // after any change, let the new buffers warm up before judging
const STEP_UP_AFTER_MS = 6000
const TRANSIENT_WINDOW_MS = 5000
const RESUME_GRACE_MS = 600
const MAX_FRAME_MS = 1000 // a longer gap is a suspension, not slowness
const MIN_SAMPLES = 6
const EVAL_EVERY_MS = 250
export const MAX_CHANGES = 4
export const LADDER_LENGTH = 4

const TIER_START_STEP: Record<Tier, number> = { high: 0, medium: 1, low: 2 }

// ───────────────────────────── start-up heuristics ─────────────────────────────

export function readDevice(): DeviceInfo {
  const nav = navigator as Navigator & { deviceMemory?: number; connection?: { saveData?: boolean } }
  const iosUa = /iPhone|iPad|iPod/.test(nav.userAgent)
  const ipadOs = nav.platform === 'MacIntel' && nav.maxTouchPoints > 1
  return {
    dpr: window.devicePixelRatio || 1,
    cores: nav.hardwareConcurrency || undefined,
    memoryGb: nav.deviceMemory,
    saveData: Boolean(nav.connection?.saveData),
    ios: iosUa || ipadOs,
  }
}

/** Where on the ladder a device should start, before any frame has been measured. */
export function initialTier(d: DeviceInfo): Tier {
  const cores = d.cores
  const weak = d.saveData || (d.memoryGb !== undefined && d.memoryGb <= 2) || (cores !== undefined && cores <= 3)
  if (weak) return 'low'
  // Modern phones/tablets and any machine with plenty of cores start at the top and
  // let the frame-time monitor correct them.
  if (d.dpr >= 2 && ((cores ?? 0) >= 6 || d.ios)) return 'high'
  if ((cores ?? 0) >= 8) return 'high'
  return 'medium'
}

/** `?quality=high|medium|low` forces the starting tier (debugging / tests); adaptation still runs. */
export function initialStep(d: DeviceInfo): number {
  const forced = new URLSearchParams(window.location.search).get('quality')
  if (forced === 'high' || forced === 'medium' || forced === 'low') return TIER_START_STEP[forced]
  return TIER_START_STEP[initialTier(d)]
}

// ───────────────────────────── settings per step ─────────────────────────────

const round2 = (v: number) => Math.round(v * 100) / 100

/** Pixel ratio for the top of the ladder: min(dpr, 3), capped at 2.5 on large canvases. */
export function highPixelRatio(dpr: number, area: number): number {
  let ratio = Math.min(Math.max(1, dpr), MAX_PIXEL_RATIO)
  if (area * ratio * ratio > PIXEL_BUDGET) ratio = Math.min(ratio, BUDGET_PIXEL_RATIO)
  return ratio
}

export function settingsFor(step: number, env: QualityEnv): QualitySettings {
  const s = Math.min(Math.max(0, Math.round(step)), LADDER_LENGTH - 1)
  const dpr = Math.max(1, env.dpr)
  const area = Math.max(1, env.area)
  const top = highPixelRatio(dpr, area)

  if (s === 0) {
    const pixelRatio = round2(top)
    return {
      tier: 'high',
      step: 0,
      pixelRatio,
      bloom: true,
      bloomScale: env.compact ? 0.5 : 1,
      // On a 2.25×+ screen the float targets are huge and MSAA barely shows.
      msaa: pixelRatio >= 2.25 ? 2 : 4,
      particles: true,
      reducedGraph: false,
    }
  }
  if (s === 1) {
    const pixelRatio = round2(Math.max(1, Math.min(dpr, top, 2, Math.sqrt(PIXEL_BUDGET / area))))
    return {
      tier: 'medium',
      step: 1,
      pixelRatio,
      bloom: true,
      bloomScale: 0.5,
      msaa: pixelRatio >= 2 ? 0 : 2,
      particles: true,
      reducedGraph: false,
    }
  }
  return {
    tier: 'low',
    step: s,
    pixelRatio: round2(Math.min(dpr, s === 2 ? 1.25 : 1)),
    bloom: false,
    bloomScale: 0.5,
    msaa: 0,
    particles: false,
    reducedGraph: true,
  }
}

// ───────────────────────────── frame-time maths ─────────────────────────────

/** Linear-interpolated quantile (q in 0..1) of a non-empty list. Does not mutate the input. */
export function quantile(values: readonly number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b)
  const pos = (sorted.length - 1) * q
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo)
}

// ───────────────────────────── controller ─────────────────────────────

type Sample = { t: number; dt: number }

export type QualitySnapshot = {
  fps: number
  medianMs: number
  settings: QualitySettings
  changes: number
  measuring: boolean
}

export type QualityOptions = {
  startStep: number
  env: QualityEnv
  /** Called whenever the settings change (a tier step, or a pixel-ratio tweak from a resize). */
  onApply: (settings: QualitySettings, cause: 'start' | 'step-down' | 'step-up' | 'resize') => void
}

export class QualityController {
  private readonly onApply: QualityOptions['onApply']
  private env: QualityEnv
  private step: number
  private current: QualitySettings

  private startedAt = 0
  private lastT = 0
  private samples: Sample[] = []
  private measureFrom = 0
  private lastEval = 0
  private ema = 0
  private measuring = false
  private medianMs = 0

  private readonly pauses = new Set<string>()
  private pausedUntil = 0
  private lastTransientAt = -Infinity

  private healthySince = 0
  private changes = 0
  private stepUpUsed = false
  private lastDown: { from: number; transient: boolean } | null = null
  private disposed = false

  constructor(opts: QualityOptions) {
    this.onApply = opts.onApply
    this.env = opts.env
    this.step = Math.min(Math.max(0, Math.round(opts.startStep)), LADDER_LENGTH - 1)
    this.current = settingsFor(this.step, this.env)
    document.addEventListener('visibilitychange', this.onVisibility)
  }

  get settings(): QualitySettings {
    return this.current
  }

  /** Apply the starting settings (call once the renderer exists). */
  begin(): void {
    this.onApply(this.current, 'start')
  }

  /** The scene is on screen with data: start the calibration clock. Idempotent. */
  start(now: number = performance.now()): void {
    if (this.startedAt === 0) {
      this.startedAt = now
      this.measureFrom = now + WARMUP_MS
    }
  }

  /** A graph swap or camera fly is about to load the CPU/GPU for a while. */
  noteTransient(now: number = performance.now()): void {
    this.lastTransientAt = now
  }

  /** Do not judge frames for `ms` (e.g. the opening of a camera fly). */
  pauseFor(ms: number, now: number = performance.now()): void {
    this.pausedUntil = Math.max(this.pausedUntil, now + ms)
  }

  /** Named pause, e.g. 'sheet' while the bottom sheet is being dragged. */
  setPaused(reason: string, paused: boolean, now: number = performance.now()): void {
    if (paused) {
      this.pauses.add(reason)
      this.samples.length = 0
      this.healthySince = 0
    } else if (this.pauses.delete(reason)) {
      // Let the sheet's settle animation finish before judging again.
      this.pauseFor(RESUME_GRACE_MS, now)
    }
  }

  /** Canvas size changed; the pixel-ratio budget may need to follow. */
  setEnv(next: Partial<QualityEnv>, now: number = performance.now()): void {
    const area = next.area ?? this.env.area
    const dpr = next.dpr ?? this.env.dpr
    const compact = next.compact ?? this.env.compact
    const sameArea = Math.abs(area - this.env.area) / Math.max(1, this.env.area) < 0.02
    if (sameArea && dpr === this.env.dpr && compact === this.env.compact) return
    this.env = { dpr, area, compact }
    const next2 = settingsFor(this.step, this.env)
    const cur = this.current
    if (Math.abs(next2.pixelRatio - cur.pixelRatio) < 0.04 && next2.bloomScale === cur.bloomScale) return
    this.current = next2
    this.onApply(next2, 'resize')
    this.settle(now)
  }

  snapshot(): QualitySnapshot {
    return {
      fps: this.ema > 0 ? 1000 / this.ema : 0,
      medianMs: this.medianMs,
      settings: this.current,
      changes: this.changes,
      measuring: this.measuring,
    }
  }

  dispose(): void {
    this.disposed = true
    document.removeEventListener('visibilitychange', this.onVisibility)
  }

  /** Call once per animation frame with the rAF timestamp. */
  frame(now: number): void {
    if (this.disposed) return
    const prev = this.lastT
    this.lastT = now
    if (this.startedAt === 0 || prev === 0) return
    const dt = now - prev
    if (dt < MAX_FRAME_MS) this.ema = this.ema === 0 ? dt : this.ema * 0.9 + dt * 0.1

    this.measuring = false
    if (document.hidden || this.pauses.size > 0 || now < this.pausedUntil || dt >= MAX_FRAME_MS) {
      this.samples.length = 0
      this.healthySince = 0
      return
    }
    if (now < this.measureFrom) return
    this.measuring = true

    this.samples.push({ t: now, dt })
    const cutoff = now - (STEADY_SPAN_MS + 300)
    let drop = 0
    while (drop < this.samples.length && this.samples[drop].t < cutoff) drop++
    if (drop) this.samples.splice(0, drop)

    if (now - this.lastEval < EVAL_EVERY_MS) return
    this.lastEval = now

    const calibrating = now - this.startedAt < CALIBRATION_MS
    const need = calibrating ? CALIBRATION_SPAN_MS : STEADY_SPAN_MS
    if (this.samples.length < MIN_SAMPLES || now - this.samples[0].t < need - 150) return

    const dts = this.samples.map((s) => s.dt)
    const median = quantile(dts, 0.5)
    this.medianMs = median

    if (median > SLOW_MS) {
      this.stepDown(now)
      return
    }
    if (median <= VERY_HEALTHY_MS && quantile(dts, 0.9) <= VERY_HEALTHY_P90_MS) {
      if (this.healthySince === 0) this.healthySince = now
      else if (now - this.healthySince >= STEP_UP_AFTER_MS) this.stepUp(now)
    } else {
      this.healthySince = 0
    }
  }

  private stepDown(now: number): void {
    if (this.changes >= MAX_CHANGES || this.step >= LADDER_LENGTH - 1) return
    const from = this.step
    this.lastDown = { from, transient: now - this.lastTransientAt < TRANSIENT_WINDOW_MS }
    this.step = from + 1
    this.changes++
    this.commit('step-down', now)
  }

  private stepUp(now: number): void {
    const down = this.lastDown
    if (!down || !down.transient || this.stepUpUsed || this.changes >= MAX_CHANGES) return
    this.stepUpUsed = true
    this.lastDown = null
    this.step = down.from
    this.changes++
    this.commit('step-up', now)
  }

  private commit(cause: 'step-down' | 'step-up', now: number): void {
    this.current = settingsFor(this.step, this.env)
    this.settle(now)
    this.onApply(this.current, cause)
  }

  private settle(now: number): void {
    this.samples.length = 0
    this.healthySince = 0
    this.measureFrom = now + SETTLE_MS
  }

  private onVisibility = (): void => {
    this.samples.length = 0
    this.healthySince = 0
    this.lastT = 0
    this.pauseFor(RESUME_GRACE_MS)
  }
}

// ───────────────────────────── ?perf=1 overlay ─────────────────────────────

export function wantsPerfOverlay(): boolean {
  return new URLSearchParams(window.location.search).get('perf') === '1'
}

/** Tiny live read-out for on-device checks. DOM only: it never re-renders React. */
export class PerfOverlay {
  private readonly el: HTMLDivElement
  private last = 0

  constructor(parent: HTMLElement) {
    const el = document.createElement('div')
    el.setAttribute('data-perf-overlay', '')
    el.setAttribute('aria-hidden', 'true')
    el.style.cssText = [
      'position:absolute',
      'right:max(8px,env(safe-area-inset-right))',
      'bottom:calc(64px + env(safe-area-inset-bottom))',
      'z-index:30',
      'padding:4px 7px',
      'border-radius:6px',
      'background:rgba(0,0,0,.72)',
      'color:#9be28f',
      'font:11px/1.35 ui-monospace,SFMono-Regular,Menlo,monospace',
      'white-space:pre',
      'pointer-events:none',
    ].join(';')
    parent.appendChild(el)
    this.el = el
  }

  update(now: number, snap: QualitySnapshot): void {
    if (now - this.last < 250) return
    this.last = now
    const s = snap.settings
    this.el.textContent =
      `${snap.fps.toFixed(0)} fps  med ${snap.medianMs ? snap.medianMs.toFixed(1) : '–'} ms\n` +
      `${s.tier} (step ${s.step})  dpr ${s.pixelRatio.toFixed(2)}\n` +
      `bloom ${s.bloom ? `on x${s.bloomScale} msaa${s.msaa}` : 'off'}  particles ${s.particles ? 'on' : 'off'}\n` +
      `changes ${snap.changes}/${MAX_CHANGES}${snap.measuring ? '' : '  (paused)'}`
  }

  dispose(): void {
    this.el.remove()
  }
}
