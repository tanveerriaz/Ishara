/**
 * Pure maths of the bottom sheet: where the snap points are, how far past them a finger may pull,
 * and where a release lands. No DOM, no React: unit-tested in `npm run test:sheet`.
 *
 * Everything is in "visible height" px: how much of the sheet shows above the bottom edge of the
 * pane that holds it. peek < half < full.
 */

export type Snap = 'peek' | 'half' | 'full'
export const SNAP_ORDER: readonly Snap[] = ['peek', 'half', 'full']

/** Smallest peek: the grip, and a one-line title card, with room for the home indicator. */
export const SHEET_PEEK_MIN_PX = 88
/** Half is this share of the pane height. */
export const SHEET_HALF_FRAC = 0.46
/** Full leaves this much of the graph (and the search bar) showing above it. */
export const SHEET_TOP_GAP_PX = 72

export type SnapPoints = { peek: number; half: number; full: number }

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

/** Snap heights for a pane `paneHeight` tall whose collapsed sheet is `peekPx` tall. */
export function snapPoints(paneHeight: number, peekPx = SHEET_PEEK_MIN_PX): SnapPoints {
  const peek = Math.round(peekPx)
  // A very short pane (landscape phone) still gets three distinct, ordered stops.
  const full = Math.round(Math.max(peek + 96, paneHeight - SHEET_TOP_GAP_PX))
  const lo = peek + 40
  const hi = full - 40
  const half = Math.round(lo < hi ? clamp(paneHeight * SHEET_HALF_FRAC, lo, hi) : (peek + full) / 2)
  return { peek, half, full }
}

export const heightOf = (snap: Snap, pts: SnapPoints): number => pts[snap]

/** The snap whose height is closest to `h`. */
export function nearestSnap(h: number, pts: SnapPoints): Snap {
  let best: Snap = 'peek'
  for (const s of SNAP_ORDER) if (Math.abs(pts[s] - h) < Math.abs(pts[best] - h)) best = s
  return best
}

/**
 * How far a finger that has gone past a limit moves the sheet: it follows at first, then resists
 * (iOS-style `1 − 1/(x·c/d + 1)`), and never goes more than `give` px beyond the limit.
 */
export function rubberBand(
  h: number,
  min: number,
  max: number,
  give: { below: number; above: number } = { below: 40, above: 72 },
): number {
  const damp = (over: number, d: number) => (1 - 1 / ((over * 0.55) / d + 1)) * d
  if (h < min) return min - damp(min - h, give.below)
  if (h > max) return max + damp(h - max, give.above)
  return h
}

export type HeightSample = { t: number; h: number }

/** A release slower than this is a placement, faster is a flick (px/s of sheet height). */
export const FLICK_PX_PER_S = 650
/** How far ahead (ms) the release velocity projects the sheet before it picks a snap. */
export const PROJECT_MS = 220
/** Pointer still for this long before lifting: no momentum. */
export const HELD_STILL_MS = 90
const VELOCITY_WINDOW_MS = 100

/**
 * Release velocity in px/s of sheet height (positive = growing), from the last ~100 ms of samples.
 * Zero if the finger rested before lifting, so a deliberate placement does not coast.
 */
export function releaseVelocity(samples: readonly HeightSample[], releasedAt: number): number {
  if (samples.length < 2) return 0
  const last = samples[samples.length - 1]
  if (releasedAt - last.t > HELD_STILL_MS) return 0
  let i = samples.length - 1
  while (i > 0 && last.t - samples[i - 1].t <= VELOCITY_WINDOW_MS) i--
  if (i === samples.length - 1) i--
  const first = samples[i]
  const dt = (last.t - first.t) / 1000
  if (dt < 0.012) return 0
  return (last.h - first.h) / dt
}

/**
 * Where a release at height `h` with velocity `v` (px/s, + = growing) comes to rest.
 * Project the position ahead by the velocity and take the nearest snap; a flick also never
 * falls short of the next snap in its direction (a quick flick up from peek reaches at least half).
 */
export function resolveSnap(h: number, v: number, pts: SnapPoints): Snap {
  const projected = clamp(h + (v * PROJECT_MS) / 1000, pts.peek, pts.full)
  let idx = SNAP_ORDER.indexOf(nearestSnap(projected, pts))
  if (Math.abs(v) >= FLICK_PX_PER_S) {
    const EPS = 6
    if (v > 0) {
      const next = SNAP_ORDER.findIndex((s) => pts[s] > h + EPS)
      idx = Math.max(idx, next === -1 ? SNAP_ORDER.length - 1 : next)
    } else {
      let prev = 0
      SNAP_ORDER.forEach((s, i) => {
        if (pts[s] < h - EPS) prev = i
      })
      idx = Math.min(idx, prev)
    }
  }
  return SNAP_ORDER[idx]
}

/** Tapping the grip: peek → half → full → half. */
export function nextOnTap(snap: Snap): Snap {
  return snap === 'peek' ? 'half' : snap === 'half' ? 'full' : 'half'
}

/** Arrow keys: one stop up or down, no wrap. */
export function stepSnap(snap: Snap, dir: 1 | -1): Snap {
  const i = clamp(SNAP_ORDER.indexOf(snap) + dir, 0, SNAP_ORDER.length - 1)
  return SNAP_ORDER[i]
}

/**
 * Which snap a freshly selected word opens at: the sheet stays out of the way (peek) until the
 * reader has shown that they want it open. The last non-peek snap is remembered; "full" opens as
 * half, because full hides the graph the reader just tapped.
 */
export function openingSnap(remembered: string | null): Snap {
  return remembered === 'half' || remembered === 'full' ? 'half' : 'peek'
}
