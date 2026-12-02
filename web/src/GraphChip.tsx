/**
 * Small tooltip chip beside the hovered/selected node: `<label> · N direct links`.
 *
 * React only renders the empty shell; text and position are written imperatively
 * (see chipDom.ts) so hovering never re-renders the graph.
 */
import type { RefObject } from 'react'
import './graphChip.css'

export function GraphChip({ chipRef }: { chipRef: RefObject<HTMLDivElement | null> }) {
  return (
    <div className="graph-chip" ref={chipRef} aria-hidden="true">
      <span className="graph-chip__title" />
      <span className="graph-chip__count" />
      <span className="graph-chip__note" />
      <span className="graph-chip__probe" />
    </div>
  )
}
