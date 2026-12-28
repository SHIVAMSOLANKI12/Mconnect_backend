# MConnect Backend API

Production-oriented **Node.js + Express.js + MongoDB Atlas (Mongoose)** backend for **MConnect – ABMM Digital Card & Community Vyapar** (Indore Maheshwari Samaj Directory).

> **Phase 6.0 Status:** Core backend, Email OTP Auth (**Gmail SMTP / Nodemailer**), Member Directory, Business/Vyapar CRUD & Moderation, QR Code Lifecycle, Explicit QR Scan Tracking, Owner & Super Admin Analytics, Durable Notification Infrastructure (worker disabled by default), Security Remediation (Phase 5.5.1), Dependency Migration (Mongoose 9 / MongoDB driver 7 / Zod 4 / Vitest 4), and Controlled Live Atlas Verification (Phase 5.6) are complete.
> See [BACKEND_RELEASE_HANDOVER.md](./BACKEND_RELEASE_HANDOVER.md) for the consolidated API handover, production env checklist, and deployment guide.

---

## Tech Stack

- **Runtime:** Node.js `>=20.19.0` (ES Modules — `"type": "module"`)
- **Framework:** Express.js `4.x`
- **Database:** MongoDB Atlas via Mongoose `9.x` (`mongodb` driver `7.x`)
- **Auth & Providers:** Nodemailer (Gmail SMTP STARTTLS on port 587 for Email OTP & notification emails), Node.js `crypto` (CSPRNG OTP + HMAC-SHA256), `jsonwebtoken` (HS256), `cookie-parser` (HttpOnly refresh cookies)
- **Validation:** Zod `4.x`
- **Security & Ops:** Helmet, CORS (env-driven with credentials), `express-rate-limit` (in-memory; Redis required for horizontal scaling), JSON body size limits
- **Logging:** Pino (NDJSON in production, secret/OTP/QR redaction)
- **API Docs:** Swagger / OpenAPI `3.0.3` (`swagger-jsdoc` + `swagger-ui-express`)
- **Testing:** Vitest `4.x` + Supertest

---

## Folder Structure

```text
backend/
├── src/
│   ├── config/           # env validation, MongoDB connection, CORS, logger, Swagger
│   ├── constants/        # Domain enums, roles, OTP statuses, HTTP status codes
│   ├── controllers/      # health.controller.js, auth.controller.js
│   ├── docs/             # Reserved for future OpenAPI specs / module docs
│   ├── jobs/             # Reserved for background jobs
│   ├── middlewares/      # requestLogger, rateLimiter, authenticate, authorizeRoles, notFound, errorHandler
│   ├── models/           # User.js, OtpSession.js, RefreshToken.js
│   ├── routes/           # index.js, health.routes.js, auth.routes.js
│   ├── scripts/          # bootstrap-admin.js (protected one-time CLI bootstrap)
│   ├── services/         # email.service.js, token.service.js, auth.service.js, member.service.js
│   ├── tests/            # Vitest + Supertest test suite (Phase 1 + Phase 2)
│   ├── utils/            # AppError, asyncHandler, phone, duration, response
│   ├── validators/       # auth.validator.js
│   ├── app.js            # Express application factory (supports DI for tests)
│   └── server.js         # Entry point (env check, DB connect, graceful shutdown)
├── .env.example          # Placeholder environment variables (copy to .env)
├── .gitignore
├── package.json
├── vitest.config.js
├── AUTHENTICATION_API.md
├── BACKEND_ARCHITECTURE.md
├── FRONTEND_BACKEND_INTEGRATION_PLAN.md
└── README.md
```

---

## Windows Setup Instructions (PowerShell)

### 1. Navigate to the backend directory
```powershell
cd F:\mconnect\backend
```

*(Note: The active workspace is `F:\mconnect`; `D:\mconnect` does not exist on this workstation.)*

### 2. Install dependencies
```powershell
npm install
```

### 3. Configure environment variables
Copy `.env.example` to `.env` and fill in your values (never commit `.env`):
```powershell
Copy-Item .env.example .env
```

Generate strong random JWT secrets:
```powershell
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

In **development**, leaving MongoDB or SMTP blank will still start the server with explicit warnings and truthful status on `/api/v1/health`.
In **production (`NODE_ENV=production`)**, `MONGODB_URI`, `JWT_ACCESS_SECRET` (>= 32 chars), `JWT_REFRESH_SECRET` (>= 32 chars, distinct), `OTP_HASH_SECRET` (>= 32 chars, dedicated), `QR_SCAN_HMAC_SECRET` (>= 32 chars, dedicated), `QR_PUBLIC_BASE_URL` (HTTPS), and SMTP credentials (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM_EMAIL`) are strictly required before accepting traffic.

