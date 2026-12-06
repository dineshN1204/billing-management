import { resolveMembership } from '../lib/membership'
import { isSessionRejected } from '../lib/format'

const row = { organization_id: 'org-1', role: 'admin', organizations: { name: 'Sharma Traders' } }

/** A workspace with no company details filled in yet. */
const noCompany = {
  gstin: null,
  address: null,
  phone: null,
  email: null,
  state_code: null,
  payment_term_days: 45,
  bank_name: null,
  bank_account_number: null,
  bank_account_name: null,
  bank_ifsc: null,
  bank_branch: null,
}

describe('membership lookup', () => {
  it('reads the workspace from a membership row', () => {
    expect(resolveMembership(row, null)).toEqual({
      kind: 'member',
      organization: { id: 'org-1', role: 'admin', name: 'Sharma Traders', ...noCompany },
    })
  })
  it('reads the company details that print on every letterhead', () => {
    expect(resolveMembership({
      organization_id: 'org-1',
      role: 'admin',
      organizations: {
        name: 'Kallazhagar Industries',
        gstin: '33ABCDE1234F1Z5',
        address: '1 Industrial Estate',
        phone: '+91 44 1234 5678',
        email: 'accounts@kallazhagar.in',
        state_code: '33',
        bank_name: null,
        bank_account_number: null,
        bank_account_name: null,
        bank_ifsc: null,
        bank_branch: null,
      },
    }, null)).toEqual({
      kind: 'member',
      organization: {
        id: 'org-1',
        role: 'admin',
        name: 'Kallazhagar Industries',
        gstin: '33ABCDE1234F1Z5',
        address: '1 Industrial Estate',
        phone: '+91 44 1234 5678',
        email: 'accounts@kallazhagar.in',
        state_code: '33',
        payment_term_days: 45,
        bank_name: null,
        bank_account_number: null,
        bank_account_name: null,
        bank_ifsc: null,
        bank_branch: null,
      },
    })
  })
  it('treats an empty company field as nothing at all, not as an empty string', () => {
    const lookup = resolveMembership({
      organization_id: 'org-1',
      role: 'staff',
      organizations: { name: 'Acme', gstin: '   ', address: '' },
    }, null)
    expect(lookup.kind === 'member' && lookup.organization.gstin).toBeNull()
    expect(lookup.kind === 'member' && lookup.organization.address).toBeNull()
  })
  it('treats no rows as a genuinely new user', () => {
    expect(resolveMembership(null, null)).toEqual({ kind: 'none' })
  })
  it('never reports a failed lookup as a missing workspace', () => {
    // The data API answers with data: null for both cases, so the error has to win.
    expect(resolveMembership(null, new Error('PGRST301: JWT expired'))).toEqual({ kind: 'failed', message: 'PGRST301: JWT expired' })
    expect(resolveMembership(row, 'Failed to fetch')).toEqual({ kind: 'failed', message: 'Failed to fetch' })
  })
  it('keeps the reason detectable so the screen can offer a fresh session', () => {
    const lookup = resolveMembership(null, new Error('PGRST301'))
    expect(lookup.kind === 'failed' && isSessionRejected(lookup.message)).toBe(true)
  })
  it('falls back when an error carries no text', () => {
    expect(resolveMembership(null, new Error(''))).toEqual({ kind: 'failed', message: 'The membership lookup failed.' })
  })
  it('tolerates an incomplete row instead of crashing', () => {
    expect(resolveMembership({ role: 'admin' }, null)).toEqual({ kind: 'none' })
    expect(resolveMembership({ organization_id: 'org-9', role: 'wizard', organizations: null }, null)).toEqual({
      kind: 'member',
      organization: { id: 'org-9', role: 'viewer', name: 'Organization', ...noCompany },
    })
  })
  it('distinguishes null data with no error as genuinely new user', () => {
    // This is the key case: data: null, error: null means "no membership row found"
    // Not "query failed silently" — that case must carry an error.
    expect(resolveMembership(null, null)).toEqual({ kind: 'none' })
  })
  it('preserves error from transient failure so retry can act on it', () => {
    // A transient network error must be kept so the caller can retry
    expect(resolveMembership(null, new Error('Failed to fetch'))).toEqual({ kind: 'failed', message: 'Failed to fetch' })
    expect(resolveMembership(null, new Error('PGRST202: function not found in schema cache'))).toEqual({ kind: 'failed', message: 'PGRST202: function not found in schema cache' })
  })
})