import { useEffect, useRef, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { Plus } from 'lucide-react'
import { CustomerForm } from '../components/CustomerForm'
import { BackLink, Button, Card, DateField, EmptyState, Field, Loading, PageTitle, Pagination, Status } from '../components/ui'
import { SortableTh } from '../components/SortableTh'
import type { SortDir } from '../components/SortableTh'
import { useAuth } from '../lib/auth'
import { displayDate, friendlyError, money, normalizeGstin, today } from '../lib/format'
import { db, queryWithRetry } from '../lib/db'
import { settle, settleAll } from '../lib/async'
import { paymentDeadline, daysOverdue } from '../lib/calculations'
import type { Bill, Customer, CustomerLedgerRow, PartyType } from '../lib/types'

const size = 20
/** The Payments tab shows 10 rows per page. */
const adjSize = 10

/**
 * One party master serves Billing and the DC module; this filter is how you
 * narrow it. The route and the nav label stay "Customers" so nothing in Billing
 * has to move.
 */
const PARTY_FILTERS: Array<{ value: PartyType; label: string }> = [
  { value: 'customer', label: 'Customers' },
  { value: 'supplier', label: 'Suppliers' },
  { value: 'vendor', label: 'Vendors' },
  { value: 'other', label: 'Other parties' },
]

/** "Customers" -> "Customer", "Other parties" -> "Other party". */
const roleLabel = (value: string) => {
  const found = PARTY_FILTERS.find(f => f.value === value)?.label ?? 'Parties'
  return found.endsWith('ies') ? `${found.slice(0, -3)}y` : found.endsWith('s') ? found.slice(0, -1) : found
}

export function Customers() {
  const { organization } = useAuth()
  const [rows, setRows] = useState<Customer[]>([])
  const [search, setSearch] = useState('')
  const [role, setRole] = useState<PartyType>('customer')
  const [page, setPage] = useState(1)
  const [count, setCount] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [sort, setSort] = useState<'name' | 'created_at'>('name')
  useEffect(() => { setPage(1) }, [search, sort, role])
  useEffect(() => {
    if (!organization) return
    let active = true
    const timer = window.setTimeout(async () => {
      setLoading(true)
      const q = search.trim()
      let request = db.from('customers').select('*', { count: 'exact' }).eq('organization_id', organization.id).is('deleted_at', null)
      if (role) request = request.eq('party_type', role)
      if (q) request = /\d{2}[a-z]{2,}/i.test(q) ? request.ilike('gstin', `${normalizeGstin(q)}%`) : request.ilike('name', `%${q.replace(/[\\%_]/g, '\\$&')}%`)
      const { data, count: total, error: queryError } = await request.order(sort, { ascending: sort === 'name' }).range((page - 1) * size, page * size - 1)
      if (!active) return
      setRows((data ?? []) as Customer[]); setCount(total ?? 0); setError(queryError ? friendlyError(queryError) : ''); setLoading(false)
    }, search ? 250 : 0)
    return () => { active = false; window.clearTimeout(timer) }
  }, [organization, page, search, sort, role])
  return <><PageTitle eyebrow="RELATIONSHIPS" title="Customers" description="Find a company and see its complete bill history." action={organization?.role !== 'viewer' && <Link className="button button-primary" to="/customers/new"><Plus size={17} /> Add customer</Link>} /><Card><div className="table-toolbar"><input aria-label="Search customers by name or GSTIN" placeholder="Search company name or GSTIN..." value={search} onChange={e => setSearch(e.target.value)} /><select aria-label="Party type" value={role} onChange={e => setRole(e.target.value as PartyType)}>{PARTY_FILTERS.map(filter => <option key={filter.value} value={filter.value}>{filter.label}</option>)}</select><label className="inline-control">Sort <select aria-label="Sort customers" value={sort} onChange={e => setSort(e.target.value as 'name' | 'created_at')}><option value="name">Company A–Z</option><option value="created_at">Newest first</option></select></label></div>{error && <p className="error-box" role="alert">{error}</p>}{loading ? <Loading label="Loading customers..." /> : rows.length === 0 ? <EmptyState title="No customers found" description="Add your first customer or try another search." action={organization?.role !== 'viewer' ? 'Add your first customer' : undefined} href="/customers/new" /> : <><div className="table-scroll"><table><thead><tr><th>Company</th><th>Type</th><th>GSTIN</th><th>Phone</th><th>City</th><th>Added</th><th>Actions</th></tr></thead><tbody>{rows.map(row => <tr key={row.id}><td><Link className="table-primary" to={`/customers/${row.id}`}>{row.name}</Link></td><td><span className={`status ${row.party_type === 'customer' ? 'status-neutral' : 'status-warning'}`}>{roleLabel(row.party_type)}</span></td><td className="mono">{row.gstin || <span className="muted">Needs verification</span>}</td><td>{row.phone || '—'}</td><td>{row.city || '—'}</td><td>{displayDate(row.created_at)}</td><td><Link to={`/customers/${row.id}`} className="text-link">View profile →</Link></td></tr>)}</tbody></table></div><Pagination page={page} count={count} size={size} onChange={setPage} /></>}</Card></>
}

type Summary = { bill_count: number; total_purchase: number; total_paid: number; pending_amount: number; total_gst: number; average_bill: number; last_bill: string | null; advance_balance: number; total_debits?: number; net_payable?: number }
type BulkPayResult = {
  amount: number
  bills_affected: number
  fully_paid: number
  partially_paid: number
  advance: number
  advance_balance: number
  payment_date: string
  payment_method: string | null
  notes: string | null
  allocation: Array<{ bill_id: string; bill_number: string; bill_date: string; grand_total: number; allocated: number; new_paid_amount: number }>
}
type ProductHistory = { product_id: string | null; product_name: string; product_code: string | null; quantity: number; total_amount: number; last_purchased: string }
/** One row of the Payments tab: one ledger allocation of a payment to a bill. */
type PaymentRow = CustomerLedgerRow
/** One row of the Documents tab: a file attached to one of this customer's bills. */
type DocumentRow = { bill_number: string; bill_date: string; file_name: string | null; file_path: string | null; mime_type: string | null; size_bytes: number | null }
/** One row of the Activity tab, read from the organization's audit trail. */
type ActivityRow = { id: number; created_at: string; actor_id: string | null; action: string; table_name: string; record_id: string | null; metadata: Record<string, unknown> }

export function CustomerDetail() {
  const { id } = useParams()
  const { organization } = useAuth()
  const [customer, setCustomer] = useState<Customer | null>(null)
  const [summary, setSummary] = useState<Summary | null>(null)
  const [bills, setBills] = useState<Bill[]>([])
  const [products, setProducts] = useState<ProductHistory[]>([])
  const [lastPurchasedDir, setLastPurchasedDir] = useState<SortDir>('desc')
  const [payments, setPayments] = useState<PaymentRow[]>([])
  const [paymentsPage, setPaymentsPage] = useState(1)
  useEffect(() => { setPaymentsPage(1) }, [id])
  const [detailsLoading, setDetailsLoading] = useState(true)
  const [documents, setDocuments] = useState<DocumentRow[]>([])
  const [activity, setActivity] = useState<ActivityRow[]>([])
  const [tab, setTab] = useState<'bills' | 'products' | 'payments' | 'documents' | 'activity'>('bills')
  const [page, setPage] = useState(1)
  const [count, setCount] = useState(0)
  const [loading, setLoading] = useState(true)
  const [edit, setEdit] = useState(false)
  const [verifying, setVerifying] = useState(false)
  const [payOpen, setPayOpen] = useState(false)
  const [payBusy, setPayBusy] = useState(false)
  const [payError, setPayError] = useState('')
  const [paySummary, setPaySummary] = useState<BulkPayResult | null>(null)
  const [error, setError] = useState('')
  const [summaryFailed, setSummaryFailed] = useState(false)
  const [billsFailed, setBillsFailed] = useState(false)
  const [productsFailed, setProductsFailed] = useState(false)
  const [paymentsFailed, setPaymentsFailed] = useState(false)
  const [documentsFailed, setDocumentsFailed] = useState(false)
  const [activityFailed, setActivityFailed] = useState(false)
  // Paid-on entries per bill, built from bill_payments + payment_receipts so a
  // bill with several payments shows every date · amount line, matching the
  // bills page. Keyed by bill id.
  const [paidOn, setPaidOn] = useState<Map<string, Array<{ date: string; amount: number }>>>(new Map())
  useEffect(() => {
    if (!id || !organization) return
    let active = true
    setLoading(true)
    setDetailsLoading(true)
    // The profile row and every section query are independent reads, so they
    // fire at the same time instead of waiting for the profile to land first.
    // The profile still renders as soon as it arrives; each section fills in
    // as its own query resolves, and a failed section never hides the profile.
    const profile = settle(() =>
      db.from('customers').select('*').eq('id', id).eq('organization_id', organization.id).is('deleted_at', null).single(),
    )
    const sections = settleAll([
      () => db.rpc('customer_summary', { target_customer_id: id }),
      () => db.rpc('customer_products', { target_customer_id: id }),
      // Only the columns the bill history table renders.
      () => db.from('bills').select('id,bill_number,bill_date,payment_date,grand_total,paid_amount,remaining_amount,payment_status', { count: 'exact' }).eq('organization_id', organization.id).eq('customer_id', id).is('deleted_at', null).order('bill_date', { ascending: false }).range((page - 1) * size, page * size - 1),
      () => db.rpc('customer_payment_ledger', { p_org: organization.id, p_customer: id }),
      () => db.rpc('customer_documents', { target_customer_id: id }),
      () => db.rpc('customer_activity', { target_customer_id: id }),
    ])

    profile.then(c => {
      if (!active) return
      const cq = c.ok ? c.value : null
      setCustomer((cq?.data ?? null) as Customer | null)
      setError(!c.ok ? friendlyError(c.error) : cq?.error ? friendlyError(cq.error) : '')
      setLoading(false)
    })

    sections.then(([s, p, b, pay, docs, act]) => {
      if (!active) return
      // Track each read's failure separately so a rejected request is not shown
      // as confident zeros or an empty state (the dashboard's Unavailable rule).
      setSummary((s.ok && !s.value.error ? s.value.data : null) as Summary | null)
      setSummaryFailed(!s.ok || !!s.value.error)
      setProducts((p.ok && !p.value.error ? p.value.data ?? [] : []) as ProductHistory[])
      setProductsFailed(!p.ok || !!p.value.error)
      const bq = b.ok ? b.value : null
      setBills((bq?.data ?? []) as Bill[])
      setBillsFailed(!b.ok || !!bq?.error)
      setCount(bq?.count ?? 0)
      setPayments((pay.ok && !pay.value.error ? pay.value.data ?? [] : []) as PaymentRow[])
      setPaymentsFailed(!pay.ok || !!pay.value.error)
      setDocuments((docs.ok && !docs.value.error ? docs.value.data ?? [] : []) as DocumentRow[])
      setDocumentsFailed(!docs.ok || !!docs.value.error)
      setActivity((act.ok && !act.value.error ? act.value.data ?? [] : []) as ActivityRow[])
      setActivityFailed(!act.ok || !!act.value.error)
      // Report the first genuine failure, but never overwrite the profile's
      // own error (a missing customer is more important than a failed section).
      const failure = (!s.ok ? s.error : s.value.error) ?? (!b.ok ? b.error : bq?.error) ?? null
      if (failure) setError(friendlyError(failure))
      setDetailsLoading(false)
    })

    return () => { active = false }
  }, [id, organization, page])
  // Paid-on entries per bill: live (non-voided) allocations from bill_payments
  // joined with their receipt dates, grouped by bill. Rebuilds whenever the
  // bills page data changes, so every payment date · amount line shows.
  useEffect(() => {
    if (!organization || !bills.length) { setPaidOn(new Map()); return }
    const ids = bills.map(b => b.id)
    let active = true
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
  }, [bills, organization])
  async function recordBulkPayment(input: { amount: number; payment_date: string; payment_method: string | null; notes: string | null }) {
    if (!customer || payBusy) return
    setPayBusy(true); setPayError('')
    try {
      const { data, error: rpcError } = await queryWithRetry(() =>
        db.rpc('bulk_pay_customer_bills', {
          target_customer_id: customer.id,
          amount: input.amount,
          payment_date: input.payment_date,
          payment_method: input.payment_method,
          notes: input.notes,
        }),
      )
      if (rpcError) throw rpcError
      setPaySummary(data as unknown as BulkPayResult)
      // Refresh the summary, the payments tab and the bills list so every
      // figure on screen is the one the allocation just wrote. Each read
      // degrades on its own: the payment is already recorded, and a failed
      // refresh must not turn into a retry that records it twice.
      const [s, pay] = await Promise.all([
        db.rpc('customer_summary', { target_customer_id: customer.id }),
        db.rpc('customer_payment_ledger', { p_org: organization!.id, p_customer: customer.id }),
      ])
      setSummary((s.data ?? null) as Summary | null)
      setPayments((pay.data ?? []) as PaymentRow[])
      const b = await db.from('bills').select('*').eq('organization_id', organization!.id).eq('customer_id', customer.id).is('deleted_at', null).order('bill_date', { ascending: false })
      if (!b.error) setBills((b.data ?? []) as Bill[])
    } catch (cause) {
      setPayError(friendlyError(cause))
    } finally {
      setPayBusy(false)
    }
  }
  async function verify() {
    if (!customer || verifying) return
    setVerifying(true)
    try {
      const { data, error: verifyError } = await db.rpc('set_customer_verification', { target_customer_id: customer.id, new_status: 'verified' })
      if (verifyError) setError(friendlyError(verifyError))
      else setCustomer(data as Customer)
    } catch (cause) {
      // Without this the button stayed disabled forever if the request threw.
      setError(friendlyError(cause))
    } finally {
      setVerifying(false)
    }
  }
  // Client-side paging for the Payments tab list; the page is clamped
  // to the available range so a shorter list after a refresh never shows blank.
  function paginateRows<T>(rows: T[], page: number) {
    const current = Math.min(Math.max(1, page), Math.max(1, Math.ceil(rows.length / adjSize)))
    return { current, pageRows: rows.slice((current - 1) * adjSize, current * adjSize) }
  }
  const paymentsPaged = paginateRows(payments, paymentsPage)
  if (loading) return <Loading label="Loading customer profile..." />
  if (!customer) return <>
    {error && <p role="alert" className="error-box">{error}</p>}
    <EmptyState title={error ? 'This customer could not be loaded' : 'Customer not found'} description={error || 'The customer is missing or you do not have access.'} action="Back to customers" href="/customers" />
  </>
  return <><BackLink fallback="/customers" /><PageTitle eyebrow="CUSTOMER PROFILE" title={customer.name} description={[customer.gstin || 'GSTIN needs verification', [customer.city, customer.state].filter(Boolean).join(', ')].filter(Boolean).join(' · ')} action={<div className="inline-actions">{organization?.role !== 'viewer' && customer.verification_status !== 'verified' && <Button variant="secondary" disabled={verifying} onClick={() => void verify()}>{verifying ? 'Verifying...' : 'Mark verified'}</Button>}{organization?.role !== 'viewer' && <Button variant="secondary" onClick={() => setEdit(true)}>Edit customer</Button>}{(customer.party_type === 'vendor' || customer.party_type === 'supplier') && <Link className="button button-secondary" to="/dc/pending">Material at vendor</Link>}{organization?.role !== 'viewer' && <Button variant="secondary" onClick={() => { setPaySummary(null); setPayError(''); setPayOpen(true) }}>Record payment</Button>}<Link className="button button-primary" to={`/bills/new?customer=${customer.id}`}>New bill</Link></div>} />{error && <p role="alert" className="error-box">{error}</p>}
    <div className="stat-grid"><Card className="stat"><span>Total bills</span><strong>{summaryFailed || detailsLoading ? <span className="stat-unavailable" title="This figure could not be loaded">Unavailable</span> : summary?.bill_count ?? 0}</strong></Card><Card className="stat"><span>Total purchase</span><strong>{summaryFailed || detailsLoading ? <span className="stat-unavailable" title="This figure could not be loaded">Unavailable</span> : money(summary?.total_purchase)}</strong></Card><Card className="stat"><span>Total GST</span><strong>{summaryFailed || detailsLoading ? <span className="stat-unavailable" title="This figure could not be loaded">Unavailable</span> : money(summary?.total_gst)}</strong></Card><Card className="stat"><span>Average bill</span><strong>{summaryFailed || detailsLoading ? <span className="stat-unavailable" title="This figure could not be loaded">Unavailable</span> : money(summary?.average_bill)}</strong></Card><Card className="stat"><span>Amount paid</span><strong className="stat-paid">{summaryFailed || detailsLoading ? <span className="stat-unavailable" title="This figure could not be loaded">Unavailable</span> : money(summary?.total_paid)}</strong></Card><Card className="stat"><span>Pending amount</span><strong className="stat-pending">{summaryFailed || detailsLoading ? <span className="stat-unavailable" title="This figure could not be loaded">Unavailable</span> : money(summary?.pending_amount)}</strong>{!summaryFailed && ((summary?.advance_balance ?? 0) > 0 || (summary?.total_debits ?? 0) > 0) && <small className="muted stat-net-payable">{(summary?.advance_balance ?? 0) > 0 && <>Less {money(summary?.advance_balance)} advance held. </>}{(summary?.total_debits ?? 0) > 0 && <>Less {money(summary?.total_debits ?? 0)} in debit notes. </>}Net {money(summary?.net_payable ?? Math.max(0, (summary?.pending_amount ?? 0) - (summary?.advance_balance ?? 0) - (summary?.total_debits ?? 0)))} payable</small>}</Card></div>
    <div className="two-column top-gap"><Card className="detail-card"><h2>Contact details</h2><dl className="detail-list"><dt>Party type</dt><dd><span className={`status ${customer.party_type === 'customer' ? 'status-neutral' : 'status-warning'}`}>{roleLabel(customer.party_type)}</span></dd><dt>GSTIN</dt><dd className="mono">{customer.gstin || 'Needs verification'}</dd><dt>Phone</dt><dd>{customer.phone || '—'}</dd><dt>Email</dt><dd>{customer.email || '—'}</dd><dt>Address</dt><dd>{[customer.address_line_1, customer.address_line_2, customer.city, customer.state, customer.pincode].filter(Boolean).join(', ') || customer.address || '—'}</dd><dt>Verification</dt><dd><Status value={customer.verification_status} /></dd><dt>Payment collection period</dt><dd>{customer.payment_term_days ? `${customer.payment_term_days} days` : `Company default (${organization?.payment_term_days ?? '—'} days)`}</dd><dt>Notes</dt><dd>{customer.notes || '—'}</dd></dl><p className="muted dc-party-note">
        {customer.party_type === 'customer'
          ? 'Used in inward and outward customer challans, and as a material owner when stock is issued to a vendor.'
          : customer.party_type === 'vendor' || customer.party_type === 'supplier'
            ? 'Offered as a destination on outward self challans. Not offered as a customer delivery destination.'
            : 'Offered wherever a DC accepts any authorised party.'}
      </p></Card><Card className="detail-card"><h2>At a glance</h2><p className="muted">Last invoice</p><strong>{summaryFailed || detailsLoading ? <span className="stat-unavailable" title="This figure could not be loaded">Unavailable</span> : summary?.last_bill ? displayDate(summary.last_bill) : 'No bills yet'}</strong><p className="muted top-gap">Records remain tied to this customer even when their contact information changes.</p></Card></div>
    <Card className="top-gap"><div className="tabs" role="group" aria-label="Customer sections"><button aria-pressed={tab === 'bills'} className={tab === 'bills' ? 'active' : ''} onClick={() => setTab('bills')}>Bill history</button><button aria-pressed={tab === 'products'} className={tab === 'products' ? 'active' : ''} onClick={() => setTab('products')}>Products purchased</button><button aria-pressed={tab === 'payments'} className={tab === 'payments' ? 'active' : ''} onClick={() => setTab('payments')}>Payments</button><button aria-pressed={tab === 'documents'} className={tab === 'documents' ? 'active' : ''} onClick={() => setTab('documents')}>Documents</button><button aria-pressed={tab === 'activity'} className={tab === 'activity' ? 'active' : ''} onClick={() => setTab('activity')}>Activity</button></div>{tab === 'bills' ? detailsLoading ? <Loading label="Loading bill history..." /> : billsFailed ? <EmptyState title="Bills could not be loaded" description="The bill history is unavailable right now. Try again in a moment." /> : bills.length === 0 ? <EmptyState title="No bills yet" description="Create a bill for this customer to begin their history." action="Create bill" href={`/bills/new?customer=${customer.id}`} /> : <><div className="table-scroll"><table className="customer-bill-table"><thead><tr><th>Bill no.</th><th>Date</th><th>Paid on</th><th>Total</th><th className="num stat-pending">Remaining</th><th>Deadline</th><th>Payment</th></tr></thead><tbody>{bills.map(b => {
      const termDays = customer?.payment_term_days ?? organization?.payment_term_days ?? 45
      const dl = paymentDeadline(b.bill_date, termDays)
      const overdue = daysOverdue(b, today(), termDays)
      return (
        <tr key={b.id}>
          <td><Link className="table-primary" to={`/bills/${b.id}`}>{b.bill_number}</Link></td>
          <td>{displayDate(b.bill_date)}</td>
          <td>{(() => { const entries = paidOn.get(b.id); return entries?.length ? <div className="paid-on-stack">{entries.map((p, i) => <div key={i}><span className="muted">{displayDate(p.date)}</span> · {money(p.amount)}</div>)}</div> : <span className="muted">—</span> })()}</td>
          <td className="amount">{money(b.grand_total)}</td>
          <td className="num stat-pending">{money(b.remaining_amount ?? 0)}</td>
          <td>{overdue > 0 ? <span className="status status-danger">Overdue · {displayDate(dl)}</span> : <span className={overdue === 0 && b.payment_status !== 'paid' ? 'muted' : ''}>{displayDate(dl)}</span>}</td>
          <td><Status value={b.payment_status} /></td>
        </tr>
      )
    })}</tbody></table></div><Pagination page={page} count={count} size={size} onChange={setPage} /></> : tab === 'products' ? detailsLoading ? <Loading label="Loading product history..." /> : productsFailed ? <EmptyState title="Products could not be loaded" description="The purchase history is unavailable right now. Try again in a moment." /> : products.length === 0 ? <EmptyState title="No products purchased" description="Product history appears when bills are saved." /> : <div className="table-scroll"><table><thead><tr><th>Code</th><th>Product</th><th>Quantity</th><th>Total</th><SortableTh label="Last purchased" active direction={lastPurchasedDir} onToggle={() => setLastPurchasedDir(d => d === 'asc' ? 'desc' : 'asc')} /></tr></thead><tbody>{[...products].sort((a, b) => lastPurchasedDir === 'asc' ? a.last_purchased.localeCompare(b.last_purchased) : b.last_purchased.localeCompare(a.last_purchased)).map(p => <tr key={`${p.product_id ?? 'adhoc'}-${p.product_name}`}><td className="mono">{p.product_id && p.product_code ? <Link className="table-primary" to={`/products/${p.product_id}`}>{p.product_code}</Link> : (p.product_code || '—')}</td><td>{p.product_id ? <Link className="table-primary" to={`/products/${p.product_id}`}>{p.product_name}</Link> : p.product_name}</td><td>{p.quantity}</td><td>{money(p.total_amount)}</td><td>{displayDate(p.last_purchased)}</td></tr>)}</tbody></table></div> : tab === 'payments' ? detailsLoading ? <Loading label="Loading payments..." /> : paymentsFailed ? <EmptyState title="Payments could not be loaded" description="The payment history is unavailable right now. Try again in a moment." /> : payments.length === 0 ? <EmptyState title="No payments yet" description="Payments recorded against this customer's bills will appear here, newest first." action="Create bill" href={`/bills/new?customer=${customer.id}`} /> : <><div className="table-scroll"><table><thead><tr><th>Paid on</th><th>Bill no.</th><th>Bill date</th><th>Status</th><th>Total</th><th>Remaining</th><th className="num">Paid</th><th>Method</th><th>Reference</th></tr></thead><tbody>{paymentsPaged.pageRows.map(p => <tr key={`${p.receipt_id}-${p.bill_id}`}><td>{displayDate(p.payment_date)}</td><td><Link className="table-primary mono" to={`/bills/${p.bill_id}`}>{p.bill_number}</Link>{p.backfilled && <span className="muted"> (opening)</span>}</td><td>{displayDate(p.bill_date)}</td><td><Status value={p.payment_status} /></td><td>{money(p.grand_total)}</td><td className="stat-pending">{money(p.remaining_amount)}</td><td className="num stat-paid">{money(p.allocated)}</td><td>{p.payment_method ? p.payment_method.replace(/_/g, ' ') : '—'}</td><td>{p.reference || '—'}</td></tr>)}</tbody></table></div>{payments.length > adjSize && <Pagination page={paymentsPaged.current} count={payments.length} size={adjSize} onChange={setPaymentsPage} />}</> : tab === 'documents' ? detailsLoading ? <Loading label="Loading documents..." /> : documentsFailed ? <EmptyState title="Documents could not be loaded" description="The document list is unavailable right now. Try again in a moment." /> : documents.length === 0 ? <EmptyState title="No documents" description="Scan or attach a paper bill on a bill page and it appears here." /> : <div className="table-scroll"><table><thead><tr><th>Bill no.</th><th>Date</th><th>File</th><th>Type</th><th>Size</th></tr></thead><tbody>{documents.map(d => <tr key={`${d.bill_number}-${d.file_path}`}><td className="table-primary mono">{d.bill_number}</td><td>{displayDate(d.bill_date)}</td><td>{d.file_name || '—'}</td><td>{d.mime_type || '—'}</td><td>{d.size_bytes == null ? '—' : `${Math.max(1, Math.round(d.size_bytes / 1024))} KB`}</td></tr>)}</tbody></table></div> : detailsLoading ? <Loading label="Loading activity..." /> : activityFailed ? <EmptyState title="Activity could not be loaded" description="The audit trail is unavailable right now, or your role cannot read it (only an administrator can)." /> : activity.length === 0 ? <EmptyState title="No activity yet" description="Changes to this customer and its bills appear in the audit trail." /> : <div className="table-scroll"><table><thead><tr><th>Time</th><th>Action</th><th>Table</th><th>Record</th></tr></thead><tbody>{activity.map(a => <tr key={a.id}><td>{displayDate(a.created_at)} · {new Date(a.created_at).toLocaleTimeString('en-IN')}</td><td><span className="status status-warning">{a.action}</span></td><td>{a.table_name}</td><td className="mono">{a.record_id ? a.record_id.slice(0, 8) : '—'}</td></tr>)}</tbody></table></div>}</Card>    {payOpen && <BulkPayDialog customer={customer} busy={payBusy} error={payError} result={paySummary} onClose={() => { setPayOpen(false); setPaySummary(null); setPayError('') }} onSubmit={(input) => void recordBulkPayment(input)} />}
    {edit && <CustomerForm customer={customer} onClose={() => setEdit(false)} onSaved={value => { setCustomer(value); setEdit(false) }} />}
  </>
}

/**
 * Record a bulk payment against a customer's open bills.
 *
 * The operator types the amount that came in, the date it came in on, and the
 * method. The database (bulk_pay_customer_bills, migration 0108) walks the
 * customer's open bills oldest-first and draws the amount down against them:
 * each bill becomes paid, partial, or is left unpaid, and whatever is left is
 * held as an advance. Nothing is auto-deducted from future bills - the advance
 * is shown on the customer profile and on any new bill, and the operator
 * applies it when a bill is raised.
 */
function BulkPayDialog({
  customer,
  busy,
  error,
  result,
  onClose,
  onSubmit,
}: {
  customer: Customer
  busy: boolean
  error: string
  result: BulkPayResult | null
  onClose: () => void
  onSubmit: (input: { amount: number; payment_date: string; payment_method: string | null; notes: string | null }) => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => { ref.current?.showModal(); return () => ref.current?.close() }, [])
  const [amount, setAmount] = useState('')
  const [date, setDate] = useState(today())
  const [method, setMethod] = useState<Bill['payment_method'] | null>(null)
  const [notes, setNotes] = useState('')
  const canSubmit = Number(amount) > 0 && date !== '' && !busy

  function submit() {
    if (!canSubmit) return
    onSubmit({
      amount: Number(amount),
      payment_date: date,
      payment_method: method,
      notes: notes.trim() || null,
    })
  }

  return (
    <dialog ref={ref} className="modal" aria-labelledby="bulk-pay-title" onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); submit() }}>
        <div className="modal-header">
          <div><div className="eyebrow">CUSTOMER PROFILE</div><h2 id="bulk-pay-title">Record payment — {customer.name}</h2></div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close">×</button>
        </div>
        <p className="muted">
          The amount is allocated across the customer's open bills <strong>oldest first</strong>. Each
          bill is marked paid, partial, or left unpaid as the money covers it. Whatever is left after
          every open bill is settled is held as an <strong>advance</strong> against the next bill.
        </p>
        {result && (
          <div className="bulk-pay-result">
            <p><strong>{money(result.amount)}</strong> allocated across {result.bills_affected} bill{result.bills_affected === 1 ? '' : 's'} ({result.fully_paid} paid in full, {result.partially_paid} partial).</p>
            {result.advance > 0 && <p className="muted">{money(result.advance)} held as an advance. Total advance on file: {money(result.advance_balance)}.</p>}
          </div>
        )}
        <div className="form-grid">
          <Field label="Amount received" required value={amount} onChange={(e) => setAmount(e.target.value)} type="number" min="0.01" step="0.01" placeholder="e.g. 50000" />
          <DateField label="Payment date" value={date} onChange={setDate} />
          <label className="field"><span>Payment method</span><div className="field-input"><select value={method ?? ''} onChange={(e) => setMethod((e.target.value || null) as Bill['payment_method'] | null)}><option value="">Not recorded</option><option value="cash">Cash</option><option value="upi">UPI</option><option value="card">Card</option><option value="bank_transfer">Bank transfer</option><option value="cheque">Cheque</option><option value="other">Other</option></select></div></label>
          <Field label="Note (optional)" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="e.g. UPI transfer from Acme Ltd." />
        </div>
        {error && <p role="alert" className="error-box">{error}</p>}
        <div className="modal-actions">
          <Button variant="primary" type="submit" disabled={!canSubmit}>{busy ? 'Recording...' : 'Record payment'}</Button>
          {result && !busy && <Button variant="secondary" type="button" onClick={onClose}>Done</Button>}
          <Button variant="ghost" type="button" onClick={onClose}>Cancel</Button>
        </div>
      </form>
    </dialog>
  )
}
