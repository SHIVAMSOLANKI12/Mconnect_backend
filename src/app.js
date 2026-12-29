import cookieParser from "cookie-parser";
import cors from "cors";
import express from "express";
import helmet from "helmet";
import swaggerUi from "swagger-ui-express";
import { buildCorsOptions } from "./config/cors.js";
import { getEnv } from "./config/env.js";
import { buildSwaggerSpec } from "./config/swagger.js";
import {
  createAuthenticateMiddleware,
  createOptionalAuthenticateMiddleware,
} from "./middlewares/authenticate.js";
import { createErrorHandler } from "./middlewares/errorHandler.js";
import { notFoundHandler } from "./middlewares/notFound.js";
import { createApiRateLimiter } from "./middlewares/rateLimiter.js";
import { requestLogger } from "./middlewares/requestLogger.js";
import { rejectDangerousKeys } from "./middlewares/sanitizeInput.js";
import { createApiRouter } from "./routes/index.js";
import { createAdminAnalyticsService } from "./modules/admin/admin.analytics.service.js";
import { createAdminAuditService } from "./modules/admin/admin.audit.service.js";
import { createAdminBusinessService } from "./modules/admin/admin.business.service.js";
import { createAdminService } from "./modules/admin/admin.service.js";
import { createBusinessService } from "./modules/business/business.service.js";
import { createAnalyticsService } from "./modules/scan/analytics.service.js";
import { createNotificationService } from "./modules/scan/notification.service.js";
import { createScanService } from "./modules/scan/scan.service.js";
import { createAuthService } from "./services/auth.service.js";
import { createEmailService } from "./services/email.service.js";
import { createMemberService } from "./services/member.service.js";
import { createTokenService } from "./services/token.service.js";

/**
 * Creates and configures the Express application instance without binding to a port.
 * Accepts optional injected services/models for isolated Vitest + Supertest testing.
 *
 * @param {ReturnType<typeof getEnv>} [envOverride]
 * @param {object} [deps={}]
 */
