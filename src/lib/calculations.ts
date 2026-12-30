import Decimal from 'decimal.js'
import { today as localToday } from './format'
import type { BillPayloadItem } from './types'

/** One line's amounts, worked out the way the database works them out on save. */
export type CalculatedLine = {
  /** Quantity × rate, rounded to paise before anything else is taken off it. */
  line_subtotal: number
  discount: number
  taxable_amount: number
  cgst_amount: number
  sgst_amount: number
  igst_amount: number
  cess_amount: number
  cess_rate: number
  line_total: number
}

/**
 * The amounts of every line, in order.
 *
 * The same arithmetic `calculateBill` totals up, kept per line so a preview of
 * the invoice being built shows the figures the saved bill will carry. The
 * rounding is the database's: gross is rounded to two places first, then the
 * discount comes off it, then the tax is rounded.
 */
export function calculateLines(items: BillPayloadItem[], mode: 'intra' | 'inter'): CalculatedLine[] {
  const round = (value: Decimal) => value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
  const value = (input?: string) => {
    try { return new Decimal(input || 0) } catch { return new Decimal(0) }
  }
  return items.map(item => {
    const gross = round(value(item.quantity).mul(value(item.rate)))
    const discount = value(item.discount)
    const taxable = gross.minus(discount)
    const rate = value(item.gst_rate)
    const cgst = mode === 'intra' ? round(taxable.mul(rate).div(200)) : new Decimal(0)
    const sgst = cgst
    const igst = mode === 'inter' ? round(taxable.mul(rate).div(100)) : new Decimal(0)
    const cess = item.cess_amount && value(item.cess_amount).greaterThan(0) ? value(item.cess_amount) : round(taxable.mul(value(item.cess_rate)).div(100))
    const lineTotal = taxable.plus(cgst).plus(sgst).plus(igst).plus(cess)
    return {
      line_subtotal: gross.toNumber(),
      discount: discount.toNumber(),
      taxable_amount: taxable.toNumber(),
      cgst_amount: cgst.toNumber(),
      sgst_amount: sgst.toNumber(),
      igst_amount: igst.toNumber(),
      cess_amount: cess.toNumber(),
      cess_rate: value(item.cess_rate).toNumber(),
      line_total: lineTotal.toNumber(),
    }
  })
}

export function calculateBill(items: BillPayloadItem[], mode: 'intra' | 'inter') {
  const totals = { subtotal: 0, discount: 0, taxable: 0, cgst: 0, sgst: 0, igst: 0, cess: 0, total: 0 }
  const round = (value: Decimal) => value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
  for (const line of calculateLines(items, mode)) {
    totals.subtotal = round(new Decimal(totals.subtotal).plus(line.line_subtotal)).toNumber()
    totals.discount = round(new Decimal(totals.discount).plus(line.discount)).toNumber()
    totals.taxable = round(new Decimal(totals.taxable).plus(line.taxable_amount)).toNumber()
    totals.cgst = round(new Decimal(totals.cgst).plus(line.cgst_amount)).toNumber()
    totals.sgst = round(new Decimal(totals.sgst).plus(line.sgst_amount)).toNumber()
    totals.igst = round(new Decimal(totals.igst).plus(line.igst_amount)).toNumber()
    totals.cess = round(new Decimal(totals.cess).plus(line.cess_amount)).toNumber()
  }
  totals.total = new Decimal(totals.taxable).plus(totals.cgst).plus(totals.sgst).plus(totals.igst).plus(totals.cess).toNumber()
  return totals
}

/**
 * What has been received against a bill, and what is still owed.
 *
 * The same rule the database applies (migration 0038): an unpaid bill has
 * received nothing, a paid bill has received its whole total, and a partly
 * paid bill has received what has been typed into it. The remaining is the
 * total less the received, and never below zero. A debit note is a
 * customer-level offset (migration 0118), not a bill figure, so it is not
 * netted here.
 *
 * The form uses this so the figure on the screen and the figure on the saved
 * bill are the same figure; the database works it out again on save.
 */
export function paymentBalance(
  total: number,
  status: 'paid' | 'partial' | 'unpaid',
  amountReceived: string | number,
) {
  const netTotal = Math.max(0, total)
  const received = status === 'paid'
    ? netTotal
    : status === 'partial'
      ? (Number.isFinite(Number(amountReceived)) ? Number(amountReceived) : 0)
      : 0
  const remaining = Math.max(0, Math.round((netTotal - received) * 100) / 100)
  return { received, remaining, netTotal }
}

/**
 * What a bill still owes.
 *
 * `remaining_amount` is a generated column in the database, so it is the
 * authority and every screen reads the same number.
 *
 * The fallback covers the moment when the Data API's schema cache is older
 * than the migration that added the column: the browser then reads a row
 * without it. Showing the whole bill as owed in that moment is the figure
 * this system showed before the column existed, and it is wrong in the way the
 * system was already wrong - a zero would be wrong in a way nobody could
 * see.
 */
export function billRemaining(bill: {
  grand_total: number
  paid_amount?: number | null
  remaining_amount?: number | null
  adjustment_type?: 'none' | 'debit' | 'credit' | null
  adjustment_amount?: number | null
}): number {
  if (Number.isFinite(bill.remaining_amount)) return bill.remaining_amount as number
  return Math.max(0, bill.grand_total - (bill.paid_amount ?? 0))
}

/**
 * The standard payment collection period in days. A bill's payment deadline is
 * its bill date plus this many days. The organization stores its own term in
 * `organizations.payment_term_days`; this is the fallback when that value has
 * not loaded yet (e.g. a page that has only a bill, not the organization).
 */
export const DEFAULT_PAYMENT_TERM_DAYS = 45

/** `YYYY-MM-DD` (local) -> Date at local midnight, so date math never crosses UTC. */
function parseLocalDate(dateStr: string): Date {
  const [year = 0, month = 1, day = 1] = dateStr.split('-').map(Number)
  return new Date(year, month - 1, day)
}

/**
 * The day a bill's payment is due: its bill date plus the collection term.
 * Returns `YYYY-MM-DD` in local time, the same format the rest of the app uses.
 */
export function paymentDeadline(billDate: string, termDays = DEFAULT_PAYMENT_TERM_DAYS): string {
  const date = parseLocalDate(billDate)
  date.setDate(date.getDate() + termDays)
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/**
 * How many days a bill is past its payment deadline, or 0 when it is not
 * overdue. A bill is overdue only when it still has an amount outstanding and
 * its deadline is strictly before today; a bill whose deadline is today is not
 * overdue yet.
 */
export function daysOverdue(
  bill: {
    bill_date: string
    payment_status: 'paid' | 'partial' | 'unpaid'
    grand_total: number
    paid_amount?: number | null
    remaining_amount?: number | null
  },
  todayStr = localToday(),
  termDays = DEFAULT_PAYMENT_TERM_DAYS,
): number {
  if (bill.payment_status === 'paid') return 0
  if (billRemaining(bill) <= 0) return 0
  const deadline = parseLocalDate(paymentDeadline(bill.bill_date, termDays))
  const todayDate = parseLocalDate(todayStr)
  const days = Math.floor((todayDate.getTime() - deadline.getTime()) / 86_400_000)
  return days > 0 ? days : 0
}
