# MConnect Backend — Admin QR Analytics & Notification Monitoring API (Phase 5.4)

Strictly read-only Super Admin endpoints for platform-wide QR analytics, business-wise QR ranking, and operational notification queue monitoring.

> **Base Path:** `/api/v1/admin/analytics/qr`  
> **Authentication:** `Authorization: Bearer <accessToken>` required on all endpoints.  
> **Authorization:** `role === "directory_admin"`, active account (`status === "active"`), and verified email (`emailVerifiedAt !== null`).  
> **Caching:** All responses (including `400`, `401`, `403`, and `429` errors) return `Cache-Control: no-store`.  
> **Read-Only Guarantee:** Zero writes to any collection. Reading monitoring endpoints never creates missing `notification_quota` buckets, never mutates jobs, and never triggers SMTP sends.

---

## Important Semantics & Limitations

1. **Current-State vs. Historical Metrics**
   - In `/overview`, `totalBusinesses`, `approvedBusinesses`, `businessesWithQr`, and `scannableBusinesses` reflect the **current state** of the database (`totalBusinesses` includes archived businesses; `scannableBusinesses` enforces all 9 public QR eligibility rules).
   - `businessesWithQualifiedVisits`, `qualifiedVisits`, `todayQualifiedVisits`, `averageDailyQualifiedVisits`, `dailyTrend`, `sourceBreakdown`, and `topBusinesses` reflect **historical `counted: true` scan events** within the selected `Asia/Kolkata` (IST) calendar range. Revoked or archived businesses keep their historical visit counts; `todayQualifiedVisits` is always computed for today in IST regardless of the selected range.

2. **No Platform-Wide Unique Visitor Count**
   - Existing `dailyVisitorHash` values are domain-separated per **business and IST calendar day** (`businessId` + IST date).
   - Because cross-business deduplication is intentionally impossible with this privacy design, `/overview` deliberately **omits** any "unique people" or "platform unique visitors" metric.

3. **Retention & Partial Range Coverage**
   - **Scan events (`qr_scan_events`):** 365-day logical retention window. For partially retained ranges, `dailyTrend` starts at `retention.effectiveFrom` and `averageDailyQualifiedVisits` divides by `retention.retainedDayCount` so expired unavailable days are never misrepresented as zero visits. Ranges wholly outside 365 days return `400 RANGE_OUTSIDE_RETENTION`.
   - **Terminal notification jobs (`notification_jobs`):** 90-day retention window on `completedAt`. Ranges wholly outside 90 days return `400 RANGE_OUTSIDE_RETENTION`.

4. **Notification Outcomes & Worker Health**
   - `recentTerminalOutcomes.sent` counts jobs where **SMTP acceptance** was recorded by the application. It does **not** guarantee final inbox delivery.
   - `quota.hourly` resets at the next **UTC** hour boundary; `quota.daily` resets at the next **IST (`Asia/Kolkata`)** midnight. Missing quota bucket documents report `used: 0`. If configured limits are lowered below current usage, `remaining` is clamped to `0`.
   - `worker.configuredEnabled` reflects only the environment flag (`NOTIFICATION_WORKER_ENABLED`). `worker.runtimeHealth` is always `"unknown"` because runtime liveness is not inferred from configuration alone.

5. **Privacy Projection**
   - None of these endpoints expose `qrCodeValue`, raw QR payload URLs, owner emails, mobile numbers, visitor IDs/hashes, `claimToken`, worker lock identities, `dedupeKey`, email subjects/bodies, or SMTP credentials.

---

## 1. Platform QR Analytics Overview

`GET /api/v1/admin/analytics/qr/overview`

### Query Parameters

| Parameter | Type | Required | Rules |
| --- | --- | --- | --- |
| `preset` | string | No | `today`, `7d` (default), or `30d`. Cannot be combined with `from`/`to`. |
| `from` | string | Conditional | `YYYY-MM-DD`. Must be paired with `to`. No future dates. |
| `to` | string | Conditional | `YYYY-MM-DD`. Max inclusive range: 90 calendar days. |

### Synthetic Example Response (`200 OK`)

```json
{
  "success": true,
  "message": "Platform QR analytics overview retrieved successfully",
  "data": {
    "timezone": "Asia/Kolkata",
    "range": {
      "from": "2026-12-22",
      "to": "2026-12-28"
    },
    "retention": {
      "retentionDays": 365,
      "partiallyRetained": false,
      "earliestAvailableAt": "2025-12-28T09:42:00.000Z",
      "requestedFrom": "2026-12-22",
      "effectiveFrom": "2026-12-22",
      "retainedDayCount": 7
    },
    "summary": {
      "totalBusinesses": 42,
      "approvedBusinesses": 35,
      "businessesWithQr": 30,
      "scannableBusinesses": 28,
      "businessesWithQualifiedVisits": 19,
      "qualifiedVisits": 214,
      "todayQualifiedVisits": 31,
      "averageDailyQualifiedVisits": 30.57
    },
    "dailyTrend": [
      { "date": "2026-12-22", "qualifiedVisits": 25 },
      { "date": "2026-12-23", "qualifiedVisits": 29 },
      { "date": "2026-12-24", "qualifiedVisits": 33 },
      { "date": "2026-12-25", "qualifiedVisits": 28 },
      { "date": "2026-12-26", "qualifiedVisits": 35 },
      { "date": "2026-12-27", "qualifiedVisits": 33 },
      { "date": "2026-12-28", "qualifiedVisits": 31 }
    ],
    "sourceBreakdown": {
      "mobile_app": 140,
      "web_fallback": 62,
      "unknown": 12
    },
    "topBusinesses": [
      {
        "businessId": "65f1a2b3c4d5e6f708192a3b",
        "businessName": "Shree Mahesh Textiles",
        "approvalStatus": "approved",
        "isArchived": false,
        "isMissing": false,
        "qualifiedVisits": 48
      }
    ]
  }
}
```

