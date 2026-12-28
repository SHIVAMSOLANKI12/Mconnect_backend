import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../app.js";
import { validateEnv } from "../config/env.js";
import {
  BUSINESS_APPROVAL_STATUSES,
  MEMBER_APPROVAL_STATUSES,
  USER_ROLES,
  USER_STATUSES,
} from "../constants/domain.js";
import { getZonedDayStartUtc } from "../modules/scan/analytics.service.js";
import { formatDateInTimezone } from "../modules/scan/scan.service.js";
import { generateQrToken } from "../utils/qr.js";

function createObjectId() {
  return crypto.randomBytes(12).toString("hex");
}

function matchSimple(doc, query = {}) {
  for (const [k, v] of Object.entries(query)) {
    const actual = k === "_id" ? doc.id : doc[k];
    if (v && typeof v === "object" && !(v instanceof Date) && ("$gte" in v || "$lt" in v)) {
      if ("$gte" in v && (!(actual instanceof Date) || actual.getTime() < v.$gte.getTime())) {
        return false;
      }
      if ("$lt" in v && (!(actual instanceof Date) || actual.getTime() >= v.$lt.getTime())) {
        return false;
      }
      continue;
    }
    const aStr = actual && typeof actual === "object" && !(actual instanceof Date) ? actual.toString() : actual;
    const vStr = v && typeof v === "object" && !(v instanceof Date) ? v.toString() : v;
    if (aStr !== vStr) return false;
  }
  return true;
}

function createAnalyticsStores() {
  const users = [];
  const members = [];
  const businesses = [];
  const events = [];
  let lastPipeline = null;
  let lastFindProjection = null;

  const UserModel = {
    addUser(overrides = {}) {
      const id = createObjectId();
      const doc = {
        id,
        _id: { toString: () => id },
        email: `${id}@example.com`,
        role: overrides.role || USER_ROLES.COMMUNITY_MEMBER,
        status: overrides.status || USER_STATUSES.ACTIVE,
        emailVerifiedAt:
          overrides.emailVerifiedAt === undefined ? new Date() : overrides.emailVerifiedAt,
      };
      users.push(doc);
      return doc;
    },
    findById(id) {
      const s = id?.toString?.() ?? id;
      return Promise.resolve(users.find((u) => u.id === s) || null);
    },
  };

  const MemberModel = {
    addMember(userId) {
      const id = createObjectId();
      const doc = {
        id,
        _id: { toString: () => id },
        userId,
        approvalStatus: MEMBER_APPROVAL_STATUSES.APPROVED,
        activeBusinessCount: 1,
      };
      members.push(doc);
      return doc;
    },
  };

  const BusinessModel = {
    addBusiness(overrides = {}) {
      const id = createObjectId();
      const doc = {
        id,
        _id: { toString: () => id },
        ownerUserId: overrides.ownerUserId,
        ownerMemberId: overrides.ownerMemberId,
        name: "Analytics Test Biz",
        category: "Textiles & Garments",
        kshetra: "Annapurna",
        isActive: overrides.isActive ?? true,
        archivedAt: overrides.archivedAt ?? null,
        approvalStatus: overrides.approvalStatus || BUSINESS_APPROVAL_STATUSES.APPROVED,
        ...(overrides.qrCodeValue !== undefined ? { qrCodeValue: overrides.qrCodeValue } : {}),
      };
      businesses.push(doc);
      return doc;
    },
    findOne(query) {
      const chain = {
        select() {
          return chain;
        },
        then(resolve, reject) {
          const found = businesses.find((b) => matchSimple(b, query)) || null;
          return Promise.resolve(found).then(resolve, reject);
        },
      };
      return chain;
    },
  };

  const QrScanEventModel = {
    addEvent({
      businessId,
      occurredAt,
      source = "mobile_app",
      counted = true,
      dailyVisitorHash,
      clientEventId,
      seqId,
    }) {
      const id = seqId || createObjectId();
      const doc = {
        id,
        _id: { toString: () => id },
        businessId,
        occurredAt: new Date(occurredAt),
        source,
        counted,
        clientEventId: clientEventId || crypto.randomUUID(),
        dailyVisitorHash: dailyVisitorHash || crypto.createHash("sha256").update(id).digest("hex"),
        createdAt: new Date("2026-12-28T10:00:00.000Z"), // Intentionally differs from occurredAt!
      };
      events.push(doc);
      return doc;
    },
    async aggregate(pipeline) {
      lastPipeline = pipeline;
      const match = pipeline[0]?.$match || {};
      const tz = pipeline[1]?.$project?.day?.$dateToString?.timezone || "Asia/Kolkata";
      const matched = events.filter((e) => matchSimple(e, match));

      const visitsMap = new Map();
      const dayVisitorPairs = new Set();
      const uniquesMap = new Map();
      const sourceMap = new Map();

      for (const e of matched) {
        const day = formatDateInTimezone(e.occurredAt, tz);
        visitsMap.set(day, (visitsMap.get(day) || 0) + 1);
        const pairKey = `${day}|${e.dailyVisitorHash}`;
        if (!dayVisitorPairs.has(pairKey)) {
          dayVisitorPairs.add(pairKey);
          uniquesMap.set(day, (uniquesMap.get(day) || 0) + 1);
        }
        sourceMap.set(e.source, (sourceMap.get(e.source) || 0) + 1);
      }

      return [
        {
          dailyVisits: Array.from(visitsMap.entries()).map(([_id, qualifiedVisits]) => ({
            _id,
            qualifiedVisits,
          })),
          dailyUniques: Array.from(uniquesMap.entries()).map(([_id, approximateUniqueVisitors]) => ({
            _id,
            approximateUniqueVisitors,
          })),
          sources: Array.from(sourceMap.entries()).map(([_id, count]) => ({ _id, count })),
        },
      ];
    },
    async countDocuments(filter) {
      return events.filter((e) => matchSimple(e, filter)).length;
    },
    find(filter) {
      let projection = null;
      let skipN = 0;
      let limitN = 20;
      const chain = {
        select(p) {
          projection = p;
          lastFindProjection = p;
          return chain;
        },
        sort() {
          return chain;
        },
        skip(n) {
          skipN = n;
          return chain;
        },
        limit(n) {
          limitN = n;
          return chain;
        },
        lean() {
          const rows = events
            .filter((e) => matchSimple(e, filter))
            .sort((a, b) => {
              const dt = b.occurredAt.getTime() - a.occurredAt.getTime();
              if (dt !== 0) return dt;
              return b.id.localeCompare(a.id);
            })
            .slice(skipN, skipN + limitN)
            .map((e) => {
              if (projection === "occurredAt source") {
                return { _id: e._id, occurredAt: e.occurredAt, source: e.source };
              }
              return { ...e };
            });
          return Promise.resolve(rows);
        },
      };
      return chain;
    },
  };

  return {
    users,
    members,
    businesses,
    events,
    getLastPipeline: () => lastPipeline,
    getLastFindProjection: () => lastFindProjection,
    UserModel,
    MemberModel,
    BusinessModel,
    QrScanEventModel,
    QrScanDedupeStateModel: {},
    AuditLogModel: { create: async () => { throw new Error("Unexpected AuditLog write"); } },
  };
}

