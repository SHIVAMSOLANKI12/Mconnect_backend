# MConnect Business QR Scan Tracking Integration Guide (Phase 5.1)

> **Important:** `POST /api/v1/businesses/qr/:token/scan` records a **qualified QR visit** (server-verified active token + all 9 public eligibility rules + rate limits + rolling 60-minute deduplication). It does **not** prove a physical camera scan occurred.  
> Existing `GET /api/v1/businesses/qr/:token` remains **strictly read-only**.

---

## 1. Endpoint Contract

- **URL:** `POST /api/v1/businesses/qr/:token/scan`
- **Headers:**
  - `Content-Type: application/json`
  - `Authorization: Bearer <accessToken>` *(optional; if supplied, must be valid and not blocked — invalid/expired headers return `401`/`403` and are **never** downgraded to anonymous)*
- **Body (strict — unknown fields rejected with `400`):**
  ```json
  {
    "clientEventId": "550e8400-e29b-41d4-a716-446655440000",
    "source": "mobile_app",
    "anonVisitorKey": "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d"
  }
  ```
  - `clientEventId` *(required)*: UUID v4 generated **once per visit**. Reuse the exact same value on network retries (365-day idempotency).
  - `source` *(optional)*: `"mobile_app"` | `"web_fallback"` | `"unknown"` (default `"unknown"`). Client-reported attribution only.
  - `anonVisitorKey` *(optional)*: Random UUID v4 persisted locally for anonymous visitors (never send personal data or device identifiers).
- **Responses (all include `Cache-Control: no-store`):**
  - `202 Accepted` → `{ success: true, data: { accepted: true, counted: true } }` (new qualified visit)
  - `200 OK` → `{ success: true, data: { accepted: true, counted: false } }` (idempotent retry or suppressed inside rolling 60-min window)
  - `404 Not Found` → `{ code: "BUSINESS_NOT_FOUND" }` (malformed, unknown, revoked, replaced, or ineligible token)
  - `400 / 401 / 403 / 429 / 503` → standard error envelope

---

## 2. React Native Client Flow

1. Extract the 32-character `<token>` from the scanned HTTPS deep link (`<QR_PUBLIC_BASE_URL>/b/<token>`).
2. Call `GET /api/v1/businesses/qr/<token>` (read-only).
3. **Render the business profile immediately** upon `200 OK` — never block rendering on scan tracking.
4. Generate **one** UUID v4 `clientEventId` for this visit (store in component/screen state or ref, **never** inside render).
5. Call `POST /api/v1/businesses/qr/<token>/scan` in the background.
6. If retrying due to timeout/network drop, **reuse the exact same `clientEventId`**.
7. Do **not** fire a new `POST /scan` on React re-renders, tab switches, or pull-to-refresh.
8. For signed-out users, generate and persist a random UUID v4 `anonVisitorKey` in local app storage (e.g. AsyncStorage / SecureStore).
9. If `POST /scan` fails (`429`, `5xx`, offline), silently swallow or log non-fatal telemetry — **never** close, hide, or show an error blocking the business profile.

---

## 3. Privacy & Operational Notes

- Raw QR tokens, full URLs, user IDs, `anonVisitorKey`, and IP addresses are **never stored** in `qr_scan_events`.
- Without `anonVisitorKey`, anonymous deduplication falls back to a keyed HMAC over `req.ip` (respecting `TRUST_PROXY`). Shared Wi-Fi/NAT may undercount and IP rotation may overcount.
- Rolling 60-minute deduplication works continuously across IST midnight (`Asia/Kolkata`).
- Daily unique visitor hashes rotate at IST midnight; future analytics must treat them as **approximate daily unique visitors** (never sum daily uniques across multi-day ranges as distinct people).
- **Pre-production note:** Ensure unique indexes on `qr_scan_events` and `qr_scan_dedupe_state` exist in MongoDB Atlas before enabling this endpoint in production.

---

## 4. Owner QR Analytics & Scan History (Phase 5.2 — Read-Only)

Both endpoints require `Authorization: Bearer <accessToken>` (verified email, active account, owner-scoped — cross-owner returns `404 BUSINESS_NOT_FOUND`). Works even if the business is pending, rejected, revoked, or archived. All responses include `Cache-Control: no-store`.

