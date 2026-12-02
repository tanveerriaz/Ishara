/**
 * Unit tests for the wheel classifier (src/graph3d/wheelKind.ts): mouse wheel vs trackpad
 * two-finger scroll vs pinch, from the numbers a `wheel` event carries.
 *
 * `npm run test:wheel` (Node's built-in runner; Node ≥ 22.6 strips the TypeScript types).
 * The sequences are shaped like what browsers emit (whole-number notches of ±100/120, fractional
 * trackpad deltas at display rate, a decaying momentum tail, Firefox line mode). They prove the
 * heuristics behave as documented; only a real trackpad/mouse proves the heuristics fit the
 * hardware (see docs/navigation.md → "What only a real MacBook can confirm").
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

const { classifyWheel, initialWheelStream, STREAM_IDLE_MS } = await import('../src/graph3d/wheelKind.ts')

/** Feed events through the classifier; returns the verdict kind of each. */
function run(events, stream = initialWheelStream()) {
  const kinds = []
  for (const e of events) {
    const v = classifyWheel(stream, { deltaX: 0, deltaY: 0, deltaMode: 0, ctrlKey: false, ...e })
    kinds.push(v.kind)
    stream = v.stream
  }
  return { kinds, stream }
}
const all = (kinds, k) => kinds.every((x) => x === k)

test('a whole-number ±100 notch is a mouse wheel; so is a spaced stream of them', () => {
  assert.deepEqual(run([{ t: 0, deltaY: 100 }]).kinds, ['mouse'])
  assert.deepEqual(run([{ t: 0, deltaY: -120 }]).kinds, ['mouse'])
  const notches = [0, 90, 190, 300, 420].map((t) => ({ t, deltaY: t % 2 ? 100 : -100 }))
  assert.ok(all(run(notches).kinds, 'mouse'))
})

test('Firefox line mode (deltaMode 1/2) is a mouse and stays one', () => {
  const { kinds } = run([
    { t: 0, deltaY: 3, deltaMode: 1 },
    { t: 12, deltaY: 3, deltaMode: 1 }, // even at a fast cadence
    { t: 24, deltaY: 3, deltaMode: 1 },
  ])
  assert.ok(all(kinds, 'mouse'))
  assert.deepEqual(run([{ t: 0, deltaY: 1, deltaMode: 2 }]).kinds, ['mouse'])
})

test('a trackpad scroll stream (fractional, deltaX mixed, display cadence) is a trackpad', () => {
  const ev = []
  for (let i = 0; i < 30; i++) {
    ev.push({ t: i * 12, deltaX: i % 3 === 0 ? 0.5 + i * 0.1 : 0, deltaY: 2.5 + (i * 11.5) / 30 })
  }
  assert.ok(all(run(ev).kinds, 'trackpad'))
})

test('a decaying macOS momentum tail of 1 px whole-number events stays a trackpad', () => {
  const ev = []
  for (let i = 0; i < 20; i++) ev.push({ t: i * 12, deltaX: 1.5, deltaY: 40 - i * 1.7 })
  let t = 20 * 12
  for (let i = 0; i < 60; i++) {
    t += 16
    ev.push({ t, deltaY: Math.max(1, Math.round(6 * Math.exp(-i / 14))) }) // whole numbers, no deltaX
  }
  assert.ok(all(run(ev).kinds, 'trackpad'), 'tail must not flip to mouse mid-gesture')
})

test('a trackpad flick that opens with a big whole number turns trackpad after two quick events', () => {
  const { kinds } = run([
    { t: 0, deltaY: 120 }, // looks like a notch
    { t: 10, deltaY: 118 },
    { t: 20, deltaY: 110 }, // 2nd consecutive <24 ms gap → continuous cadence
    { t: 30, deltaY: 96 },
    { t: 40, deltaY: 80 },
  ])
  assert.deepEqual(kinds, ['mouse', 'mouse', 'trackpad', 'trackpad', 'trackpad'])
})

test('a stream that is locked as trackpad is not re-labelled by a big whole-number event', () => {
  const { kinds } = run([
    { t: 0, deltaY: 3.2 },
    { t: 10, deltaY: 7.5 },
    { t: 20, deltaY: 120 }, // whole, ≥50, but mid-stream
    { t: 30, deltaY: 88 },
  ])
  assert.ok(all(kinds, 'trackpad'))
})

