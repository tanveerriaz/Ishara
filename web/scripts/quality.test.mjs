/**
 * Simulation tests for the 3D graph's adaptive quality (src/graph3d/quality.ts).
 *
 * Runs on Node's built-in test runner (`npm run test:quality`) and feeds the controller a
 * synthetic requestAnimationFrame clock, so the step-down / step-up / no-oscillation rules
 * are checked deterministically. It says nothing about real GPU speed — only that, given
 * frame times, the controller reacts the way quality.ts promises.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

// quality.ts touches `document` / `window`; the controller only needs these few members.
globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} }
globalThis.window = { location: { search: '' }, devicePixelRatio: 3 }

const {
  highPixelRatio,
  initialTier,
  MAX_CHANGES,
  QualityController,
  quantile,
  settingsFor,
} = await import('../src/graph3d/quality.ts')

const ENV = { dpr: 3, area: 393 * 740, compact: true }

/** Drive `controller` with frames from t0 to t1 (ms); `dtAt(t)` gives the frame time at t. */
function run(controller, t0, t1, dtAt) {
  let t = t0
  while (t < t1) {
    t += dtAt(t)
    controller.frame(t)
  }
  return t
}

function make(startStep = 0, env = ENV) {
  const log = []
  const controller = new QualityController({
    startStep,
    env,
    onApply: (settings, cause) => log.push({ step: settings.step, cause }),
  })
  controller.begin()
  controller.start(1000)
  controller.frame(1000) // prime lastT
  return { controller, log }
}

const causes = (log) => log.filter((e) => e.cause !== 'start' && e.cause !== 'resize').map((e) => e.cause)

test('a device holding 60 fps never steps down', () => {
  const { controller, log } = make()
  run(controller, 1000, 1000 + 120_000, () => 16.7)
  assert.deepEqual(causes(log), [])
  assert.equal(controller.settings.tier, 'high')
})

test('a 120 Hz device never steps down either', () => {
  const { controller, log } = make()
  run(controller, 1000, 1000 + 60_000, () => 8.3)
  assert.deepEqual(causes(log), [])
})

test('moderate load under the threshold (20 ms ≈ 50 fps) does not step down', () => {
  const { controller, log } = make()
  run(controller, 1000, 1000 + 60_000, () => 20)
  assert.deepEqual(causes(log), [])
})

test('a single long hitch does not move the median', () => {
  const { controller, log } = make()
  run(controller, 1000, 1000 + 30_000, (t) => (Math.abs(t - 11_000) < 12 ? 400 : 16.7))
  assert.deepEqual(causes(log), [])
})

test('sustained slowness steps down one tier at a time, within ~3 s of measuring, then stops at the floor', () => {
  const { controller, log } = make()
  let firstDownAt = null
  const startApply = log.length
  const end = run(controller, 1000, 1000 + 90_000, (t) => {
    if (firstDownAt === null && log.length > startApply) firstDownAt = t
    return 40
  })
  assert.ok(end > 0)
  assert.deepEqual(causes(log), ['step-down', 'step-down', 'step-down'])
  assert.deepEqual(
    log.filter((e) => e.cause === 'step-down').map((e) => e.step),
    [1, 2, 3],
    'walks the ladder in order: high → medium → low → low@1.0',
  )
  assert.equal(controller.settings.step, 3)
  assert.ok(firstDownAt !== null && firstDownAt - 1000 < 3500, `first step-down came at +${firstDownAt - 1000} ms`)
})

test('a 30 fps cap (e.g. iOS Low Power Mode) counts as slow and degrades', () => {
  const { controller, log } = make()
  run(controller, 1000, 1000 + 60_000, () => 33.4)
  assert.ok(causes(log).length >= 1)
})

test('never exceeds MAX_CHANGES, even when load alternates for minutes', () => {
  const { controller, log } = make()
  const total = 5 * 60_000
  run(controller, 1000, 1000 + total, (t) => (Math.floor((t - 1000) / 10_000) % 2 === 0 ? 45 : 16.7))
  const changes = causes(log)
  assert.ok(changes.length <= MAX_CHANGES, `${changes.length} changes: ${changes.join(',')}`)
  assert.ok(changes.filter((c) => c === 'step-up').length <= 1, 'at most one step up per session')
})

test('a step down during a transient is undone once, after 6 s of healthy frames', () => {
  const { controller, log } = make()
  controller.noteTransient(1500) // graph swap / fly right at the start
  // Slow while the layout settles, healthy afterwards.
  run(controller, 1000, 1000 + 4000, () => 40)
  assert.deepEqual(causes(log), ['step-down'])
  const downAt = log.length
  const t = run(controller, 1000 + 4000, 1000 + 4000 + 30_000, () => 16.7)
  assert.deepEqual(causes(log), ['step-down', 'step-up'])
  assert.equal(controller.settings.step, 0, 'back to the top')
  assert.ok(log.length === downAt + 1)
  // …and it does not step up again, or down, while healthy.
  run(controller, t, t + 60_000, () => 16.7)
  assert.deepEqual(causes(log), ['step-down', 'step-up'])
})

test('a step down with no transient nearby is never undone', () => {
  const { controller, log } = make()
  controller.noteTransient(1000)
  // Healthy for a long while, then slow far from any transient.
  let t = run(controller, 1000, 1000 + 30_000, () => 16.7)
  t = run(controller, t, t + 3000, () => 40) // long enough for one step down, not two
  assert.deepEqual(causes(log), ['step-down'])
  run(controller, t, t + 60_000, () => 16.7)
  assert.deepEqual(causes(log), ['step-down'], 'no step up: the slowdown was not a transient')
})

