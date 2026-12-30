import {
  allocateQuantity,
  mergeDcLines,
  mergeKey,
  removeDcSource,
  totalAvailable,
  type DcMergeLine,
  type MergableDraftItem,
} from '../lib/bill-dc-merge'
import { calculateBill, calculateLines } from '../lib/calculations'
import type { Product } from '../lib/types'

const product = (overrides: Partial<Product> = {}): Product => ({
  id: 'prod-bin',
  organization_id: 'org-1',
  name: 'Bin',
  product_code: 'GFTUJ552',
  hsn_code: '876489',
  unit: 'NOS',
  default_rate: 77,
  gst_rate: 18,
  description: 'Bin',
  deleted_at: null,
  ...overrides,
})

const line = (overrides: Partial<DcMergeLine> = {}): DcMergeLine => ({
  dc_id: 'dc-157',
  dc_number: 'KI/OUT/26-27/0157',
  dc_date: '2026-12-29',
  dc_type: 'outward_customer',
  party_id: 'cust-1',
  party_name: 'Acme',
  party_gstin: null,
  party_state_code: null,
  party_address: null,
  customer_dc_numbers: ['401'],
  item_id: 'item-bin-157',
  line_no: 1,
  product_id: null,
  part_number: 'GFTUJ552',
  customer_part_number: null,
  description: 'Bin',
  unit: 'NOS',
  qty_dispatched: 45,
  qty_delivered: 45,
  qty_billed: 0,
  available_to_bill: 45,
  ...overrides,
})

const bin156 = line({
  dc_id: 'dc-156',
  dc_number: 'KI/OUT/26-27/0156',
  item_id: 'item-bin-156',
  qty_dispatched: 75,
  qty_delivered: 75,
  available_to_bill: 75,
})

const valve157 = line({
  dc_id: 'dc-157',
  item_id: 'item-valve-157',
  line_no: 2,
  part_number: 'YUFUYJ521',
  description: 'Valve',
  qty_dispatched: 120,
  qty_delivered: 120,
  available_to_bill: 120,
})

const valve156 = line({
  dc_id: 'dc-156',
  dc_number: 'KI/OUT/26-27/0156',
  item_id: 'item-valve-156',
  line_no: 2,
  part_number: 'YUFUYJ521',
  description: 'Valve',
  qty_dispatched: 140,
  qty_delivered: 140,
  available_to_bill: 140,
})

const catalog = [
  product(),
  product({ id: 'prod-valve', name: 'Valve', product_code: 'YUFUYJ521', hsn_code: '879858', default_rate: 152 }),
]

