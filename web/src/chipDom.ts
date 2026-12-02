/**
 * Imperative side of the hover chip (see GraphChip.tsx): text and position are written
 * straight to the DOM from the canvas loop, so hovering never re-renders the graph.
 */
import { chipContent } from './graphShared'
import type { GraphNode } from './types'

export type ChipState = { id: string | null; w: number; h: number }
/** Screen rectangle the chip occupies, so labels can keep clear of it. */
export type ChipRect = { x0: number; x1: number; y0: number; y1: number }

export function newChipState(): ChipState {
  return { id: null, w: 0, h: 0 }
}

export function hideChip(el: HTMLElement | null, state: ChipState): void {
  if (!el || state.id === null) return
  state.id = null
  el.classList.remove('is-on')
}

/**
 * Show the chip for `node` anchored at screen point (sx, sy) with node radius rPx, inside a
 * pane of paneW × paneH. It sits up and to the right of the node (labels sit below), flipping
 * to the left / below when it would leave the pane.
 */
export function showChip(
  el: HTMLElement | null,
  state: ChipState,
  node: GraphNode,
  degree: number,
  shown: number,
  at: { sx: number; sy: number; rPx: number; paneW: number; paneH: number },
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
  const gap = 10
  let x = at.sx + at.rPx + gap
  let y = at.sy - at.rPx - state.h - 2
  if (x + state.w > at.paneW - 8) x = at.sx - at.rPx - gap - state.w
  if (y < 8) y = at.sy + at.rPx + gap + 22
  x = Math.max(8, Math.min(x, at.paneW - state.w - 8))
  y = Math.max(8, Math.min(y, at.paneH - state.h - 8))
  el.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`
  el.classList.add('is-on')
  return { x0: x, x1: x + state.w, y0: y, y1: y + state.h }
}
