import { Router } from "express";
import { createAdminRouter } from "../modules/admin/admin.routes.js";
import { createBusinessRouter } from "../modules/business/business.routes.js";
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
  adminService,
  adminBusinessService,
  auditService,
  tokenService,
  authenticate,
}) {
  const router = Router();

  router.use("/", createHealthRouter(env));
  router.use("/auth", createAuthRouter({ env, authService, tokenService, authenticate }));
  router.use("/members", createMemberRouter({ env, memberService, authenticate }));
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
      auditService,
      authenticate,
    })
  );

  return router;
}