describe('mergeDcLines', () => {
  it('adds the quantity of the same product from a second challan into one line', () => {
    const first = mergeDcLines<MergableDraftItem>([], [line(), valve157], catalog)
    const merged = mergeDcLines(first, [bin156, valve156], catalog)

    expect(first).toHaveLength(2)
    // The reported case: two challans, two products, four dispatched lines
    // become two bill lines (Bin 45 + 75, Valve 120 + 140).
    expect(merged).toHaveLength(2)
    const bin = merged.find(i => i.product_code === 'GFTUJ552')
    const valve = merged.find(i => i.product_code === 'YUFUYJ521')
    expect(bin?.quantity).toBe('120')
    expect(valve?.quantity).toBe('260')
    expect(bin?.sources).toHaveLength(2)
    expect(bin?.sources?.map(s => s.dc_item_id)).toEqual(['item-bin-157', 'item-bin-156'])
    expect(bin && totalAvailable(bin)).toBe(120)
    // Rate and GST come from the catalog product, as before.
    expect(bin?.rate).toBe('77')
    expect(bin?.gst_rate).toBe('18')
    expect(bin?.hsn_code).toBe('876489')
  })

  it('keeps a different product code or name as its own line', () => {
    const first = mergeDcLines<MergableDraftItem>([], [line()], catalog)
    const merged = mergeDcLines(first, [
      line({ dc_id: 'dc-156', item_id: 'other-code', part_number: 'OTHER1', available_to_bill: 10, qty_dispatched: 10, qty_delivered: 10 }),
      line({ dc_id: 'dc-156', item_id: 'other-name', description: 'Bin Lid', available_to_bill: 10, qty_dispatched: 10, qty_delivered: 10 }),
    ], catalog)
    expect(merged).toHaveLength(3)
    expect(merged[0]?.quantity).toBe('45')
  })

  it('keeps the same code and name separate when HSN, unit or GST rate differ', () => {
    const first = mergeDcLines<MergableDraftItem>([], [line()], catalog)
    const differentGst = mergeDcLines(first, [line({
      dc_id: 'dc-156',
      item_id: 'bin-156-28',
      available_to_bill: 75,
      qty_dispatched: 75,
      qty_delivered: 75,
    })], [product({ gst_rate: 28 })])
    // The catalog gives this challan's line a 28% GST rate, so it is not the
    // same bill line as the 18% one already on the bill.
    expect(differentGst).toHaveLength(2)
    expect(differentGst[1]?.gst_rate).toBe('28')
    expect(mergeKey({ product_code: 'GFTUJ552', product_name: 'Bin', hsn_code: '876489', unit: 'NOS', gst_rate: '18' }))
      .not.toBe(mergeKey({ product_code: 'GFTUJ552', product_name: 'Bin', hsn_code: '876489', unit: 'NOS', gst_rate: '28' }))
    expect(mergeKey({ product_code: 'gftuj552 ', product_name: ' bin', hsn_code: '876489', unit: 'nos', gst_rate: 18 }))
      .toBe(mergeKey({ product_code: 'GFTUJ552', product_name: 'Bin', hsn_code: '876489', unit: 'NOS', gst_rate: '18' }))
  })

  it('never merges into a line typed by hand, and skips lines with nothing to bill', () => {
    const manual: MergableDraftItem = {
      product_name: 'Bin', product_code: 'GFTUJ552', hsn_code: '876489',
      unit: 'NOS', quantity: '5', rate: '77', discount: '0', gst_rate: '18',
    }
    const merged = mergeDcLines([manual], [
      line(),
      line({ dc_id: 'dc-156', item_id: 'bin-156', available_to_bill: 0, qty_dispatched: 0, qty_delivered: 0 }),
    ], catalog)
    expect(merged).toHaveLength(2)
    expect(merged[0]).toEqual(manual)
    expect(merged[1]?.quantity).toBe('45')
    expect(merged[1]?.sources).toHaveLength(1)
  })

  it('does not count the same challan line twice', () => {
    const first = mergeDcLines<MergableDraftItem>([], [line()], catalog)
    const again = mergeDcLines(first, [line()], catalog)
    expect(again).toHaveLength(1)
    expect(again[0]?.quantity).toBe('45')
    expect(again[0]?.sources).toHaveLength(1)
  })

  it('does not mutate the draft it was handed', () => {
    const first = mergeDcLines<MergableDraftItem>([], [line()], catalog)
    mergeDcLines(first, [bin156], catalog)
    expect(first[0]?.quantity).toBe('45')
    expect(first[0]?.sources).toHaveLength(1)
  })
})

describe('removeDcSource', () => {
  it('takes only that challan\'s share off a merged line', () => {
    const merged = mergeDcLines(mergeDcLines<MergableDraftItem>([], [line(), valve157], catalog), [bin156, valve156], catalog)
    const kept = removeDcSource(merged, 'dc-156')
    expect(kept).toHaveLength(2)
    expect(kept.find(i => i.product_code === 'GFTUJ552')?.quantity).toBe('45')
    expect(kept.find(i => i.product_code === 'YUFUYJ521')?.quantity).toBe('120')
    expect(kept.find(i => i.product_code === 'GFTUJ552')?.sources).toHaveLength(1)
  })

  it('takes the allocated share off a quantity the operator reduced', () => {
    const merged = mergeDcLines(mergeDcLines<MergableDraftItem>([], [line()], catalog), [bin156], catalog)
    const reduced = merged.map(i => ({ ...i, quantity: '50' }))
    // 50 bills 45 on the first challan + 5 on the second; taking the second
    // challan off leaves the first challan's 45, not a zero line.
    expect(removeDcSource(reduced, 'dc-156')[0]?.quantity).toBe('45')
    expect(removeDcSource(reduced, 'dc-157')[0]?.quantity).toBe('5')
    // Reduced to exactly the first challan's quantity: taking it off leaves
    // nothing to bill, so the line goes.
    const firstOnly = merged.map(i => ({ ...i, quantity: '45' }))
    expect(removeDcSource(firstOnly, 'dc-157')).toEqual([])
  })

  it('removes a single-source line entirely, and leaves manual lines alone', () => {
    const manual: MergableDraftItem = {
      product_name: 'Bin', product_code: 'GFTUJ552', hsn_code: '876489',
      unit: 'NOS', quantity: '5', rate: '77', discount: '0', gst_rate: '18',
    }
    const merged = mergeDcLines([manual], [line()], catalog)
    const kept = removeDcSource(merged, 'dc-157')
    expect(kept).toEqual([manual])
  })
})