export function createApp(envOverride, deps = {}) {
  const env = envOverride || getEnv();
  const app = express();

  const emailService = deps.emailService || createEmailService(env.smtp);
  const tokenService =
    deps.tokenService || createTokenService(env, { RefreshTokenModel: deps.RefreshTokenModel });
  const authService =
    deps.authService ||
    createAuthService({
      env,
      emailService,
      tokenService,
      UserModel: deps.UserModel,
      OtpSessionModel: deps.OtpSessionModel,
      otpGenerator: deps.otpGenerator,
    });
  const memberService =
    deps.memberService ||
    createMemberService({
      MemberModel: deps.MemberModel,
      CounterModel: deps.CounterModel,
      runInTransaction: deps.runInTransaction,
    });
  const businessService =
    deps.businessService ||
    createBusinessService({
      BusinessModel: deps.BusinessModel,
      MemberModel: deps.MemberModel,
      UserModel: deps.UserModel,
      qrConfig: env.qr,
      qrTokenGenerator: deps.qrTokenGenerator,
      maxActiveBusinesses: env.business?.maxActivePerMember,
      runInTransaction: deps.runInTransaction,
    });
  const scanService =
    deps.scanService ||
    createScanService({
      BusinessModel: deps.BusinessModel,
      QrScanEventModel: deps.QrScanEventModel,
      QrScanDedupeStateModel: deps.QrScanDedupeStateModel,
      qrScanConfig: env.qrScan,
      runInTransaction: deps.runInTransaction,
      nowProvider: deps.nowProvider,
    });
  const analyticsService =
    deps.analyticsService ||
    createAnalyticsService({
      BusinessModel: deps.BusinessModel,
      QrScanEventModel: deps.QrScanEventModel,
      analyticsTimezone: env.qrScan?.analyticsTimezone,
      nowProvider: deps.nowProvider,
    });
  const notificationService =
    deps.notificationService ||
    createNotificationService({
      BusinessModel: deps.BusinessModel,
      MemberModel: deps.MemberModel,
      UserModel: deps.UserModel,
      QrScanEventModel: deps.QrScanEventModel,
      NotificationJobModel: deps.NotificationJobModel,
      NotificationScheduleModel: deps.NotificationScheduleModel,
      NotificationQuotaModel: deps.NotificationQuotaModel,
      notificationConfig: env.notifications,
      runInTransaction: deps.runInTransaction,
      nowProvider: deps.nowProvider,
    });
  const auditService =
    deps.auditService || createAdminAuditService({ AuditLogModel: deps.AuditLogModel });
  const adminService =
    deps.adminService ||
    createAdminService({
      MemberModel: deps.MemberModel,
      UserModel: deps.UserModel,
      RefreshTokenModel: deps.RefreshTokenModel,
      auditService,
      runInTransaction: deps.runInTransaction,
    });
  const adminBusinessService =
    deps.adminBusinessService ||
    createAdminBusinessService({
      BusinessModel: deps.BusinessModel,
      MemberModel: deps.MemberModel,
      auditService,
      maxActiveBusinesses: env.business?.maxActivePerMember,
      runInTransaction: deps.runInTransaction,
    });
  const adminAnalyticsService =
    deps.adminAnalyticsService ||
    createAdminAnalyticsService({
      BusinessModel: deps.BusinessModel,
      QrScanEventModel: deps.QrScanEventModel,
      NotificationJobModel: deps.NotificationJobModel,
      NotificationQuotaModel: deps.NotificationQuotaModel,
      notificationConfig: env.notifications,
      nowProvider: deps.nowProvider,
    });
  const authenticate =
    deps.authenticate ||
    createAuthenticateMiddleware({ tokenService, UserModel: deps.UserModel });
  const optionalAuthenticate =
    deps.optionalAuthenticate ||
    createOptionalAuthenticateMiddleware({ tokenService, UserModel: deps.UserModel });

  app.locals.services = {
    emailService,
    tokenService,
    authService,
    memberService,
    businessService,
    scanService,
    analyticsService,
    notificationService,
    auditService,
    adminService,
    adminBusinessService,
    adminAnalyticsService,
  };

  // Disable X-Powered-By header
  app.disable("x-powered-by");

  if (env.trustProxy) {
    app.set("trust proxy", 1);
  }

  // Request correlation ID + structured request logging
  app.use(requestLogger);

  // Ensure Cache-Control: no-store on ALL QR endpoints including pre-controller errors
  // (malformed JSON 400, dangerous key 400, global rate limit 429, admin auth/RBAC 401/403).
  const escapedPrefix = env.apiPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const qrPathPattern = new RegExp(
    `^${escapedPrefix}(?:/businesses/mine/[^/]+/(?:qr(?:/regenerate)?|analytics|scans|notifications)|/businesses/qr/[^/]+(?:/scan)?|/admin/businesses/[^/]+/qr|/admin/analytics/qr/(?:overview|businesses|notifications))/?$`,
    "i"
  );
  app.use((req, res, next) => {
    if (qrPathPattern.test(req.path)) {
      res.setHeader("Cache-Control", "no-store");
    }
    next();
  });

  // Security headers via Helmet
  app.use(
    helmet({
      contentSecurityPolicy: env.swagger.enabled ? false : undefined,
    })
  );

  // CORS driven by environment variables (with credentials support for refresh cookies)
  const corsOptions = buildCorsOptions(env.cors);
  app.use(cors(corsOptions));
  app.options("*", cors(corsOptions));

  // Parse HttpOnly cookies
  app.use(cookieParser());

  // Request body parsing with configured size limits
  app.use(express.json({ limit: env.bodyLimit }));
  app.use(express.urlencoded({ extended: true, limit: env.bodyLimit }));

  // Reject MongoDB operator injection ($..., dot-keys) and prototype pollution keys
  app.use(rejectDangerousKeys);

  // Basic rate limiting applied to versioned API routes
  const apiRateLimiter = createApiRateLimiter(env.rateLimit);
  app.use(env.apiPrefix, apiRateLimiter);

  // Swagger / OpenAPI documentation setup
  if (env.swagger.enabled) {
    const swaggerSpec = buildSwaggerSpec(env);
    app.get(`${env.swagger.path}.json`, (_req, res) => {
      res.json(swaggerSpec);
    });
    app.use(
      env.swagger.path,
      swaggerUi.serve,
      swaggerUi.setup(swaggerSpec, {
        explorer: true,
        customSiteTitle: "MConnect API Docs",
      })
    );
  }

  // Versioned API routes (/api/v1)
  app.use(
    env.apiPrefix,
    createApiRouter({
      env,
      authService,
      memberService,
      businessService,
      scanService,
      analyticsService,
      notificationService,
      adminService,
      adminBusinessService,
      adminAnalyticsService,
      auditService,
      tokenService,
      authenticate,
      optionalAuthenticate,
    })
  );

  // 404 handler for unmatched routes
  app.use(notFoundHandler);

  // Centralized error handler
  app.use(createErrorHandler({ isProduction: env.isProduction }));

  return app;
}

export default createApp;
