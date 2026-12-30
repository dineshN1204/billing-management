import { createClient, defaultDeriveNeonUrls, SupabaseAuthAdapter } from '@neondatabase/neon-js'
import type { Database } from './database.types'
import { describeError, isSessionRejected } from './format'

const databaseUrl = import.meta.env.VITE_NEON_DATABASE_URL ?? import.meta.env.VITE_NEON_URL

export const databaseConfigured = Boolean(databaseUrl)
export const apiUrl = import.meta.env.VITE_NEON_API_URL ?? ''
export const processBillUrl = import.meta.env.VITE_NEON_PROCESS_BILL_URL ?? ''
export const backendConfigured = Boolean(databaseUrl && apiUrl && processBillUrl)

const urls = defaultDeriveNeonUrls(databaseUrl ?? 'https://ep-invalid.neon.build/neondb')

export const db = createClient<Database>({
  auth: { url: urls.auth, adapter: SupabaseAuthAdapter() },
  dataApi: { url: urls.dataApi, options: { global: { fetch: recoveringFetch } } },
})

/** Seconds before real expiry at which a token is treated as stale. */
const EXPIRY_MARGIN_S = 30

/** The `exp` claim of a JWT, in seconds, or null when it cannot be read. */
function jwtExpiry(token: string | null | undefined): number | null {
  if (!token) return null
  try {
    const part = token.split('.')[1]
    if (!part) return null
    const base64 = part.replace(/-/g, '+').replace(/_/g, '/')
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
    const claims = JSON.parse(atob(padded)) as { exp?: unknown }
    return typeof claims.exp === 'number' && Number.isFinite(claims.exp) ? claims.exp : null
  } catch { return null }
}

export function tokenIsUsable(token: string | null | undefined): boolean {
  if (!token) return false
  const exp = jwtExpiry(token)
  return exp === null || exp > Math.floor(Date.now() / 1000) + EXPIRY_MARGIN_S
}

/** The freshest token this module has minted, used to override a stale SDK header. */
let fresher: { token: string; exp: number | null } | null = null

function rememberToken(token: string): void {
  const exp = jwtExpiry(token)
  if (!fresher || (exp ?? 0) >= (fresher.exp ?? 0)) fresher = { token, exp }
}

type TokenFetcher = {
  $fetch: (path: string, options?: { method?: string }) => Promise<{ data?: { token?: unknown } | null }>
}

/**
 * Asks the auth server for a newly signed JWT through the JWT plugin's
 * `/token` endpoint. The token comes in the JSON body, so this does not depend
 * on a cross-origin `set-auth-jwt` header being exposed to the browser.
 */
async function requestFreshJwt(): Promise<string | null> {
  try {
    const client = (db.auth as unknown as { getBetterAuthInstance?: () => TokenFetcher }).getBetterAuthInstance?.()
    if (!client) return null
    const result = await client.$fetch('/token', { method: 'GET' })
    const token = result?.data?.token
    return typeof token === 'string' && token ? token : null
  } catch { return null }
}

/**
 * Gets a token the Data API will accept and returns it.
 *
 * Order matters:
 *  1. A forced live session read, which mints a new JWT and updates the SDK's
 *     in-memory session so the SDK's own future requests use it too.
 *  2. If that still hands back a stale token (the `set-auth-jwt` response
 *     header is not always exposed cross-origin), the JWT plugin's `/token`
 *     endpoint returns a fresh token in the body.
 *
 * refreshSession() is deliberately not used: the adapter implements it as a
 * cached getSession(), so it can hand back the very token the Data API just
 * rejected and the replay then fails identically.
 */
export async function refreshSessionToken(): Promise<string | null> {
  let fromSession: string | null = null
  try {
    const { data } = await db.auth.getSession({ forceFetch: true })
    fromSession = data?.session?.access_token ?? null
  } catch { /* fall through to the token endpoint */ }
  let token: string | null = tokenIsUsable(fromSession) ? fromSession : null
  if (!token) {
    const direct = await requestFreshJwt()
    if (direct) token = tokenIsUsable(direct) || !fromSession ? direct : null
    else if (fromSession) token = fromSession
  }
  if (token) rememberToken(token)
  return token
}

/** One in-flight forced read shared by every request that failed at the same moment. */
let pendingRefresh: Promise<string | null> | null = null

function sharedRefresh(): Promise<string | null> {
  pendingRefresh ??= refreshSessionToken()
    .catch(() => null)
    .finally(() => { pendingRefresh = null })
  return pendingRefresh
}

