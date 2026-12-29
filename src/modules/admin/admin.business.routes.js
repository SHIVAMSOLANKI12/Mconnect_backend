import { Router } from "express";
import {
  validateBody,
  validateParams,
  validateQuery,
} from "../../validators/auth.validator.js";
import { createAdminBusinessController } from "./admin.business.controller.js";
import {
  adminBusinessAccountStatusSchema,
  adminBusinessApprovalSchema,
  adminBusinessAuditLogsQuerySchema,
  adminBusinessIdParamSchema,
  adminListBusinessesQuerySchema,
  adminRevokeQrSchema,
  adminUpdateBusinessSchema,
} from "./admin.business.validator.js";

function noStore(_req, res, next) {
  res.setHeader("Cache-Control", "no-store");
  next();
}

/**
 * @openapi
 * /api/v1/admin/businesses:
 *   get:
 *     summary: List all businesses for admin moderation
 *     description: "Returns paginated businesses across all approval and active/archived states. Searches business name and owner name. Never exposes passwords, OTP hashes, refresh tokens, personal Member mobile, homeAddress, or homeMapUrl."
 *     tags: [Admin]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: search
 *         schema: { type: string, maxLength: 80 }
 *       - in: query
 *         name: category
 *         schema: { type: string, enum: [Textiles & Garments, Jewellery & Gems, Hardware & Building, Electronics & IT, Grocery & Dry Fruits, Healthcare & Pharma, Food, Sweets & Cafe, Professional Services, Automobile & Transport, General Retail & Others] }
 *       - in: query
 *         name: kshetra
 *         schema: { type: string, enum: [Annapurna, Balaji, Bijasan, Dakshin, Hiway, Madhya, Meghdoot, Poorvi, Sanyogeetaganj] }
 *       - in: query
 *         name: city
 *         schema: { type: string, maxLength: 100 }
 *       - in: query
 *         name: state
 *         schema: { type: string, maxLength: 80 }
 *       - in: query
 *         name: area
 *         schema: { type: string, maxLength: 120 }
 *       - in: query
 *         name: approvalStatus
 *         schema: { type: string, enum: [pending, approved, rejected] }
 *       - in: query
 *         name: isActive
 *         schema: { type: boolean }
 *       - in: query
 *         name: page
 *         schema: { type: integer, minimum: 1, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 50, default: 20 }
 *       - in: query
 *         name: sortBy
 *         schema: { type: string, enum: [name, category, kshetra, approvalStatus, isActive, createdAt, updatedAt], default: createdAt }
 *       - in: query
 *         name: sortOrder
 *         schema: { type: string, enum: [asc, desc], default: desc }
 *     responses:
 *       200:
 *         description: Admin businesses list retrieved
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/AdminBusinessesListResponse' }
 *       400:
 *         description: Invalid query parameters
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       401:
 *         description: Unauthenticated
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       403:
 *         description: Forbidden
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       429:
 *         description: Admin read rate limit exceeded
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *
 * /api/v1/admin/businesses/{id}:
 *   get:
 *     summary: View moderation details for one business
 *     description: "Returns full business details including business contacts for authorized review, visibility settings, owner summary, account status, and moderation history. Never exposes auth secrets, personal Member mobile, homeAddress, or homeMapUrl."
 *     tags: [Admin]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, pattern: '^[a-fA-F0-9]{24}$' }
 *     responses:
 *       200:
 *         description: Admin business details retrieved
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/AdminBusinessDetailResponse' }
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
 *         description: Forbidden
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: Business not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       429:
 *         description: Admin read rate limit exceeded
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *   patch:
 *     summary: Update permitted business fields (transactional + audited)
 *     description: "Uses semantic comparison so unchanged major fields preserve `approved` status and produce no audit entry. Actual changes to major fields (`name`, `category`, `address`, `products`, `website`, `mapUrl`) on an `approved` business reset `approvalStatus` to `pending`. Excludes ownership, phones, reviewer, moderation, archive, QR, counter, and migration fields."
 *     tags: [Admin]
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
 *           schema: { $ref: '#/components/schemas/AdminUpdateBusinessRequest' }
 *     responses:
 *       200:
 *         description: Business updated and audited (or no changes detected)
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/AdminBusinessMutationResponse' }
 *       400:
 *         description: Validation error or disallowed field
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       401:
 *         description: Unauthenticated
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       403:
 *         description: Forbidden
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: Business not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: Concurrent moderation state change (`CONCURRENT_MODIFICATION`)
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       429:
 *         description: Admin write rate limit exceeded
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *
 * /api/v1/admin/businesses/{id}/approval:
 *   patch:
 *     summary: Approve or reject a business (transactional + audited)
 *     description: "Server sets `approvalReviewedAt` and `approvalReviewedBy`. Approving clears `rejectionReason`. Rejecting requires `reason` (3-300 chars). Same-state transitions return 409. Runs in a MongoDB transaction with fail-closed append-only AuditLog creation."
 *     tags: [Admin]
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
 *           schema: { $ref: '#/components/schemas/AdminApprovalRequest' }
 *     responses:
 *       200:
 *         description: Business approval updated and audited
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/AdminBusinessMutationResponse' }
 *       400:
 *         description: Validation error
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       401:
 *         description: Unauthenticated
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       403:
 *         description: Forbidden
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: Business not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: Invalid or redundant approval transition
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       429:
 *         description: Admin write rate limit exceeded
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *
 * /api/v1/admin/businesses/{id}/account-status:
 *   patch:
 *     summary: Archive or restore a business (transactional + audited)
 *     description: "Business-level lifecycle operation (`active` | `archived`). Never changes User account status or Member approval status. Enforces strict `Member -> Business -> AuditLog` lock order, idempotency, and max 10 active businesses per owner when restoring."
 *     tags: [Admin]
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
 *           schema: { $ref: '#/components/schemas/AdminBusinessAccountStatusRequest' }
 *     responses:
 *       200:
 *         description: Business archived/restored (or already in target state)
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/AdminBusinessMutationResponse' }
 *       400:
 *         description: Validation error
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       401:
 *         description: Unauthenticated
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       403:
 *         description: Forbidden
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: Business or linked owner member not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: Owner active business limit reached (`BUSINESS_LIMIT_REACHED`) or concurrent modification
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       429:
 *         description: Admin write rate limit exceeded
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *
 * /api/v1/admin/businesses/{id}/audit-logs:
 *   get:
 *     summary: List append-only audit logs scoped to a specific business
 *     description: "Strictly read-only. Uses the existing append-only AuditLog system."
 *     tags: [Admin]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, pattern: '^[a-fA-F0-9]{24}$' }
 *       - in: query
 *         name: action
 *         schema: { type: string, enum: [BUSINESS_APPROVED, BUSINESS_REJECTED, BUSINESS_ARCHIVED, BUSINESS_RESTORED, BUSINESS_UPDATED_BY_ADMIN, BUSINESS_QR_REVOKED] }
 *       - in: query
 *         name: actorUserId
 *         schema: { type: string }
 *       - in: query
 *         name: from
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: to
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: page
 *         schema: { type: integer, minimum: 1, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 50, default: 20 }
 *     responses:
 *       200:
 *         description: Business audit logs retrieved
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/AuditLogsListResponse' }
 *       400:
 *         description: Invalid Business ID or query parameters
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       401:
 *         description: Unauthenticated
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       403:
 *         description: Forbidden
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: Business not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       429:
 *         description: Admin read rate limit exceeded
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *
 * /api/v1/admin/businesses/{id}/qr:
 *   delete:
 *     summary: Revoke a business QR code (transactional + audited, idempotent)
 *     description: "Permitted even when the business is temporarily ineligible. Removes `qrCodeValue` using `$unset` (never `null`), writes append-only `BUSINESS_QR_REVOKED` AuditLog (without raw token/URL) in the same transaction (`Member -> Business -> AuditLog`), and fails closed on AuditLog error. Repeated revoke on a business with no QR returns 200 with no duplicate audit event. Includes `Cache-Control: no-store`."
 *     tags: [Admin]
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
 *           schema: { $ref: '#/components/schemas/AdminRevokeQrRequest' }
 *     responses:
 *       200:
 *         description: QR code revoked (or no active QR existed)
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/AdminRevokeQrResponse' }
 *       400:
 *         description: Invalid Business ID or validation error
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       401:
 *         description: Unauthenticated
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       403:
 *         description: Forbidden
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: Business not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       429:
 *         description: Admin write rate limit exceeded
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
export function createAdminBusinessRouter({
  adminBusinessService,
  readLimiter,
  writeLimiter,
}) {
  const router = Router();
  const controller = createAdminBusinessController({ adminBusinessService });

  // Mounted under createAdminRouter, which already enforces:
  // 1. authenticate -> 2. requireEmailVerified -> 3. authorizeRoles(directory_admin)
  router.get(
    "/",
    readLimiter,
    validateQuery(adminListBusinessesQuerySchema),
    controller.listBusinesses
  );
  router.get(
    "/:id",
    readLimiter,
    validateParams(adminBusinessIdParamSchema, "INVALID_ID"),
    controller.getBusiness
  );
  router.patch(
    "/:id/approval",
    writeLimiter,
    validateParams(adminBusinessIdParamSchema, "INVALID_ID"),
    validateBody(adminBusinessApprovalSchema),
    controller.reviewApproval
  );
  router.patch(
    "/:id/account-status",
    writeLimiter,
    validateParams(adminBusinessIdParamSchema, "INVALID_ID"),
    validateBody(adminBusinessAccountStatusSchema),
    controller.updateAccountStatus
  );
  router.patch(
    "/:id",
    writeLimiter,
    validateParams(adminBusinessIdParamSchema, "INVALID_ID"),
    validateBody(adminUpdateBusinessSchema),
    controller.updateBusiness
  );
  router.delete(
    "/:id/qr",
    noStore,
    writeLimiter,
    validateParams(adminBusinessIdParamSchema, "INVALID_ID"),
    validateBody(adminRevokeQrSchema),
    controller.revokeBusinessQr
  );
  router.get(
    "/:id/audit-logs",
    readLimiter,
    validateParams(adminBusinessIdParamSchema, "INVALID_ID"),
    validateQuery(adminBusinessAuditLogsQuerySchema),
    controller.listAuditLogs
  );

  return router;
}
