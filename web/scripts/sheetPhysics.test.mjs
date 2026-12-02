/**
 * Unit tests for the bottom sheet's maths (src/sheetPhysics.ts). `npm run test:sheet`.
 * They check what the module promises (ordered snaps on any pane, flick rules, rubber band, the
 * opening rule), not how a finger feels: the feel is checked in a browser (see docs/bottom-sheet.md).
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

const P = await import('../src/sheetPhysics.ts')
const pts = P.snapPoints(700, 88) // iPhone-ish pane below the header

test('snap points are ordered peek < half < full on every pane size, including a short landscape one', () => {
  for (const h of [260, 300, 420, 560, 667, 700, 764, 852, 1000]) {
    for (const peek of [88, 90, 104]) {
      const s = P.snapPoints(h, peek)
      assert.ok(s.peek < s.half && s.half < s.full, `pane ${h} peek ${peek}: ${JSON.stringify(s)}`)
    }
  }
})

test('half is ~46% of the pane and full leaves a 72 px gap, on a normal pane', () => {
  assert.equal(pts.peek, 88)
  assert.equal(pts.half, Math.round(700 * 0.46))
  assert.equal(pts.full, 700 - 72)
})

test('nearestSnap picks the closest stop', () => {
  assert.equal(P.nearestSnap(100, pts), 'peek')
  assert.equal(P.nearestSnap(pts.half + 10, pts), 'half')
  assert.equal(P.nearestSnap(pts.full - 5, pts), 'full')
  assert.equal(P.nearestSnap((pts.peek + pts.half) / 2 + 1, pts), 'half')
})

test('rubber band: identity inside, resists outside, never exceeds its give', () => {
  assert.equal(P.rubberBand(300, 88, 628), 300)
  const past = [10, 40, 100, 400, 4000].map((o) => P.rubberBand(628 + o, 88, 628) - 628)
  assert.ok(past.every((v, i) => v > 0 && (i === 0 || v > past[i - 1])), 'monotonic: pulling further moves it further')
  assert.ok(past[0] < 10 && past[1] < 40, 'it resists from the first pixel')
  assert.ok(past.at(-1) < 72, `capped below 72: ${past.at(-1)}`)
  const below = P.rubberBand(88 - 4000, 88, 628)
  assert.ok(below > 88 - 40 && below < 88)
})

test('a slow release lands on the nearest snap', () => {
  assert.equal(P.resolveSnap(pts.half + 30, 0, pts), 'half')
  assert.equal(P.resolveSnap(pts.half + 170, 100, pts), 'full', 'past the half↔full midpoint and creeping up')
  assert.equal(P.resolveSnap(pts.half + 120, 100, pts), 'half', 'short of the midpoint, a slow creep stays at half')
  assert.equal(P.resolveSnap(pts.peek + 40, -80, pts), 'peek')
})

test('a flick up from peek reaches at least half; a flick down from full reaches at most half', () => {
  assert.equal(P.resolveSnap(pts.peek + 25, 900, pts), 'half')
  assert.equal(P.resolveSnap(pts.full - 25, -900, pts), 'half')
})

test('a very fast flick skips a snap (peek → full, full → peek)', () => {
  assert.equal(P.resolveSnap(pts.peek + 60, 3200, pts), 'full')
  assert.equal(P.resolveSnap(pts.full - 60, -3200, pts), 'peek')
})

test('a flick is never turned back: flicking up never lands below where it started', () => {
  for (let h = pts.peek; h <= pts.full; h += 12) {
    const up = P.resolveSnap(h, 800, pts)
    const down = P.resolveSnap(h, -800, pts)
    assert.ok(pts[up] >= Math.min(h, pts.full) - 6, `up from ${h} → ${up}`)
    assert.ok(pts[down] <= Math.max(h, pts.peek) + 6, `down from ${h} → ${down}`)
  }
})

test('release velocity: last ~100 ms, zero if the finger rested, zero with too little data', () => {
  const s = [0, 16, 32, 48, 64, 80].map((t, i) => ({ t, h: 200 + i * 10 })) // 10 px per 16 ms = 625 px/s
  assert.ok(Math.abs(P.releaseVelocity(s, 85) - 625) < 1)
  assert.equal(P.releaseVelocity(s, 80 + P.HELD_STILL_MS + 5), 0, 'held still before lifting')
  assert.equal(P.releaseVelocity([{ t: 0, h: 1 }], 5), 0)
  assert.equal(P.releaseVelocity([{ t: 0, h: 1 }, { t: 5, h: 90 }], 6), 0, 'a 5 ms window is noise')
  const old = [{ t: 0, h: 0 }, { t: 40, h: 400 }, { t: 400, h: 400 }, { t: 416, h: 410 }, { t: 432, h: 420 }]
  assert.ok(Math.abs(P.releaseVelocity(old, 436) - 625) < 1, 'only the last 100 ms count')
})

test('tap cycles peek → half → full → half; arrow keys step without wrapping', () => {
  assert.deepEqual(['peek', 'half', 'full'].map(P.nextOnTap), ['half', 'full', 'half'])
  assert.equal(P.stepSnap('peek', -1), 'peek')
  assert.equal(P.stepSnap('full', 1), 'full')
  assert.equal(P.stepSnap('half', 1), 'full')
  assert.equal(P.stepSnap('half', -1), 'peek')
})

test('a new selection opens at peek unless the reader has used half or full before', () => {
  assert.equal(P.openingSnap(null), 'peek')
  assert.equal(P.openingSnap('peek'), 'peek')
  assert.equal(P.openingSnap('half'), 'half')
  assert.equal(P.openingSnap('full'), 'half')
  assert.equal(P.openingSnap('garbage'), 'peek')
})