function authHeaderToken(headers: Headers): string | null {
  const value = headers.get('Authorization') ?? headers.get('authorization')
  const match = value?.match(/^Bearer\s+(.+)$/i)
  return match?.[1]?.trim() || null
}

/**
 * Picks a token to replace `rejectedToken`: a known-fresh one minted earlier
 * when available, otherwise a fresh refresh. Never returns the rejected token
 * itself, because replaying with it can only fail the same way.
 */
async function recoverToken(rejectedToken: string | null): Promise<string | null> {
  if (fresher && fresher.token !== rejectedToken && tokenIsUsable(fresher.token)) return fresher.token
  const token = await sharedRefresh()
  if (!token || token === rejectedToken) return null
  return token
}

/**
 * Whether the Data API turned the request away over the bearer token rather than
 * over the query itself.
 *
 * A missing or unusable JWT comes back as HTTP 400 with a fixed message rather
 * than 401, so the status alone cannot tell it apart from a genuine SQL error and
 * the body has to be read. Both are rejected in the API's auth layer, before the
 * statement reaches Postgres, which is what makes the retry safe to run against
 * the write RPCs too.
 */
function rejectedForAuth(response: Response, body: string): boolean {
  if (response.status === 401) return true
  if (response.status === 400) return /authentication|jwt|bearer token/i.test(body)
  // A write whose token lapsed can come back 403 rather than 401. Only an
  // auth-worded body earns the replay: a row-level-security refusal says
  // "permission denied" / "row-level security" and is a genuine no.
  return response.status === 403 && /pgrst301|jwt|token.*expir|authentication|bearer token/i.test(body)
}

/**
 * Every Data API call goes through here.
 *
 * The SDK injects the session token once, before the request leaves, and never
 * revisits it. A tab that has been open long enough for that token to expire
 * therefore keeps sending a token the Data API rejects, and because nothing in
 * the SDK asks for a new one the tab stays broken until it is reloaded - a full
 * page refresh worked only because remounting the app re-read the session before
 * any query was sent. Re-reading the session and replaying the single failed
 * request makes that recovery happen on its own.
 */
async function recoveringFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers)
  let currentToken = authHeaderToken(headers)
  let prepared = init

  // The SDK's in-memory token can lag behind the real JWT expiry. Replace a
  // missing or about-to-expire bearer token before the request leaves, and
  // prefer a known-fresh token minted by an earlier refresh over a stale one.
  if (!tokenIsUsable(currentToken)) {
    const token = await recoverToken(currentToken)
    if (token) {
      currentToken = token
      headers.set('Authorization', `Bearer ${token}`)
      prepared = { ...init, headers }
    }
  } else if (fresher && fresher.token !== currentToken && tokenIsUsable(fresher.token)) {
    currentToken = fresher.token
    headers.set('Authorization', `Bearer ${fresher.token}`)
    prepared = { ...init, headers }
  }

  const response = await fetch(input, prepared)
  if (response.status !== 400 && response.status !== 401 && response.status !== 403) return response
  // A clone, because the caller still has to be able to read the body of
  // whichever response is finally handed back.
  const body = await response.clone().text().catch(() => '')
  if (!rejectedForAuth(response, body)) return response
  // Only replay with a genuinely different, usable token. Sending the same
  // rejected token again just burns a round-trip and duplicates the error.
  const token = await recoverToken(currentToken)
  if (!token) return response
  const retryHeaders = new Headers(prepared?.headers)
  retryHeaders.set('Authorization', `Bearer ${token}`)
  return fetch(input, { ...prepared, headers: retryHeaders })
}

export async function accessToken(): Promise<string | null> {
  const { data, error } = await db.auth.getSession()
  const token = error ? null : data?.session?.access_token ?? null
  if (!token) return null
  // A token the client can prove is past its expiry is refreshed before it is
  // sent. A token with no readable exp is passed through untouched.
  const exp = jwtExpiry(token)
  if (exp !== null && exp <= Math.floor(Date.now() / 1000) + EXPIRY_MARGIN_S) {
    return refreshSessionToken()
  }
  if (fresher && fresher.token !== token && tokenIsUsable(fresher.token)) return fresher.token
  return token
}

/**
 * A PGRST202 for a function this app knows exists.
 *
 * PostgREST resolves a function through a schema cache it builds at start-up and
 * refreshes on notification. A branch running more than one compute can end up
 * with caches of different ages, and a request served by one that predates the
 * most recent migration is told the function is not there at all. On the
 * production branch this was exactly half of all calls.
 *
 * The function is present - the migration created it and another compute says
 * so - and the statement was never reached, so repeating the call is safe and
 * lands on a compute with a fresh cache.
 */
