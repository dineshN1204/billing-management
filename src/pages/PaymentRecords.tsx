import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { Download, Plus } from 'lucide-react'
import { useAuth } from '../lib/auth'
import { exportCsv } from '../lib/csv'
import { db, queryWithRetry } from '../lib/db'
import { settle } from '../lib/async'
import { displayDate, friendlyError, money, today } from '../lib/format'
import { Button, Card, DateField, EmptyState, Loading, PageTitle, Pagination } from '../components/ui'
import { DebitNoteDialog, ReceivedPaymentDialog } from '../components/PaymentRecordForms'
import type { DebitNote, PaymentReceipt } from '../lib/types'

/**
 * Payment Records (migration 0118): the organisation-wide view of money in
 * both directions. "Received" is the payment ledger (payment_receipts +
 * bill_payments), with the slices of one bulk payment grouped into one row.
 * "Debit" is the debit-note record — a customer-level set-off that never
 * changes a bill.
 */

const size = 20

/** Auditor export for the Received tab: the filtered, grouped rows exactly as
 * listed, with plain two-decimal amounts (no ₹ or grouping commas) so the
 * file sums cleanly in a spreadsheet. */
function exportReceived(rows: ReceivedRow[]) {
  exportCsv(`payment-records-received-${today()}.csv`, ['Date', 'Customer', 'Amount (₹)', 'Payment method', 'Notes / Reference', 'Bills'], rows.map(r => [
    r.date,
    r.customerName,
    r.amount.toFixed(2),
    r.method ? r.method.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase()) : '',
    `${r.reference ?? ''}${r.backfilled ? ' (opening balance)' : ''}`,
    r.billCount,
  ]))
}

/** Auditor export for the Debit tab: the filtered debit notes in view,
 * including voided ones when "Show voided" is on, marked by Status. */
function exportDebits(notes: DebitNote[]) {
  exportCsv(`payment-records-debit-${today()}.csv`, ['Date', 'Customer', 'Bill number', 'Amount (₹)', 'Reason', 'Status'], notes.map(n => [
    n.debit_date,
    n.customer_name,
    n.bill_number ?? '',
    Number(n.amount).toFixed(2),
    n.reason,
    n.voided ? 'Voided' : 'Active',
  ]))
}

type ReceivedRow = {
  key: string
  id: string
  date: string
  customerId: string
  customerName: string
  amount: number
  method: PaymentReceipt['payment_method']
  reference: string | null
  source: PaymentReceipt['source']
  backfilled: boolean
  billCount: number
  billIds: string[]
}

