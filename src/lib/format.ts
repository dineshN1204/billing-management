import Decimal from 'decimal.js'

export function financialYear(date: string): string {
  const [year, month, day] = date.split('-').map(Number)
  if (!year || !month || !day || !Number.isFinite(Date.parse(`${date}T00:00:00Z`))) return '—'
  const start = month < 4 ? year - 1 : year
  return `${String(start % 100).padStart(2, '0')}-${String((start + 1) % 100).padStart(2, '0')}`
}

export function today(): string {
  const date = new Date()
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000)
  return local.toISOString().slice(0, 10)
}

/** Pads a date part to its canonical width (`2026-04-01`). */
const isoParts = (year: number, month: number, day: number) =>
  `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`

/**
 * The first day (1 April) of the Indian financial year that contains `iso`
 * (default: today). The Reports page uses it for the "This financial year"
 * preset, so the April boundary lives in one place instead of a page-local copy.
 */
export function financialYearStart(iso: string = today()): string {
  const sliced = iso.slice(0, 10)
  const year = Number(sliced.slice(0, 4))
  const month = Number(sliced.slice(5, 7))
  const day = Number(sliced.slice(8, 10))
  if (!year || !month || !day || !Number.isFinite(Date.parse(`${sliced}T00:00:00Z`))) return ''
  const start = month < 4 ? year - 1 : year
  return isoParts(start, 4, 1)
}

/** The selectable period presets on the Reports page. */
export type ReportPeriodPreset = 'fy' | 'month' | 'last_7' | 'last_15' | 'last_30'
/** A preset, or `custom` to leave the From/To dates exactly as typed. */
export type ReportPeriod = ReportPeriodPreset | 'custom'

/** January..December, indexed 1..12, the labels for the month picker. */
export const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
] as const

/**
 * The inclusive [start, end] date range covered by calendar month `yyyyMM`
 * (e.g. `2026-11` -> `2026-11-01` .. `2026-11-30`).
 * Returns null for a value that is not a valid `YYYY-MM`.
 */
export function monthBounds(yyyyMM: string): { start: string; end: string } | null {
  const m = yyyyMM.match(/^(\d{4})-(\d{2})$/)
  if (!m) return null
  const year = Number(m[1])
  const month = Number(m[2])
  if (month < 1 || month > 12) return null
  const end = new Date(Date.UTC(year, month, 0)).getUTCDate()
  return { start: isoParts(year, month, 1), end: isoParts(year, month, end) }
}

/**
 * The inclusive [start, end] date range a period preset covers, as ISO
 * `YYYY-MM-DD` strings. `end` is `todayIso` and the report RPC is inclusive on
 * both ends, so "Last 7 days" spans exactly seven calendar days (today plus the
 * six before it).
 *
 * Dates are built with `Date.UTC` and read back with the UTC getters, matching
 * `parseDateInput`, so a browser's timezone offset cannot shift a month or day
 * boundary by one.
 */
export function reportPeriodRange(period: ReportPeriodPreset, todayIso: string = today()): { start: string; end: string } {
  const end = todayIso.slice(0, 10)
  const year = Number(end.slice(0, 4))
  const month = Number(end.slice(5, 7))
  const day = Number(end.slice(8, 10))

  switch (period) {
    case 'last_7':
    case 'last_15':
    case 'last_30': {
      const span = period === 'last_7' ? 7 : period === 'last_15' ? 15 : 30
      const from = new Date(Date.UTC(year, month - 1, day) - (span - 1) * 86400000)
      return {
        start: isoParts(from.getUTCFullYear(), from.getUTCMonth() + 1, from.getUTCDate()),
        end,
      }
    }
    case 'fy':
    default:
      return { start: financialYearStart(end), end }
  }
}

/**
 * Now, as the `datetime-local` value a browser input expects: `YYYY-MM-DDTHH:MM`
 * in local time.
 *
 * Built the same way as today() - shifting by the offset so `toISOString` reads
 * the local clock rather than UTC. An input pre-filled with `toISOString()`
 * directly would be up to five and a half hours ahead of what the operator is
 * looking at, and the delivery timestamp is written from this field.
 */
export function localDateTime(): string {
  const date = new Date()
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000)
  return local.toISOString().slice(0, 16)
}

