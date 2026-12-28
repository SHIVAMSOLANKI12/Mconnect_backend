import { describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../app.js";
import { validateEnv } from "../config/env.js";

function buildTestApp(overrides = {}) {
  const env = validateEnv({
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    API_PREFIX: "/api/v1",
    CORS_ORIGINS: "http://localhost:3000",
    SWAGGER_ENABLED: "true",
    SWAGGER_PATH: "/api/v1/docs",
    RATE_LIMIT_MAX: "100",
    BODY_LIMIT: "1kb",
    ...overrides,
  });
  return createApp(env);
}

describe("GET /api/v1/health", () => {
  it("returns 200 with truthful database and provider status", async () => {
    const app = buildTestApp();
    const res = await request(app).get("/api/v1/health");

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.service).toBe("mconnect-backend");
    expect(res.body.apiPrefix).toBe("/api/v1");
    expect(res.body.database.connected).toBe(false);
    expect(["not_configured", "disconnected"]).toContain(res.body.database.status);
    expect(res.body.providers).toEqual({
      smtpEmail: { configured: false },
    });
    expect(typeof res.body.uptimeSeconds).toBe("number");
    expect(res.body.timestamp).toBeTruthy();
  });

  it("includes Helmet security headers, request ID, and rate limit headers", async () => {
    const app = buildTestApp();
    const res = await request(app).get("/api/v1/health");

    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-frame-options"]).toBe("SAMEORIGIN");
    expect(res.headers["x-powered-by"]).toBeUndefined();
    expect(res.headers["x-request-id"]).toBeTruthy();
    expect(res.headers["ratelimit-limit"]).toBe("100");
  });

  it("exposes OpenAPI JSON spec including Phase 1 and Phase 2 auth routes", async () => {
    const app = buildTestApp();
    const res = await request(app).get("/api/v1/docs.json");

    expect(res.status).toBe(200);
    expect(res.body.openapi).toBe("3.0.3");
    expect(res.body.paths["/api/v1/health"]).toBeDefined();
    expect(res.body.paths["/api/v1/auth/send-otp"]).toBeDefined();
    expect(res.body.paths["/api/v1/auth/verify-otp"]).toBeDefined();
    expect(res.body.paths["/api/v1/auth/refresh"]).toBeDefined();
    expect(res.body.paths["/api/v1/auth/me"]).toBeDefined();
    expect(res.body.paths["/api/v1/auth/logout"]).toBeDefined();
    expect(res.body.paths["/api/v1/members"]).toBeDefined();
    expect(res.body.paths["/api/v1/members"].get).toBeDefined();
    expect(res.body.paths["/api/v1/members/me"]).toBeDefined();
    expect(res.body.paths["/api/v1/members/profile"]).toBeDefined();
    expect(res.body.paths["/api/v1/members/profile"].post).toBeDefined();
    expect(res.body.paths["/api/v1/members/profile"].patch).toBeDefined();
    expect(res.body.paths["/api/v1/members/{id}"]).toBeDefined();
    expect(res.body.paths["/api/v1/members/{id}"].get).toBeDefined();
    expect(res.body.paths["/api/v1/members/profile/resubmit"].post).toBeDefined();
    expect(res.body.paths["/api/v1/admin/dashboard/stats"].get).toBeDefined();
    expect(res.body.paths["/api/v1/admin/members"].get).toBeDefined();
    expect(res.body.paths["/api/v1/admin/members/{id}"].get).toBeDefined();
    expect(res.body.paths["/api/v1/admin/members/{id}"].patch).toBeDefined();
    expect(res.body.paths["/api/v1/admin/members/{id}/approval"].patch).toBeDefined();
    expect(res.body.paths["/api/v1/admin/members/{id}/account-status"].patch).toBeDefined();
    expect(res.body.paths["/api/v1/admin/audit-logs"].get).toBeDefined();

    // M5: Verify response schemas, ErrorResponse refs, 429 docs, and approved-only wording
    const adminOps = [
      ["/api/v1/admin/dashboard/stats", "get"],
      ["/api/v1/admin/members", "get"],
      ["/api/v1/admin/members/{id}", "get"],
      ["/api/v1/admin/members/{id}", "patch"],
      ["/api/v1/admin/members/{id}/approval", "patch"],
      ["/api/v1/admin/members/{id}/account-status", "patch"],
      ["/api/v1/admin/audit-logs", "get"],
    ];
    for (const [pathKey, method] of adminOps) {
      const op = res.body.paths[pathKey][method];
      expect(op.responses["200"].content["application/json"].schema.$ref).toBeTruthy();
      expect(op.responses["401"].content["application/json"].schema.$ref).toBe(
        "#/components/schemas/ErrorResponse"
      );
      expect(op.responses["403"].content["application/json"].schema.$ref).toBe(
        "#/components/schemas/ErrorResponse"
      );
      expect(op.responses["429"].content["application/json"].schema.$ref).toBe(
        "#/components/schemas/ErrorResponse"
      );
    }

    expect(res.body.paths["/api/v1/members"].get.description).toMatch(/approved/i);
    expect(res.body.paths["/api/v1/members/{id}"].get.description).toMatch(/approved/i);
    expect(
      res.body.paths["/api/v1/members/profile"].post.responses["429"].content["application/json"]
        .schema.$ref
    ).toBe("#/components/schemas/ErrorResponse");
    expect(
      res.body.paths["/api/v1/members/profile"].patch.responses["429"].content["application/json"]
        .schema.$ref
    ).toBe("#/components/schemas/ErrorResponse");
    expect(
      res.body.paths["/api/v1/members/profile/resubmit"].post.responses["429"].content[
        "application/json"
      ].schema.$ref
    ).toBe("#/components/schemas/ErrorResponse");

    // Phase 4.2: Business Owner OpenAPI routes (NO public/admin business endpoints yet)
    const businessOwnerOps = [
      ["/api/v1/businesses", "post", "201"],
      ["/api/v1/businesses/mine", "get", "200"],
      ["/api/v1/businesses/mine/{id}", "get", "200"],
      ["/api/v1/businesses/mine/{id}", "patch", "200"],
      ["/api/v1/businesses/mine/{id}/resubmit", "post", "200"],
      ["/api/v1/businesses/mine/{id}", "delete", "200"],
    ];
    for (const [pathKey, method, okStatus] of businessOwnerOps) {
      const op = res.body.paths[pathKey][method];
      expect(op.responses[okStatus].content["application/json"].schema.$ref).toBeTruthy();
      expect(op.responses["401"].content["application/json"].schema.$ref).toBe(
        "#/components/schemas/ErrorResponse"
      );
      expect(op.responses["403"].content["application/json"].schema.$ref).toBe(
        "#/components/schemas/ErrorResponse"
      );
      expect(op.responses["429"].content["application/json"].schema.$ref).toBe(
        "#/components/schemas/ErrorResponse"
      );
    }
    // Phase 4.3: Public Business Directory OpenAPI routes (NO admin business endpoints yet)
    const publicBusinessOps = [
      ["/api/v1/businesses", "get"],
      ["/api/v1/businesses/{id}", "get"],
    ];
    for (const [pathKey, method] of publicBusinessOps) {
      const op = res.body.paths[pathKey][method];
      expect(op.responses["200"].content["application/json"].schema.$ref).toBeTruthy();
      expect(op.responses["400"].content["application/json"].schema.$ref).toBe(
        "#/components/schemas/ErrorResponse"
      );
      expect(op.responses["429"].content["application/json"].schema.$ref).toBe(
        "#/components/schemas/ErrorResponse"
      );
    }
    expect(
      res.body.paths["/api/v1/businesses/{id}"].get.responses["404"].content["application/json"]
        .schema.$ref
    ).toBe("#/components/schemas/ErrorResponse");

    // Phase 4.4: Admin Business Moderation OpenAPI routes
    const adminBusinessOps = [
      ["/api/v1/admin/businesses", "get"],
      ["/api/v1/admin/businesses/{id}", "get"],
      ["/api/v1/admin/businesses/{id}", "patch"],
      ["/api/v1/admin/businesses/{id}/approval", "patch"],
      ["/api/v1/admin/businesses/{id}/account-status", "patch"],
      ["/api/v1/admin/businesses/{id}/audit-logs", "get"],
    ];
    for (const [pathKey, method] of adminBusinessOps) {
      const op = res.body.paths[pathKey][method];
      expect(op.responses["200"].content["application/json"].schema.$ref).toBeTruthy();
      expect(op.responses["401"].content["application/json"].schema.$ref).toBe(
        "#/components/schemas/ErrorResponse"
      );
      expect(op.responses["403"].content["application/json"].schema.$ref).toBe(
        "#/components/schemas/ErrorResponse"
      );
      expect(op.responses["429"].content["application/json"].schema.$ref).toBe(
        "#/components/schemas/ErrorResponse"
      );
    }

    // F1: AdminBusinessMutation schema matches actual mutation response shape verbatim
    const mutationSchema = res.body.components.schemas.AdminBusinessMutation;
    expect(mutationSchema).toBeDefined();
    expect(
      res.body.components.schemas.AdminBusinessMutationResponse.properties.data.properties.business
        .$ref
    ).toBe("#/components/schemas/AdminBusinessMutation");
    expect(mutationSchema.properties.approvalReviewedBy).toBeDefined();
    expect(mutationSchema.properties.businessPhone).toBeUndefined();
    expect(mutationSchema.properties.whatsappNumber).toBeUndefined();
    expect(mutationSchema.properties.createdAt).toBeUndefined();
    for (const patchPath of [
      "/api/v1/admin/businesses/{id}/approval",
      "/api/v1/admin/businesses/{id}/account-status",
      "/api/v1/admin/businesses/{id}",
    ]) {
      expect(
        res.body.paths[patchPath].patch.responses["200"].content["application/json"].schema.$ref
      ).toBe("#/components/schemas/AdminBusinessMutationResponse");
    }

    // Phase 4.6: Business QR Code OpenAPI routes
    expect(res.body.paths["/api/v1/businesses/mine/{id}/qr"].get.security).toBeDefined();
    expect(res.body.paths["/api/v1/businesses/mine/{id}/qr"].post.security).toBeDefined();
    expect(
      res.body.paths["/api/v1/businesses/mine/{id}/qr/regenerate"].post.security
    ).toBeDefined();
    expect(res.body.paths["/api/v1/businesses/qr/{token}"].get.security).toBeUndefined();
    expect(
      res.body.paths["/api/v1/businesses/qr/{token}"].get.responses["404"].content[
        "application/json"
      ].schema.$ref
    ).toBe("#/components/schemas/ErrorResponse");
    expect(res.body.paths["/api/v1/admin/businesses/{id}/qr"].delete.security).toBeDefined();
    expect(
      res.body.paths["/api/v1/admin/businesses/{id}/qr"].delete.responses["200"].content[
        "application/json"
      ].schema.$ref
    ).toBe("#/components/schemas/AdminRevokeQrResponse");

    // Phase 5.1: Explicit QR scan tracking OpenAPI route
    const scanOp = res.body.paths["/api/v1/businesses/qr/{token}/scan"].post;
    expect(scanOp).toBeDefined();
    expect(scanOp.responses["202"].content["application/json"].schema.$ref).toBe(
      "#/components/schemas/RecordQrScanResponse"
    );
    expect(scanOp.responses["200"].content["application/json"].schema.$ref).toBe(
      "#/components/schemas/RecordQrScanResponse"
    );
    for (const status of ["400", "401", "403", "404", "429", "503"]) {
      expect(scanOp.responses[status].content["application/json"].schema.$ref).toBe(
        "#/components/schemas/ErrorResponse"
      );
    }

    // Phase 5.2: Owner QR analytics & scan history OpenAPI routes
    for (const [p, schemaRef] of [
      ["/api/v1/businesses/mine/{id}/analytics", "#/components/schemas/BusinessAnalyticsResponse"],
      ["/api/v1/businesses/mine/{id}/scans", "#/components/schemas/BusinessScansResponse"],
    ]) {
      const op = res.body.paths[p].get;
      expect(op).toBeDefined();
      expect(op.security).toBeDefined();
      expect(op.responses["200"].content["application/json"].schema.$ref).toBe(schemaRef);
      for (const status of ["400", "401", "403", "404", "429"]) {
        expect(op.responses[status].content["application/json"].schema.$ref).toBe(
          "#/components/schemas/ErrorResponse"
        );
      }
    }

    // Phase 5.3: Owner business notification preference OpenAPI routes
    for (const [p, method] of [
      ["/api/v1/businesses/mine/{id}/notifications", "get"],
      ["/api/v1/businesses/mine/{id}/notifications", "patch"],
    ]) {
      const op = res.body.paths[p][method];
      expect(op).toBeDefined();
      expect(op.security).toBeDefined();
      expect(op.responses["200"].content["application/json"].schema.$ref).toBe(
        "#/components/schemas/BusinessNotificationsResponse"
      );
      for (const status of ["400", "401", "403", "404", "429"]) {
        expect(op.responses[status].content["application/json"].schema.$ref).toBe(
          "#/components/schemas/ErrorResponse"
        );
      }
    }

    // Phase 5.4: Super Admin QR Analytics & Notification Monitoring OpenAPI routes
    for (const [p, schemaRef] of [
      ["/api/v1/admin/analytics/qr/overview", "#/components/schemas/AdminQrOverviewResponse"],
      ["/api/v1/admin/analytics/qr/businesses", "#/components/schemas/AdminQrBusinessesResponse"],
      ["/api/v1/admin/analytics/qr/notifications", "#/components/schemas/AdminQrNotificationsResponse"],
    ]) {
      const op = res.body.paths[p].get;
      expect(op).toBeDefined();
      expect(op.security).toBeDefined();
      expect(op.responses["200"].content["application/json"].schema.$ref).toBe(schemaRef);
      for (const status of ["400", "401", "403", "429"]) {
        expect(op.responses[status].content["application/json"].schema.$ref).toBe(
          "#/components/schemas/ErrorResponse"
        );
      }
    }
  });

  it("returns standardized 404 JSON payload for unknown routes", async () => {
    const app = buildTestApp();
    const res = await request(app).get("/api/v1/does-not-exist");

    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe("ROUTE_NOT_FOUND");
    expect(res.body.message).toContain("Route not found");
  });

  it("allows configured CORS origin with credentials and denies unconfigured origin", async () => {
    const app = buildTestApp({ CORS_ORIGINS: "http://localhost:3000" });

    const allowed = await request(app)
      .get("/api/v1/health")
      .set("Origin", "http://localhost:3000");
    expect(allowed.status).toBe(200);
    expect(allowed.headers["access-control-allow-origin"]).toBe("http://localhost:3000");
    expect(allowed.headers["access-control-allow-credentials"]).toBe("true");

    const denied = await request(app)
      .get("/api/v1/health")
      .set("Origin", "https://evil.example.com");
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe("CORS_ORIGIN_DENIED");
  });

  it("handles malformed JSON cleanly via centralized error handler", async () => {
    const app = buildTestApp();
    const res = await request(app)
      .post("/api/v1/health")
      .set("Content-Type", "application/json")
      .send('{"invalid": json}');

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe("INVALID_JSON");
    expect(res.body.message).toBeTruthy();
  });
});
