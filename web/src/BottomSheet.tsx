import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { SHEET_PEEK_MIN_PX, SNAP_ORDER, nextOnTap, snapPoints, stepSnap, type Snap } from './sheetPhysics'
import { useSheetDrag, type SheetHow } from './useSheetDrag'
import type { InsetStore } from './visibleInsets'

type Props = {
  snap: Snap
  /** Nothing to show (no word selected): the sheet slides away. */
  hidden: boolean
  onSnapChange: (snap: Snap, how: SheetHow | 'escape') => void
  /** True from the first moved pixel of a drag until it is released. */
  onDragActive?: (active: boolean) => void
  /** The pane the sheet sits in; receives --sheet-height / --sheet-peek-height. */
  containerRef: RefObject<HTMLElement | null>
  /** Where the sheet reports how much of the graph it covers. */
  insets: InsetStore
  reducedMotion: boolean
  /** The title card: shown at every snap, draggable. Interactive children need `data-sheet-nodrag`. */
  header: ReactNode
  /** The scrollable content. Mark its scroll container with `data-sheet-scroller`. */
  children: ReactNode
}

const LABEL: Record<Snap, string> = { peek: 'peek', half: 'half', full: 'full' }

const debugOn = () => typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('debug') === '1'

/**
 * The details sheet of the stacked (phone / narrow) layout. A fixed-height panel (`full` tall) that is
 * moved with `transform`, so a drag costs no layout and no React render. `useSheetDrag` owns the
 * gestures; this component owns the markup, the geometry and the accessibility.
 *
 * Snap points (see sheetPhysics.ts): peek ≈ 88 px (grip + title card + the home-indicator inset),
 * half ≈ 46 % of the pane, full = pane − 72 px.
 */
export function BottomSheet({ snap, hidden, onSnapChange, onDragActive, containerRef, insets, reducedMotion, header, children }: Props) {
  const sheetRef = useRef<HTMLElement>(null)
  const headRef = useRef<HTMLDivElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const probeRef = useRef<HTMLDivElement>(null)
  const [geo, setGeo] = useState({ pane: 0, peek: SHEET_PEEK_MIN_PX })

  if (debugOn()) {
    const w = window as unknown as { __isharaSheet?: { renders: number; snap: Snap } }
    w.__isharaSheet = { renders: (w.__isharaSheet?.renders ?? 0) + 1, snap }
  }

  // Pane height, head height and the home-indicator inset decide where the snap points are.
  const measure = useCallback(() => {
    const pane = containerRef.current?.clientHeight ?? 0
    const head = headRef.current?.offsetHeight ?? 0
    const probe = probeRef.current
    const safeBottom = probe ? Number.parseFloat(getComputedStyle(probe).paddingBottom) || 0 : 0
    const peek = Math.max(SHEET_PEEK_MIN_PX, Math.ceil(head + safeBottom))
    setGeo((g) => (g.pane === pane && g.peek === peek ? g : { pane, peek }))
  }, [containerRef])

  useLayoutEffect(() => {
    measure()
    const el = containerRef.current
    const ro = new ResizeObserver(measure)
    if (el) ro.observe(el)
    if (headRef.current) ro.observe(headRef.current)
    window.addEventListener('resize', measure)
    window.addEventListener('orientationchange', measure)
    return () => {
      ro.disconnect()
      window.removeEventListener('resize', measure)
      window.removeEventListener('orientationchange', measure)
    }
  }, [containerRef, measure])

  const points = useMemo(() => snapPoints(geo.pane || 600, geo.peek), [geo])

  const onHeight = useCallback(
    (h: number, settled: boolean) => insets.set({ bottom: Math.max(0, h), settled }),
    [insets],
  )

  useSheetDrag({
    sheetRef,
    headRef,
    bodyRef,
    containerRef,
    snap,
    points,
    hidden,
    reducedMotion,
    onSnap: onSnapChange,
    onDragActive,
    onHeight,
  })

  // How far the collapsed sheet rises from the screen edge: the colour legend sits above it.
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    el.style.setProperty('--sheet-peek-height', hidden ? '0px' : `${points.peek}px`)
    return () => {
      el.style.removeProperty('--sheet-peek-height')
      el.style.removeProperty('--sheet-height')
    }
  }, [containerRef, hidden, points.peek])

  // Leaving the stacked layout (or unmounting) frees the graph again.
  useEffect(() => () => insets.set({ bottom: 0, settled: true }), [insets])

  const index = SNAP_ORDER.indexOf(snap)
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    let next: Snap | null = null
    if (e.key === 'ArrowUp' || e.key === 'PageUp') next = stepSnap(snap, 1)
    else if (e.key === 'ArrowDown' || e.key === 'PageDown') next = stepSnap(snap, -1)
    else if (e.key === 'Home') next = 'peek'
    else if (e.key === 'End') next = 'full'
    else if (e.key === 'Enter' || e.key === ' ') next = nextOnTap(snap)
    if (next === null) return
    e.preventDefault()
    if (next !== snap) onSnapChange(next, 'key')
  }

  return (
    <section
      ref={sheetRef}
      className={`bsheet bsheet--${snap}${hidden ? ' bsheet--hidden' : ''}`}
      data-snap={snap}
      aria-label="Details"
      aria-hidden={hidden || undefined}
      inert={hidden || undefined}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && snap !== 'peek') {
          e.stopPropagation()
          onSnapChange('peek', 'escape')
        }
      }}
    >
      <div className="bsheet__probe" ref={probeRef} aria-hidden="true" />
      <div className="bsheet__head" ref={headRef}>
        <button
          type="button"
          className="bsheet__grip"
          role="slider"
          aria-label="Details panel height"
          aria-orientation="vertical"
          aria-valuemin={0}
          aria-valuemax={SNAP_ORDER.length - 1}
          aria-valuenow={index}
          aria-valuetext={LABEL[snap]}
          onKeyDown={onKeyDown}
          // A tap is handled by the head's pointer listener (it also covers the title card);
          // this click only fires for keyboard activation, which onKeyDown already handled.
          onClick={(e) => e.preventDefault()}
        >
          <span aria-hidden="true" />
        </button>
        <div className="bsheet__header">{header}</div>
      </div>
      <div className="bsheet__body" ref={bodyRef} inert={snap === 'peek' || undefined}>
        {children}
      </div>
    </section>
  )
}
