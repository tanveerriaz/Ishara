/**
 * Drag, flick and scroll arbitration for the bottom sheet. No React state changes while a finger
 * moves: the sheet is moved by writing `transform` straight to its element once per animation
 * frame, and React hears about it only when the sheet comes to rest on a snap (`onSnap`).
 *
 * Two surfaces drive it:
 *
 *   head   the grip and the title card. Pointer events, `touch-action: none`: any drag moves the
 *          sheet, a tap cycles the snap.
 *   body   the note itself. Touch events, because they alone let us decide per gesture whether
 *          the browser may scroll (preventDefault on the first move) or the sheet takes the
 *          drag. Arbitration after an 8 px direction lock:
 *            · up, sheet not at full  → the sheet grows first; once it is full, what is left of
 *              the same drag scrolls the note (with a little momentum on release)
 *            · up, sheet at full      → the note scrolls natively
 *            · down, note at the top  → the sheet shrinks
 *            · down, note scrolled    → the note scrolls natively
 *          The mouse wheel always scrolls the note natively.
 *
 * Release: the velocity of the last ~100 ms is projected 220 ms ahead and the nearest snap wins;
 * a flick never lands short of the next snap in its direction (see sheetPhysics.ts). The settle
 * is a CSS transform transition (compositor-driven, so it stays smooth while the 3D scene
 * renders), cubic-bezier(.2,.8,.2,1), 280–360 ms; `prefers-reduced-motion` snaps instantly.
 */
import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import {
  nearestSnap,
  nextOnTap,
  releaseVelocity,
  resolveSnap,
  rubberBand,
  type HeightSample,
  type Snap,
  type SnapPoints,
} from './sheetPhysics'

/** Visible height of a hidden sheet: below zero, so its shadow is off-screen as well. */
export const SHEET_HIDDEN_PX = -36
const DIRECTION_LOCK_PX = 8
const HEAD_TAP_SLOP_PX = 6
/** The most travel the first move of a drag may add at once (the slop the browser held back). */
const MAX_CATCH_UP_PX = 32
const EASE = 'cubic-bezier(.2,.8,.2,1)'

export type SheetHow = 'drag' | 'tap' | 'key'

export type SheetDragOptions = {
  sheetRef: RefObject<HTMLElement | null>
  headRef: RefObject<HTMLElement | null>
  bodyRef: RefObject<HTMLElement | null>
  /** The pane the sheet lives in: gets `--sheet-height` while the sheet moves. */
  containerRef: RefObject<HTMLElement | null>
  snap: Snap
  points: SnapPoints
  hidden: boolean
  reducedMotion: boolean
  onSnap: (snap: Snap, how: SheetHow) => void
  onDragActive?: (active: boolean) => void
  /** Visible height, every frame while dragging (`settled` false) and once at rest (`settled` true). */
  onHeight?: (h: number, settled: boolean) => void
}

type TouchGesture = {
  y0: number
  x0: number
  mode: 'pending' | 'sheet' | 'native'
  yLock: number
  h0: number
  s0: number
  scroller: HTMLElement
}

const now = () => performance.now()
/** Event time on the `performance.now()` clock; falls back to now() for synthetic events that report 0 or an epoch. */
const stamp = (e: Event) => (e.timeStamp > 0 && e.timeStamp < 1e11 ? e.timeStamp : now())
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

