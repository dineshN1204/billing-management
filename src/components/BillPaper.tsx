import { amountInWords } from '../lib/amount-in-words'
import { billRemaining } from '../lib/calculations'
import type { BillReferences } from '../lib/bill-references'
import { referenceText } from '../lib/bill-references'
import { displayDate, plainAmount, rupeeDisplay } from '../lib/format'
import type { Company } from '../lib/bill-pdf'
import type { Bill, BillItem, BillPaymentHistoryRow } from '../lib/types'

type Props = {
  bill: Bill
  items: BillItem[]
  company: Company
  references: BillReferences
  paymentTerms: string[]
  payments?: BillPaymentHistoryRow[]
}

/**
 * A labelled value line, omitted entirely when there is nothing to put beside it.
 *
 * A line reading "Payment method —" on a challan is not a neutral placeholder:
 * it reads as a gap in the record. Same gate as the PDF, and this preview is
 * what the customer is shown before the download.
 */
function Detail({ label, value }: { label: string; value: string | null | undefined }) {
  if (!value || !value.trim()) return null
  return (
    <>
      <dt>{label}</dt><dd>{value}</dd>
    </>
  )
}

/**
 * A label and its value, side by side with a visible gap between them.
 * Matches the PDF's Customer DC / Outward DC layout so the screen, the printout
 * and the downloaded file read the same way.
 */
function RefPair({ label, value }: { label: string; value: string | null | undefined }) {
  if (!value || !value.trim()) return null
  return (
    <div className="bill-ref-pair">
      <span className="bill-ref-label">{label}</span>
      <span className="bill-ref-value">{value}</span>
    </div>
  )
}

/**
 * The A4 tax invoice, as a document.
 *
 * It is intentionally not styled like the rest of the app: an invoice is a
 * document that gets filed, signed and sent to a customer, so it is laid out as a
 * document rather than as an application screen. The markup here mirrors
 * `buildBillDefinition` one-for-one, so the on-screen preview, the browser
 * printout and the downloaded PDF are the same document viewed three ways.
 */
