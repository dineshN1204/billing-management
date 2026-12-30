/**
 * PDF generation for tax invoices.
 *
 * pdfmake is loaded with a dynamic import so it lands in its own chunk and costs
 * nothing until someone asks for a PDF - the same arrangement as the delivery
 * challan PDF.
 *
 * A bill is a tax invoice: it states the seller's details, the buyer's details,
 * the challans it answers to, the tax on every line, and the total in words as
 * well as in figures. Nothing here is invented - a company detail that is not on
 * file is left off the document rather than filled in with a guess, and the
 * screen that offers the download says so.
 *
 * Source note: this file is deliberately ASCII only. An em dash or a middle dot
 * written literally here has twice been re-encoded by a shell round trip and
 * corrupted the file, so the few places that need them use escapes instead.
 */
import type { Content, ContentText, TableCell, TDocumentDefinitions } from 'pdfmake/interfaces'
import { amountInWords } from './amount-in-words'
import { billRemaining } from './calculations'
import type { BillReferences } from './bill-references'
import { displayDate, plainAmount } from './format'
import { PDF_FONT_FAMILY, registerPdfFonts } from './pdf-fonts'
import type { Bill, BillItem, BillPaymentHistoryRow } from './types'

export type Company = {
  name: string
  gstin?: string | null
  address?: string | null
  phone?: string | null
  email?: string | null
  state_code?: string | null
  bank_name?: string | null
  bank_account_number?: string | null
  bank_account_name?: string | null
  bank_ifsc?: string | null
  bank_branch?: string | null
}

const EM = '—'

const ink = '#1b2f38'
const muted = '#78928e'
const rule = '#d5dfe1'
const band = '#f2f6f5'
const strong = '#1b5c50'

/** A label and its value, stacked label-above-value the way the challan PDF does it. Returns Content[]. */
const pairs = (rows: Array<[string, string]>): Content[] =>
  rows.flatMap(([label, value]) => [
    { text: label.toUpperCase(), style: 'label', margin: [0, 0, 0, 2] },
    { text: value, style: 'value', margin: [0, 0, 0, 6] },
  ])

const text = (value: string | null | undefined, fallback: string = EM) =>
  (value && value.trim() ? value : fallback)

/**
 * Relative column weights, as the percentage widths pdfmake actually understands.
 *
 * The weighted-star syntax ("* 0.5") was removed in pdfmake 0.3 and is not
 * replaced here. Percentages are the equivalent, and the final column absorbs
 * the rounding so a set of widths always totals exactly 100.
 */
function share(...weights: number[]): string[] {
  const total = weights.reduce((sum, weight) => sum + weight, 0)
  const parts = weights.slice(0, -1).map(weight => Number(((weight / total) * 100).toFixed(4)))
  const last = Number((100 - parts.reduce((sum, part) => sum + part, 0)).toFixed(4))
  return [...parts.map(part => `${part}%`), `${last}%`]
}

/** A header cell, centred in its column. */
const head = (value: string): ContentText => ({ text: value, style: 'th', alignment: 'center' })
/** A number cell, centred in its column. */
const num = (value: string | Content): ContentText => ({ text: value, style: ['td', 'num'], alignment: 'center' })
/** A text cell, centred in its column. */
const plain = (value: string | Content): ContentText => ({ text: value, style: 'td', alignment: 'center' })

/**
 * One row per bill line.
 *
 * The tax is shown as one column rather than two. Whether it is CGST and SGST
 * or IGST is stated once, in the heading of the tax summary underneath, so a
 * line does not repeat it.
 */
