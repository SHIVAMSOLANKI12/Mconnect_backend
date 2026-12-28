# MConnect Member Profile & Directory API Documentation (Phase 3.1 + 3.2)

> **Base Prefix:** `/api/v1/members`  
> **Phase 3.1 (Authenticated Own Profile):** `/me`, `/profile`, `/profile/resubmit` — requires valid Bearer HS256 JWT + verified email.  
> **Phase 3.2 (Public Community Directory):** `/`, `/:id` — public rate-limited read endpoints returning ONLY **approved**, active, email-verified accounts with strict privacy projection.  
> **Phase 3.4 (Admin Moderation):** See `ADMIN_API.md` for `/api/v1/admin/*`.  
> **Not included yet:** Shops/Vyapar and QR Scanning APIs.

---

## 1. Separation of `users` and `members`

- **`users` (Phase 2):** Authentication identity (`email`, `emailVerifiedAt`, optional unverified `mobile`, `role`, `status`, `lastLoginAt`).
- **`members` (Phase 3.1):** Community directory & Digital Card profile linked to `users` via unique immutable `userId`.
- No passwords, tokens, OTP hashes, roles, or authentication email credentials are duplicated in `members`.

---

## 2. Privacy & Field Classification Matrix

| Field | Type | Owner View (`/me`) | Future Public Directory (`formatPublicMemberProfile`) |
| :--- | :--- | :--- | :--- |
| `id` | `string` | Returned | Returned |
| `fullName` | `string` (required, 2–120) | Returned | Returned |
| `gotra` | `string` (required, 2–80) | Returned | Returned |
| `kshetra` | enum (9 Indore Kshetras) | Returned | Returned |
| `abmmId` | `string \| null` (sparse unique) | Returned | Returned |
| `cardTheme` | enum (4 themes) | Returned | Returned |
| `profilePhoto` | `http/https` URL | Returned | Returned only if `visibility.showProfilePhoto === true` |
| `business` | extensible subdocument | Returned | Returned only if `visibility.showBusinessInfo === true` |
| **`mobile`** | E.164 Indian mobile (optional) | Returned | **Hidden unless `visibility.showMobile === true` AND user's mobile is verified** (`mobileVerifiedAt !== null`) |
| **`homeAddress`** | `string` (optional, max 300) | Returned | **NEVER exposed in public directory** |
| **`homeMapUrl`** | `http/https` URL (optional) | Returned | **NEVER exposed in public directory** |
| **`email`** | Lives on `users` only | Not duplicated | **Never exposed** |
| **`userId`** | `ObjectId` ref `User` | Internal link only | **Never exposed** |
| `visibility` | `{ showMobile, showHomeAddress, showBusinessInfo, showProfilePhoto }` | Returned | Not exposed |

DB-level safety: `mobile`, `homeAddress`, and `homeMapUrl` use `select: false` on the Mongoose schema so accidental unfiltered queries cannot leak private fields.

---

## 3. Exact Allowed `kshetra` Enum Values (9)

`Annapurna`, `Balaji`, `Bijasan`, `Dakshin`, `Hiway`, `Madhya`, `Meghdoot`, `Poorvi`, `Sanyogeetaganj`

---

## 4. Implemented Endpoints

### 4.1 `GET /api/v1/members/me`
Returns the authenticated user's own member profile.

- **Auth:** `Authorization: Bearer <accessToken>` + verified email.
- **Success (`200 OK`):**
  ```json
  {
    "success": true,
    "message": "Member profile retrieved successfully",
    "data": {
      "profile": {
        "id": "676a6b8c4e1a2b3c4d5e6f71",
        "fullName": "Rajat Laddha",
        "gotra": "Laddha (Maheshwari)",
        "kshetra": "Annapurna",
        "abmmId": "ABMM-MP-2024-8891",
        "mobile": "+919826099881",
        "homeAddress": "42, Usha Nagar Extension, Indore",
        "homeMapUrl": "https://maps.google.com/?q=Annapurna+Road+Indore",
        "profilePhoto": "",
        "cardTheme": "royal-gold-navy",
        "business": {
          "name": "Laddha Textiles & Trading Co.",
          "designation": "Founder & Managing Director",
          "category": "Textiles & Garments",
          "address": "Shop 24, M.T. Cloth Market, Indore, MP",
          "mapUrl": "https://maps.google.com/?q=MT+Cloth+Market+Indore",
          "website": "https://laddhatextiles.example.com",
          "products": ["Chanderi Silk Sarees", "Maheshwari Handloom"]
        },
        "visibility": {
          "showMobile": false,
          "showHomeAddress": false,
          "showBusinessInfo": true,
          "showProfilePhoto": true
        },
        "createdAt": "2026-12-24T10:15:00.000Z",
        "updatedAt": "2026-12-24T10:15:00.000Z"
      }
    }
  }
  ```
- **Errors:** `401 MISSING_ACCESS_TOKEN` / `INVALID_ACCESS_TOKEN` / `ACCESS_TOKEN_EXPIRED`, `403 EMAIL_VERIFICATION_REQUIRED` / `ACCOUNT_BLOCKED`, `404 MEMBER_PROFILE_NOT_FOUND`.

### 4.2 `POST /api/v1/members/profile`
Creates the authenticated user's single member profile. `userId` is taken strictly from the verified JWT. Duplicate profiles and forbidden fields (`userId`, `role`, `status`, `email`, `emailVerifiedAt`, `mobileVerifiedAt`, `_id`, `id`) are rejected.

