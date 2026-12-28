import { Router } from "express";
import { createAdminRouter } from "../modules/admin/admin.routes.js";
import { createBusinessRouter } from "../modules/business/business.routes.js";
import { createScanRouter } from "../modules/scan/scan.routes.js";
import { createAuthRouter } from "./auth.routes.js";
import { createHealthRouter } from "./health.routes.js";
import { createMemberRouter } from "./member.routes.js";

/**
 * Aggregates all versioned API routers under /api/v1.
 */
export function createApiRouter({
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
}) {
  const router = Router();

  router.use("/", createHealthRouter(env));
  router.use("/auth", createAuthRouter({ env, authService, tokenService, authenticate }));
  router.use("/members", createMemberRouter({ env, memberService, authenticate }));
  if (scanService && optionalAuthenticate) {
    // Mounted BEFORE dynamic `/businesses/:id`
    router.use(
      "/businesses",
      createScanRouter({
        env,
        scanService,
        analyticsService,
        notificationService,
        authenticate,
        optionalAuthenticate,
      })
    );
  }
  router.use(
    "/businesses",
    createBusinessRouter({ env, businessService, authenticate })
  );
  router.use(
    "/admin",
    createAdminRouter({
      env,
      adminService,
      adminBusinessService,
      adminAnalyticsService,
      auditService,
      authenticate,
    })
  );

  return router;
}