export function useSheetDrag(o: SheetDragOptions): void {
  const opts = useRef(o)
  opts.current = o

  // Mutable drag state, never React state.
  const st = useRef({
    h: SHEET_HIDDEN_PX, // current visible height, px
    pending: SHEET_HIDDEN_PX,
    raf: 0,
    dragging: false,
    samples: [] as HeightSample[],
    settleTimer: 0,
    momentum: 0,
    mounted: false,
    /** A settle transition is (probably) still running. */
    animating: false,
    /** A touch interrupted a settle: resume it if the touch turns out not to be a drag. */
    frozen: false,
    ptr: null as null | { id: number; y0: number; h0: number; moved: boolean },
    touch: null as null | TouchGesture,
  })

  // ── writing the pose ──────────────────────────────────────────────

  const writeNow = (h: number, settled: boolean) => {
    const { sheetRef, containerRef, points, onHeight } = opts.current
    const sheet = sheetRef.current
    if (!sheet) return
    sheet.style.transform = `translate3d(0, ${points.full - h}px, 0)`
    containerRef.current?.style.setProperty('--sheet-height', `${Math.max(0, Math.round(h * 10) / 10)}px`)
    onHeight?.(h, settled)
  }

  const flush = () => {
    st.current.raf = 0
    writeNow(st.current.pending, false)
  }

  const schedule = (h: number) => {
    st.current.h = h
    st.current.pending = h
    if (!st.current.raf) st.current.raf = requestAnimationFrame(flush)
  }

  const cancelFrame = () => {
    if (st.current.raf) cancelAnimationFrame(st.current.raf)
    st.current.raf = 0
  }

  /** Stop a running settle where it is, so a new touch can take over from the true position. */
  const freeze = () => {
    const { sheetRef, points } = opts.current
    const sheet = sheetRef.current
    if (!sheet) return
    cancelFrame()
    if (!st.current.animating) return // already at rest: nothing to catch
    window.clearTimeout(st.current.settleTimer)
    st.current.animating = false
    st.current.frozen = true
    const t = getComputedStyle(sheet).transform
    let ty: number | null = null
    if (t && t !== 'none') {
      try {
        ty = new DOMMatrixReadOnly(t).m42
      } catch {
        ty = null
      }
    }
    sheet.style.transition = 'none'
    st.current.h = ty === null ? st.current.h : points.full - ty
    writeNow(st.current.h, false)
  }

  /** Move to `h`: eased unless `animate` is false or the reader prefers reduced motion. */
  const settleTo = (h: number, animate: boolean, v = 0) => {
    const { sheetRef, reducedMotion, points } = opts.current
    const sheet = sheetRef.current
    if (!sheet) return
    cancelFrame()
    window.clearTimeout(st.current.settleTimer)
    st.current.h = h
    st.current.pending = h
    st.current.frozen = false
    if (animate && !reducedMotion) {
      const ms = Math.round(clamp(360 - Math.abs(v) / 12, 280, 360))
      sheet.style.transition = `transform ${ms}ms ${EASE}`
      st.current.animating = true
      st.current.settleTimer = window.setTimeout(() => {
        sheet.style.transition = ''
        st.current.animating = false
      }, ms + 60)
    } else {
      sheet.style.transition = 'none'
      st.current.animating = false
    }
    // What the scroller must keep clear at the bottom so its end can be scrolled into view.
    sheet.style.setProperty('--sheet-hidden', `${Math.max(0, Math.round(points.full - h))}px`)
    writeNow(h, true)
  }

  const targetHeight = () => {
    const { hidden, points, snap } = opts.current
    return hidden ? SHEET_HIDDEN_PX : points[snap]
  }

  // ── following the props (snap changed by the app, pane resized) ──────────

  const lastSnap = useRef(o.snap)
  const lastHidden = useRef(o.hidden)

  useLayoutEffect(() => {
    const sheet = o.sheetRef.current
    if (!sheet) return
    sheet.style.height = `${o.points.full}px`
    const s = st.current
    if (s.dragging) return
    if (!s.mounted) {
      // First paint: start off-screen and slide in.
      s.mounted = true
      sheet.style.transition = 'none'
      writeNow(SHEET_HIDDEN_PX, true)
      void sheet.offsetHeight // commit the starting pose
      settleTo(targetHeight(), !o.hidden)
      return
    }
    // Same snap, new geometry (rotation, resize): follow without animating.
    const animate = lastSnap.current !== o.snap || lastHidden.current !== o.hidden
    settleTo(targetHeight(), animate)
    lastSnap.current = o.snap
    lastHidden.current = o.hidden
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [o.snap, o.hidden, o.points.peek, o.points.half, o.points.full])

  // ── gestures ──────────────────────────────────────────────────────

  useEffect(() => {
    const head = o.headRef.current
    const body = o.bodyRef.current
    if (!head || !body) return
    const s = st.current

    const beginDrag = () => {
      cancelAnimationFrame(s.momentum)
      freeze()
      s.dragging = true
      s.samples = []
      opts.current.onDragActive?.(true)
    }

    const dragTo = (raw: number, t: number) => {
      const { points } = opts.current
      s.samples.push({ t, h: raw })
      if (s.samples.length > 24) s.samples.shift()
      schedule(rubberBand(raw, points.peek, points.full))
    }

    const endDrag = (releasedAt: number, cancelled = false) => {
      if (!s.dragging) return
      s.dragging = false
      const { points } = opts.current
      const v = cancelled ? 0 : releaseVelocity(s.samples, releasedAt)
      const next = cancelled ? nearestSnap(s.h, points) : resolveSnap(clamp(s.h, points.peek, points.full), v, points)
      cancelFrame()
      settleTo(points[next], true, v)
      lastSnap.current = next
      opts.current.onDragActive?.(false)
      opts.current.onSnap(next, 'drag')
    }

    /** A touch caught the sheet mid-settle but did not drag it: let it finish. */
    const resumeIfFrozen = () => {
      if (s.frozen && !s.dragging) settleTo(targetHeight(), true)
    }

    // ── head: pointer events ──
    const onHeadDown = (e: PointerEvent) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return
      if ((e.target as Element | null)?.closest('[data-sheet-nodrag]')) return
      freeze()
      s.ptr = { id: e.pointerId, y0: e.clientY, h0: s.h, moved: false }
      try {
        head.setPointerCapture(e.pointerId)
      } catch {
        /* synthetic pointer: events still arrive */
      }
    }
    const onHeadMove = (e: PointerEvent) => {
      const p = s.ptr
      if (!p || p.id !== e.pointerId) return
      if (!p.moved) {
        if (Math.abs(p.y0 - e.clientY) < HEAD_TAP_SLOP_PX) return
        p.moved = true
        beginDrag()
        p.h0 = s.h + Math.max(-MAX_CATCH_UP_PX, Math.min(MAX_CATCH_UP_PX, p.y0 - e.clientY)) // take the slop's travel too
        p.y0 = e.clientY
      }
      dragTo(p.h0 + (p.y0 - e.clientY), stamp(e))
    }
    const onHeadUp = (e: PointerEvent) => {
      const p = s.ptr
      if (!p || p.id !== e.pointerId) return
      s.ptr = null
      try {
        head.releasePointerCapture(e.pointerId)
      } catch {
        /* already released */
      }
      if (p.moved) endDrag(stamp(e), e.type === 'pointercancel')
      else if (e.type !== 'pointerup') resumeIfFrozen()
      else {
        const { snap, onSnap } = opts.current
        const next = nextOnTap(snap)
        lastSnap.current = next
        onSnap(next, 'tap')
      }
    }

    // ── body: touch events ──
    const scrollerOf = () => (body.querySelector('[data-sheet-scroller]') as HTMLElement | null) ?? body

    const onTouchStart = (e: TouchEvent) => {
      cancelAnimationFrame(s.momentum)
      if (e.touches.length !== 1) {
        s.touch = null
        return
      }
      const t = e.touches[0]
      freeze()
      s.touch = { y0: t.clientY, x0: t.clientX, mode: 'pending', yLock: t.clientY, h0: s.h, s0: 0, scroller: scrollerOf() }
    }

    const onTouchMove = (e: TouchEvent) => {
      const g = s.touch
      if (!g || e.touches.length !== 1) return
      const t = e.touches[0]
      if (g.mode === 'pending') {
        const dx = t.clientX - g.x0
        const dy = t.clientY - g.y0
        if (Math.hypot(dx, dy) < DIRECTION_LOCK_PX) return
        if (Math.abs(dx) > Math.abs(dy)) {
          g.mode = 'native'
          return
        }
        const { points } = opts.current
        const atFull = s.h >= points.full - 1
        const up = dy < 0
        g.mode = up ? (atFull ? 'native' : 'sheet') : g.scroller.scrollTop <= 0.5 ? 'sheet' : 'native'
        if (g.mode === 'native') return
        // The finger has already travelled the lock distance, and browsers hold the first touchmoves back
        // until it leaves their slop region (15 to 30 px in Chrome). Take all of that travel (capped) into
        // the first move, as native sheets do, so the sheet never trails the finger by the slop.
        const catchUp = Math.max(-MAX_CATCH_UP_PX, Math.min(MAX_CATCH_UP_PX, g.y0 - t.clientY))
        g.yLock = t.clientY
        g.h0 = s.h + catchUp
        g.s0 = g.scroller.scrollTop
        beginDrag()
      }
      if (g.mode !== 'sheet') return
      if (e.cancelable) e.preventDefault()
      const { points } = opts.current
      const total = g.h0 + (g.yLock - t.clientY)
      if (total > points.full) {
        // Full: whatever is left of the drag scrolls the note.
        g.scroller.scrollTop = g.s0 + (total - points.full)
      } else if (g.scroller.scrollTop !== g.s0) {
        g.scroller.scrollTop = g.s0
      }
      dragTo(total, stamp(e))
    }

    const onTouchEnd = (e: TouchEvent) => {
      const g = s.touch
      if (e.touches.length > 0) return
      s.touch = null
      if (!g || g.mode !== 'sheet' || !s.dragging) {
        resumeIfFrozen()
        return
      }
      const { points } = opts.current
      const last = s.samples[s.samples.length - 1]
      const raw = last ? last.h : s.h
      if (raw > points.full + 0.5) {
        // Ended inside the scrolling part of the drag: keep the note moving with its release speed.
        const v = releaseVelocity(s.samples, stamp(e))
        s.dragging = false
        cancelFrame()
        settleTo(points.full, false)
        opts.current.onDragActive?.(false)
        opts.current.onSnap('full', 'drag')
        lastSnap.current = 'full'
        glide(g.scroller, v)
      } else {
        endDrag(stamp(e), e.type === 'touchcancel')
      }
    }

    /** A little inertia for the note after the sheet handed the drag over to scrolling. */
    const glide = (scroller: HTMLElement, v: number) => {
      let vel = v // px/s, + = scrollTop increasing
      if (Math.abs(vel) < 80) return
      let last = now()
      const tick = () => {
        const t = now()
        const dt = Math.min(0.05, (t - last) / 1000)
        last = t
        const before = scroller.scrollTop
        scroller.scrollTop = before + vel * dt
        vel *= Math.pow(0.95, dt * 60)
        if (Math.abs(vel) < 30 || scroller.scrollTop === before) return
        s.momentum = requestAnimationFrame(tick)
      }
      s.momentum = requestAnimationFrame(tick)
    }

    head.addEventListener('pointerdown', onHeadDown)
    head.addEventListener('pointermove', onHeadMove)
    head.addEventListener('pointerup', onHeadUp)
    head.addEventListener('pointercancel', onHeadUp)
    head.addEventListener('lostpointercapture', onHeadUp as EventListener)
    body.addEventListener('touchstart', onTouchStart, { passive: true })
    body.addEventListener('touchmove', onTouchMove, { passive: false })
    body.addEventListener('touchend', onTouchEnd, { passive: true })
    body.addEventListener('touchcancel', onTouchEnd, { passive: true })
    return () => {
      head.removeEventListener('pointerdown', onHeadDown)
      head.removeEventListener('pointermove', onHeadMove)
      head.removeEventListener('pointerup', onHeadUp)
      head.removeEventListener('pointercancel', onHeadUp)
      head.removeEventListener('lostpointercapture', onHeadUp as EventListener)
      body.removeEventListener('touchstart', onTouchStart)
      body.removeEventListener('touchmove', onTouchMove)
      body.removeEventListener('touchend', onTouchEnd)
      body.removeEventListener('touchcancel', onTouchEnd)
      cancelFrame()
      cancelAnimationFrame(s.momentum)
      window.clearTimeout(s.settleTimer)
    }
    // Handlers read everything live through `opts`; they are bound once per element.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [o.headRef, o.bodyRef])
}
