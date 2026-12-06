import { vi } from 'vitest'

/** Intercepts every RPC call so we can assert the rejection-report RPC wiring. */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const rpc = vi.fn(async (_name: unknown, _body: unknown) => ({ data: null, error: null }))

vi.mock('../lib/db', () => ({
  db: { rpc: rpc },
  queryWithRetry: (run: () => unknown) => run(),
}))

const { dcApi } = await import('../lib/dc-api')
const { onlyRejected } = await import('../pages/DcReports')
type RejectionRow = import('../pages/DcReports').RejectionRow

const ORG = '13aacd4b-09a0-42f1-8f94-935cf0d794d4'

describe('dcApi.outwardDeliveryRejections', () => {
  beforeEach(() => rpc.mockClear())

  it('calls the dc_outward_delivery_rejections RPC with named parameters', async () => {
    await dcApi.outwardDeliveryRejections(ORG, '2026-11-01', '2026-11-30')
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc.mock.calls[0]?.[0]).toBe('dc_outward_delivery_rejections')
    expect(rpc.mock.calls[0]?.[1]).toEqual({
      p_org: ORG,
      p_from: '2026-11-01',
      p_to: '2026-11-30',
    })
  })

  it('sends null for omitted date bounds', async () => {
    await dcApi.outwardDeliveryRejections(ORG)
    expect(rpc.mock.calls[0]?.[1]).toEqual({ p_org: ORG, p_from: null, p_to: null })
  })

  it('returns the outward delivery rejection rows', async () => {
    const rows = [
      {
        dc_id: 'dc-1', dc_number: 'KI/OUT/26-27/0146', dc_type: 'outward_customer', dc_date: '2026-11-28',
        party_id: 'p-1', party_name: 'V ENERGY', line_id: 'line-1', line_no: 1,
        part_number: 'DCS5015', declared_qty: 280, rejected_qty: 15,
        rejection_reason: 'Dimensional Out of Tolerance',
        source_inward_dc_id: 'inward-1', source_inward_dc_number: 'KI/IN/26-27/0146',
      },
    ]
    rpc.mockResolvedValueOnce({ data: rows as never, error: null })

    const result = await dcApi.outwardDeliveryRejections(ORG)
    expect(result).toEqual(rows)
  })
})

/**
 * The report must list rejections, not deliveries.
 *
 * `KI/OUT/26-27/0109` is an outward challan whose two lines were both delivered
 * with `rejected_qty = 0`. It sits on the same branch as real rejections, so a
 * report that does not filter on quantity lists it as though nothing had been
 * rejected — which is exactly the "why are there 0 rejected qty rows here"
 * report. `onlyRejected` is the guard.
 */
describe('onlyRejected', () => {
  const row = (over: Partial<RejectionRow> = {}): RejectionRow => ({
    sourceDcNumber: 'KI/OUT/26-27/0146', sourceDcType: 'outward_customer',
    inwardDcNumber: 'KI/IN/26-27/0146', operationDate: '2026-11-28',
    partyName: 'V ENERGY', rejectionQty: 15,
    rejectionReason: 'Dimensional Out of Tolerance',
    sourceDcId: 'dc-1', lineNo: 1, partNumber: 'DCS5015',
    ...over,
  })

  it('drops lines whose rejection quantity is zero', () => {
    const rows = [
      row({ lineNo: 1, partNumber: 'DCS5015', rejectionQty: 15 }),
      row({ lineNo: 2, partNumber: 'SS10020', rejectionQty: 0, rejectionReason: null }),
      row({ lineNo: 3, partNumber: 'BOLTVT745', rejectionQty: 0, rejectionReason: null }),
    ]
    expect(onlyRejected(rows).map(r => r.lineNo)).toEqual([1])
  })

  it('keeps every line that has a rejection, whatever the reason', () => {
    const rows = [
      row({ lineNo: 1, rejectionQty: 15 }),
      row({ lineNo: 2, rejectionQty: 20, rejectionReason: 'Material Rejection' }),
    ]
    expect(onlyRejected(rows)).toHaveLength(2)
  })

  it('returns nothing when no line was rejected', () => {
    expect(onlyRejected([row({ rejectionQty: 0, rejectionReason: null })])).toEqual([])
  })
})
