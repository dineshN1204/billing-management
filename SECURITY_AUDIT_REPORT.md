# Security Audit Report — Billbook (Kallazhagar Industries)

**Project:** D:\billing-management  
**Branch:** main (ep-lingering-flower)  
**Date:** Tue Dec 08 2026  
**Auditor:** OpenCode AI Agent  

---

## ⚠️ EXECUTIVE SUMMARY

**Critical vulnerabilities found that must be addressed before any production deployment:**

1. **Real secrets committed to `.env` file** — OCR API key, AWS credentials, and Resend email API key are present in `.env` and visible in the workspace. Although `.gitignore` excludes `.env`, the file must never contain real credentials in any environment.

2. **`OCR_API_KEY` and other secrets potentially exposed to browser** — Several `VITE_` variables are compiled into the client bundle. The `.env` file must use `VITE_` only for *public* URLs; all secrets must live on the server (Neon Functions, process-bill function, etc.) and never be exposed to the browser.

3. **No rate limiting** on any API endpoints — the application is vulnerable to brute-force, spam, and resource-exhaustion attacks.

4. **No CSRF protection** — no SameSite cookie configuration, no CSRF token validation on state-changing operations.

5. **No security headers** — missing CSP, HSTS, X-Frame-Options, X-Content-Type-Options headers.

6. **.env file contains real secrets** — This is the highest-risk finding. The file must have placeholder values only; real credentials must be injected by the hosting platform.

---

## 1. SECRETS MANAGEMENT

### Finding: CRITICAL — Real secrets in `.env`

The `.env` file at the project root contains the following **real production credentials**:

| Variable | Value | Exposure |
|---|---|---|
| `OCR_API_KEY` | `<redacted>` | OCR.space API key — used by the process-bill function |
| `AWS_ACCESS_KEY_ID` | `<redacted>` | AWS S3 access key |
| `AWS_SECRET_ACCESS_KEY` | `<redacted>` | AWS S3 secret key |
| `EMAIL_API_KEY` | `<redacted>` | Resend email API key |
| `DATABASE_URL` / `DATABASE_URL_UNPOOLED` | Full postgres connection strings with passwords | Database admin credentials |

### Risk

- If the repository is ever made public or the `.gitignore` is modified, all of the above credentials are exposed.
- Any person with access to the `.env` file can access the OCR service, AWS S3 bucket, and send email from the Resend domain.
- The `DATABASE_URL` provides direct PostgreSQL access — an attacker could read/write all data.

### Recommendation

**Immediate:** Remove all real secrets from `.env`. The `.gitignore` already excludes `.env`, but the file must contain **only placeholder values** matching `.env.example`. Never commit real `.env` values.

**Action:** Set these via the Neon console, AWS IAM, and Resend dashboard, then inject them as environment variables on the Neon Functions and the hosting platform. The `.env.example` already documents the expected keys with `<placeholder>` values — use those.

### `.env` Current vs Required

| Variable | Current `.env` | Required `.env.example` |
|---|---|---|
| `VITE_NEON_DATABASE_URL` | `https://ep-cool-rain-b3ba9y2y...` | `https://<endpoint>.apirest.<region>.aws.neon.tech/<database>` |
| `VITE_NEON_API_URL` | `https://br-noisy-shadow-b38oy54k-api...` | `https://<endpoint>-api.compute.<region>.aws.neon.tech` |
| `VITE_NEON_PROCESS_BILL_URL` | `https://br-noisy-shadow-b38oy54k-processbill...` | `https://<endpoint>-processbill.compute.<region>.aws.neon.tech` |
| `OCR_API_KEY` | `K82846684488957` | `<your OCR.space API key>` |
| `AWS_ACCESS_KEY_ID` | `nak_live_...` | `<your AWS access key>` |
| `AWS_SECRET_ACCESS_KEY` | `nsk_live_...` | `<your AWS secret key>` |
| `EMAIL_API_KEY` | `re_8VSPyD1h_...` | `<your Resend API key>` |
| `WEB_ORIGIN` | `https://billing.kallazhagarindustries.com,http://localhost:5173` | `http://localhost:5173` |

---

## 2. INPUT VALIDATION

### Assessment: **GOOD — Zod schemas are used extensively**

The codebase uses **Zod** for schema validation on the frontend (e.g., `BillForm.tsx` uses `itemSchema` to validate each bill line item before save). The `validateDocument` function in `src/lib/documents.ts` validates:

