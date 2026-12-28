# MConnect Authentication API Documentation (Email OTP — Gmail SMTP / Nodemailer)

> **Base Prefix:** `/api/v1/auth`  
> **Authentication:** Email OTP via **Gmail SMTP (`smtp.gmail.com:587`, STARTTLS)** using **Nodemailer** · CSPRNG 6-digit OTP (HMAC-SHA256 hashed) · HS256 JWT Access Token · Atomically Rotating HttpOnly Refresh Cookie  
> **Status:** Implemented and verified with mocked SMTP transport tests. **Live email delivery requires valid `SMTP_USER`, `SMTP_PASS` (Gmail App Password), and `SMTP_FROM_EMAIL` in `.env`.**

---

## 1. Architecture & Configuration Status

| Component | Status | Requires Credentials? |
| :--- | :--- | :--- |
| Mongoose Models (`users`, `otp_sessions`, `refresh_tokens`) | Implemented | MongoDB Atlas `MONGODB_URI` (live verified) |
| Email Normalization & Zod Validation | Implemented | No |
| CSPRNG 6-Digit OTP (`crypto.randomInt`) & HMAC-SHA256 Hashing | Implemented | Uses `OTP_HASH_SECRET` or `JWT_REFRESH_SECRET` |
| Gmail SMTP Service (`email.service.js`, Nodemailer STARTTLS) | Implemented | **Yes** (`SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM_EMAIL`) |
| JWT Access Token (HS256, `issuer`, `audience`, `exp`, 15m TTL) | Implemented | **Yes** (`JWT_ACCESS_SECRET`, configured in `.env`) |
| Atomically Rotating Refresh Token & Reuse Detection (30d TTL) | Implemented | **Yes** (`JWT_REFRESH_SECRET`, configured in `.env`) |
| Auth & RBAC Middlewares (`authenticate`, `authorizeRoles`) | Implemented | Uses JWT + live `User` DB lookup |
| One-Time Admin Bootstrap Script (`bootstrap-admin.js`) | Implemented | `MONGODB_URI`, `ADMIN_BOOTSTRAP_EMAIL`, `ADMIN_BOOTSTRAP_SECRET` |

---

## 2. Authentication Flow & Email OTP Lifecycle

```mermaid
sequenceDiagram
    participant C as Next.js Client
    participant API as Express Backend (/api/v1/auth)
    participant SMTP as Gmail SMTP (smtp.gmail.com:587 STARTTLS)
    participant DB as MongoDB Atlas

    C->>API: POST /send-otp { email, purpose }
    API->>API: Validate & normalize email, check IP/email rate limits & resend cooldown
    API->>API: Generate CSPRNG 6-digit OTP & HMAC-SHA256(email:purpose:code)
    API->>SMTP: sendMail() over STARTTLS
    SMTP-->>API: { messageId }
    API->>DB: Expire older pending sessions & insert otp_sessions (otpHash ONLY)
    API-->>C: 200 Generic success { purpose, expiresInSeconds, resendCooldownSeconds }

    C->>API: POST /verify-otp { email, code, purpose, mobile? }
    API->>DB: Fetch latest pending session (check expiry & maxAttempts)
    API->>DB: Atomically increment attempts ($inc: 1)
    API->>API: Constant-time HMAC-SHA256 verification (timingSafeEqual)
    API->>DB: Atomically consume pending -> approved
    alt purpose === "registration"
        API->>DB: Create users doc (role: community_member, emailVerifiedAt: now, mobileVerifiedAt: null)
    else purpose === "login"
        API->>DB: Load existing users doc & reject blocked
    end
    API->>DB: Store HMAC-SHA256 hash in refresh_tokens (new familyId)
    API-->>C: 200 { accessToken, user } + Set-Cookie: mconnect_refresh_token (HttpOnly)
```

### OTP Security Rules
- **CSPRNG Generation:** Uses `crypto.randomInt(0, 1_000_000).toString().padStart(6, "0")` — zero modulo bias.
- **Hashed Storage Only:** `otp_sessions.otpHash` stores `HMAC-SHA256(secret, "${email}:${purpose}:${code}")`. Plaintext OTP is **never** stored in MongoDB, logged, or returned in API responses.
- **Constant-Time Verification:** Uses `crypto.timingSafeEqual` on equal-length Buffers.
- **Expiry:** Default `300s` (5 minutes) via `OTP_SESSION_TTL_SECONDS`, enforced both in application logic and via MongoDB TTL index (`expireAfterSeconds: 0`).
- **Max Attempts:** Default `5` via `OTP_MAX_ATTEMPTS`, atomically reserved before hash comparison (`attempts < maxAttempts`).
- **Resend Cooldown:** Default `60s` via `OTP_RESEND_COOLDOWN_SECONDS`, checked across all purposes for that email.
- **Rate Limiting:** Both `/send-otp` and `/verify-otp` apply IP rate limiting (`OTP_RATE_LIMIT_MAX_IP`) and normalized-email rate limiting (`OTP_RATE_LIMIT_MAX_EMAIL`).
- **Atomic Replay Protection:** Once verified, `status` transitions atomically from `pending → approved`.
- **Delivery Failure Safety:** SMTP auth failures, timeouts, or 4xx/5xx responses return safe `502`/`503` errors without exposing credentials, OTPs, or invalidating the user's prior pending session.
- **Mobile Verification Honesty:** Optional `mobile` collected during registration is stored normalized to E.164 (`+91XXXXXXXXXX`) with **`mobileVerifiedAt: null`**.

