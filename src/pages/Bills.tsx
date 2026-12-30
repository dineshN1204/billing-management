import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { Ban, Download, Plus, Printer, RotateCw, ZoomIn, ZoomOut } from 'lucide-react'
import { BackLink, Button, Card, DateField, EmptyState, Field, Loading, PageTitle, Pagination, SelectField, Status, TextArea, OutwardStatus } from '../components/ui'
import { DocumentPicker } from '../components/DocumentPicker'
import { BillPaper } from '../components/BillPaper'
import { SortableTh } from '../components/SortableTh'
import { useAuth } from '../lib/auth'
import { signedDocumentUrl, uploadDocument } from '../lib/documents'
import { displayDate, explainError, friendlyError, money, today } from '../lib/format'
import { billRemaining, daysOverdue, paymentDeadline } from '../lib/calculations'
import { db } from '../lib/db'
import { dcApi } from '../lib/dc-api'
import { qty } from '../lib/dc-quantities'
import { challanPath } from '../lib/navigation'
import { firstError, settleAll } from '../lib/async'
import { billReferences } from '../lib/bill-references'
import { billPaymentTerms } from '../lib/bill-terms'
import type { BillChallanSummary, DcStatus } from '../lib/dc-types'
import type { Attachment, Bill, BillItem, BillPaymentHistoryRow } from '../lib/types'

type OverdueRow = {
  bill_id: string
  bill_number: string
  customer_id: string
  customer_name: string
  customer_gstin: string | null
  bill_date: string
  payment_status: Bill['payment_status']
  grand_total: number
  remaining_amount: number
  deadline: string
  days_overdue: number
}

