/** Colour key for the three node kinds. A compact chip row with real dots, shared by the 2D and 3D views. */
const KINDS = [
  { label: 'Words', color: 'var(--word)' },
  { label: 'Roots', color: 'var(--root)' },
  { label: 'Surahs', color: 'var(--surah)' },
] as const

export function GraphLegend() {
  return (
    <ul className="legend" aria-label="Node colours">
      {KINDS.map((k) => (
        <li className="legend__chip" key={k.label}>
          <i style={{ background: k.color }} aria-hidden="true" />
          {k.label}
        </li>
      ))}
    </ul>
  )
}
