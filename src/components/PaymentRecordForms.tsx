import { useEffect, useRef, useState } from 'react'
import { Search, X } from 'lucide-react'
import { useAuth } from '../lib/auth'
import { db, queryWithRetry } from '../lib/db'
import { friendlyError, money, today } from '../lib/format'
import { Button, DateField, Field, SelectField } from './ui'
import type { BillPaymentHistoryRow } from '../lib/types'

/**
 * The two "record" dialogs of Payment Records (migration 0118): a received
 * payment, which pays the chosen customer's open bills oldest-first through
 * bulk_pay_customer_bills, and a debit note, a customer-level set-off that
 * never touches a bill. Hosted here (not on a page) so the sidebar `+`
 * buttons in the Shell can open them from anywhere, like the reference.
 */

type CustomerOption = { id: string; name: string }
type BillOption = { id: string; bill_number: string; bill_date: string; grand_total: number; remaining_amount: number }

const METHODS = [
  { value: '', label: 'Not recorded' },
  { value: 'cash', label: 'Cash' },
  { value: 'upi', label: 'UPI' },
  { value: 'card', label: 'Card' },
  { value: 'bank_transfer', label: 'Bank transfer' },
  { value: 'cheque', label: 'Cheque' },
  { value: 'other', label: 'Other' },
] as const

type BulkPayResult = {
  amount: number
  bills_affected: number
  fully_paid: number
  partially_paid: number
  advance: number
  advance_balance: number
  allocation: Array<{ bill_id: string; bill_number: string; allocated: number }>
}

function useCustomers(): CustomerOption[] {
  const { organization } = useAuth()
  const [customers, setCustomers] = useState<CustomerOption[]>([])
  useEffect(() => {
    if (!organization) return
    let active = true
    void db.from('customers').select('id,name').eq('organization_id', organization.id).is('deleted_at', null).order('name')
      .then(({ data, error }) => { if (active && !error) setCustomers((data ?? []) as CustomerOption[]) })
    return () => { active = false }
  }, [organization])
  return customers
}

