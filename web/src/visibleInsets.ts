/**
 * The part of the graph pane that is covered by something (the search bar at the top, the bottom
 * sheet at the bottom), so the graph can centre itself in what is actually visible.
 *
 * It is a tiny observable rather than React state on purpose: while the sheet is dragged the
 * bottom inset changes every frame, and that must reach the 3D scene without re-rendering React.
 *
 *   bottom   px of the pane the sheet covers right now
 *   top      px of the pane taken by the search bar
 *   settled  false while a finger is dragging the sheet; true once it has come to rest. The scene
 *            only re-fits the cluster on a settled change; while dragging it just slides the view.
 */
export type Insets = { top: number; bottom: number; settled: boolean }

export class InsetStore {
  private value: Insets = { top: 0, bottom: 0, settled: true }
  private readonly subs = new Set<(v: Insets) => void>()

  get(): Insets {
    return this.value
  }

  set(patch: Partial<Insets>): void {
    const next = { ...this.value, ...patch }
    if (next.top === this.value.top && next.bottom === this.value.bottom && next.settled === this.value.settled) return
    this.value = next
    for (const fn of this.subs) fn(next)
  }

  subscribe(fn: (v: Insets) => void): () => void {
    this.subs.add(fn)
    return () => {
      this.subs.delete(fn)
    }
  }
}
