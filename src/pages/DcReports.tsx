import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { Download } from 'lucide-react'
import { Button, Card, DateField, EmptyState, Field, Loading, PageTitle, Pagination } from '../components/ui'
import { useAuth } from '../lib/auth'
import { dcApi } from '../lib/dc-api'
import { qty } from '../lib/dc-quantities'
import { challanPath } from '../lib/navigation'
import { describeError, displayDate } from '../lib/format'
import { settleAll, type Settled } from '../lib/async'
import { SortableTh, type SortDir } from '../components/SortableTh'
import { exportRows, type ReportRow } from './DcOperations'

type Row = ReportRow

type ReportKey = 'inward-register' | 'outward-register' | 'rejection-report'

const REJECTION_REASONS = [
  'Dimensional Out of Tolerance',
  'Material Rejection',
  'Machining Rejection',
  'Surface Finish Failure',
  'Thread Defect',
  'Wrong Dimension',
  'Tool Damage',
  'Handling Damage',
]

const REPORTS: Array<{ key: ReportKey; label: string; description: string; dateFilter: boolean }> = [
  { key: 'rejection-report', label: 'Rejection Report', description: 'Material and machining rejections, filterable by reason.', dateFilter: true },
  { key: 'inward-register', label: 'Inward DC register', description: 'Every inward challan with quantities.', dateFilter: true },
  { key: 'outward-register', label: 'Outward DC register', description: 'Every outward challan to a customer.', dateFilter: true },
]

const REJECTION_PAGE_SIZE = 25

/** Internal reference columns that should never appear in report tables or
 *  CSV exports. They are still fetched by the RPC (so links/lookups still
 *  work), just not shown to the reader. */
const HIDDEN_COLUMNS = new Set([
  'party_id',
  'party_gstin',
  'reference_inward_dc_id',
  'reference_inward_number',
  'total_declared',
])

/** Normalised rejection row shared by material, machining and outward delivery rejections. */
export type RejectionRow = {
  sourceDcNumber: string
  sourceDcType: string
  inwardDcNumber: string | null
  operationDate: string | null
  partyName: string | null
  rejectionQty: number
  rejectionReason: string | null
  /** The challan id used to build the link to the source DC detail page. */
  sourceDcId: string | null
  /** Line number on the source DC, when the rejection source is line-level. */
  lineNo: number | null
  /** Material/part number of the rejected line, when the source provides it. */
  partNumber: string | null
}

/** Normalise a material rejection row into the shared shape. */
function normaliseMaterial(row: Row): RejectionRow {
  return {
    sourceDcNumber: String(row.dc_number ?? ''),
    sourceDcType: String(row.dc_type ?? ''),
    inwardDcNumber: null,
    operationDate: String(row.rejection_date ?? ''),
    partyName: row.party_name == null ? null : String(row.party_name),
    rejectionQty: Number(row.quantity_rejected ?? 0),
    rejectionReason: row.rejection_reason == null ? null : String(row.rejection_reason),
    sourceDcId: row.dc_id == null ? null : String(row.dc_id),
    lineNo: null,
    partNumber: row.part_number == null ? null : String(row.part_number),
  }
}

/** Normalise a machining rejection row into the shared shape. */
function normaliseMachining(row: Row): RejectionRow {
  return {
    sourceDcNumber: String(row.source_dc_number ?? ''),
    sourceDcType: String(row.source_dc_type ?? ''),
    inwardDcNumber: row.inward_dc_number == null ? null : String(row.inward_dc_number),
    operationDate: String(row.operation_date ?? ''),
    partyName: row.party_name == null ? null : String(row.party_name),
    rejectionQty: Number(row.machining_rejection_quantity ?? 0),
    rejectionReason: row.rejection_reason == null ? null : String(row.rejection_reason),
    sourceDcId: row.source_dc_id == null ? null : String(row.source_dc_id),
    lineNo: null,
    partNumber: row.part_number == null ? null : String(row.part_number),
  }
}

/** Normalise an outward delivery rejection row into the shared shape.
 *
 * Outward delivery rejections live on dc_items.rejected_qty / rejection_reason
 * of outward_customer DCs (persisted by migration 0089), one row per rejected
 * line. The source DC is the outward challan itself; there is no separate
 * inward DC number for this rejection source.
 */
