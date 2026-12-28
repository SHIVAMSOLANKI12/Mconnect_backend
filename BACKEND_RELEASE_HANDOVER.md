# MConnect Backend — Release Handover & Deployment Guide (Phase 6.0)

> **Status:** Code complete & verified through **Phase 5.6** (isolated `16/16` files, `138/138` tests; live Atlas `mconnect` `19/19` checks).  
> **Runtime:** Node.js `>=20.19.0` (verified on `v24.18.0`), Express `4.x`, Mongoose `9.13.7` (`mongodb@7.9.1`), Zod `4.6.7`, Vitest `4.1.12`.  
> **Authentication Provider:** **Gmail SMTP (STARTTLS, port 587) Email OTP** via Nodemailer. Twilio SMS OTP has been removed.  
> **Notification Worker:** **DISABLED by default (`NOTIFICATION_WORKER_ENABLED=false`)** — persistent activation requires separate approval and prerequisites below.

---

## 1. Consolidated API Handover Reference (`/api/v1`)

All responses use standard JSON envelopes:
- Success: `{ "success": true, "message": "...", "data": { ... } }`
- Error: `{ "success": false, "message": "...", "code": "ERROR_CODE", "requestId": "..." }` (plus optional `details` on validation errors)

### 1.1 Authentication (`/api/v1/auth`)
- `POST /api/v1/auth/send-otp` — Public (IP + email rate-limited, 60s cooldown, atomic per-email reservation). Body: `{ "email": "user@example.com", "purpose": "registration" | "login" }`. Returns generic `200` to prevent account enumeration.
- `POST /api/v1/auth/verify-otp` — Public (IP + email rate-limited). Body: `{ "email": "...", "code": "123456", "purpose": "registration" | "login", "mobile": "98XXXXXXXX" }` (`mobile` optional, registration only, stored **unverified** with `mobileVerifiedAt: null`). Issues short-lived HS256 JWT `accessToken` (`15m`) and sets HttpOnly `mconnect_refresh_token` cookie scoped to `/api/v1/auth`.
- `POST /api/v1/auth/refresh` — Refresh cookie + trusted-`Origin` check + session rate limiter. Atomically rotates refresh token and issues new `accessToken`. Reuse of a rotated/revoked token revokes the entire family (`401 REFRESH_TOKEN_REUSED`). Blocked accounts return `403 ACCOUNT_BLOCKED` and clear the cookie.
- `GET /api/v1/auth/me` — Bearer JWT. Reloads authoritative DB user state (`403 ACCOUNT_BLOCKED` if blocked, `401 INVALID_SESSION` if deleted).
- `POST /api/v1/auth/logout` — Refresh cookie + trusted-`Origin` check + session rate limiter. Revokes refresh token and clears cookie.

**React Native cookie & CSRF notes:**
- Store `accessToken` securely in memory/secure storage; send `Authorization: Bearer <accessToken>`.
- Send cookies with `credentials: "include"` (or native cookie jar) for `/auth/refresh` and `/auth/logout`.
- Requests carrying an untrusted `Origin` header are rejected (`403 CORS_ORIGIN_DENIED` / `CSRF_ORIGIN_DENIED`). Requests with no `Origin` header (native mobile) are permitted; note this means absent `Origin` does not prove a trusted client.

### 1.2 Members (`/api/v1/members`)
- `GET /api/v1/members` — Public directory (approved + active + email-verified only; regex-escaped `search`, exact `gotra`, `kshetra`, `businessCategory`, `sortBy`, `sortOrder`, `page`, `limit <= 50`). Never exposes `email`, `userId`, `homeAddress`, `homeMapUrl`, or unverified `mobile`.
- `GET /api/v1/members/:id` — Public member card (`404` for unapproved, blocked, unverified, or missing).
- `GET /api/v1/members/me` — Bearer JWT + verified email. Returns authenticated owner's profile including private fields and `approvalStatus` / `rejectionReason`.
- `POST /api/v1/members/profile` — Bearer JWT + verified email + write limiter. Creates profile (`approvalStatus: "pending"`). Rejects `visibility.showHomeAddress: true` and mass-assignment keys.
- `PATCH /api/v1/members/profile` — Bearer JWT + verified email + write limiter. Partial update on own profile only.
- `POST /api/v1/members/profile/resubmit` — Bearer JWT + verified email + write limiter. Transitions `rejected → pending`, clearing `rejectionReason`.

