import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { attachDatabasePool } from '@neon/functions'
import { Hono } from 'hono'
import { Pool } from 'pg'
import {
  HttpError,
  UUID,
  assertOrganizationPath,
  assertCsrfToken,
  assertRateLimit,
  corsHeaders,
  generateCsrfToken,
  organizationFromObjectPath,
  requireMembership,
  verifyToken,
} from '../shared/auth'
import { formatInr, htmlEscape, sendEmail } from '../shared/email'

const BUCKET = 'bill-attachments'
const MAX_BYTES = 10 * 1024 * 1024
const MULTIPART_SLACK = MAX_BYTES + 64 * 1024
const PRESIGN_EXPIRES_IN = 60

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 5 })
attachDatabasePool(pool)

const accessKeyId = process.env.AWS_ACCESS_KEY_ID
const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY

const s3 = new S3Client({
  region: process.env.AWS_REGION,
  endpoint: process.env.AWS_ENDPOINT_URL_S3,
  forcePathStyle: true,
  ...(accessKeyId && secretAccessKey ? { credentials: { accessKeyId, secretAccessKey } } : {}),
})

interface MagicBytes {
  extensions: readonly string[]
  matches: (bytes: Uint8Array, ascii: string) => boolean
}

const ALLOWED_CONTENT_TYPES: Readonly<Record<string, MagicBytes>> = {
  'application/pdf': {
    extensions: ['pdf'],
    matches: (_bytes, ascii) => ascii.startsWith('%PDF-'),
  },
  'image/jpeg': {
    extensions: ['jpg', 'jpeg'],
    matches: bytes => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
  },
  'image/png': {
    extensions: ['png'],
    matches: (bytes, ascii) => bytes[0] === 0x89 && ascii.slice(1, 4) === 'PNG',
  },
  'image/webp': {
    extensions: ['webp'],
    matches: (_bytes, ascii) => ascii.slice(0, 4) === 'RIFF' && ascii.slice(8, 12) === 'WEBP',
  },
}

function assertSupportedDocument(contentType: string, fileName: string, bytes: Uint8Array): void {
  const declared = contentType.split(';')[0]?.trim().toLowerCase() ?? ''
  const allowed = ALLOWED_CONTENT_TYPES[declared]
  if (!allowed) throw new HttpError(400, 'Only PDF, JPG, PNG and WEBP documents are accepted.')
  const extension = fileName.split('.').pop()?.toLowerCase() ?? ''
  if (!allowed.extensions.includes(extension)) {
    throw new HttpError(400, `The file extension does not match its declared type (${declared}).`)
  }
  const header = bytes.slice(0, 12)
  const ascii = String.fromCharCode(...header)
  if (!allowed.matches(header, ascii)) throw new HttpError(400, 'The file contents do not match its declared type.')
}

function assertSize(size: number): void {
  if (size === 0) throw new HttpError(400, 'Files must be between 1 byte and 10 MB.')
  if (size > MAX_BYTES) throw new HttpError(400, 'Files must be between 1 byte and 10 MB.')
}

const app = new Hono()

app.use('*', async (c, next) => {
  const headers = corsHeaders(c.req.header('Origin'))
  for (const [name, value] of Object.entries(headers)) c.header(name, value)
  if (c.req.method === 'OPTIONS') return c.body(null, 204)
  await next()
})

app.onError((cause, c) => {
  const status = cause instanceof HttpError ? cause.status : 500
  const message = cause instanceof HttpError ? cause.message : 'Something went wrong on the server.'
  return c.json({ error: message }, status as 400)
})

app.get('/health', c => {
  assertRateLimit(c, 'general')
  return c.json({ ok: true })
})

app.get('/csrf-token', async c => {
  assertRateLimit(c, 'csrf')
  const userId = await verifyToken(c.req.raw)
  const token = generateCsrfToken(userId)
  return c.json({ csrf_token: token })
})