function normaliseOutwardDelivery(row: Row): RejectionRow {
  return {
    sourceDcNumber: String(row.dc_number ?? ''),
    sourceDcType: String(row.dc_type ?? ''),
    inwardDcNumber: row.source_inward_dc_number == null ? null : String(row.source_inward_dc_number),
    operationDate: String(row.dc_date ?? ''),
    partyName: row.party_name == null ? null : String(row.party_name),
    rejectionQty: Number(row.rejected_qty ?? 0),
    rejectionReason: row.rejection_reason == null ? null : String(row.rejection_reason),
    sourceDcId: row.dc_id == null ? null : String(row.dc_id),
    lineNo: row.line_no == null ? null : Number(row.line_no),
    partNumber: row.part_number == null ? null : String(row.part_number),
  }
}

/** Deduplicate rejection rows by source DC and line. Outward delivery
 * rejections are line-level, so a DC with several rejected lines keeps one row
 * per line — this is the customer-facing reference. Material/machining rows
 * carry no line number, so they still collapse per DC and part, which keeps
 * inward rejections from multiplying. */
function dedupeBySourceDc(rows: RejectionRow[]): RejectionRow[] {
  const seen = new Map<string, RejectionRow>()
  for (const row of rows) {
    const key = `${row.sourceDcType}|${row.sourceDcNumber}|${row.lineNo ?? ''}|${row.partNumber ?? ''}`
    const existing = seen.get(key)
    if (!existing || row.rejectionQty > existing.rejectionQty) {
      seen.set(key, row)
    }
  }
  return Array.from(seen.values())
}

/** Normalise one settled rejection source into rows, recording a per-source
 * error instead of throwing. Keeps a single failing source from blanking the
 * rows that did load. */
function rowsFrom(
  result: Settled<Array<Record<string, unknown>>>,
  label: string,
  normalise: (row: Row) => RejectionRow,
  errors: string[],
): RejectionRow[] {
  if (!result.ok) {
    errors.push(`${label}: ${describeError(result.error, 'failed to load')}`)
    return []
  }
  return (result.value as Row[]).map(normalise)
}

/** Keep only rows that actually carry a rejection.
 *
 * A line with `rejected_qty = 0` is not a rejection — it is an ordinary
 * delivered line that happens to sit on a challan where another line was
 * rejected. Listing it here reads as "this line was rejected, none of it",
 * which is the opposite of the truth, so the report drops it. */
export function onlyRejected(rows: RejectionRow[]): RejectionRow[] {
  return rows.filter(row => row.rejectionQty > 0)
}

/** Apply the rejection reason filter. 'all Rejections' shows everything; 'other'
 *  shows rows whose reason is not in the predefined list; anything else matches
 *  exactly. */
function applyRejectionFilter(rows: RejectionRow[], filter: string): RejectionRow[] {
  if (filter === 'all Rejections') return rows
  if (filter === 'other') return rows.filter(row => !REJECTION_REASONS.includes(row.rejectionReason ?? ''))
  return rows.filter(row => row.rejectionReason === filter)
}