### 1.3 Businesses (`/api/v1/businesses`)
- `GET /api/v1/businesses` — Public directory enforcing **all 9 public eligibility rules** (business approved, active, non-archived; owner active, email-verified; matching member approved). Conditional visibility for `address`, `businessPhone`, `whatsappNumber`.
- `GET /api/v1/businesses/:id` — Public detail (`404` if missing or ineligible).
- `POST /api/v1/businesses` — Bearer JWT + verified email + write limiter. Forces `approvalStatus: "pending"`; concurrency-safe max **10** active businesses per member (`409 BUSINESS_LIMIT_REACHED`).
- `GET /api/v1/businesses/mine` — Owner list (`includeArchived`, `page`, `limit <= 50`, `sortBy`, `sortOrder`).
- `GET /api/v1/businesses/mine/:id` — Owner detail (cross-owner returns generic `404`).
- `PATCH /api/v1/businesses/mine/:id` — Owner update. Changing any major field (`name`, `category`, `address`, `products`, `website`, `mapUrl`) on an `approved` business resets `approvalStatus → pending`; semantic no-ops preserve approval.
- `DELETE /api/v1/businesses/mine/:id` — Owner soft-archive (`isActive: false`, releases active-business slot, idempotent).
- `POST /api/v1/businesses/mine/:id/resubmit` — Transitions `rejected → pending`.

### 1.4 Business QR Lifecycle
All QR endpoints return `Cache-Control: no-store` (including pre-controller errors) and never leak raw `qrCodeValue` in logs or ordinary business APIs.
- `GET /api/v1/businesses/mine/:id/qr` — Owner read-only QR status (`hasQr`, `qrPayload: "<QR_PUBLIC_BASE_URL>/b/<token>"` or `null`, `isScannable`). Render the QR image locally in React Native from `qrPayload`.
- `POST /api/v1/businesses/mine/:id/qr` — Owner explicit generate (empty body `{}`, requires 9-rule eligibility; idempotent: `201` created / `200` existing). Uses 192-bit CSPRNG 32-char base64url opaque token.
- `POST /api/v1/businesses/mine/:id/qr/regenerate` — Owner explicit rotate (non-idempotent; immediately invalidates old token; token-bound retry).
- `DELETE /api/v1/admin/businesses/:id/qr` — Admin revoke (`$unset`, idempotent, fail-closed `AuditLog`).
- `GET /api/v1/businesses/qr/:token` — Public strictly read-only resolver enforcing all 9 eligibility rules. Returns generic `404` for malformed, unknown, revoked, replaced, or ineligible tokens.

### 1.5 Explicit QR Scan Tracking (`POST /api/v1/businesses/qr/:token/scan`)
- Body (`.strict()`): `{ "clientEventId": "<uuid-v4>", "source": "mobile_app" | "web_fallback" | "unknown", "anonVisitorKey": "<optional-uuid-v4>" }`
- Optional Bearer JWT: absent continues anonymously; **supplied invalid/expired/blocked JWT rejects (`401`/`403`)** and never downgrades to anonymous.
- Responses: `202 Accepted` (`{ accepted: true, counted: true, isNew: true }`) or `200 OK` (idempotent retry or rolling 60-min dedupe suppression: `{ accepted: true, counted: false, isNew: false }`).
- **Semantics & privacy:** Tracks *qualified QR visits* (not proof of physical camera scans or unique human beings). Stores no raw IP, userId, anonVisitorKey, or QR token. `clientEventId` must be generated once per logical scan event and reused on network retries.

### 1.6 Owner Analytics & Scan History
- `GET /api/v1/businesses/mine/:id/analytics` — Read-only (`preset=today|7d|30d` or `from`/`to` YYYY-MM-DD, IST `Asia/Kolkata`, max 90d, 365d logical retention). Returns `summary` (`qualifiedVisits`, `todayQualifiedVisits` independent of range, `averageDailyQualifiedVisits`, `averageDailyApproximateUniqueVisitors`), zero-filled retained `dailyTrend`, `sourceBreakdown`, and `retention` (`retainedDayCount`, `partiallyRetained`, `effectiveFrom`).
- `GET /api/v1/businesses/mine/:id/scans` — Paginated `counted: true` history (`id`, `occurredAt`, `source` only; `page <= 100`, `limit <= 50`, optional `source` filter).

### 1.7 Business Notification Preferences
- `GET /api/v1/businesses/mine/:id/notifications` — Read-only defaults (`qrScanAlertsEnabled: false`, `qrScanAlertFrequency: "cooldown"`, `cooldownMinutes: 60`).
- `PATCH /api/v1/businesses/mine/:id/notifications` — `.strict()`: allows `qrScanAlertsEnabled`, `qrScanAlertFrequency` (`cooldown` | `daily_digest`), `cooldownMinutes` (`15..1440`). Opt-in never sends historical pre-opt-in backlog. Changing preferences never triggers business reapproval.
- **Note:** Late daily-digest events follow **Option A** (intentionally excluded as `skipped` once digest sent/dead or >2 days old). Persistent worker remains disabled by default.