### 4. Run the server
```powershell
# Development mode (auto-reloads using Node native --watch)
npm run dev

# Production mode
npm start
```

### 5. Verify endpoints
- **Health Check:** `http://localhost:5000/api/v1/health`
- **Swagger UI:** `http://localhost:5000/api/v1/docs`
- **OpenAPI JSON:** `http://localhost:5000/api/v1/docs.json`

### 6. Run tests
```powershell
npm test
```

### 7. One-time first admin bootstrap (CLI only)
See [AUTHENTICATION_API.md](./AUTHENTICATION_API.md#7-one-time-first-admin-bootstrap-procedure) for exact PowerShell steps (`npm run bootstrap:admin`).

---

## Active Endpoints (Phase 1 + Phase 2)

| Method | Path | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/v1/health` | Public | Service, DB connection, and provider config status |
| `POST` | `/api/v1/auth/send-otp` | Public | Send 6-digit Email OTP via Gmail SMTP (IP + email rate-limited + cooldown) |
| `POST` | `/api/v1/auth/verify-otp` | Public | Verify OTP, register/login user, set HttpOnly refresh cookie |
| `POST` | `/api/v1/auth/refresh` | Refresh Cookie | Rotate refresh token & issue new access token (reuse detection) |
| `GET` | `/api/v1/auth/me` | Bearer JWT | Return authenticated user's safe profile |
| `POST` | `/api/v1/auth/logout` | Refresh Cookie | Revoke current refresh token & clear cookie |
| `GET` | `/api/v1/members/me` | Bearer JWT + Verified Email | Get authenticated user's own member profile |
| `POST` | `/api/v1/members/profile` | Bearer JWT + Verified Email | Create authenticated user's member profile |
| `PATCH` | `/api/v1/members/profile` | Bearer JWT + Verified Email | Update permitted fields on own member profile |
| `GET` | `/api/v1/members` | Public (rate-limited) | Search, filter, sort & paginate public community members |
| `GET` | `/api/v1/members/:id` | Public (rate-limited) | Get public member card details (approved, active & verified only) |
| `POST` | `/api/v1/members/profile/resubmit` | Bearer JWT + Verified Email | Resubmit a rejected profile back to `pending` |
| `GET` | `/api/v1/admin/dashboard/stats` | `directory_admin` + Verified Email | Member & non-admin blocked account counts |
| `GET` | `/api/v1/admin/members` | `directory_admin` + Verified Email | List/filter all members (no `homeAddress`) |
| `GET` | `/api/v1/admin/members/:id` | `directory_admin` + Verified Email | Member moderation view + safe linked account summary |
| `PATCH` | `/api/v1/admin/members/:id/approval` | `directory_admin` + Verified Email | Approve/reject member (transactional + audited) |
| `PATCH` | `/api/v1/admin/members/:id/account-status` | `directory_admin` + Verified Email | Block/unblock account + revoke sessions (transactional + audited) |
| `PATCH` | `/api/v1/admin/members/:id` | `directory_admin` + Verified Email | Edit permitted fields only — no `mobile`/`role`/`homeAddress` (transactional + audited) |
| `GET` | `/api/v1/admin/audit-logs` | `directory_admin` + Verified Email | Read-only append-only audit log trail |

---

## Documentation

- [BACKEND_RELEASE_HANDOVER.md](./BACKEND_RELEASE_HANDOVER.md) — **Consolidated Phase 6.0 API handover, production env checklist, deployment guide & mobile integration checklist.**
- [QR_SCAN_INTEGRATION.md](./QR_SCAN_INTEGRATION.md) — QR scan tracking, owner analytics & notification preferences integration.
- [ADMIN_QR_ANALYTICS_INTEGRATION.md](./ADMIN_QR_ANALYTICS_INTEGRATION.md) — Super Admin QR analytics & notification monitoring API.
- [MEMBER_API.md](./MEMBER_API.md) — Member model, privacy matrix, profile endpoints, and frontend compatibility notes.
- [AUTHENTICATION_API.md](./AUTHENTICATION_API.md) — OTP, JWT, cookies, Gmail SMTP setup, admin bootstrap, frontend contract.
- [BACKEND_ARCHITECTURE.md](./BACKEND_ARCHITECTURE.md) — Module layout, database collections, `users` vs `members` separation, security pipeline.
- [FRONTEND_BACKEND_INTEGRATION_PLAN.md](./FRONTEND_BACKEND_INTEGRATION_PLAN.md) — Audit endpoint mapping to `/api/v1/...`, role mapping, and integration rollout.
