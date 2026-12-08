import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose'
import type { Pool } from 'pg'

export type Role = 'admin' | 'staff' | 'viewer'

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export class HttpError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'HttpError'
    this.status = status
  }
}

let verification: { jwks: ReturnType<typeof createRemoteJWKSet>; issuer: string } | null = null

function verificationKeys() {
  if (!verification) {
    const jwksUrl = process.env.NEON_AUTH_JWKS_URL
    const authBaseUrl = process.env.NEON_AUTH_BASE_URL
    if (!jwksUrl || !authBaseUrl) throw new HttpError(500, 'Authentication is not configured on the server.')
    verification = { jwks: createRemoteJWKSet(new URL(jwksUrl)), issuer: new URL(authBaseUrl).origin }
  }
  return verification
}

export async function verifyToken(request: Request): Promise<string> {
  const authorization = request.headers.get('Authorization') ?? ''
  const token = authorization.replace(/^Bearer\s+/i, '').trim()
  if (!token || !/^Bearer\s+/i.test(authorization)) throw new HttpError(401, 'Sign in to continue.')
  const { jwks, issuer } = verificationKeys()
  let payload: JWTPayload
  try {
    payload = (await jwtVerify(token, jwks, { issuer })).payload
  } catch {
    throw new HttpError(401, 'Your session has expired.')
  }
  if (!payload.sub || !UUID.test(payload.sub)) throw new HttpError(401, 'Your session has expired.')
  return payload.sub
}

export async function requireMembership(
  pool: Pool,
  organizationId: string,
  userId: string,
  options: { write: boolean },
): Promise<Role> {
  if (!UUID.test(organizationId)) throw new HttpError(400, 'Invalid organization ID.')
  const { rows } = await pool.query<{ role: Role }>(
    'select role from public.memberships where organization_id = $1::uuid and user_id = $2::uuid',
    [organizationId, userId],
  )
  const role = rows[0]?.role
  if (!role) throw new HttpError(403, 'You do not have access to this organization.')
  if (options.write && role === 'viewer') throw new HttpError(403, 'You cannot modify documents in this organization.')
  return role
}

export function organizationFromObjectPath(objectPath: string): string {
  const organizationId = objectPath.split('/')[0] ?? ''
  if (!UUID.test(organizationId)) throw new HttpError(400, 'Invalid object path.')
  return organizationId
}

const SAFE_OBJECT_KEY = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/

export function assertOrganizationPath(objectPath: string, organizationId: string): void {
  if (objectPath.length === 0 || objectPath.length > 512) throw new HttpError(400, 'Invalid object path.')
  if (!SAFE_OBJECT_KEY.test(objectPath)) throw new HttpError(400, 'Invalid object path.')
  if (objectPath.startsWith('/') || objectPath.includes('//')) throw new HttpError(400, 'Invalid object path.')
  if (!objectPath.startsWith(`${organizationId}/`)) {
    throw new HttpError(400, 'The object path must live inside the organization folder.')
  }
  if (objectPath.split('/').some(segment => segment === '..' || segment === '.')) {
    throw new HttpError(400, 'The object path may not contain relative segments.')
  }
}

const ALLOWED_HEADERS = 'authorization, content-type, x-csrf-token'
const ALLOWED_METHODS = 'GET, POST, OPTIONS'

export function allowedOrigins(): ReadonlySet<string> {
  return new Set(
    (process.env.WEB_ORIGIN ?? '')
      .split(',')
      .map(origin => origin.trim())
      .filter(Boolean),
  )
}

export function corsHeaders(origin: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {
    'Access-Control-Allow-Headers': ALLOWED_HEADERS,
    'Access-Control-Allow-Methods': ALLOWED_METHODS,
    'Access-Control-Max-Age': '600',
    // Security headers — apply to every response from both Neon Functions.
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    // API endpoints serve JSON only, never HTML. Restrictive CSP blocks any
    // script execution or framing if a response is ever misinterpreted.
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none';",
  }
  if (!origin) return headers
  if (!allowedOrigins().has(origin)) throw new HttpError(403, 'This origin is not allowed to call the API.')
  return { ...headers, 'Access-Control-Allow-Origin': origin, Vary: 'Origin' }
}

/** ------------------------------------------------------------------ */
/** CSRF protection                                                    */
/** ------------------------------------------------------------------ */

/**
 * Per-user CSRF tokens, held in memory for the lifetime of this function
 * instance. Each Neon Function deployment has its own store, so a token
 * obtained from /api/csrf-token is valid only for calls to /api, and one
 * from /process-bill/csrf-token only for calls to /process-bill.
 *
 * Tokens expire after 15 minutes (matching the Neon Auth access-token TTL).
 */
