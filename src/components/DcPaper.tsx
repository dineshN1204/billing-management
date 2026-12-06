import type { DcBundle, DcItem } from '../lib/dc-types'
import { DC_TYPE_TITLE } from '../lib/dc-types'
import { displayDate, displayDateTime } from '../lib/format'
import { MachiningMergeRow, mergeMachiningRows, qty } from '../lib/dc-quantities'

type Company = { name: string; gstin?: string | null; address?: string | null; phone?: string | null; email?: string | null }

// Declared = the Declared Qty typed on this outward DC line.
export const declaredOf = (item: { declared_qty: number }): number => item.declared_qty

export const remainingOf = (item: { declared_qty: number; qty_dispatched: number; rejected_qty: number }): number =>
  Math.max(0, item.declared_qty - item.qty_dispatched - item.rejected_qty)

export const showRemaining = (items: Array<{ declared_qty: number; qty_dispatched: number; rejected_qty: number }>): boolean =>
  items.some(item => remainingOf(item) > 0)

const label = (text: string) => <span className="dc-label">{text}</span>
const val = (value: string | null | undefined, fallback = '—') => (
  <span>{value && value.trim() ? value : fallback}</span>
)

/**
 * One label-and-value line that disappears when there is nothing to put beside
 * it.
 *
 * A challan is a document that gets filed, signed and sometimes attached to a
 * vehicle, so a row reading "Customer order —" is not a neutral placeholder:
 * it reads as a gap in the record. Same rule as the PDF, and this preview is
 * what the customer is shown before the download.
 */
function Row({ label: text, value }: { label: string; value: string | null | undefined }) {
  if (!value || !value.trim()) return null
  return <><dt>{text}</dt><dd>{value}</dd></>
}

/**
 * The A4 challan, used for both on-screen preview and printing.
 *
 * It is intentionally not styled like the rest of the app: a delivery challan is
 * a document that gets filed, signed and sometimes attached to a vehicle, so it
 * is laid out as a document rather than as an application screen.
 */
