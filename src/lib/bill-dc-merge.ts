/**
 * Merging the lines of several outward challans onto one bill.
 *
 * A bill can pay for several outward challans at once. When two of them carry
 * the same product, the invoice should bill it once with the quantities added
 * rather than printing two lines for what is one product on the truck - which
 * is how the challans were raised.
 *
 * A merged bill line therefore bills the combined quantity of several challan
 * lines. The challan lines it bills are recorded in the line's `sources`, one
 * entry per contributing challan line, and on save the quantity is allocated
 * back across them in order (fill the first source first) so that each
 * challan's own billed quantity stays truthful and a later bill can pick up
 * what the first challan still has left.
 *
 * The split is kept apart from the page for the same reason `bill-references`
 * is: "which challan lines does this bill bill, and in what quantity?" has one
 * answer, and it should have one implementation.
 */
import Decimal from 'decimal.js'
import type { DcBillableLine } from './dc-types'
import type { Product } from './types'

/** One challan line a draft bill line bills. */
export type DraftDcSource = {
  /** The outward challan the line belongs to. */
  dc_id: string
  /** The challan line's own number on the document. */
  dc_item_id: string
  /** How much of this challan line was still to be billed when it was linked. */
  available_to_bill: number
  /** How much of this challan line had already been billed on other bills. */
  qty_billed: number
  /** How much of this challan line the customer confirmed taking. */
  qty_delivered: number
}

/** A draft line with one or more challan lines behind it. */
export type MergableDraftItem = {
  sources?: DraftDcSource[]
  product_id?: string | null
  product_code?: string | null
  product_name: string
  hsn_code?: string | null
  description?: string | null
  unit: string
  quantity: string
  rate: string
  discount: string
  gst_rate: string
  cess_rate?: string
  cess_amount?: string
}

/** One challan line, with the document it came from named for the header. */
export type DcMergeLine = DcBillableLine & {
  dc_id: string
  /** The challan's number, so a merged line can say where each quantity came from. */
  dc_number: string
}

const norm = (value?: string | null): string => (value ?? '').trim().toLowerCase()

/**
 * What makes two challan lines "the same product".
 *
 * Code and name are the ask; HSN, unit and GST rate are the invoice's own
 * facts, and a line with a different HSN or a different tax rate is not the
 * same line on the bill even when it reads the same name - it stays separate.
 * Rate and discount are deliberately not in the key: they are the bill's
 * numbers, and a merged line bills at the rate of the first line.
 */
export function mergeKey(item: {
  product_code?: string | null
  product_name?: string | null
  hsn_code?: string | null
  unit?: string | null
  gst_rate?: string | number | null
}): string {
  return [
    norm(item.product_code),
    norm(item.product_name),
    norm(item.hsn_code),
    norm(item.unit),
    item.gst_rate === null || item.gst_rate === undefined ? '' : String(item.gst_rate),
  ].join('\u0000')
}

/** Whether a draft line bills one or more challan lines. */
export function isDcSourced(item: MergableDraftItem): boolean {
  return (item.sources?.length ?? 0) > 0
}

/**
 * What a challan-linked line can bill: the sum of what each of its sources
 * still had left when it was linked. The per-source figures are the ones the
 * database will check against on save.
 */
export function totalAvailable(item: MergableDraftItem): number {
  return (item.sources ?? []).reduce((sum, source) => sum + source.available_to_bill, 0)
}

/**
 * Adds one outward challan's billable lines to a draft.
 *
 * A new line merges into an existing challan-sourced line when the merge key
 * matches: the quantities add and the challan line is recorded as another
 * source of the same bill line. Anything without a match becomes a line of
 * its own, and a line the operator typed by hand is never merged.
 */
