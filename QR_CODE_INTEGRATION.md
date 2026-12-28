# MConnect Business QR Code Integration Guide (Phase 4.6)

> **Scope:** Opaque HTTPS deep-link QR generation, regeneration, public resolution, and Admin revocation.  
> **Not in Phase 4.6:** QR image rendering on backend (React Native renders locally), scan tracking, analytics, scan counters, and email alerts (deferred to Phase 5).

---

## 1. QR Payload Format & Storage

- **Deep-link payload:** `<QR_PUBLIC_BASE_URL>/b/<OPAQUE_TOKEN>`
  - Example: `https://example.com/b/A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6`
- **Token format:** 24 random bytes encoded as base64url (192 bits CSPRNG entropy, **exact 32 chars**, `[A-Za-z0-9_-]{32}`).
- **Stored in DB:** Only the raw opaque token in `Business.qrCodeValue` (`select: false`, existing `unique: true, sparse: true` index `qrCodeValue_1`). Revocation uses `$unset` (never `null`).
- **Do NOT** construct QR links using `business._id` or generate tokens in React Native.

---

## 2. Endpoints (`/api/v1`)

All QR endpoints return **`Cache-Control: no-store`** (including error responses).

| Method | Path | Access | Body | Success | Idempotency |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `GET` | `/api/v1/businesses/mine/:id/qr` | Owner (JWT + verified email) | None | `200` | Read-only (never creates QR) |
| `POST` | `/api/v1/businesses/mine/:id/qr` | Owner (JWT + verified email) | `{}` (strict empty) | `201` (new) / `200` (existing) | Idempotent (never rotates) |
| `POST` | `/api/v1/businesses/mine/:id/qr/regenerate` | Owner (JWT + verified email) | `{}` (strict empty) | `200` | **Non-idempotent** (rotates token) |
| `GET` | `/api/v1/businesses/qr/:token` | **Public** | None | `200` | Read-only (no scan tracking) |
| `DELETE` | `/api/v1/admin/businesses/:id/qr` | `directory_admin` | `{ reason? }` | `200` | Idempotent (no duplicate audit) |

### Rate Limits (in-memory store — single instance only)
- Public QR resolve (`GET /qr/:token`): `60 / min` per IP (`QR_RESOLVE_RATE_LIMIT_MAX`).
- Owner generate (`POST /mine/:id/qr`): `20 / 15m` per user (`QR_GENERATE_RATE_LIMIT_MAX`).
- Owner regenerate (`POST /mine/:id/qr/regenerate`): `10 / 15m` per user (`QR_REGENERATE_RATE_LIMIT_MAX`).
- Admin revoke (`DELETE /admin/businesses/:id/qr`): shared Admin write limit (`60 / 15m`).

---

## 3. Lifecycle Rules

- **Temporary ineligibility does NOT delete `qrCodeValue`:** Pending, rejected, major-edit reset, archived, blocked owner, unverified email, or unapproved Member states return **`404 BUSINESS_NOT_FOUND`** during scan. Once eligible again, the **exact same printed QR automatically works again**.
- **Explicit regenerate or Admin revoke** permanently invalidates the previous QR link (`404`). Restoring/reapproving a business does **not** resurrect a revoked or replaced token.
- No implicit QR generation occurs on business creation, approval, update, restore, resubmission, GET requests, or startup.

---

## 4. React Native Mobile App Flow

1. Owner opens the **Business QR** screen.
2. Call `GET /api/v1/businesses/mine/:id/qr` with `Authorization: Bearer <accessToken>`.
3. If `data.hasQr === false`, display a **Generate QR** button (never auto-generate on screen load).
4. On explicit button tap, call `POST /api/v1/businesses/mine/:id/qr` with empty body `{}`.
5. Render `data.qrPayload` locally as a QR image (e.g., `react-native-qrcode-svg`).
6. If `data.isScannable === false`, display an unavailable notice (business awaiting approval, rejected, archived, or account restricted).
7. Before calling regenerate, show a confirmation dialog warning that **all previously printed/shared QR codes will stop working permanently**.
8. Only after confirmation, call `POST /api/v1/businesses/mine/:id/qr/regenerate` with `{}` — **never auto-retry** a completed regenerate request.
9. Replace the displayed QR image with the new `data.qrPayload`.
10. If an Admin revokes the QR, re-fetching `GET /mine/:id/qr` returns `{ hasQr: false, qrPayload: null, isScannable: false }`.
11. When a customer scans an HTTPS deep link (`https://<domain>/b/<token>`), extract the 32-char `<token>` segment.
12. Call `GET /api/v1/businesses/qr/<token>` (no auth header required).
13. Render the returned public business detail (exact same contract as `GET /api/v1/businesses/:id`).
14. On `404`, show a generic **"Business unavailable"** screen (do not attempt to guess the reason).

---

## 5. Deep-Linking & Deployment Prerequisites

- **Important:** The customer-facing HTTPS link `/b/:token` and the backend API `/api/v1/businesses/qr/:token` are **different routes**.
- OS-level **Android App Links** (`assetlinks.json`), **iOS Universal Links** (`apple-app-site-association`), browser fallback pages, and the actual production domain for **`QR_PUBLIC_BASE_URL`** require separate mobile/domain setup outside Phase 4.6.
- External reverse proxies, CDN/hosting access logs, and mobile analytics SDKs should avoid logging raw `/businesses/qr/:token` or `/b/:token` URLs. Backend Pino `requestLogger` and `errorHandler` redact the token path segment automatically (`[REDACTED]`).
