import { Router } from "express";
import { validateQuery } from "../../validators/auth.validator.js";
import { createAdminAnalyticsController } from "./admin.analytics.controller.js";
import {
  adminQrBusinessesQuerySchema,
  adminQrDateRangeQuerySchema,
} from "./admin.analytics.validator.js";

function noStore(_req, res, next) {
  res.setHeader("Cache-Control", "no-store");
  next();
}

/**
 * @openapi
 * /api/v1/admin/analytics/qr/overview:
 *   get:
 *     summary: Platform-wide QR analytics overview (Phase 5.4, read-only)
 *     description: "Strictly read-only Super Admin overview distinguishing current-state business/QR metrics (`totalBusinesses` includes archived; `scannableBusinesses` enforces all 9 public eligibility rules) from historical selected-range qualified visits (`counted: true`, `occurredAt`, IST `Asia/Kolkata`, max 90 days, 365-day logical retention). Does NOT expose a platform-wide unique visitor count because visitor hashes are scoped per business and IST day. Includes `Cache-Control: no-store`."
 *     tags: [Admin]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: preset
 *         schema: { type: string, enum: [today, 7d, 30d] }
 *       - in: query
 *         name: from
 *         schema: { type: string, format: date }
 *       - in: query
 *         name: to
 *         schema: { type: string, format: date }
 *     responses:
 *       200:
 *         description: Platform QR overview retrieved
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/AdminQrOverviewResponse' }
 *       400:
 *         description: Invalid query, range > 90 days, future date, or outside retention
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       401:
 *         description: Unauthenticated
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       403:
 *         description: Forbidden (not directory_admin, blocked, or email unverified)
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       429:
 *         description: Admin read rate limit exceeded
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *
 * /api/v1/admin/analytics/qr/businesses:
 *   get:
 *     summary: Business-wise QR analytics listing (Phase 5.4, read-only)
 *     description: "Paginated global ranking of all businesses (including archived and zero-visit businesses) with current QR scannability, selected-range qualified visits, `lastVisitAt`, source breakdown, and `notificationsEnabled`. Never exposes raw QR tokens, payload URLs, owner emails/mobiles, or visitor data. Includes `Cache-Control: no-store`."
 *     tags: [Admin]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: preset
 *         schema: { type: string, enum: [today, 7d, 30d] }
 *       - in: query
 *         name: from
 *         schema: { type: string, format: date }
 *       - in: query
 *         name: to
 *         schema: { type: string, format: date }
 *       - in: query
 *         name: search
 *         schema: { type: string, maxLength: 80 }
 *       - in: query
 *         name: status
 *         schema: { type: string, enum: [pending, approved, rejected] }
 *       - in: query
 *         name: qrState
 *         schema: { type: string, enum: [all, scannable, not_scannable, no_qr], default: all }
 *       - in: query
 *         name: sortBy
 *         schema: { type: string, enum: [qualifiedVisits, businessName, lastVisitAt], default: qualifiedVisits }
 *       - in: query
 *         name: sortOrder
 *         schema: { type: string, enum: [asc, desc], default: desc }
 *       - in: query
 *         name: page
 *         schema: { type: integer, minimum: 1, maximum: 100, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 50, default: 20 }
 *     responses:
 *       200:
 *         description: Business-wise QR analytics retrieved
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/AdminQrBusinessesResponse' }
 *       400:
 *         description: Invalid query or range outside retention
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
 * /api/v1/admin/analytics/qr/notifications:
 *   get:
 *     summary: Operational notification queue monitoring (Phase 5.4, read-only)
 *     description: "Strictly read-only snapshot of `notification_jobs` queue counts, recent terminal outcomes (90-day retention; `sent` = SMTP acceptance, NOT confirmed inbox delivery), preference counts, current UTC hourly & IST daily quota usage (never creates buckets), and worker configuration status (`runtimeHealth: unknown`). Never exposes recipients, credentials, claim tokens, or email content. Includes `Cache-Control: no-store`."
 *     tags: [Admin]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: preset
 *         schema: { type: string, enum: [today, 7d, 30d] }
 *       - in: query
 *         name: from
 *         schema: { type: string, format: date }
 *       - in: query
 *         name: to
 *         schema: { type: string, format: date }
 *     responses:
 *       200:
 *         description: Notification operational summary retrieved
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/AdminQrNotificationsResponse' }
 *       400:
 *         description: Invalid query or range outside 90-day terminal retention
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
export function createAdminAnalyticsRouter({ adminAnalyticsService, readLimiter }) {
  const router = Router();
  const controller = createAdminAnalyticsController({ adminAnalyticsService });

  // Mounted under createAdminRouter (authenticate -> requireEmailVerified -> authorizeRoles(directory_admin))
  router.get(
    "/overview",
    noStore,
    readLimiter,
    validateQuery(adminQrDateRangeQuerySchema),
    controller.getOverview
  );
  router.get(
    "/businesses",
    noStore,
    readLimiter,
    validateQuery(adminQrBusinessesQuerySchema),
    controller.listBusinesses
  );
  router.get(
    "/notifications",
    noStore,
    readLimiter,
    validateQuery(adminQrDateRangeQuerySchema),
    controller.getNotifications
  );

  return router;
}
