# MConnect Backend Architecture

> **Status:** Phase 2 Complete (Foundation + Auth, OTP, Refresh Tokens, RBAC, Twilio & Resend Infrastructure)  
> **Stack:** Node.js (ES Modules) · Express.js · MongoDB Atlas · Mongoose · Twilio Verify · Resend · JWT (HS256) · Zod · Pino · OpenAPI 3.0 · Vitest  
> **Audit Basis:** Derived from `FRONTEND_STRUCTURE.md`, `FRONTEND_API_REQUIREMENTS.md`, `FRONTEND_DATA_MODELS.md`, and `FRONTEND_INTEGRATION_REPORT.md` (`E:\Downloads\`).

---

## 1. Architectural Principles

1. **Strict Frontend Independence:** Standalone Express API decoupled from Next.js. Communicates over JSON/HTTP under `/api/v1` with env-driven CORS (`credentials: true`).
2. **Layered Architecture:**
   - `routes/` → HTTP path mapping, OpenAPI annotations, rate limiters, validator & auth middleware composition.
   - `validators/` → Zod request validation (stripping unknown fields like client-supplied `role`).
   - `controllers/` → Thin HTTP adapters formatting `{ success, message, data }`.
   - `services/` → Business logic, provider adapters (Twilio Verify, Resend), JWT/refresh-token rotation.
   - `models/` → Mongoose schemas, indexes, TTL cleanup.
   - `middlewares/` → `requestLogger`, `rateLimiter`, `authenticate`, `authorizeRoles`, `notFound`, `errorHandler`.
   - `scripts/` → Protected one-time CLI operations (`bootstrap-admin.js`).
3. **Authentication Identity ≠ Directory Profile:** `users` holds auth identity, RBAC role (`community_member` | `business_owner` | `directory_admin`), and status (`active` | `blocked`). `members` (Phase 3) holds the Samaj directory & Digital Card profile.
4. **Zero Plaintext Secrets / OTPs:** Twilio Verify handles OTP generation and validation. `otp_sessions` stores metadata only. `refresh_tokens` stores HMAC-SHA256 hashes only.
5. **Truthful Health & Fail-Fast Config:** `/api/v1/health` reports real Mongoose `readyState` and provider `configured` booleans without leaking credentials. Production refuses startup if DB, JWT, Twilio, or Resend configuration is missing or weak.

---

## 2. Module Implementation Status

| Module | Status | Files |
| :--- | :--- | :--- |
| **System Health & Docs** | **Phase 1 Done** | `health.routes.js`, `health.controller.js`, `config/swagger.js` |
| **Authentication & OTP** | **Phase 2 Done** | `auth.routes.js`, `auth.controller.js`, `auth.service.js`, `auth.validator.js`, `twilio.service.js`, `token.service.js`, `authenticate.js`, `authorizeRoles.js`, `User.js`, `OtpSession.js`, `RefreshToken.js`, `bootstrap-admin.js` |
| **Email Infrastructure (Gmail SMTP / Nodemailer)** | **Phase 2 Done** | `email.service.js` (`smtp.gmail.com:587` with STARTTLS; used for Email OTP & ready for future scan alerts) |
| **Members Directory** | **Phase 3.1–3.4 Done** | `Member.js` (`approvalStatus` moderation), `requireEmailVerified.js`, `member.validator.js`, `member.service.js`, `member.controller.js`, `member.routes.js` (own profile, resubmission, public approved directory) |
| **Admin Member Management & Audit Logs** | **Phase 3.4 Done** | Isolated `src/modules/admin/*` + shared append-only `AuditLog.js` (transactional mutations, fail-closed audit logging, dashboard stats) |
| **Shops / Vyapar** | Planned (Phase 3/4) | `shop.model.js`, `shop.routes.js`, `shop.controller.js`, `shop.service.js` |
| **QR Scanning & Scan Alerts** | Planned (Phase 4) | `scan.routes.js`, `scan.controller.js`, `scan.service.js`, `scanAlert.model.js`, `emailLog.model.js` |
| **Admin Settings & Audit Logs** | Planned (Phase 5) | `adminSetting.model.js`, `auditLog.model.js`, `admin.routes.js`, `audit.service.js` |

---

## 3. Database Architecture (MongoDB Atlas — 9 Collections)

### 3.1 Implemented in Phase 2

| Collection | Status | Key Fields & Indexes |
| :--- | :--- | :--- |
| `users` | **Implemented** | `email` (unique lowercase — verified auth identity), `mobile` (sparse unique E.164, optional & unverified), `role` (`community_member` \| `business_owner` \| `directory_admin`, default `community_member`), `status` (`active` \| `blocked`), `emailVerifiedAt`, `mobileVerifiedAt` (remains `null`), `lastLoginAt`, timestamps. Index: `{ role: 1, status: 1 }`. |
| `otp_sessions` | **Implemented** | `email` (lowercase), `purpose` (`login` \| `registration`), `provider` (`smtp`), `providerMessageId`, `otpHash` (HMAC-SHA256 hex bound to `email:purpose:code`), `attempts`, `maxAttempts`, `status` (`pending` \| `approved` \| `expired` \| `failed`), `expiresAt` (TTL `expireAfterSeconds: 0`), `verifiedAt`, `createdAt`. Compound indexes: `{ email: 1, purpose: 1, status: 1, createdAt: -1 }`, `{ email: 1, createdAt: -1 }`. **No plaintext OTP field.** |
| `refresh_tokens` | **Implemented** | `userId` (ref `User`), `familyId` (UUID), `tokenHash` (unique HMAC-SHA256 hex), `expiresAt` (TTL `expireAfterSeconds: 0`), `revokedAt`, `revokedReason`, `reuseDetectedAt`, `replacedByTokenId` (ref `RefreshToken`), `lastUsedAt`, `createdAt`. Compound index: `{ userId: 1, revokedAt: 1 }`. **No raw token field.** |

### 3.2 Planned for Phase 3+

| Collection | Primary Purpose |
| :--- | :--- |
| `members` | **Implemented (Phase 3.1)** — Profile linked to `users._id` via unique immutable `userId`; private `mobile`/`homeAddress`/`homeMapUrl` (`select: false`); extensible `business` & privacy-first `visibility` subdocuments |
| `shops` | Registered Vyapar stores linked via `ownerUserId` & `ownerMemberId`, `qrCodeValue: MCONNECT:SHOP:<id>` |
| `scan_alerts` | QR footfall lead records with snapshotted visitor & coupon data |
| `email_logs` | Delivery audit for transactional Resend emails |
| `admin_settings` | Singleton Master Admin config (`key: "master_admin"`) |
| `audit_logs` | **Implemented (Phase 3.4)** — Strictly append-only immutable audit trail written transactionally with Admin mutations |

### 3.3 Entity Relationship Diagram

```mermaid
erDiagram
    users ||--o| members : "links auth identity to profile (userId)"
    users ||--o{ refresh_tokens : "owns rotating sessions (userId, familyId)"
    users ||--o{ otp_sessions : "verifies E.164 mobile"
    users ||--o{ audit_logs : "performs actor actions (actorUserId)"

    members ||--o{ shops : "owns businesses (ownerMemberId)"
    users ||--o{ shops : "authorizes owner (ownerUserId)"

    shops ||--o{ scan_alerts : "receives footfalls (shopId)"
    members ||--o{ scan_alerts : "scans as visitor (visitorMemberId)"

    scan_alerts ||--o{ email_logs : "triggers Resend emails (scanAlertId)"
    users ||--o{ admin_settings : "updates master config (updatedByUserId)"
```

---

## 4. Security Middleware Pipeline (`src/app.js`)

1. `requestLogger` — Assigns/propagates `X-Request-Id` and logs structured completion metadata.
2. `helmet` — Standard security headers (CSP relaxed only while Swagger UI is enabled).
3. `cors` — Origin allowlist from `CORS_ORIGINS` + `FRONTEND_URL`, with `credentials: true` support for HttpOnly refresh cookies.
4. `cookieParser` — Parses HttpOnly cookies safely.
5. `express.json` / `express.urlencoded` — Enforces `BODY_LIMIT` (`1mb` default).
6. `createApiRateLimiter` — Global `/api/v1` rate limit; OTP endpoints add stricter IP + normalized-phone rate limiters.
7. Swagger UI (`/api/v1/docs`) & OpenAPI JSON (`/api/v1/docs.json`).
8. API Routers (`/api/v1/health`, `/api/v1/auth/*`).
9. `notFoundHandler` — Standardized `404 ROUTE_NOT_FOUND`.
10. `createErrorHandler` — Standardized `{ success: false, message, code }` response; hides stack traces and unexpected internal error details in production.

---

## 5. Logging & Redaction

Pino redacts `authorization`, `cookie`, `set-cookie`, `password`, `code`, `otp`, `otpHash`, `token`, `tokenHash`, `accessToken`, `refreshToken`, `authToken`, `apiKey`, and all secret env variable names. Twilio and Resend services log only non-sensitive metadata (masked mobile number, provider status/error code).
