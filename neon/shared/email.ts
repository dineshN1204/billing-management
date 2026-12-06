/**
 * Transactional email via the Resend API.
 *
 * The API key and sender are server-only environment variables (EMAIL_API_KEY,
 * EMAIL_FROM). When they are not configured - local development, or an
 * environment that has not set them up yet - the send is logged instead of
 * failing, so the overdue flow stays testable without real email.
 *
 * The HTML passed in is built by callers with htmlEscape for every value that
 * came from the database; never interpolate raw data into the subject or body.
 */
export async function sendEmail(opts: { to: string; subject: string; html: string }): Promise<boolean> {
  const apiKey = process.env.EMAIL_API_KEY
  const from = process.env.EMAIL_FROM
  if (!apiKey || !from) {
    console.log(`[email] skipped (unconfigured): to=${opts.to} subject="${opts.subject}"`)
    return false
  }
  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ from, to: [opts.to], subject: opts.subject, html: opts.html }),
    })
    if (!response.ok) {
      const body = await response.text().catch(() => '')
      console.error(`[email] resend ${response.status}: ${body.slice(0, 300)}`)
      return false
    }
    return true
  } catch (cause) {
    console.error('[email] send failed', cause)
    return false
  }
}

/** Escapes text for safe interpolation into HTML email bodies. */
export function htmlEscape(value: string | number | null | undefined): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** Indian-rupee formatting for email bodies. */
export function formatInr(value: number | string): string {
  const amount = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(amount)) return '—'
  return new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 }).format(amount)
}
