import { rupeeDisplay } from '../lib/format'

describe('rupeeDisplay', () => {
  it('rounds 50863.50 up to 50,864', () => {
    expect(rupeeDisplay(50863.50)).toBe('50,864')
  })

  it('rounds 151.04 down to 151', () => {
    expect(rupeeDisplay(151.04)).toBe('151')
  })

  it('rounds 503.4 down to 503', () => {
    expect(rupeeDisplay(503.4)).toBe('503')
  })

  it('returns 0 for 0', () => {
    expect(rupeeDisplay(0)).toBe('0')
  })

  it('returns 0 for null', () => {
    expect(rupeeDisplay(null)).toBe('0')
  })

  it('rounds 99.99 up to 100', () => {
    expect(rupeeDisplay(99.99)).toBe('100')
  })

  it('rounds 1234.56 to 1,235', () => {
    expect(rupeeDisplay(1234.56)).toBe('1,235')
  })

  it('rounds 1000.00 to 1,000', () => {
    expect(rupeeDisplay(1000.00)).toBe('1,000')
  })

  it('rounds 0.49 down to 0', () => {
    expect(rupeeDisplay(0.49)).toBe('0')
  })

  it('rounds 0.5 up to 1', () => {
    expect(rupeeDisplay(0.5)).toBe('1')
  })
})
