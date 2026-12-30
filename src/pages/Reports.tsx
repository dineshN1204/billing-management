import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { Card, DateField, EmptyState, Loading, PageTitle, Pagination, SelectField, Status } from '../components/ui'
import { useAuth } from '../lib/auth'
import { displayDate, explainError, financialYear, money, today, monthBounds, reportPeriodRange, type ReportPeriod } from '../lib/format'
import { db } from '../lib/db'
import { settle } from '../lib/async'
import { billRemaining, daysOverdue, paymentDeadline } from '../lib/calculations'
import type { Bill } from '../lib/types'

type Summary = { taxable: number; cgst: number; sgst: number; igst: number; total_gst: number; cess: number; sales: number; bills: number; pending: number }

export function Reports() {
  const { organization } = useAuth()
  const current = new Date()
  const fyStart = current.getMonth() < 3 ? current.getFullYear() - 1 : current.getFullYear()
  const [start, setStart] = useState(`${fyStart}-04-01`)
  const [end, setEnd] = useState(today())
  const [period, setPeriod] = useState<ReportPeriod>('fy')
  const [selectedMonth, setSelectedMonth] = useState<{ year: number; month: number } | null>(null)
  const [summary, setSummary] = useState<Summary | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  // The bills inside the selected period, fetched with the same From/To that
  // drives report_summary, plus their customer terms (for deadlines) and
  // paid-on ledger entries (for the stacked payment dates).
  const [reportBills, setReportBills] = useState<Bill[]>([])
  const [reportCount, setReportCount] = useState(0)
  const [reportPage, setReportPage] = useState(1)
  const [customerTerms, setCustomerTerms] = useState<Map<string, number | null>>(new Map())
  const [paidOn, setPaidOn] = useState<Map<string, string>>(new Map())
  const termFor = (bill: { customer_id: string }) => customerTerms.get(bill.customer_id) ?? organization?.payment_term_days ?? 45
  useEffect(() => { setReportPage(1) }, [start, end])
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
    // Clear the previous result before validating the range. The old guard returned
    // early and left the last period's figures on screen with no explanation, so
    // clearing the "From" date silently kept showing the old totals.
    setSummary(null)
    if (!start || !end || start > end) { setError(''); setLoading(false); setReportBills([]); setReportCount(0); return }
    let active = true
    setLoading(true)
    void settle(() => db.rpc('report_summary', { org_id: organization.id, start_date: start, end_date: end })).then(result => {
      if (!active) return
      if (!result.ok) { setError(explainError(result.error, 'The report could not be generated.')); setLoading(false); return }
      if (result.value.error) { setError(explainError(result.value.error, 'The report could not be generated.')); setLoading(false); return }
      // Keep the server's own wording where it is actionable, instead of the fixed
      // "could not be generated" sentence that hid the real cause.
      setError('')
      setSummary(result.value.data as Summary | null)
      setLoading(false)
    })
    // The bill rows for the same period, so the tiles can be checked against
    // the bills they claim to total. Same organisation, same deleted filter
    // and same inclusive bill_date range as report_summary.
    void db.from('bills').select('*', { count: 'exact' }).eq('organization_id', organization.id).is('deleted_at', null)
      .gte('bill_date', start).lte('bill_date', end).order('bill_date', { ascending: false })
      .range((reportPage - 1) * 20, reportPage * 20 - 1)
      .then(({ data, count }) => {
        if (!active) return
        setReportBills((data ?? []) as Bill[])
        setReportCount(count ?? 0)
      }, () => { if (active) { setReportBills([]); setReportCount(0) } })
    return () => { active = false }
  }, [organization, start, end, reportPage])

  // Paid-on ledger entries for the bills on screen, stacked in the table the
  // same way the Bills list shows them.
  useEffect(() => {
    if (!reportBills.length || !organization) { setPaidOn(new Map()); return }
    let active = true
    void db.from('payment_receipts').select('bill_id, payment_date, amount')
      .eq('organization_id', organization.id).in('bill_id', reportBills.map(b => b.id)).order('payment_date', { ascending: false })
      .then(({ data }) => {
        if (!active) return
        const map = new Map<string, string>()
        for (const row of (data ?? []) as Array<{ bill_id: string; payment_date: string; amount: number }>) {
          const text = `${displayDate(row.payment_date)} · ${money(row.amount)}`
          map.set(row.bill_id, map.has(row.bill_id) ? `${map.get(row.bill_id)}; ${text}` : text)
        }
        setPaidOn(map)
      }, () => { if (active) setPaidOn(new Map()) })
    return () => { active = false }
  }, [reportBills, organization])

  const applyPeriod = (next: ReportPeriod) => {
    setPeriod(next)
    if (next === 'custom') return
    if (next === 'month') {
      const todayIso = today()
      const year = Number(todayIso.slice(0, 4))
      const month = Number(todayIso.slice(5, 7))
      setSelectedMonth({ year, month })
      const range = monthBounds(`${year}-${String(month).padStart(2, '0')}`)
      if (range) { setStart(range.start); setEnd(range.end) }
    } else {
      setSelectedMonth(null)
      const range = reportPeriodRange(next)
      setStart(range.start)
      setEnd(range.end)
    }
  }

  return (
    <>
      <PageTitle
        eyebrow="BUSINESS INTELLIGENCE"
        title="Reports"
        description="Figures come directly from verified database records, not a browser-side approximation."
      />
      <Card className="report-filter">
        <SelectField label="Period" value={period} onChange={e => applyPeriod(e.target.value as ReportPeriod)}>
          <option value="fy">This financial year</option>
          <option value="month">Month</option>
          <option value="last_7">Last 7 days</option>
          <option value="last_15">Last 15 days</option>
          <option value="last_30">Last 30 days</option>
          <option value="custom">Custom dates</option>
        </SelectField>
        <DateField label="From" value={start} onChange={iso => { setStart(iso); setPeriod('custom') }} />
        <DateField label="To" value={end} onChange={iso => { setEnd(iso); setPeriod('custom') }} />
        <div>
          <span className="eyebrow">PERIOD</span>
          <p>Indian financial year {financialYear(start)}</p>
        </div>
        {period === 'month' && (
          <label className="field"><span>Month</span><div className="field-input"><input type="month" aria-label="Month" value={selectedMonth ? `${selectedMonth.year}-${String(selectedMonth.month).padStart(2, '0')}` : ''} onChange={e => {
            const value = e.target.value
            if (!/^\d{4}-\d{2}$/.test(value)) return
            setSelectedMonth({ year: Number(value.slice(0, 4)), month: Number(value.slice(5, 7)) })
            const range = monthBounds(value)
            if (range) { setStart(range.start); setEnd(range.end) }
          }} /></div><small>Any month, any year — the From and To dates follow it.</small></label>
        )}
      </Card>
      {start > end && <p role="alert" className="error-box">The start date must be on or before the end date.</p>}
      {error && <p role="alert" className="error-box">{error}</p>}
      {loading ? <Loading label="Generating report..." /> : summary && (
        <>
          <div className="stat-grid top-gap">
            <Card className="stat"><span>Sales</span><strong>{money(summary.sales)}</strong></Card>
            <Card className="stat"><span>Bills</span><strong>{summary.bills}</strong></Card>
            <Card className="stat"><span>Outstanding</span><strong>{money(summary.pending)}</strong><small>Remaining on this period's unpaid and partly paid bills</small></Card>
          </div>
          <Card className="detail-card top-gap">
            <h2>Bills in this period</h2>
            <p className="muted">{reportCount} bill{reportCount === 1 ? '' : 's'} between {displayDate(start)} and {displayDate(end)} — the same bills the tiles above total.</p>
            {reportBills.length === 0 ? <EmptyState title="No bills in this period" description="No bills were raised between the selected dates." /> : (<>
              <div className="table-scroll"><table>
                <thead><tr><th>Bill no.</th><th>Date</th><th>Customer</th><th>Paid on</th><th className="num">Total</th><th className="num">Remaining</th><th>Deadline</th><th>Payment</th></tr></thead>
                <tbody>{reportBills.map(b => {
                  const overdue = daysOverdue(b, today(), termFor(b))
                  return <tr key={b.id}>
                    <td><Link className="table-primary" to={`/bills/${b.id}`}>{b.bill_number}</Link></td>
                    <td>{displayDate(b.bill_date)}</td>
                    <td><Link to={`/customers/${b.customer_id}`}>{b.customer_name}</Link></td>
                    <td>{paidOn.get(b.id) ? paidOn.get(b.id)!.split('; ').map((t, i) => <div key={i}>{t}</div>) : <span className="muted">—</span>}</td>
                    <td className="num">{money(b.grand_total)}</td>
                    <td className="num">{money(billRemaining(b))}</td>
                    <td><span className={overdue > 0 ? 'stat-pending' : 'muted'}>{displayDate(paymentDeadline(b.bill_date, termFor(b)))}</span></td>
                    <td>{overdue > 0 ? <Status value="overdue" label={`Overdue · ${overdue}d`} /> : <Status value={b.payment_status} />}</td>
                  </tr>
                })}</tbody>
              </table></div>
              <Pagination page={reportPage} count={reportCount} size={20} onChange={setReportPage} />
            </>)}
          </Card>
          <div className="two-column top-gap">
            <Card className="detail-card">
              <h2>GST breakdown</h2>
              <dl className="detail-list">
                <dt>Taxable amount</dt><dd>{money(summary.taxable)}</dd><dt>CGST</dt><dd>{money(summary.cgst)}</dd><dt>SGST</dt><dd>{money(summary.sgst)}</dd><dt>IGST</dt><dd>{money(summary.igst)}</dd><dt>Total GST</dt><dd><strong>{money(summary.total_gst)}</strong></dd>
                {summary.cess > 0 && (<><dt>Cess</dt><dd>{money(summary.cess)}</dd><dt>Tax payable (GST + cess)</dt><dd><strong>{money(summary.total_gst + summary.cess)}</strong></dd></>)}
              </dl>
            </Card>
            <Card className="detail-card">
              <h2>Explore records</h2>
              <p>Use the bill list to filter by financial year or payment status, and customer profiles to see purchase history.</p>
              <div className="quick-links">
                <Link to="/bills">Browse bills →</Link>
                <Link to="/customers">Customer history →</Link>
                <Link to="/products">Product catalog →</Link>
              </div>
            </Card>
          </div>
        </>
      )}
    </>
  )
}