describe('allocateQuantity', () => {
  const merged = mergeDcLines(mergeDcLines<MergableDraftItem>([], [line()], catalog), [bin156], catalog)[0]!

  it('fills the first challan first', () => {
    expect(allocateQuantity(merged, 120)).toEqual([
      { dc_item_id: 'item-bin-157', qty: 45 },
      { dc_item_id: 'item-bin-156', qty: 75 },
    ])
    expect(allocateQuantity(merged, 100)).toEqual([
      { dc_item_id: 'item-bin-157', qty: 45 },
      { dc_item_id: 'item-bin-156', qty: 55 },
    ])
    expect(allocateQuantity(merged, 30)).toEqual([
      { dc_item_id: 'item-bin-157', qty: 30 },
    ])
  })

  it('refuses a quantity the challans cannot cover, and bills nothing for zero', () => {
    expect(allocateQuantity(merged, 121)).toBeNull()
    expect(allocateQuantity(merged, 0)).toEqual([])
  })
})

describe('calculateLines', () => {
  it('adds up to the calculateBill totals', () => {
    const items = [
      { product_name: 'Bin', unit: 'NOS', quantity: '120', rate: '77', discount: '0', gst_rate: '18', cess_rate: '0', cess_amount: '0' },
      { product_name: 'Valve', unit: 'NOS', quantity: '260', rate: '152', discount: '100', gst_rate: '18', cess_rate: '0', cess_amount: '0' },
    ]
    const lines = calculateLines(items, 'intra')
    const totals = calculateBill(items, 'intra')
    expect(lines).toHaveLength(2)
    expect(lines[0]?.line_subtotal).toBe(9240)
    expect(lines[0]?.taxable_amount).toBe(9240)
    expect(lines[0]?.cgst_amount).toBe(831.6)
    expect(lines[0]?.line_total).toBe(10903.2)
    expect(lines[1]?.taxable_amount).toBe(39420)
    const sum = (key: 'line_subtotal' | 'discount' | 'taxable_amount' | 'cgst_amount' | 'sgst_amount' | 'igst_amount' | 'cess_amount') =>
      Math.round(lines.reduce((s, l) => s + l[key], 0) * 100) / 100
    expect(sum('line_subtotal')).toBe(totals.subtotal)
    expect(sum('discount')).toBe(totals.discount)
    expect(sum('taxable_amount')).toBe(totals.taxable)
    expect(sum('cgst_amount')).toBe(totals.cgst)
    expect(sum('sgst_amount')).toBe(totals.sgst)
    expect(sum('cess_amount')).toBe(totals.cess)
    expect(Math.round(lines.reduce((s, l) => s + l.line_total, 0) * 100) / 100).toBe(totals.total)
  })

  it('works out IGST for an inter-state bill', () => {
    const [only] = calculateLines(
      [{ product_name: 'Bin', unit: 'NOS', quantity: '10', rate: '100', discount: '0', gst_rate: '18' }],
      'inter',
    )
    expect(only?.igst_amount).toBe(180)
    expect(only?.cgst_amount).toBe(0)
    expect(only?.line_total).toBe(1180)
  })
})