> If a business document referenced by historical scan events no longer exists, `topBusinesses` returns `isMissing: true` with `businessName: null`, `approvalStatus: null`, and `isArchived: null`.

---

## 2. Business-Wise QR Analytics

`GET /api/v1/admin/analytics/qr/businesses`

Paginated global ranking across **all** businesses (including archived and zero-visit businesses).

### Query Parameters

| Parameter | Type | Default | Rules |
| --- | --- | --- | --- |
| `preset` / `from` / `to` | string | `7d` | Same date rules as `/overview`. |
| `search` | string | — | Max 80 chars. Escaped literal substring match on business name (regex-safe). |
| `status` | string | — | `pending`, `approved`, or `rejected`. |
| `qrState` | string | `all` | `all`, `scannable`, `not_scannable`, or `no_qr`. |
| `sortBy` | string | `qualifiedVisits` | `qualifiedVisits`, `businessName`, or `lastVisitAt` (deterministic `_id: 1` tie-break). |
| `sortOrder` | string | `desc` | `asc` or `desc`. |
| `page` | integer | `1` | `1` to `100`. |
| `limit` | integer | `20` | `1` to `50`. |

### Synthetic Example Response (`200 OK`)

```json
{
  "success": true,
  "message": "Business QR analytics retrieved successfully",
  "data": {
    "timezone": "Asia/Kolkata",
    "range": { "from": "2026-12-22", "to": "2026-12-28" },
    "retention": {
      "retentionDays": 365,
      "partiallyRetained": false,
      "earliestAvailableAt": "2025-12-28T09:42:00.000Z",
      "requestedFrom": "2026-12-22",
      "effectiveFrom": "2026-12-22"
    },
    "businesses": [
      {
        "businessId": "65f1a2b3c4d5e6f708192a3b",
        "businessName": "Shree Mahesh Textiles",
        "approvalStatus": "approved",
        "isActive": true,
        "isArchived": false,
        "hasQr": true,
        "isScannable": true,
        "qualifiedVisits": 48,
        "lastVisitAt": "2026-12-28T08:15:10.000Z",
        "sourceBreakdown": {
          "mobile_app": 31,
          "web_fallback": 14,
          "unknown": 3
        },
        "notificationsEnabled": true
      }
    ],
    "pagination": {
      "page": 1,
      "limit": 20,
      "total": 42,
      "totalPages": 3,
      "hasNextPage": true,
      "hasPrevPage": false
    }
  }
}
```

---

## 3. Operational Notification Queue Monitoring

`GET /api/v1/admin/analytics/qr/notifications`

### Query Parameters

Same `preset` / `from` / `to` parameters as `/overview`, bounded by the **90-day** terminal job retention window.

### Synthetic Example Response (`200 OK`)

```json
{
  "success": true,
  "message": "Notification monitoring summary retrieved successfully",
  "data": {
    "timezone": "Asia/Kolkata",
    "range": { "from": "2026-12-22", "to": "2026-12-28" },
    "retention": {
      "retentionDays": 90,
      "partiallyRetained": false,
      "earliestAvailableAt": "2026-09-29T09:42:00.000Z",
      "requestedFrom": "2026-12-22",
      "effectiveFrom": "2026-12-22"
    },
    "queue": {
      "assembling": 0,
      "pending": 2,
      "processing": 1,
      "overduePending": 0,
      "expiredProcessingLeases": 0,
      "unfinishedFinalizations": 0
    },
    "recentTerminalOutcomes": {
      "sent": 18,
      "skipped": 3,
      "dead": 1
    },
    "preferencesSummary": {
      "businessesWithAlertsEnabled": 12,
      "cooldownModeCount": 8,
      "dailyDigestModeCount": 4
    },
    "quota": {
      "hourly": {
        "used": 3,
        "limit": 20,
        "remaining": 17,
        "resetAt": "2026-12-28T10:00:00.000Z",
        "timezone": "UTC"
      },
      "daily": {
        "used": 18,
        "limit": 100,
        "remaining": 82,
        "resetAt": "2026-12-28T18:30:00.000Z",
        "timezone": "Asia/Kolkata"
      }
    },
    "worker": {
      "configuredEnabled": false,
      "runtimeHealth": "unknown"
    }
  }
}
```

---

## Error Codes

| HTTP Status | Code | Description |
| --- | --- | --- |
| `400` | `VALIDATION_ERROR` | Invalid query parameter, unknown parameter, combined `preset` + `from`/`to`, future date, or range > 90 days. |
| `400` | `RANGE_OUTSIDE_RETENTION` | Requested range falls wholly outside 365 days (scan analytics) or 90 days (terminal notification jobs). |
| `401` | `UNAUTHORIZED` | Missing or invalid bearer token. |
| `403` | `FORBIDDEN` / `ACCOUNT_BLOCKED` / `EMAIL_NOT_VERIFIED` | Caller is not an active, email-verified `directory_admin`. |
| `429` | `RATE_LIMIT_EXCEEDED` | Admin read rate limit exceeded. |