function itemRows(items: BillItem[], hasDiscount: boolean): TableCell[] {
  const rows: TableCell[] = [
    [
      head('#'),
      head('PRODUCT'),
      head('HSN'),
      head('QUANTITY'),
      head('RATE (RS.)'),
      ...(hasDiscount ? [head('DISCOUNT (RS.)')] : []),
      head('TAXABLE (RS.)'),
      head('GST %'),
      head('TAX (RS.)'),
      head('AMOUNT (RS.)'),
    ],
  ]

  for (const [index, item] of items.entries()) {
    rows.push([
      plain(String(index + 1)),
      plain([
        item.product_code || item.product_name,
        ...(item.product_code && item.product_name ? [{ text: item.product_name, style: 'sub' }] : []),
        ...(item.description && item.description !== item.product_name ? [{ text: item.description, style: 'sub' }] : []),
      ]),
      plain(item.hsn_code ?? ''),
      num(`${plainAmount(item.quantity)} ${item.unit}`),
      num(plainAmount(item.rate)),
      ...(hasDiscount ? [num(plainAmount(item.discount))] : []),
      num(plainAmount(item.taxable_amount)),
      num(`${plainAmount(item.gst_rate)}%`),
      num(plainAmount(item.cgst_amount + item.sgst_amount + item.igst_amount)),
      num(plainAmount(item.line_total)),
    ])
  }

  return rows
}

/**
 * The tax broken down by rate.
 *
 * A tax invoice has to show what each rate was applied to, which is what the
 * rate-wise summary is for. CGST and SGST are shown separately for a bill
 * within the state and IGST for a bill to another state - never both.
 */
/**
 * The totals, laid out like the on-screen preview: a label above its value, both
 * centred, in two columns - Subtotal | Taxable amount on the first row, the tax
 * split beneath it, and the Grand total spanning the full width in company green.
 *
 * Each cell is one stack of [label, value]; pdfmake draws it centred under its
 * column because the cell carries `alignment: 'center'`. The grid is built from
 * nested `columns` (one row of two cells at a time) rather than a table, so the
 * cell alignment and the spanning grand total behave exactly like the preview
 * and stay within pdfmake's own type system.
 */
function totalsGrid(bill: Bill, hasDiscount: boolean): Content[] {
  const rows: Array<[string, string]> = [
    ['Subtotal', `Rs. ${plainAmount(bill.subtotal)}`],
    ...(hasDiscount ? [[`Discount`, `- Rs. ${plainAmount(bill.discount_total)}`] as [string, string]] : []),
    ['Taxable amount', `Rs. ${plainAmount(bill.taxable_amount)}`],
  ]
  if (bill.tax_mode === 'intra') {
    rows.push(['CGST', `Rs. ${plainAmount(bill.cgst_amount)}`] as [string, string])
    rows.push(['SGST', `Rs. ${plainAmount(bill.sgst_amount)}`] as [string, string])
  } else {
    rows.push(['IGST', `Rs. ${plainAmount(bill.igst_amount)}`] as [string, string])
  }
  if (Number(bill.cess_amount) > 0) {
    rows.push(['Cess', `Rs. ${plainAmount(bill.cess_amount)}`] as [string, string])
  }

  const cell = (pair: [string, string]): Content => ({
    stack: [
      { text: pair[0], fontSize: 8, color: '#788c89', margin: [0, 0, 0, 2] },
      { text: pair[1], fontSize: 9, color: ink, bold: true },
    ],
    alignment: 'center',
  })

  const body: Content[] = []
  for (let i = 0; i < rows.length; i += 2) {
    const first = rows[i]!
    const second = rows[i + 1]
    // Odd count: the lonely value takes the full width, centred.
    body.push({ columns: second ? [cell(first), cell(second)] : [cell(first)] })
  }
  body.push({
    alignment: 'center',
    stack: [
      { text: 'Grand total', fontSize: 9, color: strong, margin: [0, 8, 0, 2] },
      { text: `Rs. ${plainAmount(bill.grand_total)}`, fontSize: 11, color: strong, bold: true },
    ],
  })
  return body
}

/**
 * Builds the whole invoice.
 *
 * Everything printed here comes from the bill, its lines, the company profile
 * and the challans it is linked to. A company detail that is not on file is
 * left off rather than guessed at.
 */
