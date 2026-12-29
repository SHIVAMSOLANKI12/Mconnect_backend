import { Router } from "express";
import { USER_ROLES } from "../../constants/domain.js";
import { authorizeRoles } from "../../middlewares/authorizeRoles.js";
import {
  createAdminReadRateLimiter,
  createAdminWriteRateLimiter,
} from "../../middlewares/rateLimiter.js";
import { requireEmailVerified } from "../../middlewares/requireEmailVerified.js";
import {
  validateBody,
  validateParams,
  validateQuery,
} from "../../validators/auth.validator.js";
import { createAdminAnalyticsRouter } from "./admin.analytics.routes.js";
import { createAdminBusinessRouter } from "./admin.business.routes.js";
import { createAdminController } from "./admin.controller.js";
import {
  adminAccountStatusSchema,
  adminApprovalSchema,
  adminAuditLogsQuerySchema,
  adminListMembersQuerySchema,
  adminMemberIdParamSchema,
  adminUpdateMemberSchema,
} from "./admin.validator.js";

/**
 * @openapi
 * tags:
 *   - name: Admin
 *     description: "Isolated Admin Member Management & Audit Log APIs (Phase 3.4). Requires verified email and `directory_admin` role."
 *
 * /api/v1/admin/dashboard/stats:
 *   get:
 *     summary: Get admin dashboard member and account statistics
 *     description: "`blockedAccounts` counts only blocked `community_member` and `business_owner` accounts (excludes `directory_admin`)."
 *     tags: [Admin]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Dashboard statistics retrieved
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/AdminDashboardStatsResponse' }
 *       401:
 *         description: Unauthenticated
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       403:
 *         description: Email unverified or not directory_admin
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       429:
 *         description: Admin read rate limit exceeded
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *
 * /api/v1/admin/members:
 *   get:
 *     summary: List all members for moderation
 *     description: "Returns paginated members across all approval/account statuses. Never exposes `homeAddress`, `homeMapUrl`, `mobile`, passwords, tokens, or OTP hashes."
 *     tags: [Admin]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: search
 *         schema: { type: string, maxLength: 80 }
 *       - in: query
 *         name: gotra
 *         schema: { type: string, maxLength: 80 }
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
 *         name: businessCategory
 *         schema: { type: string }
 *       - in: query
 *         name: approvalStatus
 *         schema: { type: string, enum: [pending, approved, rejected] }
 *       - in: query
 *         name: accountStatus
 *         schema: { type: string, enum: [active, blocked] }
 *       - in: query
 *         name: page
 *         schema: { type: integer, minimum: 1, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 50, default: 20 }
 *       - in: query
 *         name: sortBy
 *         schema: { type: string, enum: [fullName, kshetra, gotra, approvalStatus, createdAt, updatedAt], default: createdAt }
 *       - in: query
 *         name: sortOrder
 *         schema: { type: string, enum: [asc, desc], default: desc }
 *     responses:
 *       200:
 *         description: Admin members list retrieved
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/AdminMembersListResponse' }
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
 * /api/v1/admin/members/{id}:
 *   get:
 *     summary: View member details and safe linked account metadata
 *     description: "Never exposes `homeAddress`, `homeMapUrl`, `mobile`, passwords, tokens, or OTP hashes."
 *     tags: [Admin]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, pattern: '^[a-fA-F0-9]{24}$' }
 *     responses:
 *       200:
 *         description: Member details retrieved
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/AdminMemberDetailResponse' }
 *       400:
 *         description: Invalid ObjectId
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
 *         description: Member not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       429:
 *         description: Admin read rate limit exceeded
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *   patch:
 *     summary: Update permitted member directory fields (transactional + audited)
 *     description: "Strictly forbids modifying `mobile`, `role`, `status`, `userId`, `homeAddress`, `homeMapUrl`, `email`, verification flags, or moderation fields. Runs in a MongoDB transaction with append-only AuditLog creation."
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
 *           schema: { $ref: '#/components/schemas/AdminUpdateMemberRequest' }
 *     responses:
 *       200:
 *         description: Member updated and audited
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/AdminUpdateMemberResponse' }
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
 *         description: Member not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: Duplicate ABMM ID
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       429:
 *         description: Admin write rate limit exceeded
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *
 * /api/v1/admin/members/{id}/approval:
 *   patch:
 *     summary: Approve or reject a member profile (transactional + audited)
 *     description: "Never changes `User.status`. Requires `reason` when `decision` is `rejected`. Executes inside a MongoDB transaction with append-only AuditLog creation."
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
 *         description: Approval updated and audited
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/AdminApprovalResponse' }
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
 *         description: Member not found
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
 * /api/v1/admin/members/{id}/account-status:
 *   patch:
 *     summary: Block or unblock linked user account (transactional + audited)
 *     description: "Forbids self-blocking and blocking other `directory_admin` accounts. Revokes all active refresh tokens when blocking. Never changes `Member.approvalStatus`. Executes inside a MongoDB transaction with append-only AuditLog creation."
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
 *           schema: { $ref: '#/components/schemas/AdminAccountStatusRequest' }
 *     responses:
 *       200:
 *         description: Account status updated and audited
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/AdminAccountStatusResponse' }
 *       400:
 *         description: Validation error or self-block attempt
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       401:
 *         description: Unauthenticated
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       403:
 *         description: Forbidden or admin-block attempt
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: Member or linked user not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: Redundant status transition
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       429:
 *         description: Admin write rate limit exceeded
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *
 * /api/v1/admin/audit-logs:
 *   get:
 *     summary: Read append-only admin audit logs
 *     description: "Strictly read-only endpoint. No create, update, or delete API exists for audit logs."
 *     tags: [Admin]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: action
 *         schema: { type: string, enum: [MEMBER_APPROVED, MEMBER_REJECTED, USER_BLOCKED, USER_UNBLOCKED, MEMBER_UPDATED_BY_ADMIN, BUSINESS_APPROVED, BUSINESS_REJECTED, BUSINESS_ARCHIVED, BUSINESS_RESTORED, BUSINESS_UPDATED_BY_ADMIN, BUSINESS_QR_REVOKED] }
 *       - in: query
 *         name: actorUserId
 *         schema: { type: string }
 *       - in: query
 *         name: targetType
 *         schema: { type: string, enum: [member, user, business] }
 *       - in: query
 *         name: targetId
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
 *         description: Audit logs retrieved
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/AuditLogsListResponse' }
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
 */
