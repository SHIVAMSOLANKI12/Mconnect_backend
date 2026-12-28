# MConnect Frontend–Backend Integration Plan

> **Audit Basis:** Mapped from `FRONTEND_STRUCTURE.md`, `FRONTEND_API_REQUIREMENTS.md`, `FRONTEND_DATA_MODELS.md`, and `FRONTEND_INTEGRATION_REPORT.md`.  
> **Rule:** The existing Next.js frontend is **not modified** in Phase 1 or Phase 2.

---

## 1. Endpoint Mapping Table (Audit Contract → `/api/v1`)

| Frontend Screen / Modal | Audit Contract Path | Backend Path | Method | Status |
| :--- | :--- | :--- | :--- | :--- |
| System Health | — | `/api/v1/health` | `GET` | **Implemented (Phase 1)** |
| Login Modal – Send OTP | `/api/auth/send-otp` | `/api/v1/auth/send-otp` | `POST` | **Implemented (Phase 2)** |
| Login Modal – Verify OTP | `/api/auth/verify-otp` | `/api/v1/auth/verify-otp` | `POST` | **Implemented (Phase 2)** |
| Session Refresh | — | `/api/v1/auth/refresh` | `POST` | **Implemented (Phase 2)** |
| Session Hydration (`AuthProvider`) | `/api/auth/me` | `/api/v1/auth/me` | `GET` | **Implemented (Phase 2)** |
| Logout | `/api/auth/logout` | `/api/v1/auth/logout` | `POST` | **Implemented (Phase 2)** |
| Own Member Profile (Get) | — | `/api/v1/members/me` | `GET` | **Implemented (Phase 3.1)** |
| Own Member Profile (Create) | — | `/api/v1/members/profile` | `POST` | **Implemented (Phase 3.1)** |
| Own Member Profile (Update) | — | `/api/v1/members/profile` | `PATCH` | **Implemented (Phase 3.1)** |
| Directory Home (`All`, `Members`) | `/api/members` | `/api/v1/members` | `GET` | **Implemented (Phase 3.2)** |
| My MConnect Card / Public Member Detail | `/api/members/:id` | `/api/v1/members/:id` | `GET` | **Implemented (Phase 3.2)** |
| Join Directory Modal | `/api/members` | `/api/v1/members` | `POST` | Planned (Phase 3) |
| Edit Member / Card Theme Update | `/api/members/:id` | `/api/v1/members/:id` | `PATCH` | Planned (Phase 3) |
| Member Delete (Admin) | `/api/members/:id` | `/api/v1/members/:id` | `DELETE` | Planned (Phase 3) |
| Directory Home (`All`, `Shops`) | `/api/shops` | `/api/v1/shops` | `GET` | Planned (Phase 3+) |
| My Businesses | `/api/shops/mine` | `/api/v1/shops/mine` | `GET` | Planned (Phase 3+) |
| Register Shop Modal | `/api/shops` | `/api/v1/shops` | `POST` | Planned (Phase 3+) |
| Edit / Delete Shop | `/api/shops/:id` | `/api/v1/shops/:id` | `PATCH` / `DELETE` | Planned (Phase 3+) |
| Shop Card Scan / QR Scanner | `/api/scans` | `/api/v1/scans` | `POST` | Planned (Phase 4) |
| Scan Alerts | `/api/scans` | `/api/v1/scans` | `GET` | Planned (Phase 4) |
| Admin Settings Load / Save / Reset | `/api/admin/settings*` | `/api/v1/admin/settings*` | `GET` / `PUT` / `POST` | Planned (Phase 5) |

---

## 2. Phase 2 Contract Alignment Notes for Frontend Developer

Important differences between the early frontend audit draft and the production-hardened Phase 2 auth contract:

1. **Identifier Field (Email OTP via Gmail SMTP / Nodemailer):** Phase 2 OTP endpoints accept `{ email, purpose }` on `send-otp` and `{ email, code, purpose, mobile? }` on `verify-otp`. Optional `mobile` is stored unverified (`mobileVerifiedAt: null`).
2. **Response Envelope:** All Phase 2 auth endpoints return:
   - Success: `{ success: true, message, data: { ... } }`
   - Error: `{ success: false, message, code }`
3. **Token Delivery (Critical Security Update):**
   - `accessToken` is returned in `data.accessToken` (15m HS256 JWT) — keep in **memory only**, send via `Authorization: Bearer <accessToken>`.
   - Refresh token is delivered **only via HttpOnly cookie** (`mconnect_refresh_token`, path `/api/v1/auth`). **Never store refresh tokens in `localStorage`.**
   - Cross-origin `fetch()` calls to `/api/v1/auth/*` must set `credentials: "include"`.
4. **Role Names:**
   - Backend roles: `community_member`, `business_owner`, `directory_admin`.
   - Map `directory_admin` → Admin UI (`isAdmin === true`); map `community_member` / `business_owner` → Member/Owner UI.
5. **No Demo OTP / 1-Click Admin Login:** Hardcoded `"1234"` OTP and client-side role switching must be removed when integrating the frontend.
6. **Registration Flow:** Calling `POST /api/v1/auth/verify-otp` with `purpose: "registration"` creates only a `users` auth record (`isNewUser: true`). Member directory profile creation will happen via Phase 3's `POST /api/v1/members`.
7. **Error Codes:** Frontend can switch cleanly on `code` (`INVALID_MOBILE_NUMBER`, `INVALID_OTP`, `OTP_EXPIRED`, `OTP_RATE_LIMITED`, `ACCOUNT_BLOCKED`, `ACCOUNT_ALREADY_EXISTS`, `AUTHENTICATION_FAILED`, `ACCESS_TOKEN_EXPIRED`, `REFRESH_TOKEN_REUSED`, `UNAUTHORIZED`, `FORBIDDEN`).

---

## 3. Recommended Phase Rollout

1. **Phase 1 (Done):** Foundation, Express, Mongoose manager, health, Swagger, Vitest.
2. **Phase 2 (Done):** Auth, Twilio Verify OTP, JWT + rotating HttpOnly refresh cookies, RBAC middleware, Resend service, one-time admin bootstrap script.
3. **Phase 3:** `members` profile CRUD linked to `users._id` + search/filtering/pagination.
4. **Phase 4:** `shops`, QR scanning, `scan_alerts`, and Resend scan-alert email dispatch (`email_logs`).
5. **Phase 5:** `admin_settings`, `audit_logs`, admin KPI endpoints.
6. **Phase 6:** Next.js frontend integration (`src/services/api.js`, `AuthContext.jsx`, removal of mocks & `localStorage` auth).