/**
 * Formats an amount for display.
 *
 * Anything that is not a finite number renders as 0 rather than reaching
 * Intl.NumberFormat. A bill scanned by OCR can carry "1,234.50" or "Rs. 500"
 * in a field the app expects to be numeric, and Number() turns those into NaN -
 * which Intl happily formats as the literal NaN symbol. A rupee figure is
 * something a person will act on, so "₹NaN" on an invoice is not acceptable.
 */
export const money = (value: number | null | undefined) =>
  new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 })
    .format(Number.isFinite(value) ? (value as number) : 0)

/**
 * A bare monetary figure with Indian digit grouping, no currency symbol.
 *
 * The PDF names the currency once in the column heading ("Rate (Rs.)") and then
 * prints every amount without a symbol, so the numbers line up. The on-screen
 * print preview does the same, so the screen, the printed page and the
 * downloaded PDF cannot drift. "₹NaN" on an invoice is not acceptable, so a
 * non-finite value becomes 0.00 - the same convention `money()` uses.
 */
export const plainAmount = (value: number | null | undefined) =>
  new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    .format(Number.isFinite(value) ? Number(value) : 0)

/**
 * Formats a monetary amount rounded to whole rupees using round-half-up.
 * Amounts whose decimal fraction is >= 0.5 round up (e.g. 50,863.50 → 50,864),
 * amounts below 0.5 round down (e.g. 503.4 → 503).
 * Returns the integer as a string with Indian digit grouping.
 */
export const rupeeDisplay = (value: number | null | undefined): string => {
  const n = Number.isFinite(value) ? (value as number) : 0
  const rounded = new Decimal(n).toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
  return rounded.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

const DATE_INPUT_RE = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/

/**
 * The DD/MM/YYYY text shown in a date field. Takes the ISO `YYYY-MM-DD` the
 * app stores everywhere and renders it the way an Indian spreadsheet and this
 * business write dates. Anything that is not a `YYYY-MM-DD` is left as ''.
 */
export const formatDateInput = (value: string): string => {
  const m = String(value ?? '').slice(0, 10).match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!m) return ''
  return `${m[3]}/${m[2]}/${m[1]}`
}

/**
 * Reads a date typed as `DD/MM/YYYY` (or `DD-MM-YYYY`) and returns the ISO
 * `YYYY-MM-DD` the app stores. A partial, malformed or impossible date returns
 * null so the caller can leave the stored value untouched.
 */
export const parseDateInput = (text: string): string | null => {
  const m = String(text ?? '').trim().match(DATE_INPUT_RE)
  if (!m) return null
  const day = Number(m[1])
  const month = Number(m[2])
  const year = Number(m[3])
  if (day < 1 || month < 1 || month > 12 || year < 1) return null
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate()
  if (day > daysInMonth) return null
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

export const displayDate = (value: string) => formatDateInput(value)

/**
 * A timestamp rendered as `DD/MM/YYYY, HH:MM` in the viewer's local time.
 *
 * Used for "at" moments — dispatched at, delivered at, moved at, inspected at —
 * where the clock time matters but the format must still read as this
 * business's day-first dates. `new Date(...).toLocaleString('en-IN')` was the
 * old path: its padding and separators come from the runtime's ICU data, so the
 * same value can render differently across machines and browsers. This helper
 * pins the exact shape and returns '' for something that is not a real date.
 */
export const displayDateTime = (value: string): string => {
  if (!value) return ''
  const d = new Date(value)
  if (!Number.isFinite(d.getTime())) return ''
  const day = String(d.getDate()).padStart(2, '0')
  const month = String(d.getMonth() + 1).padStart(2, '0')
  const hour = String(d.getHours()).padStart(2, '0')
  const minute = String(d.getMinutes()).padStart(2, '0')
  return `${day}/${month}/${d.getFullYear()}, ${hour}:${minute}`
}

export function normalizeGstin(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, '')
}

export const isValidGstin = (value: string): boolean =>
  /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(normalizeGstin(value))

const GENERIC_ERROR = 'The request could not be completed. Please try again.'

/**
 * Turns anything that was thrown or returned into a readable sentence.
 *
 * Why this exists
 * ---------------
 * `String(someObject)` returns the literal text **"[object Object]"**. That is
 * what the app used to show whenever a request failed with a value that was not
 * an `Error` instance - and because the automatic session recovery keys off the
 * message, an unrecognised shape was also never recognised as a lapsed session.
 * The result was a failure that only a manual refresh could clear.
 *
 * A rejection can legitimately be any of these, and the app has to survive all
 * of them:
 *
 *   - `Error` / `DOMException`                     -> `.message`
 *   - a PostgREST error object                     -> `.message` (+ `.code`, `.details`)
 *   - a GoTrue auth error                           -> `.error_description`, `.error`, `.code`, `.status`
 *   - a plain object                               -> `.message`, or a readable summary of its keys
 *   - a `Response`                                 -> status + statusText
 *   - a string, number or boolean                  -> itself
 *   - `null` / `undefined`                         -> the caller's fallback
 *
 * The last case matters most: a request that fails with no information at all
 * must say so in plain words, never as "[object Object]".
 */