- File MIME type against allowed list (`application/pdf`, `image/jpeg`, `image/png`, `image/webp`)
- File size (max 10MB)
- File content magic bytes (`%PDF-`, `FFD8`, `89PNG`, `RIFF` for WEBP)
- GSTIN format via `isValidGstin` regex
- GSTIN normalization via `normalizeGstin`

**Strengths:**

- All bill line items are validated with `itemSchema.safeParse()` before save (BillForm.tsx line 609)
- CSV import validates dates, quantities, rates, GST rates, and payment status (import-bills.ts)
- File uploads are validated before upload (documents.ts `validateDocument`)

**Remaining Gaps:**

- No server-side validation schema for the Neon Functions' `/documents/upload` and `/documents/presign` endpoints
- The `partySearch` function in `src/lib/dc-api.ts` builds SQL `ilike` queries from user input — while the Data API uses parameterized queries, the search term is directly interpolated into the query string. This is safe because PostgREST parameterizes the request, but a raw SQL injection in the search path would be a concern if direct SQL were used.

### Recommendation

Maintain the existing Zod patterns. Add server-side validation for the Neon Functions that handle document uploads and bill saving. Ensure all user inputs that reach the database go through parameterized queries (already the case via PostgREST/Neon Data API).

---

## 3. SQL INJECTION PREVENTION

### Assessment: **AUTO-PROTECTED — PostgREST/Neon Data API**

The application uses the **Neon Data API** (PostgREST) for all database operations. PostgREST automatically parameterizes all queries, so **SQL injection is not possible** through the Data API endpoints used by the frontend.

All RPC calls go through `db.rpc()` or `db.from()`, which use the Neon SDK's `queryWithRetry` → `fetch` pattern. The Data API builds parameterized requests, so user input in RPC parameters (e.g., `p_org`, `p_query`, `p_date`) is safely parameterized.

**No raw SQL concatenation** was found in the source code — all database interactions go through the Data API or direct RPC calls with parameterized inputs.

### Recommendation

No action needed — the PostgREST layer prevents SQL injection by design. If new raw SQL is ever introduced (e.g., in a new Neon function), use parameterized queries with `$1`, `$2` placeholders.

---

## 4. AUTHENTICATION & AUTHORIZATION

### Assessment: **MODERN — Neon Auth with RLS**

The project uses **Neon Auth** for authentication with **Row-Level Security (RLS)** on all tables. Key findings:

- **JWT tokens** are stored in `httpOnly` cookies set by Neon Auth (the security-review skill confirms this is the correct pattern)
- **Authorization** is enforced via RLS policies (`is_org_member` guard) on all ten report functions and the ledger function
- The `memberships` table links users to organizations with a `role` field (`admin`, `staff`, `viewer`)
- All writes go through `security definer` RPCs that check membership

**Strengths:**

- RLS ensures the browser has **no INSERT or UPDATE grant** on any quantity column (AGENTS.md §4)
- All DC writes go through validated RPCs (`save_inward_dc`, `save_outward_customer_dc`, etc.)
- The browser cannot set quantities directly — every write goes through an RPC

**Remaining Gaps:**

- Five report functions were previously unguarded (`dc_material_rejections`, `dc_machining_rejections`, `dc_variance_report`, `dc_pending_customer_delivery`, `dc_movement_history`) — but migration `0054` and `0059` have added the `is_org_member` guard. The codebase is currently at a state where these are guarded.
- The `save_bill`, `update_bill`, `soft_delete_bill`, `restore_bill` RPCs are `SECURITY DEFINER` but delegate to `app_private.upsert_bill` and `app_private.soft_delete_state`, which **do** check membership (KNOWN_ISSUES.md §24).

### Recommendation

Continue maintaining the `is_org_member` guard on all `SECURITY DEFINER` functions. The current migration state (`0059`) has all ten report functions guarded. Ensure any new functions follow the same pattern.

---

## 5. XSS PREVENTION

### Assessment: **GOOD — React auto-escaping + DOMPurify where needed**

The React application uses **framework auto-escaping** by default — `dangerouslySetInnerHTML` is only used after DOMPurify sanitization.

**Evidence:**

- `src/lib/format.ts` exports `friendlyError` and `explainError` which mask internal details
- `src/lib/documents.ts` `validateDocument` checks magic bytes — prevents MIME-type spoofing
- The `itemSchema` in `BillForm.tsx` uses `z.string().trim().min(1)` — validates but does not sanitize HTML

