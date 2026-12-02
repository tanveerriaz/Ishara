/** Colour key for the three node kinds. A compact chip row with real dots, shared by the 2D and 3D views. */
const KINDS = [
  { label: 'Words', color: 'var(--word)' },
  { label: 'Roots', color: 'var(--root)' },
  { label: 'Surahs', color: 'var(--surah)' },
] as const

type Props = {
  /** Local view "+ Related" tier: add the key for the dimmer two-hop nodes. */
  related?: boolean
  /** "showing 119 of 320 direct links" (Explore all / capped local view); omitted when nothing is hidden. */
  note?: string | null
}

export function GraphLegend({ related = false, note = null }: Props) {
  return (
    <ul className="legend" aria-label="Node colours">
      {KINDS.map((k) => (
        <li className="legend__chip" key={k.label}>
          <i style={{ background: k.color }} aria-hidden="true" />
          {k.label}
        </li>
      ))}
      {related && (
        <li className="legend__chip">
          <i className="legend-dim" aria-hidden="true" />
          Related · 2 hops
        </li>
      )}
      {note && <li className="legend__chip legend-note">{note}</li>}
    </ul>
  )
}