export function BillPaper({ bill, items, company, references, paymentTerms, payments = [] }: Props) {
  const hasDiscount = Number(bill.discount_total) > 0
  const hasPayment = bill.payment_status !== 'unpaid'

  return (
    <div className="bill-paper">
      {/* Header: company on the left, tax-invoice identity on the right. */}
      <header className="bill-head">
        <div className="bill-company">
          <strong>{company.name}</strong>
          {company.address && <p>{company.address}</p>}
          {company.phone && <p>Phone: {company.phone}</p>}
          {company.email && <p>Email: {company.email}</p>}
          {company.gstin && <p className="mono">GSTIN: {company.gstin}</p>}
        </div>
        <div className="bill-title">
          <div className="bill-eyebrow">TAX INVOICE</div>
          <div className="bill-number">Bill No: {bill.bill_number}</div>
          <div className="bill-date">Bill Date: {displayDate(bill.bill_date)}</div>
          <div className="bill-fy">Financial year: {bill.financial_year}</div>
        </div>
      </header>

      {/* Billed-to buyer on the left, invoice details on the right. */}
      <section className="bill-party">
        <div className="bill-billed-to">
          <span className="bill-label">BILLED TO</span>
          <strong>{bill.customer_name}</strong>
          {bill.customer_address && <p>{bill.customer_address}</p>}
          {bill.customer_gstin && <p className="mono">GSTIN: {bill.customer_gstin}</p>}
          {bill.customer_phone && <p>Phone: {bill.customer_phone}</p>}
          {bill.customer_email && <p>Email: {bill.customer_email}</p>}
        </div>
        <div className="bill-details">
          <span className="bill-label">INVOICE DETAILS</span>
          <dl>
            <Detail label="Place of supply" value={bill.place_of_supply} />
            <Detail label="Tax type" value={bill.tax_mode === 'intra' ? 'CGST + SGST' : 'IGST'} />
            <Detail label="Payment status" value={bill.payment_status} />
            {payments.length > 0 ? payments.filter(p => !p.voided).sort((a, b) => (a.payment_date ?? '').localeCompare(b.payment_date ?? '')).map((p, i) => (
              <Detail key={i} label={`Payment ${i + 1}`} value={`${displayDate(p.payment_date)} · ${p.payment_method ? p.payment_method.replace(/_/g, ' ') : 'not recorded'} · ${plainAmount(p.amount)}`} />
            )) : (
              <>
                {bill.payment_date && <Detail label="Payment date" value={displayDate(bill.payment_date)} />}
                {bill.payment_method && <Detail label="Payment method" value={bill.payment_method} />}
              </>
            )}
            {hasPayment && (
              <>
                <Detail label="Amount received" value={plainAmount(bill.paid_amount ?? 0)} />
                <Detail label="Balance due" value={plainAmount(billRemaining(bill))} />
              </>
            )}
          </dl>
        </div>
      </section>

      {/* The challans this bill answers to. Omitted entirely when there are none,
          rather than left as a labelled gap. */}
      {(references.customerDcNumbers.length > 0 || references.outwardDcNumbers.length > 0) && (
        <section className="bill-references">
          <span className="bill-label">DELIVERY CHALLANS</span>
          <div className="bill-ref-grid">
            {references.customerDcNumbers.length > 0 && <RefPair label="CUSTOMER DC" value={referenceText(references.customerDcNumbers)} />}
            {references.outwardDcNumbers.length > 0 && <RefPair label="OUTWARD DC" value={referenceText(references.outwardDcNumbers)} />}
          </div>
        </section>
      )}

      {/* Line items. The discount column follows the PDF: present only when the bill
          actually carries a discount. */}
      <table className="bill-items">
        <thead>
          <tr>
            <th>#</th>
            <th>Product</th>
            <th>HSN</th>
            <th>Qty</th>
            <th>Rate (Rs.)</th>
            {hasDiscount && <th>Discount (Rs.)</th>}
            <th>Taxable (Rs.)</th>
            <th>GST %</th>
            <th>Tax (Rs.)</th>
            <th>Amount (Rs.)</th>
          </tr>
        </thead>
        <tbody>
          {items.map((item, index) => (
            <tr key={item.id}>
              <td className="num">{index + 1}</td>
              <td className="bill-desc">
                <strong>{item.product_code || item.product_name}</strong>
                {item.product_code && item.product_name && <small>{item.product_name}</small>}
                {item.description && item.description !== item.product_name && <small>{item.description}</small>}
              </td>
              <td className="mono">{item.hsn_code || '—'}</td>
              <td className="num">{plainAmount(item.quantity)} {item.unit}</td>
              <td className="num">{plainAmount(item.rate)}</td>
              {hasDiscount && <td className="num">{plainAmount(item.discount)}</td>}
              <td className="num">{plainAmount(item.taxable_amount)}</td>
              <td className="num">{item.gst_rate}%</td>
              <td className="num">{plainAmount(item.cgst_amount + item.sgst_amount + item.igst_amount)}</td>
              <td className="amount">{plainAmount(item.line_total)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      {/* Amount in words on the left, the running totals on the right. */}
      <div className="bill-totals-wrap">
        <div className="bill-amount-words">
          <span className="bill-label">AMOUNT IN WORDS</span>
          <p className="bill-amount-in-words">{amountInWords(Number(bill.grand_total))}</p>
        </div>
        <dl className="bill-totals">
          <div><dt>Subtotal</dt><dd>Rs. {rupeeDisplay(bill.subtotal)}</dd></div>
          {hasDiscount && <div><dt>Discount</dt><dd>- Rs. {rupeeDisplay(bill.discount_total)}</dd></div>}
          <div><dt>Taxable amount</dt><dd>Rs. {rupeeDisplay(bill.taxable_amount)}</dd></div>
          {bill.tax_mode === 'intra' && (
            <>
              <div><dt>CGST</dt><dd>Rs. {rupeeDisplay(bill.cgst_amount)}</dd></div>
              <div><dt>SGST</dt><dd>Rs. {rupeeDisplay(bill.sgst_amount)}</dd></div>
            </>
          )}
          <div className="bill-grand-total"><dt>Grand total</dt><dd>Rs. {rupeeDisplay(bill.grand_total)}</dd></div>
        </dl>
      </div>

      {/* Everything below the totals is pushed to the physical bottom of the page,
          so a one-item bill still shows bank details, signature and terms at the
          very bottom edge instead of floating right under the table. */}
      <div className="bill-bottom">
        {(company.bank_name || company.bank_branch || company.bank_account_number || company.bank_ifsc || company.bank_account_name) && (
          <div className="bill-bank-details">
            <p className="bill-bank-label">Bank Details</p>
            {company.bank_name && <p><strong>Bank:</strong> {company.bank_name}</p>}
            {company.bank_branch && <p><strong>Branch:</strong> {company.bank_branch}</p>}
            {company.bank_account_name && <p><strong>A/c Name:</strong> {company.bank_account_name}</p>}
            {company.bank_account_number && <p><strong>Account Number:</strong> {company.bank_account_number}</p>}
            {company.bank_ifsc && <p className="mono"><strong>IFSC:</strong> {company.bank_ifsc}</p>}
          </div>
        )}
        {paymentTerms.length > 0 && (
          <div className="bill-footer-block">
            <div className="bill-terms">
              <p className="bill-terms-label">Terms and Conditions:</p>
              {paymentTerms.map((term: string, index: number) => (
                <p className="bill-terms-body" key={index}>{term}</p>
              ))}
            </div>
            <div className="bill-signature">
              <p className="bill-signed-to">For {company.name}</p>
              <p>____________________________</p>
              <small className="bill-label">Authorised signatory</small>
            </div>
          </div>
        )}
        {paymentTerms.length === 0 && (
          <div className="bill-signature">
            <p className="bill-signed-to">For {company.name}</p>
            <p>____________________________</p>
            <small className="bill-label">Authorised signatory</small>
          </div>
        )}
      </div>
    </div>
  )
}
