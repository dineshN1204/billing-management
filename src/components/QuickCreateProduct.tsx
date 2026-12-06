import { useEffect, useRef, useState } from 'react'
import { Button, Field, TextArea } from './ui'
import { db } from '../lib/db'
import { friendlyError } from '../lib/format'
import { escapeLike } from '../lib/product-search'
import { productDefaults, productSchema, type ProductValues } from '../pages/Products'
import type { Product } from '../lib/types'

/**
 * The inline "Create this" dialog used by the bill form and the DC (inward /
 * outward) form when a typed name or part number is not in the product catalog.
 *
 * It validates and inserts exactly like the full New Product form (same zod
 * schema), so a product created here behaves identically to one created there.
 * The typed text pre-fills both the name and the product code; both are
 * editable before saving. On success the caller receives the created product
 * and selects it into the line being edited.
 */
export function QuickCreateProduct({ initialName, initialCode, organizationId, onClose, onCreated }: {
  initialName: string
  initialCode: string
  organizationId: string
  onClose: () => void
  onCreated: (product: Product) => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const [values, setValues] = useState<ProductValues>({ ...productDefaults, name: initialName, product_code: initialCode })
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => { ref.current?.showModal(); return () => ref.current?.close() }, [])
  function update(key: keyof ProductValues, value: string | number) { setValues(old => ({ ...old, [key]: value })); setError('') }
  async function submit(event: React.FormEvent) {
    event.preventDefault(); if (busy) return
    const parsed = productSchema.safeParse(values)
    if (!parsed.success) { setError(parsed.error.issues[0]?.message ?? 'Check the product details.'); return }
    setBusy(true); setError('')
    const name = parsed.data.name.trim()
    const code = parsed.data.product_code.trim()
    try {
      // Product names may repeat (e.g. several "bolt" products, one per size,
      // each carrying its own product code). Only the product code must be
      // unique, so a name match alone is not a reason to refuse creation.
      let existing: { id: string; product_code: string | null }[] | null = null
      if (code) {
        const result = await db.from('products').select('id,product_code').eq('organization_id', organizationId).is('deleted_at', null).ilike('product_code', escapeLike(code)).limit(1)
        existing = result.data
      }
      if (existing?.[0]) { setError(`Product code "${existing[0].product_code}" already exists in the catalog. Use a different product code.`); return }
      const record = { ...parsed.data, name, unit: parsed.data.unit.trim(), product_code: code || null, hsn_code: parsed.data.hsn_code || null, description: parsed.data.description || null }
      const result = await db.from('products').insert({ ...record, organization_id: organizationId }).select().single()
      if (result.error) { setError(friendlyError(result.error)); return }
      onCreated(result.data as Product)
    } catch (cause) {
      setError(friendlyError(cause))
    } finally {
      setBusy(false)
    }
  }
  return <dialog ref={ref} className="modal" onClose={onClose} aria-labelledby="quick-create-product-title"><form onSubmit={submit}><div className="modal-header"><div><div className="eyebrow">NEW PRODUCT</div><h2 id="quick-create-product-title">Add to catalog</h2></div><button type="button" className="icon-button" onClick={onClose} aria-label="Close">×</button></div><div className="form-grid"><Field label="Product name" required autoFocus maxLength={200} value={values.name} onChange={e => update('name', e.target.value)} /><Field label="Product code" maxLength={64} value={values.product_code} onChange={e => update('product_code', e.target.value)} /><Field label="HSN code" maxLength={8} value={values.hsn_code} onChange={e => update('hsn_code', e.target.value)} /><Field label="Unit" required maxLength={32} value={values.unit} onChange={e => update('unit', e.target.value)} /><Field label="Default rate (₹)" type="number" min="0" step="0.0001" value={values.default_rate} onChange={e => update('default_rate', e.target.value)} /><Field label="GST rate (%)" type="number" min="0" max="100" step="0.01" value={values.gst_rate} onChange={e => update('gst_rate', e.target.value)} /><div className="full-width"><TextArea label="Description" rows={2} value={values.description} onChange={e => update('description', e.target.value)} /></div></div>{error && <p role="alert" className="error-box">{error}</p>}<div className="modal-actions"><Button type="button" variant="secondary" onClick={onClose}>Cancel</Button><Button disabled={busy} type="submit">{busy ? 'Saving...' : 'Create product'}</Button></div></form></dialog>
}
