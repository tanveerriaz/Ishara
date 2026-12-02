/**
 * What kind of device produced a `wheel` event?  Pure functions, no DOM, no timers: state in,
 * state out, so the heuristics are unit-tested (`npm run test:wheel`).
 *
 * Browsers give us no "this is a trackpad" flag, only the numbers in the event:
 *
 *   pinch      ctrlKey is set. Chrome/Firefox report a trackpad pinch as `wheel` + ctrlKey with
 *              small continuous deltaY. (Safari reports it as gesture* events instead, handled
 *              in handControls.ts.) A ctrl+mouse-wheel is zoom too, which is what a user wants.
 *   mouse      deltaMode is lines/pages (Firefox), or the first event of a stream is a whole
 *              number with no deltaX and |deltaY| ≥ 50 (Chrome/Safari notch), or a lone
 *              whole-number event arrives after a ≥ 45 ms pause (discrete cadence).
 *   trackpad   anything with a fractional delta or a non-zero deltaX (a finger never moves
 *              perfectly vertically), or two consecutive events < 24 ms apart (a trackpad
 *              streams at the display rate and then coasts on macOS momentum).
 *
 * A *stream* is one physical gesture: events less than 250 ms apart. The verdict is kept for
 * the whole stream, so a trackpad swipe that happens to open with a big whole-number delta is
 * not re-labelled mid-flight and a momentum tail of 1 px events is still "trackpad". After
 * 250 ms of silence the next event starts a new stream.
 */

export type WheelKind = 'mouse' | 'trackpad' | 'pinch'

export type WheelSample = {
  /** Event time, ms (monotonic). */
  t: number
  deltaX: number
  deltaY: number
  /** 0 pixels · 1 lines · 2 pages. */
  deltaMode: number
  ctrlKey: boolean
}

export type WheelStream = {
  /** Verdict for the stream so far; `null` before any event. */
  kind: WheelKind | null
  /** Hard evidence was seen (fractional delta, deltaX, lines, ctrl): the verdict will not change. */
  locked: boolean
  lastT: number
  count: number
  /** Consecutive gaps shorter than FAST_GAP_MS. */
  fastGaps: number
  /** The device class of the previous stream, remembered a few seconds to settle ambiguous openers. */
  hint: 'mouse' | 'trackpad' | null
  hintT: number
}

/** Silence that ends a gesture. Also macOS's own momentum tail never leaves a gap this long. */
export const STREAM_IDLE_MS = 250
/** Events closer than this are a continuous stream (trackpad), not wheel notches. */
export const FAST_GAP_MS = 24
/** A pause at least this long between whole-number events is the cadence of a wheel's detents. */
export const DISCRETE_GAP_MS = 45
/** |deltaY| at or above this, whole number, no deltaX: a wheel notch (Chrome/Safari report 100–120). */
export const NOTCH_MIN_PX = 50
/** How long the previous stream's verdict helps to read an ambiguous first event. */
export const HINT_MS = 4000

export function initialWheelStream(): WheelStream {
  return { kind: null, locked: false, lastT: -Infinity, count: 0, fastGaps: 0, hint: null, hintT: -Infinity }
}

export type WheelVerdict = {
  kind: WheelKind
  stream: WheelStream
  /** True for the first event of a gesture. */
  fresh: boolean
}

const isWhole = (v: number) => Number.isInteger(v)

/** Classify one event. The input stream is never mutated. */
export function classifyWheel(prev: WheelStream, s: WheelSample): WheelVerdict {
  const gap = s.t - prev.lastT
  const afterPinch = prev.kind === 'pinch' && !s.ctrlKey
  const fresh = prev.kind === null || gap > STREAM_IDLE_MS || gap < 0 || afterPinch

  // Remember what the stream we are leaving was, to read ambiguous openers (see below).
  // Confirmed = hard evidence or at least two events agreeing. A lone whole-number event that
  // was followed by silence is a wheel detent: a trackpad never stops after one event.
  let hint = prev.hint
  let hintT = prev.hintT
  if (fresh && prev.kind && prev.kind !== 'pinch') {
    if (prev.locked || prev.count >= 2) {
      hint = prev.kind
      hintT = prev.lastT
    } else if (prev.count === 1) {
      hint = 'mouse'
      hintT = prev.lastT
    }
  }

  const base: WheelStream = fresh
    ? { kind: null, locked: false, lastT: s.t, count: 0, fastGaps: 0, hint, hintT }
    : { ...prev, lastT: s.t }
  const n = base.count + 1
  const whole = isWhole(s.deltaX) && isWhole(s.deltaY)
  const finish = (kind: WheelKind, locked: boolean, fastGaps = base.fastGaps): WheelVerdict => ({
    kind,
    fresh,
    stream: { ...base, kind, locked, count: n, fastGaps },
  })

  if (s.ctrlKey) return finish('pinch', true)
  if (s.deltaMode !== 0) return finish('mouse', true) // lines / pages come from a wheel, never a trackpad

  if (fresh) {
    if (!whole || s.deltaX !== 0) return finish('trackpad', true) // fractional or sideways: a finger
    if (Math.abs(s.deltaY) >= NOTCH_MIN_PX) return finish('mouse', false)
    // A small whole number with no sideways drift could be either. Trust the last stream if recent.
    const recent = hint && s.t - hintT < HINT_MS ? hint : null
    return finish(recent ?? 'trackpad', false)
  }

  if (base.locked) return finish(base.kind as WheelKind, true)

  // Same stream, verdict still open. Evidence arrives with the second and later events.
  const fastGaps = gap < FAST_GAP_MS ? base.fastGaps + 1 : 0
  if (!whole || s.deltaX !== 0) return finish('trackpad', true, fastGaps)
  if (fastGaps >= 2) return finish('trackpad', true, fastGaps) // continuous cadence
  if (gap >= DISCRETE_GAP_MS) return finish('mouse', false, fastGaps) // wheel detents
  return finish(base.kind as WheelKind, false, fastGaps)
}