export function createAdminRouter({
  env,
  adminService,
  adminBusinessService,
  adminAnalyticsService,
  auditService,
  authenticate,
}) {
  const router = Router();
  const controller = createAdminController({ adminService, auditService });
  const readLimiter = createAdminReadRateLimiter(env.rateLimit);
  const writeLimiter = createAdminWriteRateLimiter(env.rateLimit);

  // Enforce authentication + verified email + directory_admin role on EVERY Admin route
  router.use(authenticate, requireEmailVerified, authorizeRoles(USER_ROLES.DIRECTORY_ADMIN));

  // Admin Business Moderation routes (Phase 4.4)
  if (adminBusinessService) {
    router.use(
      "/businesses",
      createAdminBusinessRouter({
        adminBusinessService,
        readLimiter,
        writeLimiter,
      })
    );
  }

  // Super Admin QR Analytics & Notification Monitoring routes (Phase 5.4, strictly read-only)
  if (adminAnalyticsService) {
    router.use(
      "/analytics/qr",
      createAdminAnalyticsRouter({
        adminAnalyticsService,
        readLimiter,
      })
    );
  }

  router.get("/dashboard/stats", readLimiter, controller.getDashboardStats);
  router.get(
    "/members",
    readLimiter,
    validateQuery(adminListMembersQuerySchema),
    controller.listMembers
  );
  router.get(
    "/members/:id",
    readLimiter,
    validateParams(adminMemberIdParamSchema, "INVALID_ID"),
    controller.getMember
  );
  router.patch(
    "/members/:id/approval",
    writeLimiter,
    validateParams(adminMemberIdParamSchema, "INVALID_ID"),
    validateBody(adminApprovalSchema),
    controller.reviewApproval
  );
  router.patch(
    "/members/:id/account-status",
    writeLimiter,
    validateParams(adminMemberIdParamSchema, "INVALID_ID"),
    validateBody(adminAccountStatusSchema),
    controller.updateAccountStatus
  );
  router.patch(
    "/members/:id",
    writeLimiter,
    validateParams(adminMemberIdParamSchema, "INVALID_ID"),
    validateBody(adminUpdateMemberSchema),
    controller.updateMember
  );

  // Strictly read-only / append-only audit logs (NO POST/PUT/PATCH/DELETE endpoints)
  router.get(
    "/audit-logs",
    readLimiter,
    validateQuery(adminAuditLogsQuerySchema),
    controller.listAuditLogs
  );

  return router;
}