---

## 3. Token & Cookie Lifecycle

Unchanged from hardened Phase 2:
- **Access Token:** Short-lived `HS256` JWT (`15m`), enforces `issuer`, `audience`, `ignoreExpiration: false`, non-empty string `sub`, numeric `exp`, and `typ: "access"`. Keep **in memory only** on the frontend.
- **Refresh Token:** Opaque 48-byte random token stored **only as HMAC-SHA256 hash** in `refresh_tokens` (`30d` TTL), delivered strictly via `HttpOnly`, `SameSite`, `Secure` (prod) cookie `mconnect_refresh_token` scoped to `/api/v1/auth`.
- **Atomic Rotation & Reuse Detection:** Single-document conditional `findOneAndUpdate` ensures at most one concurrent caller can claim an active token. Reused/concurrent replay flags `reuseDetectedAt` and revokes the entire `familyId`, clears the cookie, and returns `401 REFRESH_TOKEN_REUSED`.
- **Automatic Cookie Clearing on Auth Failure:** Any `refresh` error clears `mconnect_refresh_token`.

---

## 4. API Endpoints & Examples

### Standardized Envelopes
- **Success:** `{ "success": true, "message": "...", "data": { ... } }`
- **Error:** `{ "success": false, "message": "...", "code": "ERROR_CODE" }`

### 4.1 `POST /api/v1/auth/send-otp`
Request:
```json
{
  "email": "member@example.com",
  "purpose": "registration"
}
```
Response (`200`):
```json
{
  "success": true,
  "message": "If the email address is valid, a verification code has been sent.",
  "data": {
    "purpose": "registration",
    "expiresInSeconds": 300,
    "resendCooldownSeconds": 60
  }
}
```
Errors: `400 VALIDATION_ERROR`, `429 OTP_RATE_LIMITED` / `OTP_RESEND_COOLDOWN`, `502 EMAIL_PROVIDER_ERROR`, `503 EMAIL_PROVIDER_NOT_CONFIGURED` / `EMAIL_PROVIDER_ERROR` / `EMAIL_PROVIDER_TIMEOUT` / `AUTH_NOT_CONFIGURED`.

### 4.2 `POST /api/v1/auth/verify-otp`
Request (`mobile` is optional and stored unverified):
```json
{
  "email": "member@example.com",
  "code": "482910",
  "purpose": "registration",
  "mobile": "9826099881"
}
```
Response (`200`) + `Set-Cookie: mconnect_refresh_token=...; HttpOnly; Path=/api/v1/auth`:
```json
{
  "success": true,
  "message": "Registration successful",
  "data": {
    "accessToken": "<jwt>",
    "expiresIn": "15m",
    "expiresInSeconds": 900,
    "isNewUser": true,
    "user": {
      "id": "676a6b8c4e1a2b3c4d5e6f70",
      "email": "member@example.com",
      "emailVerifiedAt": "2026-12-24T09:30:00.000Z",
      "mobile": "+919826099881",
      "mobileVerifiedAt": null,
      "role": "community_member",
      "status": "active"
    }
  }
}
```

### 4.3 `POST /api/v1/auth/refresh`, `GET /api/v1/auth/me`, `POST /api/v1/auth/logout`
Unchanged (`credentials: "include"` required on cross-origin Next.js requests; `Authorization: Bearer <accessToken>` on `/me`).

---

## 5. Gmail SMTP Setup (Free — No Paid Email Service)

1. Enable **2-Step Verification** on your Google account.
2. Go to **Google Account → Security → App Passwords** and create an App Password for `MConnect`.
3. Add the following to `F:\mconnect\backend\.env` (never commit `.env`):
   ```env
   SMTP_HOST=smtp.gmail.com
   SMTP_PORT=587
   SMTP_SECURE=false
   SMTP_USER=your-gmail-address@gmail.com
   SMTP_PASS=your_16_char_app_password
   SMTP_FROM_EMAIL=your-gmail-address@gmail.com
   ```
   - `SMTP_SECURE=false` on port `587` activates **STARTTLS** (`requireTLS: true` is enforced by `email.service.js`).
   - Do **not** use your regular Gmail password.
4. Restart `npm run dev` and confirm `GET /api/v1/health` reports:
   `"providers": { "smtpEmail": { "configured": true } }`.

---

## 6. One-Time First Admin Bootstrap Procedure

```powershell
cd F:\mconnect\backend
$env:ADMIN_BOOTSTRAP_EMAIL="admin@yourdomain.com"
$env:ADMIN_BOOTSTRAP_SECRET="<random-secret-at-least-24-chars>"
# Optional unverified mobile: $env:ADMIN_BOOTSTRAP_MOBILE="+91XXXXXXXXXX"
npm run bootstrap:admin
```
Clear temporary env vars afterward:
```powershell
Remove-Item Env:ADMIN_BOOTSTRAP_EMAIL, Env:ADMIN_BOOTSTRAP_SECRET, Env:ADMIN_BOOTSTRAP_MOBILE -ErrorAction SilentlyContinue
```