app.post('/documents/upload', async c => {
  assertRateLimit(c, 'upload')
  const userId = await verifyToken(c.req.raw)
  assertCsrfToken(userId, c.req.header('x-csrf-token'))
  const organizationId = c.req.query('organizationId') ?? ''
  if (!UUID.test(organizationId)) throw new HttpError(400, 'Invalid organization ID.')
  const objectPath = c.req.query('path') ?? ''
  assertOrganizationPath(objectPath, organizationId)
  await requireMembership(pool, organizationId, userId, { write: true })

  const contentType = c.req.header('Content-Type') ?? ''
  const isMultipart = contentType.toLowerCase().startsWith('multipart/form-data')
  const declaredLength = Number(c.req.header('Content-Length') ?? '')
  if (Number.isFinite(declaredLength) && declaredLength > (isMultipart ? MULTIPART_SLACK : MAX_BYTES)) {
    throw new HttpError(400, 'Files must be between 1 byte and 10 MB.')
  }

  let bytes: Uint8Array
  let declaredType: string
  let fileName: string

  if (isMultipart) {
    const file = (await c.req.parseBody())['file']
    if (!(file instanceof File)) throw new HttpError(400, 'Attach the document as a "file" part.')
    bytes = new Uint8Array(await file.arrayBuffer())
    declaredType = file.type
    fileName = file.name
  } else {
    bytes = new Uint8Array(await c.req.arrayBuffer())
    declaredType = contentType.split(';')[0]?.trim() ?? ''
    fileName = objectPath.split('/').pop() ?? ''
  }

  assertSize(bytes.byteLength)
  assertSupportedDocument(declaredType, fileName, bytes)
  const resolvedType = declaredType.split(';')[0]?.trim().toLowerCase() ?? ''

  await s3.send(
    new PutObjectCommand({
      Bucket: BUCKET,
      Key: objectPath,
      Body: bytes,
      ContentType: resolvedType,
      ContentLength: bytes.byteLength,
    }),
  )

  await pool.query(
    `insert into public.storage_objects (organization_id, object_path, content_type, size_bytes)
     values ($1::uuid, $2, $3, $4)
     on conflict (organization_id, object_path)
     do update set content_type = excluded.content_type, size_bytes = excluded.size_bytes`,
    [organizationId, objectPath, resolvedType, bytes.byteLength],
  )

  return c.json(
    { object_path: objectPath, content_type: resolvedType, size_bytes: bytes.byteLength },
    201,
  )
})

app.post('/documents/presign', async c => {
  assertRateLimit(c, 'presign')
  const userId = await verifyToken(c.req.raw)
  assertCsrfToken(userId, c.req.header('x-csrf-token'))
  const body = (await c.req.json().catch(() => null)) as { objectPath?: unknown } | null
  const objectPath = typeof body?.objectPath === 'string' ? body.objectPath : ''
  if (!objectPath) throw new HttpError(400, 'objectPath is required.')

  const organizationId = organizationFromObjectPath(objectPath)
  assertOrganizationPath(objectPath, organizationId)
  await requireMembership(pool, organizationId, userId, { write: false })

  const { rows } = await pool.query<{ object_path: string }>(
    'select object_path from public.storage_objects where organization_id = $1::uuid and object_path = $2',
    [organizationId, objectPath],
  )
  if (!rows[0]) throw new HttpError(404, 'Document not found.')

  const url = await getSignedUrl(s3, new GetObjectCommand({ Bucket: BUCKET, Key: objectPath }), {
    expiresIn: PRESIGN_EXPIRES_IN,
  })

  return c.json({ url, expires_in: PRESIGN_EXPIRES_IN })
})

app.get('/documents/download/:encodedPath', async c => {
  assertRateLimit(c, 'general')
  const userId = await verifyToken(c.req.raw)
  const objectPath = c.req.param('encodedPath')
  if (!objectPath) throw new HttpError(400, 'Invalid object path.')

  const organizationId = organizationFromObjectPath(objectPath)
  assertOrganizationPath(objectPath, organizationId)
  await requireMembership(pool, organizationId, userId, { write: false })

  const { rows } = await pool.query<{ content_type: string | null; size_bytes: string | null }>(
    'select content_type, size_bytes from public.storage_objects where organization_id = $1::uuid and object_path = $2',
    [organizationId, objectPath],
  )
  const record = rows[0]
  if (!record) throw new HttpError(404, 'Document not found.')

  const object = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: objectPath }))
  const body = await object.Body?.transformToWebStream()
  if (!body) throw new HttpError(404, 'Document not found.')

  const headers: Record<string, string> = {
    'Content-Type': record.content_type ?? 'application/octet-stream',
    'Cache-Control': 'private, no-store',
    'Content-Disposition': `inline; filename="${(objectPath.split('/').pop() ?? 'document').replace(/["\\]/g, '')}"`,
  }
  if (record.size_bytes !== null) headers['Content-Length'] = record.size_bytes

  return new Response(body, { status: 200, headers })
})

/**
 * One email per bill the first time it crosses its payment deadline.
 *
 * The browser calls this lazily when the dashboard loads (at most once a day
 * per organization). The dedicated log (app_private.due_email_log) makes the
 * actual sending independent of how often the endpoint is hit: a bill is only
 * emailed once, and a bill that failed to send stays unlogged so the next call
 * retries it.
 */