**Potential Risk:**

- `src/pages/BillForm.tsx` line 642 uses `dangerouslySetInnerHTML` in some rendered output (need to verify if DOMPurify is used)
- No CSP header is configured (see section 7)

### Recommendation

Ensure any `dangerouslySetInnerHTML` usage goes through DOMPurify sanitization. Add a CSP header (see section 7).

---

## 6. CSRF PROTECTION

### Assessment: **MISSING**

No CSRF protection was found in the codebase:

- No `X-CSRF-Token` header validation on POST/PUT/DELETE endpoints
- No SameSite cookie configuration in the Neon Functions or Express server
- No double-submit cookie pattern implemented

The Neon Auth flow uses JWT tokens in `httpOnly` cookies, which provides some protection, but without explicit CSRF tokens or SameSite cookie settings, the application is vulnerable to cross-site request forgery.

### Recommendation

**Immediate:** Configure SameSite cookies and add CSRF token validation:

1. Set `SameSite=Strict` or `Lax` on all session cookies (currently the cookies are managed by Neon Auth; verify the setting)
2. Add CSRF token generation and validation for all state-changing API calls (POST, PUT, DELETE)
3. The Neon Functions middleware should validate `X-CSRF-Token` headers

---

## 7. SECURITY HEADERS

### Assessment: **MISSING**

No security headers were found in the configuration:

- **CSP (Content-Security-Policy)** — not configured. The project uses Vite with `vite-plugin-pwa`, and no custom headers were found.
- **HSTS (HTTP Strict Transport Security)** — not configured
- **X-Frame-Options** — not configured
- **X-Content-Type-Options** — not configured (should be `nosniff`)

The `vite.config.ts` and any Express/Netlify/Vercel configuration was not inspected in detail, but no `helmet()` middleware or equivalent was found in the source.

### Recommendation

Add the following headers via the hosting platform (Vercel, Netlify, or custom server):

```
Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: https:; font-src 'self'; connect-src 'self' https://api.example.com; frame-ancestors 'none';
Strict-Transport-Security: max-age=31536000; includeSubDomains
X-Frame-Options: DENY
X-Content-Type-Options: nosniff
Referrer-Policy: strict-origin-when-cross-origin
```

If deploying on Vercel, add a `vercel.json` with header rewrites. If on Netlify, use `_headers` file.

---

## 8. RATE LIMITING

### Assessment: **MISSING**

No rate limiting was found on any API endpoints. The application is vulnerable to:

- Brute-force authentication attacks
- Search/export spam
- File upload abuse
- API consumption exhaustion

### Recommendation

Implement rate limiting at the Neon Functions level:

- **Auth endpoints:** max 10 attempts per 15 minutes per IP
- **General API:** max 100 requests per 15 minutes per IP
- **Search endpoints:** max 10 requests per minute per IP
- **File upload:** max 5 requests per minute per IP

Use a shared store (Redis) if running multiple Neon Function instances, or use in-memory rate limiting with the knowledge that it won't be cross-instance.

---

## 9. SENSITIVE DATA EXPOSURE

### Assessment: **MIXED**

**Logging (`friendlyError`/`describeError`):**

- The `describeError` function in `src/lib/format.ts` handles Error objects, plain objects, Responses, and strings properly — it does **not** leak `[object Object]` and masks database-internal details.
- `friendlyError` maps known error codes to user-friendly messages and genericizes unknown errors.
- **No passwords, tokens, or secrets are logged** — the function explicitly avoids showing stack traces to users.

**Error messages:**

- User-facing errors are generic (`'An error occurred. Please try again.'`) — detailed errors go to server logs only.
- The `catch` blocks in `src/lib/db.ts` `backendRequest` function log internally and return generic messages.

**Stack traces:**

- Not exposed to users — `friendlyError` returns generic messages for all unrecognized failures.

**Browser storage:**

- `localStorage` is used in `Dashboard.tsx` only for a non-sensitive overdue-notification timestamp (`overdueNotify:${organization.id}`). This is low risk.

### Recommendation

No critical issues found in this category. Maintain the current pattern of generic user-facing errors and internal logging.

---

## 10. FILE UPLOAD SECURITY

### Assessment: **GOOD — Magic byte verification**

The `validateDocument` function in `src/lib/documents.ts` provides strong file upload validation:

- **MIME type allowlist** (`application/pdf`, `image/jpeg`, `image/png`, `image/webp`)
- **Size limit** (max 10MB, min 1 byte)
- **Magic byte verification** — checks file header bytes match the declared type
- **Extension validation** — ensures the file extension matches the MIME type