export function describeError(error: unknown, fallback = GENERIC_ERROR): string {
  if (error === null || error === undefined) return fallback

  // Error, DOMException, PostgrestError: all carry a real message.
  if (error instanceof Error) {
    const message = error.message?.trim()
    if (message) return message
    // An Error with an empty message is still something to report, by name.
    return error.name && error.name !== 'Error' ? error.name : fallback
  }

  if (typeof error === 'string') return error.trim() || fallback
  if (typeof error === 'number' || typeof error === 'boolean') return String(error)

  // A Response that was returned rather than thrown.
  if (typeof Response !== 'undefined' && error instanceof Response) {
    return `Request failed (${error.status}${error.statusText ? ` ${error.statusText}` : ''})`
  }

  if (typeof error === 'object') {
    const record = error as Record<string, unknown>

    // GoTrue / auth-js reports `error_description` (human) and `error` (slug).
    for (const key of ['message', 'error_description', 'error', 'reason', 'detail', 'details'] as const) {
      const value = record[key]
      if (typeof value === 'string' && value.trim()) {
        // PostgREST puts `CODE: text` in message and repeats the code in `code`.
        // Keeping the full message is what lets the DC and billing rules below
        // match, so it is not shortened here.
        return value.trim()
      }
    }

    // An HTTP-shaped object: `{ status: 401 }` with no message at all.
    const status = record.status ?? record.statusCode
    if (typeof status === 'number' && status >= 400) {
      const code = typeof record.code === 'string' && record.code ? ` (${record.code})` : ''
      return `Request failed (${status})${code}`
    }

    // Last resort: name the keys rather than printing "[object Object]".
    // This still tells a developer something and still reads as English.
    const keys = Object.keys(record).filter(key => key !== 'stack' && key !== 'name')
    if (keys.length > 0) return `Unexpected response from the server (${keys.slice(0, 4).join(', ')})`
    return fallback
  }

  return fallback
}

/** Every machine-readable field a rejection carries, for matching against. */
function errorFingerprint(error: unknown): string {
  const parts: string[] = [describeError(error, '')]
  if (typeof error === 'object' && error !== null) {
    const record = error as Record<string, unknown>
    for (const key of ['code', 'error', 'error_description', 'name', 'status', 'statusCode']) {
      const value = record[key]
      if (typeof value === 'string' || typeof value === 'number') parts.push(String(value))
    }
  }
  return parts.join(' ').toLowerCase()
}

/**
 * Delivery Challan errors carry a machine-readable code that is worth showing
 * verbatim: "only 160 is eligible for this customer" tells a store keeper far
 * more than "something went wrong". The messages below are the ones a person
 * can act on.
 */
const DC_ERRORS: Array<[RegExp, string, string]> = [
  [/QUANTITY_EXCEEDED/, 'QUANTITY_EXCEEDED', 'That quantity is more than the eligible balance.'],
  [/INSPECTION_EXCEEDS_RECEIPT/, 'INSPECTION_EXCEEDS_RECEIPT', 'The inspection accounts for more than the quantity received.'],
  [/MACHINING_NOT_RECONCILED/, 'MACHINING_NOT_RECONCILED', 'Input does not reconcile with the outcomes recorded.'],
  [/RETURN_EXCEEDS_REJECTION/, 'RETURN_EXCEEDS_REJECTION', 'That is more than the quantity still to be returned.'],
  [/RETURN_EXCEEDS_SENT/, 'RETURN_EXCEEDS_SENT', 'That is more than the quantity still at the vendor.'],
  [/MATERIAL_NOT_ELIGIBLE/, 'MATERIAL_NOT_ELIGIBLE', 'Only accepted material can be issued for processing.'],
  [/DOCUMENT_CANCELLED/, 'DOCUMENT_CANCELLED', 'This challan is cancelled and cannot be changed.'],
  [/ALREADY_FINALIZED/, 'ALREADY_FINALIZED', 'This challan is already finalized.'],
  [/ALREADY_CANCELLED/, 'ALREADY_CANCELLED', 'This challan is already cancelled.'],
  [/DUPLICATE_NUMBER|dc_documents_org_type_number_key/, 'DUPLICATE_NUMBER', 'That document number is already in use.'],
]