export function buildBillDefinition(
  bill: Bill,
  items: BillItem[],
  company: Company,
  references: BillReferences,
  paymentTerms: string[] = [],
  payments: BillPaymentHistoryRow[] = [],
): TDocumentDefinitions {
  const hasDiscount = Number(bill.discount_total) > 0

  const header: Content = {
    margin: [0, 0, 0, 10],
    columns: [
      {
        width: '58%',
        stack: [
          { text: company.name, fontSize: 15, bold: true, color: ink },
          company.address ? { text: company.address, style: 'body', color: '#4a5f6a' } : '',
          company.phone ? { text: `Phone: ${company.phone}`, style: 'body', color: '#4a5f6a' } : '',
          company.email ? { text: `Email: ${company.email}`, style: 'body', color: '#4a5f6a' } : '',
          company.gstin ? { text: `GSTIN: ${company.gstin}`, style: 'body', color: '#4a5f6a' } : '',
        ],
      },
      {
        width: '42%',
        alignment: 'right',
        stack: [
          { text: 'TAX INVOICE', fontSize: 16, bold: true, color: muted, margin: [0, 0, 0, 4] },
          { text: `Bill No: ${bill.bill_number}`, fontSize: 12, bold: true, color: ink },
          { text: `Bill Date: ${displayDate(bill.bill_date)}`, style: 'body', color: '#4a5f6a', alignment: 'right' },
          { text: `Financial year: ${bill.financial_year}`, style: 'body', color: '#4a5f6a', alignment: 'right' },
        ],
      },
    ],
  }

  // Billed-to party + invoice details, under one highlighted band so the two
  // sections read as one block, exactly as the on-screen preview does.
  const billedTo: Content = {
    margin: [0, 10, 0, 0],
    fillColor: band,
    stack: [
      {
        margin: [12, 9, 12, 9],
        columns: [
          {
            width: '55%',
            stack: [
              { text: 'BILLED TO', style: 'label', margin: [0, 0, 0, 3] },
              { text: bill.customer_name, style: 'value', bold: true },
              bill.customer_address ? { text: bill.customer_address, style: 'body', color: '#4a5f6a' } : '',
              bill.customer_gstin ? { text: `GSTIN: ${bill.customer_gstin}`, style: 'body', color: '#4a5f6a' } : '',
              bill.customer_phone ? { text: `Phone: ${bill.customer_phone}`, style: 'body', color: '#4a5f6a' } : '',
              bill.customer_email ? { text: `Email: ${bill.customer_email}`, style: 'body', color: '#4a5f6a' } : '',
            ],
          },
          {
            width: '45%',
            stack: [
              { text: 'INVOICE DETAILS', style: 'label', margin: [0, 0, 0, 3] },
              pairs([
                ['Place of supply', text(bill.place_of_supply)],
                ['Tax type', bill.tax_mode === 'intra' ? 'CGST + SGST' : 'IGST'],
                ['Payment status', bill.payment_status],
                ...(payments.length > 0
                  ? payments.filter(p => !p.voided).sort((a, b) => (a.payment_date ?? '').localeCompare(b.payment_date ?? '')).map((p, i) => [
                      `Payment ${i + 1}`,
                      `${displayDate(p.payment_date)} · ${p.payment_method ? p.payment_method.replace(/_/g, ' ') : 'not recorded'} · ${plainAmount(p.amount)}`,
                    ] as [string, string])
                  : [
                      ...(bill.payment_date ? [['Payment date', displayDate(bill.payment_date)] as [string, string]] : []),
                      ...(bill.payment_method ? [['Payment method', bill.payment_method] as [string, string]] : []),
                    ]),
                // What has been received, and what is still owed. Printed only when
                // something has been received: an unpaid invoice has nothing to
                // report, and a line reading "amount received 0.00" says less than
                // no line at all.
                ...(bill.payment_status !== 'unpaid' ? [
                  ['Amount received', plainAmount(bill.paid_amount ?? 0)] as [string, string],
                  ['Balance due', plainAmount(billRemaining(bill))] as [string, string],
                ] : []),
              ]),
            ],
          },
        ],
      },
    ],
  }

  /**
   * The challans this bill answers to.
   *
   * A job-work invoice is read against the customer's challan and against our
   * outward challan, so both numbers are printed. They are omitted entirely
   * when the bill has neither, rather than printing an empty line.
   */
  const referenceBlock: Content = (references.customerDcNumbers.length > 0 || references.outwardDcNumbers.length > 0)
    ? {
      margin: [0, 10, 0, 0],
      stack: [
        { text: 'DELIVERY CHALLANS', style: 'label', margin: [0, 0, 0, 3] },
        {
          columns: [
            ...(references.customerDcNumbers.length > 0
              ? [{
                width: references.outwardDcNumbers.length > 0 ? '50%' : '100%',
                stack: [{
                  columns: [
                    { text: 'CUSTOMER DC', style: 'label', width: '40%' },
                    { text: references.customerDcNumbers.join(', ') || EM, style: 'body', width: '60%' },
                  ],
                }],
              } as Content]
              : []),
            ...(references.outwardDcNumbers.length > 0
              ? [{
                width: references.customerDcNumbers.length > 0 ? '50%' : '100%',
                stack: [{
                  columns: [
                    { text: 'OUTWARD DC', style: 'label', width: '40%' },
                    { text: references.outwardDcNumbers.join(', ') || EM, style: 'body', width: '60%' },
                  ],
                }],
              } as Content]
              : []),
          ],
        },
      ],
    }
    : ''

  const totals: Content = {
    margin: [0, 16, 0, 0],
    columns: [
      {
        width: '55%',
        stack: [
          { text: 'AMOUNT IN WORDS', style: 'label', margin: [0, 0, 0, 3] },
          { text: amountInWords(Number(bill.grand_total)), style: 'value' },
        ],
      },
      {
        width: '45%',
        stack: totalsGrid(bill, hasDiscount),
      },
    ],
  }

  return {
    pageSize: 'A4',
    pageMargins: [36, 32, 36, 36],
    info: {
      title: `Tax Invoice ${bill.bill_number}`,
      author: company.name,
      subject: text(bill.notes, `Tax invoice for ${bill.customer_name}`),
    },
    defaultStyle: { font: PDF_FONT_FAMILY, fontSize: 9, color: ink },
    styles: {
      th: { fontSize: 8, fillColor: band, color: muted, margin: [0, 4, 0, 4] },
      td: { fontSize: 9, color: ink, margin: [0, 4, 0, 4] },
      num: { alignment: 'right' },
      sub: { fontSize: 7, color: muted },
      label: { fontSize: 8, color: muted, bold: true },
      value: { fontSize: 9, color: ink },
      body: { fontSize: 9, color: ink },
    },
    /* Bank details, terms and conditions, and the authorised signature are laid
       out side by side in a two-column block at the bottom of the page,
       rendered via the footer so they pin to the bottom of the last page. */
    content: [
      header,
      { canvas: [{ type: 'line', x1: 0, y1: 0, x2: 595 - 72, y2: 0, lineWidth: 1, lineColor: rule }] },
      billedTo,
      referenceBlock,
      { margin: [0, 8, 0, 0], table: { headerRows: 1, widths: itemTableWidths(hasDiscount), body: itemRows(items, hasDiscount) } } as unknown as Content,
      totals,
      ...bottomBlock(company, paymentTerms),
    ],
  }
}