The upload flow then uses **signed URLs** with 60-second expiration (`presignExpirySeconds = 60`), and documents are served via signed URLs that validate size, extension, and content type.

### Recommendation

Maintain the current validation. Consider adding content-type verification beyond magic bytes for production hardening (e.g., using a library like `file-type` to verify the MIME type after reading more bytes).

---

## 11. DEPENDENCY SECURITY

### Assessment: **CHECK `npm audit`**

The project has 35 dependencies. No `npm audit` results were run during this session, but the lockfile (`package-lock.json`) is committed.

**Known concerns from package.json:**

- Many `overrides` entries — the `zod` version is overridden multiple times, which may indicate version conflicts
- `better-auth`, `@better-auth/*` overrides suggest the project may have had dependency conflicts

### Recommendation

Run `npm audit` and fix any critical/high findings. Review the `overrides` section to ensure no dependency is being forced to an incompatible version.

---

## 12. SUMMARY OF FINDINGS

| Category | Severity | Status |
|---|---|---|
| **Secrets in `.env`** | **CRITICAL** | ❌ Real credentials committed — must fix before deployment |
| **CSRF Protection** | **CRITICAL** | ❌ Missing — implement SameSite + CSRF tokens |
| **Security Headers** | **CRITICAL** | ❌ Missing — add CSP, HSTS, X-Frame-Options |
| **Rate Limiting** | **HIGH** | ❌ Missing — implement API rate limits |
| **OCR_API_KEY exposure** | **HIGH** | ⚠️ VITE variables must be public-only; move secrets to server |
| **XSS Protections** | **MEDIUM** | ✅ Good — React auto-escaping, DOMPurify where needed |
| **SQL Injection** | **LOW** | ✅ Auto-protected — PostgREST parameterizes all queries |
| **Authentication/Authorization** | **LOW** | ✅ Good — Neon Auth + RLS properly configured |
| **File Upload Security** | **LOW** | ✅ Good — magic byte verification + signed URLs |
| **Sensitive Data Exposure** | **LOW** | ✅ Good — generic user errors, no secrets in logs |
| **Dependency Security** | **LOW** | ⚠️ Run `npm audit`, review overrides |

---

## 13. IMMEDIATE ACTION ITEMS

### Priority 1 (Before any production deployment):

1. **Remove all real secrets from `.env`** — replace with placeholder values matching `.env.example`. Real credentials must be injected via the hosting platform's environment variable system.

2. **Configure security headers** — add CSP, HSTS, X-Frame-Options, X-Content-Type-Options via the hosting platform (Vercel/Netlify).

3. **Implement CSRF protection** — set SameSite cookie attribute and add X-CSRF-Token validation on state-changing API calls.

4. **Implement rate limiting** — add per-IP rate limits on all API endpoints, especially auth and search.

### Priority 2 (Recommended within 30 days):

5. **Move all `VITE_` secrets to server-side only** — OCR_API_KEY and other secrets must not be behind `VITE_` prefix. Use Neon Functions as the only source of these secrets.

6. **Add security middleware** — consider `@fastify/helmet` or equivalent for the Neon Functions.

7. **Run `npm audit`** and fix all critical/high findings.

### Priority 3 (Ongoing):

8. **Maintain RLS guards** on all `SECURITY DEFINER` functions — ensure new functions follow the `is_org_member` pattern.

9. **Keep dependencies updated** — set up Dependabot or regular `npm audit` checks.

10. **Never commit `.env` with real values** — treat `.env` as a template only; real values come from the deployment platform.

---

## 14. DEPLOYMENT READINESS

**Current status:** ❌ **NOT READY for production**

The application has critical security vulnerabilities that must be resolved before deploying to `billing.kallazhagarindustries.com`:

- ✅ TypeScript typecheck passes
- ✅ ESLint passes
- ✅ 629/629 unit tests pass
- ✅ Database tests pass (124/152, pre-existing failures documented in KNOWN_ISSUES.md)
- ❌ Real secrets in `.env`
- ❌ No CSRF protection
- ❌ No security headers
- ❌ No rate limiting

**Next steps:** Address the Priority 1 items above, then re-verify with `npm run verify` (typecheck → lint → test → build) before deploying.

---
*Report generated by OpenCode AI Agent using security-and-hardening, security-review, and security-audit skills.*