import { displayDate, displayDateTime, financialYearStart, formatDateInput, monthBounds, parseDateInput, reportPeriodRange } from '../lib/format'

describe('formatDateInput', () => {
  it('renders ISO as DD/MM/YYYY', () => {
    expect(formatDateInput('2026-11-13')).toBe('13/11/2026')
    expect(formatDateInput('2026-01-05')).toBe('05/01/2026')
    expect(formatDateInput('2026-12-01')).toBe('01/12/2026')
  })

  it('returns "" for anything that is not an ISO date shape', () => {
    expect(formatDateInput('')).toBe('')
    expect(formatDateInput('nonsense')).toBe('')
    expect(formatDateInput('2026-11')).toBe('')
  })
})

describe('parseDateInput', () => {
  it('reads DD/MM/YYYY into ISO', () => {
    expect(parseDateInput('13/11/2026')).toBe('2026-11-13')
    expect(parseDateInput('13-11-2026')).toBe('2026-11-13')
  })

  it('accepts one-digit day and month', () => {
    expect(parseDateInput('3/4/2026')).toBe('2026-04-03')
    expect(parseDateInput('1/1/2026')).toBe('2026-01-01')
  })

  it('round-trips an ISO date', () => {
    const iso = '2026-07-09'
    expect(parseDateInput(formatDateInput(iso))).toBe(iso)
  })

  it('rejects an impossible date', () => {
    expect(parseDateInput('31/02/2026')).toBeNull() // February 2026 has 28 days
    expect(parseDateInput('32/01/2026')).toBeNull()
    expect(parseDateInput('13/13/2026')).toBeNull()
    expect(parseDateInput('00/01/2026')).toBeNull()
  })

  it('accepts a leap day', () => {
    expect(parseDateInput('29/02/2028')).toBe('2028-02-29')
    expect(parseDateInput('29/02/2026')).toBeNull()
  })

  it('rejects a partial or non-date string', () => {
    expect(parseDateInput('')).toBeNull()
    expect(parseDateInput('13/11')).toBeNull()
    expect(parseDateInput('13/11/26')).toBeNull()
    expect(parseDateInput('abc')).toBeNull()
    expect(parseDateInput('13/11/2026-12:00')).toBeNull()
  })
})

describe('displayDate', () => {
  it('shows DD/MM/YYYY', () => {
    expect(displayDate('2026-11-13')).toBe('13/11/2026')
  })

  it('works from a full ISO timestamp too', () => {
    expect(displayDate('2026-11-13T10:30:00Z')).toBe('13/11/2026')
  })

  it('shows nothing for an empty or invalid value', () => {
    expect(displayDate('')).toBe('')
  })
})

describe('displayDateTime', () => {
  it('renders DD/MM/YYYY, HH:MM in local time', () => {
    // Local time: the helper uses the viewer's clock, so pin a value with a
    // known offset to make the assertion deterministic.
    expect(displayDateTime('2026-11-13T10:30:00')).toMatch(/13\/11\/2026, 10:30/)
  })

  it('zero-pads day, month, hour and minute', () => {
    expect(displayDateTime('2026-01-05T09:05:00')).toMatch(/05\/01\/2026, 09:05/)
  })

  it('returns "" for empty or invalid input', () => {
    expect(displayDateTime('')).toBe('')
    expect(displayDateTime('not-a-date')).toBe('')
  })
})

describe('financialYearStart', () => {
  it('returns April 1 of previous year for months Jan-Mar', () => {
    expect(financialYearStart('2026-01-15')).toBe('2025-04-01')
    expect(financialYearStart('2026-02-28')).toBe('2025-04-01')
    expect(financialYearStart('2026-03-31')).toBe('2025-04-01')
  })

  it('returns April 1 of current year for months Apr-Dec', () => {
    expect(financialYearStart('2026-04-01')).toBe('2026-04-01')
    expect(financialYearStart('2026-07-15')).toBe('2026-04-01')
    expect(financialYearStart('2026-12-31')).toBe('2026-04-01')
  })

  it('returns empty string for invalid date', () => {
    expect(financialYearStart('')).toBe('')
    expect(financialYearStart('not-a-date')).toBe('')
  })
})

describe('monthBounds', () => {
  it('returns the first and last day of a month', () => {
    expect(monthBounds('2026-11')).toEqual({ start: '2026-11-01', end: '2026-11-30' })
    expect(monthBounds('2026-02')).toEqual({ start: '2026-02-01', end: '2026-02-28' })
    expect(monthBounds('2028-02')).toEqual({ start: '2028-02-01', end: '2028-02-29' }) // leap year
  })

  it('handles December to January boundary', () => {
    expect(monthBounds('2026-01')).toEqual({ start: '2026-01-01', end: '2026-01-31' })
    expect(monthBounds('2026-12')).toEqual({ start: '2026-12-01', end: '2026-12-31' })
  })

  it('returns null for invalid values', () => {
    expect(monthBounds('')).toBeNull()
    expect(monthBounds('2026')).toBeNull()
    expect(monthBounds('2026-13')).toBeNull()
    expect(monthBounds('2026-00')).toBeNull()
    expect(monthBounds('2026-11-15')).toBeNull()
  })
})

describe('reportPeriodRange', () => {
  const todayIso = '2026-11-30' // pinned for deterministic tests

  it('last_7: 7 days inclusive of today', () => {
    const { start, end } = reportPeriodRange('last_7', todayIso)
    expect(end).toBe('2026-11-30')
    expect(start).toBe('2026-11-24')
  })

  it('last_15: 15 days inclusive of today', () => {
    const { start, end } = reportPeriodRange('last_15', todayIso)
    expect(end).toBe('2026-11-30')
    expect(start).toBe('2026-11-16')
  })

  it('last_30: 30 days inclusive of today', () => {
    const { start, end } = reportPeriodRange('last_30', todayIso)
    expect(end).toBe('2026-11-30')
    expect(start).toBe('2026-11-01')
  })

  it('fy: financial year start', () => {
    const { start } = reportPeriodRange('fy', todayIso)
    // FY starts April 1 of previous year if current month < 4
    const fyMonth = new Date(todayIso).getMonth() + 1 // JS months are 0-indexed
    const expectedFyStart = fyMonth < 4 ? '2025-04-01' : '2026-04-01'
    expect(start).toBe(expectedFyStart)
  })

  it('fy: financial year start on July 1', () => {
    const { start } = reportPeriodRange('fy', '2026-07-01')
    expect(start).toBe('2026-04-01')
  })
})
