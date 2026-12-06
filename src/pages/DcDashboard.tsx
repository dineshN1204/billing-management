import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { ArrowUpRight, Plus, Truck } from 'lucide-react'
import { Button, Card, EmptyState, Loading, PageTitle, Status, OutwardStatus } from '../components/ui'
import { useAuth } from '../lib/auth'
import { dcApi } from '../lib/dc-api'
import type { DcStatus, DcSummary } from '../lib/dc-types'
import { qty } from '../lib/dc-quantities'
import { challanPath } from '../lib/navigation'
import { describeError, displayDate } from '../lib/format'
import type { DcListRow } from '../lib/dc-api'

/**
 * The DC dashboard answers the questions a stores clerk actually asks at the
 * start of a shift: what came in, what is waiting to be inspected, what is still
 * sitting at a vendor, and what has been rejected but not yet returned.
 */
/** Keeps the reason a read failed, so the banner can say which one it was. */
function describe(cause: unknown): string {
  return describeError(cause, 'Dashboard data is unavailable.')
}

export function DcDashboard() {
  const { organization } = useAuth()
  const [summary, setSummary] = useState<DcSummary | null>(null)
  const [recent, setRecent] = useState<DcListRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!organization) return
    let active = true
    setLoading(true)
    void (async () => {
      // Settled rather than all, and one report per box rather than one report
      // for the page: the two reads below are independent, and a single one of
      // them failing used to throw the other away and blank the dashboard.
      const [summaryPart, recentPart] = await Promise.allSettled([
        dcApi.dashboard(organization.id),
        dcApi.register(organization.id),
      ])
      if (!active) return
      const failures: string[] = []
      if (summaryPart.status === 'fulfilled') setSummary(summaryPart.value)
      else failures.push(describe(summaryPart.reason))

      if (recentPart.status === 'fulfilled') setRecent(recentPart.value.slice(0, 8))
      else failures.push(describe(recentPart.reason))
      setError(failures.join(' · '))
      setLoading(false)
    })()
    return () => { active = false }
  }, [organization, attempt])

  if (loading) return <Loading label="Loading DC dashboard..." />

  return (
    <>
      <PageTitle
        eyebrow="DELIVERY CHALLANS"
        title="Material movements"
        description={`Inward receipts, outward dispatches, inspections and pending material${organization?.name ? ` · ${organization.name}` : ''}.`}
        action={organization?.role !== 'viewer' && (
          <div className="inline-actions">
            <Link className="button button-secondary" to="/dc/inward/new"><Plus size={16} /> Inward</Link>
            <Link className="button button-primary" to="/dc/outward/new"><Truck size={16} /> Outward</Link>
          </div>
        )}
      />

      {error && (
        <div role="alert" className="error-box">
          {error}
          <Button variant="secondary" onClick={() => setAttempt(n => n + 1)}>Retry</Button>
        </div>
      )}

      <div className="stat-grid dashboard-stats">
        <Card className="stat">
          <span>Inward this month</span>
          <strong>{summary?.inward_this_month ?? 0}</strong>
          <Link to="/dc/inward">Open register <ArrowUpRight size={14} /></Link>
        </Card>
        <Card className="stat">
          <span>Customer deliveries open</span>
          <strong>{summary?.outward_customer_open ?? 0}</strong>
          <Link to="/dc/outward">Open register <ArrowUpRight size={14} /></Link>
        </Card>
        <Card className="stat">
          <span>Rejection Report</span>
          <strong>{qty(summary?.rejections_this_month ?? 0)}</strong>
          <small>{summary?.machining_results_recorded ?? 0} result(s) recorded to date</small>
          <Link to="/dc/reports">Reports <ArrowUpRight size={14} /></Link>
        </Card>
      </div>

      <div className="section-header top-gap">
        <h2>Recent challans</h2>
        <Link className="text-link" to="/dc/all">View all →</Link>
      </div>
      <Card>
        {recent.length === 0 ? (
          <EmptyState
            title="No challans yet"
            description="Start by recording an inward delivery challan for material received today."
            action={organization?.role !== 'viewer' ? 'Create inward DC' : undefined}
            href="/dc/inward/new"
          />
        ) : (
          <div className="table-scroll">
            <table>
              <thead><tr><th>DC number</th><th>Type</th><th>Date</th><th>Party</th><th className="num">Quantity</th><th>Status</th></tr></thead>
              <tbody>
                {recent.map(row => (
                  <tr key={row.id}>
                    <td>
                      <Link
                        className="table-primary"
                        to={challanPath(row.id, String(row.dc_type))}
                      >{row.dc_number}</Link>
                    </td>
                    <td>{row.dc_type.replaceAll('_', ' ')}</td>
                    <td>{displayDate(row.dc_date)}</td>
                    <td>{row.party_name}</td>
                    <td className="num">{qty(row.total_quantity)}</td>
                    <td>
                      {row.dc_type === 'outward_customer'
                        ? <OutwardStatus value={row.status as DcStatus} />
                        : <Status value={row.status} />}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  )
}