/**
 * Bank details printed bottom-left on every bill, only when any bank field is on
 * file. Flat lines exactly as the on-screen preview draws them - the bank name
 * alone on its own line, then one "Label: value" line per field - rather than a
 * label stacked above every value. The stacked form doubled the block's height
 * and pushed IFSC and the terms past the bottom of the page in the real PDF.
 */
const bankDetails = (company: Company): Content => {
  const lines: Content[] = []
  if (company.bank_name) lines.push({ text: company.bank_name, style: 'body', margin: [0, 0, 0, 1] })
  if (company.bank_branch) lines.push({ text: `Branch: ${company.bank_branch}`, style: 'body', margin: [0, 0, 0, 1] })
  if (company.bank_account_name) lines.push({ text: `A/c Name: ${company.bank_account_name}`, style: 'body', margin: [0, 0, 0, 1] })
  if (company.bank_account_number) lines.push({ text: `Account No.: ${company.bank_account_number}`, style: 'body', margin: [0, 0, 0, 1] })
  if (company.bank_ifsc) lines.push({ text: `IFSC: ${company.bank_ifsc}`, style: 'sub', margin: [0, 0, 0, 6] })
  if (lines.length === 0) return ''
  return {
    stack: [
      { text: 'Pay using UPI / Bank', style: 'label', margin: [0, 0, 0, 3] },
      ...lines,
    ],
  }
}