export function Bills() {
  const { organization } = useAuth()
  const [searchParams] = useSearchParams()
  const [rows, setRows] = useState<Bill[]>([])
  const [overdueRows, setOverdueRows] = useState<OverdueRow[]>([])
  const [customerTerms, setCustomerTerms] = useState<Map<string, number | null>>(new Map())
  const [search, setSearch] = useState('')
  const [fy, setFy] = useState('')
  // Preselectable from the URL (the Dashboard overdue banner links here with
  // ?status=overdue, replacing the removed standalone Outstanding page).
  const [status, setStatus] = useState(() => {
    const requested = searchParams.get('status') ?? ''
    return ['overdue', 'paid', 'partial', 'unpaid'].includes(requested) ? requested : ''
  })
  const [page, setPage] = useState(1)
  const [count, setCount] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  /**
   * Cancelled bills remain on record and stay readable to administrators
   * through the bills_select policy (deleted_at is null OR is_org_admin), so
   * this toggle lists them to an admin with the reason they were cancelled and
   * a restore button. Staff and viewers cannot read them - the policy refuses -
   * which is why the toggle itself is admin-only rather than merely hidden.
   */
  const [cancelled, setCancelled] = useState(false)
  const [restoringId, setRestoringId] = useState('')
  /**
   * The paid-on ledger rows for the bills on screen. One bill can have several
   * payment dates (bulk + single-bill payments), so the column stacks each as
   * `DD/MM/YYYY · ₹amount`. Fetched once the rows load, keyed by the ids on
   * the current page, and left stale when the ledger read fails rather than
   * hiding the bill.
   */
  const [paidOn, setPaidOn] = useState<Map<string, Array<{ date: string; amount: number }>>>(new Map())
  /** The sort order for the Date column: newest first by default. */
  const [dateDir, setDateDir] = useState<'asc' | 'desc'>('desc')
  /** Customer filter: id of the selected customer, or '' for all. */
  const [customerId, setCustomerId] = useState('')
  /** Date range filter bounds (YYYY-MM-DD). */
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')
  /** All customers of this organization, for the customer dropdown. */
  const [customers, setCustomers] = useState<Array<{ id: string; name: string }>>([])
  /** Export CSV busy flag. */
  const [exportBusy, setExportBusy] = useState(false)
  useEffect(() => { setPage(1) }, [search, status, fy, cancelled, dateDir, customerId, dateFrom, dateTo])
  // The paid-on ledger rows are fetched in one batch per page of bills, so the
  // column can stack every date a bill has been paid, not just the last one.
  // A failed read leaves the map empty for the page; the column then shows "—"
  // for bills with no ledger entry rather than hiding the bill row.
  useEffect(() => {
    if (!organization) return
    const ids = [...new Set([
      ...(cancelled ? [] : rows.map(b => b.id)),
      ...(status === 'overdue' ? overdueRows.map(b => b.bill_id) : []),
    ])]
    if (!ids.length) { setPaidOn(new Map()); return }
    let active = true
    // Read only live (non-voided) allocations, so a voided payment no longer
    // shows up twice in the Paid On column. The allocation amount comes from
    // bill_payments, the date from its receipt.
    void db.from('bill_payments').select('bill_id, amount, receipt_id, voided_at')
      .eq('organization_id', organization.id).in('bill_id', ids).is('voided_at', null)
      .then(({ data: allocs }) => {
        if (!active) return
        const receiptIds = [...new Set((allocs ?? []).map(a => a.receipt_id))]
        if (receiptIds.length === 0) { setPaidOn(new Map()); return }
        void db.from('payment_receipts').select('id, payment_date').in('id', receiptIds).then(({ data: receipts }) => {
          if (!active) return
          const dateById = new Map((receipts ?? []).map(r => [r.id, r.payment_date]))
          const map = new Map<string, Array<{ date: string; amount: number }>>()
          for (const a of (allocs ?? []) as Array<{ bill_id: string; amount: number; receipt_id: string }>) {
            const list = map.get(a.bill_id) ?? []
            list.push({ date: dateById.get(a.receipt_id) ?? '', amount: Number(a.amount) })
            map.set(a.bill_id, list)
          }
          setPaidOn(map)
        })
      })
    return () => { active = false }
  }, [rows, overdueRows, organization, cancelled, status])

  useEffect(() => {
    if (!organization) return
    let active = true
    void db.from('customers').select('id,payment_term_days').eq('organization_id', organization.id).is('deleted_at', null).then(({ data }) => {
      if (!active) return
      const map = new Map<string, number | null>()
      for (const c of (data ?? []) as Array<{ id: string; payment_term_days: number | null }>) map.set(c.id, c.payment_term_days)
      setCustomerTerms(map)
    })
    return () => { active = false }
  }, [organization])

  useEffect(() => {
    if (!organization) return
    let active = true
    void db.from('customers').select('id,name').eq('organization_id', organization.id).is('deleted_at', null).order('name').then(({ data }) => {
      if (!active) return
      setCustomers((data ?? []).map(c => ({ id: c.id, name: c.name })))
    })
    return () => { active = false }
  }, [organization])

  useEffect(() => {
    if (!organization) return
    let active = true
    const timer = window.setTimeout(async () => {
      setLoading(true)
      const trimmed = search.trim()

      // Overdue filter: the server computes each deadline from the bill's own
      // customer term (falling back to the company default), so it is the
      // single source of truth for "which bills are overdue".
      if (status === 'overdue') {
        const { data, error: rpcError } = await db.rpc('overdue_bills', { org_id: organization.id })
        if (active) {
          const rows = ((data as OverdueRow[] | null) ?? []).filter(r =>
            (!trimmed || r.bill_number.toLowerCase().includes(trimmed.toLowerCase()) || r.customer_name.toLowerCase().includes(trimmed.toLowerCase())) &&
            (!customerId || r.customer_id === customerId)
          )
          setOverdueRows(rows); setCount(rows.length); setError(rpcError ? friendlyError(rpcError) : ''); setLoading(false)
        }
        return
      }

      let query = db.from('bills').select('*', { count: 'exact' }).eq('organization_id', organization.id)
      if (cancelled) query = query.not('deleted_at', 'is', null)
      else query = query.is('deleted_at', null)
      if (customerId) query = query.eq('customer_id', customerId)
      if (dateFrom) query = query.gte('bill_date', dateFrom)
      if (dateTo) query = query.lte('bill_date', dateTo)
      if (trimmed) {
        const escaped = trimmed.replace(/[\\%_"]/g, '\\$&')
        // A customer DC number identifies a bill only through the challans it
        // pays for, so the term is matched against the bill number OR against
        // the ids of bills reached that way. Without the second half, typing the
        // number printed on the customer's own challan into the bill list found
        // nothing even though the bill was linked to it.
        //
        // The same is true of our own challan number: the bill and the
        // challan it pays for are the same job and carry the same serial, so
        // the number on the challan finds the bill.
        const [byCustomerDc, byOurDc] = await Promise.all([
          dcApi.billsForCustomerDc(organization.id, trimmed).catch(() => []),
          dcApi.billsForDcNumber(organization.id, trimmed).catch(() => []),
        ])
        const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
        // Only database-returned UUIDs are safe to interpolate into the filter
        // grammar; anything else could reshape the OR clause. The ilike literal
        // is double-quoted so user text with commas, quotes or spaces cannot
        // break the PostgREST filter parsing.
        const ids = [...new Set([...byCustomerDc, ...byOurDc].map(match => match.bill_id))]
          .filter(id => UUID_RE.test(id))
        query = ids.length
          ? query.or(`bill_number.ilike."%${escaped}%",id.in.(${ids.join(',')})`)
          : query.ilike('bill_number', `%${escaped}%`)
      }
      if (status) query = query.eq('payment_status', status as Bill['payment_status'])
      if (/^\d{4}-\d{2}$/.test(fy)) { const year = Number(fy.slice(0, 4)); query = query.gte('bill_date', `${year}-04-01`).lte('bill_date', `${year + 1}-03-31`) }
      const { data, count: total, error: queryError } = await query.order('bill_date', { ascending: dateDir === 'asc' }).range((page - 1) * 20, page * 20 - 1)
      if (active) { setRows((data ?? []) as Bill[]); setCount(total ?? 0); setError(queryError ? friendlyError(queryError) : ''); setLoading(false) }
    }, search ? 250 : 0)
    return () => { active = false; window.clearTimeout(timer) }
  }, [organization, search, status, fy, page, cancelled, dateDir, customerId, dateFrom, dateTo])
  /**
   * Putting a cancelled bill back on the books. The RPC clears both the
   * deletion and the reason with it, bumps the version, and the bill
   * immediately re-joins every surface it belongs to; here it just has to leave
   * this view, so the row is dropped locally instead of refetching.
   */
  async function restore(id: string) {
    setRestoringId(id); setError('')
    try {
      const { error: rpcError } = await db.rpc('restore_bill', { target_bill_id: id })
      if (rpcError) throw rpcError
      setRows(old => old.filter(b => b.id !== id))
      setCount(total => Math.max(0, total - 1))
    } catch (cause) {
      setError(friendlyError(cause))
    } finally {
      setRestoringId('')
    }
  }

  /** Export the currently filtered bills to CSV. */
  async function exportCsv() {
    if (!organization || exportBusy) return
    setExportBusy(true); setError('')
    try {
      let query = db.from('bills').select('*').eq('organization_id', organization.id).is('deleted_at', null)
      if (customerId) query = query.eq('customer_id', customerId)
      if (dateFrom) query = query.gte('bill_date', dateFrom)
      if (dateTo) query = query.lte('bill_date', dateTo)
      if (/^\d{4}-\d{2}$/.test(fy)) {
        const year = Number(fy.slice(0, 4))
        query = query.gte('bill_date', `${year}-04-01`).lte('bill_date', `${year + 1}-03-31`)
      }
      if (status === 'overdue') {
        // The overdue RPC is the single source of truth for "which bills are
        // past their deadline", so the export honours the filter by calling
        // the same RPC the list view uses rather than approximating it.
        const { data: overdueData, error: overdueError } = await db.rpc('overdue_bills', { org_id: organization.id })
        if (overdueError) throw overdueError
        const rows = ((overdueData ?? []) as OverdueRow[])
          .filter(b => !customerId || b.customer_id === customerId)
          .filter(b => !dateFrom || b.bill_date >= dateFrom)
          .filter(b => !dateTo || b.bill_date <= dateTo)
        const lines = [
          ['Bill No.', 'Date', 'Customer', 'Total', 'Outstanding', 'Deadline', 'Days Overdue'].join(','),
          ...rows.map(b => [
            escapeCsv(b.bill_number),
            escapeCsv(displayDate(b.bill_date)),
            escapeCsv(b.customer_name),
            escapeCsv(money(b.grand_total)),
            escapeCsv(money(b.remaining_amount)),
            escapeCsv(displayDate(b.deadline)),
            String(b.days_overdue),
          ].join(',')),
        ].join('\n')
        const blob = new Blob([lines], { type: 'text/csv;charset=utf-8;' })
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = `bills-overdue-${today().replace(/-/g, '')}.csv`
        document.body.appendChild(a)
        a.click()
        document.body.removeChild(a)
        URL.revokeObjectURL(url)
        return
      }
      if (status) query = query.eq('payment_status', status as Bill['payment_status'])
      const { data, error: queryError } = await query.order('bill_date', { ascending: false })
      if (queryError) throw queryError
      const bills = (data ?? []) as Bill[]
      // The Paid On column comes from the ledger, fetched for the exported set
      // itself (the on-screen map only holds the current page of twenty).
      const exportedPaidOn = new Map<string, string>()
      if (bills.length) {
        const { data: allocs } = await db.from('bill_payments').select('bill_id, amount, receipt_id, voided_at')
          .eq('organization_id', organization.id).in('bill_id', bills.map(b => b.id)).is('voided_at', null)
        const receiptIds = [...new Set((allocs ?? []).map(a => a.receipt_id))]
        const { data: receipts } = receiptIds.length
          ? await db.from('payment_receipts').select('id, payment_date').in('id', receiptIds)
          : { data: [] }
        const dateById = new Map((receipts ?? []).map(r => [r.id, r.payment_date]))
        for (const row of (allocs ?? []) as Array<{ bill_id: string; amount: number; receipt_id: string }>) {
          const text = `${displayDate(dateById.get(row.receipt_id) ?? '')} · ${money(row.amount)}`
          exportedPaidOn.set(row.bill_id, exportedPaidOn.has(row.bill_id) ? `${exportedPaidOn.get(row.bill_id)}; ${text}` : text)
        }
      }
      const escapeCsv = (v: unknown) => {
        const s = String(v ?? '')
        if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`
        return s
      }
      const lines = [
        ['Bill No.', 'Date', 'Customer', 'Paid On', 'Total', 'Remaining', 'Deadline', 'Payment'].join(','),
        ...bills.map(b => {
          const overdue = daysOverdue(b, today(), termFor(b))
          const payment = overdue > 0 ? 'Overdue' : b.payment_status
          const deadline = paymentDeadline(b.bill_date, termFor(b))
          const paidOnText = exportedPaidOn.get(b.id) ?? ''
          return [
            escapeCsv(b.bill_number),
            escapeCsv(displayDate(b.bill_date)),
            escapeCsv(b.customer_name),
            escapeCsv(paidOnText),
            escapeCsv(money(b.grand_total)),
            escapeCsv(money(billRemaining(b))),
            escapeCsv(displayDate(deadline)),
            escapeCsv(payment),
          ].join(',')
        }),
      ].join('\n')
      const blob = new Blob([lines], { type: 'text/csv;charset=utf-8;' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `bills-${today().replace(/-/g, '')}.csv`
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      URL.revokeObjectURL(url)
    } catch (cause) {
      setError(friendlyError(cause))
    } finally {
      setExportBusy(false)
    }
  }
  const year = new Date().getFullYear()
  const termFor = (bill: { customer_id: string }) => customerTerms.get(bill.customer_id) ?? organization?.payment_term_days ?? 45
  return <><PageTitle eyebrow="FINANCIAL RECORDS" title="Bills" description="Every invoice, searchable and linked to its customer." action={organization?.role !== 'viewer' && <Link className="button button-primary" to="/bills/new"><Plus size={17} /> New bill</Link>} /><Card><div className="table-toolbar"><input aria-label="Search bills" placeholder="Search bill number or customer DC..." value={search} onChange={e => setSearch(e.target.value)} /><select aria-label="Customer" value={customerId} onChange={e => setCustomerId(e.target.value)}><option value="">All customers</option>{customers.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select><select aria-label="Financial year" value={fy} onChange={e => setFy(e.target.value)}><option value="">All financial years</option>{Array.from({ length: 8 }, (_, i) => year + 1 - i).map(y => <option value={`${y}-${String((y + 1) % 100).padStart(2, '0')}`} key={y}>{y}-{String((y + 1) % 100).padStart(2, '0')}</option>)}</select><select aria-label="Payment status" value={status} onChange={e => setStatus(e.target.value)}><option value="">All payments</option><option value="overdue">Overdue</option><option value="paid">Paid</option><option value="partial">Partial</option><option value="unpaid">Unpaid</option></select><input aria-label="From date" type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)} /><input aria-label="To date" type="date" value={dateTo} onChange={e => setDateTo(e.target.value)} />{organization?.role === 'admin' && <label className="toolbar-check"><input type="checkbox" checked={cancelled} onChange={e => setCancelled(e.target.checked)} />Show cancelled bills</label>}<Button variant="secondary" disabled={exportBusy} onClick={() => void exportCsv()}>{exportBusy ? 'Exporting...' : <><Download size={14} /> Export CSV</>}</Button></div>{error && <p role="alert" className="error-box">{error}</p>}{loading ? <Loading label="Loading bills..." /> : status === 'overdue' ? (overdueRows.length === 0 ? <EmptyState title="No overdue bills" description="Every bill is within its payment deadline." /> : <><div className="table-scroll"><table><thead><tr><th>Bill no.</th><th>Date</th><th>Customer</th><th>Paid on</th><th>Total</th><th>Outstanding</th><th>Deadline</th><th>Overdue</th></tr></thead><tbody>{overdueRows.map(b => <tr key={b.bill_id}><td><Link className="table-primary" to={`/bills/${b.bill_id}`}>{b.bill_number}</Link></td><td>{displayDate(b.bill_date)}</td><td><Link to={`/customers/${b.customer_id}`}>{b.customer_name}</Link></td><td>{(() => { const entries = paidOn.get(b.bill_id); return entries?.length ? <div className="paid-on-stack">{entries.map((p, i) => <div key={i}><span className="muted">{displayDate(p.date)}</span> · {money(p.amount)}</div>)}</div> : <span className="muted">—</span> })()}</td><td className="amount">{money(b.grand_total)}</td><td className="amount">{money(b.remaining_amount)}</td><td>{displayDate(b.deadline)}</td><td><Status value="overdue" label={`${b.days_overdue} day${b.days_overdue === 1 ? '' : 's'}`} /></td></tr>)}</tbody></table></div></>) : rows.length === 0 ? <EmptyState title={cancelled ? 'No cancelled bills' : 'No bills found'} description={cancelled ? 'Bills an administrator cancelled appear here while they stay cancelled.' : 'Create your first bill or adjust the filters.'} action={organization?.role !== 'viewer' && !cancelled ? 'Create bill' : undefined} href="/bills/new" /> : <><div className="table-scroll"><table><thead><tr><th>Bill no.</th><SortableTh label="Date" active direction={dateDir} onToggle={() => setDateDir(d => d === 'asc' ? 'desc' : 'asc')} /><th>Customer</th><th>Paid on</th><th>Total</th>{cancelled ? <><th>Cancelled for</th><th aria-label="Restore" /></> : <><th>Remaining</th><th>Deadline</th><th>Payment</th></>}</tr></thead><tbody>{rows.map(b => cancelled ? <tr key={b.id}><td className="mono">{b.bill_number}</td><td>{displayDate(b.bill_date)}</td><td><Link to={`/customers/${b.customer_id}`}>{b.customer_name}</Link></td><td className="muted">—</td><td className="amount">{money(b.grand_total)}</td><td>{b.cancellation_reason || <span className="muted">No reason recorded</span>}</td><td><Button variant="secondary" disabled={restoringId === b.id} onClick={() => void restore(b.id)}>{restoringId === b.id ? 'Restoring...' : 'Restore'}</Button></td></tr> : <tr key={b.id}><td><Link className="table-primary" to={`/bills/${b.id}`}>{b.bill_number}</Link></td><td>{displayDate(b.bill_date)}</td><td><Link to={`/customers/${b.customer_id}`}>{b.customer_name}</Link></td><td>{(() => { const entries = paidOn.get(b.id); return entries?.length ? <div className="paid-on-stack">{entries.map((p, i) => <div key={i}><span className="muted">{displayDate(p.date)}</span> · {money(p.amount)}</div>) }</div> : <span className="muted">—</span> })()}</td><td className="amount">{money(b.grand_total)}</td><td className="amount">{money(billRemaining(b))}</td><td>{(() => { const dl = paymentDeadline(b.bill_date, termFor(b)); const overdue = daysOverdue(b, today(), termFor(b)); return overdue > 0 ? <span className="status status-danger">Overdue · {displayDate(dl)}</span> : <span className={overdue === 0 && b.payment_status !== 'paid' ? 'muted' : ''}>{displayDate(dl)}</span> })()}</td><td>{(() => { const overdue = daysOverdue(b, today(), termFor(b)); return overdue > 0 ? <Status value="overdue" label={`Overdue · ${overdue}d`} /> : <Status value={b.payment_status} /> })()}</td></tr>)}</tbody></table></div><Pagination page={page} count={count} size={20} onChange={setPage} /></>}</Card></>
}

export function DocumentViewer({ attachment }: { attachment: Attachment }) {
  const [url, setUrl] = useState('')
  const [error, setError] = useState('')
  const [zoom, setZoom] = useState(1)
  const [rotation, setRotation] = useState(0)
  useEffect(() => {
    let active = true
    void signedDocumentUrl(attachment.file_path).then(value => { if (active) setUrl(value) }).catch(cause => { if (active) setError(friendlyError(cause)) })
    return () => { active = false }
  }, [attachment.file_path])
  return <Card className="document-card"><div className="document-header"><div><h2>Original document</h2><small>{attachment.file_name}</small></div><div className="inline-actions"><Button variant="ghost" aria-label="Zoom out" onClick={() => setZoom(z => Math.max(.5, z - .25))}><ZoomOut size={17} /></Button><Button variant="ghost" aria-label="Zoom in" onClick={() => setZoom(z => Math.min(3, z + .25))}><ZoomIn size={17} /></Button>{attachment.mime_type !== 'application/pdf' && <Button variant="ghost" aria-label="Rotate image" onClick={() => setRotation(r => r + 90)}><RotateCw size={17} /></Button>}{url && <a href={url} className="button button-secondary" target="_blank" rel="noreferrer"><Download size={16} /> Open original</a>}</div></div>{error && <p role="alert" className="error-box">{error}</p>}{url ? <div className="document-canvas">{attachment.mime_type === 'application/pdf' ? <iframe title="Original bill PDF" src={`${url}#page=1&zoom=${Math.round(zoom * 100)}`} /> : <img src={url} alt={`Scanned original bill ${attachment.file_name}`} style={{ transform: `scale(${zoom}) rotate(${rotation}deg)` }} />}</div> : <Loading label="Opening document..." />}<small className="muted">Private link expires after 60 seconds. Reload the page for a new link.</small></Card>
}

export function BillDetail() {
  const { id } = useParams()
  const { organization } = useAuth()
  const navigate = useNavigate()
  const [bill, setBill] = useState<Bill | null>(null)
  const [items, setItems] = useState<BillItem[]>([])
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [loading, setLoading] = useState(true)
  const [uploading, setUploading] = useState(false)
  const [error, setError] = useState('')
  const [cancelOpen, setCancelOpen] = useState(false)
  const [payments, setPayments] = useState<BillPaymentHistoryRow[]>([])
  const [paymentsFailed, setPaymentsFailed] = useState(false)
  const [payOpen, setPayOpen] = useState(false)
  const [editingPayment, setEditingPayment] = useState<BillPaymentHistoryRow | null>(null)
  const [voidingReceipt, setVoidingReceipt] = useState('')
  // The challans this bill pays for, when it has been linked to any. Read
  // through an RPC rather than a nested Data API select: the chain is
  // bill -> link -> dc_documents -> dc_items, and a nested select that deep
  // returns nothing but no error when any part of it is unreachable.
  const [linkedChallans, setLinkedChallans] = useState<BillChallanSummary[]>([])
  // The customer DC numbers and our outward challan numbers this invoice
  // prints. Derived, never typed twice: a bill linked to a challan takes the
  // number from it, and a bill raised by hand can carry a typed reference.
  const references = useMemo(
    () => billReferences(bill ?? { customer_dc_reference: null }, linkedChallans),
    [bill, linkedChallans],
  )
  // Payment terms rendered under Terms and Conditions: the customer's own
  // payment_term_days, falling back to the organisation default.
  const [paymentTerms, setPaymentTerms] = useState<string[]>([])
  const [pdfBusy, setPdfBusy] = useState(false)
  useEffect(() => {
    if (!id || !organization) return
    let active = true
    void settleAll([
      () => db.from('bills').select('*').eq('id', id).eq('organization_id', organization.id).is('deleted_at', null).single(),
      () => db.from('bill_items').select('*').eq('bill_id', id).eq('organization_id', organization.id).order('line_no'),
      () => db.from('bill_attachments').select('*').eq('bill_id', id).eq('organization_id', organization.id).is('deleted_at', null),
      () => db.rpc('bill_payment_history', { p_bill_id: id }),
    ]).then(([b, i, a, p]) => {
      if (!active) return
      const billQuery = b.ok ? b.value : null
      const billResult = billQuery?.data ?? null
      setBill(billResult as Bill | null)
      setItems((i.ok ? i.value.data ?? [] : []) as BillItem[])
      setAttachments((a.ok ? a.value.data ?? [] : []) as Attachment[])
      // The payments card degrades on its own: a failed ledger read must not
      // hide the invoice, and a missing ledger is reported as unavailable
      // here rather than as "no payments".
      setPayments((p.ok && !p.value.error ? p.value.data ?? [] : []) as BillPaymentHistoryRow[])
      setPaymentsFailed(!p.ok || !!p.value.error)
      // The header row failing is what decides whether this page has anything to
      // show, so its error wins; a failed item or attachment read still degrades
      // that section on its own rather than hiding the whole invoice.
      setError(friendlyError(
        b.ok && billQuery?.error ? billQuery.error
          : firstError([i, a]) ?? '',
      ))
      setLoading(false)
    })
    return () => { active = false }
  }, [id, organization])
  useEffect(() => {
    if (!id || !organization) { setLinkedChallans([]); return }
    let active = true
    void dcApi.billsForBill(organization.id, id)
      .then(rows => { if (active) setLinkedChallans(rows) })
      // A bill with no linked challans is the ordinary case, so a failed read
      // leaves the section empty rather than raising on an invoice page.
      .catch(() => { if (active) setLinkedChallans([]) })
    return () => { active = false }
  }, [id, organization])
  // Fetch the customer's payment term days so the terms and conditions can
  // quote them. Null means the organisation default applies.
  useEffect(() => {
    if (!id || !organization || !bill) return
    let active = true
    void db.from('customers').select('payment_term_days').eq('id', bill.customer_id).eq('organization_id', organization.id).is('deleted_at', null).single()
      .then(({ data, error }) => {
        if (!active) return
        if (error) { setPaymentTerms([]); return }
        setPaymentTerms(billPaymentTerms(
          (data as { payment_term_days: number | null })?.payment_term_days,
          organization.payment_term_days,
        ))
      })
    return () => { active = false }
  }, [id, organization, bill])
  // After a payment is recorded, edited or voided the bill's paid_amount and
  // status have moved server-side, so both the header and the ledger rows are
  // re-read rather than patched from the RPC result alone.
  async function reloadBillAndPayments() {
    if (!id || !organization) return
    const [b, p] = await Promise.all([
      db.from('bills').select('*').eq('id', id).eq('organization_id', organization.id).is('deleted_at', null).single(),
      db.rpc('bill_payment_history', { p_bill_id: id }),
    ])
    if (b.data) setBill(b.data as Bill)
    setPayments((p.data ?? []) as BillPaymentHistoryRow[])
    setPaymentsFailed(!!p.error)
  }
  async function voidPayment(row: BillPaymentHistoryRow) {
    if (!bill || !organization || voidingReceipt) return
    if (!window.confirm(`Void the payment of ${money(row.amount)} received on ${displayDate(row.payment_date)}? The bill's paid amount will drop by that amount and the entry stays visible as voided.`)) return
    setVoidingReceipt(row.receipt_id); setError('')
    try {
      const { error: rpcError } = await db.rpc('void_bill_payment', {
        p_org: organization.id, p_receipt_id: row.receipt_id, p_bill_id: bill.id, p_reason: null,
      })
      if (rpcError) throw rpcError
      await reloadBillAndPayments()
    } catch (cause) {
      setError(friendlyError(cause))
    } finally { setVoidingReceipt('') }
  }
  async function addDocument(file: File) {
    if (!bill || !organization) return
    setUploading(true); setError('')
    try {
      const attachment = await uploadDocument(organization.id, file)
      const { data, error: insertError } = await db.from('bill_attachments').insert({
        organization_id: organization.id,
        bill_id: bill.id,
        file_path: attachment.object_path,
        file_name: file.name.slice(0, 255),
        mime_type: attachment.content_type,
        size_bytes: attachment.size_bytes,
      }).select().single()
      if (insertError) throw insertError
      setAttachments(old => [...old, data as Attachment])
    } catch (cause) {
      // The failure usually comes from the api function (storage misconfiguration,
      // missing bucket, rejected token), whose message is the actual cause.
      // friendlyError() folds every unmapped sentence into "the request could not
      // be completed", so explainError() keeps the raw reason visible instead.
      setError(explainError(cause, 'That document could not be attached.'))
    } finally { setUploading(false) }
  }
  /**
   * The tax invoice PDF.
   *
   * The company details come from the workspace profile, which is read live,
   * so a letterhead corrected this morning is on the invoice generated this
   * afternoon. Nothing is invented: a detail that is not on file is left off
   * the document, and the warning below says so rather than printing a blank.
   */
  async function downloadPdf() {
    if (!bill || pdfBusy) return
    setPdfBusy(true); setError('')
    try {
      const { downloadBillPdf } = await import('../lib/bill-pdf')
      await downloadBillPdf(bill, items, {
        name: organization?.name ?? 'Organization',
        gstin: organization?.gstin ?? null,
        address: organization?.address ?? null,
        phone: organization?.phone ?? null,
        email: organization?.email ?? null,
        bank_name: organization?.bank_name ?? null,
        bank_account_name: organization?.bank_account_name ?? null,
        bank_account_number: organization?.bank_account_number ?? null,
        bank_ifsc: organization?.bank_ifsc ?? null,
        bank_branch: organization?.bank_branch ?? null,
      }, references, paymentTerms, payments)
    } catch (cause) {
      setError(friendlyError(cause))
    } finally {
      setPdfBusy(false)
    }
  }

  if (loading) return <Loading label="Loading bill..." />
  // A failed read is not the same as a missing record. The old code returned
  // "Bill not found" for both, which told the user their record had been deleted
  // when the truth was usually a dropped connection - the reason refreshing seemed
  // to be the only fix.
  if (!bill) return <>
    {error && <p role="alert" className="error-box">{error}</p>}
    <EmptyState
      title={error ? 'This bill could not be loaded' : 'Bill not found'}
      description={error || "It may have been removed or you don't have access."}
      action="Back to bills"
      href="/bills"
    />
  </>
  return <><div className="no-print"><BackLink fallback="/bills" /><PageTitle eyebrow="BILL RECORD" title={bill.bill_number} description={`${bill.customer_name} · ${displayDate(bill.bill_date)}`} action={<div className="inline-actions">{organization?.role !== 'viewer' && <Link className="button button-secondary" to={`/bills/${bill.id}/edit`}>Edit</Link>}<Button variant="secondary" onClick={() => window.print()}><Printer size={16} /> Print</Button><Button variant="secondary" disabled={pdfBusy} onClick={() => void downloadPdf()}><Download size={16} /> {pdfBusy ? 'Building PDF...' : 'PDF'}</Button>{organization?.role === 'admin' && <Button variant="danger" onClick={() => setCancelOpen(true)}><Ban size={16} /> Cancel bill</Button>}</div>} /></div>
      {(!organization?.gstin || !organization?.address) && (
        <p className="error-box no-print">
          This invoice has no complete company letterhead.{' '}
          {!organization?.gstin && 'The GSTIN is missing. '}
          {!organization?.address && 'The address is missing. '}
          <Link to="/settings">Add the company details</Link> before sending this invoice to a customer.
        </p>
      )}
    <BillPaper bill={bill} items={items} company={{ name: organization?.name ?? 'Organization', gstin: organization?.gstin ?? null, address: organization?.address ?? null, phone: organization?.phone ?? null, email: organization?.email ?? null, bank_name: organization?.bank_name ?? null, bank_account_name: organization?.bank_account_name ?? null, bank_account_number: organization?.bank_account_number ?? null, bank_ifsc: organization?.bank_ifsc ?? null, bank_branch: organization?.bank_branch ?? null }} references={references} paymentTerms={paymentTerms} payments={payments} />
    <Card className="section-card bill-payments-card no-print">
      <div className="section-header">
        <div><h2>Payments received</h2><p className="muted">Amount received {money(bill.paid_amount)} · Remaining {money(billRemaining(bill))} · <Status value={bill.payment_status} /></p></div>
        {organization?.role !== 'viewer' && bill.payment_status !== 'paid' && <Button variant="secondary" onClick={() => { setEditingPayment(null); setPayOpen(true) }}><Plus size={16} /> Record payment</Button>}
      </div>
      {paymentsFailed ? <EmptyState title="Payments could not be loaded" description="The payment history is unavailable right now. Try again in a moment." /> : payments.length === 0 ? <EmptyState title="No payments recorded yet" description="Payments made against this bill will appear here, one row per payment." /> : (
        <div className="table-scroll"><table>
          <thead><tr><th>Paid on</th><th>Method</th><th>Reference</th><th className="num">Amount</th><th>Source</th>{organization?.role !== 'viewer' && <th aria-label="Actions" />}</tr></thead>
          <tbody>{payments.map(p => (
            <tr key={p.receipt_id} className={p.voided ? 'payment-voided' : ''}>
              <td>{displayDate(p.payment_date)}</td>
              <td>{p.payment_method ? p.payment_method.replace(/_/g, ' ') : '—'}</td>
              <td>{p.reference || '—'}</td>
              <td className="num">{money(p.amount)}</td>
              <td>{p.backfilled ? <span className="muted" title="Reconstructed from the bill figure that predates the payment ledger">Opening balance</span> : p.voided ? <span className="status status-danger">Voided</span> : 'Recorded'}</td>
              {organization?.role !== 'viewer' && <td>{!p.voided && <span className="inline-actions"><Button variant="ghost" disabled={voidingReceipt === p.receipt_id} onClick={() => { setEditingPayment(p); setPayOpen(true) }}>Edit</Button><Button variant="ghost" disabled={voidingReceipt === p.receipt_id} onClick={() => void voidPayment(p)}>{voidingReceipt === p.receipt_id ? 'Voiding…' : 'Void'}</Button></span>}</td>}
            </tr>
          ))}</tbody>
        </table></div>
      )}
      <p className="muted">A payment is corrected by voiding it and recording the corrected amount, so the history of what was received stays visible.</p>
    </Card>
    <div className="no-print documents-section"><div className="section-header"><h2>Challans this bill pays for</h2></div>{linkedChallans.length ? (
      <>
        <p className="muted">
          One bill can cover several outward challans, and one challan can be billed across several
          bills. Every row here opens the challan it belongs to.
        </p>
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>Challan</th><th>Customer DC</th><th>Date</th>
                <th className="num">Lines</th><th className="num">Dispatched</th>
                <th className="num">Delivered</th><th>Status</th>
              </tr>
            </thead>
            <tbody>
              {linkedChallans.map(challan => (
                <tr key={challan.dc_id}>
                  <td><Link className="table-primary" to={challanPath(challan.dc_id, challan.dc_type)}>{challan.dc_number}</Link></td>
                  <td className="mono">{(challan.customer_dc_numbers ?? []).join(', ') || '—'}</td>
                  <td>{displayDate(challan.dc_date)}</td>
                  <td className="num">{challan.line_count}</td>
                  <td className="num">{qty(challan.total_dispatched)}</td>
                  <td className="num">{qty(challan.total_delivered)}</td>
                  <td><OutwardStatus value={challan.dc_status as DcStatus} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </>
    ) : (
      <p className="muted">
        No challan is linked to this bill. Raise one with <strong>Bill this challan</strong> on an
        outward delivery challan, or attach the bill from that challan's page.
      </p>
    )}</div>
    <div className="no-print documents-section"><div className="section-header"><h2>Original documents</h2>{organization?.role !== 'viewer' && <DocumentPicker compact busy={uploading} onFile={file => void addDocument(file)} onError={setError} />}</div>{error && <p role="alert" className="error-box">{error}</p>}{attachments.length ? attachments.map(a => <DocumentViewer key={a.id} attachment={a} />) : <EmptyState title="No original attached" description="Upload the scan, photograph the paper bill or attach a PDF to keep a permanent source alongside this record." />}</div>
    {payOpen && <RecordBillPaymentDialog bill={bill} organizationId={organization?.id ?? ''} editing={editingPayment} onClose={() => { setPayOpen(false); setEditingPayment(null) }} onSaved={async () => { setPayOpen(false); setEditingPayment(null); await reloadBillAndPayments() }} />}
    {cancelOpen && <CancelBillDialog bill={bill} onClose={() => setCancelOpen(false)} onCancelled={() => { setCancelOpen(false); navigate('/bills') }} />}
  </>
}

/**
 * Record (or edit) a payment against this bill.
 *
 * Editing is void-plus-replacement: the existing allocation is voided first,
 * which frees its amount against the bill, and the corrected payment is then
 * recorded. If the recording step fails after the void, the dialog stays open
 * with the corrected values filled in so the operator can retry immediately.
 */
function RecordBillPaymentDialog({ bill, organizationId, editing, onClose, onSaved }: {
  bill: Bill
  organizationId: string
  editing: BillPaymentHistoryRow | null
  onClose: () => void
  onSaved: () => Promise<void>
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const [currentEditing, setCurrentEditing] = useState<BillPaymentHistoryRow | null>(editing)
  const [amount, setAmount] = useState(editing ? String(editing.amount) : '')
  const [date, setDate] = useState(editing?.payment_date ?? today())
  const [method, setMethod] = useState<string>(editing?.payment_method ?? '')
  const [reference, setReference] = useState(editing?.reference ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => { ref.current?.showModal(); return () => ref.current?.close() }, [])
  const parsed = Number(amount)
  // The bill prop is not re-read mid-dialog, so the cap always includes the
  // amount being edited back, even after its void has landed.
  const remainingNow = billRemaining(bill) + (editing ? editing.amount : 0)
  const canSubmit = Number.isFinite(parsed) && parsed > 0 && parsed <= remainingNow && date !== '' && !busy
  async function submit() {
    if (!canSubmit || !organizationId) return
    setBusy(true); setError('')
    try {
      if (currentEditing) {
        const { error: voidError } = await db.rpc('void_bill_payment', {
          p_org: organizationId, p_receipt_id: currentEditing.receipt_id, p_bill_id: bill.id, p_reason: 'Edited from the bill page',
        })
        if (voidError) throw voidError
        // The original is voided now; a retry must only record, not void again.
        setCurrentEditing(null)
      }
      const { error: rpcError } = await db.rpc('record_bill_payment', {
        p_org: organizationId,
        p_bill_id: bill.id,
        p_amount: parsed,
        p_payment_date: date,
        p_payment_method: method || null,
        p_reference: reference.trim() || null,
      })
      if (rpcError) throw rpcError
      await onSaved()
    } catch (cause) {
      setError(currentEditing
        ? `${friendlyError(cause)} The original payment was voided; press Save again to record the corrected amount.`
        : friendlyError(cause))
    } finally { setBusy(false) }
  }
  return (
    <dialog ref={ref} className="modal" onClose={onClose} aria-labelledby="record-payment-title">
      <form onSubmit={e => { e.preventDefault(); void submit() }}>
        <div className="modal-header">
          <div><div className="eyebrow">BILL RECORD</div><h2 id="record-payment-title">{editing ? 'Edit payment' : 'Record payment'} — {bill.bill_number}</h2></div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close">×</button>
        </div>
        <p className="muted">Remaining on this bill: <strong>{money(remainingNow)}</strong>{editing ? ' (including the payment being edited)' : ''}. Dates are recorded as received; a backdated entry is kept as entered.</p>
        <div className="form-grid">
          <Field label="Amount received (₹)" required type="number" min="0.01" step="0.01" autoFocus value={amount} onChange={e => setAmount(e.target.value)} hint={`At most ${money(remainingNow)}`} />
          <DateField label="Payment date" required value={date} onChange={setDate} />
          <SelectField label="Payment method" value={method} onChange={e => setMethod(e.target.value)}>
            <option value="">Not recorded</option><option value="cash">Cash</option><option value="upi">UPI</option><option value="card">Card</option><option value="bank_transfer">Bank transfer</option><option value="cheque">Cheque</option><option value="other">Other</option>
          </SelectField>
          <Field label="Reference (optional)" value={reference} onChange={e => setReference(e.target.value)} placeholder="Cheque / UTR /upi ref" />
        </div>
        {error && <p role="alert" className="error-box">{error}</p>}
        <div className="modal-actions">
          <Button variant="secondary" type="button" onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" disabled={!canSubmit}>{busy ? 'Saving…' : editing ? 'Save changes' : 'Record payment'}</Button>
        </div>
      </form>
    </dialog>
  )
}

/**
 * The cancellation dialog: the one place this branch can wire a note to a
 * reason.
 *
 * Cancelling is what the workflow used to call deleting. The bill stays on the
 * books in every sense except the visible ones: the database marks it deleted,
 * records the reason and who did it, and refuses any further edit. An
 * administrator can reverse it from the bills list. The database already
 * refuses to cancel a bill whose reason is blank, so the dialog asks for one
 * before anything is sent, and the same rule applies wherever the request comes
 * from.
 */
function CancelBillDialog({ bill, onClose, onCancelled }: { bill: Bill; onClose: () => void; onCancelled: () => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => { ref.current?.showModal(); return () => ref.current?.close() }, [])
  async function submit() {
    if (busy || !reason.trim()) return
    setBusy(true); setError('')
    try {
      const { error: rpcError } = await db.rpc('soft_delete_bill', { target_bill_id: bill.id, reason: reason.trim() })
      if (rpcError) throw rpcError
      onCancelled()
    } catch (cause) {
      setError(friendlyError(cause))
    } finally {
      setBusy(false)
    }
  }
  return (
    <dialog ref={ref} className="modal" onClose={onClose} aria-labelledby="cancel-bill-title">
      <form onSubmit={e => { e.preventDefault(); void submit() }}>
        <div className="modal-header">
          <div><div className="eyebrow">BILL RECORD</div><h2 id="cancel-bill-title">Cancel {bill.bill_number}</h2></div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close">×</button>
        </div>
        <p className="muted">
          Cancelling never deletes the bill. It records the reason, hides it from every list, and stops it
          being edited. An administrator can restore it from the bills list with <strong>Show cancelled
          bills</strong>.
        </p>
        <TextArea
          label="Reason"
          value={reason}
          onChange={e => setReason(e.target.value)}
          rows={3}
          required
          maxLength={2000}
          autoFocus
          placeholder="Why is this invoice being cancelled?"
        />
        {error && <p role="alert" className="error-box">{error}</p>}
        <div className="modal-actions">
          <Button variant="danger" type="button" disabled={busy || !reason.trim()} onClick={() => void submit()}>{busy ? 'Cancelling...' : 'Cancel bill'}</Button>
          <Button variant="secondary" type="button" onClick={onClose}>Keep it</Button>
        </div>
      </form>
    </dialog>
  )
}
