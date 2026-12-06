import { escapeLike, isExactProductMatch } from '../lib/product-search'
import type { Product } from '../lib/types'

const product = (over: Partial<Product>): Product => ({
  id: 'p1',
  organization_id: 'org',
  name: '',
  product_code: null,
  hsn_code: null,
  unit: 'NOS',
  default_rate: 0,
  gst_rate: 0,
  description: null,
  deleted_at: null,
  ...over,
})

describe('escapeLike', () => {
  it('escapes LIKE wildcards so a typed term is matched literally', () => {
    expect(escapeLike('100%_\\')).toBe('100\\%\\_\\\\')
    expect(escapeLike('plain')).toBe('plain')
  })
})

describe('isExactProductMatch', () => {
  const catalog = [product({ id: 'a', name: 'Bearing 6204', product_code: 'KI-101' })]

  it('matches an exact name case-insensitively', () => {
    expect(isExactProductMatch('Bearing 6204', catalog)).toBe(true)
    expect(isExactProductMatch('bearing 6204', catalog)).toBe(true)
  })

  it('matches an exact product code case-insensitively', () => {
    expect(isExactProductMatch('KI-101', catalog)).toBe(true)
    expect(isExactProductMatch('ki-101', catalog)).toBe(true)
  })

  it('returns false for partial or unknown terms', () => {
    expect(isExactProductMatch('bear', catalog)).toBe(false)
    expect(isExactProductMatch('KI-', catalog)).toBe(false)
    expect(isExactProductMatch('X-9', catalog)).toBe(false)
  })

  it('returns false for an empty list', () => {
    expect(isExactProductMatch('Bearing 6204', [])).toBe(false)
  })
})
