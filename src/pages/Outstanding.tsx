import { useEffect, useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { SortableTh } from '../components/SortableTh'
import { useAuth } from '../lib/auth'
import { db } from '../lib/db'
import { settle } from '../lib/async'
import { PageTitle, Card, DateField, Loading, Pagination, EmptyState, Status } from '../components/ui'
import { billRemaining, daysOverdue } from '../lib/calculations'
import { displayDate, friendlyError, money, today } from '../lib/format'
import type { Bill } from '../lib/types'

const size = 20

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

export function Outstanding() {
  const { organization } = useAuth()
  const [searchParams] = useSearchParams()
  const overdueMode = searchParams.get('overdue') === '1'
  const [rows, setRows] = useState<Bill[]>([])
  const [overdueRows, setOverdueRows] = useState<OverdueRow[]>([])
  const [page, setPage] = useState(1)
  const [count, setCount] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  /** The sort order for the Date column: newest first by default. */
  const [dateDir, setDateDir] = useState<'asc' | 'desc'>('desc')
  const year = new Date().getFullYear()
  const currentFyStart = new Date().getMonth() < 3 ? `${year - 1}-04-01` : `${year}-04-01`
  const [customerTerms, setCustomerTerms] = useState<Map<string, number | null>>(new Map())
  const termFor = (bill: { customer_id: string }) => customerTerms.get(bill.customer_id) ?? organization?.payment_term_days ?? 45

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

  // Total across the page actually on screen. It is labelled "in view" because the
  // list is paginated - presenting a page subtotal as the company total would be
  // as misleading as showing nothing.
  //
  // What is summed is what is owed, not what was invoiced. A bill with most of
  // it received still showed its whole total here, which overstated the
  // receivables by everything the customers had already paid.
  const pageTotal = rows.reduce((sum, b) => sum + billRemaining(b), 0)

  // The overdue list comes from an RPC (not a query we can order), so the date
  // sort is applied here in memory before the table renders.
  const sortedOverdue = useMemo(() => {
    const arr = [...overdueRows]
    arr.sort((a, b) => dateDir === 'asc'
      ? a.bill_date.localeCompare(b.bill_date)
      : b.bill_date.localeCompare(a.bill_date))
    return arr
  }, [overdueRows, dateDir])

  useEffect(() => {
    if (!organization) return
    let active = true
    setLoading(true)
    if (overdueMode) {
      void settle(() => db.rpc('overdue_bills', { org_id: organization.id })).then(result => {
        if (!active) return
        if (!result.ok) { setError(friendlyError(result.error)); setLoading(false); return }
        if (result.value.error) { setError(friendlyError(result.value.error)); setLoading(false); return }
        setOverdueRows((result.value.data ?? []) as OverdueRow[])
        setCount((result.value.data ?? []).length)
        setError('')
        setLoading(false)
      })
      return () => { active = false }
    }
    let query = db
      .from('bills')
      .select('*', { count: 'exact' })
      .eq('organization_id', organization.id)
      .is('deleted_at', null)
      .in('payment_status', ['unpaid', 'partial'])
    if (from) query = query.gte('bill_date', from)
    if (to) query = query.lte('bill_date', to)
    query
      .order('bill_date', { ascending: dateDir === 'asc' })
      .range((page - 1) * size, page * size - 1)
    void settle(() => query).then(result => {
        if (!active) return
        if (!result.ok) { setError(friendlyError(result.error)); setLoading(false); return }
        if (result.value.error) { setError(friendlyError(result.value.error)); setLoading(false); return }
        setRows((result.value.data ?? []) as Bill[])
        setCount(result.value.count ?? 0)
        setError('')
        setLoading(false)
      })
    return () => { active = false }
  }, [organization, page, from, to, overdueMode, dateDir])

  return (
    <div className="outstanding-page">
      <PageTitle eyebrow="REPORTS" title={overdueMode ? 'Overdue bills' : 'Outstanding bills'} description={overdueMode ? 'Bills that crossed their payment deadline and are still open' : 'What the customers still owe, bill by bill'} />
      {!overdueMode && (
        <Card className="report-filter outstanding-filter">
          <DateField label="From" value={from} onChange={(v) => { setFrom(v); setPage(1) }} />
          <DateField label="To" value={to} onChange={(v) => { setTo(v); setPage(1) }} />
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="button button-secondary" onClick={() => { setFrom(currentFyStart); setTo(today()); setPage(1) }}>Current FY</button>
            <button className="button button-secondary" onClick={() => { setFrom(''); setTo(''); setPage(1) }}>Clear filters</button>
          </div>
        </Card>
      )}
      <Card>
        {error && <p role="alert" className="error-box">{error}</p>}
        {loading ? <Loading label={overdueMode ? 'Loading overdue bills...' : 'Loading outstanding bills...'} /> : overdueMode ? (overdueRows.length === 0 ? (
          <EmptyState title="No overdue bills" description="Every bill is within its payment deadline." />
        ) : (
          <>
            <div className="outstanding-summary">
              <div><span>Overdue bills</span><strong>{count}</strong></div>
              <div><span>Total outstanding</span><strong>{money(overdueRows.reduce((sum, r) => sum + r.remaining_amount, 0))}</strong></div>
              <div><span>Oldest overdue</span><strong>{displayDate(overdueRows[overdueRows.length - 1]?.deadline ?? '')}</strong></div>
            </div>
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Bill no.</th>
                    <SortableTh label="Date" active direction={dateDir} onToggle={() => setDateDir(d => d === 'asc' ? 'desc' : 'asc')} />
                    <th>Customer</th>
                    <th>GSTIN</th>
                    <th>Total</th>
                    <th>Outstanding</th>
                    <th>Deadline</th>
                    <th>Overdue</th>
                  </tr>
                </thead>
                <tbody>
                  {sortedOverdue.map((b) => (
                    <tr key={b.bill_id}>
                      <td><Link className="table-primary" to={`/bills/${b.bill_id}`}>{b.bill_number}</Link></td>
                      <td>{displayDate(b.bill_date)}</td>
                      <td><Link to={`/customers/${b.customer_id}`}>{b.customer_name}</Link></td>
                      <td className="mono">{b.customer_gstin || '—'}</td>
                      <td className="amount">{money(b.grand_total)}</td>
                      <td className="amount">{money(b.remaining_amount)}</td>
                      <td>{displayDate(b.deadline)}</td>
                      <td><Status value="overdue" label={`${b.days_overdue} day${b.days_overdue === 1 ? '' : 's'}`} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )) : rows.length === 0 ? (
          <EmptyState title="No outstanding bills" description="All invoices are settled for this period." />
        ) : (
          <>
            {/* The page is called "Outstanding" but showed no total. The figure a
                receivables screen exists to answer is the aggregate. */}
            <div className="outstanding-summary">
              <div><span>Bills in view</span><strong>{count}</strong></div>
              <div><span>Outstanding in view</span><strong>{money(pageTotal)}</strong></div>
              <div><span>Oldest in view</span><strong>{displayDate(rows[rows.length - 1]?.bill_date ?? '')}</strong></div>
            </div>
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Bill no.</th>
                    <SortableTh label="Date" active direction={dateDir} onToggle={() => setDateDir(d => d === 'asc' ? 'desc' : 'asc')} />
                    <th>Customer</th>
                    <th>GSTIN</th>
                    <th>Total</th>
                    <th>Outstanding</th>
                    <th>Payment</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((b) => {
                    const overdue = daysOverdue(b, today(), termFor(b))
                    return (
                      <tr key={b.id}>
                        <td><Link className="table-primary" to={`/bills/${b.id}`}>{b.bill_number}</Link></td>
                        <td>{displayDate(b.bill_date)}</td>
                        <td><Link to={`/customers/${b.customer_id}`}>{b.customer_name}</Link></td>
                        <td className="mono">{b.customer_gstin || '—'}</td>
                        <td className="amount">{money(b.grand_total)}</td>
                        <td className="amount">{money(billRemaining(b))}</td>
                        <td>{overdue > 0 ? <Status value="overdue" label={`Overdue · ${overdue}d`} /> : <span className="status status-warning">{b.payment_status}</span>}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
            <Pagination page={page} count={count} size={size} onChange={setPage} />
          </>
        )}
      </Card>
    </div>
  )
}