- **Request Body:**
  ```json
  {
    "fullName": "Rajat Laddha",
    "gotra": "Laddha (Maheshwari)",
    "kshetra": "Annapurna",
    "abmmId": "ABMM-MP-2024-8891",
    "mobile": "9826099881",
    "homeAddress": "42, Usha Nagar Extension, Indore",
    "cardTheme": "royal-gold-navy",
    "business": {
      "name": "Laddha Textiles & Trading Co.",
      "category": "Textiles & Garments",
      "products": ["Chanderi Silk Sarees"]
    }
  }
  ```
- **Success (`201 Created`):** Same `{ success, message, data: { profile } }` envelope.
- **Errors:** `400 VALIDATION_ERROR`, `401`, `403`, `409 MEMBER_PROFILE_EXISTS` / `ABMM_ID_ALREADY_EXISTS`.

### 4.3 `PATCH /api/v1/members/profile`
Updates only permitted fields on the authenticated user's own profile. Supports partial nested updates for `business` and `visibility` using dot-notation so sibling fields are preserved. Setting `abmmId` or `mobile` to `null` or `""` safely unsets the field.

- **Request Body Example:**
  ```json
  {
    "cardTheme": "heritage-maroon",
    "business": {
      "designation": "Managing Partner"
    },
    "visibility": {
      "showMobile": true
    }
  }
  ```
- **Success (`200 OK`):** Same `{ success, message, data: { profile } }` envelope.
- **Errors:** `400 VALIDATION_ERROR`, `401`, `403`, `404 MEMBER_PROFILE_NOT_FOUND`, `409 ABMM_ID_ALREADY_EXISTS`.

### 4.4 `GET /api/v1/members` (Public Community Directory — Phase 3.2)
Returns paginated public member profiles belonging strictly to **active, email-verified** users. Unknown query parameters are rejected (`400 VALIDATION_ERROR`).

| Query Param | Type | Default | Constraints |
| :--- | :--- | :--- | :--- |
| `search` | `string` | — | Max 80 chars; case-insensitive regex-escaped match on `fullName` |
| `gotra` | `string` | — | Max 80 chars; exact case-insensitive regex-escaped match on `gotra` |
| `kshetra` | enum | — | One of the 9 exact Indore Kshetras |
| `businessCategory` | enum | — | One of the 10 business categories |
| `page` | integer | `1` | `1..10000` |
| `limit` | integer | `20` | `1..50` |
| `sortBy` | enum | `createdAt` | `fullName`, `kshetra`, `gotra`, `createdAt` |
| `sortOrder` | enum | `desc` | `asc`, `desc` |

- **Example Request:** `GET /api/v1/members?kshetra=Annapurna&businessCategory=Textiles+%26+Garments&page=1&limit=20&sortBy=fullName&sortOrder=asc`
- **Success (`200 OK`):**
  ```json
  {
    "success": true,
    "message": "Members directory retrieved successfully",
    "data": {
      "members": [
        {
          "id": "676a6b8c4e1a2b3c4d5e6f71",
          "fullName": "Rajat Laddha",
          "gotra": "Laddha (Maheshwari)",
          "kshetra": "Annapurna",
          "abmmId": "ABMM-MP-2024-8891",
          "cardTheme": "royal-gold-navy",
          "business": {
            "name": "Laddha Textiles & Trading Co.",
            "designation": "Founder & Managing Director",
            "category": "Textiles & Garments",
            "address": "Shop 24, M.T. Cloth Market, Indore, MP",
            "mapUrl": "https://maps.google.com/?q=MT+Cloth+Market+Indore",
            "website": "https://laddhatextiles.example.com",
            "products": ["Chanderi Silk Sarees", "Maheshwari Handloom"]
          }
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
- **Errors:** `400 VALIDATION_ERROR`, `429 RATE_LIMIT_EXCEEDED`.

### 4.5 `GET /api/v1/members/:id` (Public Member Detail — Phase 3.2)
Returns public directory fields for a single active, email-verified member. Blocked, inactive, unverified, or missing profiles all return `404 MEMBER_NOT_FOUND` (no account-state leakage).

- **Path Param:** `:id` (valid 24-hex MongoDB ObjectId)
- **Success (`200 OK`):** `{ "success": true, "message": "Member details retrieved successfully", "data": { "member": { ...publicMember } } }`
- **Errors:** `400 INVALID_ID`, `404 MEMBER_NOT_FOUND`, `429 RATE_LIMIT_EXCEEDED`.

---

## 5. Compatibility Notes for Existing Next.js Frontend

1. **`fullName` vs `name`:** Frontend audit (`FRONTEND_DATA_MODELS.md`) uses `name`; Phase 3.1 API uses `fullName`. Map `member.fullName ↔ form.name` in frontend `src/services/api.js` when integrating Phase 6.
2. **Nested `business` vs flat fields:** Frontend audit has flat `businessName`, `designation`, `category`, `businessAddress`, `businessMapUrl`, `website`, `products[]`. Backend nests them under `profile.business.*` so future shop modules remain extensible.
3. **`email` not on `Member`:** Authenticated user's email comes from `GET /api/v1/auth/me`, not `members`.
4. **URL validation:** Only `http://` and `https://` URLs are allowed on `profilePhoto`, `homeMapUrl`, `business.mapUrl`, and `business.website`.
5. **Default Privacy:** `mobile` and `homeAddress` are hidden by default in public projections (`visibility.showMobile: false`, `visibility.showHomeAddress: false`).