export function DcReports() {
  const { organization } = useAuth()
  const [report, setReport] = useState<ReportKey>('rejection-report')
  const [rows, setRows] = useState<Row[]>([])
  const [rejectionFilter, setRejectionFilter] = useState('all Rejections')
  /** Default to outward-only so the outward DC rejections the user needs are visible first. */
  const [showOutwardOnly, setShowOutwardOnly] = useState(true)
  const [rejectionPage, setRejectionPage] = useState(1)
  /** Page of the register reports (inward and outward). */
  const [registerPage, setRegisterPage] = useState(1)
  /** Which rejection column is ordered on, newest operation date first by default. */
  const [sortKey, setSortKey] = useState<keyof RejectionRow>('operationDate')
  const [sortDir, setSortDir] = useState<SortDir>('desc')
  const [columns, setColumns] = useState<string[]>([])
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [noHistory, setNoHistory] = useState(false)

  const current = REPORTS.find(r => r.key === report)!

  // Any filter change invalidates the page the reader was on.
  useEffect(() => { setRejectionPage(1) }, [report, from, to, rejectionFilter, showOutwardOnly])
  useEffect(() => { setRegisterPage(1) }, [report, from, to])

  useEffect(() => {
    if (!organization) return
    let active = true
    setLoading(true); setNoHistory(false); setError('')
    void (async () => {
      try {
        if (report === 'rejection-report') {
          const errors: string[] = []
          const [material, machining, outward] = await settleAll([
            () => dcApi.materialRejections(organization.id, from || undefined, to || undefined),
            () => dcApi.machiningRejections(organization.id, from || undefined, to || undefined),
            () => dcApi.outwardDeliveryRejections(organization.id, from || undefined, to || undefined),
          ])
          const all = dedupeBySourceDc([
            ...rowsFrom(material, 'Material rejections', normaliseMaterial, errors),
            ...rowsFrom(machining, 'Machining rejections', normaliseMachining, errors),
            ...rowsFrom(outward, 'Outward delivery rejections', normaliseOutwardDelivery, errors),
          ])
          const byReason = applyRejectionFilter(onlyRejected(all), rejectionFilter)
          const filtered = showOutwardOnly
            ? byReason.filter(row => row.sourceDcType === 'outward_customer')
            : byReason
          if (!active) return
          setColumns(['sourceDcNumber', 'sourceDcType', 'inwardDcNumber', 'operationDate', 'partyName', 'partNumber', 'lineNo', 'rejectionQty', 'rejectionReason'])
          setError(errors.length ? errors.join(' · ') : '')
          setRows(filtered as unknown as Row[])
          return
        }

        let data: Row[] = []
        switch (report) {
          case 'inward-register':
            data = (await dcApi.register(organization.id, { dc_type: 'inward', from: from || undefined, to: to || undefined })) as Row[]
            break
          case 'outward-register':
            data = (await dcApi.register(organization.id, { dc_type: 'outward_customer', from: from || undefined, to: to || undefined })) as Row[]
            break
        }
        if (!active) return
        setRows(data)
        setColumns(
          data.length
            ? Object.keys(data[0]!).filter(column => !HIDDEN_COLUMNS.has(column))
            : [],
        )
      } catch (cause) {
        if (active) setError(describeError(cause, 'Could not build this report.'))
      } finally {
        if (active) setLoading(false)
      }
    })()
    return () => { active = false }
  }, [organization, report, from, to, rejectionFilter, showOutwardOnly])

  const showDateFilter = current.dateFilter
  const showRejectionFilter = report === 'rejection-report'

  /** The report ordered on one column, then paged. Sorting happens before
   *  slicing so page 1 is the newest rejection, not an arbitrary 25 rows. */
  const rejectionRows = useMemo(() => {
    const sorted = [...(rows as RejectionRow[])].sort((a, b) => {
      const av = a[sortKey]
      const bv = b[sortKey]
      // Nulls (a material rejection has no line number) always sort last,
      // whichever direction is applied.
      if (av == null && bv == null) return 0
      if (av == null) return 1
      if (bv == null) return -1
      const cmp = typeof av === 'number' && typeof bv === 'number'
        ? av - bv
        : String(av).localeCompare(String(bv))
      return sortDir === 'asc' ? cmp : -cmp
    })
    const start = (rejectionPage - 1) * REJECTION_PAGE_SIZE
    return sorted.slice(start, start + REJECTION_PAGE_SIZE)
  }, [rows, rejectionPage, sortKey, sortDir])

  const registerRows = useMemo(() => {
    const sorted = [...rows].sort((a, b) => {
      const av = a[sortKey]
      const bv = b[sortKey]
      if (av == null && bv == null) return 0
      if (av == null) return 1
      if (bv == null) return -1
      const cmp = typeof av === 'number' && typeof bv === 'number'
        ? av - bv
        : String(av).localeCompare(String(bv))
      return sortDir === 'asc' ? cmp : -cmp
    })
    const start = (registerPage - 1) * REJECTION_PAGE_SIZE
    return sorted.slice(start, start + REJECTION_PAGE_SIZE)
  }, [rows, registerPage, sortKey, sortDir])

  /** Clicking a column header orders on it; clicking the active one flips. */
  const toggleSort = (key: keyof RejectionRow) => {
    if (key === sortKey) setSortDir(d => (d === 'asc' ? 'desc' : 'asc'))
    else { setSortKey(key); setSortDir('desc') }
    setRejectionPage(1)
  }

  return (
    <>
      <PageTitle
        eyebrow="REPORTS"
        title="Delivery Challan Reports"
        description="Inward, outward, quality and reconciliation reporting built from the actual challan records."
      />
      <Card className="dc-card">
        <div className="field-grid">
          <label className="field">
            <span>Report</span>
            <select value={report} onChange={e => setReport(e.target.value as ReportKey)}>
              {REPORTS.map(r => <option key={r.key} value={r.key}>{r.label}</option>)}
            </select>
            <small>{current.description}</small>
          </label>
          {showRejectionFilter && (
            <>
              <label className="field">
                <span>Rejection reason</span>
                <select value={rejectionFilter} onChange={e => setRejectionFilter(e.target.value)}>
                  <option value="all Rejections">all Rejections</option>
                  {REJECTION_REASONS.map(reason => (
                    <option key={reason} value={reason}>{reason}</option>
                  ))}
                  <option value="other">other</option>
                </select>
              </label>
              <label className="field">
                <span>Show</span>
                <select value={showOutwardOnly ? 'outward' : 'all'} onChange={e => setShowOutwardOnly(e.target.value === 'outward')}>
                  <option value="outward">Outward DCs only</option>
                  <option value="all">All rejection types</option>
                </select>
                <small>Outward delivery challans show per-line rejected qty and reason.</small>
              </label>
            </>
          )}
          {showDateFilter && <DateField label="From" value={from} onChange={setFrom} />}
          {showDateFilter && <DateField label="To" value={to} onChange={setTo} />}
        </div>
        <Button variant="secondary" disabled={rows.length === 0} onClick={() => exportRows(rows, `dc-${report}`, columns)}>
          <Download size={16} /> Export CSV
        </Button>
      </Card>

      {error && <p role="alert" className="error-box">{error}</p>}
      {loading ? <Loading label="Building report..." /> : rows.length === 0 ? (
        <Card className="top-gap">
          <EmptyState
            title={noHistory ? 'No historical data' : 'No data for this period'}
            description={noHistory
              ? 'Machining results are only recorded from the point this module was used. Earlier production history was never captured and cannot be reconstructed.'
              : 'Widen the date range, or record the transactions this report summarises.'}
            action="Open the DC dashboard"
            href="/dc-dashboard"
          />
        </Card>
      ) : (
        <Card className="top-gap">
          <div className="section-header">
            <h2>{current.label}</h2>
            <span className="muted">{rows.length} row{rows.length === 1 ? '' : 's'}</span>
          </div>
          <div className="table-scroll">
            {report === 'rejection-report' ? (
              <>
                <table>
                  <thead>
                    <tr>
                      <th>Source Dc Number</th>
                      <th>Source Dc Type</th>
                      <th>Inward Dc Number</th>
                      <SortableTh label="Operation Date" active={sortKey === 'operationDate'} direction={sortDir} onToggle={() => toggleSort('operationDate')} />
                      <th>Party Name</th>
                      <SortableTh label="Part Number" active={sortKey === 'partNumber'} direction={sortDir} onToggle={() => toggleSort('partNumber')} />
                      <SortableTh label="Line No" active={sortKey === 'lineNo'} direction={sortDir} onToggle={() => toggleSort('lineNo')} />
                      <SortableTh label="Rejection Quantity" active={sortKey === 'rejectionQty'} direction={sortDir} onToggle={() => toggleSort('rejectionQty')} />
                      <SortableTh label="Rejection Reason" active={sortKey === 'rejectionReason'} direction={sortDir} onToggle={() => toggleSort('rejectionReason')} />
                    </tr>
                  </thead>
                  <tbody>
                    {rejectionRows.map((row, index) => {
                      const r = row as unknown as RejectionRow
                      return (
                        <tr key={index}>
                          <td>
                            {r.sourceDcNumber && r.sourceDcId ? (
                              <Link className="table-primary" to={challanPath(r.sourceDcId, r.sourceDcType)}>
                                {r.sourceDcNumber}
                              </Link>
                            ) : r.sourceDcNumber}
                          </td>
                          <td>{r.sourceDcType}</td>
                          <td>{r.inwardDcNumber ?? '—'}</td>
                          <td>{r.operationDate ? displayDate(r.operationDate) : '—'}</td>
                          <td>{r.partyName ?? '—'}</td>
                          <td>{r.partNumber ?? '—'}</td>
                          <td className="num">{r.lineNo ?? '—'}</td>
                          <td className="num">{qty(r.rejectionQty)}</td>
                          <td>{r.rejectionReason ?? '—'}</td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
                <Pagination
                  page={rejectionPage}
                  count={rows.length}
                  size={REJECTION_PAGE_SIZE}
                  onChange={setRejectionPage}
                />
              </>
            ) : (
              <>
                <ReportTable rows={registerRows} columns={columns} />
                <Pagination
                  page={registerPage}
                  count={rows.length}
                  size={REJECTION_PAGE_SIZE}
                  onChange={setRegisterPage}
                />
              </>
            )}
          </div>
        </Card>
      )}
    </>
  )
}

/** Each report gets the columns that matter for it, rather than a generic dump. */
function ReportTable({ rows, columns }: { rows: Row[]; columns: string[] }) {
  const numeric = new Set([
    'line_count', 'total_quantity', 'total_declared', 'received_qty', 'pending_inspection_qty',
    'accepted_qty', 'rejected_qty', 'shortage_qty', 'excess_qty', 'quantity_rejected',
    'quantity_returned', 'quantity_scrapped', 'outstanding', 'accepted_output_quantity',
    'machining_rejection_quantity', 'rework_quantity', 'scrap_quantity', 'process_loss_quantity',
    'accepted_quantity', 'rejected_quantity', 'rework_quantity', 'pending_quantity', 'received_total',
    'accepted_material', 'pending_qty', 'qty_sent', 'returned_qty', 'at_vendor', 'qty_dispatched',
    'acceptance_rate', 'material_rejected', 'machining_rejected', 'material_returned', 'inspected_qty',
  ])

  const humanise = (key: string) =>
    key.replaceAll('_', ' ').replace(/\b\w/g, character => character.toUpperCase())

  const cell = (key: string, value: string | number | boolean | null | undefined) => {
    if (value === null || value === undefined || value === '') return '—'
    if (numeric.has(key)) return qty(Number(value))
    if (typeof value === 'boolean') return value ? 'Yes' : 'No'
    if (/date$/.test(key) && /^\d{4}-\d{2}-\d{2}$/.test(String(value))) return displayDate(String(value))
    return String(value)
  }

  const challanLink = (row: Row): { id: string; type: string } | null => {
    const id = row.dc_id ?? row.id ?? row.source_dc_id
    const type = row.dc_type ?? row.source_dc_type
    if (!id || !type) return null
    return { id: String(id), type: String(type) }
  }

  const shown = columns.filter(column => column !== 'id' && !HIDDEN_COLUMNS.has(column))

  return (
    <table>
      <thead>
        <tr>{shown.map(column => <th key={column} className={numeric.has(column) ? 'num' : ''}>{humanise(column)}</th>)}</tr>
      </thead>
      <tbody>
        {rows.map((row, index) => {
          const target = challanLink(row)
          return (
            <tr key={index}>
              {shown.map(column => {
                const value = cell(column, row[column])
                const isChallanNumber = column === 'dc_number' || column === 'source_dc_number'
                return (
                  <td key={column} className={numeric.has(column) ? 'num' : ''}>
                    {isChallanNumber && target ? (
                      <Link className="table-primary" to={challanPath(target.id, target.type)}>{value}</Link>
                    ) : (
                      value
                    )}
                  </td>
                )
              })}
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}

export function DcSettingsPage() {
  const { organization } = useAuth()
  const [settings, setSettings] = useState<Array<{ dc_type: string; prefix: string; segment_code: string; padding: number }>>([])
  const [options, setOptions] = useState<Array<{ id: string; option_group: string; option_value: string; is_active: boolean }>>([])
  const [drafts, setDrafts] = useState<Record<string, { prefix: string; segment_code: string; padding: string }>>({})
  const [newOption, setNewOption] = useState({ option_group: 'mot', option_value: '' })
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')

  const GROUPS = [
    ['mot', 'Transport modes'],
    ['destination_type', 'Destination types'],
    ['processing_operation', 'Processing operations'],
    ['rejection_reason', 'Rejection reasons'],
    ['disposition', 'Rejection dispositions'],
    ['unit', 'Units of measure'],
    ['receipt_type', 'Material receipt types'],
    ['movement_type', 'Movement types'],
    ['delivery_purpose', 'Delivery purposes'],
  ]

  async function load() {
    if (!organization) return
    try {
      await dcApi.bootstrapOptions()
      const [s, o] = await Promise.all([dcApi.settings(organization.id), dcApi.options(organization.id)])
      setSettings(s as never)
      setOptions(o as never)
      setDrafts(Object.fromEntries(s.map(row => [
        row.dc_type,
        { prefix: row.prefix, segment_code: row.segment_code, padding: String(row.padding) },
      ])))
    } catch (cause) {
      setError(describeError(cause, 'Could not load DC settings.'))
    }
  }

  useEffect(() => { void load() }, [organization])

  async function save(type: string) {
    if (!organization) return
    const draft = drafts[type]
    if (!draft) return
    setBusy(true); setError(''); setMessage('')
    try {
      await dcApi.updateSettings(organization.id, {
        dc_type: type,
        prefix: draft.prefix,
        segment_code: draft.segment_code,
        padding: Number(draft.padding) || 4,
      })
      setMessage('Numbering updated. It applies to the next document allocated.')
      await load()
    } catch (cause) {
      setError(describeError(cause, 'Could not save the numbering settings.'))
    } finally { setBusy(false) }
  }

  async function addOption() {
    if (!organization || !newOption.option_value.trim()) return
    setBusy(true); setError(''); setMessage('')
    try {
      await dcApi.saveOption(organization.id, { ...newOption, is_active: true })
      setNewOption({ option_group: newOption.option_group, option_value: '' })
      setMessage('Option added.')
      await load()
    } catch (cause) {
      setError(describeError(cause, 'Could not add the option.'))
    } finally { setBusy(false) }
  }

  return (
    <>
      <PageTitle
        eyebrow="CONFIGURATION"
        title="DC Settings"
        description="Document numbering and the configurable lists used across the module. Only administrators can change DC settings."
      />
      {error && <p role="alert" className="error-box">{error}</p>}
      {message && <p role="status" className="success-box">{message}</p>}
      {organization?.role !== 'admin' && (
        <Card className="top-gap"><EmptyState title="Administrators only" description="Ask a workspace administrator to change DC settings." /></Card>
      )}

      <Card className="dc-card top-gap">
        <h2>Document numbering</h2>
        <p className="muted">
          Numbers are allocated by a row-locked database sequence and are never reused, including for cancelled documents.
        </p>
        <div className="table-scroll">
          <table>
            <thead><tr><th>Document type</th><th>Prefix</th><th>Segment</th><th>Padding</th><th>Format</th><th /></tr></thead>
            <tbody>
              {settings.map(row => {
                const draft = drafts[row.dc_type] ?? { prefix: row.prefix, segment_code: row.segment_code, padding: String(row.padding) }
                return (
                  <tr key={row.dc_type}>
                    <td className="table-primary">{row.dc_type.replaceAll('_', ' ')}</td>
                    <td><input value={draft.prefix} onChange={e => setDrafts(old => ({ ...old, [row.dc_type]: { ...draft, prefix: e.target.value } }))} aria-label={`Prefix for ${row.dc_type}`} /></td>
                    <td><input value={draft.segment_code} onChange={e => setDrafts(old => ({ ...old, [row.dc_type]: { ...draft, segment_code: e.target.value } }))} aria-label={`Segment for ${row.dc_type}`} /></td>
                    <td><input className="dc-qty-input" type="number" min="1" max="10" value={draft.padding} onChange={e => setDrafts(old => ({ ...old, [row.dc_type]: { ...draft, padding: e.target.value } }))} aria-label={`Padding for ${row.dc_type}`} /></td>
                    <td className="mono">
                      {draft.prefix}/{draft.segment_code}/26-27/{'0'.repeat(Math.max(1, Number(draft.padding) || 4))}1
                    </td>
                    <td><Button disabled={busy} onClick={() => void save(row.dc_type)}>Save</Button></td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </Card>

      <Card className="dc-card top-gap">
        <h2>Option lists</h2>
        <p className="muted">These replace hardcoded dropdowns. Add what your operation actually uses.</p>
        <div className="dc-return-row">
          <label className="field">
            <span>List</span>
            <select value={newOption.option_group} onChange={e => setNewOption(old => ({ ...old, option_group: e.target.value }))}>
              {GROUPS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <Field label="New value" value={newOption.option_value} onChange={e => setNewOption(old => ({ ...old, option_value: e.target.value }))} />
          <Button disabled={busy || !newOption.option_value.trim()} onClick={() => void addOption()}>Add</Button>
        </div>
        {GROUPS.map(([group, label]) => {
          const values = options.filter(option => option.option_group === group)
          return (
            <div key={group} className="dc-option-group">
              <h3>{label} <span className="muted">({values.length})</span></h3>
              <div className="chip-row">
                {values.length === 0 && <span className="muted">No values configured.</span>}
                {values.map(option => <span key={option.id} className="chip">{option.option_value}</span>)}
              </div>
            </div>
          )
        })}
      </Card>

      <Card className="dc-card top-gap">
        <h2>Where these settings are used</h2>
        <p className="muted">
          Numbering and option lists are per workspace. Party records are shared with Billing Management, so
          a supplier added for a challan is also available as a customer record. See{' '}
          <Link to="/settings">workspace settings</Link>.
        </p>
      </Card>
    </>
  )
}