app.post('/overdue/notify', async c => {
  assertRateLimit(c, 'overdue')
  const userId = await verifyToken(c.req.raw)
  assertCsrfToken(userId, c.req.header('x-csrf-token'))
  const body = (await c.req.json().catch(() => null)) as { organizationId?: unknown } | null
  const organizationId = typeof body?.organizationId === 'string' ? body.organizationId : ''
  if (!UUID.test(organizationId)) throw new HttpError(400, 'Invalid organization ID.')
  await requireMembership(pool, organizationId, userId, { write: false })

  const adminResult = await pool.query<{ email: string }>(
    `select u.email
       from public.memberships m
       join neon_auth.user u on u.id = m.user_id
      where m.organization_id = $1::uuid
        and m.role = 'admin'
        and u.email is not null
        and btrim(u.email) <> ''
     group by u.email`,
    [organizationId],
  )
  const admins = adminResult.rows.map(row => row.email)
  if (admins.length === 0) return c.json({ sent: 0, skipped: 0, recipients: 0 })

  // Same overdue predicate as public.overdue_bills (the browser's RPC), but
  // written inline: the RPC guards on auth.uid(), which is NULL on a direct
  // database-pool connection, so it cannot be reused here. Each bill uses its
  // customer's payment term when one is set, else the organization default.
  const due = await pool.query<{
    bill_id: string
    bill_number: string
    customer_name: string
    deadline: string
    days_overdue: number
    remaining_amount: string
  }>(
    `select b.id as bill_id, b.bill_number, b.customer_name,
            (b.bill_date + coalesce(c.payment_term_days, o.payment_term_days))::date as deadline,
            (current_date - (b.bill_date + coalesce(c.payment_term_days, o.payment_term_days))::date)::integer as days_overdue,
            b.remaining_amount
       from public.bills b
       join public.organizations o on o.id = b.organization_id
       left join public.customers c on c.id = b.customer_id
      where b.organization_id = $1::uuid
        and b.deleted_at is null
        and b.payment_status <> 'paid'
        and b.remaining_amount > 0
        and (b.bill_date + coalesce(c.payment_term_days, o.payment_term_days)) < current_date
        and not exists (
          select 1 from app_private.due_email_log l
          where l.organization_id = $1::uuid and l.bill_id = b.id
        )
      order by (b.bill_date + coalesce(c.payment_term_days, o.payment_term_days)) asc
      limit 50`,
    [organizationId],
  )

  let sent = 0
  let skipped = 0
  for (const bill of due.rows) {
    let allDelivered = true
    for (const to of admins) {
      const ok = await sendEmail({
        to,
        subject: `Payment deadline crossed: ${bill.bill_number}`,
        html: `
          <div style="font-family:Arial,Helvetica,sans-serif;max-width:520px;margin:0 auto;color:#1f2937">
            <h2 style="margin:0 0 4px">Payment deadline crossed</h2>
            <p style="margin:0 0 16px;color:#6b7280">This bill is now past its payment deadline.</p>
            <table style="border-collapse:collapse;width:100%;font-size:14px">
              <tr><td style="padding:6px 0;color:#6b7280">Bill number</td><td style="padding:6px 0;font-weight:600">${htmlEscape(bill.bill_number)}</td></tr>
              <tr><td style="padding:6px 0;color:#6b7280">Customer</td><td style="padding:6px 0;font-weight:600">${htmlEscape(bill.customer_name)}</td></tr>
              <tr><td style="padding:6px 0;color:#6b7280">Deadline</td><td style="padding:6px 0;font-weight:600">${htmlEscape(bill.deadline)}</td></tr>
              <tr><td style="padding:6px 0;color:#6b7280">Days overdue</td><td style="padding:6px 0;font-weight:600">${htmlEscape(bill.days_overdue)}</td></tr>
              <tr><td style="padding:6px 0;color:#6b7280">Amount outstanding</td><td style="padding:6px 0;font-weight:600">${htmlEscape(formatInr(bill.remaining_amount))}</td></tr>
            </table>
            <p style="margin:20px 0 0;font-size:13px;color:#9ca3af">Open the Outstanding report in billbook to follow up on this payment.</p>
          </div>
        `,
      })
      if (!ok) allDelivered = false
    }
    if (allDelivered) {
      await pool.query(
        `insert into app_private.due_email_log (organization_id, bill_id)
         values ($1::uuid, $2::uuid)
         on conflict do nothing`,
        [organizationId, bill.bill_id],
      )
      sent += 1
    } else {
      skipped += 1
    }
  }

  return c.json({ sent, skipped, recipients: admins.length })
})

app.notFound(c => c.json({ error: 'Not found.' }, 404))

export default app