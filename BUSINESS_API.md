# MConnect Business / Vyapar API Documentation (Phase 4.2 — Owner APIs)

> **Base Prefix:** `/api/v1/businesses`  
> **Scope:**  
> - **Phase 4.2 (Owner APIs):** `POST /`, `GET /mine`, `GET /mine/:id`, `PATCH /mine/:id`, `POST /mine/:id/resubmit`, `DELETE /mine/:id`  
> - **Phase 4.3 (Public Directory APIs):** `GET /`, `GET /:id`  
> - **Phase 4.4 (Admin Moderation APIs):** See `ADMIN_API.md` Section 6 (`/api/v1/admin/businesses*`).  
> **Not implemented yet:** Live MongoDB Atlas smoke testing (Phase 4.5), `Member.business` backfill/migration, QR codes, email alerts, and image file uploads.

---

## 1. Authentication & Role Policy

Every Phase 4.2 endpoint requires:
1. Valid **Bearer HS256 JWT access token** (`authenticate`)
2. **Verified email** (`requireEmailVerified`)
3. **Active account** (blocked users receive `403 ACCOUNT_BLOCKED`)
4. Existing **`Member` profile** required on `POST /api/v1/businesses` (otherwise `404 MEMBER_PROFILE_REQUIRED`)

- **No role escalation:** Any active, email-verified `community_member` with a Member profile may own businesses. Creating a business does **not** automatically change `User.role` to `business_owner`.
- **Ownership derivation:** `ownerUserId` comes strictly from `req.user.id`; `ownerMemberId` comes strictly from `Member.findOne({ userId: req.user.id })`. Client-supplied owner IDs are rejected with `400 VALIDATION_ERROR`.
- **Legacy compatibility:** `Member.business` on `members` and all `/api/v1/members/*` endpoints remain completely untouched and backward compatible.

---

## 2. Schema & Privacy (`businesses` collection)

| Field | Required | Notes |
| :--- | :---: | :--- |
| `ownerUserId` | Yes | Immutable `ObjectId` ref `User` (server-derived; never returned) |
| `ownerMemberId` | Yes | Immutable `ObjectId` ref `Member` (server-derived; never returned) |
| `name` | Yes | Trimmed string, 2–150 chars |
| `designation` | No | Trimmed string, max 120 chars |
| `category` | Yes | Reuse of existing 10 `BUSINESS_CATEGORIES` |
| `kshetra` | Yes | Reuse of existing 9 `INDORE_KSHETRAS` |
| `description` | No | Trimmed string, max 600 chars |
| `address` | No | Trimmed string, max 300 chars |
| `mapUrl`, `website`, `logoUrl` | No | Valid `http://` or `https://` URLs **without embedded credentials** (enforced in both Zod and Mongoose) |
| `products` | No | Array of strings, max 30 items, max 80 chars each, deduplicated case-insensitively |
| `businessPhone` | No | Normalized Indian E.164 (`+91XXXXXXXXXX`), `select: false`, separate from personal `Member.mobile` |
| `whatsappNumber` | No | Normalized Indian E.164 (`+91XXXXXXXXXX`), `select: false`, separate from personal `Member.mobile` |
| `visibility` | No | `{ showBusinessPhone: false, showWhatsappNumber: false, showAddress: true }` |
| `isPrimary` | Auto | Backend-controlled (`false` by default; not client-writable in Phase 4.2) |
| `isActive` / `archivedAt` | Auto | Soft-archive state (`true` / `null` on create) |
| `approvalStatus` | Auto | `pending` \| `approved` \| `rejected` (forced `pending` on create) |
| `approvalReviewedAt` / `approvalReviewedBy` | Auto | Moderation metadata (`approvalReviewedBy` never returned) |
| `rejectionReason` / `resubmittedAt` | Auto | Visible to owner for rejection feedback & resubmission tracking |
| `qrCodeValue`, `migratedFromMemberId` | Reserved | Optional sparse-unique future hooks; not client-writable, never returned |

`Business.prototype.toJSON()` strips `_id` → `id`, `ownerUserId`, `ownerMemberId`, `businessPhone`, `whatsappNumber`, `approvalReviewedBy`, `migratedFromMemberId`, and `qrCodeValue`. Only the controlled owner formatter explicitly returns `businessPhone` and `whatsappNumber` to the authenticated owner.

---

## 3. Endpoints