const csrfStore = new Map<string, { token: string; expiresAt: number }>()
const CSRF_TTL_MS = 15 * 60 * 1000

function nowMs(): number {
  return Date.now()
}

/** Generates a random CSRF token bound to a user and stores it. */
export function generateCsrfToken(userId: string): string {
  const token = crypto.randomUUID()
  csrfStore.set(userId, { token, expiresAt: nowMs() + CSRF_TTL_MS })
  return token
}

/** Validates a CSRF token for a user and consumes it (single-use). */
export function validateCsrfToken(userId: string, token: string): boolean {
  const entry = csrfStore.get(userId)
  if (!entry) return false
  if (nowMs() > entry.expiresAt) {
    csrfStore.delete(userId)
    return false
  }
  if (entry.token !== token) return false
  csrfStore.delete(userId) // single-use
  return true
}

/**
 * Throws unless the supplied CSRF token matches the one stored for the user.
 * Tokens are single-use: a successful validation consumes the token, so the
 * client must fetch a new one from /csrf-token before the next state-changing
 * call.
 */
export function assertCsrfToken(userId: string, token: string | undefined): void {
  if (!token) throw new HttpError(403, 'CSRF token required.')
  if (!validateCsrfToken(userId, token)) {
    throw new HttpError(403, 'Invalid or expired CSRF token. Fetch a new one from /csrf-token.')
  }
}

/** ------------------------------------------------------------------ */
/** Rate limiting                                                      */
/** ------------------------------------------------------------------ */

/**
 * Per-IP request counters held in memory for the lifetime of this function
 * instance. Each Neon Function deployment has its own store. Entries expire
 * after the window length so old counters are reclaimed.
 *
 * Key format: `${ip}:${endpointGroup}` where endpointGroup is one of the
 * RATE_LIMIT_GROUPS keys below.
 */
const rateStore = new Map<string, { count: number; windowStart: number }>()

/**
 * Endpoint groups with their limits: { maxRequests, windowMs }.
 */
export const RATE_LIMIT_GROUPS: Readonly<Record<string, { max: number; windowMs: number }>> = {
  // CSRF token fetch — lightweight, but still bounded.
  csrf: { max: 20, windowMs: 60 * 1000 },
  // Document upload — expensive (S3 write + magic-byte validation).
  upload: { max: 10, windowMs: 60 * 1000 },
  // Document presign — read-like but still bounded.
  presign: { max: 30, windowMs: 60 * 1000 },
  // Overdue email notify — triggers external email sends.
  overdue: { max: 5, windowMs: 60 * 1000 },
  // OCR processing — expensive external API call.
  ocr: { max: 20, windowMs: 60 * 60 * 1000 },
  // General fallback for anything not listed above.
  general: { max: 100, windowMs: 60 * 1000 },
}

/**
 * Returns the client IP from a Hono request context, falling back to 'unknown'.
 * Works behind a single reverse proxy (Neon Functions) where X-Forwarded-For
 * is set by the platform.
 */
export function clientIp(c: { req: { header: (name: string) => string | undefined } }): string {
  const xff = c.req.header('x-forwarded-for')
  if (xff) return xff.split(',')[0]?.trim() ?? 'unknown'
  return 'unknown'
}

/**
 * Enforces a rate limit for the given IP and endpoint group. Throws HttpError
 * 429 when the limit is exceeded. Call this at the top of any route handler
 * that needs protection.
 */
export function assertRateLimit(c: { req: { header: (name: string) => string | undefined } }, group: string): void {
  const config = RATE_LIMIT_GROUPS[group] ?? RATE_LIMIT_GROUPS.general
  const key = `${clientIp(c)}:${group}`
  const entry = rateStore.get(key)
  const now = nowMs()

  if (!entry || now > entry.windowStart + config.windowMs) {
    rateStore.set(key, { count: 1, windowStart: now })
    return
  }

  if (entry.count >= config.max) {
    const retryAfter = Math.ceil((entry.windowStart + config.windowMs - now) / 1000)
    throw new HttpError(429, `Rate limit exceeded. Try again in ${retryAfter > 0 ? retryAfter : 1} second(s).`)
  }

  entry.count += 1
}

/** Cleans up stale rate-store entries older than one hour. */
export function pruneRateStore(): void {
  const oneHourAgo = nowMs() - 60 * 60 * 1000
  for (const [key, entry] of rateStore.entries()) {
    if (entry.windowStart < oneHourAgo) rateStore.delete(key)
  }
}