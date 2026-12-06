import { ArrowDown, ArrowUp } from 'lucide-react'

export type SortDir = 'asc' | 'desc'

/**
 * A table header cell that toggles ascending/descending order when clicked.
 *
 * Used for the date columns across the list tables. The arrow reflects the
 * direction currently applied; clicking the header flips it. The cell is
 * marked with aria-sort so screen readers announce the current order.
 */
export function SortableTh({ label, active, direction, onToggle }: {
  label: string
  active: boolean
  direction: SortDir
  onToggle: () => void
}) {
  return (
    <th aria-sort={active ? (direction === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <button
        type="button"
        className={`sortable-th ${active ? 'is-active' : ''}`}
        onClick={onToggle}
        aria-label={`Sort by ${label}`}
      >
        <span>{label}</span>
        {direction === 'asc' ? <ArrowUp size={12} /> : <ArrowDown size={12} />}
      </button>
    </th>
  )
}
