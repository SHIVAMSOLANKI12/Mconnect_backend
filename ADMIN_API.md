# MConnect Admin Member Management & Audit Log APIs (Phase 3.4)

> **Base Prefix:** `/api/v1/admin`  
> **Authentication:** Every route strictly requires:  
> 1. Valid **Bearer HS256 JWT access token** (`authenticate`)  
> 2. **Verified email** (`requireEmailVerified`)  
> 3. **`role === "directory_admin"`** (`authorizeRoles("directory_admin")`)  
> 4. Dedicated per-admin rate limiter (`120 / 15 min` reads, `60 / 15 min` writes)

---

## 1. Strict Status Separation

| Field | Collection | Allowed Values | Purpose |
| :--- | :--- | :--- | :--- |
| `status` | `users` | `active`, `blocked` | Login & API access control |
| `approvalStatus` | `members` | `pending`, `approved`, `rejected` | Public directory moderation |

- Approving/rejecting a member **never** changes `User.status`.
- Blocking/unblocking a user **never** changes `Member.approvalStatus`.
- Public directory (`GET /api/v1/members`, `/:id`) requires **all three**: `User.status === "active"`, `User.emailVerifiedAt !== null`, and `Member.approvalStatus === "approved"`.
- A rejected member can still log in, inspect `rejectionReason` via `GET /api/v1/members/me`, edit via `PATCH /api/v1/members/profile`, and resubmit via **`POST /api/v1/members/profile/resubmit`** (`rejected → pending`).

---

## 2. Transaction & Append-Only Audit Guarantees

- **Shared MongoDB Transaction Session:** Every mutating Admin operation runs inside `session.withTransaction(...)`, passing `{ session }` to **every** involved DB call (`Member`, `User`, `RefreshToken.updateMany`, and `AuditLog.create([entry], { session })`).
- **Fail-Closed:** If the `AuditLog` write fails, the entire transaction rolls back cleanly — there is **no silent fallback** that skips audit logging.
- **Strictly Append-Only:** `audit_logs` has **no** `POST`, `PUT`, `PATCH`, or `DELETE` HTTP endpoint and `admin.audit.service.js` exposes zero update/delete methods. All schema fields are `immutable: true`.
- **Safe Metadata:** `admin.audit.service.js` explicitly strips `password`, `token`, `accessToken`, `refreshToken`, `tokenHash`, `otp`, `otpHash`, `pass`, `smtpPass`, `apiKey`, `email`, `mobile`, `homeAddress`, and `homeMapUrl` from `metadata`.

---

## 3. Endpoints

