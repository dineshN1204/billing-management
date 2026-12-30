import { createContext, useContext, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { db, refreshSessionToken, tokenIsUsable } from './db'
import { resolveMembership } from './membership'
import { describeError, isSessionRejected } from './format'
import type { MembershipLookup, Organization } from './membership'

export type SessionUser = { id: string; email?: string | null }

/**
 * How often a still-open tab re-reads its session from the auth server.
 *
 * The SDK caches the session in memory and schedules no refresh of its own, so a
 * tab left alone keeps presenting the same bearer token until the server stops
 * accepting it. Access tokens live 15 minutes (Neon Auth's JWT TTL), so ten
 * minutes sits comfortably inside that lifetime. The alternative - discovering
 * the expiry through a failed query - is what left both dashboards showing an
 * error until the page was reloaded by hand.
 */
const SESSION_REFRESH_MS = 10 * 60 * 1000

/**
 * `loadError` is what keeps a failed lookup honest: `organization` is null both
 * when the user has no workspace and when we simply could not read it, and only
 * the second case may be told apart from the first by `loadError` being set.
 */
export type AuthSnapshot = { user: SessionUser | null; organization: Organization | null; loadError: string | null }

type AuthState = AuthSnapshot & {
  loading: boolean
  refresh: () => Promise<AuthSnapshot>
  signOut: () => Promise<Error | null>
}
const AuthContext = createContext<AuthState | null>(null)

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<SessionUser | null>(null)
  const [organization, setOrganization] = useState<Organization | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  // The SDK only emits auth state changes for *other* browser tabs, so every
  // mutation made in this tab has to call refresh() by hand. Several of those
  // can overlap (mount + INITIAL_SESSION + post-mutation), so each call claims a
  // ticket and only the newest one is allowed to commit state.
  const ticket = useRef(0)
  // Callers of refresh() need the committed outcome, which is not necessarily the
  // one they computed, so the newest snapshot is kept outside React state.
  const latest = useRef<AuthSnapshot>({ user: null, organization: null, loadError: null })

  /**
   * Two automatic retries, because the usual causes are a token that is a moment past
   * its expiry, a single dropped request, or a cold Neon compute / stale schema cache
   * (PGRST202). Each delay doubles so the compute has time to warm up.
   */
  async function readMembership(userId: string): Promise<MembershipLookup> {
    let failure: unknown = null
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt > 0) await new Promise(resolve => setTimeout(resolve, 200 * Math.pow(2, attempt - 1)))
      try {
        const result = await db.from('memberships').select('organization_id,role,organizations(name,gstin,address,phone,email,state_code,payment_term_days,bank_name,bank_account_number,bank_account_name,bank_ifsc,bank_branch)').eq('user_id', userId).limit(1).maybeSingle()
        if (!result.error) return resolveMembership(result.data, null)
        failure = result.error
        // A lapsed token fails every attempt the same way, so retrying it
        // unchanged only delays the error screen. Rotate the token first;
        // anything else (a cold compute, a dropped request) just waits.
        if (attempt < 2 && isSessionRejected(result.error)) await refreshSessionToken().catch(() => null)
      } catch (cause) {
        failure = cause
        if (attempt < 2 && isSessionRejected(cause)) await refreshSessionToken().catch(() => null)
      }
    }
    return resolveMembership(null, failure)
  }

  // Concurrent refreshes (mount, the auth listener, RequireSession's grace
  // re-read) share one in-flight run instead of racing several forced
  // session fetches and membership queries against each other.
  const inFlight = useRef<Promise<AuthSnapshot> | null>(null)

  function refresh(): Promise<AuthSnapshot> {
    if (inFlight.current) return inFlight.current
    const run = doRefresh().finally(() => { if (inFlight.current === run) inFlight.current = null })
    inFlight.current = run
    return run
  }

  async function doRefresh(): Promise<AuthSnapshot> {
    const claim = ++ticket.current
    const commit = (next: AuthSnapshot) => {
      if (claim !== ticket.current) return
      latest.current = next
      setUser(next.user)
      setOrganization(next.organization)
      setLoadError(next.loadError)
      setLoading(false)
    }
    try {
      // Read the SDK's cached session first so a tab that already holds a fresh
      // session (navigating back within the tab) avoids an extra network round
      // trip. Only force-fetch when the cached token is missing, stale, or the
      // cached read itself failed.
      let session = await db.auth.getSession()
      let token = session.data?.session?.access_token ?? null
      if (!session.error && tokenIsUsable(token)) {
        // cached session is fresh enough; skip the forced network read
      } else {
        session = await db.auth.getSession({ forceFetch: true })
        token = session.data?.session?.access_token ?? null
      }
      if (claim !== ticket.current) return latest.current
      if (session.error) {
        // A failed session read is not proof of sign-out: a cold auth server
        // or a dropped request lands here too. Keep whoever was signed in
        // and surface the failure for the retry screen instead.
        commit({ user: latest.current.user, organization: latest.current.organization, loadError: describeError(session.error, 'Your session could not be read just now. Please try again.') })
        return latest.current
      }
      const identity = session.data?.session?.user
      if (!identity) {
        commit({ user: null, organization: null, loadError: null })
        return latest.current
      }
      const nextUser: SessionUser = { id: identity.id, email: identity.email }
      const lookup = await readMembership(identity.id)
      if (claim !== ticket.current) return latest.current
      // A failed lookup leaves the workspace unknown, so the user stays signed in
      // and the app asks them to retry instead of showing the create-workspace form.
      // The raw reason is kept so the screen can still tell a dead session apart
      // from a dropped connection; it is turned into a readable line on the way out.
      if (lookup.kind === 'failed') {
        commit({ user: nextUser, organization: null, loadError: lookup.message })
        return latest.current
      }
      commit({ user: nextUser, organization: lookup.kind === 'member' ? lookup.organization : null, loadError: null })
      return latest.current
    } catch (cause) {
      // Same rule as above: a thrown transient failure must not sign the
      // user out. Only a clean "no session" answer above may do that.
      commit({ user: latest.current.user, organization: latest.current.organization, loadError: describeError(cause, 'Your session could not be read just now. Please try again.') })
      return latest.current
    }
  }

  async function signOut(): Promise<Error | null> {
    let failure: Error | null = null
    try {
      // signOut is typed as never failing, but the SDK does surface auth errors
      // here, and it may hand back a plain object rather than an Error.
      const result = (await db.auth.signOut()) as { error?: unknown }
      if (result.error) failure = result.error instanceof Error ? result.error : new Error(describeError(result.error, 'Could not sign out.'))
    } catch (cause) {
      failure = cause instanceof Error ? cause : new Error(describeError(cause, 'Could not sign out. Please try again.'))
    }
    // Always re-read the session, otherwise a rejected sign-out leaves the UI stuck.
    // A run started before the sign-out must not be shared with this read.
    inFlight.current = null
    await refresh()
    return failure
  }

  useEffect(() => {
    void refresh()
    const { data: listener } = db.auth.onAuthStateChange(() => { void refresh() })

    // Both of these only refresh the session held by the SDK. They deliberately
    // do not go through refresh(), because nothing about the user or their
    // workspace can have changed while the tab was idle or hidden, and re-reading
    // the membership would put a second query in front of every page load.
    // refreshSessionToken() rotates the token with the auth server, so the next
    // query carries a fresh bearer token instead of the one about to expire.
    const keepAlive = window.setInterval(() => { void refreshSessionToken().catch(() => null) }, SESSION_REFRESH_MS)
    const recheckOnReturn = () => {
      if (document.visibilityState === 'visible') void refreshSessionToken().catch(() => null)
    }
    document.addEventListener('visibilitychange', recheckOnReturn)

    return () => {
      window.clearInterval(keepAlive)
      document.removeEventListener('visibilitychange', recheckOnReturn)
      listener.subscription.unsubscribe()
    }
  }, [])

  return <AuthContext.Provider value={{ user, organization, loading, loadError, refresh, signOut }}>{children}</AuthContext.Provider>
}

export function useAuth() {
  const value = useContext(AuthContext)
  if (!value) throw new Error('AuthProvider is missing')
  return value
}