function GroupedReceived({ rows, page, setPage }: { rows: ReceivedRow[]; page: number; setPage: (p: number) => void }) {
  const total = rows.reduce((sum, r) => sum + r.amount, 0)
  const current = Math.min(Math.max(1, page), Math.max(1, Math.ceil(rows.length / size)))
  const pageRows = rows.slice((current - 1) * size, current * size)
  if (rows.length === 0) return <EmptyState title="No payments received" description="Payments recorded against bills, and bulk payments from a customer profile, appear here." />
  return (
    <>
      <div className="outstanding-summary">
        <div><span>Payments in view</span><strong>{rows.length}</strong></div>
        <div><span>Received in view</span><strong>{money(total)}</strong></div>
      </div>
      <div className="table-scroll">
        <table>
          <thead>
            <tr><th>Date</th><th>Customer</th><th className="num">Amount</th><th>Payment method</th><th>Notes / Reference</th></tr>
          </thead>
          <tbody>
            {pageRows.map(r => (
              <tr key={r.key}>
                <td>{displayDate(r.date)}</td>
                <td><Link to={`/customers/${r.customerId}`}>{r.customerName}</Link></td>
                <td className="num stat-paid">{money(r.amount)}{r.billCount > 1 && <span className="muted"> ({r.billCount} bills)</span>}</td>
                <td>{r.method ? r.method.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase()) : '—'}</td>
                <td>{r.reference || '—'}{r.backfilled && <span className="muted"> (opening balance)</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length > size && <Pagination page={current} count={rows.length} size={size} onChange={setPage} />}
    </>
  )
}

export function ReceivedPayments() {
  const { organization } = useAuth()
  const [rows, setRows] = useState<ReceivedRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [page, setPage] = useState(1)
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [recordOpen, setRecordOpen] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!organization) return
    let active = true
    setLoading(true)
    let receipts = db.from('payment_receipts')
      .select('*')
      .eq('organization_id', organization.id)
      .order('payment_date', { ascending: false })
    if (from) receipts = receipts.gte('payment_date', from)
    if (to) receipts = receipts.lte('payment_date', to)
    void settle(async () => {
      const r = await receipts
      if (r.error) return r
      const allocs = await db.from('bill_payments')
        .select('receipt_id, amount, voided_at')
        .eq('organization_id', organization.id)
        .is('voided_at', null)
      if (allocs.error) return allocs
      const customers = await db.from('customers')
        .select('id,name')
        .eq('organization_id', organization.id)
        .is('deleted_at', null)
      if (customers.error) return customers
      const liveByReceipt = new Map<string, number>()
      for (const a of (allocs.data ?? []) as Array<{ receipt_id: string; amount: number }>) {
        liveByReceipt.set(a.receipt_id, (liveByReceipt.get(a.receipt_id) ?? 0) + Number(a.amount))
      }
      const nameById = new Map(((customers.data ?? []) as Array<{ id: string; name: string }>).map(c => [c.id, c.name]))
      const grouped = new Map<string, ReceivedRow>()
      for (const receipt of (r.data ?? []) as PaymentReceipt[]) {
        const live = liveByReceipt.get(receipt.id)
        if (!live) continue // every allocation of this receipt was voided
        const key = receipt.source === 'bulk' && receipt.group_id ? receipt.group_id : receipt.id
        const existing = grouped.get(key)
        if (existing) {
          existing.amount += live
          existing.billCount += 1
          existing.billIds.push(receipt.bill_id)
          if (!existing.reference && receipt.reference) existing.reference = receipt.reference
        } else {
          grouped.set(key, {
            key,
            id: receipt.id,
            date: receipt.payment_date,
            customerId: receipt.customer_id,
            customerName: nameById.get(receipt.customer_id) ?? 'Unknown customer',
            amount: live,
            method: receipt.payment_method,
            reference: receipt.reference,
            source: receipt.source,
            backfilled: receipt.backfilled,
            billCount: 1,
            billIds: [receipt.bill_id],
          })
        }
      }
      return { data: [...grouped.values()], error: null }
    }).then(result => {
      if (!active) return
      if (!result.ok) { setError(friendlyError(result.error)); setLoading(false); return }
      if (result.value.error) { setError(friendlyError(result.value.error)); setLoading(false); return }
      setRows(result.value.data as ReceivedRow[])
      setError('')
      setLoading(false)
    })
    return () => { active = false }
  }, [organization, from, to, attempt])

  const canRecord = organization?.role !== 'viewer'
  return (
    <>
      <PageTitle eyebrow="PAYMENT RECORDS" title="Received" description="Payments received from customers, bill by bill and in bulk. Amounts are the live ledger totals; voided payments leave the list."
        action={<div className="inline-actions"><Button variant="secondary" disabled={loading || rows.length === 0} onClick={() => exportReceived(rows)}><Download size={16} /> Export CSV</Button>{canRecord && <Button onClick={() => setRecordOpen(true)}><Plus size={16} /> Record payment</Button>}</div>} />
      <Card className="report-filter">
        <DateField label="From" value={from} onChange={v => { setFrom(v); setPage(1) }} />
        <DateField label="To" value={to} onChange={v => { setTo(v); setPage(1) }} />
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="button button-secondary" onClick={() => { setFrom(`${new Date().getFullYear()}-04-01`); setTo(today()); setPage(1) }}>Current FY</button>
          <button className="button button-secondary" onClick={() => { setFrom(''); setTo(''); setPage(1) }}>Clear filters</button>
        </div>
      </Card>
      <Card>
        {error && <p role="alert" className="error-box">{error}<Button variant="secondary" onClick={() => setAttempt(n => n + 1)}>Retry</Button></p>}
        {loading ? <Loading label="Loading payments received..." /> : <GroupedReceived rows={rows} page={page} setPage={setPage} />}
      </Card>
      {recordOpen && <ReceivedPaymentDialog onClose={() => setRecordOpen(false)} onSaved={() => setAttempt(n => n + 1)} />}
    </>
  )
}