/**
 * Bank details, terms and conditions, and the authorised signature, laid out
 * as a two-column block at the bottom of the page:
 *   - Left column: Bank details stacked above Terms and Conditions
 *   - Right column: Authorised signature block
 *
 * Uses normal flow (no absolute positioning) so the sections stack cleanly
 * without overlapping, regardless of how many bank fields or terms are present.
 */
const bottomBlock = (
  company: Company,
  paymentTerms: string[],
): Content[] => {
  const signatureStack: Content[] = [
    { text: `For ${company.name}`, style: 'value', margin: [0, 0, 0, 2] },
    { text: '____________________________', style: 'value' },
    { text: 'Authorised signatory', style: 'label', margin: [0, 4, 0, 0] },
  ]

  const bank = bankDetails(company)
  const hasBank = bank !== ''
  const hasTerms = paymentTerms.length > 0

  const leftStack: Content[] = []
  if (hasBank) {
    leftStack.push(...(bank as { stack: Content[] }).stack)
  }
  if (hasTerms) {
    const termMargin: [number, number, number, number] = [0, 0, 0, 2]
    leftStack.push(
      { text: 'TERMS AND CONDITIONS:', style: 'label', margin: termMargin },
      ...paymentTerms.map(term => ({ text: term, style: 'body', margin: termMargin })),
    )
  }

  const columns: Array<{ width: string | number; stack: Content[] }> = []
  if (leftStack.length > 0) {
    columns.push({ width: '60%', stack: leftStack })
    columns.push({ width: '40%', stack: signatureStack })
  } else {
    columns.push({ width: '*', stack: signatureStack })
  }

  return [{ columns, columnGap: 20, margin: [0, 12, 0, 0] } as Content]
}

/** Widths for the item table, with or without the discount column. */
function itemTableWidths(hasDiscount: boolean): string[] {
  return hasDiscount
    ? share(0.35, 1.8, 0.7, 0.9, 0.8, 0.8, 0.9, 0.6, 0.85, 1.5)
    : share(0.35, 2.1, 0.75, 0.95, 0.9, 1.05, 0.7, 0.95, 1.1)
}

type PdfMake = typeof import('pdfmake')
type Interop<T> = T & { default?: T }

/**
 * Builds and downloads the PDF. pdfmake and its font file are fetched only when
 * this is called, so neither costs a byte until someone asks for a PDF.
 */
export async function downloadBillPdf(
  bill: Bill,
  items: BillItem[],
  company: Company,
  references: BillReferences,
  paymentTerms: string[] = [],
  payments: BillPaymentHistoryRow[] = [],
): Promise<void> {
  const pdfmakeModule = (await import('pdfmake')) as unknown as Interop<PdfMake>
  const pdfmake = pdfmakeModule.default ?? pdfmakeModule
  await registerPdfFonts(pdfmake)

  const document = buildBillDefinition(bill, items, company, references, paymentTerms, payments)
  const safeName = bill.bill_number.replace(/[\\/:*?"<>|]/g, '-')
  await pdfmake.createPdf(document).download(`${safeName}.pdf`)
}