### 1.8 Super Admin (`/api/v1/admin` — `directory_admin` + verified email)
- **Dashboard & Members:** `GET /dashboard/stats`, `GET /members`, `GET /members/:id`, `PATCH /members/:id/approval`, `PATCH /members/:id/account-status`, `PATCH /members/:id` (no `mobile`/`role`/`homeAddress`), `GET /audit-logs` (append-only, read-only).
- **Businesses & QR:** `GET /businesses`, `GET /businesses/:id`, `PATCH /businesses/:id/approval`, `PATCH /businesses/:id/account-status` (`active`/`archived`), `PATCH /businesses/:id`, `DELETE /businesses/:id/qr`, `GET /businesses/:id/audit-logs`.
- **QR Analytics & Notification Monitoring (read-only, `no-store`):**
  - `GET /api/v1/admin/analytics/qr/overview` (no platform-wide unique visitor count; `isMissing: true` for deleted businesses)
  - `GET /api/v1/admin/analytics/qr/businesses` (global ranking including zero-visit & archived; `qrState=all|scannable|not_scannable|no_qr`)
  - `GET /api/v1/admin/analytics/qr/notifications` (90d terminal job outcomes where `sent` = SMTP acceptance; UTC hourly / IST daily quotas; `worker.runtimeHealth: "unknown"`)

---

## 2. Production Environment Configuration Checklist