export function ReceivedPaymentDialog({ onClose, onSaved }: { onClose: () => void; onSaved?: () => void }) {
  const customers = useCustomers()
  const ref = useRef<HTMLDialogElement>(null)
  const [customerId, setCustomerId] = useState('')
  const [amount, setAmount] = useState('')
  const [date, setDate] = useState(today())
  const [method, setMethod] = useState('')
  const [notes, setNotes] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<BulkPayResult | null>(null)
  useEffect(() => { ref.current?.showModal(); return () => ref.current?.close() }, [])
  const parsed = Number(amount)
  const canSubmit = Boolean(customerId && date && Number.isFinite(parsed) && parsed > 0 && !busy)

  async function submit() {
    if (!canSubmit) return
    setBusy(true); setError('')
    try {
      const { data, error: rpcError } = await queryWithRetry(() => db.rpc('bulk_pay_customer_bills', {
        target_customer_id: customerId,
        amount: parsed,
        payment_date: date,
        payment_method: method || null,
        notes: notes.trim() || null,
      }))
      if (rpcError) throw rpcError
      setResult(data as unknown as BulkPayResult)
      onSaved?.()
    } catch (cause) {
      setError(friendlyError(cause))
    } finally { setBusy(false) }
  }

  return (
    <dialog ref={ref} className="modal" onClose={onClose} aria-labelledby="received-title">
      <form onSubmit={e => { e.preventDefault(); void submit() }}>
        <div className="modal-header">
          <div><div className="eyebrow">PAYMENT RECORDS</div><h2 id="received-title">Record received payment</h2></div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close">×</button>
        </div>
        {result ? (
          <>
            <p className="success-box">Received {money(result.amount)}.</p>
            <p className="muted">
              {result.bills_affected} bill{result.bills_affected === 1 ? '' : 's'} paid
              {result.fully_paid ? ` (${result.fully_paid} fully paid` : ''}
              {result.partially_paid ? `${result.fully_paid ? ', ' : ' ('}${result.partially_paid} partly paid` : ''}
              {(result.fully_paid || result.partially_paid) ? ')' : ''}.
              {result.advance > 0 && <> {money(result.advance)} held as an advance on the customer.</>}
            </p>
            {result.allocation.length > 0 && (
              <ul className="plain-list">
                {result.allocation.map(a => <li key={a.bill_id}>{a.bill_number} · {money(a.allocated)}</li>)}
              </ul>
            )}
            <div className="modal-actions"><Button type="button" onClick={onClose}>Done</Button></div>
          </>
        ) : (
          <>
            <p className="muted">The amount is applied to this customer's open bills, oldest first. Anything left over is held as an advance.</p>
            <div className="form-grid">
              <DateField label="Date" required value={date} onChange={setDate} />
              <SelectField label="Customer" required value={customerId} onChange={e => setCustomerId(e.target.value)}>
                <option value="">Select a customer…</option>
                {customers.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
              </SelectField>
              <Field label="Amount (₹)" required type="number" min="0.01" step="0.01" autoFocus value={amount} onChange={e => setAmount(e.target.value)} placeholder="0.00" />
              <SelectField label="Payment method" value={method} onChange={e => setMethod(e.target.value)}>
                {METHODS.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
              </SelectField>
              <Field label="Notes / Reference" value={notes} onChange={e => setNotes(e.target.value)} placeholder="Cheque / UTR / UPI ref" />
            </div>
            {error && <p role="alert" className="error-box">{error}</p>}
            <div className="modal-actions">
              <Button variant="secondary" type="button" onClick={onClose}>Cancel</Button>
              <Button type="submit" disabled={!canSubmit}>{busy ? 'Saving…' : 'Record payment'}</Button>
            </div>
          </>
        )}
      </form>
    </dialog>
  )
}

/**
 * Searchable bill picker for the debit dialog. A customer can have hundreds
 * of bills, so the native select (capped, unscannable) is replaced with a
 * debounced server-side search by bill number, scoped to the chosen
 * customer. "No bill / general debit" stays pinned at the top. The list is
 * rendered in-flow (absolute under the input) rather than portaled to the
 * body, because a body portal would sit under the modal <dialog> backdrop.
 * Remount with key={customerId} so a customer change resets the search.
 */
function BillPicker({ organizationId, customerId, value, onChange }: {
  organizationId: string
  customerId: string
  value: BillOption | null
  onChange: (bill: BillOption | null) => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState('')
  const [matches, setMatches] = useState<BillOption[]>([])
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const [highlight, setHighlight] = useState(-1)
  const options: Array<BillOption | null> = [null, ...matches]

  useEffect(() => {
    function close(event: MouseEvent) {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [])

  useEffect(() => {
    if (!open || !customerId) { setMatches([]); setBusy(false); return }
    setBusy(true); setFailure('')
    const timer = window.setTimeout(() => {
      const term = query.trim()
      let search = db.from('bills').select('id,bill_number,bill_date,grand_total,remaining_amount')
        .eq('organization_id', organizationId).eq('customer_id', customerId).is('deleted_at', null)
        .order('bill_date', { ascending: false }).limit(20)
      if (term) search = search.ilike('bill_number', `%${term.replace(/[%_\\]/g, '\\$&')}%`)
      void search.then(({ data, error: qError }) => {
        setBusy(false); setHighlight(-1)
        if (qError) { setMatches([]); setFailure('The bill list could not be loaded.') } else setMatches((data ?? []) as BillOption[])
      })
    }, 220)
    return () => window.clearTimeout(timer)
  }, [open, query, organizationId, customerId])

  function pick(bill: BillOption | null) {
    onChange(bill)
    setOpen(false); setQuery(''); setHighlight(-1)
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (!open) { setOpen(true); return }
      setHighlight(h => Math.min(h + 1, options.length - 1))
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setHighlight(h => Math.max(h - 1, 0))
    } else if (event.key === 'Enter') {
      if (open && highlight >= 0 && highlight < options.length) { event.preventDefault(); pick(options[highlight] ?? null) }
    } else if (event.key === 'Escape') {
      setOpen(false); setHighlight(-1)
    }
  }

  return (
    <div className="field dc-picker bill-picker" ref={ref}>
      <span>Bill number</span>
      {value ? (
        <div className="dc-picker-selected">
          <div>
            <strong>{value.bill_number}</strong>
            <small>{value.bill_date} · owing {money(value.remaining_amount)}</small>
          </div>
          <button type="button" aria-label="Change bill" onClick={() => { onChange(null); setQuery(''); setOpen(true) }}><X size={16} /></button>
        </div>
      ) : (
        <div className="dc-picker-input">
          <Search size={15} aria-hidden />
          <input
            value={query}
            placeholder={customerId ? 'Search bill number, e.g. 0044…' : 'Select a customer first'}
            disabled={!customerId}
            role="combobox"
            aria-label="Bill number"
            aria-expanded={open}
            aria-controls="debit-bill-results"
            aria-activedescendant={open && highlight >= 0 ? `debit-bill-option-${highlight}` : undefined}
            aria-autocomplete="list"
            autoComplete="off"
            onChange={e => { setQuery(e.target.value); setOpen(true); setHighlight(-1) }}
            onFocus={() => setOpen(true)}
            onKeyDown={onKeyDown}
          />
        </div>
      )}
      {open && !value && (
        <ul id="debit-bill-results" className="dc-picker-results" role="listbox" aria-label="Bill number">
          <li>
            <button type="button" role="option" id="debit-bill-option-0" aria-selected={highlight === 0} onMouseEnter={() => setHighlight(0)} onClick={() => pick(null)}>
              <strong>No bill / general debit</strong>
            </button>
          </li>
          {busy && <li className="muted">Searching…</li>}
          {!busy && failure && <li className="error-box">{failure}</li>}
          {!busy && !failure && matches.length === 0 && <li className="muted">{query.trim() ? 'No bill matches that number for this customer.' : 'This customer has no bills yet.'}</li>}
          {matches.map((b, i) => (
            <li key={b.id}>
              <button type="button" role="option" id={`debit-bill-option-${i + 1}`} aria-selected={highlight === i + 1} onMouseEnter={() => setHighlight(i + 1)} onClick={() => pick(b)}>
                <strong>{b.bill_number}</strong>
                <small>{b.bill_date} · owing {money(b.remaining_amount)}</small>
              </button>
            </li>
          ))}
        </ul>
      )}
      <small>Optional — leave unlinked for a general debit.</small>
    </div>
  )
}

export function DebitNoteDialog({ onClose, onSaved, customerId: presetCustomer }: { onClose: () => void; onSaved?: () => void; customerId?: string }) {
  const { organization } = useAuth()
  const customers = useCustomers()
  const ref = useRef<HTMLDialogElement>(null)
  const [customerId, setCustomerId] = useState(presetCustomer ?? '')
  const [bill, setBill] = useState<BillOption | null>(null)
  const [date, setDate] = useState(today())
  const [amount, setAmount] = useState('')
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [done, setDone] = useState(false)
  useEffect(() => { ref.current?.showModal(); return () => ref.current?.close() }, [])

  const parsed = Number(amount)
  // Defense in depth: only the organization admin may record debit amounts.
  // The sidebar/page gates hide the entry points and migration 0119 rejects
  // the RPC for anyone else; this guard covers any other mount site.
  const isAdmin = organization?.role === 'admin'
  const canSubmit = Boolean(isAdmin && customerId && date && Number.isFinite(parsed) && parsed > 0 && reason.trim() && !busy)

  async function submit() {
    if (!canSubmit || !organization) return
    setBusy(true); setError('')
    try {
      const { error: rpcError } = await queryWithRetry(() => db.rpc('create_debit_note', {
        p_org: organization.id,
        p_customer: customerId,
        p_bill_id: bill?.id ?? null,
        p_debit_date: date,
        p_amount: parsed,
        p_reason: reason.trim(),
      }))
      if (rpcError) throw rpcError
      setDone(true)
      onSaved?.()
    } catch (cause) {
      setError(friendlyError(cause))
    } finally { setBusy(false) }
  }

  return (
    <dialog ref={ref} className="modal" onClose={onClose} aria-labelledby="debit-title">
      <form onSubmit={e => { e.preventDefault(); void submit() }}>
        <div className="modal-header">
          <div><div className="eyebrow">PAYMENT RECORDS</div><h2 id="debit-title">Record debit note</h2></div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close">×</button>
        </div>
        {!isAdmin ? (
          <>
            <p className="error-box">Only the organisation admin can record debit notes. Ask the admin to add this debit amount.</p>
            <div className="modal-actions"><Button type="button" onClick={onClose}>Done</Button></div>
          </>
        ) : done ? (
          <>
            <p className="success-box">Debit note recorded. It reduces this customer's net payable everywhere it is shown; no bill amount changes.</p>
            <div className="modal-actions"><Button type="button" onClick={onClose}>Done</Button></div>
          </>
        ) : (
          <>
            <p className="muted">A debit the customer claims (for example damaged or rejected pieces). It lowers what the customer owes in total — the customer's pending amount — without changing any bill.</p>
            <div className="form-grid">
              <SelectField label="Customer" required value={customerId} onChange={e => { setCustomerId(e.target.value); setBill(null) }}>
                <option value="">Select a customer…</option>
                {customers.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
              </SelectField>
              {organization && <BillPicker key={customerId || 'none'} organizationId={organization.id} customerId={customerId} value={bill} onChange={setBill} />}
              <DateField label="Date" required value={date} onChange={setDate} hint="The date the customer requested the debit." />
              <Field label="Amount (₹)" required type="number" min="0.01" step="0.01" autoFocus value={amount} onChange={e => setAmount(e.target.value)} placeholder="0.00" />
              <Field label="Reason" required value={reason} onChange={e => setReason(e.target.value)} placeholder="e.g. 5 damaged pieces" />
            </div>
            {error && <p role="alert" className="error-box">{error}</p>}
            <div className="modal-actions">
              <Button variant="secondary" type="button" onClick={onClose}>Cancel</Button>
              <Button type="submit" disabled={!canSubmit}>{busy ? 'Saving…' : 'Record debit note'}</Button>
            </div>
          </>
        )}
      </form>
    </dialog>
  )
}

// Re-exported so pages need one import for the dialog prop types.
export type { BillPaymentHistoryRow }