| Method | Path | Purpose | Rate Limiter |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/v1/admin/dashboard/stats` | Database-derived member & blocked-account counts | Read (`120 / 15m`) |
| `GET` | `/api/v1/admin/members` | Paginated listing of all members (filters: `search`, `gotra`, `kshetra`, `businessCategory`, `approvalStatus`, `accountStatus`, `page`, `limit` max `50`, `sortBy`, `sortOrder`) | Read (`120 / 15m`) |
| `GET` | `/api/v1/admin/members/:id` | Full moderation view + safe linked `account` summary | Read (`120 / 15m`) |
| `PATCH` | `/api/v1/admin/members/:id/approval` | Approve/reject member profile (transactional + audited) | Write (`60 / 15m`) |
| `PATCH` | `/api/v1/admin/members/:id/account-status` | Block/unblock linked user (transactional + revokes refresh tokens + audited) | Write (`60 / 15m`) |
| `PATCH` | `/api/v1/admin/members/:id` | Edit permitted member fields (transactional + audited) | Write (`60 / 15m`) |
| `GET` | `/api/v1/admin/audit-logs` | Read-only paginated audit trail | Read (`120 / 15m`) |

### 3.1 `GET /api/v1/admin/dashboard/stats`
`blockedAccounts` counts **only** blocked `community_member` and `business_owner` accounts (explicitly excludes `directory_admin`).
```json
{
  "success": true,
  "message": "Admin dashboard statistics retrieved successfully",
  "data": {
    "stats": {
      "totalMembers": 10,
      "pendingMembers": 3,
      "approvedMembers": 6,
      "rejectedMembers": 1,
      "blockedAccounts": 1
    }
  }
}
```

### 3.2 `PATCH /api/v1/admin/members/:id/approval`
Request (`reason` required, 3–300 chars when `decision === "rejected"`):
```json
{
  "decision": "rejected",
  "reason": "Please provide your complete Gotra and valid ABMM ID."
}
```

### 3.3 `PATCH /api/v1/admin/members/:id/account-status`
- Self-blocking is rejected (`400 CANNOT_BLOCK_SELF`).
- Blocking another `directory_admin` is rejected (`403 CANNOT_BLOCK_ADMIN`).
- Blocking revokes all active `refresh_tokens` (`revokedReason: "account_blocked"`) inside the same transaction.
```json
{
  "status": "blocked",
  "reason": "Repeated spam submissions"
}
```

### 3.4 `PATCH /api/v1/admin/members/:id`
- **Permitted fields ONLY:** `fullName`, `gotra`, `kshetra`, `abmmId`, `profilePhoto`, `cardTheme`, `business.*`, `visibility.*` (`showHomeAddress: true` rejected).
- **Explicitly rejected:** `mobile`, `homeAddress`, `homeMapUrl`, `userId`, `role`, `status`, `email`, `emailVerifiedAt`, `mobileVerifiedAt`, `approvalStatus`, `approvalReviewedAt`, `approvalReviewedBy`, `rejectionReason`, `resubmittedAt`.
- `homeAddress` and `homeMapUrl` are **never** exposed in Admin listing or detail responses.

---

## 4. First Admin Provisioning (CLI Only)

No public API creates or elevates a `directory_admin`. Use the one-time CLI bootstrap script:
```powershell
cd F:\mconnect\backend
$env:ADMIN_BOOTSTRAP_EMAIL="admin@yourdomain.com"
$env:ADMIN_BOOTSTRAP_SECRET="<random-secret-at-least-24-chars>"
npm run bootstrap:admin
```
The admin must then verify their email via Gmail SMTP Email OTP login before accessing `/api/v1/admin/*`.

---

## 5. Existing Data Migration Note
No auto-approval migration is ever executed automatically. Before deploying to any database with pre-existing `members` lacking `approvalStatus`, inspect `{ approvalStatus: { $exists: false } }` first and explicitly approve any backfill (setting missing values to `"pending"`).

---

## 6. Admin Business Moderation APIs (Phase 4.4)

Mounted under `/api/v1/admin/businesses` inside `createAdminRouter`, inheriting the exact same middleware chain (`authenticate` → `requireEmailVerified` → `authorizeRoles("directory_admin")`) and shared per-admin read (`120/15m`) / write (`60/15m`) rate limiters.

| Method | Path | Rate Limiter | Purpose |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/v1/admin/businesses` | Read (`120 / 15m`) | Paginated business list (filters: `search` name/owner, `category`, `kshetra`, `approvalStatus`, `isActive`, `page`, `limit` max `50`, `sortBy`, `sortOrder`) |
| `GET` | `/api/v1/admin/businesses/:id` | Read (`120 / 15m`) | Full moderation view including business contacts, visibility, owner summary, account status, and previous moderation metadata (`approvalReviewedAt`, `approvalReviewedBy`, `rejectionReason`, `resubmittedAt`; never exposes secrets, personal `Member.mobile`, `homeAddress`, or `homeMapUrl`) |
| `PATCH` | `/api/v1/admin/businesses/:id/approval` | Write (`60 / 15m`) | Approve/reject (`pending → approved\|rejected`, `approved → rejected`, `rejected → approved`). Same-state returns `409`. Server assigns `approvalReviewedAt` & `approvalReviewedBy`; clears `rejectionReason` on approve; requires 3–300 char `reason` on reject. |
| `PATCH` | `/api/v1/admin/businesses/:id/account-status` | Write (`60 / 15m`) | Business-level archive/restore (`{ "status": "archived" \| "active", "reason"?: "..." }`). Never alters `User.status` or `Member.approvalStatus`. Idempotent; enforces max 10 active businesses per owner on restore (`409 BUSINESS_LIMIT_REACHED`). |
| `PATCH` | `/api/v1/admin/businesses/:id` | Write (`60 / 15m`) | Edit permitted directory fields (excludes ownership, phones, reviewer, moderation, archive, QR, counters, migration). Uses semantic comparison: unchanged major fields preserve `approved` and produce no audit entry; actual major-field changes reset `approved → pending` (preserving `resubmittedAt` and recording all reset fields in `AuditLog.changedFields`). |
| `GET` | `/api/v1/admin/businesses/:id/audit-logs` | Read (`120 / 15m`) | Append-only audit logs scoped to the requested Business target (`BUSINESS_APPROVED`, `BUSINESS_REJECTED`, `BUSINESS_ARCHIVED`, `BUSINESS_RESTORED`, `BUSINESS_UPDATED_BY_ADMIN`). |

### Archived Business Moderation Behavior
- Admins **may** approve or reject an archived (`isActive: false`) business via `PATCH /api/v1/admin/businesses/:id/approval`.
- Changing `approvalStatus` does **not** automatically restore an archived business (`isActive` remains `false`).
- Archived businesses remain **excluded from the public directory** even if `approvalStatus === "approved"`, until explicitly restored.
- Restoring an archived business (`PATCH /api/v1/admin/businesses/:id/account-status` with `{ "status": "active" }`) still enforces the owner's maximum of **10 active businesses** (`409 BUSINESS_LIMIT_REACHED`).

### Transaction & Lock-Order Guarantees
- Every mutating endpoint runs inside a single MongoDB transaction passing `{ session }` to every query/write and failing closed if `AuditLog.create([entry], { session })` fails.
- Archive/restore strictly follow **`Member → Business → AuditLog`** lock order, reusing Phase 4.2 `Member.activeBusinessCount`.
- `businessPhone` and `whatsappNumber` are stripped recursively from `AuditLog.metadata`.
- Live MongoDB Atlas smoke testing for Phases 4.2–4.4 is deferred to Phase 4.5.
