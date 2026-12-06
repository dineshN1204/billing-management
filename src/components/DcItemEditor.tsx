import { useEffect, useRef } from 'react'
import { Plus, Trash2 } from 'lucide-react'
import { Button } from './ui'
import type { Customer, Product } from '../lib/types'
import { DcItemDraft, emptyItem, type DcType, REJECTION_REASONS } from '../lib/dc-types'
import { parseQty } from '../lib/dc-quantities'
import { isExactProductMatch } from '../lib/product-search'

type Party = Pick<Customer, 'id' | 'name' | 'gstin' | 'party_type'>

const UNITS = ['NOS', 'Kg', 'Meter', 'Gram', 'Liter', 'Set', 'Pair']

/**
 * The line editor, shared by all three document types.
 *
 * It takes an optional onProductSearch so the caller controls how products are
 * looked up; the DC module reuses the existing product table rather than
 * inventing a parts master of its own.
 */
export function DcItemEditor({
  items,
  onChange,
  dcType,
  party,
  units = UNITS,
  onProductSearch,
  productMatches,
  onPickProduct,
  onQuickCreate,
  quantityIssue,
  sourceLabels,
}: {
  items: DcItemDraft[]
  onChange: (items: DcItemDraft[]) => void
  dcType: DcType
  party: Party | null
  units?: string[]
  onProductSearch?: (index: number, term: string) => void
  productMatches?: (index: number) => Product[]
  onPickProduct?: (index: number, product: Product) => void
  /** Opens the inline quick-create dialog when the typed part is not in the catalog. */
  onQuickCreate?: (index: number, term: string) => void
  /** Set when the form refuses a line's quantity, so that field can be focused. */
  quantityIssue?: { index: number; seq: number } | null
  /** Describes a linked inward line, keyed by inward item id. */
  sourceLabels?: Record<string, string>
}) {
  function update(index: number, key: keyof DcItemDraft, value: string | number) {
    onChange(items.map((item, i) => (i === index ? { ...item, [key]: value } : item)))
  }

  const isOutwardCustomer = dcType === 'outward_customer'
  // The customer's own challan number is recorded on the line for every
  // document type. On an inward challan it is where the material arrived from;
  // on an outward challan it is the customer's reference the delivery should
  // match — typed here on a direct outward (no inward reference), inherited
  // from the linked line on one that answers an inward, and still editable.
  const showCustomerDc = dcType === 'inward' || dcType === 'outward_customer'

  function sourceLabel(item: DcItemDraft): string | undefined {
    return item.source_inward_item_id ? sourceLabels?.[item.source_inward_item_id] : undefined
  }

  const qtyInputs = useRef<Array<HTMLInputElement | null>>([])

  // The form sets quantityIssue when a line's quantity is not greater than zero.
  // Focusing and scrolling to the field is what tells the operator where the
  // problem is instead of making them hunt for it.
  useEffect(() => {
    if (!quantityIssue) return
    const input = qtyInputs.current[quantityIssue.index]
    if (!input) return
    input.focus()
    input.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [quantityIssue])

  return (
    <div className="dc-item-editor">
      <div className="table-scroll">
        <table className="dc-item-table">
          <thead>
            <tr>
              <th>#</th>
              <th>Part number</th>
              <th>Product</th>
              <th>Drawing</th>
              {showCustomerDc && <th>{isOutwardCustomer ? 'Customer DC' : 'Customer DC no.'}</th>}
              <th>Unit</th>
              <th>Declared Qty</th>
              <th className="num">Qty</th>
              {isOutwardCustomer && <th className="num">Rej Qty</th>}
              {isOutwardCustomer && <th aria-label="Reason">Rej Reason</th>}
              <th aria-label="Remove" />
            </tr>
          </thead>
          <tbody>
            {items.map((item, index) => (
              <tr key={item.key}>
                <td>{index + 1}</td>
                <td className="dc-part-cell">
                  <input
                    value={item.part_number}
                    onChange={e => { update(index, 'part_number', e.target.value); onProductSearch?.(index, e.target.value) }}
                    placeholder="KI-101"
                    aria-label={`Part number line ${index + 1}`}
                  />
                  {onProductSearch && item.part_number.trim().length >= 2 && (
                    <ul className="dc-product-matches">
                      {productMatches?.(index).map(product => (
                        <li key={product.id}>
                          <button type="button" onClick={() => onPickProduct?.(index, product)}>
                            <strong>{product.product_code || product.name}</strong>
                            {product.product_code && <small>{product.name}</small>}
                          </button>
                        </li>
                      ))}
                      {onQuickCreate && !isExactProductMatch(item.part_number, productMatches?.(index) ?? []) && (
                        <li>
                          <button type="button" className="dc-create-option" onClick={() => onQuickCreate(index, item.part_number.trim())}>
                            Create "{item.part_number.trim()}" <small>add to catalog</small>
                          </button>
                        </li>
                      )}
                    </ul>
                  )}
                </td>
                <td>
                  <input
                    value={item.description}
                    onChange={e => update(index, 'description', e.target.value)}
                    placeholder="Product name"
                    aria-label={`Description line ${index + 1}`}
                  />
                </td>
                <td className="dc-drawing-cell">
                  <input value={item.drawing_number} onChange={e => update(index, 'drawing_number', e.target.value)} placeholder="Drawing" aria-label={`Drawing number line ${index + 1}`} />
                </td>
                {/* The customer's own challan number. On an inward challan it
                    is where the material arrived from; on an outward challan it
                    is the reference the delivery matches — typed on a direct
                    outward, inherited from the linked line on one that answers
                    an inward. It is what prints on the outward challan. */}
                {showCustomerDc && (
                  <td className="dc-customerdc-cell">
                    <input
                      value={item.customer_dc_number}
                      onChange={e => update(index, 'customer_dc_number', e.target.value)}
                      placeholder="CUST-4411"
                      aria-label={`Customer DC number line ${index + 1}`}
                    />
                    {isOutwardCustomer && item.source_inward_item_id && sourceLabel(item) && (
                      <small className="muted dc-source-hint">from {sourceLabel(item)}</small>
                    )}
                  </td>
                )}

                <td>
                  <select value={item.unit} onChange={e => update(index, 'unit', e.target.value)} aria-label={`Unit line ${index + 1}`}>
                    {(units.includes(item.unit) ? units : [item.unit, ...units]).map(unit => (
                      <option key={unit} value={unit}>{unit}</option>
                    ))}
                  </select>
                </td>
                <td>
                  <input
                    className={`dc-qty-input${quantityIssue?.index === index ? ' invalid' : ''}`}
                    value={item.declared_qty}
                    onChange={e => update(index, 'declared_qty', e.target.value)}
                    inputMode="decimal"
                    placeholder="0"
                    aria-label={`Declared qty line ${index + 1}`}
                    aria-invalid={quantityIssue?.index === index || undefined}
                    ref={el => { qtyInputs.current[index] = el }}
                  />
                </td>
                {isOutwardCustomer && (
                  <td className="dc-qty-input-cell num">
                    <input
                      className={`dc-qty-input${quantityIssue?.index === index ? ' invalid' : ''}`}
                      value={item.qty ?? ''}
                      onChange={e => update(index, 'qty', e.target.value)}
                      inputMode="decimal"
                      placeholder="0"
                      aria-label={`Qty line ${index + 1}`}
                      aria-invalid={quantityIssue?.index === index || undefined}
                    />
                  </td>
                )}
                {isOutwardCustomer && (
                  <td className="dc-qty-input-cell num">
                    <input
                      className={`dc-qty-input${quantityIssue?.index === index ? ' invalid' : ''}`}
                      value={item.rejected_qty ?? ''}
                      onChange={e => update(index, 'rejected_qty', e.target.value)}
                      inputMode="decimal"
                      placeholder="0"
                      aria-label={`Rejected qty line ${index + 1}`}
                      aria-invalid={quantityIssue?.index === index || undefined}
                    />
                  </td>
                )}
                {isOutwardCustomer && (
                  <td className="dc-reason-cell">
                    <select
                      className="dc-reason-select"
                      value={REJECTION_REASONS.includes(item.rejection_reason)
                        ? item.rejection_reason
                        : item.rejection_reason === 'Other'
                          ? 'Other'
                          : ''}
                      onChange={e => {
                        const val = e.target.value
                        onChange(items.map((item, i) =>
                          i === index
                            ? val === 'Other'
                              ? { ...item, rejection_reason: 'Other' }
                              : { ...item, rejection_reason: val, rejection_reason_other: '' }
                            : item
                        ))
                      }}
                      aria-label={`Rejection reason line ${index + 1}`}>
                      <option value="">—</option>
                      <option value="Other">Other</option>
                      {REJECTION_REASONS.map(reason => (
                        <option key={reason} value={reason}>{reason}</option>
                      ))}
                    </select>
                    {item.rejection_reason === 'Other' && (
                      <input
                        className="dc-reason-other-input"
                        value={item.rejection_reason_other}
                        onChange={e => update(index, 'rejection_reason_other', e.target.value)}
                        placeholder="Specify rejection reason"
                        aria-label={`Custom rejection reason line ${index + 1}`} />
                    )}
                  </td>
                )}
                <td>
                  <Button
                    variant="ghost"
                    aria-label={`Remove line ${index + 1}`}
                    disabled={items.length === 1}
                    onClick={() => onChange(items.filter((_, i) => i !== index))}
                  >
                    <Trash2 size={16} />
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="dc-item-footer">
        <Button variant="secondary" onClick={() => onChange([...items, emptyItem()])}>
          <Plus size={16} /> Add line
        </Button>
        <span className="muted">
          {items.length} line{items.length === 1 ? '' : 's'}
          {' · '}
          {items.reduce((sum, item) => sum + parseQty(item.declared_qty), 0)} total across units
        </span>
      </div>
      {isOutwardCustomer && party && (
        <p className="muted dc-hint">
          Delivery to {party.name}. The eligible balance is checked when you dispatch, not here.
        </p>
      )}
    </div>
  )
}