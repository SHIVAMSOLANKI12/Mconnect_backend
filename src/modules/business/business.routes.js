import { Router } from "express";
import {
  createBusinessDirectoryRateLimiter,
  createBusinessOwnerReadRateLimiter,
  createBusinessWriteRateLimiter,
  createQrGenerateRateLimiter,
  createQrRegenerateRateLimiter,
  createQrResolveRateLimiter,
} from "../../middlewares/rateLimiter.js";
import { requireEmailVerified } from "../../middlewares/requireEmailVerified.js";
import {
  validateBody,
  validateParams,
  validateQuery,
} from "../../validators/auth.validator.js";
import { createBusinessController } from "./business.controller.js";
import {
  businessIdParamSchema,
  createBusinessSchema,
  emptyQrBodySchema,
  listMyBusinessesQuerySchema,
  listPublicBusinessesQuerySchema,
  updateBusinessSchema,
} from "./business.validator.js";

function noStore(_req, res, next) {
  res.setHeader("Cache-Control", "no-store");
  next();
}

/**
 * @openapi
 * tags:
 *   - name: Businesses (Owner)
 *     description: "Authenticated owner Business / Vyapar management APIs (Phase 4.2). Requires verified email and active account. Any authenticated community_member with an existing Member profile may own up to 10 active businesses without role escalation."
 *   - name: Businesses (Public Directory)
 *     description: "Public Business / Vyapar directory APIs (Phase 4.3). Returns ONLY approved, active, non-archived businesses belonging to active, email-verified accounts with approved Member profiles matching ownerUserId. Admin moderation endpoints belong to Phase 4.4."
 *
 * /api/v1/businesses:
 *   get:
 *     summary: List public approved businesses directory
 *     description: "Returns paginated approved, active, non-archived businesses belonging strictly to active, email-verified users with an approved matching Member profile. Supports regex-escaped search across `name`, `description`, and `products`; exact `category` and `kshetra` filters; `product` search; deterministic sorting (`createdAt`, `name`); and pagination (`limit` max 50). Address, `businessPhone`, and `whatsappNumber` are exposed ONLY when their respective visibility flag is `true`. Never exposes owner IDs, personal Member mobile/email/homeAddress, or internal moderation fields."
 *     tags: [Businesses (Public Directory)]
 *     parameters:
 *       - in: query
 *         name: search
 *         schema: { type: string, maxLength: 80 }
 *         description: Case-insensitive regex-escaped search across business name, description, and products.
 *       - in: query
 *         name: category
 *         schema:
 *           type: string
 *           enum: [Textiles & Garments, Jewellery & Gems, Hardware & Building, Electronics & IT, Grocery & Dry Fruits, Healthcare & Pharma, Food, Sweets & Cafe, Professional Services, Automobile & Transport, General Retail & Others]
 *       - in: query
 *         name: kshetra
 *         schema:
 *           type: string
 *           enum: [Annapurna, Balaji, Bijasan, Dakshin, Hiway, Madhya, Meghdoot, Poorvi, Sanyogeetaganj]
 *       - in: query
 *         name: city
 *         schema: { type: string, maxLength: 100 }
 *         description: Case-insensitive exact match on coarse business location city.
 *       - in: query
 *         name: state
 *         schema: { type: string, maxLength: 80 }
 *         description: Case-insensitive exact match on coarse business location state.
 *       - in: query
 *         name: area
 *         schema: { type: string, maxLength: 120 }
 *         description: Case-insensitive exact match on coarse business location area.
 *       - in: query
 *         name: product
 *         schema: { type: string, maxLength: 80 }
 *         description: Case-insensitive regex-escaped search against product names.
 *       - in: query
 *         name: page
 *         schema: { type: integer, minimum: 1, maximum: 10000, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 50, default: 20 }
 *       - in: query
 *         name: sortBy
 *         schema: { type: string, enum: [createdAt, name], default: createdAt }
 *       - in: query
 *         name: sortOrder
 *         schema: { type: string, enum: [asc, desc], default: desc }
 *     responses:
 *       200:
 *         description: Public businesses directory retrieved
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/PublicBusinessesListResponse' }
 *       400:
 *         description: Invalid or unknown query parameters
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       429:
 *         description: Public business directory rate limit exceeded
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *   post:
 *     summary: Create a new business listing (forces approvalStatus=pending)
 *     description: "Creates a business owned by the authenticated user and their linked Member profile. Rejects client-supplied owner IDs, approvalStatus, archive state, primary flag, QR, reviewer, or migration fields. Enforces a concurrency-safe limit of 10 active businesses per member."
 *     tags: [Businesses (Owner)]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { $ref: '#/components/schemas/CreateBusinessRequest' }
 *     responses:
 *       201:
 *         description: Business created in pending state
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/OwnerBusinessResponse' }
 *       400:
 *         description: Validation error, invalid category/Kshetra/URL/phone, or forbidden field supplied
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       401:
 *         description: Missing, invalid, or expired access token
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       403:
 *         description: Email not verified or account blocked
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: Member profile required before creating a business (`MEMBER_PROFILE_REQUIRED`)
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: Maximum active business limit reached (`BUSINESS_LIMIT_REACHED`)
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       429:
 *         description: Business write rate limit exceeded
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *
 * /api/v1/businesses/mine:
 *   get:
 *     summary: List authenticated user's own businesses
 *     description: "Returns paginated businesses belonging strictly to the authenticated user across pending, approved, and rejected states. Archived businesses are excluded unless `includeArchived=true`."
 *     tags: [Businesses (Owner)]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: includeArchived
 *         schema: { type: boolean, default: false }
 *         description: Include soft-archived businesses (`isActive=false`).
 *       - in: query
 *         name: page
 *         schema: { type: integer, minimum: 1, maximum: 10000, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 50, default: 20 }
 *       - in: query
 *         name: sortBy
 *         schema: { type: string, enum: [name, category, kshetra, approvalStatus, createdAt, updatedAt], default: createdAt }
 *       - in: query
 *         name: sortOrder
 *         schema: { type: string, enum: [asc, desc], default: desc }
 *     responses:
 *       200:
 *         description: Owner businesses retrieved
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/OwnerBusinessesListResponse' }
 *       400:
 *         description: Invalid or unknown query parameters
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       401:
 *         description: Unauthenticated
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       403:
 *         description: Email not verified or account blocked
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       429:
 *         description: Business read rate limit exceeded
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *
 * /api/v1/businesses/mine/{id}:
 *   get:
 *     summary: Get full owner view of one business
 *     description: "Returns owner-only contact fields, visibility settings, and moderation metadata. Returns 404 if missing or owned by another user."
 *     tags: [Businesses (Owner)]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, pattern: '^[a-fA-F0-9]{24}$' }
 *     responses:
 *       200:
 *         description: Business details retrieved
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/OwnerBusinessResponse' }
 *       400:
 *         description: Invalid Business ID
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       401:
 *         description: Unauthenticated
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       403:
 *         description: Email not verified or account blocked
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: Business not found or not owned by caller
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       429:
 *         description: Business read rate limit exceeded
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *   patch:
 *     summary: Update permitted fields on an owned active business
 *     description: "Supports partial updates. Changing any major field (`name`, `category`, `address`, `products`, `website`, `mapUrl`) on an `approved` business atomically resets `approvalStatus` to `pending` for re-approval. Minor edits (`designation`, `kshetra`, `description`, `logoUrl`, phones, `visibility`) preserve current approval status."
 *     tags: [Businesses (Owner)]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, pattern: '^[a-fA-F0-9]{24}$' }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { $ref: '#/components/schemas/UpdateBusinessRequest' }
 *     responses:
 *       200:
 *         description: Business updated successfully
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/OwnerBusinessResponse' }
 *       400:
 *         description: Validation error, empty update, or forbidden field supplied
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       401:
 *         description: Unauthenticated
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       403:
 *         description: Email not verified or account blocked
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: Business not found, archived, or not owned by caller
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: Concurrent approval state change (`CONCURRENT_MODIFICATION`)
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       429:
 *         description: Business write rate limit exceeded
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *   delete:
 *     summary: Soft-archive an owned business
 *     description: "Sets `isActive=false` and `archivedAt` without deleting the document. Releases one slot toward the 10 active businesses limit. Idempotent on repeated calls."
 *     tags: [Businesses (Owner)]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, pattern: '^[a-fA-F0-9]{24}$' }
 *     responses:
 *       200:
 *         description: Business archived (or already archived)
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/OwnerBusinessResponse' }
 *       400:
 *         description: Invalid Business ID
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       401:
 *         description: Unauthenticated
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       403:
 *         description: Email not verified or account blocked
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: Business not found or not owned by caller
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       429:
 *         description: Business write rate limit exceeded
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *
 * /api/v1/businesses/mine/{id}/resubmit:
 *   post:
 *     summary: Resubmit a rejected business for review
 *     description: "Transitions an owned active business from `rejected` back to `pending`, clearing `rejectionReason` and review metadata and setting `resubmittedAt`."
 *     tags: [Businesses (Owner)]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, pattern: '^[a-fA-F0-9]{24}$' }
 *     responses:
 *       200:
 *         description: Business resubmitted for review
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/OwnerBusinessResponse' }
 *       400:
 *         description: Invalid Business ID
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       401:
 *         description: Unauthenticated
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       403:
 *         description: Email not verified or account blocked
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: Business not found, archived, or not owned by caller
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: Only rejected businesses can be resubmitted (`INVALID_APPROVAL_TRANSITION`)
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       429:
 *         description: Business write rate limit exceeded
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *
 * /api/v1/businesses/{id}:
 *   get:
 *     summary: Get public approved business detail by ID
 *     description: "Returns a single approved, active, non-archived business belonging to an active, email-verified user with an approved matching Member profile. Returns 404 for missing, pending, rejected, archived, inactive, blocked, unverified, or member-unapproved businesses without disclosing eligibility status. Never exposes owner IDs, hidden contact fields, personal Member mobile/email/homeAddress, or moderation internals."
 *     tags: [Businesses (Public Directory)]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, pattern: '^[a-fA-F0-9]{24}$' }
 *     responses:
 *       200:
 *         description: Public business details retrieved
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/PublicBusinessDetailResponse' }
 *       400:
 *         description: Invalid Business ID
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: Business not found or not publicly eligible
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       429:
 *         description: Public business directory rate limit exceeded
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *
 * /api/v1/businesses/mine/{id}/qr:
 *   get:
 *     summary: Read existing QR state for an owned business (strictly read-only)
 *     description: "Returns the HTTPS deep-link QR payload if one exists (`hasQr=true`) or `qrPayload=null` if none exists. Never creates or mutates a QR token. `isScannable` reflects all nine public eligibility rules. Includes `Cache-Control: no-store`. Never exposes raw `qrCodeValue`."
 *     tags: [Businesses (Owner)]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, pattern: '^[a-fA-F0-9]{24}$' }
 *     responses:
 *       200:
 *         description: QR status retrieved
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/OwnerQrResponse' }
 *       400:
 *         description: Invalid Business ID
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       401:
 *         description: Unauthenticated
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       403:
 *         description: Email not verified or account blocked
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: Business not found or not owned by caller
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       429:
 *         description: Business read rate limit exceeded
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       503:
 *         description: QR_PUBLIC_BASE_URL is not configured
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *   post:
 *     summary: Explicitly generate a QR code for an eligible business (idempotent)
 *     description: "Requires an empty JSON body `{}` and full 9-rule public eligibility. Returns `201` on first-time creation or `200` with the existing QR if one already exists (never rotates). Uses a 192-bit CSPRNG opaque token stored in `Business.qrCodeValue`. Includes `Cache-Control: no-store`."
 *     tags: [Businesses (Owner)]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, pattern: '^[a-fA-F0-9]{24}$' }
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             additionalProperties: false
 *     responses:
 *       200:
 *         description: Existing QR code returned (idempotent)
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/OwnerQrResponse' }
 *       201:
 *         description: New QR code generated
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/OwnerQrResponse' }
 *       400:
 *         description: Invalid Business ID or unexpected request body field
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       401:
 *         description: Unauthenticated
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       403:
 *         description: Email not verified or account blocked
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: Business not found or not owned by caller
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: Business not publicly eligible (`BUSINESS_NOT_ELIGIBLE_FOR_QR`)
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       429:
 *         description: QR generation rate limit exceeded
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       503:
 *         description: QR_PUBLIC_BASE_URL is not configured
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *
 * /api/v1/businesses/mine/{id}/qr/regenerate:
 *   post:
 *     summary: Explicitly regenerate an existing QR code (non-idempotent)
 *     description: "Atomically replaces the existing opaque token with a brand-new 192-bit CSPRNG token. The previous QR immediately stops resolving. Requires an existing QR code, empty body `{}`, and full 9-rule public eligibility. Includes `Cache-Control: no-store`. Do NOT auto-retry completed regenerations."
 *     tags: [Businesses (Owner)]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, pattern: '^[a-fA-F0-9]{24}$' }
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             additionalProperties: false
 *     responses:
 *       200:
 *         description: QR code rotated successfully
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/OwnerQrResponse' }
 *       400:
 *         description: Invalid Business ID or unexpected request body field
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       401:
 *         description: Unauthenticated
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       403:
 *         description: Email not verified or account blocked
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: Business not found or not owned by caller
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: No existing QR (`QR_CODE_NOT_FOUND`), ineligible (`BUSINESS_NOT_ELIGIBLE_FOR_QR`), or concurrent revoke/change (`CONCURRENT_MODIFICATION`)
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       429:
 *         description: QR regeneration rate limit exceeded
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       503:
 *         description: QR_PUBLIC_BASE_URL is not configured
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *
 * /api/v1/businesses/qr/{token}:
 *   get:
 *     summary: Resolve a public business QR token (strictly read-only)
 *     description: "Public endpoint (no authentication required). Validates the exact 32-character base64url opaque token and reuses all nine public eligibility rules and privacy projection from Phase 4.3. Returns the exact same generic `404` for malformed, unknown, revoked, replaced, pending, rejected, archived, blocked, or unverified tokens. Includes `Cache-Control: no-store`. Performs zero DB mutations, scan tracking, or email alerts."
 *     tags: [Businesses (Public Directory)]
 *     parameters:
 *       - in: path
 *         name: token
 *         required: true
 *         schema: { type: string, pattern: '^[A-Za-z0-9_-]{32}$' }
 *         description: 32-character base64url opaque QR token extracted from `<QR_PUBLIC_BASE_URL>/b/<token>`.
 *     responses:
 *       200:
 *         description: Eligible public business details retrieved
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/PublicBusinessDetailResponse' }
 *       404:
 *         description: Generic unavailable response (never discloses token/eligibility reason)
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       429:
 *         description: Public QR resolution rate limit exceeded
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
export function createBusinessRouter({ env, businessService, authenticate }) {
  const router = Router();
  const controller = createBusinessController({ businessService });
  const ownerReadLimiter = createBusinessOwnerReadRateLimiter(env.rateLimit);
  const writeLimiter = createBusinessWriteRateLimiter(env.rateLimit);
  const publicDirectoryLimiter = createBusinessDirectoryRateLimiter(env.rateLimit);
  const qrResolveLimiter = createQrResolveRateLimiter(env.rateLimit);
  const qrGenerateLimiter = createQrGenerateRateLimiter(env.rateLimit);
  const qrRegenerateLimiter = createQrRegenerateRateLimiter(env.rateLimit);

  // Authenticated owner endpoints (Phase 4.2 + Phase 4.6) — registered BEFORE public `/:id`
  router.post(
    "/",
    authenticate,
    requireEmailVerified,
    writeLimiter,
    validateBody(createBusinessSchema),
    controller.createBusiness
  );
  router.get(
    "/mine",
    authenticate,
    requireEmailVerified,
    ownerReadLimiter,
    validateQuery(listMyBusinessesQuerySchema),
    controller.listMyBusinesses
  );
  router.get(
    "/mine/:id/qr",
    noStore,
    authenticate,
    requireEmailVerified,
    ownerReadLimiter,
    validateParams(businessIdParamSchema, "INVALID_ID"),
    controller.getMyBusinessQr
  );
  router.post(
    "/mine/:id/qr/regenerate",
    noStore,
    authenticate,
    requireEmailVerified,
    qrRegenerateLimiter,
    validateParams(businessIdParamSchema, "INVALID_ID"),
    validateBody(emptyQrBodySchema),
    controller.regenerateMyBusinessQr
  );
  router.post(
    "/mine/:id/qr",
    noStore,
    authenticate,
    requireEmailVerified,
    qrGenerateLimiter,
    validateParams(businessIdParamSchema, "INVALID_ID"),
    validateBody(emptyQrBodySchema),
    controller.generateMyBusinessQr
  );
  router.get(
    "/mine/:id",
    authenticate,
    requireEmailVerified,
    ownerReadLimiter,
    validateParams(businessIdParamSchema, "INVALID_ID"),
    controller.getMyBusiness
  );
  router.patch(
    "/mine/:id",
    authenticate,
    requireEmailVerified,
    writeLimiter,
    validateParams(businessIdParamSchema, "INVALID_ID"),
    validateBody(updateBusinessSchema),
    controller.updateMyBusiness
  );
  router.post(
    "/mine/:id/resubmit",
    authenticate,
    requireEmailVerified,
    writeLimiter,
    validateParams(businessIdParamSchema, "INVALID_ID"),
    controller.resubmitMyBusiness
  );
  router.delete(
    "/mine/:id",
    authenticate,
    requireEmailVerified,
    writeLimiter,
    validateParams(businessIdParamSchema, "INVALID_ID"),
    controller.archiveMyBusiness
  );

  // Public QR resolution route (Phase 4.6) — registered BEFORE dynamic `/:id`
  router.get(
    "/qr/:token",
    noStore,
    qrResolveLimiter,
    controller.resolveBusinessByQr
  );

  // Public business directory endpoints (Phase 4.3)
  router.get(
    "/",
    publicDirectoryLimiter,
    validateQuery(listPublicBusinessesQuerySchema),
    controller.listPublicBusinesses
  );
  router.get(
    "/:id",
    publicDirectoryLimiter,
    validateParams(businessIdParamSchema, "INVALID_ID"),
    controller.getPublicBusiness
  );

  return router;
}
