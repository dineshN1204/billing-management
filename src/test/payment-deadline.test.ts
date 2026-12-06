import { DEFAULT_PAYMENT_TERM_DAYS, daysOverdue, paymentDeadline } from '../lib/calculations'

const bill = (overrides: Partial<Parameters<typeof daysOverdue>[0]> = {}) => ({
  bill_date: '2026-06-01',
  payment_status: 'unpaid' as const,
  grand_total: 1000,
  paid_amount: 0,
  remaining_amount: 1000,
  ...overrides,
})

describe('payment deadline', () => {
  it('defaults to the standard 45-day term', () => {
    expect(DEFAULT_PAYMENT_TERM_DAYS).toBe(45)
  })
  it('adds the term to the bill date', () => {
    expect(paymentDeadline('2026-06-01')).toBe('2026-07-16')
    expect(paymentDeadline('2026-06-01', 30)).toBe('2026-07-01')
  })
  it('wraps month and year boundaries', () => {
    expect(paymentDeadline('2026-12-15', 45)).toBe('2027-01-29')
    expect(paymentDeadline('2026-01-31', 45)).toBe('2026-03-17')
  })
  it('respects leap years', () => {
    expect(paymentDeadline('2024-01-15', 45)).toBe('2024-02-29')
    expect(paymentDeadline('2024-02-20', 45)).toBe('2024-04-05')
    expect(paymentDeadline('2027-01-15', 45)).toBe('2027-03-01')
  })
})

describe('days overdue', () => {
  it('is never overdue after the bill is paid', () => {
    expect(daysOverdue(bill({ payment_status: 'paid', paid_amount: 1000, remaining_amount: 0 }), '2026-09-01')).toBe(0)
  })
  it('is never overdue when nothing is still owed', () => {
    expect(daysOverdue(bill({ remaining_amount: 0 }), '2026-09-01')).toBe(0)
  })
  it('is not overdue on the deadline itself', () => {
    // bill 2026-06-01 + 45 days = 2026-07-16
    expect(daysOverdue(bill(), '2026-07-16')).toBe(0)
  })
  it('is not overdue before the deadline', () => {
    expect(daysOverdue(bill(), '2026-07-15')).toBe(0)
  })
  it('is overdue the day after the deadline', () => {
    expect(daysOverdue(bill(), '2026-07-17')).toBe(1)
  })
  it('counts every day past the deadline', () => {
    expect(daysOverdue(bill(), '2026-08-15')).toBe(30)
  })
  it('uses the organization term when given', () => {
    // bill 2026-06-01 + 90 days = 2026-08-30
    expect(daysOverdue(bill(), '2026-09-01', 90)).toBe(2)
    expect(daysOverdue(bill(), '2026-09-01', 45)).toBe(47)
  })
  it('counts a partially paid bill from its remaining amount', () => {
    const partial = bill({ payment_status: 'partial', paid_amount: 400, remaining_amount: 600 })
    expect(daysOverdue(partial, '2026-07-17')).toBe(1)
  })
})