function isMissingFromSchemaCache(cause: unknown): boolean {
  const message = describeError(cause, '').toLowerCase()
  if (message.includes('pgrst202') || message.includes('in the schema cache') || message.includes('could not find the function')) return true
  // The structured PostgREST error carries the code separately from the
  // message, and the Neon Data API sometimes drops the wording entirely.
  if (typeof cause === 'object' && cause !== null) {
    const code = (cause as Record<string, unknown>).code
    if (code === 'PGRST202') return true
  }
  return false
}

/**
 * Runs a Data API call and, if what failed was the session rather than the query,
 * re-reads the session and tries the same call again.
 *
 * The fetch above covers a token the server has stopped accepting. It cannot
 * cover a token the SDK never produced: when getJWTToken() comes back empty the
 * SDK throws AuthRequiredError before a request is made, so nothing downstream of
 * the fetch gets a chance to recover. A challan form left open long enough for
 * the session to lapse therefore failed on submit and stayed failed until the
 * page was reloaded by hand.
 *
 * Both of those failures are raised before the statement reaches Postgres, so
 * repeating the call cannot apply a write twice. A call that fails for any other
 * reason is re-thrown untouched and never repeated.
 */
export async function queryWithRetry<T extends { error: unknown }>(run: () => PromiseLike<T>): Promise<T> {
  const attempts = 3
  for (let attempt = 1; ; attempt++) {
    try {
      const result = await run()
      const failure = result.error
      if (!failure || attempt >= attempts) return result
      if (isSessionRejected(failure)) await refreshSessionToken()
      else if (!isMissingFromSchemaCache(failure)) return result
    } catch (cause) {
      if (attempt >= attempts) throw cause
      if (isSessionRejected(cause)) await refreshSessionToken()
      else if (!isMissingFromSchemaCache(cause)) throw cause
    }
  }
}

/**
 * A failure from one of the app's own functions (api / process-bill) that
 * carries the HTTP status, so `isSessionRejected` and `friendlyError` can map
 * it to a user-facing message instead of the generic sentence.
 */
export class BackendRequestError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'BackendRequestError'
    this.status = status
  }
}

/**
 * Calls one of the app's own functions (api / process-bill) with the current
 * session token. A lapsed token is retried once after a forced session refresh,
 * which is what keeps a long-lived Scan tab from reporting every upload as
 * "the request could not be completed" once the 15-minute access token expires.
 * Every failure carries the HTTP status so callers can map it to a message the
 * user can act on. Functions reject the token before any side effect, so the
 * single replay is safe against upload and OCR-invocation endpoints alike.
 *
 * State-changing calls (POST / PUT / DELETE / PATCH) also obtain a CSRF token
 * from `{base}/csrf-token` and send it as the `X-CSRF-Token` header. A fresh
 * CSRF token is obtained on every attempt, including retries, since tokens are
 * single-use on the server.
 */
export async function backendRequest<T>(base: string, path: string, init: RequestInit = {}): Promise<T> {
  const url = `${base.replace(/\/$/, '')}${path}`
  const method = (init.method ?? 'GET').toUpperCase()
  const isStateChanging = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS'

  async function fetchCsrfToken(token: string): Promise<string | null> {
    try {
      const response = await fetch(`${base.replace(/\/$/, '')}/csrf-token`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      if (!response.ok) return null
      const payload = (await response.json().catch(() => null)) as { csrf_token?: string } | null
      return payload?.csrf_token ?? null
    } catch {
      return null
    }
  }

  async function run(sessionToken: string, retried: boolean): Promise<T> {
    let csrfToken: string | null = null
    if (isStateChanging) {
      csrfToken = await fetchCsrfToken(sessionToken)
      if (!csrfToken) throw new BackendRequestError(403, 'Unable to obtain CSRF token. Please refresh and retry.')
    }

    const headers: Record<string, string> = { Authorization: `Bearer ${sessionToken}` }
    if (csrfToken) headers['X-CSRF-Token'] = csrfToken
    if (init.headers) Object.assign(headers, init.headers)

    const response = await fetch(url, {
      ...init,
      headers,
    })
    const payload = (await response.json().catch(() => null)) as { error?: string } | null
    if (response.ok) return payload as T
    const message = payload?.error ?? `Request failed (${response.status})`
    if (response.status === 401 && !retried) {
      const refreshed = await sharedRefresh()
      if (refreshed) return run(refreshed, true)
    }
    throw new BackendRequestError(response.status, message)
  }

  const token = await accessToken()
  if (!token) throw new BackendRequestError(401, 'Sign in to continue.')
  return run(token, false)
}