test('after its one step up, a repeat slowdown steps down again and stays down', () => {
  const { controller, log } = make()
  controller.noteTransient(1500)
  let t = run(controller, 1000, 1000 + 4000, () => 40)
  t = run(controller, t, t + 20_000, () => 16.7) // step up happens here
  assert.deepEqual(causes(log), ['step-down', 'step-up'])
  t = run(controller, t, t + 12_000, () => 45)
  assert.deepEqual(causes(log).slice(0, 3), ['step-down', 'step-up', 'step-down'])
  run(controller, t, t + 60_000, () => 16.7)
  assert.equal(causes(log).filter((c) => c === 'step-up').length, 1, 'no second step up')
})

test('nothing is judged while the tab is hidden', () => {
  const { controller, log } = make()
  globalThis.document.hidden = true
  run(controller, 1000, 1000 + 30_000, () => 60)
  globalThis.document.hidden = false
  assert.deepEqual(causes(log), [])
})

test('nothing is judged while the bottom sheet is being dragged', () => {
  const { controller, log } = make()
  controller.setPaused('sheet', true, 1000)
  run(controller, 1000, 1000 + 20_000, () => 60)
  assert.deepEqual(causes(log), [])
})

test('a hitchy start to a camera fly does not trigger a step down', () => {
  const { controller, log } = make()
  let t = run(controller, 1000, 1000 + 8000, () => 16.7)
  controller.pauseFor(300, t)
  t = run(controller, t, t + 300, () => 90) // a hitchy fly start
  run(controller, t, t + 10_000, () => 16.7)
  assert.deepEqual(causes(log), [])
})

test('a suspended page (a >1 s frame gap) is not treated as slowness', () => {
  const { controller, log } = make()
  let t = run(controller, 1000, 1000 + 5000, () => 16.7)
  t += 30_000 // iOS froze the page
  controller.frame(t)
  run(controller, t, t + 10_000, () => 16.7)
  assert.deepEqual(causes(log), [])
})

test('a canvas that grows re-budgets the pixel ratio without counting as a quality change', () => {
  const { controller, log } = make(0, { dpr: 3, area: 300 * 600, compact: true })
  assert.equal(controller.settings.pixelRatio, 3)
  controller.setEnv({ area: 1100 * 1400 }, 5000) // iPad-sized canvas × 9 ≫ 4.5 Mpx
  assert.equal(controller.settings.pixelRatio, 2.5)
  assert.equal(log.at(-1).cause, 'resize')
  assert.deepEqual(causes(log), [])
})

test('settingsFor: the ladder sheds bloom, then pixels, then particles and nodes', () => {
  const s = [0, 1, 2, 3].map((n) => settingsFor(n, ENV))
  assert.deepEqual(s.map((x) => x.tier), ['high', 'medium', 'low', 'low'])
  assert.deepEqual(s.map((x) => x.bloom), [true, true, false, false])
  assert.deepEqual(s.map((x) => x.particles), [true, true, false, false])
  assert.deepEqual(s.map((x) => x.reducedGraph), [false, false, true, true])
  assert.deepEqual(s.map((x) => x.pixelRatio), [3, 2, 1.25, 1])
  assert.equal(s[0].bloomScale, 0.5, 'half-resolution bloom on a compact (phone) layout')
  assert.equal(settingsFor(0, { ...ENV, compact: false }).bloomScale, 1)
})

test('pixel ratio: min(dpr, 3), capped at 2.5 once the canvas would exceed ~4.5 Mpx', () => {
  assert.equal(highPixelRatio(3, 393 * 740), 3) // 2.6 Mpx
  assert.equal(highPixelRatio(3, 430 * 932), 3) // iPhone Pro Max, full screen: 3.6 Mpx
  assert.equal(highPixelRatio(3, 600 * 900), 2.5) // 4.9 Mpx → capped
  assert.equal(highPixelRatio(3, 1024 * 1366), 2.5)
  assert.equal(highPixelRatio(2, 1024 * 1366), 2)
  assert.equal(highPixelRatio(1, 1920 * 1080), 1)
  assert.equal(highPixelRatio(5, 100 * 100), 3, 'never above 3')
})

test('initialTier: iPhones start high, weak or Save-Data devices start low', () => {
  const base = { dpr: 3, cores: 6, memoryGb: undefined, saveData: false, ios: true }
  assert.equal(initialTier(base), 'high') // iPhone 15 Pro
  assert.equal(initialTier({ ...base, cores: 4 }), 'high') // iOS Safari reporting 4 cores
  assert.equal(initialTier({ ...base, cores: 2 }), 'low') // old iPhone
  assert.equal(initialTier({ ...base, saveData: true }), 'low')
  assert.equal(initialTier({ ...base, ios: false, cores: 8, memoryGb: 2 }), 'low')
  assert.equal(initialTier({ dpr: 2.75, cores: 8, memoryGb: 8, saveData: false, ios: false }), 'high') // Android
  assert.equal(initialTier({ dpr: 1, cores: 4, memoryGb: 8, saveData: false, ios: false }), 'medium')
  assert.equal(initialTier({ dpr: 1, cores: 16, memoryGb: 8, saveData: false, ios: false }), 'high')
})

test('quantile', () => {
  assert.equal(quantile([5], 0.5), 5)
  assert.equal(quantile([1, 2, 3, 4], 0.5), 2.5)
  assert.equal(quantile([10, 1, 5], 0.5), 5)
})
