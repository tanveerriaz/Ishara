/**
 * Imperative side of the hover chip (see GraphChip.tsx): text and position are written
 * straight to the DOM from the canvas loop, so hovering never re-renders the graph.
 */
import { chipContent } from './graphShared'
import type { GraphNode } from './types'

export type ChipState = {
  id: string | null
  w: number
  h: number
  /** Left/right safe-area insets (px), read from the chip's probe whenever the pane width changes. */
  safeL: number
  safeR: number
  safeFor: number
}
/** Screen rectangle the chip occupies, so labels can keep clear of it. */
export type ChipRect = { x0: number; x1: number; y0: number; y1: number }

export function newChipState(): ChipState {
  return { id: null, w: 0, h: 0, safeL: 0, safeR: 0, safeFor: -1 }
}

export function hideChip(el: HTMLElement | null, state: ChipState): void {
  if (!el || state.id === null) return
  state.id = null
  el.classList.remove('is-on')
}

/**
 * Show the chip for `node` anchored at screen point (sx, sy) with node radius rPx, inside a
 * pane of paneW × paneH. It sits up and to the right of the node (labels sit below), flipping
 * to the left / below when it would leave the pane. `top` / `bottom` are the bands of the pane
 * that something else covers (the phone's search bar and bottom sheet, see visibleInsets.ts):
 * the chip stays out of them, and out of the left/right safe areas of a notched phone.
 */
export function showChip(
  el: HTMLElement | null,
  state: ChipState,
  node: GraphNode,
  degree: number,
  shown: number,
  at: { sx: number; sy: number; rPx: number; paneW: number; paneH: number; top?: number; bottom?: number },
): ChipRect | null {
  if (!el) return null
  const key = `${node.id}|${degree}|${shown}`
  if (state.id !== key) {
    const c = chipContent(node, degree, shown)
    const [title, count, note] = el.children as unknown as HTMLElement[]
    title.textContent = c.title
    count.textContent = c.count
    note.textContent = c.note
    note.hidden = c.note === ''
    state.id = key
    state.w = el.offsetWidth
    state.h = el.offsetHeight
  }
  // Safe-area insets change with the pane (rotation), not per frame: read the probe only then.
  if (state.safeFor !== at.paneW) {
    const probe = el.querySelector<HTMLElement>('.graph-chip__probe')
    const cs = probe ? getComputedStyle(probe) : null
    state.safeL = cs ? Number.parseFloat(cs.paddingLeft) || 0 : 0
    state.safeR = cs ? Number.parseFloat(cs.paddingRight) || 0 : 0
    state.safeFor = at.paneW
  }
  const gap = 10
  const minX = 8 + state.safeL
  const maxX = at.paneW - state.w - 8 - state.safeR
  const minY = 8 + (at.top ?? 0)
  const maxY = at.paneH - state.h - 8 - (at.bottom ?? 0)
  let x = at.sx + at.rPx + gap
  let y = at.sy - at.rPx - state.h - 2
  if (x > maxX) x = at.sx - at.rPx - gap - state.w
  if (y < minY) y = at.sy + at.rPx + gap + 22
  x = Math.max(minX, Math.min(x, Math.max(minX, maxX)))
  y = Math.max(minY, Math.min(y, Math.max(minY, maxY)))
  el.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`
  el.classList.add('is-on')
  return { x0: x, x1: x + state.w, y0: y, y1: y + state.h }
}