test('ctrlKey is always a pinch; the stream after a pinch is judged afresh', () => {
  const pinch = [0, 8, 17, 25].map((t) => ({ t, deltaY: -(1.5 + t / 5), ctrlKey: true }))
  assert.ok(all(run(pinch).kinds, 'pinch'))
  // A whole-number notch 40 ms after the pinch (well inside 250 ms) is its own gesture.
  const { kinds } = run([...pinch, { t: 70, deltaY: 100 }])
  assert.equal(kinds.at(-1), 'mouse')
  // ctrl + a wheel notch is still zoom.
  assert.deepEqual(run([{ t: 0, deltaY: 100, ctrlKey: true }]).kinds, ['pinch'])
})

test('small whole-number ticks: spaced events read as a wheel after the first', () => {
  // Some wheel/OS combinations report ±4 per detent. Nothing to go on for the first one…
  const { kinds, stream } = run([
    { t: 0, deltaY: 4 },
    { t: 70, deltaY: 4 }, // discrete cadence → wheel
    { t: 150, deltaY: 8 },
  ])
  assert.deepEqual(kinds, ['trackpad', 'mouse', 'mouse'])
  // …but the next burst, after a pause, is read with the stream's verdict as a hint.
  const next = run([{ t: 150 + 600, deltaY: 4 }], stream)
  assert.deepEqual(next.kinds, ['mouse'])
})

test('a lone whole-number event followed by silence seeds the wheel hint', () => {
  const { kinds } = run([
    { t: 0, deltaY: 4 },
    { t: 800, deltaY: 4 },
    { t: 1600, deltaY: 8 },
  ])
  assert.deepEqual(kinds, ['trackpad', 'mouse', 'mouse'])
})

test('the hint expires: a small whole-number opener after a long silence defaults to trackpad', () => {
  const { kinds } = run([
    { t: 0, deltaY: 100 },
    { t: 10_000, deltaY: 3 },
  ])
  assert.deepEqual(kinds, ['mouse', 'trackpad'])
})

test('250 ms of silence starts a new stream', () => {
  const a = run([
    { t: 0, deltaY: 3.5 },
    { t: 12, deltaY: 6.2 },
  ])
  assert.equal(a.kinds.at(-1), 'trackpad')
  const b = run([{ t: 12 + STREAM_IDLE_MS + 1, deltaY: 100 }], a.stream)
  assert.deepEqual(b.kinds, ['mouse'])
  assert.equal(classifyWheel(a.stream, { t: 12 + STREAM_IDLE_MS + 1, deltaX: 0, deltaY: 100, deltaMode: 0, ctrlKey: false }).fresh, true)
  assert.equal(classifyWheel(a.stream, { t: 12 + STREAM_IDLE_MS - 1, deltaX: 0, deltaY: 100, deltaMode: 0, ctrlKey: false }).fresh, false)
})

test('fractional pixel deltas and sideways drift are decisive trackpad evidence', () => {
  assert.deepEqual(run([{ t: 0, deltaY: 100.5 }]).kinds, ['trackpad'])
  assert.deepEqual(run([{ t: 0, deltaX: 2, deltaY: 100 }]).kinds, ['trackpad'])
})

test('the classifier is pure: the input stream is never mutated', () => {
  const s0 = initialWheelStream()
  const frozen = Object.freeze({ ...s0 })
  const v = classifyWheel(frozen, { t: 0, deltaX: 0, deltaY: 100, deltaMode: 0, ctrlKey: false })
  assert.equal(frozen.kind, null)
  assert.notEqual(v.stream, frozen)
  assert.equal(v.stream.kind, 'mouse')
})

test('time going backwards (a stray timestamp) restarts the stream instead of wedging it', () => {
  const { kinds } = run([
    { t: 1000, deltaY: 3.5 },
    { t: 1012, deltaY: 4.5 },
    { t: 5, deltaY: 100 },
  ])
  assert.deepEqual(kinds, ['trackpad', 'trackpad', 'mouse'])
})
