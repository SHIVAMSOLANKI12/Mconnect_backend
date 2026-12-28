import { Router } from "express";
import {
  createBusinessOwnerReadRateLimiter,
  createBusinessWriteRateLimiter,
  createQrScanBusinessRateLimiter,
  createQrScanIpRateLimiter,
} from "../../middlewares/rateLimiter.js";
import { requireEmailVerified } from "../../middlewares/requireEmailVerified.js";
import {
  validateBody,
  validateParams,
  validateQuery,
} from "../../validators/auth.validator.js";
import { businessIdParamSchema } from "../business/business.validator.js";
import { createScanController } from "./scan.controller.js";
import {
  businessAnalyticsQuerySchema,
  businessScansQuerySchema,
  recordQrScanSchema,
  updateNotificationPreferencesSchema,
} from "./scan.validator.js";

function noStore(_req, res, next) {
  res.setHeader("Cache-Control", "no-store");
  next();
}

/**
 * @openapi
 * /api/v1/businesses/qr/{token}/scan:
 *   post:
 *     summary: Explicitly record a qualified QR visit (Phase 5.1)
 *     description: "Separate from the strictly read-only `GET /api/v1/businesses/qr/{token}` endpoint. Counts a qualified QR visit (NOT proof of a physical camera scan) after verifying the exact 32-char base64url token and all 9 public eligibility rules. Supports optional Bearer JWT (any supplied Authorization header is strictly validated; invalid/expired/blocked headers return 401/403 and NEVER downgrade to anonymous; unverified authenticated users are permitted per `authenticate` middleware policy). Enforces 365-day `clientEventId` retry idempotency and atomic rolling 60-minute visitor deduplication. Includes `Cache-Control: no-store` on all responses."
 *     tags: [Businesses (Public Directory)]
 *     security:
 *       - {}
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: token
 *         required: true
 *         schema: { type: string, pattern: '^[A-Za-z0-9_-]{32}$' }
 *         description: 32-character base64url opaque QR token extracted from `<QR_PUBLIC_BASE_URL>/b/<token>`.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { $ref: '#/components/schemas/RecordQrScanRequest' }
 *     responses:
 *       202:
 *         description: New qualified QR visit counted
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/RecordQrScanResponse' }
 *       200:
 *         description: Idempotent retry or visit suppressed within rolling deduplication window
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/RecordQrScanResponse' }
 *       400:
 *         description: Invalid request body or forbidden client-supplied fields
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       401:
 *         description: Supplied Authorization header is malformed, invalid, or expired
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       403:
 *         description: Supplied authenticated account is blocked
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: Generic unavailable response (malformed, unknown, revoked, replaced, or ineligible token)
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       429:
 *         description: IP or per-business scan rate limit exceeded
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       503:
 *         description: QR scan tracking secret is not configured
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *
 * /api/v1/businesses/mine/{id}/analytics:
 *   get:
 *     summary: Get owner QR visit analytics (Phase 5.2, read-only)
 *     description: "Returns qualified QR visit totals (`counted: true` only), zero-filled IST (`Asia/Kolkata`) daily trend, source breakdown, and approximate daily unique visitor averages for the authenticated owner's business (works even if business is temporarily ineligible, revoked, or archived — cross-owner returns generic 404). Max 90-day range, 365-day logical retention window. `approximateUniqueVisitors` counts distinct daily-rotating visitor hashes per IST day and MUST NOT be summed across days as unique people. Does NOT prove physical camera scans. Includes `Cache-Control: no-store`."
 *     tags: [Businesses (Owner)]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, pattern: '^[a-fA-F0-9]{24}$' }
 *       - in: query
 *         name: preset
 *         schema: { type: string, enum: [today, 7d, 30d] }
 *         description: Preset IST range (default `7d`). Cannot be combined with `from`/`to`.
 *       - in: query
 *         name: from
 *         schema: { type: string, format: date, example: "2026-12-22" }
 *         description: Inclusive start IST calendar date (`YYYY-MM-DD`). Requires `to`.
 *       - in: query
 *         name: to
 *         schema: { type: string, format: date, example: "2026-12-28" }
 *         description: Inclusive end IST calendar date (`YYYY-MM-DD`). Requires `from`. No future dates.
 *     responses:
 *       200:
 *         description: Owner QR analytics retrieved
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/BusinessAnalyticsResponse' }
 *       400:
 *         description: Invalid ID, query params, range > 90 days, future date, or range outside retention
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
 *
 * /api/v1/businesses/mine/{id}/scans:
 *   get:
 *     summary: List paginated owner-safe QR scan history (Phase 5.2, read-only)
 *     description: "Returns paginated `counted: true` qualified QR visits sorted by `{ occurredAt: -1, _id: -1 }`. Uses explicit safe projection (`id`, `occurredAt`, `source`) — never exposes visitor hashes, `clientEventId`, user IDs, anonymous IDs, IPs, or raw QR tokens. Same IST range, 90-day cap, 365-day retention, and ownership policy as `/analytics`. `page` max 100, `limit` max 50. Includes `Cache-Control: no-store`."
 *     tags: [Businesses (Owner)]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, pattern: '^[a-fA-F0-9]{24}$' }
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
 *         name: source
 *         schema: { type: string, enum: [mobile_app, web_fallback, unknown] }
 *       - in: query
 *         name: page
 *         schema: { type: integer, minimum: 1, maximum: 100, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 50, default: 20 }
 *     responses:
 *       200:
 *         description: Paginated qualified scan history retrieved
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/BusinessScansResponse' }
 *       400:
 *         description: Invalid ID, query params, pagination depth, or range outside retention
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
 *
 * /api/v1/businesses/mine/{id}/notifications:
 *   get:
 *     summary: Get business QR email notification preferences (Phase 5.3, read-only)
 *     description: "Returns business-level QR notification settings. Existing businesses without saved preferences receive safe defaults (`qrScanAlertsEnabled: false`, `qrScanAlertFrequency: cooldown`, `cooldownMinutes: 60`). Never exposed publicly. Includes `Cache-Control: no-store`."
 *     tags: [Businesses (Owner)]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, pattern: '^[a-fA-F0-9]{24}$' }
 *     responses:
 *       200:
 *         description: Notification preferences retrieved
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/BusinessNotificationsResponse' }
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
 *     summary: Update business QR email notification preferences (Phase 5.3)
 *     description: "Strictly allows only `qrScanAlertsEnabled`, `qrScanAlertFrequency` (`cooldown` | `daily_digest`), and `cooldownMinutes` (`15..1440`). Never triggers business reapproval, QR changes, or `activeBusinessCount` changes. Opt-in never sends historical backlog from before opt-in. Opt-out skips pending jobs. Archived/ineligible businesses cannot send alerts even if enabled. Includes `Cache-Control: no-store`."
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
 *           schema: { $ref: '#/components/schemas/UpdateBusinessNotificationsRequest' }
 *     responses:
 *       200:
 *         description: Notification preferences updated
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/BusinessNotificationsResponse' }
 *       400:
 *         description: Invalid body, empty patch, unknown field, or out-of-range cooldown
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
 */