*Exact variable names from [env.js](file:///F:/mconnect/backend/src/config/env.js) — never commit real values.*

| Variable | Req (Prod) | Safe Example / Recommended Prod Setting | Startup Validation / Notes |
| --- | --- | --- | --- |
| `NODE_ENV` | Yes | `production` | Enables strict prod checks, `autoIndex: false` |
| `PORT` | No | `5000` (or platform-assigned) | Integer `1..65535` |
| `API_PREFIX` | No | `/api/v1` | Normalized with leading slash |
| `MONGODB_URI` | Yes | `mongodb+srv://<user>:<pass>@<cluster>/<db>` | Required in prod; must start with `mongodb://` or `mongodb+srv://` |
| `MONGODB_DB_NAME` | No | `mconnect` | Target DB name |
| `JWT_ACCESS_SECRET` | Yes | `<48+ random bytes>` | Min 32 chars, distinct from refresh/OTP/scan |
| `JWT_REFRESH_SECRET` | Yes | `<48+ random bytes>` | Min 32 chars, distinct from access/OTP/scan |
| `OTP_HASH_SECRET` | Yes | `<48+ random bytes>` | **Dedicated secret required in prod** (no fallback to refresh secret) |
| `QR_SCAN_HMAC_SECRET` | Yes | `<48+ random bytes>` | Dedicated secret required in prod; rotating changes visitor hashes |
| `JWT_ACCESS_EXPIRES_IN` / `JWT_REFRESH_EXPIRES_IN` | No | `15m` / `30d` | Valid duration strings |
| `JWT_ISSUER` / `JWT_AUDIENCE` | No | `mconnect-api` / `mconnect-client` | Strict verification on every JWT |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` | Yes | `smtp.gmail.com` / `587` / `false` | STARTTLS enforced when `SMTP_SECURE=false` |
| `SMTP_USER` / `SMTP_PASS` / `SMTP_FROM_EMAIL` | Yes | App password / verified sender | Never log or expose |
| `CORS_ORIGINS` | Yes | `https://app.yourdomain.com` | Comma-separated; **`*` rejected when `CORS_CREDENTIALS=true`** |
| `CORS_CREDENTIALS` | No | `true` | Required for refresh cookies |
| `COOKIE_SECURE` | Yes | `true` | Mandatory over HTTPS and when `COOKIE_SAME_SITE=none` |
| `COOKIE_SAME_SITE` | No | `lax` (preferred) | Use `none` only for cross-site HTTPS web clients; document CSRF caveat |
| `TRUST_PROXY` | No | Set per hosting topology | Enable (`true`) **only** behind a trusted reverse proxy so `req.ip` is accurate; leave `false` if directly exposed |
| `QR_PUBLIC_BASE_URL` | Yes | `https://mconnect.yourdomain.com` | Absolute HTTPS URL; no query/fragment/credentials |
| `SWAGGER_ENABLED` | No | `false` (or protect behind auth/VPN) | Recommended disabled publicly in prod |
| `RATE_LIMIT_WINDOW_MS` / `RATE_LIMIT_MAX` | No | `900000` / `100` | In-memory (single instance only) |
| `OTP_RATE_LIMIT_MAX_IP` / `OTP_RATE_LIMIT_MAX_EMAIL` | No | `10` / `5` | Per 15m window |
| `AUTH_SESSION_RATE_LIMIT_MAX` | No | `60` | `/auth/refresh` & `/auth/logout` |
| `QR_SCAN_RATE_LIMIT_MAX_IP` / `QR_SCAN_RATE_LIMIT_MAX_BUSINESS` | No | `20` / `60` | Per 60s window |
| `ANALYTICS_TIMEZONE` | No | `Asia/Kolkata` | Valid IANA timezone |
| `NOTIFICATION_WORKER_ENABLED` | No | **`false`** | Keep disabled until worker activation prerequisites pass |
| `NOTIFICATION_MAX_EMAILS_PER_HOUR` / `DAY` | No | `20` / `100` | App-level SMTP budget only |

---

## 3. Production Deployment Prerequisites
- **Node.js:** `>=20.19.0` (tested on `v24.18.0`); install via `npm ci --omit=dev` (or `npm ci` when running tests).
- **Start command:** `npm start` (`node src/server.js`); HTTP timeouts set (`keepAliveTimeout=65s`, `headersTimeout=66s`, `requestTimeout=30s`) with `SIGINT`/`SIGTERM` graceful shutdown.
- **Health endpoint:** `GET /api/v1/health` (omits raw `database.error` in production while reporting `status: "degraded"`).
- **HTTPS & Reverse Proxy:** Enforce TLS; redact `/b/<token>` and `/api/v1/businesses/qr/<token>` in proxy access logs.
- **MongoDB Atlas:** Least-privilege DB user (`readWrite` on `mconnect`), restricted IP allowlist, continuous backups, `autoIndex: false` in production; verify all indexes match Phase 5.6 inventory (especially `notification_jobs.businessId_1_type_1` and `completedAt_1` partial TTL).
- **Admin Provisioning:** Run `npm run bootstrap:admin` once in production using CLI env vars; remove/replace dev `yopmail.com` admin.
- **Horizontal Scaling:** Single Node.js instance only until `express-rate-limit` is backed by Redis.

---

## 4. React Native Mobile Integration Checklist
- **Backend-ready:** Auth (Email OTP + JWT + rotating refresh cookie), Member Profile & Directory, Business CRUD/archive/resubmit, QR generate/read/regenerate/resolve, explicit scan tracking (`POST /qr/:token/scan`), Owner analytics & scan history, Notification preferences (`GET/PATCH`), Admin APIs.
- **Mobile responsibility:** API base URL config, secure token storage, refresh-cookie persistence, automatic 401 refresh retry, role-based navigation, local QR image rendering from `qrPayload`, Android App Links (`/.well-known/assetlinks.json`) & iOS Universal Links (`/.well-known/apple-app-site-association`), web fallback, generating & persisting `clientEventId` (UUIDv4) per scan attempt for safe retry, optional `anonVisitorKey` (UUIDv4).
- **Pending activation:** Background notification email delivery (worker disabled).

---

## 5. Notification Worker Activation Prerequisites (NOT Approved Yet)
1. Controlled real SMTP delivery test to an authorized inbox.
2. Persistent worker start/stop & crash-recovery verification.
3. Live `1,000+` event daily digest assembly & sustained cooldown assembly cap test.
4. Live lease-heartbeat renewal & stale-worker completion rejection during real SMTP delay.
5. Multi-batch finalization recovery test & concurrent quota exhaustion contention test.
6. Operational alerting on `overduePending`, `expiredProcessingLeases`, `unfinishedFinalizations`, and `dead` jobs.

---

## 6. Remaining Known Limitations
- **Moderate dependency exceptions (0 critical, 0 high):**
  - `swagger-jsdoc@6.3.0` → `glob@11.1.0` → `minimatch@10.2.6` (prod, startup-only static local globs).
  - `nodemon@3.1.14` → `minimatch@10.2.6` (dev-only).
  - Minor `npm ls` conflict: `swagger-jsdoc@6.3.0` pins `yaml@2.0.0-1` while `vitest@4`'s nested `vite` expects `yaml@^2.4.2` (dev-only; zero overrides forced).
- **Mongoose 9 deprecation warnings (non-blocking):** `new: true` (recommend `returnDocument: 'after'` before v10) and `validateSync()` in tests.
- **Operational/design:** In-memory rate limiting (single instance); at-least-once SMTP semantics; Path 1 QR snapshot-isolation policy; `SameSite=None` / absent-`Origin` CSRF caveat; small-fixture `explain` plans (not load-test benchmarks); `Job claiming` blocking sort on `_id` tie-break.