export function DcPaper({ bundle, company, pendingMachining }: { bundle: DcBundle; company: Company; pendingMachining?: MachiningMergeRow[] }) {
  const d = bundle.document
  const isInward = d.dc_type === 'inward'
  // Saved machining results plus any pending (unsaved) form input. Pending
  // results take precedence per line so the preview shows what the operator
  // just typed, matching what the downloaded PDF will contain.
  const savedMachiningRows = mergeMachiningRows(bundle.machining_results, id => bundle.items?.find(i => i.id === id)?.line_no, id => bundle.items?.find(i => i.id === id)?.declared_qty)
  const allMachiningRows = pendingMachining && pendingMachining.length > 0
    ? mergePendingWithSaved(pendingMachining, savedMachiningRows)
    : savedMachiningRows
  // Same gate as the PDF, so what the customer is shown before the download is
  // what the downloaded file contains.
  const hasMachining = d.dc_type === 'outward_customer' && allMachiningRows.length > 0
  // Only print the rejection columns on an outward challan when at least one
  // line actually has a rejected quantity; otherwise the empty columns add noise.
  const showRejection = d.dc_type === 'outward_customer'
    && bundle.items.some(item => (item.rejected_qty ?? 0) > 0)
  // What the customer signed for at the other end. Rendered only once there is
  // something to sign, so a challan printed at dispatch time is not carrying an
  // empty block that implies the delivery was confirmed and merely not recorded.
  const hasDelivery = false
  // Every customer DC number this challan touches: the ones on its own lines,
  // and the ones behind the lines it drew from. Always a list, because one
  // inward challan can carry material from several of the customer's own
  // challans.
  //
  // Challans created before the per-line number existed (0026) carry theirs in
  // the header column instead, which nothing writes to any more. Falling back
  // to it is what stops those old records printing with no customer number at
  // all - the data is not discarded, only no longer typed.
  const customerDcNumbers = bundle.customer_dc_numbers?.length
    ? bundle.customer_dc_numbers
    : [...new Set([
      ...bundle.items.flatMap(item =>
        [item.customer_dc_number, item.source_inward_customer_dc_number]
          .filter((value): value is string => Boolean(value && value.trim())),
      ),
      ...(bundle.items.every(item => !item.customer_dc_number && !item.source_inward_customer_dc_number)
        ? [d.external_dc_number ?? '']
        : []),
    ].filter(value => value.trim() !== ''))].sort((a, b) => a.localeCompare(b))

  // Transport details run full-width on their own (inward challans have no
  // delivery block). When a delivery block exists, the two sit side by side so
  // the document does not grow a second page just to hold it. Rows that have no
  // value are left off entirely - a dash reads as a gap in the record.
  const transportRows: Array<[string, string | null]> = [
    ['Mode', d.mode_of_transport],
    ['Transporter', d.transporter_name],
    ['Vehicle', d.vehicle_number],
    ['Driver', d.driver_name],
    ['Driver contact', d.driver_contact],
    ['LR / docket', d.lr_number ?? d.docket_number],
    ['E-way bill', d.eway_bill_number],
    ['Packages', d.package_count === null || d.package_count === 0 ? null : String(d.package_count)],
  ].filter(([, value]) => Boolean(value && value.trim())) as Array<[string, string]>

  const transportSection = transportRows.length > 0 ? (
    <section className="dc-transport">
      {label('TRANSPORT DETAILS')}
      <dl>
        {transportRows.map(([text, value]) => (
          <div key={text}><dt>{text}</dt><dd>{value}</dd></div>
        ))}
      </dl>
    </section>
  ) : null



  return (
    <div className="dc-paper">
      <header className="dc-paper-head">
        <div>
          <h1>{company.name}</h1>
          {company.address && <p>{company.address}</p>}
          {company.phone && <p>{company.phone}</p>}
          {company.email && <p>{company.email}</p>}
          {company.gstin && <p className="mono">GSTIN: {company.gstin}</p>}
        </div>
        <div className="dc-paper-title">
          <h2>{DC_TYPE_TITLE[d.dc_type]}</h2>
          <p className="dc-number">{d.dc_number}</p>
          <p>{displayDate(d.dc_date)}</p>
          <p className="dc-status">
            {d.dc_type === 'outward_customer' && d.status !== 'draft'
              ? bundle.items.some(item => remainingOf(item) > 0)
                ? 'Partially delivered'
                : 'Delivered'
              : d.status.replaceAll('_', ' ')}
          </p>
          {d.cancelled_at && <p className="dc-cancelled">CANCELLED</p>}
        </div>
      </header>

      <section className="dc-party">
        {label(isInward ? 'RECEIVED FROM' : d.dc_type === 'outward_customer' ? 'DELIVERED TO' : 'DISPATCHED TO')}
        <strong>{d.party_name}</strong>
        {d.party_gstin && <div className="mono">GSTIN: {d.party_gstin}</div>}
        {d.party_contact_person && <div>Contact: {d.party_contact_person}</div>}
        {d.party_phone && <div>{d.party_phone}</div>}
        {d.party_email && <div>{d.party_email}</div>}
        {(d.party_ship_to || d.party_address) && <div>{val(d.party_ship_to ?? d.party_address)}</div>}
        {d.party_pincode && <div>PIN: {d.party_pincode}</div>}
      </section>

      {/* Only what has been recorded. A row reading "Customer order —" tells
          the reader nothing and reads as a gap in the record; a challan is a
          document that gets filed and signed. The same rule governs the PDF, and
          this preview is what the customer is shown before the download. */}
      <section className="dc-references">
        <dl>
          <Row label={d.dc_type === 'inward' ? 'Customer DC no.' : 'Against customer DC'} value={customerDcNumbers.join(', ')} />
          {isInward && <Row label="Material receipt type" value={d.receipt_type ?? ''} />}
          {isInward && <Row label="Notes from the customer DC" value={d.external_notes ?? ''} />}
          <Row label="Purchase order" value={d.purchase_order_no ?? ''} />
          <Row label="Financial year" value={d.financial_year ?? ''} />
        </dl>
        <dl>
          <Row label="Purpose" value={d.purpose ?? d.movement_type ?? d.delivery_purpose ?? ''} />
          <Row label="Required by" value={d.expected_arrival_at ? displayDate(d.expected_arrival_at) : ''} />
        </dl>
      </section>

      {label('ITEMS')}
      <table className="dc-items">
        <thead>
          <tr>
            <th>#</th><th>Part no.</th><th>Cust DC</th><th>desc</th><th>draw no.</th>
            {isInward ? <th className="num">qty</th> : (
              <>
                <th className="num">Declared</th>
                <th className="num">Qty</th>
                {showRejection && <th className="num">Rej Qty</th>}
                {showRejection && <th>Rej Reason</th>}
                {showRemaining(bundle.items) && <th className="num">Rem</th>}
              </>
            )}
            <th>Unit</th>
          </tr>
        </thead>
        <tbody>
          {bundle.items.map((item, index) => {
            const remaining = remainingOf(item)
            return (
              <tr key={item.id}>
                <td>{index + 1}</td>
                <td>
                  <strong>{item.part_number}</strong>
                  {item.customer_part_number && <small>Cust: {item.customer_part_number}</small>}
                </td>
                {/* Which of the customer's own challans this material arrived on.
                    Printed per line on an outward challan too, so the customer can
                    match the delivery against the challans they actually sent. */}
                <td className="mono">{item.customer_dc_number || item.source_inward_customer_dc_number || ''}</td>
                <td>{val(item.description, '')}</td>
                <td>{item.drawing_number ? `${item.drawing_number}${item.drawing_revision ? ` (Rev ${item.drawing_revision})` : ''}` : ''}</td>
                {isInward
                  ? <td className="num">{qty(item.declared_qty)}</td>
                  : <>
                    <td className="num">{qty(item.declared_qty)}</td>
                    <td className="num">{qty(item.qty_dispatched)}</td>
                    {showRejection && <td className="num">{qty(item.rejected_qty)}</td>}
                    {showRejection && <td>{item.rejection_reason ?? ''}</td>}
                    {showRemaining(bundle.items) && <td className="num">{qty(remaining)}</td>}
                  </>}
                <td>{item.unit}</td>
              </tr>
            )
          })}
        </tbody>
      </table>

      {hasMachining && (
        <section className="dc-machining-summary">
          {label('Machining and processing results')}
          <table className="dc-items compact">
            <thead>
              <tr>
                <th className="mono">Line</th><th>Part no.</th><th>Operation</th><th className="num">Qty</th>
                <th className="num">Finished</th><th className="num">Rejected</th>
                <th className="num">Rework</th><th className="num">Scrap</th>
                <th className="num">Loss</th><th className="num">Remaining</th>
              </tr>
            </thead>
            <tbody>
              {allMachiningRows.map((row, index) => (
                <tr key={`${row.sourceDcItemId ?? row.partNumber}-${index}`}>
                <td className="mono">{row.lineNo ?? '—'}</td>
                  <td>{row.partNumber}</td>
                  <td>{row.operation}</td>
                  {/* The unit rides with the quantity: input and output units can
                      differ on a conversion, and rejection, rework, scrap and loss
                      are all input-unit quantities. */}
                  <td className="num">{qty(row.quantity)} {row.inputUnit}</td>
                  <td className="num">{qty(row.finished)} {row.outputUnit}</td>
                  <td className="num">{qty(row.rejection)}</td>
                  <td className="num">{qty(row.rework)}</td>
                  <td className="num">{qty(row.scrap)}</td>
                  <td className="num">{qty(row.loss)}</td>
                  {/* What is still unmachined after every batch on this line. It
                      is the material still with the customer, and it is why the
                      line's total does not yet equal what was finished. */}
                  <td className="num">{qty(row.remaining)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

        {/* Full per-batch machining history, below the merged tally. Each row is
            one recorded batch, shown with its creation date and time so the
            customer can see every operation that was performed on this DC. */}
        {bundle.machining_results.length > 0 && (
          <section className="dc-machining-summary">
            {label('MACHINING HISTORY')}
            <table className="dc-items compact">
              <thead>
                <tr>
                  <th className="num">Line</th><th>Part no.</th><th>Operation</th><th className="num">Inp qty</th><th className="num">Finished</th><th className="num">Rejected</th><th className="num">Rework</th><th className="num">Scrap</th><th className="num">Loss</th><th className="num">Rem</th><th>Date</th>
                </tr>
              </thead>
              <tbody>
                {[...bundle.machining_results]
                  .sort((a, b) => a.created_at.localeCompare(b.created_at))
                  .map(result => {
                    const line = bundle.items.find(i => i.id === result.source_dc_item_id)?.line_no
                    return (
                      <tr key={result.id}>
                        <td className="num">{line ?? '—'}</td>
                        <td>{result.part_number}</td>
                        <td>{result.operation}</td>
                        <td className="num">{qty(result.input_quantity)} {result.input_unit}</td>
                        <td className="num">{qty(result.accepted_output_quantity)} {result.output_unit}</td>
                        <td className="num">{qty(result.machining_rejection_quantity)}</td>
                        <td className="num">{qty(result.rework_quantity)}</td>
                        <td className="num">{qty(result.scrap_quantity)}</td>
                        <td className="num">{qty(result.process_loss_quantity)}</td>
                        <td className="num">{qty(result.remaining_quantity)}</td>
                        <td>{displayDateTime(result.created_at)}</td>
                      </tr>
                    )
                  })}
              </tbody>
            </table>
          </section>
        )}

      {hasDelivery ? (
        <div className="dc-transport-delivery">{transportSection}</div>
      ) : transportSection}

      {(d.remarks || d.unloading_remarks || d.cancel_reason) && (
        <section className="dc-remarks">
          {d.remarks && <><div>{label('REMARKS')}</div><p>{d.remarks}</p></>}
          {d.unloading_remarks && <><div>{label('UNLOADING REMARKS')}</div><p>{d.unloading_remarks}</p></>}
          {d.cancel_reason && <><div>{label('CANCELLATION')}</div><p>{d.cancel_reason}</p></>}
        </section>
      )}

      <div className="dc-signatures">
        <div>
          <span className="sig-name">{val(d.prepared_by, '')}</span>
          <span className="line" />{label('Prepared by')}
        </div>
        <div>
          <span className="sig-name">{val(d.authorized_by, '')}</span>
          <span className="line" />{label('Authorized by')}
        </div>
        <div>
          <span className="sig-name">{val(d.receiver_name, '')}</span>
          <span className="line" />{label(isInward ? 'Received from' : 'Received by')}
        </div>
      </div>

      <p className="dc-disclaimer">This is a material movement record, not a tax invoice.</p>
    </div>
  )
}

/** One line's inspection state, used in lists and the item editor. */
export function inspectionBadge(item: DcItem) {
  if (!item.inspection_required) return <span className="status status-neutral">Not required</span>
  if (item.inspection_status === 'accepted') return <span className="status status-success">Accepted</span>
  if (item.inspection_status === 'partially_accepted') return <span className="status status-warning">Partially accepted</span>
  if (item.inspection_status === 'rejected') return <span className="status status-danger">Rejected</span>
  if (item.inspection_status === 'rework_required') return <span className="status status-warning">Rework required</span>
  if (item.inspection_status === 'partially_inspected') return <span className="status status-warning">Partially inspected</span>
  return <span className="status status-neutral">Pending inspection</span>
}

/**
 * Merge pending (unsaved) machining rows with saved rows. For each line
 * (identified by source_dc_item_id or line number), the pending row takes
 * precedence so the preview shows what the operator just typed.
 */
function mergePendingWithSaved(
  pending: MachiningMergeRow[],
  saved: MachiningMergeRow[],
): MachiningMergeRow[] {
  const byKey = new Map<string, MachiningMergeRow>()
  for (const row of saved) {
    const key = row.sourceDcItemId ?? `line-${row.lineNo}`
    byKey.set(key, row)
  }
  for (const row of pending) {
    const key = row.sourceDcItemId ?? `line-${row.lineNo}`
    byKey.set(key, row) // pending overrides saved
  }
  return Array.from(byKey.values())
}