export function mergeDcLines<T extends MergableDraftItem>(
  items: T[],
  lines: DcMergeLine[],
  products: Product[],
): T[] {
  const byCode = new Map(products.map(p => [p.product_code, p]))
  // Work on copies: the match map must point at the copies in `next`, or a
  // merged quantity would be written to the caller's original draft object
  // and lost.
  const next = items.map(item => ({
    ...item,
    sources: item.sources ? item.sources.map(source => ({ ...source })) : item.sources,
  })) as T[]
  // The existing challan-sourced lines, keyed for matching. Only they can be
  // merged into: a line the operator typed by hand bills no challan, and a
  // new challan line is not the same bill line as an old one.
  const existingKeys = new Map(
    next
      .filter(isDcSourced)
      .map(item => [mergeKey(item), item] as const),
  )
  for (const line of lines) {
    if (line.available_to_bill <= 0) continue // nothing on the truck is nothing to invoice
    const product = byCode.get(line.part_number)
    const draftItem: MergableDraftItem = {
      sources: [],
      product_id: null,
      product_code: line.part_number,
      product_name: line.description ?? line.part_number,
      hsn_code: product?.hsn_code ?? null,
      description: line.description ?? '',
      quantity: String(line.available_to_bill),
      unit: line.unit,
      rate: product ? String(product.default_rate) : '0',
      discount: '0',
      gst_rate: product ? String(product.gst_rate) : '18',
      cess_rate: '0',
      cess_amount: '0',
    }
    const source: DraftDcSource = {
      dc_id: line.dc_id,
      dc_item_id: line.item_id,
      available_to_bill: line.available_to_bill,
      qty_billed: line.qty_billed,
      qty_delivered: line.qty_delivered,
    }
    const key = mergeKey(draftItem)
    const match = existingKeys.get(key)
    if (match && match.sources) {
      // Same product on another challan: add the quantity, record the source.
      // A challan line already recorded against this bill line must not be
      // counted twice (e.g. a line offered twice), so it changes nothing.
      if (match.sources.some(s => s.dc_item_id === source.dc_item_id)) continue
      match.sources = [...match.sources, source]
      match.quantity = new Decimal(match.quantity || 0).plus(line.available_to_bill).toString()
      existingKeys.set(key, match)
    } else {
      draftItem.sources = [source]
      next.push(draftItem as T)
      existingKeys.set(key, draftItem as T)
    }
  }
  return next
}

/**
 * Takes one challan's lines off the draft.
 *
 * A merged line loses only the source that belonged to that challan and the
 * quantity it carried; when it no longer bills any challan line it is
 * removed, the way a single-source line always was.
 */
export function removeDcSource<T extends MergableDraftItem>(
  items: T[],
  dcId: string,
): T[] {
  const next: T[] = []
  for (const item of items) {
    if (!item.sources?.some(source => source.dc_id === dcId)) {
      next.push(item)
      continue
    }
    const kept = item.sources.filter(source => source.dc_id !== dcId)
    if (kept.length === 0) continue // the line bills nothing else: off the form
    // Take off this challan's share of the quantity actually on the line,
    // which is the same sequential fill the save applies: a line reduced
    // from 45 + 75 = 120 to 50 bills 45 + 5, so taking the second challan
    // off leaves 45, not 50 - 75 floored at zero.
    const quantity = new Decimal(item.quantity || 0)
    const allocated = allocateQuantity(item, quantity.toNumber()) ?? []
    const removedShare = (item.sources ?? [])
      .filter(source => source.dc_id === dcId)
      .reduce((sum, source) => {
        const share = allocated.find(a => a.dc_item_id === source.dc_item_id)
        return share ? sum.plus(share.qty) : sum
      }, new Decimal(0))
    const keptQty = quantity.minus(removedShare)
    if (keptQty.lessThanOrEqualTo(0)) continue // nothing left to bill: off the form
    next.push({
      ...item,
      sources: kept,
      quantity: keptQty.toString(),
    })
  }
  return next
}

/**
 * The quantity a draft line bills on each of its challan lines.
 *
 * Filled in source order: the first source takes as much as it has left, the
 * next takes as much as it has left, and so on. Reducing a merged line from
 * 45 + 75 = 120 to 100 bills 45 on the first challan line and 55 on the
 * second, so the second challan keeps its 20 for the next bill.
 *
 * Returns `null` when the wanted quantity does not fit any source - the form
 * refuses the save first, this is the record of where the pieces went.
 */
export function allocateQuantity(
  item: MergableDraftItem,
  total: number,
): Array<{ dc_item_id: string; qty: number }> | null {
  if (!item.sources?.length) return []
  let left = new Decimal(Math.max(0, total))
  const out: Array<{ dc_item_id: string; qty: number }> = []
  for (const source of item.sources) {
    const share = Decimal.min(left, source.available_to_bill)
    if (share.greaterThan(0)) out.push({ dc_item_id: source.dc_item_id, qty: share.toDecimalPlaces(3).toNumber() })
    left = left.minus(share)
  }
  if (left.greaterThan(0)) return null
  return out
}

/** The header text for a challan-linked line: where it came from, per challan. */
export function sourceLabel(
  item: MergableDraftItem,
  dcNumbers: Array<{ dc_id: string; dc_number: string }>,
): string {
  if (!item.sources?.length) return ''
  const numberFor = new Map(dcNumbers.map(dc => [dc.dc_id, dc.dc_number]))
  return item.sources
    .map(source => {
      const number = numberFor.get(source.dc_id)
      return number
        ? `${number} (${source.available_to_bill})`
        : `challan line ${source.dc_item_id.slice(0, 8)}`
    })
    .join(' + ')
}