### A. Analytics Summary & Daily Trend
- `GET /api/v1/businesses/mine/:id/analytics?preset=7d`
- Supported presets: `today`, `7d` (default), `30d`.
- Custom range: `from=YYYY-MM-DD&to=YYYY-MM-DD` (inclusive IST `Asia/Kolkata` calendar dates, max `90` days, no future dates, cannot combine with `preset`).
- Example response (synthetic):
  ```json
  {
    "success": true,
    "message": "Business QR analytics retrieved successfully",
    "data": {
      "businessId": "676a6b8c4e1a2b3c4d5e6f80",
      "timezone": "Asia/Kolkata",
      "range": { "from": "2026-12-22", "to": "2026-12-28" },
      "summary": {
        "qualifiedVisits": 4,
        "todayQualifiedVisits": 2,
        "averageDailyQualifiedVisits": 0.57,
        "averageDailyApproximateUniqueVisitors": 0.43
      },
      "dailyTrend": [
        { "date": "2026-12-22", "qualifiedVisits": 0, "approximateUniqueVisitors": 0 },
        { "date": "2026-12-28", "qualifiedVisits": 2, "approximateUniqueVisitors": 1 }
      ],
      "sourceBreakdown": { "mobile_app": 3, "web_fallback": 1, "unknown": 0 },
      "retentionDays": 365,
      "retention": {
        "retentionDays": 365,
        "partiallyRetained": false,
        "earliestAvailableAt": "2025-12-28T08:45:00.000Z",
        "requestedFrom": "2026-12-22",
        "effectiveFrom": "2026-12-22"
      }
    }
  }
  ```
- **Chart mapping:** Use `dailyTrend[]` directly (already zero-filled chronologically in IST). Use `sourceBreakdown` for pie/bar source split (`mobile_app`, `web_fallback`, `unknown`).
- **Terminology:** Always label `qualifiedVisits` as *"Qualified QR visits"* (never *"Verified physical scans"*) and `approximateUniqueVisitors` as *"Approx. daily unique visitors"* (never sum daily uniques across days as unique people).
- **Retention:** Events are retained for `365` days. Ranges wholly older than 365 days return `400 RANGE_OUTSIDE_RETENTION`; partially retained ranges set `retention.partiallyRetained: true` with `effectiveFrom` — show a coverage notice in the UI. Note: `averageDaily*` divides by selected calendar day count (including zero-visit days), rounded to 2 decimal places.

### B. Paginated Scan History
- `GET /api/v1/businesses/mine/:id/scans?preset=7d&source=mobile_app&page=1&limit=20`
- Limits: `page` `1..100`, `limit` `1..50` (default `20`), optional `source` (`mobile_app` | `web_fallback` | `unknown`).
- Sorted `{ occurredAt: -1, _id: -1 }` (newest first).
- Returns only safe fields: `{ id, occurredAt, source }` (`id` provided solely as a stable `FlatList` `keyExtractor` key).
- **Empty & error states:** `scans: []` with `pagination.total: 0` shows an empty-state illustration; handle `400` (invalid range/retention), `401/403` (re-auth), `404` (unavailable), and `429` (retry later) gracefully.

---

## 5. Business QR Email Notification Preferences (Phase 5.3)

Notifications are **disabled by default** (`qrScanAlertsEnabled: false`). Frontend **never** triggers email delivery directly — a durable MongoDB-backed background worker reconciles committed `counted: true` QR visits asynchronously.

### Endpoints (Bearer JWT, verified email, owner-scoped, `Cache-Control: no-store`)
- `GET /api/v1/businesses/mine/:id/notifications` — strictly read-only. Returns defaults for existing businesses without saved settings.
- `PATCH /api/v1/businesses/mine/:id/notifications` — strict partial update:
  ```json
  {
    "qrScanAlertsEnabled": true,
    "qrScanAlertFrequency": "cooldown",
    "cooldownMinutes": 60
  }
  ```
  - `qrScanAlertFrequency`: `"cooldown"` (rolling cooldown, default `60`, range `15..1440` min) or `"daily_digest"` (previous completed IST day at ~`09:00 IST`).
  - Does **not** trigger business re-approval, QR regeneration, or `activeBusinessCount` changes.
  - **Opt-in** never sends historical backlog from before opt-in.
  - **Opt-out** cancels pending jobs (an already-in-flight SMTP request cannot be recalled).
  - Archived/ineligible businesses cannot send alerts even if enabled.
  - **Delivery note:** Emails are best-effort **at-least-once** via Gmail SMTP (low-volume MVP). SMTP acceptance does not guarantee inbox placement, and delivery may be deferred briefly during cooldown or global SMTP budget limits.
  - **Durability & late daily-digest policy (Phase 5.3.1 — Option A):** Owner Analytics is the authoritative record. New counted visits are discovered via durable internal event state (`pending → assigned → sent/skipped/dead`), so late-committed events remain discoverable for cooldown alerts. For `daily_digest`, if a late visit commits *after* that IST day's digest email has already been sent (or falls outside the 2-day catch-up window), it is **intentionally excluded from email** (`skipped`) with no supplemental email — while remaining fully counted in Analytics & Scan History.