/**
 * The server's own wording, when it is more useful than a generic sentence.
 * "cannot dispatch 500 of KI-101: only 160 is eligible" tells a store clerk
 * exactly what to do; "something went wrong" does not.
 */
function dcDetail(message: string, code: string): string | null {
  const at = message.indexOf(`${code}:`)
  if (at < 0) return null
  const after = message.slice(at + code.length + 1).trim().replace(/^"|"$/g, '').trim()
  return after.length > 0 ? after : null
}

export function friendlyError(error: unknown): string {
  const message = describeError(error, '')
  if (message.includes('customers_org_gstin_key')) return 'A customer with this GSTIN already exists.'
  if (message.includes('products_org_code_key')) return 'A product with this code already exists.'
  if (message.includes('DUPLICATE_BILL')) return 'A possible duplicate bill already exists.'
  if (message.includes('VERSION_CONFLICT')) return 'This record changed elsewhere. Reload it before saving.'
  for (const [pattern, code, fallback] of DC_ERRORS) {
    if (pattern.test(message)) return dcDetail(message, code) ?? fallback
  }
  if (message.includes('VALIDATION_ERROR:')) return message.split('VALIDATION_ERROR: ')[1] ?? 'Please check the form.'
  if (isAuthOriginRejected(error)) {
    // Say which address was refused when we know it; that is the string an
    // administrator has to add to the branch's trusted domains.
    const origin = typeof window !== 'undefined' && window.location.origin !== 'null'
      ? window.location.origin
      : ''
    return origin
      ? `This site (${origin}) is not allowed to sign in. An administrator must add it as a trusted domain in Neon Auth.`
      : 'This site is not allowed to sign in. An administrator must add this address as a trusted domain in Neon Auth.'
  }
  // A lapsed token can surface as a bare 403 whose wording mentions neither
  // JWT nor expiry. Name the session first when the rejection actually says
  // so, or a customer insert that failed on an expired token reads as a
  // permissions problem. Genuine refusals (row-level security, FORBIDDEN
  // business codes) carry none of these markers and keep their wording below.
  const fingerprint = errorFingerprint(error)
  if (isSessionRejected(error) && (fingerprint.includes('jwt') || fingerprint.includes('pgrst301') || fingerprint.includes('token') || fingerprint.includes('unauthenticated') || fingerprint.includes('authentication'))) return 'Your session has expired. Sign in again to continue.'
  if (message.includes('FORBIDDEN') || message.includes('row-level security') || message.includes('permission denied')) return 'You do not have permission for this action.'
  if (message.includes('Failed to fetch') || message.includes('NetworkError')) return 'Connection failed. Check your internet and try again.'
  if (isAlreadyBootstrapped(error)) return 'You already have a workspace.'
  if (message.includes('organization not found')) return 'That company is no longer available to join.'
  if (isSessionRejected(error)) return 'Your session has expired. Sign in again to continue.'
  if (message.includes('No active session found') || message.includes('Failed to retrieve user session')) return 'We could not start your session. Please try again.'
  return GENERIC_ERROR
}

/**
 * friendlyError() collapses every unrecognised failure into one sentence, which is
 * no help to someone deciding what to do next. Screens that can offer a retry use
 * this instead, so an unmapped failure keeps its real cause visible.
 */
export function explainError(error: unknown, fallback: string): string {
  const friendly = friendlyError(error)
  if (friendly !== GENERIC_ERROR) return friendly
  const raw = describeError(error, '')
  return raw.trim() === '' ? fallback : raw
}

/** The database refuses a second workspace; the client is simply out of date. */
export function isAlreadyBootstrapped(error: unknown): boolean {
  // The fingerprint, not just the message: the RPC returns this as a `code` and the
  // value that reaches here is a plain object, which read as "[object Object]".
  const fingerprint = errorFingerprint(error)
  return fingerprint.includes('already_bootstrapped')
    || fingerprint.includes('already belongs to an organization')
}

