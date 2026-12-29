import { Router } from "express";
import { createMemberController } from "../controllers/member.controller.js";
import {
  createDirectoryRateLimiter,
  createProfileWriteRateLimiter,
} from "../middlewares/rateLimiter.js";
import { requireEmailVerified } from "../middlewares/requireEmailVerified.js";
import {
  validateBody,
  validateParams,
  validateQuery,
} from "../validators/auth.validator.js";
import {
  createMemberProfileSchema,
  listMembersQuerySchema,
  memberIdParamSchema,
  updateMemberProfileSchema,
} from "../validators/member.validator.js";

/**
 * @openapi
 * tags:
 *   - name: Members
 *     description: Community member directory (Phase 3.2) and authenticated member profile APIs (Phase 3.1).
 *
 * /api/v1/members:
 *   get:
 *     summary: List public community members directory
 *     description: "Returns paginated public member profiles that have `approvalStatus === \"approved\"` and belong strictly to active, email-verified accounts. Supports safe search by `fullName`, exact `gotra`, `kshetra`, `businessCategory`, sorting, and pagination (max `limit=50`). Never exposes `email`, `userId`, `homeAddress`, `homeMapUrl`, or unverified `mobile`."
 *     tags: [Members]
 *     parameters:
 *       - in: query
 *         name: search
 *         schema: { type: string, maxLength: 80 }
 *         description: Case-insensitive name search (regex-escaped).
 *       - in: query
 *         name: gotra
 *         schema: { type: string, maxLength: 80 }
 *         description: Exact case-insensitive Gotra filter.
 *       - in: query
 *         name: kshetra
 *         schema:
 *           type: string
 *           enum: [Annapurna, Balaji, Bijasan, Dakshin, Hiway, Madhya, Meghdoot, Poorvi, Sanyogeetaganj]
 *       - in: query
 *         name: city
 *         schema: { type: string, maxLength: 100 }
 *         description: Case-insensitive exact match on coarse location city.
 *       - in: query
 *         name: state
 *         schema: { type: string, maxLength: 80 }
 *         description: Case-insensitive exact match on coarse location state.
 *       - in: query
 *         name: area
 *         schema: { type: string, maxLength: 120 }
 *         description: Case-insensitive exact match on coarse location area.
 *       - in: query
 *         name: businessCategory
 *         schema:
 *           type: string
 *           enum: [Textiles & Garments, Jewellery & Gems, Hardware & Building, Electronics & IT, Grocery & Dry Fruits, Healthcare & Pharma, Food, Sweets & Cafe, Professional Services, Automobile & Transport, General Retail & Others]
 *       - in: query
 *         name: page
 *         schema: { type: integer, minimum: 1, maximum: 10000, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 50, default: 20 }
 *       - in: query
 *         name: sortBy
 *         schema: { type: string, enum: [fullName, kshetra, gotra, createdAt], default: createdAt }
 *       - in: query
 *         name: sortOrder
 *         schema: { type: string, enum: [asc, desc], default: desc }
 *     responses:
 *       200:
 *         description: Directory retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/PublicMembersListResponse'
 *       400:
 *         description: Invalid or unknown query parameters
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       429:
 *         description: Rate limit exceeded
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *
 * /api/v1/members/me:
 *   get:
 *     summary: Get authenticated user's own member profile
 *     description: Returns the authenticated user's complete member profile including their private contact and address fields. Never exposes authentication credentials, tokens, or OTP hashes.
 *     tags: [Members]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Member profile retrieved
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/MemberProfileResponse'
 *       401:
 *         description: Missing, invalid, or expired access token
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       403:
 *         description: Email not verified or account blocked
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       404:
 *         description: Member profile has not been created yet
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *
 * /api/v1/members/profile:
 *   post:
 *     summary: Create authenticated user's member profile
 *     description: "Creates a single member profile linked to the authenticated JWT userId. Rejects duplicate profiles and unknown/forbidden fields such as `userId`, `role`, `status`, `email`, or verification flags."
 *     tags: [Members]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/CreateMemberProfileRequest'
 *     responses:
 *       201:
 *         description: Member profile created
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/MemberProfileResponse'
 *       400:
 *         description: Validation error, invalid Kshetra, invalid URL, or forbidden field supplied
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       401:
 *         description: Missing, invalid, or expired access token
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       403:
 *         description: Email not verified or account blocked
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       409:
 *         description: Member profile or ABMM ID already exists
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       429:
 *         description: Profile write rate limit exceeded
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *   patch:
 *     summary: Update authenticated user's member profile
 *     description: "Updates permitted fields on the authenticated user's own profile. Supports partial nested updates for `business` and `visibility`. Rejects unknown/forbidden fields such as `userId`, `role`, `status`, `email`, or verification flags."
 *     tags: [Members]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/UpdateMemberProfileRequest'
 *     responses:
 *       200:
 *         description: Member profile updated
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/MemberProfileResponse'
 *       400:
 *         description: Validation error, empty update, invalid Kshetra, or forbidden field supplied
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       401:
 *         description: Missing, invalid, or expired access token
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       403:
 *         description: Email not verified or account blocked
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       404:
 *         description: Member profile has not been created yet
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       409:
 *         description: ABMM ID already exists
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       429:
 *         description: Profile write rate limit exceeded
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *
 * /api/v1/members/profile/resubmit:
 *   post:
 *     summary: Resubmit a rejected member profile for Admin review
 *     description: "Transitions the authenticated user's own `rejected` profile back to `pending`, clearing `rejectionReason` and setting `resubmittedAt`. Returns 409 if the profile is already `pending` or `approved`."
 *     tags: [Members]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Profile resubmitted for review
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/MemberProfileResponse'
 *       401:
 *         description: Missing, invalid, or expired access token
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       403:
 *         description: Email not verified or account blocked
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       404:
 *         description: Member profile has not been created yet
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       409:
 *         description: Only rejected profiles can be resubmitted
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       429:
 *         description: Profile write rate limit exceeded
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *
 * /api/v1/members/{id}:
 *   get:
 *     summary: Get public member detail by ID
 *     description: "Returns public directory fields only for an approved (`approvalStatus === \"approved\"`), active, email-verified member. Never exposes `email`, `userId`, `homeAddress`, `homeMapUrl`, or unverified `mobile`. Returns 404 for missing, unapproved (`pending`/`rejected`), blocked, or unverified profiles."
 *     tags: [Members]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, pattern: '^[a-fA-F0-9]{24}$' }
 *     responses:
 *       200:
 *         description: Public member details retrieved
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/PublicMemberDetailResponse'
 *       400:
 *         description: Invalid MongoDB ObjectId
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       404:
 *         description: Member not found or unavailable
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       429:
 *         description: Rate limit exceeded
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
export function createMemberRouter({ env, memberService, authenticate }) {
  const router = Router();
  const controller = createMemberController({ memberService });
  const directoryRateLimiter = createDirectoryRateLimiter(env.rateLimit);
  const profileWriteRateLimiter = createProfileWriteRateLimiter(env.rateLimit);

  // Authenticated own-profile routes (Phase 3.1) — registered BEFORE /:id
  router.get("/me", authenticate, requireEmailVerified, controller.getMe);
  router.post(
    "/profile",
    authenticate,
    requireEmailVerified,
    profileWriteRateLimiter,
    validateBody(createMemberProfileSchema),
    controller.createProfile
  );
  router.patch(
    "/profile",
    authenticate,
    requireEmailVerified,
    profileWriteRateLimiter,
    validateBody(updateMemberProfileSchema),
    controller.updateProfile
  );
  router.post(
    "/profile/resubmit",
    authenticate,
    requireEmailVerified,
    profileWriteRateLimiter,
    controller.resubmitProfile
  );

  // Public community directory routes (Phase 3.2)
  router.get(
    "/",
    directoryRateLimiter,
    validateQuery(listMembersQuerySchema),
    controller.listMembers
  );
  router.get(
    "/:id",
    directoryRateLimiter,
    validateParams(memberIdParamSchema, "INVALID_ID"),
    controller.getPublicMember
  );

  return router;
}
