import { paymentBalance, billRemaining } from '../lib/calculations'

describe('payment balance (incremental math)', () => {
  it('treats only the new payment when the bill already has one', () => {
    // Bill is ₹5,500 received so far; operator types ₹4,000 as the new payment.
    const { received, remaining } = paymentBalance(10620, 'partial', 5500 + 4000)
    expect(received).toBe(9500)
    expect(remaining).toBe(1120)
  })

  it('ignores the new payment when status is not partial', () => {
    const { received, remaining } = paymentBalance(10620, 'unpaid', 5500 + 4000)
    expect(received).toBe(0)
    expect(remaining).toBe(10620)
  })

  it('treats a paid bill as fully received regardless of the typed figure', () => {
    const { received, remaining } = paymentBalance(10620, 'paid', 999999)
    expect(received).toBe(10620)
    expect(remaining).toBe(0)
  })

  it('treats a blank new payment as zero', () => {
    const { received, remaining } = paymentBalance(10620, 'partial', 5500 + 0)
    expect(received).toBe(5500)
    expect(remaining).toBe(5120)
  })

  it('refuses to go past the bill total', () => {
    // 5500 already paid; typing 6000 more would exceed the ₹10,620 total.
    const { received, remaining } = paymentBalance(10620, 'partial', 5500 + 6000)
    expect(received).toBe(11500)
    expect(remaining).toBe(0)
  })
})

describe('bill remaining (database figure)', () => {
  const bill = (overrides: { grand_total?: number; paid_amount?: number | null; remaining_amount?: number | null } = {}) => ({
    grand_total: overrides.grand_total ?? 10620,
    paid_amount: overrides.paid_amount ?? null,
    remaining_amount: overrides.remaining_amount ?? null,
  })

  it('reads the generated remaining_amount when present', () => {
    expect(billRemaining(bill({ remaining_amount: 1120 }))).toBe(1120)
  })

  it('falls back to grand_total minus paid_amount', () => {
    expect(billRemaining(bill({ grand_total: 10620, paid_amount: 9500 }))).toBe(1120)
  })

  it('never goes negative', () => {
    expect(billRemaining(bill({ grand_total: 1000, paid_amount: 2000 }))).toBe(0)
  })
})