/**
 * True for the rejection Neon Auth returns when the page's origin is not on the
 * branch's trusted-domain list: HTTP 403 with `Invalid origin` (raw code
 * `INVALID_ORIGIN`). It is decided before the credentials are looked at, so it
 * says nothing about the session - see isSessionRejected(), which must not treat
 * it as one.
 *
 * Without this guard the bare 403 matched the "any 401/403 means lapsed session"
 * rule, so signing in from an unlisted deployment domain was reported as an
 * expired session and sent through a token refresh that could never help. The
 * message is the reliable marker: the auth SDK preserves it but replaces the raw
 * code with a generic 403 one.
 */
export function isAuthOriginRejected(error: unknown): boolean {
  const fingerprint = errorFingerprint(error)
  if (fingerprint.includes('invalid origin') || fingerprint.includes('invalid_origin')) return true
  // Last resort for a transport that kept only the status and a generic wording.
  return fingerprint.includes('origin') && fingerprint.includes('403')
}

/**
 * Raised when the token is missing, expired or rejected, rather than merely absent.
 * PGRST301 is what the Neon Data API actually returns for a lapsed 15-minute access
 * token, and it must never be mistaken for "this user has no workspace".
 *
 * Every wording here is matched without regard to case. The SDK's own
 * AuthRequiredError reads "Authentication required. A valid token is needed to
 * access the resource." and a case-sensitive test for "authentication required"
 * missed it, so a save that failed purely because the session had lapsed was
 * reported as the same unexplained "the request could not be completed" that a
 * genuine fault produces.
 *
 * This is the function that makes a refresh unnecessary. When a lapsed session is
 * recognised, `queryWithRetry` re-reads the token and replays the request on its
 * own. When it is *not* recognised - which is what happened whenever the failure
 * arrived as a plain object and the old code read "[object Object]" out of it -
 * nothing was retried and the tab stayed broken until the user reloaded it by
 * hand.
 *
 * So this matches on the whole rejection, not just one string field: the
 * message, any GoTrue `code` / `error_description`, and an HTTP `status` of 401
 * or 403 with no usable text at all. An auth origin rejection is the one 403 that
 * is excluded: refreshing the token cannot add the domain to the trusted list.
 */
export function isSessionRejected(error: unknown): boolean {
  if (isAuthOriginRejected(error)) return false
  // A bare 401/403 is authoritative even when nothing else says so.
  if (typeof error === 'object' && error !== null) {
    const record = error as Record<string, unknown>
    const status = record.status ?? record.statusCode
    if (status === 401 || status === 403) return true
    const code = typeof record.code === 'string' ? record.code.toLowerCase() : ''
    if (code === 'bad_jwt' || code === 'no_token' || code === 'session_not_found'
      || code === 'pgrst301' || code === 'pgrst302'
      || code === 'token_expired' || code === 'jwt_expired' || code === 'unauthorized') return true
  }

  const fingerprint = errorFingerprint(error)
  return fingerprint.includes('pgrst301')
    || fingerprint.includes('pgrst302')
    || fingerprint.includes('unauthenticated')
    || fingerprint.includes('authentication required')
    || fingerprint.includes('a valid token is needed')
    || fingerprint.includes('missing authentication credentials')
    || fingerprint.includes('invalid jwt')
    || fingerprint.includes('bad_jwt')
    || fingerprint.includes('jwt_expired')
    || fingerprint.includes('token is expired')
    || fingerprint.includes('token expired')
    || fingerprint.includes('sign in to continue')
    || fingerprint.includes('your session has expired')
    || fingerprint.includes('status:401')
    || fingerprint.includes('status: 401')
    || fingerprint.includes('401 unauthorized')
    || fingerprint.includes('jwt malformed')
    || (fingerprint.includes('jwt') && (fingerprint.includes('expired') || fingerprint.includes('invalid') || fingerprint.includes('malformed')))
}

/**
 * The auth SDK reports a pending email confirmation either as an error
 * (`email_not_confirmed` / `session_not_found`) or, for a successful sign-up
 * response, simply by omitting the session. Both mean the same thing to a user
 * who is waiting on a confirmation link.
 */
export function needsEmailConfirmation(error: unknown): boolean {
  // The fingerprint covers `.code` as well as the message, so a GoTrue rejection
  // that arrives as a plain object is recognised the same way an Error is.
  const fingerprint = errorFingerprint(error)
  if (fingerprint.includes('email_not_confirmed') || fingerprint.includes('session_not_found')) return true
  return fingerprint.includes('email verification required')
    || fingerprint.includes('failed to retrieve user session')
}