export function DebitRecords() {
  const { organization } = useAuth()
  const [notes, setNotes] = useState<DebitNote[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [page, setPage] = useState(1)
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [showVoided, setShowVoided] = useState(false)
  const [recordOpen, setRecordOpen] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [voiding, setVoiding] = useState<string | null>(null)

  useEffect(() => {
    if (!organization) return
    let active = true
    setLoading(true)
    void settle(() => queryWithRetry(() => db.rpc('list_debit_notes', { p_org: organization.id, p_customer: null }))).then(result => {
      if (!active) return
      if (!result.ok) { setError(friendlyError(result.error)); setLoading(false); return }
      if (result.value.error) { setError(friendlyError(result.value.error)); setLoading(false); return }
      setNotes((result.value.data ?? []) as DebitNote[])
      setError('')
      setLoading(false)
    })
    return () => { active = false }
  }, [organization, attempt])

  const visible = useMemo(() => notes.filter(n =>
    (showVoided || !n.voided)
    && (!from || n.debit_date >= from)
    && (!to || n.debit_date <= to),
  ), [notes, showVoided, from, to])
  const total = visible.filter(n => !n.voided).reduce((sum, n) => sum + Number(n.amount), 0)
  const current = Math.min(Math.max(1, page), Math.max(1, Math.ceil(visible.length / size)))
  const pageRows = visible.slice((current - 1) * size, current * size)
  // Only the organization admin may add or void debit amounts; staff and
  // viewers can read the list. The RPCs enforce the same rule (0119).
  const canRecord = organization?.role === 'admin'

  async function voidNote(note: DebitNote) {
    if (!organization || voiding) return
    if (!window.confirm(`Void the debit note of ${money(note.amount)} (${note.reason})? The amount will no longer reduce this customer's net payable.`)) return
    setVoiding(note.id); setError('')
    try {
      const { error: rpcError } = await queryWithRetry(() => db.rpc('void_debit_note', {
        p_org: organization.id,
        p_debit_note_id: note.id,
        p_reason: 'Voided from Payment Records',
      }))
      if (rpcError) throw rpcError
      setAttempt(n => n + 1)
    } catch (cause) {
      setError(friendlyError(cause))
    } finally { setVoiding(null) }
  }

  return (
    <>
      <PageTitle eyebrow="PAYMENT RECORDS" title="Debit" description="Debit notes files by customers. Each one reduces that customer's net payable — never a bill's amount."
        action={<div className="inline-actions"><Button variant="secondary" disabled={loading || visible.length === 0} onClick={() => exportDebits(visible)}><Download size={16} /> Export CSV</Button>{canRecord && <Button onClick={() => setRecordOpen(true)}><Plus size={16} /> Record debit note</Button>}</div>} />
      <Card className="report-filter">
        <DateField label="From" value={from} onChange={v => { setFrom(v); setPage(1) }} />
        <DateField label="To" value={to} onChange={v => { setTo(v); setPage(1) }} />
        <label className="inline-control"><input type="checkbox" checked={showVoided} onChange={e => { setShowVoided(e.target.checked); setPage(1) }} /> Show voided</label>
      </Card>
      <Card>
        {error && <p role="alert" className="error-box">{error}<Button variant="secondary" onClick={() => setAttempt(n => n + 1)}>Retry</Button></p>}
        {loading ? <Loading label="Loading debit notes..." /> : visible.length === 0 ? (
          <EmptyState title="No debit notes" description="Debit notes recorded here appear with the date the customer requested them, the bill they relate to, and the reason." />
        ) : (
          <>
            <div className="outstanding-summary">
              <div><span>Debit notes in view</span><strong>{visible.length}</strong></div>
              <div><span>Active debits in view</span><strong>{money(total)}</strong></div>
            </div>
            <div className="table-scroll">
              <table>
                <thead>
                  <tr><th>Date</th><th>Customer</th><th>Bill number</th><th className="num">Amount</th><th>Reason</th>{canRecord && <th></th>}</tr>
                </thead>
                <tbody>
                  {pageRows.map(n => (
                    <tr key={n.id} className={n.voided ? 'muted' : ''}>
                      <td>{displayDate(n.debit_date)}</td>
                      <td><Link to={`/customers/${n.customer_id}`}>{n.customer_name}</Link></td>
                      <td>{n.bill_id && n.bill_number ? <Link className="table-primary mono" to={`/bills/${n.bill_id}`}>{n.bill_number}</Link> : '—'}</td>
                      <td className="num stat-pending">−{money(n.amount)}</td>
                      <td>{n.reason}{n.voided && <span className="muted"> (voided)</span>}</td>
                      {canRecord && <td>{!n.voided && <Button variant="ghost" disabled={voiding === n.id} onClick={() => void voidNote(n)}>{voiding === n.id ? 'Voiding…' : 'Void'}</Button>}</td>}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {visible.length > size && <Pagination page={current} count={visible.length} size={size} onChange={setPage} />}
          </>
        )}
      </Card>
      {recordOpen && <DebitNoteDialog onClose={() => setRecordOpen(false)} onSaved={() => setAttempt(n => n + 1)} />}
    </>
  )
}