export function createScanRouter({
  env,
  scanService,
  analyticsService,
  notificationService,
  authenticate,
  optionalAuthenticate,
}) {
  const router = Router();
  const controller = createScanController({
    scanService,
    analyticsService,
    notificationService,
  });
  const ipLimiter = createQrScanIpRateLimiter(env.rateLimit);
  const businessLimiter = createQrScanBusinessRateLimiter(env.rateLimit);
  const ownerReadLimiter = createBusinessOwnerReadRateLimiter(env.rateLimit);
  const ownerWriteLimiter = createBusinessWriteRateLimiter(env.rateLimit);

  // Phase 5.1 explicit scan tracking
  router.post(
    "/qr/:token/scan",
    noStore,
    ipLimiter,
    optionalAuthenticate,
    validateBody(recordQrScanSchema),
    controller.resolveBusinessForRateLimit,
    businessLimiter,
    controller.recordQrScan
  );

  // Phase 5.2 owner analytics & paginated scan history (read-only)
  if (analyticsService && authenticate) {
    router.get(
      "/mine/:id/analytics",
      noStore,
      authenticate,
      requireEmailVerified,
      ownerReadLimiter,
      validateParams(businessIdParamSchema, "INVALID_ID"),
      validateQuery(businessAnalyticsQuerySchema),
      controller.getBusinessAnalytics
    );
    router.get(
      "/mine/:id/scans",
      noStore,
      authenticate,
      requireEmailVerified,
      ownerReadLimiter,
      validateParams(businessIdParamSchema, "INVALID_ID"),
      validateQuery(businessScansQuerySchema),
      controller.listBusinessScans
    );
  }

  // Phase 5.3 owner business notification preferences
  if (notificationService && authenticate) {
    router.get(
      "/mine/:id/notifications",
      noStore,
      authenticate,
      requireEmailVerified,
      ownerReadLimiter,
      validateParams(businessIdParamSchema, "INVALID_ID"),
      controller.getBusinessNotifications
    );
    router.patch(
      "/mine/:id/notifications",
      noStore,
      authenticate,
      requireEmailVerified,
      ownerWriteLimiter,
      validateParams(businessIdParamSchema, "INVALID_ID"),
      validateBody(updateNotificationPreferencesSchema),
      controller.updateBusinessNotifications
    );
  }

  return router;
}