| Method | Path | Rate Limit | Purpose |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/v1/businesses` | `30 / 15m` per user | Create business (`approvalStatus: "pending"`) |
| `GET` | `/api/v1/businesses/mine` | `120 / 15m` per user | List own businesses (`includeArchived=false` default, max `limit=50`) |
| `GET` | `/api/v1/businesses/mine/:id` | `120 / 15m` per user | Get own business details (`404` for other owners) |
| `PATCH` | `/api/v1/businesses/mine/:id` | `30 / 15m` per user | Partial update with atomic major-field re-moderation |
| `POST` | `/api/v1/businesses/mine/:id/resubmit` | `30 / 15m` per user | Resubmit `rejected → pending` |
| `DELETE` | `/api/v1/businesses/mine/:id` | `30 / 15m` per user | Soft-archive (`isActive: false`, idempotent) |

### 3.1 `POST /api/v1/businesses`
**Request:**
```json
{
  "name": "Laddha Silk Emporium",
  "designation": "Founder & Partner",
  "category": "Textiles & Garments",
  "kshetra": "Annapurna",
  "description": "Wholesale Chanderi and Maheshwari sarees",
  "address": "Shop 24, M.T. Cloth Market, Indore",
  "mapUrl": "https://maps.google.com/?q=MT+Cloth+Market+Indore",
  "website": "https://example.com",
  "logoUrl": "https://example.com/logo.png",
  "products": ["Chanderi Sarees", "Maheshwari Handloom"],
  "businessPhone": "9826011122",
  "whatsappNumber": "9826033344",
  "visibility": {
    "showBusinessPhone": false,
    "showWhatsappNumber": false,
    "showAddress": true
  }
}
```
**Response (`201 Created`):**
```json
{
  "success": true,
  "message": "Business submitted for directory review",
  "data": {
    "business": {
      "id": "676a6b8c4e1a2b3c4d5e6f80",
      "name": "Laddha Silk Emporium",
      "designation": "Founder & Partner",
      "category": "Textiles & Garments",
      "kshetra": "Annapurna",
      "description": "Wholesale Chanderi and Maheshwari sarees",
      "address": "Shop 24, M.T. Cloth Market, Indore",
      "mapUrl": "https://maps.google.com/?q=MT+Cloth+Market+Indore",
      "website": "https://example.com",
      "logoUrl": "https://example.com/logo.png",
      "products": ["Chanderi Sarees", "Maheshwari Handloom"],
      "businessPhone": "+919826011122",
      "whatsappNumber": "+919826033344",
      "visibility": {
        "showBusinessPhone": false,
        "showWhatsappNumber": false,
        "showAddress": true
      },
      "isPrimary": false,
      "isActive": true,
      "archivedAt": null,
      "approvalStatus": "pending",
      "rejectionReason": "",
      "approvalReviewedAt": null,
      "resubmittedAt": null,
      "createdAt": "2026-12-28T04:40:00.000Z",
      "updatedAt": "2026-12-28T04:40:00.000Z"
    }
  }
}
```

### 3.2 `GET /api/v1/businesses/mine`
Query params (strict allowlist): `includeArchived` (`true`/`false`, default `false`), `page` (`1..10000`, default `1`), `limit` (`1..50`, default `20`), `sortBy` (`name`, `category`, `kshetra`, `approvalStatus`, `createdAt`, `updatedAt`), `sortOrder` (`asc`/`desc`).

---

## 4. Approval Lifecycle & Re-Moderation Rule

```text
create -> pending
rejected -> pending (via POST /mine/:id/resubmit; clears rejectionReason & review metadata)
approved + major edit -> pending (atomic conditional update; clears review metadata, sets resubmittedAt)
approved + minor edit -> approved (preserved)
```

- **Major fields:** `name`, `category`, `address`, `products`, `website`, `mapUrl`
- **Minor fields:** `designation`, `kshetra`, `description`, `logoUrl`, `businessPhone`, `whatsappNumber`, `visibility`
- **Full-form vs. changed-fields `PATCH` payloads:** Clients may send either only the modified fields **or** the full edit form on `PATCH /api/v1/businesses/mine/:id`. The backend compares normalized incoming major-field values (including trimmed, case-insensitive deduplicated `products`) against the persisted document, so sending unchanged major fields preserves `approved` status and does **not** trigger unnecessary re-moderation. Only an actual semantic change to a major field resets `approved → pending`.
- **Concurrency protection:** Major edits execute a conditional two-step update:
  1. Match `{ _id, ownerUserId, isActive: true, approvalStatus: "approved" }` and reset to `pending` atomically.
  2. Otherwise match `{ approvalStatus: { $in: ["pending", "rejected"] } }` without resetting.
  3. If both return `null` while the active business still exists (concurrent Admin approval race), respond `409 CONCURRENT_MODIFICATION` rather than bypassing moderation.

---

## 5. Active Business Limit (Max 10) — Concurrency Mechanism

- Configurable via `MAX_ACTIVE_BUSINESSES_PER_MEMBER` (default `10`).
- Enforced inside a single MongoDB transaction (`session.withTransaction`):
  1. Acquires a per-member write lock by updating `Member.activeBusinessCount` (`$inc: 1`, `select: false`, stripped in `toJSON`). This eliminates MongoDB snapshot-isolation write skew under concurrent `POST /businesses` requests.
  2. Checks authoritative active count via `Business.countDocuments({ ownerMemberId, isActive: true }).session(session)`.
  3. If `>= maxActiveBusinesses`, throws `409 BUSINESS_LIMIT_REACHED` (transaction aborts and rolls back `$inc`).
  4. Inserts the new `Business` inside the same session; any failure rolls back `$inc`.
  5. Reconciles `activeBusinessCount` if manual DB drift existed.
- Soft-archiving (`DELETE /mine/:id`) follows the same **`Member` → `Business` lock order** inside a transaction: it locks `Member` first (`activeBusinessCount: { $gt: 0 }`, `$inc: -1`), archives `Business` (`isActive: true → false`), restores the counter if already archived (idempotent, no double-decrement), and rolls back cleanly on `404`.
- **Trade-off:** Requires MongoDB replica set (Atlas provides this) and adds one internal counter field on `members`, avoiding a separate lock collection.

---

## 5.1 Rate Limiting Store Note (M5 — Deferred)

The current `express-rate-limit` limiters key authenticated business requests by `req.user.id` (cannot be bypassed by rotating IPs), but use the default **in-memory store**, which is suitable only for a **single Node.js instance**. Before horizontal multi-instance production scaling, migrate the limiter store to a shared **Redis** store.

---

## 6. Error Codes

| HTTP | Code | Meaning |
| :--- | :--- | :--- |
| `400` | `VALIDATION_ERROR` | Schema failure, invalid enum/URL/phone, unknown or forbidden field |
| `400` | `INVALID_ID` | Malformed 24-hex ObjectId |
| `400` | `INVALID_INPUT_KEY` | MongoDB operator (`$`), dot-key, or prototype-pollution key |
| `401` | `MISSING_ACCESS_TOKEN` / `INVALID_ACCESS_TOKEN` / `ACCESS_TOKEN_EXPIRED` | Authentication failure |
| `403` | `EMAIL_VERIFICATION_REQUIRED` / `ACCOUNT_BLOCKED` | Account ineligible |
| `404` | `MEMBER_PROFILE_REQUIRED` | Caller must create a Member profile before adding a business |
| `404` | `BUSINESS_NOT_FOUND` | Business missing, archived (on update/resubmit), or owned by another user |
| `409` | `BUSINESS_LIMIT_REACHED` | Member already has 10 active businesses |
| `409` | `INVALID_APPROVAL_TRANSITION` | Only `rejected` businesses may be resubmitted |
| `409` | `CONCURRENT_MODIFICATION` | Approval status changed concurrently during a major edit |
| `429` | `RATE_LIMIT_EXCEEDED` | Owner read (`120/15m`) or write (`30/15m`) limit exceeded |

---

## 7. React Native Integration Notes

- No `Origin` header is required by CORS (`cors.js`).
- Send `Authorization: Bearer <accessToken>` on all `/api/v1/businesses` owner calls (`POST /`, `/mine*`). Public directory reads (`GET /`, `GET /:id`) require no auth header.
- All list responses use `{ success, message, data: { businesses, pagination } }` compatible with `FlatList` pagination.
- `logoUrl` accepts validated `http://` or `https://` URLs only (no base64/multipart uploads in Phase 4.2–4.3).

