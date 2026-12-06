import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { ArrowLeft, Ban, Download, Printer, Receipt, Truck } from 'lucide-react'
import { Button, Card, DateField, EmptyState, Field, Loading, PageTitle, SelectField, Status, JobStatus, TextArea, OutwardStatus } from '../components/ui'
import { DcPaper } from '../components/DcPaper'
import { useAuth } from '../lib/auth'
import { dcApi, loadDcBundle } from '../lib/dc-api'
import { DC_TYPE_LABEL, DISPOSITION_LABEL, type DcBundle, type DcDocument, type DcItem, type DcJobProgressRow, type DcStatus, type DcType } from '../lib/dc-types'
import {
  mergeMachiningRows, parseQty, pendingReturn, qty,
  type MachiningMergeRow,
} from '../lib/dc-quantities'
import { displayDate, displayDateTime, explainError, friendlyError, today } from '../lib/format'
import { db } from '../lib/db'
import { settle } from '../lib/async'

const listPathFor = (type: DcType) => (type === 'inward' ? '/dc/inward' : '/dc/outward')

type Panel = 'receipt' | 'inspection' | 'dispatch' | 'machining' | 'cancel'

export function DcDetail() {
  const { id } = useParams()
  const { organization } = useAuth()
  const navigate = useNavigate()
  const [bundle, setBundle] = useState<DcBundle | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [panel, setPanel] = useState<Panel | null>(null)
  // Pending (unsaved) machining rows from the Record Machining Result panel,
  // so the preview and PDF show what the operator typed before saving.
  const [pendingMachining, setPendingMachining] = useState<MachiningMergeRow[]>([])
  // Derived by the database, never stored: how far the job on an inward challan
  // has got. Deliberately separate from `doc.status`, which on an inward challan
  // means the receipt lifecycle rather than the work.
  const [progress, setProgress] = useState<DcJobProgressRow[]>([])
  // The outward challans made from this inward challan, so the pair can be
  // read from the inward side without opening the other document.
  const [outwardChallans, setOutwardChallans] = useState<Array<{
    dc_id: string; dc_number: string; dc_date: string; dc_status: string
    line_count: number; total_dispatched: number; total_delivered: number
  }>>([])

  // Whether every dispatched line on this outward challan is already billed,
  // so "Bill this challan" can be disabled once nothing is left to bill.
  const [fullyBilled, setFullyBilled] = useState(false)

  const readOnly = organization?.role === 'viewer'
  const doc = bundle?.document

  const jobSummary = progress.find(row => row.scope === 'document') ?? null
  const jobLines = progress.filter(row => row.scope === 'line')

  // Every customer DC number this challan touches, from both directions. Falls
  // back to deriving them here so a challan loaded before the resolver was
  // available still shows them rather than a blank.
  const customerDcNumbers = bundle?.customer_dc_numbers?.length
    ? bundle.customer_dc_numbers
    : [...new Set((bundle?.items ?? []).flatMap(item =>
      [item.customer_dc_number, item.source_inward_customer_dc_number]
        .filter((value): value is string => Boolean(value && value.trim())),
    ))].sort((a, b) => a.localeCompare(b))

  // A reload token, so a slow response from a challan the user has already
// navigated away from cannot overwrite the one now on screen.
const loadToken = useRef(0)

  const reload = useCallback(async () => {
    if (!id || !organization) return
    const token = ++loadToken.current
    const result = await settle(() => loadDcBundle(id, organization.id))
    if (token !== loadToken.current) return
    if (!result.ok) { setError(explainError(result.error, 'The challan could not be loaded.')); setLoading(false); return }
    const { bundle: data, partialErrors } = result.value
    setBundle(data)
    // A challan whose lines failed to load is shown with a warning rather than as
    // an empty document, so nobody mistakes a failed read for a challan with no
    // material on it.
    if (partialErrors.length) setError(`Some of this challan could not be loaded (${partialErrors.join('; ')}).`)
    else setError('')
    if (!data) setError('Delivery challan not found, or you do not have access to it.')
    setLoading(false)
  }, [id, organization])

  useEffect(() => { setLoading(true); void reload() }, [reload])

  // Only an inward challan carries a job. `settle` rather than a bare await, so a
  // failed read cannot leave the page stuck loading - and a failure here is not
  // fatal anyway: everything below it still renders.
  useEffect(() => {
    if (!id || !organization || bundle?.document.dc_type !== 'inward') {
      setProgress([])
      return
    }
    let active = true
    void settle(() => dcApi.jobProgress(organization.id, id!))
      .then(result => { if (active) setProgress(result.ok ? result.value : []) })
    return () => { active = false }
  }, [id, organization, bundle?.document.dc_type])

  // The outward challans drawn from this inward challan. A failed read leaves
  // the list empty rather than raising on the page: an inward challan with no
  // outward challan yet is the ordinary case.
  useEffect(() => {
    if (!id || !organization || bundle?.document.dc_type !== 'inward') {
      setOutwardChallans([])
      return
    }
    let active = true
    void settle(() => dcApi.outwardsForInward(organization.id, id!))
      .then(result => { if (active) setOutwardChallans(result.ok ? result.value : []) })
    return () => { active = false }
  }, [id, organization, bundle?.document.dc_type])

  // How far the outward challan can still be billed: once every line has been
  // billed in full, "Bill this challan" is disabled.
  useEffect(() => {
    if (!id || !organization || bundle?.document.dc_type !== 'outward_customer') {
      setFullyBilled(false)
      return
    }
    let active = true
    void settle(() => dcApi.billableLines(organization.id, id))
      .then(result => {
        if (!active) return
        const lines = result.ok ? result.value : []
        setFullyBilled(lines.length > 0 && lines.every(line => (line.available_to_bill ?? 0) <= 0))
      })
    return () => { active = false }
  }, [id, organization, bundle])

  // Whether this outward challan still has something left to send:
  // declared − dispatched − rejected on any line, so a continuation outward
  // can be raised for the remainder.
  const hasRemaining = bundle?.items.some(
    item => Math.max(0, item.declared_qty - (item.qty_dispatched ?? 0) - (item.rejected_qty ?? 0)) > 0,
  ) ?? false

  /**
   * The letterhead.
   *
   * Taken from the signed-in workspace rather than read again from the
   * organizations table: the session already carries the company details, and a
   * second read could fail on its own and leave the challan printing the
   * literal string "Organization" - a wrong letterhead rather than an obvious
   * gap.
   */
  const company = useMemo(() => ({
    name: organization?.name ?? 'Organization',
    gstin: organization?.gstin ?? null,
    address: organization?.address ?? null,
    phone: organization?.phone ?? null,
    email: organization?.email ?? null,
  }), [organization])


  async function run<T>(action: () => Promise<T>, success: string) {
    // Guard on the live value. Without this a second action started while the
    // first was still in flight had its busy flag cleared by the first one's
    // finally block, re-enabling the buttons mid-submission - and setPanel(null)
    // then closed whichever panel that second action had opened.
    if (busy) return
    setBusy(true); setError(''); setNotice('')
    try {
      await action()
      setNotice(success)
      await reload()
      setPanel(null)
    } catch (cause) {
      setError(explainError(cause, friendlyError(cause)))
    } finally {
      setBusy(false)
    }
  }

  // An action button opens its panel further down the page, below the item
  // table — out of view on most screens. Scroll it into view so the next step
  // is actually seen, matching how DcItemEditor focuses a field it flags.
  const panelRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (!panel) return
    const frame = requestAnimationFrame(() => {
      panelRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' })
    })
    return () => cancelAnimationFrame(frame)
  }, [panel])

  // Errors and confirmations render in banners at the top of the page, away
  // from the panel the operator is working in. Focus and scroll to them so a
  // failure is seen rather than missed.
  const errorRef = useRef<HTMLParagraphElement | null>(null)
  const noticeRef = useRef<HTMLParagraphElement | null>(null)
  useEffect(() => {
    const el = error ? errorRef.current : notice ? noticeRef.current : null
    if (!el) return
    el.focus()
    el.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [error, notice])

  // A fully delivered outward challan can still be reopened when finished pieces
  // from its inward lines are sitting at the plant: Dispatch is always shown,
  // and re-dispatching moves the challan back to `partially_delivered`. This
  // is the number the "Against inward challans" table shows per line, summed so
  // the notice can name it.
  const reopenablePieces = (() => {
    if (!bundle || !doc) return 0
    if (doc.dc_type !== 'outward_customer' || doc.status !== 'delivered') return 0
    return bundle.items
      .filter(item => item.source_inward_item_id && (item.source_available_qty ?? 0) > 0)
      .reduce((sum, item) => sum + (item.source_available_qty ?? 0), 0)
  })()

  if (loading) return <Loading label="Loading challan..." />
  if (!bundle || !doc) {
    return (
      <>
        <Link className="back-link" to="/dc-dashboard"><ArrowLeft size={16} /> Delivery challans</Link>
        <EmptyState title="Challan not found" description="It may have been removed, or it belongs to another workspace." action="Back to DC dashboard" href="/dc-dashboard" />
      </>
    )
  }

  return (
    <>
      <div className="no-print dc-detail">
        <Link className="back-link" to={listPathFor(doc.dc_type)}><ArrowLeft size={16} /> {DC_TYPE_LABEL[doc.dc_type]}s</Link>
        <PageTitle
          eyebrow={DC_TYPE_LABEL[doc.dc_type].toUpperCase()}
          title={doc.dc_number}
          description={`${doc.party_name} · ${displayDate(doc.dc_date)}`}
          action={
            <div className="inline-actions">
              {doc.dc_type === 'inward' && jobSummary?.job_status && (
                <JobStatus value={jobSummary.job_status} />
              )}
              {doc.dc_type === 'outward_customer' && <OutwardStatus value={doc.status} />}
              {!readOnly && doc.status !== 'cancelled' && (
                <Link className="button button-secondary" to={`${listPathFor(doc.dc_type)}/${doc.id}/edit`}>Edit</Link>
              )}
              <Button variant="secondary" onClick={() => window.print()}><Printer size={16} /> Print</Button>
              <Button variant="secondary" onClick={() => void download()}>
                <Download size={16} /> PDF
              </Button>
            </div>
          }
        />

        {error && <p ref={errorRef} tabIndex={-1} role="alert" className="error-box">{error}</p>}
        {notice && <p ref={noticeRef} tabIndex={-1} role="status" className="success-box">{notice}</p>}

        {reopenablePieces > 0 && (
          <p className="info-box" role="status">
            This challan is delivered, but {qty(Math.round(reopenablePieces * 1000) / 1000)} finished{' '}
            {Math.round(reopenablePieces) === 1 ? 'piece' : 'pieces'} from its inward lines are still at the
            plant. Use <strong>Dispatch</strong> to send the remainder — the challan reopens as partially
            delivered, and can be confirmed and billed again.
          </p>
        )}

        <div className="dc-card-stack">
        {doc.cancel_reason && (
          <Card className="detail-card">
            <h2>Cancelled</h2>
            <p>{doc.cancel_reason}</p>
            <small>The document is kept for the record and no longer counts as a completed dispatch.</small>
          </Card>
        )}

        <div className="dc-actions">
          {doc.dc_type === 'inward' && doc.status !== 'cancelled' && (
            <>
              {/* The next step of the job: send the finished parts back. The
                  quantity typed when this inward challan was created is the
                  accepted quantity, so every line is available to dispatch
                  against as soon as the challan is saved. The outward challan
                  takes the same serial as this one and carries its customer DC
                  numbers across. */}
              {!readOnly && bundle.items.length > 0 && (
                <Button
                  variant="secondary"
                  disabled={jobSummary?.job_status === 'delivered'}
                  onClick={() => navigate(`/dc/outward/new?fromInward=${doc.id}`)}
                ><Truck size={16} /> Create outward DC</Button>
              )}
            </>
          )}
          {/* In the order the work actually happens. Machining comes first because
              it is what produces the finished quantity: 90 accepted in, 5 rejected
              in machining, 85 out. Dispatch then moves the 85 and confirm delivery
              records the customer taking them. Confirming delivery before dispatch
              is refused by the database (0025 raises NOT_DISPATCHED), so this order
              is the only one the RPCs allow. */}
          {doc.dc_type === 'outward_customer' && doc.status !== 'cancelled' && (
            <>
              {/* A continuation outward for what is still left to send: declared −
                  dispatched − rejected on any line. It takes the next number in the
                  shared inward/outward sequence (0139 → 0140), never a -2 suffix. */}
              {!readOnly && doc.status !== 'draft' && hasRemaining && (
                <Button
                  variant="secondary"
                  onClick={() => navigate(`/dc/outward/new?fromOutward=${doc.id}`)}
                ><Truck size={16} /> Create outward DC</Button>
              )}
              {/* Once there is something to invoice: finalized and not
                  cancelled, both of which the block above already guarantees.
                  The bill opens with this challan's customer, parts and
                  dispatched quantities already in it; the rates are typed,
                  because a challan records what moved, not what it cost. */}
              {!readOnly && doc.status !== 'draft' && (
                <Button
                  variant="secondary"
                  disabled={fullyBilled}
                  onClick={() => navigate(`/bills/new?dc=${doc.id}`)}
                ><Receipt size={16} /> Bill this challan</Button>
              )}
            </>
          )}

          {!readOnly && doc.status !== 'cancelled' && (
            <Button variant="danger" onClick={() => setPanel(panel === 'cancel' ? null : 'cancel')}><Ban size={16} /> Cancel</Button>
          )}
        </div>

        {doc.dc_type === 'inward' && jobSummary?.job_status && (
          <Card className="detail-card no-print">
            <div className="section-header">
              <h2>Job progress</h2>
              <JobStatus value={jobSummary.job_status} />
            </div>
            <p className="muted">
              Derived from the outward challans drawn from this one, not a stored status. The work
              reads <strong>Work in process</strong> once an outward challan exists for it, and
              <strong>Delivered</strong> once its outward challan is marked delivered.
            </p>
            {jobLines.length > 0 && (
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>Line</th><th>Customer DC</th><th>Part</th>
                      <th className="num">Accepted</th>
                      <th className="num">Machining rejection</th>
                      <th>Job</th>
                    </tr>
                  </thead>
                  <tbody>
                    {jobLines.map(row => (
                      <tr key={row.line_no}>
                        <td className="num">{row.line_no}</td>
                        <td className="mono">{row.customer_dc_number || '—'}</td>
                        <td className="table-primary">{row.part_number}</td>
                        <td className="num">{qty(row.accepted_qty)}</td>
                        <td className="num strong">{qty(row.outstanding_qty)}</td>
                        <td><JobStatus value={row.job_status ?? null} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        )}

        {doc.dc_type === 'inward' && outwardChallans.length > 0 && (
          <Card className="detail-card no-print">
            <div className="section-header"><h2>Outward challans from this one</h2></div>
            <p className="muted">
              Each of these answers this inward challan. Their numbers carry the same serial, so the
              two sit next to each other in the register: inward {doc.dc_number} is answered by an
              outward numbered after it.
            </p>
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Outward DC</th><th>Date</th><th className="num">Lines</th>
                    <th className="num">Delivered</th><th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {outwardChallans.map(challan => (
                    <tr key={challan.dc_id}>
                      <td><Link className="table-primary" to={`/dc/outward/${challan.dc_id}`}>{challan.dc_number}</Link></td>
                      <td>{displayDate(challan.dc_date)}</td>
                      <td className="num">{challan.line_count}</td>
                      <td className="num">{qty(challan.total_dispatched)}</td>
                      <td><OutwardStatus value={challan.dc_status as DcStatus} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        )}

        {doc.dc_type === 'outward_customer' && bundle.items.some(item => item.source_inward_item_id) && (
          <Card className="detail-card no-print">
            <div className="section-header"><h2>Against inward challans</h2></div>
            {customerDcNumbers.length > 0 && (
              <p>
                <strong>Customer DC{customerDcNumbers.length === 1 ? '' : 's'}:</strong>{' '}
                {customerDcNumbers.join(', ')}
              </p>
            )}
            <p className="muted">
              Filled in from the inward lines these lines were drawn from. Dispatch on this challan is
              capped at what is left of each inward line: accepted, less machining rejection, less
              what other outward challans have already taken.
            </p>
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Line</th><th>Part</th><th>Inward DC</th><th>Inward line</th>
                    <th>Customer DC</th><th className="num">Accepted there</th>
                    <th className="num">Available here</th>
                  </tr>
                </thead>
                <tbody>
                  {bundle.items.filter(item => item.source_inward_item_id).map(item => (
                    <tr key={item.id}>
                      <td className="num">{item.line_no}</td>
                      <td className="table-primary">{item.part_number}</td>
                      <td>
                        {item.source_inward_dc_id
                          ? <Link to={`/dc/inward/${item.source_inward_dc_id}`}>{item.source_inward_dc_number}</Link>
                          : '—'}
                      </td>
                      <td className="num">{item.source_inward_line_no ?? '—'}</td>
                      <td className="mono">{item.source_inward_customer_dc_number || '—'}</td>
                      <td className="num">{qty(item.source_inward_accepted_qty ?? 0)}</td>
                      <td className="num strong">{qty(item.source_available_qty ?? 0)} {item.unit}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        )}

        <div ref={panelRef}>
          {panel === 'machining' && (
            <MachiningPanel bundle={bundle} busy={busy} organizationId={organization!.id} onCancel={() => setPanel(null)} onSubmit={values => run(() => dcApi.recordMachiningBatch(organization!.id, values), 'Machining results recorded.')} setPendingMachining={setPendingMachining} />
          )}
          {panel === 'dispatch' && (
            <DispatchPanel bundle={bundle} busy={busy} organizationId={organization!.id} onCancel={() => setPanel(null)} onSubmit={values => run(() => dcApi.recordDispatch(organization!.id, values), 'Dispatch recorded.')} />
          )}

          {panel === 'cancel' && (
            <CancelPanel
              busy={busy}
              organizationId={organization!.id}
              onCancel={() => setPanel(null)}
              onSubmit={reason => run(() => dcApi.cancel(organization!.id, doc.id, reason), 'Challan cancelled and recorded in the audit trail.')}
            />
          )}
        </div>

        {doc.dc_type === 'outward_customer' && !readOnly && (
          <LinkedBills dc={doc} />
        )}

        <ItemTable bundle={bundle} />
        <Movements bundle={bundle} />
        <InspectionHistory bundle={bundle} />
        {bundle.rejections.length > 0 && <Rejections bundle={bundle} onReturn={(rejectionId, quantity) => run(() => dcApi.recordMaterialReturn(organization!.id, { rejection_id: rejectionId, returned_qty: quantity }), 'Material return recorded.')} busy={busy} readOnly={readOnly} />}
        {bundle.machining_results.length > 0 && <MachiningResults bundle={bundle} />}
        </div>
      </div>

      <DcPaper bundle={bundle} company={company} pendingMachining={pendingMachining} />
    </>
  )

  async function download() {
    setBusy(true)
    try {
      const { downloadDcPdf } = await import('../lib/dc-pdf')
      await downloadDcPdf(bundle!, company, doc!.dc_number)
    } catch (cause) {
      setError(explainError(cause, 'The PDF could not be generated.'))
    } finally {
      setBusy(false)
    }
  }
}

// ---------------------------------------------------------------------------
// Bills covering this challan
//
// The link is many-to-many on purpose: a customer invoiced for a month's
// deliveries has one bill over several outward challans, and a challan paid in
// instalments has several bills. Set rather than toggle, so re-sending the same
// list is harmless.
// ---------------------------------------------------------------------------

type LinkedBill = {
  bill_id: string
  bill_number: string
  bill_date: string
  customer_name: string
  grand_total: number
  payment_status: string
}

function LinkedBills({ dc }: { dc: DcDocument }) {
  const { organization } = useAuth()
  const [attached, setAttached] = useState<LinkedBill[]>([])
  const [term, setTerm] = useState('')
  const [matches, setMatches] = useState<Array<{ id: string; bill_number: string; bill_date: string; customer_name: string; grand_total: number; payment_status: string }>>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!organization) return
    let active = true
    void settle(() => dcApi.linkedBills(organization.id, dc.id))
      .then(result => { if (active) setAttached(result.ok ? result.value : []) })
    return () => { active = false }
  }, [organization, dc.id])

  useEffect(() => {
    if (!organization || term.trim().length < 2) { setMatches([]); return }
    let active = true
    const timer = window.setTimeout(() => {
      const like = `%${term.trim().replace(/[\\%_]/g, '\\$&')}%`
      void settle(() => db.from('bills').select('id,bill_number,bill_date,customer_name,grand_total,payment_status')
        .eq('organization_id', organization.id).is('deleted_at', null)
        .eq('customer_id', dc.party_id).ilike('bill_number', like).limit(10))
        .then(result => { if (active) setMatches(result.ok && !result.value.error ? result.value.data ?? [] : []) })
    }, 250)
    return () => { active = false; window.clearTimeout(timer) }
  }, [organization, term, dc.party_id])

  async function link(billId: string) {
    if (!organization || busy) return
    setBusy(true); setError('')
    try {
      await dcApi.linkBills(organization.id, dc.id, [...attached.map(b => b.bill_id), billId])
      setAttached(await dcApi.linkedBills(organization.id, dc.id))
      setTerm(''); setMatches([])
    } catch (cause) {
      setError(explainError(cause, friendlyError(cause)))
    } finally {
      setBusy(false)
    }
  }

  async function unlink(billId: string) {
    if (!organization || busy) return
    setBusy(true); setError('')
    try {
      await dcApi.linkBills(organization.id, dc.id, attached.filter(b => b.bill_id !== billId).map(b => b.bill_id))
      setAttached(await dcApi.linkedBills(organization.id, dc.id))
    } catch (cause) {
      setError(explainError(cause, friendlyError(cause)))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card className="detail-card no-print">
      <div className="section-header"><h2>Bills covering this challan</h2></div>
      <p className="muted">
        Linking a bill lets a bill number find this challan in search. One bill can cover several
        challans, and one challan can be billed across several bills.
      </p>
      {error && <p role="alert" className="error-box">{error}</p>}
      {attached.length > 0 ? (
        <ul className="plain-list">
          {attached.map(bill => (
            <li key={bill.bill_id}>
              <Link to={`/bills/${bill.bill_id}`}>{bill.bill_number}</Link>
              <span className="muted"> · {displayDate(bill.bill_date)} · {bill.payment_status} · ₹{Number(bill.grand_total).toFixed(2)}</span>
              <Button variant="ghost" disabled={busy} onClick={() => void unlink(bill.bill_id)} aria-label={`Remove bill ${bill.bill_number}`}>
                <Ban size={15} />
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">No bill is linked to this challan.</p>
      )}
      <div className="field-grid">
        <Field
          label="Attach a bill"
          value={term}
          onChange={e => setTerm(e.target.value)}
          hint="Search this customer's bills by number"
        />
      </div>
      {matches.length > 0 && (
        <ul className="plain-list">
          {matches.map(bill => (
            <li key={bill.id}>
              <strong>{bill.bill_number}</strong>
              <span className="muted"> · {displayDate(bill.bill_date)} · {bill.payment_status}</span>
              <Button variant="secondary" disabled={busy} onClick={() => void link(bill.id)}>Attach</Button>
            </li>
          ))}
        </ul>
      )}
    </Card>
  )
}

// ---------------------------------------------------------------------------
// Line items with their live balances
// ---------------------------------------------------------------------------

function ItemTable({ bundle }: { bundle: DcBundle }) {
  const doc = bundle.document
  const isInward = doc.dc_type === 'inward'
  // Declared = the quantity actually declared on this outward DC. Only fall
  // back to the source inward accepted quantity for old rows that never stored
  // a declared value (saved declared_qty is 0).
  const declaredOf = (item: DcItem) => {
    if (!isInward && item.source_inward_item_id && item.declared_qty === 0 && item.source_inward_accepted_qty != null)
      return item.source_inward_accepted_qty
    return item.declared_qty
  }
  // Declared − (dispatched + rejected), floored at zero. What is left of the
  // source material after this outward DC took its finished and rejected qty.
  const remainingOf = (item: DcItem) => Math.max(0, declaredOf(item) - (item.qty_dispatched ?? 0) - (item.rejected_qty ?? 0))
  const showRemaining = !isInward && bundle.items.some(item => remainingOf(item) > 0)
  // Only show the rejection columns when at least one outward line actually has
  // a rejected quantity; otherwise the empty zero-value columns add noise.
  const showRejection = !isInward && bundle.items.some(item => (item.rejected_qty ?? 0) > 0)

  return (
    <Card className="detail-card no-print">
      <div className="section-header"><h2>Line items</h2></div>
      <div className="table-scroll">
        {/* `stack-on-mobile` + data-label lets the CSS rebuild this table as
            stacked per-row cards on phones (see style.css @media ≤640px). */}
        <table className="stack-on-mobile">
          <thead>
            <tr>
              <th>#</th><th>Part number</th><th>Customer DC</th><th>desc</th><th>draw no.</th>
              {isInward ? <th className="num">qty</th> : (
                <>
                  <th className="num">declared</th>
                  <th className="num">qty</th>
                  {showRejection && <th className="num">rej qty</th>}
                  {showRejection && <th>rej reason</th>}
                  {showRemaining && <th className="num">rem</th>}
                </>
              )}
              <th>Unit</th>
            </tr>
          </thead>
          <tbody>
            {bundle.items.map(item => {
              const declared = declaredOf(item)
              const remaining = remainingOf(item)
              return (
                <tr key={item.id}>
                  <td data-label="Line">{item.line_no}</td>
                  <td className="table-primary" data-label="Part number">{item.part_number}</td>
                  {/* Which of the customer's own challans this material arrived on.
                      One inward challan can carry several of theirs, so this is a
                      per-line fact and not a header field. On an outward line the
                      number comes from the inward line it was drawn from. */}
                  <td className="mono" data-label="Customer DC">{item.customer_dc_number || item.source_inward_customer_dc_number || '—'}</td>
                  <td data-label="desc">{item.description ?? '—'}</td>
                  <td data-label="draw no.">{item.drawing_number ?? '—'}</td>
                  {isInward
                    ? <td className="num" data-label="qty">{qty(item.declared_qty ?? 0)}</td>
                    : <>
                      <td className="num" data-label="declared">{qty(declared)}</td>
                      <td className="num" data-label="qty">{qty(item.qty_dispatched ?? 0)}</td>
                      {showRejection && <td className="num" data-label="rej qty">{qty(item.rejected_qty)}</td>}
                      {showRejection && <td data-label="rej reason">{item.rejection_reason ?? ''}</td>}
                      {showRemaining && <td className="num" data-label="rem">{qty(remaining)}</td>}
                    </>}
                  <td data-label="Unit">{item.unit}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </Card>
  )
}

function Movements({ bundle }: { bundle: DcBundle }) {
  if (!bundle.movements.length) return null
  return (
    <Card className="detail-card no-print">
      <div className="section-header"><h2>Movement history</h2></div>
      <div className="table-scroll">
        <table>
          <thead><tr><th>When</th><th>Movement</th><th className="num">Quantity</th><th>Unit</th><th>Remarks</th></tr></thead>
          <tbody>
            {bundle.movements.map(movement => (
              <tr key={movement.id}>
                <td>{displayDateTime(movement.moved_at)}</td>
                <td>{movement.is_reversal ? `${movement.movement_type.replaceAll('_', ' ')} (reversal)` : movement.movement_type.replaceAll('_', ' ')}</td>
                <td className="num">{qty(movement.quantity)}</td>
                <td>{movement.unit}</td>
                <td>{movement.remarks ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  )
}

// ---------------------------------------------------------------------------
// Panels
// ---------------------------------------------------------------------------


/**
 * Every inspection recorded against the challan.
 *
 * This is the missing half of the record: dcApi has always fetched the
 * inspections, but the page used them only to decide whether the receipt button
 * was locked. Somebody could record a whole inspection and then see nothing of
 * what they had entered - no quantities, no inspector, no reason.
 *
 * Append-only by design, so a second inspection appears as a second row rather
 * than overwriting the first. That is why the running totals are not shown: the
 * line-item table already carries the current position.
 */
function InspectionHistory({ bundle }: { bundle: DcBundle }) {
  if (!bundle.inspections.length) return null
  const partOf = (itemId: string) => bundle.items.find(i => i.id === itemId)?.part_number ?? '—'

  return (
    <Card className="detail-card no-print">
      <div className="section-header"><h2>Inspection results</h2></div>
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>When</th><th>Part</th>
              <th className="num">Inspected</th><th className="num">Accepted</th><th className="num">Rejected</th>
              <th className="num">Rework</th><th className="num">Pending</th>
              <th>Reason</th><th>Report</th><th>Remarks</th>
            </tr>
          </thead>
          <tbody>
            {bundle.inspections.map(inspection => (
              <tr key={inspection.id}>
                <td>{displayDateTime(inspection.inspected_at)}</td>
                <td className="table-primary">{partOf(inspection.dc_item_id)}</td>
                <td className="num">{qty(inspection.inspected_quantity)}</td>
                <td className="num">{qty(inspection.accepted_quantity)}</td>
                <td className="num">{qty(inspection.rejected_quantity)}</td>
                <td className="num">{qty(inspection.rework_quantity)}</td>
                <td className="num">{qty(inspection.pending_quantity)}</td>
                <td>{inspection.rejection_reason ?? '—'}</td>
                <td>{inspection.inspection_report_no ?? '—'}</td>
                <td>{inspection.remarks ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  )
}

type PanelProps = { busy: boolean; onCancel: () => void; organizationId: string }

/**
 * The two things a receipt can get wrong that the database will refuse.
 *
 * `isNegativeQty` rather than `parseQty(x) < 0`: parseQty clamps negatives to
 * zero before it returns, so that comparison was always false and this warning
 * could never be shown.
 */
function DispatchPanel({ bundle, busy, onCancel, onSubmit }: PanelProps & {
  bundle: DcBundle
  onSubmit: (values: Record<string, unknown>) => Promise<void>
}) {
  // Total finished machining per outward line, summed across every machining
  // batch recorded against that line. A job-work line can only dispatch what it
  // actually finished, not the full declared quantity on the DC.
  const finishedByLine = useMemo(() => {
    const m = new Map<string, number>()
    for (const r of bundle.machining_results) {
      if (r.source_dc_item_id) {
        m.set(r.source_dc_item_id, (m.get(r.source_dc_item_id) ?? 0) + (r.accepted_output_quantity || 0))
      }
    }
    return m
  }, [bundle.machining_results])

  // Default to what is still to be dispatched on this challan. For job-work
  // lines (linked to an inward line) the ceiling is the finished machining
  // quantity less what has already been dispatched - you cannot send what has not
  // been finished. Finished-stock lines (no inward source) fall back to the
  // declared quantity.
  const [lines, setLines] = useState(() => bundle.items.map(item => {
    const finished = finishedByLine.get(item.id) ?? 0
    const hasMachining = item.source_inward_item_id !== null
    const ceiling = hasMachining ? finished : item.declared_qty
    const remaining = Math.max(0, ceiling - item.qty_dispatched)
    return {
      id: item.id,
      part: item.part_number,
      unit: item.unit,
      dispatched: String(qty(remaining) || ''),
      // Nothing left to dispatch on this line: the input is disabled so the
      // zero quantity is never posted to record_dispatch (which refuses 0).
      fullyDispatched: remaining === 0,
    }
  }))
  const [vehicle, setVehicle] = useState(bundle.document.vehicle_number ?? '')
  const [transporter, setTransporter] = useState(bundle.document.transporter_name ?? '')
  const [lr, setLr] = useState(bundle.document.lr_number ?? '')
  const [eway, setEway] = useState(bundle.document.eway_bill_number ?? '')
  const [pod, setPod] = useState(bundle.document.proof_of_delivery_ref ?? '')

  // A dispatch larger than finished machining (less what is already dispatched)
  // is refused here before it ever reaches the database. Finished-stock lines
  // (no inward source) are not machined, so they fall back to declared - already
  // dispatched and are never flagged here.
  const overDispatch = lines.filter((line, index) => {
    const item = bundle.items[index]
    const finished = finishedByLine.get(line.id) ?? 0
    const alreadyDispatched = item?.qty_dispatched ?? 0
    const remaining = Math.max(0, finished - alreadyDispatched)
    return item?.source_inward_item_id !== null && parseQty(line.dispatched) > remaining
  })

  // Only lines with a quantity greater than zero are posted: a fully
  // dispatched line is disabled (value 0) and record_dispatch refuses 0.
  const linesToDispatch = lines
    .map(l => ({ dc_item_id: l.id, dispatched_qty: parseQty(l.dispatched) }))
    .filter(l => l.dispatched_qty > 0)

  return (
    <Card className="dc-panel">
      <h2>Dispatch to the customer</h2>
      <p className="muted">
        The database refuses a dispatch larger than the eligible balance for this customer and part,
        and refuses two people consuming the same quantity at once. For job-work lines you can only
        dispatch what machining has finished - the ceiling is shown below as Finished machining.
      </p>
      <div className="table-scroll">
        <table>
          <thead><tr><th>Part</th><th>Unit</th><th className="num">Declared on this DC</th><th className="num">Finished machining</th><th className="num">Dispatching now</th></tr></thead>
          <tbody>
            {lines.map((line, index) => {
              const item = bundle.items[index]
              const finished = finishedByLine.get(line.id) ?? 0
              const hasMachining = item?.source_inward_item_id !== null
              const ceiling = hasMachining ? finished : (item?.declared_qty ?? 0)
              const remaining = Math.max(0, ceiling - (item?.qty_dispatched ?? 0))
              return (
                <tr key={line.id}>
                  <td className="table-primary">{line.part}</td>
                  <td>{line.unit}</td>
                  <td className="num">{qty(item?.declared_qty ?? 0)}</td>
                  <td className="num">{qty(finished)}</td>
                  <td className="num">
                    <input
                      className={`dc-qty-input${line.fullyDispatched ? ' disabled' : (parseQty(line.dispatched) > remaining ? ' invalid' : '')}`}
                      value={line.dispatched}
                      inputMode="decimal"
                      aria-label={`Dispatching quantity for ${line.part}`}
                      disabled={line.fullyDispatched}
                      onChange={line.fullyDispatched
                        ? undefined
                        : e => setLines(old => old.map((l, i) => i === index ? { ...l, dispatched: e.target.value } : l))}
                    />
                    {line.fullyDispatched ? (
                      <div className="dc-hint" style={{ color: '#6b7280', fontSize: '11px' }}>
                        Fully dispatched — nothing left
                      </div>
                    ) : parseQty(line.dispatched) > remaining && (
                      <div className="dc-hint" style={{ color: '#a4372f', fontSize: '11px' }}>
                        Exceeds finished machining ({qty(remaining)} left)
                      </div>
                    )}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      {overDispatch.length > 0 && (
        <p role="alert" className="error-box">
          Dispatching more than finished machining on{' '}
          {overDispatch.map(line => `${line.part}`).join(', ')}.
        </p>
      )}
      <div className="field-grid">
        <Field label="Vehicle number" value={vehicle} onChange={e => setVehicle(e.target.value)} />
        <Field label="Transporter" value={transporter} onChange={e => setTransporter(e.target.value)} />
        <Field label="LR / docket" value={lr} onChange={e => setLr(e.target.value)} />
        <Field label="E-way bill" value={eway} onChange={e => setEway(e.target.value)} />
        {/* 120 characters, because that is what the database accepts. The field
            is not left to find out at the save. */}
        <Field label="Proof of delivery reference" maxLength={120} value={pod} onChange={e => setPod(e.target.value)} hint="Saved on the challan. Required when the delivery is finally confirmed." />
      </div>
      <div className="inline-actions">
        <Button
          disabled={busy || overDispatch.length > 0 || linesToDispatch.length === 0}
          onClick={() => void onSubmit({
            dc_id: bundle.document.id,
            vehicle_number: vehicle || null,
            transporter_name: transporter || null,
            lr_number: lr || null,
            eway_bill_number: eway || null,
            proof_of_delivery_ref: pod || null,
            lines: linesToDispatch,
          })}
        >{busy ? 'Saving...' : 'Record dispatch'}</Button>
        <Button variant="secondary" onClick={onCancel}>Cancel</Button>
      </div>
    </Card>
  )
}

function MachiningPanel({ bundle, busy, organizationId, onCancel, onSubmit, setPendingMachining }: PanelProps & {
  bundle: DcBundle
  onSubmit: (values: Record<string, unknown>) => Promise<void>
  setPendingMachining: (rows: MachiningMergeRow[]) => void
}) {
  const doc = bundle.document

  // Only lines linked to an inward line need machining results. Unlinked
  // finished-stock lines are not job work and are out of scope here.
  const jobLines = bundle.items.filter(item => item.source_inward_item_id !== null)
  const coveredIds = new Set(
    bundle.machining_results.map(r => r.source_dc_item_id).filter((id): id is string => Boolean(id)),
  )

  // How much of each line is still to be machined, derived by the database:
  // accepted quantity less everything already machined against that line.
  const [unmachined, setUnmachined] = useState<Record<string, number | null>>({})
  const [unmachinedReady, setUnmachinedReady] = useState(false)

  useEffect(() => {
    if (!organizationId || jobLines.length === 0 || unmachinedReady) return
    let active = true
    Promise.all(jobLines.map(item =>
      settle(() => dcApi.inwardLineUnmachined(organizationId, item.source_inward_item_id!))
        .then(result => ({ itemId: item.id, value: result.ok ? result.value : null })),
    )).then(results => {
      if (!active) return
      const next: Record<string, number | null> = {}
      for (const r of results) next[r.itemId] = r.value
      setUnmachined(next)
      setUnmachinedReady(true)
    })
    return () => { active = false }
  }, [organizationId, jobLines.length, unmachinedReady])

  /**
   * Quantity fields are per-line (different parts machine different amounts);
   * metadata fields are form-level (the same operation, date, operator and
   * inspector apply to every line in the batch, which is the ordinary case and
   * keeps the table compact).
   */
  type QuantityLine = {
    id: string
    line_no: number
    part: string
    unit: string
    material_owner_id: string
    input: number
    covered: boolean
    accepted: string
    rejection: string
    rework: string
    scrap: string
    loss: string
  }

  const [lines, setLines] = useState<QuantityLine[]>(() => jobLines.map(item => ({
    id: item.id,
    line_no: item.line_no,
    part: item.part_number,
    unit: item.unit,
    material_owner_id: item.material_owner_id ?? doc.party_id,
    input: item.source_inward_accepted_qty ?? 0,
    covered: coveredIds.has(item.id),
    accepted: '',
    rejection: '0',
    rework: '0',
    scrap: '0',
    loss: '0',
  })))

  // Fill in the database-derived input quantity once it loads.
  useEffect(() => {
    if (!unmachinedReady || Object.keys(unmachined).length === 0) return
    setLines(old => old.map(line => ({
      ...line,
      input: unmachined[line.id] ?? line.input,
    })))
  }, [unmachined, unmachinedReady])

  // Form-level defaults used as initial per-line values.
  const [operation] = useState('CNC Turning')
  const [operationDate, setOperationDate] = useState(today())
  const [outputUnit, setOutputUnit] = useState(jobLines[0]?.unit ?? 'NOS')
  const [unitConversion, setUnitConversion] = useState(false)
  const [operatorName] = useState('')
  const [inspectorName] = useState('')
  const [rejectionReason, setRejectionReason] = useState('')
  const [remarks, setRemarks] = useState('')

  // Per-line operation/operator/inspector, so each line can record a different
  // machining operation (CNC, VMC, or both for the same part number).
  const [lineOperations, setLineOperations] = useState<string[]>(() => 
    lines.map(() => operation)
  )
  const [lineOperators, setLineOperators] = useState<string[]>(() =>
    lines.map(() => operatorName)
  )
  const [lineInspectors, setLineInspectors] = useState<string[]>(() =>
    lines.map(() => inspectorName)
  )

  // Determine if every line has its own operator/inspector/operation set
  const remainingOf = (line: QuantityLine) => {
    const accounted = parseQty(line.accepted) + parseQty(line.rejection) + parseQty(line.rework) + parseQty(line.scrap) + parseQty(line.loss)
    return Math.max(0, line.input - accounted)
  }
  const isOver = (line: QuantityLine) => {
    const accounted = parseQty(line.accepted) + parseQty(line.rejection) + parseQty(line.rework) + parseQty(line.scrap) + parseQty(line.loss)
    return line.input - accounted < -0.0005
  }

  // Report pending (unsaved) machining rows to the parent so the preview and
  // PDF reflect the operator's latest typed values before saving.
  useEffect(() => {
    const rows: MachiningMergeRow[] = lines.map((line, index) => {
      const liOp = lineOperations[index] ?? operation
      const accounted = parseQty(line.accepted) + parseQty(line.rejection) + parseQty(line.rework) + parseQty(line.scrap) + parseQty(line.loss)
      const remaining = Math.max(0, line.input - accounted)
      return {
        sourceDcItemId: line.id,
        lineNo: line.line_no ?? null,
        partNumber: line.part,
        operation: liOp,
        quantity: line.input,
        inputUnit: line.unit,
        finished: parseQty(line.accepted),
        outputUnit: outputUnit,
        rejection: parseQty(line.rejection),
        rework: parseQty(line.rework),
        scrap: parseQty(line.scrap),
        loss: parseQty(line.loss),
        remaining,
      }
    })
    setPendingMachining(rows)
  }, [lines, lineOperations, lineOperators, lineInspectors, operation, operatorName, inspectorName, outputUnit, setPendingMachining])

  // Loss fields are only relevant when any line carries a process loss.
  // Lines with material left to machine need a result — whether or not they
  // already have one (a line with remaining material can receive a
  // continuation result). Lines with input of 0 are finished (nothing left to
  // machine) and are not required.
  const pendingQuantityLines = lines.filter(l => l.input > 0)
  const missingLineNumbers = pendingQuantityLines.map(l => l.line_no).sort((a, b) => a - b)
  const anyLoss = pendingQuantityLines.some(l => parseQty(l.loss) > 0)
  const [lossReason, setLossReason] = useState('')
  const [lossApprovedBy, setLossApprovedBy] = useState('')

  const errorFor = (line: QuantityLine) => {
    // Lines with no material left to machine do not need a result.
    if (line.input <= 0) return null
    if (isOver(line)) return 'Accounts for more than the input quantity.'
    if (parseQty(line.loss) > 0 && (!lossReason.trim() || !lossApprovedBy.trim()))
      return 'Process loss needs a recorded reason and an approver.'
    const accounted = parseQty(line.accepted) + parseQty(line.rejection) + parseQty(line.rework) + parseQty(line.scrap) + parseQty(line.loss)
    if (accounted <= 0) return 'Record a machining result for this line.'
    return null
  }

  const allCovered = pendingQuantityLines.length === 0
  const hasErrors = pendingQuantityLines.some(l => errorFor(l))
  // Bypass: show the panel even when the database reports nothing left to machine.
  // The operator's workflow may require recording a machining result even when
  // `dc_inward_line_unmachined` returns 0 (e.g. the inward line's accepted_qty
  // was fully accounted for by a previous machining record's input, or the
  // workflow was changed and a new result needs to be recorded). The database
  // remains the authority on what is actually allowed when the record is saved.
  const updateQuantity = (index: number, key: 'accepted' | 'rejection' | 'rework' | 'scrap' | 'loss', value: string) => {
    setLines(old => old.map((line, i) => i === index ? { ...line, [key]: value } : line))
  }

  if (jobLines.length === 0) {
    return (
      <Card className="dc-panel">
        <h2>Record a machining / processing result</h2>
        <EmptyState
          title="No job-work lines on this challan"
          description="Every line on this outward DC is finished stock with no inward line behind it, so there is nothing to machine."
        />
        <div className="inline-actions">
          <Button variant="secondary" onClick={onCancel}>Cancel</Button>
        </div>
      </Card>
    )
  }

  return (
    <Card className="dc-panel">
      <h2>Record a machining / processing result</h2>
      <p className="muted">
        Every job-work line with material left to machine is listed below. The input is what is still to
        be machined on each line — a line with remaining quantity from an earlier result can be recorded
        again until nothing is left. Finished machining, rejection, rework, scrap and authorised loss are
        subtracted from the input, and whatever is left is the remaining quantity. Fill in every pending
        line below, then submit once — no line is left behind.
      </p>

      {allCovered && (
        <p className="success-box">
          Every job-work line on this challan already has a machining result. Nothing left to record.
        </p>
      )}

      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>Line</th><th className="num">Input</th>
              <th className="num">Finished</th><th className="num">Rejection</th>
              <th className="num">Rework</th><th className="num">Scrap</th>
              <th className="num">Loss</th><th className="num">Remaining</th>
               <th className="muted small">Operation</th><th className="muted small">Operator</th><th className="muted small">Inspector</th><th className="num">Status</th>
            </tr>
          </thead>
          <tbody>
            {lines.map((line, index) => {
              const err = errorFor(line)
              const remaining = remainingOf(line)
              const liOp = lineOperations[index] ?? operation
              const liOpr = lineOperators[index] ?? operatorName
              const liIns = lineInspectors[index] ?? inspectorName
              return (
                    <tr key={line.id}>
                      <td>
                        {line.input > 0
                          ? <strong>Line {line.line_no}</strong>
                          : `Line ${line.line_no}`}
                        <br />
                        <span className="muted">{line.part}</span>
                      </td>
                      <td className="num">{qty(line.input)} {line.unit}</td>
                      <td className="num">
                        <input
                          className="dc-qty-input"
                          value={line.accepted}
                          onChange={e => updateQuantity(index, 'accepted', e.target.value)}
                          disabled={line.input <= 0 || busy}
                        />
                      </td>
                      <td className="num">
                        <input
                          className={`dc-qty-input${err ? ' invalid' : ''}`}
                          value={line.rejection}
                          onChange={e => updateQuantity(index, 'rejection', e.target.value)}
                          disabled={line.input <= 0 || busy}
                        />
                      </td>
                      <td className="num">
                        <input
                          className="dc-qty-input"
                          value={line.rework}
                          onChange={e => updateQuantity(index, 'rework', e.target.value)}
                          disabled={line.input <= 0 || busy}
                        />
                      </td>
                      <td className="num">
                        <input
                          className="dc-qty-input"
                          value={line.scrap}
                          onChange={e => updateQuantity(index, 'scrap', e.target.value)}
                          disabled={line.input <= 0 || busy}
                        />
                      </td>
                      <td className="num">
                        <input
                          className="dc-qty-input"
                          value={line.loss}
                          onChange={e => updateQuantity(index, 'loss', e.target.value)}
                          disabled={line.input <= 0 || busy}
                        />
                      </td>
                      <td className="num" style={{ fontWeight: 600, color: remaining > 0 ? '#117b6c' : '#78928e' }}>
                        {qty(remaining)} {line.unit}
                      </td>
                      
                      <td className="muted small">
                        <select
                          className="dc-select"
                          value={liOp}
                          onChange={e => setLineOperations(old => {
                            const next = [...old]
                            next[index] = e.target.value
                            return next
                          })}
                        >
                          <option value="CNC Turning">CNC Turning</option>
                          <option value="VMC Milling">VMC Milling</option>
                          <option value="Manual Turning">Manual Turning</option>
                          <option value="Grinding">Grinding</option>
                          <option value="EDM">EDM</option>
                          <option value="Other">Other</option>
                        </select>
                      </td>
                      <td className="muted small">
                        <input
                          className="dc-qty-input"
                          value={liOpr}
                          onChange={e => setLineOperators(old => {
                            const next = [...old]
                            next[index] = e.target.value
                            return next
                          })}
                        /></td>
                      <td className="muted small">
                        <input
                          className="dc-qty-input"
                          value={liIns}
                          onChange={e => setLineInspectors(old => {
                            const next = [...old]
                            next[index] = e.target.value
                            return next
                          })}
                        /></td>
                        <td className="num">
                        {line.input <= 0
                          ? coveredIds.has(line.id)
                            ? <Status value="covered" label="Recorded" tone="success" />
                            : <span className="muted">Not required</span>
                          : err
                            ? <span className="muted" style={{ color: '#a4372f', fontSize: '11px' }}>{err}</span>
                            : <span className="muted">Pending</span>}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>

          {/* Form-level metadata shared by every line in the batch */}
          {/* Operation, Operator and Inspector are now per-line (set on each row).
               Only shared metadata remains here. */}
          <div className="field-grid">
            <DateField label="Operation date" value={operationDate} onChange={setOperationDate} disabled={busy} />
            <Field label="Output unit" value={outputUnit} onChange={e => setOutputUnit(e.target.value)} disabled={busy} />
          </div>

          <label className="inline-control">
            <input type="checkbox" checked={unitConversion} onChange={e => setUnitConversion(e.target.checked)} disabled={busy} />
            This process converts units (e.g. raw weight to finished pieces) - do not apply the input/output equation
          </label>

          {anyLoss && (
            <div className="field-grid">
              <Field label="Loss reason" value={lossReason} onChange={e => setLossReason(e.target.value)} disabled={busy} required />
              <Field label="Approved by (user id)" value={lossApprovedBy} onChange={e => setLossApprovedBy(e.target.value)} disabled={busy} hint="Recorded in the audit trail" />
            </div>
          )}

          <Field label="Rejection reason" value={rejectionReason} onChange={e => setRejectionReason(e.target.value)} disabled={busy} />
          <TextArea label="Remarks" value={remarks} onChange={e => setRemarks(e.target.value)} disabled={busy} rows={2} />

          {hasErrors && (
            <p role="alert" className="error-box">
              Fix the lines marked above before recording. Each line must reconcile with its input
              quantity, and any process loss needs a reason and an approver.
            </p>
          )}
          {pendingQuantityLines.length > 0 && !hasErrors && (
            <p className="muted">
              Fill in every pending line above ({missingLineNumbers.join(', ')}) before recording.
            </p>
          )}

          <div className="inline-actions">
            <Button
              disabled={busy || !pendingQuantityLines.length || hasErrors}
              onClick={() => void onSubmit({
                dc_id: doc.id,
                lines: lines
                  .filter(line => line.input > 0)
                  .map((line, index) => ({
                    dc_item_id: line.id,
                    party_id: doc.party_id,
                    material_owner_id: line.material_owner_id,
                    part_number: line.part,
                    operation: (lineOperations[index] ?? operation) || 'CNC Turning',
                    operation_date: operationDate,
                    input_quantity: line.input,
                    input_unit: line.unit,
                    output_unit: outputUnit,
                    unit_conversion: unitConversion,
                    accepted_output_quantity: parseQty(line.accepted),
                    machining_rejection_quantity: parseQty(line.rejection),
                    rework_quantity: parseQty(line.rework),
                    scrap_quantity: parseQty(line.scrap),
                    process_loss_quantity: parseQty(line.loss),
                    remaining_quantity: remainingOf(line),
                    loss_reason: anyLoss ? (lossReason || null) : null,
                    loss_approved_by: anyLoss ? (lossApprovedBy || null) : null,
                    rejection_reason: rejectionReason || null,
                    operator_name: operatorName || null,
                    inspector_name: inspectorName || null,
                    remarks: remarks || null,
                  })),
              })}
            >
              {busy ? 'Saving...' : 'Record machining result'}
            </Button>
            <Button variant="secondary" onClick={onCancel}>Cancel</Button>
          </div>

        <p className="muted">
          Still need machining results for line{missingLineNumbers.length > 1 ? 's' : ''} {missingLineNumbers.join(', ')}.
        </p>

    </Card>
  )
}

function CancelPanel({ busy, onCancel, onSubmit }: PanelProps & {
  onSubmit: (reason: string) => Promise<void>
}) {
  const [reason, setReason] = useState('')
  return (
    <Card className="dc-panel">
      <h2>Cancel this challan</h2>
      <p className="muted">
        Cancelling never deletes the document. It records the reason, stops it counting as a completed
        dispatch, and writes an entry to the audit trail. Cancelling a challan that has already moved
        material requires an administrator.
      </p>
      <TextArea label="Reason" value={reason} onChange={e => setReason(e.target.value)} rows={2} required />
      <div className="inline-actions">
        <Button variant="danger" disabled={busy || !reason.trim()} onClick={() => void onSubmit(reason.trim())}>
          {busy ? 'Cancelling...' : 'Confirm cancellation'}
        </Button>
        <Button variant="secondary" onClick={onCancel}>Keep it open</Button>
      </div>
    </Card>
  )
}

// ---------------------------------------------------------------------------
// Rejections
// ---------------------------------------------------------------------------

function Rejections({ bundle, onReturn, busy, readOnly }: {
  bundle: DcBundle
  onReturn: (rejectionId: string, quantity: number) => void
  busy: boolean
  readOnly: boolean
}) {
  const [selected, setSelected] = useState<string>('')
  const [quantity, setQuantity] = useState('')

  return (
    <Card className="no-print">
      <div className="section-header"><h2>Material rejections</h2></div>
      <div className="table-scroll">
        <table>
          <thead><tr><th>Date</th><th>Part</th><th className="num">Rejected</th><th className="num">Returned</th><th className="num">Scrapped</th><th className="num">Still pending return</th><th>Reason</th><th>Disposition</th><th>Status</th></tr></thead>
          <tbody>
            {bundle.rejections.map(rejection => (
              <tr key={rejection.id}>
                <td>{displayDate(rejection.rejection_date)}</td>
                <td className="table-primary">{rejection.part_number}</td>
                <td className="num">{qty(rejection.quantity_rejected)}</td>
                <td className="num">{qty(rejection.quantity_returned)}</td>
                <td className="num">{qty(rejection.quantity_scrapped)}</td>
                <td className="num">
                  {qty(pendingReturn(rejection.quantity_rejected, rejection.quantity_returned, rejection.quantity_scrapped))}
                </td>
                <td>{rejection.rejection_reason ?? '—'}</td>
                <td>{DISPOSITION_LABEL[rejection.disposition] ?? rejection.disposition}</td>
                <td><Status value={rejection.status} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="muted">
        Material refused at the gate and material rejected at inspection are separate records, so a
        part can appear here more than once. Return material against the record it belongs to.
      </p>
      {bundle.rejections.some(r => pendingReturn(r.quantity_rejected, r.quantity_returned, r.quantity_scrapped) > 0) && !readOnly && (
        <div className="dc-return-row">
          <SelectField
            label="Return rejected material"
            value={selected}
            onChange={e => setSelected(e.target.value)}
          >
            <option value="">Choose a rejection</option>
              {bundle.rejections
              .filter(r => pendingReturn(r.quantity_rejected, r.quantity_returned, r.quantity_scrapped) > 0)
              .map(r => (
                <option key={r.id} value={r.id}>
                  {r.part_number} — {qty(pendingReturn(r.quantity_rejected, r.quantity_returned, r.quantity_scrapped))} pending
                  {' · '}{displayDate(r.rejection_date)}{r.rejection_reason ? ` · ${r.rejection_reason}` : ''}
                </option>
              ))}
          </SelectField>
          <Field label="Quantity returned" type="number" min="0" step="0.001" value={quantity} onChange={e => setQuantity(e.target.value)} />
          <Button
            disabled={busy || !selected || parseQty(quantity) <= 0}
            onClick={() => { onReturn(selected, parseQty(quantity)); setSelected(''); setQuantity('') }}
          >Generate return DC</Button>
        </div>
      )}
    </Card>
  )
}

function MachiningResults({ bundle }: { bundle: DcBundle }) {
  const lineByItemId = useMemo(() => {
    const m = new Map<string, number>()
    for (const item of bundle.items ?? []) m.set(item.id, item.line_no)
    return m
  }, [bundle.items])
  const declaredQtyByItemId = useMemo(() => {
    const m = new Map<string, number>()
    for (const item of bundle.items ?? []) m.set(item.id, item.declared_qty)
    return m
  }, [bundle.items])
  return (
    <Card className="no-print">
      <div className="section-header"><h2>Machining and processing results</h2></div>
      <div className="table-scroll">
        <table>
          <thead>
            <tr><th>Line</th><th>Part</th><th>Operation</th><th className="num">Input</th><th className="num">Finished machining</th>
              <th className="num">Rejection</th><th className="num">Rework</th><th className="num">Scrap</th>
              <th className="num">Loss</th><th className="num">Remaining</th></tr>
          </thead>
          <tbody>
            {mergeMachiningRows(bundle.machining_results, id => lineByItemId.get(id ?? ''), id => declaredQtyByItemId.get(id ?? '')).map((row, index) => (
              <tr key={`${row.sourceDcItemId ?? row.partNumber}-${index}`}>
                <td className="mono">{row.lineNo ?? '—'}</td>
                <td>{row.partNumber}</td>
                <td>{row.operation}</td>
                <td className="num">{qty(row.quantity)} {row.inputUnit}</td>
                <td className="num">{qty(row.finished)} {row.outputUnit}</td>
                <td className="num">{qty(row.rejection)}</td>
                <td className="num">{qty(row.rework)}</td>
                <td className="num">{qty(row.scrap)}</td>
                <td className="num">{qty(row.loss)}</td>
                <td className="num">{qty(row.remaining)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  )
}

/** Re-exported so the router can import one symbol for the whole module. */
export type { DcItem }