describe("Phase 5.2 – Owner QR Analytics & Scan History (Isolated Mocks)", () => {
  const baseEnv = {
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    API_PREFIX: "/api/v1",
    JWT_ACCESS_SECRET: "test_jwt_access_secret_min_32_characters_long",
    JWT_REFRESH_SECRET: "test_jwt_refresh_secret_min_32_characters_long",
    JWT_ISSUER: "mconnect-api",
    JWT_AUDIENCE: "mconnect-client",
    QR_PUBLIC_BASE_URL: "https://mconnect.example.com",
    QR_SCAN_HMAC_SECRET: "test_qr_scan_hmac_secret_min_32_characters_xyz",
    ANALYTICS_TIMEZONE: "Asia/Kolkata",
    BUSINESS_OWNER_READ_RATE_LIMIT_MAX: "200",
    RATE_LIMIT_MAX: "500",
    SWAGGER_ENABLED: "false",
  };

  // Fixed request time: 2026-12-28 19:00:00Z = 2026-12-29 00:30:00 IST (differs from UTC date!)
  const fixedNow = new Date("2026-12-28T19:00:00.000Z");

  let stores;
  let ownerUser;
  let otherUser;
  let ownerToken;
  let otherToken;
  let biz;
  let app;

  function signToken(user) {
    return jwt.sign(
      { sub: user.id, role: user.role, typ: "access" },
      baseEnv.JWT_ACCESS_SECRET,
      { algorithm: "HS256", issuer: baseEnv.JWT_ISSUER, audience: baseEnv.JWT_AUDIENCE, expiresIn: "15m" }
    );
  }

  beforeEach(() => {
    stores = createAnalyticsStores();
    ownerUser = stores.UserModel.addUser();
    otherUser = stores.UserModel.addUser();
    const m = stores.MemberModel.addMember(ownerUser.id);
    biz = stores.BusinessModel.addBusiness({ ownerUserId: ownerUser.id, ownerMemberId: m.id });
    ownerToken = signToken(ownerUser);
    otherToken = signToken(otherUser);

    app = createApp(validateEnv(baseEnv), {
      UserModel: stores.UserModel,
      MemberModel: stores.MemberModel,
      BusinessModel: stores.BusinessModel,
      QrScanEventModel: stores.QrScanEventModel,
      QrScanDedupeStateModel: stores.QrScanDedupeStateModel,
      AuditLogModel: stores.AuditLogModel,
      nowProvider: () => new Date(fixedNow.getTime()),
    });
  });

  it("enforces authentication, email verification, blocked status, IDOR 404, malformed ID 400, and no-store", async () => {
    const unverified = stores.UserModel.addUser({ emailVerifiedAt: null });
    const blocked = stores.UserModel.addUser({ status: USER_STATUSES.BLOCKED });

    for (const p of [
      `/api/v1/businesses/mine/${biz.id}/analytics`,
      `/api/v1/businesses/mine/${biz.id}/scans`,
    ]) {
      const r401 = await request(app).get(p);
      expect(r401.status).toBe(401);
      expect(r401.headers["cache-control"]).toBe("no-store");

      const rBadJwt = await request(app).get(p).set("Authorization", "Bearer bad.jwt.val");
      expect(rBadJwt.status).toBe(401);
      expect(rBadJwt.headers["cache-control"]).toBe("no-store");

      const rUnv = await request(app).get(p).set("Authorization", `Bearer ${signToken(unverified)}`);
      expect(rUnv.status).toBe(403);
      expect(rUnv.headers["cache-control"]).toBe("no-store");

      const rBlk = await request(app).get(p).set("Authorization", `Bearer ${signToken(blocked)}`);
      expect(rBlk.status).toBe(403);
      expect(rBlk.headers["cache-control"]).toBe("no-store");

      const rIdor = await request(app).get(p).set("Authorization", `Bearer ${otherToken}`);
      expect(rIdor.status).toBe(404);
      expect(rIdor.body.code).toBe("BUSINESS_NOT_FOUND");
      expect(rIdor.headers["cache-control"]).toBe("no-store");

      const rMiss = await request(app)
        .get(p.replace(biz.id, createObjectId()))
        .set("Authorization", `Bearer ${ownerToken}`);
      expect(rMiss.status).toBe(404);
    }

    const rBadId = await request(app)
      .get("/api/v1/businesses/mine/not-an-objectid/analytics")
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(rBadId.status).toBe(400);
    expect(rBadId.headers["cache-control"]).toBe("no-store");
  });

  it("computes exact counted-only totals, IST day boundaries, daily approx uniques, source breakdown, zero-fill, and today independent of range", async () => {
    const hashV1 = "1".repeat(64);
    const hashV2 = "2".repeat(64);
    const hashV1NextDay = "3".repeat(64); // Rotated at IST midnight!
    const otherBiz = stores.BusinessModel.addBusiness({
      ownerUserId: otherUser.id,
      ownerMemberId: createObjectId(),
    });

    // 2026-12-28 IST (2026-12-27T18:30:00Z .. 2026-12-28T18:30:00Z)
    // Visitor 1 twice counted (e.g. 10:00 IST & 11:15 IST) + 1 suppressed at 10:10 IST
    stores.QrScanEventModel.addEvent({ businessId: biz.id, occurredAt: "2026-12-28T04:30:00.000Z", source: "mobile_app", counted: true, dailyVisitorHash: hashV1 });
    stores.QrScanEventModel.addEvent({ businessId: biz.id, occurredAt: "2026-12-28T04:40:00.000Z", source: "mobile_app", counted: false, dailyVisitorHash: hashV1 });
    stores.QrScanEventModel.addEvent({ businessId: biz.id, occurredAt: "2026-12-28T05:45:00.000Z", source: "web_fallback", counted: true, dailyVisitorHash: hashV1 });
    // Visitor 2 once counted on 2026-12-28 IST
    stores.QrScanEventModel.addEvent({ businessId: biz.id, occurredAt: "2026-12-28T18:29:59.999Z", source: "unknown", counted: true, dailyVisitorHash: hashV2 });
    // Exactly at IST midnight (2026-12-29 00:00:00 IST = 2026-12-28T18:30:00Z) -> belongs to 2026-12-29 IST (today!)
    stores.QrScanEventModel.addEvent({ businessId: biz.id, occurredAt: "2026-12-28T18:30:00.000Z", source: "mobile_app", counted: true, dailyVisitorHash: hashV1NextDay });
    // Other business event -> MUST be excluded
    stores.QrScanEventModel.addEvent({ businessId: otherBiz.id, occurredAt: "2026-12-28T18:35:00.000Z", source: "mobile_app", counted: true, dailyVisitorHash: hashV1NextDay });

    // Confirm IST midnight conversion helper is exact and independent of host timezone
    expect(getZonedDayStartUtc("2026-12-29", "Asia/Kolkata").toISOString()).toBe(
      "2026-12-28T18:30:00.000Z"
    );

    // Default preset=7d (2026-12-23..2026-12-29 IST since fixedNow is 00:30 IST on Dec 29)
    const res7d = await request(app)
      .get(`/api/v1/businesses/mine/${biz.id}/analytics`)
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(res7d.status).toBe(200);
    expect(res7d.headers["cache-control"]).toBe("no-store");
    expect(res7d.body.data.timezone).toBe("Asia/Kolkata");
    expect(res7d.body.data.range).toEqual({ from: "2026-12-23", to: "2026-12-29" });
    expect(res7d.body.data.dailyTrend).toHaveLength(7);
    expect(res7d.body.data.summary).toEqual({
      qualifiedVisits: 4, // 3 on Dec 28 + 1 on Dec 29 (suppressed & otherBiz excluded)
      todayQualifiedVisits: 1, // Dec 29 IST only
      averageDailyQualifiedVisits: 0.57, // 4/7
      averageDailyApproximateUniqueVisitors: 0.43, // (2 on Dec 28 + 1 on Dec 29) / 7
    });
    expect(res7d.body.data.sourceBreakdown).toEqual({
      mobile_app: 2,
      web_fallback: 1,
      unknown: 1,
    });
    expect(res7d.body.data.retentionDays).toBe(365);
    expect(res7d.body.data.retention.partiallyRetained).toBe(false);

    const dec28 = res7d.body.data.dailyTrend.find((d) => d.date === "2026-12-28");
    expect(dec28).toEqual({ date: "2026-12-28", qualifiedVisits: 3, approximateUniqueVisitors: 2 });
    const dec23 = res7d.body.data.dailyTrend.find((d) => d.date === "2026-12-23");
    expect(dec23).toEqual({ date: "2026-12-23", qualifiedVisits: 0, approximateUniqueVisitors: 0 });

    // Historical custom range NOT including today -> todayQualifiedVisits STILL equals 1!
    const hist = await request(app)
      .get(`/api/v1/businesses/mine/${biz.id}/analytics?from=2026-12-28&to=2026-12-28`)
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(hist.status).toBe(200);
    expect(hist.body.data.summary.qualifiedVisits).toBe(3);
    expect(hist.body.data.summary.todayQualifiedVisits).toBe(1);

    // Ensure pipeline explicitly matched counted:true and used NO $addToSet
    const pipeStr = JSON.stringify(stores.getLastPipeline());
    expect(pipeStr).toContain('"counted":true');
    expect(pipeStr).not.toContain("$addToSet");
  });

  it("validates presets, custom ranges, 90-day cap, leap dates, future dates, and 365-day logical retention cutoff", async () => {
    for (const badQuery of [
      "preset=invalid",
      "preset=7d&from=2026-12-20&to=2026-12-28",
      "from=2026-12-20",
      "to=2026-12-28",
      "from=2026-12-28&to=2026-12-20",
      "from=2026-02-29&to=2026-02-29", // 2026 is not leap year
      "from=2026-04-31&to=2026-04-31",
      "from=2026-12-30&to=2026-12-30", // future IST date
      "from=2026-09-30&to=2026-12-29", // 91 calendar days!
      "timezone=UTC", // unknown / forbidden override
      "ownerUserId=" + ownerUser.id,
    ]) {
      const r = await request(app)
        .get(`/api/v1/businesses/mine/${biz.id}/analytics?${badQuery}`)
        .set("Authorization", `Bearer ${ownerToken}`);
      expect(r.status).toBe(400);
    }

    // Exact 90 calendar days (2026-10-01..2026-12-29 inclusive) succeeds!
    const exact90 = await request(app)
      .get(`/api/v1/businesses/mine/${biz.id}/analytics?from=2026-10-01&to=2026-12-29`)
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(exact90.status).toBe(200);
    expect(exact90.body.data.dailyTrend).toHaveLength(90);

    // Preset=today & preset=30d
    const todayRes = await request(app)
      .get(`/api/v1/businesses/mine/${biz.id}/analytics?preset=today`)
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(todayRes.status).toBe(200);
    expect(todayRes.body.data.dailyTrend).toHaveLength(1);
    const r30 = await request(app)
      .get(`/api/v1/businesses/mine/${biz.id}/analytics?preset=30d`)
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(r30.status).toBe(200);
    expect(r30.body.data.dailyTrend).toHaveLength(30);

    // Wholly outside 365-day retention -> 400 RANGE_OUTSIDE_RETENTION
    const tooOld = await request(app)
      .get(`/api/v1/businesses/mine/${biz.id}/analytics?from=2025-12-01&to=2025-12-10`)
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(tooOld.status).toBe(400);
    expect(tooOld.body.code).toBe("RANGE_OUTSIDE_RETENTION");

    // Partially retained range -> 200 with partiallyRetained=true & clamps expired-but-undeleted events
    stores.QrScanEventModel.addEvent({
      businessId: biz.id,
      occurredAt: "2025-12-27T00:00:00.000Z", // logically expired (>365d before fixedNow)
      counted: true,
    });
    const partial = await request(app)
      .get(`/api/v1/businesses/mine/${biz.id}/analytics?from=2025-12-25&to=2026-01-05`)
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(partial.status).toBe(200);
    expect(partial.body.data.retention.partiallyRetained).toBe(true);
    expect(partial.body.data.summary.qualifiedVisits).toBe(0);
  });

  it("paginates owner-safe scan history with source filtering, tie-break ordering, safe projection, and lifecycle retention", async () => {
    // Archive business & remove QR token — historical owner analytics MUST still work!
    biz.isActive = false;
    biz.archivedAt = new Date();
    delete biz.qrCodeValue;

    const e1 = stores.QrScanEventModel.addEvent({ businessId: biz.id, occurredAt: "2026-12-28T10:00:00.000Z", source: "mobile_app", counted: true, seqId: "000000000000000000000001" });
    const e2 = stores.QrScanEventModel.addEvent({ businessId: biz.id, occurredAt: "2026-12-28T10:00:00.000Z", source: "mobile_app", counted: true, seqId: "000000000000000000000002" });
    stores.QrScanEventModel.addEvent({ businessId: biz.id, occurredAt: "2026-12-28T10:00:00.000Z", source: "mobile_app", counted: false, seqId: "000000000000000000000003" });
    stores.QrScanEventModel.addEvent({ businessId: biz.id, occurredAt: "2026-12-28T09:00:00.000Z", source: "web_fallback", counted: true, seqId: "000000000000000000000004" });

    // Equal timestamps tie-break deterministically by _id desc
    const page1 = await request(app)
      .get(`/api/v1/businesses/mine/${biz.id}/scans?source=mobile_app&page=1&limit=1`)
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(page1.status).toBe(200);
    expect(page1.headers["cache-control"]).toBe("no-store");
    expect(page1.body.data.scans).toHaveLength(1);
    expect(page1.body.data.scans[0].id).toBe(e2.id);
    expect(page1.body.data.pagination).toEqual({
      page: 1,
      limit: 1,
      total: 2,
      totalPages: 2,
      hasNextPage: true,
      hasPrevPage: false,
    });
    expect(stores.getLastFindProjection()).toBe("occurredAt source");

    // Ensure NO private/internal fields leak
    const raw = JSON.stringify(page1.body);
    for (const forbidden of [
      "dailyVisitorHash",
      "dedupeKey",
      "clientEventId",
      e2.dailyVisitorHash,
      e2.clientEventId,
    ]) {
      expect(raw).not.toContain(forbidden);
    }

    // Invalid pagination / excessive skip depth rejected
    for (const bad of ["limit=51", "page=101", "page=0", "source=sms"]) {
      const r = await request(app)
        .get(`/api/v1/businesses/mine/${biz.id}/scans?${bad}`)
        .set("Authorization", `Bearer ${ownerToken}`);
      expect(r.status).toBe(400);
    }

    // Analytics works identically on archived business without QR
    const archAnalytics = await request(app)
      .get(`/api/v1/businesses/mine/${biz.id}/analytics`)
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(archAnalytics.status).toBe(200);
    expect(archAnalytics.body.data.summary.qualifiedVisits).toBe(3);

    // Unused variable guard
    expect(e1.id).toBe("000000000000000000000001");
  });
});