---

## 8. Public Business Directory APIs (Phase 4.3)

### 8.1 Mandatory Public Eligibility Rules
A business appears in `GET /api/v1/businesses` and `GET /api/v1/businesses/:id` **only** when all 8 conditions hold:
1. `Business.approvalStatus === "approved"`
2. `Business.isActive === true`
3. `Business.archivedAt` is `null` or absent
4. Linked `User.status === "active"`
5. Linked `User.emailVerifiedAt !== null`
6. Linked `Member` profile exists
7. Linked `Member.userId === Business.ownerUserId`
8. Linked `Member.approvalStatus === "approved"`

Ineligible or missing records return `404 BUSINESS_NOT_FOUND` on `GET /api/v1/businesses/:id` without disclosing account or moderation state.

### 8.2 Endpoints

| Method | Path | Auth | Rate Limit | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/api/v1/businesses` | Public | `60 / min` per IP | Paginated list of publicly eligible businesses |
| `GET` | `/api/v1/businesses/:id` | Public | `60 / min` per IP | Single publicly eligible business detail |

**Query parameters for `GET /api/v1/businesses` (strict allowlist — unknown keys return `400`):**
- `search` (`string`, max 80): regex-escaped case-insensitive match on `name`, `description`, or `products`.
- `category` (enum): exact match from `BUSINESS_CATEGORIES`.
- `kshetra` (enum): exact match from `INDORE_KSHETRAS`.
- `product` (`string`, max 80): regex-escaped case-insensitive match on `products`.
- `page` (`integer`, default `1`, `1..10000`).
- `limit` (`integer`, default `20`, `1..50`).
- `sortBy` (`createdAt` \| `name`, default `createdAt`).
- `sortOrder` (`asc` \| `desc`, default `desc`).

### 8.3 Public Privacy Rules & Response Example
- Conditional `$project` in MongoDB **and** explicit `formatPublicBusiness()` ensure:
  - `address` is included **only** when `visibility.showAddress === true`.
  - `businessPhone` is included **only** when `visibility.showBusinessPhone === true`.
  - `whatsappNumber` is included **only** when `visibility.showWhatsappNumber === true`.
  - `owner` exposes safe summary only (`fullName`, `gotra`, `kshetra`, optional `profilePhoto` respecting `showProfilePhoto`).
  - **Never exposed:** `ownerUserId`, `ownerMemberId`, hidden contacts, personal `Member.mobile`, `email`, `homeAddress`, `homeMapUrl`, passwords, tokens, OTP hashes, `approvalReviewedBy`, `rejectionReason`, `approvalStatus`, `archivedAt`, `qrCodeValue`, `migratedFromMemberId`, `activeBusinessCount`, or `isActive`.

```json
{
  "success": true,
  "message": "Businesses directory retrieved successfully",
  "data": {
    "businesses": [
      {
        "id": "676a6b8c4e1a2b3c4d5e6f80",
        "name": "Laddha Silk Emporium",
        "designation": "Founder & Partner",
        "category": "Textiles & Garments",
        "kshetra": "Annapurna",
        "description": "Wholesale Chanderi and Maheshwari sarees",
        "address": "Shop 24, M.T. Cloth Market, Indore",
        "mapUrl": "https://maps.google.com/?q=MT+Cloth+Market+Indore",
        "website": "https://example.com",
        "logoUrl": "https://example.com/logo.png",
        "products": ["Chanderi Sarees", "Maheshwari Handloom"],
        "isPrimary": false,
        "owner": {
          "fullName": "Rajat Laddha",
          "gotra": "Laddha (Maheshwari)",
          "kshetra": "Annapurna"
        },
        "createdAt": "2026-12-28T04:40:00.000Z"
      }
    ],
    "pagination": {
      "page": 1,
      "limit": 20,
      "total": 1,
      "totalPages": 1,
      "hasNextPage": false,
      "hasPrevPage": false
    }
  }
}
```

### 8.4 Index & Rate-Limit Notes
- Added Mongoose index declaration `{ approvalStatus: 1, isActive: 1, archivedAt: 1, createdAt: -1 }` for default public listing sort (not created in live Atlas yet).
- Public directory limiter uses `BUSINESS_DIRECTORY_RATE_LIMIT_WINDOW_MS` (default `60000`) and `BUSINESS_DIRECTORY_RATE_LIMIT_MAX` (default `60` per IP) with the default **in-memory store** (single Node.js instance only; Redis required before horizontal scaling).
