import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { createApp } from "../app.js";
import { validateEnv } from "../config/env.js";
import {
  BUSINESS_APPROVAL_STATUSES,
  COLLECTIONS,
  MEMBER_APPROVAL_STATUSES,
  USER_ROLES,
  USER_STATUSES,
} from "../constants/domain.js";
import {
  NOTIFICATION_JOB_STATUSES,
  NOTIFICATION_JOB_TERMINAL_TTL_SECONDS,
} from "../models/NotificationJob.js";
import { QrScanEvent } from "../models/QrScanEvent.js";
import { getZonedDayStartUtc } from "../modules/scan/analytics.service.js";
import { getQuotaBuckets } from "../modules/scan/notification.service.js";
import { formatDateInTimezone } from "../modules/scan/scan.service.js";

function createObjectId() {
  return crypto.randomBytes(12).toString("hex");
}

function getPathValue(doc, path) {
  return path.split(".").reduce((acc, part) => (acc == null ? undefined : acc[part]), doc);
}

function toComparable(val) {
  if (val && typeof val === "object" && !(val instanceof Date) && !(val instanceof RegExp)) {
    return typeof val.toString === "function" ? val.toString() : val;
  }
  return val;
}

function matchQuery(doc, query = {}) {
  for (const [k, v] of Object.entries(query)) {
    const actual = k === "_id" ? doc.id : getPathValue(doc, k);
    if (v instanceof RegExp) {
      if (typeof actual !== "string" || !v.test(actual)) return false;
      continue;
    }
    if (
      v &&
      typeof v === "object" &&
      !(v instanceof Date) &&
      ("$gte" in v || "$lt" in v || "$lte" in v || "$in" in v || "$ne" in v || "$exists" in v)
    ) {
      if ("$exists" in v) {
        const exists = actual !== undefined;
        if (exists !== Boolean(v.$exists)) return false;
      }
      if ("$ne" in v) {
        if (v.$ne === null) {
          if (actual === null || actual === undefined) return false;
        } else if (toComparable(actual) === toComparable(v.$ne)) {
          return false;
        }
      }
      if ("$in" in v) {
        const targets = v.$in.map(toComparable);
        if (!targets.includes(toComparable(actual))) return false;
      }
      if ("$gte" in v) {
        if (!(actual instanceof Date) || actual.getTime() < v.$gte.getTime()) return false;
      }
      if ("$lt" in v) {
        if (!(actual instanceof Date) || actual.getTime() >= v.$lt.getTime()) return false;
      }
      if ("$lte" in v) {
        if (!(actual instanceof Date) || actual.getTime() > v.$lte.getTime()) return false;
      }
      continue;
    }
    if (v === null) {
      if (actual !== null && actual !== undefined) return false;
      continue;
    }
    if (toComparable(actual) !== toComparable(v)) return false;
  }
  return true;
}

function createInMemoryStores() {
  const users = [];
  const members = [];
  const businesses = [];
  const events = [];
  const jobs = [];
  const quotas = [];
  const auditWrites = [];

  const isBusinessScannable = (b) => {
    if (typeof b.qrCodeValue !== "string" || b.qrCodeValue.length === 0) return false;
    if (b.approvalStatus !== BUSINESS_APPROVAL_STATUSES.APPROVED) return false;
    if (b.isActive !== true) return false;
    if (b.archivedAt !== null && b.archivedAt !== undefined) return false;
    const owner = users.find((u) => u.id === b.ownerUserId);
    if (!owner || owner.status !== USER_STATUSES.ACTIVE || !owner.emailVerifiedAt) return false;
    const member = members.find(
      (m) =>
        m.id === b.ownerMemberId &&
        m.userId === b.ownerUserId &&
        m.approvalStatus === MEMBER_APPROVAL_STATUSES.APPROVED
    );
    return Boolean(member);
  };

  const UserModel = {
    addUser(overrides = {}) {
      const id = createObjectId();
      const doc = {
        id,
        _id: { toString: () => id },
        email: overrides.email || `${id}@example.com`,
        role: overrides.role || USER_ROLES.COMMUNITY_MEMBER,
        status: overrides.status || USER_STATUSES.ACTIVE,
        emailVerifiedAt:
          overrides.emailVerifiedAt === undefined ? new Date("2026-01-01T00:00:00.000Z") : overrides.emailVerifiedAt,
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
    addMember(userId, overrides = {}) {
      const id = createObjectId();
      const doc = {
        id,
        _id: { toString: () => id },
        userId,
        approvalStatus: overrides.approvalStatus || MEMBER_APPROVAL_STATUSES.APPROVED,
      };
      members.push(doc);
      return doc;
    },
  };

  const BusinessModel = {
    lastBusinessesPipeline: null,
    addBusiness(overrides = {}) {
      const id = createObjectId();
      const doc = {
        id,
        _id: { toString: () => id },
        ownerUserId: overrides.ownerUserId,
        ownerMemberId: overrides.ownerMemberId,
        name: overrides.name || `Biz ${id.slice(0, 4)}`,
        approvalStatus: overrides.approvalStatus || BUSINESS_APPROVAL_STATUSES.APPROVED,
        isActive: overrides.isActive ?? true,
        archivedAt: overrides.archivedAt ?? null,
        qrCodeValue: overrides.qrCodeValue,
        notificationPreferences: overrides.notificationPreferences,
      };
      businesses.push(doc);
      return doc;
    },
    countDocuments: vi.fn(async (query = {}) => businesses.filter((b) => matchQuery(b, query)).length),
    aggregate: vi.fn(async (pipeline = []) => {
      // Branch 1: overview scannableBusinesses count pipeline
      const isScannableCount = pipeline.some((s) => s.$count === "count") &&
        pipeline.some((s) => s.$lookup?.from === COLLECTIONS.USERS);
      if (isScannableCount) {
        const count = businesses.filter((b) => isBusinessScannable(b)).length;
        return count > 0 ? [{ count }] : [];
      }

      // Branch 2: listBusinessQrAnalytics pipeline
      BusinessModel.lastBusinessesPipeline = pipeline;
      const firstMatch = pipeline[0]?.$match || {};
      const scanLookup = pipeline.find((s) => s.$lookup?.from === COLLECTIONS.QR_SCAN_EVENTS);
      const scanMatch = scanLookup?.$lookup?.pipeline?.[0]?.$match || {};
      const occurredRange = scanMatch.occurredAt || {};

      // Extract qrState match if present (second $match after $addFields)
      let qrStateMatch = null;
      let passedAddFields = false;
      for (const stage of pipeline) {
        if (stage.$addFields) passedAddFields = true;
        if (passedAddFields && stage.$match) {
          qrStateMatch = stage.$match;
          break;
        }
      }

      const facet = pipeline.find((s) => s.$facet)?.$facet;
      const sortSpec = facet?.data?.find((s) => s.$sort)?.$sort || { qualifiedVisits: -1, _id: 1 };
      const skip = facet?.data?.find((s) => s.$skip !== undefined)?.$skip || 0;
      const limit = facet?.data?.find((s) => s.$limit !== undefined)?.$limit || 20;

      let rows = businesses
        .filter((b) => matchQuery(b, firstMatch))
        .map((b) => {
          const hasQr = typeof b.qrCodeValue === "string";
          const isScannable = isBusinessScannable(b);
          const isArchived = b.isActive !== true || Boolean(b.archivedAt);
          const matchedEvents = events.filter((e) => {
            if (e.businessId !== b.id) return false;
            if (e.counted !== true) return false;
            if (occurredRange.$gte && e.occurredAt.getTime() < occurredRange.$gte.getTime()) return false;
            if (occurredRange.$lt && e.occurredAt.getTime() >= occurredRange.$lt.getTime()) return false;
            return true;
          });
          let lastVisitAt = null;
          const sourceBreakdown = { mobile_app: 0, web_fallback: 0, unknown: 0 };
          for (const e of matchedEvents) {
            if (!lastVisitAt || e.occurredAt.getTime() > lastVisitAt.getTime()) {
              lastVisitAt = e.occurredAt;
            }
            if (e.source in sourceBreakdown) sourceBreakdown[e.source] += 1;
          }
          return {
            _id: b._id,
            id: b.id,
            name: b.name,
            approvalStatus: b.approvalStatus,
            isActive: b.isActive,
            isArchived,
            hasQr,
            isScannable,
            qualifiedVisits: matchedEvents.length,
            lastVisitAt,
            sourceBreakdown,
            notificationsEnabled: b.notificationPreferences?.qrScanAlertsEnabled === true,
          };
        });

      if (qrStateMatch) {
        rows = rows.filter((r) => matchQuery(r, qrStateMatch));
      }

      const [sortKey, sortDir] = Object.entries(sortSpec)[0];
      rows.sort((a, b) => {
        const av = a[sortKey];
        const bv = b[sortKey];
        let cmp = 0;
        if (sortKey === "name") {
          cmp = String(av).localeCompare(String(bv));
        } else if (sortKey === "lastVisitAt") {
          const at = av instanceof Date ? av.getTime() : -1;
          const bt = bv instanceof Date ? bv.getTime() : -1;
          cmp = at - bt;
        } else {
          cmp = (av ?? 0) - (bv ?? 0);
        }
        if (cmp !== 0) return cmp * sortDir;
        return a.id.localeCompare(b.id);
      });

      const total = rows.length;
      return [
        {
          data: rows.slice(skip, skip + limit),
          total: total > 0 ? [{ count: total }] : [],
        },
      ];
    }),
  };

  const QrScanEventModel = {
    addEvent({ businessId, occurredAt, counted = true, source = "mobile_app" }) {
      events.push({
        businessId,
        occurredAt,
        counted,
        source,
      });
    },
    countDocuments: vi.fn(async (query = {}) => events.filter((e) => matchQuery(e, query)).length),
    aggregate: vi.fn(async (pipeline = []) => {
      const match = pipeline[0]?.$match || {};
      const timeZone = pipeline[1]?.$project?.day?.$dateToString?.timezone || "Asia/Kolkata";
      const matched = events.filter((e) => matchQuery(e, match));

      const dayMap = new Map();
      const sourceMap = new Map();
      const bizMap = new Map();
      for (const e of matched) {
        const day = formatDateInTimezone(e.occurredAt, timeZone);
        dayMap.set(day, (dayMap.get(day) || 0) + 1);
        sourceMap.set(e.source, (sourceMap.get(e.source) || 0) + 1);
        bizMap.set(e.businessId, (bizMap.get(e.businessId) || 0) + 1);
      }

      const topBusinesses = [...bizMap.entries()]
        .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])))
        .slice(0, 10)
        .map(([bizId, count]) => {
          const b = businesses.find((item) => item.id === bizId);
          return {
            _id: { toString: () => bizId },
            qualifiedVisits: count,
            business: b
              ? {
                  name: b.name,
                  approvalStatus: b.approvalStatus,
                  isActive: b.isActive,
                  archivedAt: b.archivedAt,
                }
              : undefined,
          };
        });

      return [
        {
          totals: matched.length > 0 ? [{ qualifiedVisits: matched.length }] : [],
          distinctBusinesses: bizMap.size > 0 ? [{ count: bizMap.size }] : [],
          dailyVisits: [...dayMap.entries()].map(([day, count]) => ({ _id: day, qualifiedVisits: count })),
          sources: [...sourceMap.entries()].map(([src, count]) => ({ _id: src, count })),
          topBusinesses,
        },
      ];
    }),
  };

  const NotificationJobModel = {
    addJob(overrides = {}) {
      jobs.push({
        status: overrides.status || NOTIFICATION_JOB_STATUSES.PENDING,
        runAfter: overrides.runAfter || null,
        leaseExpiresAt: overrides.leaseExpiresAt || null,
        eventsFinalized: overrides.eventsFinalized ?? true,
        completedAt: overrides.completedAt || null,
        recipientEmail: "secret@example.com",
        claimToken: "secret-claim-token",
        dedupeKey: "secret-dedupe-key",
        lastError: "secret-smtp-error",
      });
    },
    countDocuments: vi.fn(async (query = {}) => jobs.filter((j) => matchQuery(j, query)).length),
    aggregate: vi.fn(async (pipeline = []) => {
      const match = pipeline[0]?.$match || {};
      const map = new Map();
      for (const j of jobs) {
        if (!matchQuery(j, match)) continue;
        map.set(j.status, (map.get(j.status) || 0) + 1);
      }
      return [...map.entries()].map(([status, count]) => ({ _id: status, count }));
    }),
  };

  const NotificationQuotaModel = {
    setBucket(bucketKey, count) {
      quotas.push({ bucketKey, count });
    },
    findOne: vi.fn(async (query = {}) => quotas.find((q) => q.bucketKey === query.bucketKey) || null),
    findOneAndUpdate: vi.fn(() => {
      throw new Error("Read-only endpoint must NEVER call findOneAndUpdate on NotificationQuota");
    }),
    create: vi.fn(() => {
      throw new Error("Read-only endpoint must NEVER call create on NotificationQuota");
    }),
  };

  const AuditLogModel = {
    create: vi.fn(async (doc) => {
      auditWrites.push(doc);
      return doc;
    }),
  };

  const emailService = {
    sendMail: vi.fn(() => {
      throw new Error("Read-only endpoint must NEVER send emails");
    }),
  };

  return {
    users,
    members,
    businesses,
    events,
    jobs,
    quotas,
    auditWrites,
    UserModel,
    MemberModel,
    BusinessModel,
    QrScanEventModel,
    NotificationJobModel,
    NotificationQuotaModel,
    AuditLogModel,
    emailService,
  };
}

describe("Phase 5.4 — Super Admin QR Analytics & Notification Monitoring", () => {
  const FIXED_NOW = new Date("2026-12-28T09:30:00.000Z"); // 2026-12-28 15:00:00 IST
  const TEST_ACCESS_SECRET = "a".repeat(64);
  const TEST_REFRESH_SECRET = "b".repeat(64);

  let stores;
  let env;
  let app;
  let adminUser;
  let memberUser;
  let ownerUser;
  let blockedAdmin;
  let unverifiedAdmin;

  function makeToken(user) {
    return jwt.sign(
      { sub: user.id, role: user.role, typ: "access" },
      TEST_ACCESS_SECRET,
      {
        algorithm: "HS256",
        issuer: env.jwt.issuer,
        audience: env.jwt.audience,
        expiresIn: "15m",
      }
    );
  }

  beforeEach(() => {
    stores = createInMemoryStores();
    env = validateEnv({
      NODE_ENV: "test",
      PORT: "5001",
      API_PREFIX: "/api/v1",
      JWT_ACCESS_SECRET: TEST_ACCESS_SECRET,
      JWT_REFRESH_SECRET: TEST_REFRESH_SECRET,
      JWT_ISSUER: "mconnect-test",
      JWT_AUDIENCE: "mconnect-test-clients",
      NOTIFICATION_WORKER_ENABLED: "false",
      NOTIFICATION_MAX_EMAILS_PER_HOUR: "10",
      NOTIFICATION_MAX_EMAILS_PER_DAY: "50",
      RATE_LIMIT_MAX_REQUESTS: "500",
    });

    app = createApp(env, {
      UserModel: stores.UserModel,
      MemberModel: stores.MemberModel,
      BusinessModel: stores.BusinessModel,
      QrScanEventModel: stores.QrScanEventModel,
      NotificationJobModel: stores.NotificationJobModel,
      NotificationQuotaModel: stores.NotificationQuotaModel,
      AuditLogModel: stores.AuditLogModel,
      emailService: stores.emailService,
      nowProvider: () => FIXED_NOW,
    });

    adminUser = stores.UserModel.addUser({ role: USER_ROLES.DIRECTORY_ADMIN });
    memberUser = stores.UserModel.addUser({ role: USER_ROLES.COMMUNITY_MEMBER });
    ownerUser = stores.UserModel.addUser({ role: USER_ROLES.BUSINESS_OWNER });
    blockedAdmin = stores.UserModel.addUser({
      role: USER_ROLES.DIRECTORY_ADMIN,
      status: USER_STATUSES.BLOCKED,
    });
    unverifiedAdmin = stores.UserModel.addUser({
      role: USER_ROLES.DIRECTORY_ADMIN,
      emailVerifiedAt: null,
    });
  });

  describe("Schema index & RBAC / no-store security", () => {
    it("declares the global QrScanEvent analytics index { counted: 1, occurredAt: -1, businessId: 1 }", () => {
      const indexes = QrScanEvent.schema.indexes();
      const found = indexes.some(
        ([spec]) => spec.counted === 1 && spec.occurredAt === -1 && spec.businessId === 1
      );
      expect(found).toBe(true);
    });

    it("enforces auth, email verification, active status, directory_admin role, and Cache-Control: no-store", async () => {
      const endpoints = [
        "/api/v1/admin/analytics/qr/overview",
        "/api/v1/admin/analytics/qr/businesses",
        "/api/v1/admin/analytics/qr/notifications",
      ];

      for (const path of endpoints) {
        const r401 = await request(app).get(path);
        expect(r401.status).toBe(401);
        expect(r401.headers["cache-control"]).toBe("no-store");

        const rBadJwt = await request(app)
          .get(path)
          .set("Authorization", "Bearer not-a-valid-jwt");
        expect(rBadJwt.status).toBe(401);
        expect(rBadJwt.headers["cache-control"]).toBe("no-store");

        const rMember = await request(app)
          .get(path)
          .set("Authorization", `Bearer ${makeToken(memberUser)}`);
        expect(rMember.status).toBe(403);
        expect(rMember.headers["cache-control"]).toBe("no-store");

        const rOwner = await request(app)
          .get(path)
          .set("Authorization", `Bearer ${makeToken(ownerUser)}`);
        expect(rOwner.status).toBe(403);
        expect(rOwner.headers["cache-control"]).toBe("no-store");

        const rBlocked = await request(app)
          .get(path)
          .set("Authorization", `Bearer ${makeToken(blockedAdmin)}`);
        expect(rBlocked.status).toBe(403);
        expect(rBlocked.headers["cache-control"]).toBe("no-store");

        const rUnverified = await request(app)
          .get(path)
          .set("Authorization", `Bearer ${makeToken(unverifiedAdmin)}`);
        expect(rUnverified.status).toBe(403);
        expect(rUnverified.headers["cache-control"]).toBe("no-store");

        const r400 = await request(app)
          .get(`${path}?unknownKey=1`)
          .set("Authorization", `Bearer ${makeToken(adminUser)}`);
        expect(r400.status).toBe(400);
        expect(r400.headers["cache-control"]).toBe("no-store");

        const r200 = await request(app)
          .get(path)
          .set("Authorization", `Bearer ${makeToken(adminUser)}`);
        expect(r200.status).toBe(200);
        expect(r200.headers["cache-control"]).toBe("no-store");
      }

      expect(stores.auditWrites).toHaveLength(0);
      expect(stores.emailService.sendMail).not.toHaveBeenCalled();
    });
  });

  describe("API A — GET /api/v1/admin/analytics/qr/overview", () => {
    it("handles empty datasets cleanly and omits platform-wide unique visitors", async () => {
      const res = await request(app)
        .get("/api/v1/admin/analytics/qr/overview")
        .set("Authorization", `Bearer ${makeToken(adminUser)}`);

      expect(res.status).toBe(200);
      const data = res.body.data;
      expect(data.timezone).toBe("Asia/Kolkata");
      expect(data.summary).toEqual({
        totalBusinesses: 0,
        approvedBusinesses: 0,
        businessesWithQr: 0,
        scannableBusinesses: 0,
        businessesWithQualifiedVisits: 0,
        qualifiedVisits: 0,
        todayQualifiedVisits: 0,
        averageDailyQualifiedVisits: 0,
      });
      expect(data.summary).not.toHaveProperty("uniqueVisitors");
      expect(data.summary).not.toHaveProperty("platformUniqueVisitors");
      expect(data.dailyTrend).toHaveLength(7);
      expect(data.dailyTrend.every((d) => d.qualifiedVisits === 0)).toBe(true);
      expect(data.sourceBreakdown).toEqual({ mobile_app: 0, web_fallback: 0, unknown: 0 });
      expect(data.topBusinesses).toEqual([]);
    });

    it("distinguishes current-state QR scannability from historical counted visits, IST boundaries, and missing businesses", async () => {
      const activeOwner = stores.UserModel.addUser();
      const activeMember = stores.MemberModel.addMember(activeOwner.id);
      const blockedOwner = stores.UserModel.addUser({ status: USER_STATUSES.BLOCKED });
      const blockedOwnerMember = stores.MemberModel.addMember(blockedOwner.id);
      const unapprovedMemberOwner = stores.UserModel.addUser();
      const pendingMember = stores.MemberModel.addMember(unapprovedMemberOwner.id, {
        approvalStatus: MEMBER_APPROVAL_STATUSES.PENDING,
      });

      const bizScannable = stores.BusinessModel.addBusiness({
        ownerUserId: activeOwner.id,
        ownerMemberId: activeMember.id,
        name: "Alpha Scannable",
        qrCodeValue: "tok_alpha",
      });
      const bizArchived = stores.BusinessModel.addBusiness({
        ownerUserId: activeOwner.id,
        ownerMemberId: activeMember.id,
        name: "Beta Archived",
        isActive: false,
        archivedAt: new Date("2026-12-27T00:00:00.000Z"),
        qrCodeValue: "tok_beta",
      });
      // Has QR but blocked owner -> NOT scannable
      stores.BusinessModel.addBusiness({
        ownerUserId: blockedOwner.id,
        ownerMemberId: blockedOwnerMember.id,
        name: "Gamma Blocked Owner",
        qrCodeValue: "tok_gamma",
      });
      // Has QR but pending member -> NOT scannable
      stores.BusinessModel.addBusiness({
        ownerUserId: unapprovedMemberOwner.id,
        ownerMemberId: pendingMember.id,
        name: "Delta Pending Member",
        qrCodeValue: "tok_delta",
      });
      // Approved without QR
      stores.BusinessModel.addBusiness({
        ownerUserId: activeOwner.id,
        ownerMemberId: activeMember.id,
        name: "Epsilon No QR",
      });

      const missingBizId = createObjectId();

      // IST boundary check: 2026-12-27T18:30:00.000Z === 2026-12-28 00:00:00 IST
      stores.QrScanEventModel.addEvent({
        businessId: bizScannable.id,
        occurredAt: new Date("2026-12-27T18:30:00.000Z"),
        source: "mobile_app",
      });
      // 2026-12-27T18:29:59.999Z === 2026-12-27 23:59:59 IST
      stores.QrScanEventModel.addEvent({
        businessId: bizScannable.id,
        occurredAt: new Date("2026-12-27T18:29:59.999Z"),
        source: "web_fallback",
      });
      // Suppressed event must NOT be counted
      stores.QrScanEventModel.addEvent({
        businessId: bizScannable.id,
        occurredAt: new Date("2026-12-28T05:00:00.000Z"),
        counted: false,
        source: "mobile_app",
      });
      // Historical visit on archived business MUST be preserved
      stores.QrScanEventModel.addEvent({
        businessId: bizArchived.id,
        occurredAt: new Date("2026-12-28T06:00:00.000Z"),
        source: "unknown",
      });
      // Historical visit for missing business doc -> isMissing: true
      stores.QrScanEventModel.addEvent({
        businessId: missingBizId,
        occurredAt: new Date("2026-12-26T06:00:00.000Z"),
        source: "mobile_app",
      });

      const res = await request(app)
        .get("/api/v1/admin/analytics/qr/overview?from=2026-12-22&to=2026-12-27")
        .set("Authorization", `Bearer ${makeToken(adminUser)}`);

      expect(res.status).toBe(200);
      const { summary, sourceBreakdown, topBusinesses, dailyTrend } = res.body.data;

      expect(summary.totalBusinesses).toBe(5);
      expect(summary.approvedBusinesses).toBe(5);
      expect(summary.businessesWithQr).toBe(4);
      expect(summary.scannableBusinesses).toBe(1);
      // Selected range 2026-12-22..2026-12-27 has 2 counted visits (1 on bizScannable on 27th IST, 1 on missingBizId on 26th IST)
      expect(summary.qualifiedVisits).toBe(2);
      expect(summary.businessesWithQualifiedVisits).toBe(2);
      // todayQualifiedVisits is independent of selected range (2 visits on 28th IST: bizScannable + bizArchived)
      expect(summary.todayQualifiedVisits).toBe(2);
      expect(dailyTrend).toHaveLength(6);
      expect(sourceBreakdown).toEqual({ mobile_app: 1, web_fallback: 1, unknown: 0 });

      const missingEntry = topBusinesses.find((b) => b.businessId === missingBizId);
      expect(missingEntry).toMatchObject({
        businessId: missingBizId,
        businessName: null,
        approvalStatus: null,
        isArchived: null,
        isMissing: true,
        qualifiedVisits: 1,
      });

      // Verify raw QR tokens never appear
      const bodyStr = JSON.stringify(res.body);
      expect(bodyStr).not.toContain("tok_alpha");
      expect(bodyStr).not.toContain("tok_beta");
    });

    it("handles partial and wholly expired 365-day scan event retention windows accurately", async () => {
      // Earliest retained date is ~2025-12-28T09:30:00Z (2025-12-28 IST)
      const partialRes = await request(app)
        .get("/api/v1/admin/analytics/qr/overview?from=2025-12-20&to=2026-01-02")
        .set("Authorization", `Bearer ${makeToken(adminUser)}`);

      expect(partialRes.status).toBe(200);
      expect(partialRes.body.data.retention.partiallyRetained).toBe(true);
      expect(partialRes.body.data.retention.effectiveFrom).toBe("2025-12-28");
      // Only retained days (2025-12-28..2026-01-02 = 6 days) are zero-filled
      expect(partialRes.body.data.dailyTrend).toHaveLength(6);
      expect(partialRes.body.data.dailyTrend[0].date).toBe("2025-12-28");

      const expiredRes = await request(app)
        .get("/api/v1/admin/analytics/qr/overview?from=2025-11-01&to=2025-11-10")
        .set("Authorization", `Bearer ${makeToken(adminUser)}`);

      expect(expiredRes.status).toBe(400);
      expect(expiredRes.body.code).toBe("RANGE_OUTSIDE_RETENTION");
    });
  });

  describe("API B — GET /api/v1/admin/analytics/qr/businesses", () => {
    it("supports zero-visit businesses, regex-safe search, qrState/status filters, global sort, pagination, and strict privacy", async () => {
      const owner = stores.UserModel.addUser({ email: "owner-private@example.com" });
      const member = stores.MemberModel.addMember(owner.id);

      const b1 = stores.BusinessModel.addBusiness({
        ownerUserId: owner.id,
        ownerMemberId: member.id,
        name: "Alpha (Gems) Ltd",
        qrCodeValue: "tok_secret_1",
        notificationPreferences: { qrScanAlertsEnabled: true, qrScanAlertFrequency: "cooldown" },
      });
      const b2 = stores.BusinessModel.addBusiness({
        ownerUserId: owner.id,
        ownerMemberId: member.id,
        name: "Beta Textiles",
        qrCodeValue: "tok_secret_2",
        isActive: false,
        archivedAt: new Date("2026-12-20T00:00:00.000Z"),
      });
      stores.BusinessModel.addBusiness({
        ownerUserId: owner.id,
        ownerMemberId: member.id,
        name: "Gamma No QR",
        approvalStatus: BUSINESS_APPROVAL_STATUSES.PENDING,
      });

      stores.QrScanEventModel.addEvent({
        businessId: b1.id,
        occurredAt: new Date("2026-12-28T04:00:00.000Z"),
        source: "mobile_app",
      });
      stores.QrScanEventModel.addEvent({
        businessId: b1.id,
        occurredAt: new Date("2026-12-28T06:00:00.000Z"),
        source: "web_fallback",
      });
      stores.QrScanEventModel.addEvent({
        businessId: b2.id,
        occurredAt: new Date("2026-12-27T04:00:00.000Z"),
        source: "unknown",
      });

      // Global list sorted by qualifiedVisits desc includes zero-visit & archived businesses
      const listRes = await request(app)
        .get("/api/v1/admin/analytics/qr/businesses?sortBy=qualifiedVisits&sortOrder=desc&limit=2&page=1")
        .set("Authorization", `Bearer ${makeToken(adminUser)}`);

      expect(listRes.status).toBe(200);
      expect(listRes.body.data.businesses).toHaveLength(2);
      expect(listRes.body.data.businesses[0]).toMatchObject({
        businessId: b1.id,
        businessName: "Alpha (Gems) Ltd",
        hasQr: true,
        isScannable: true,
        isArchived: false,
        qualifiedVisits: 2,
        sourceBreakdown: { mobile_app: 1, web_fallback: 1, unknown: 0 },
        notificationsEnabled: true,
      });
      expect(listRes.body.data.businesses[1]).toMatchObject({
        businessId: b2.id,
        isArchived: true,
        hasQr: true,
        isScannable: false,
        qualifiedVisits: 1,
        notificationsEnabled: false,
      });
      expect(listRes.body.data.pagination).toMatchObject({
        page: 1,
        limit: 2,
        total: 3,
        totalPages: 2,
        hasNextPage: true,
        hasPrevPage: false,
      });

      // Privacy assertions
      const raw = JSON.stringify(listRes.body);
      expect(raw).not.toContain("tok_secret_1");
      expect(raw).not.toContain("tok_secret_2");
      expect(raw).not.toContain("owner-private@example.com");

      // Regex-safe search
      const searchRes = await request(app)
        .get("/api/v1/admin/analytics/qr/businesses?search=(Gems)")
        .set("Authorization", `Bearer ${makeToken(adminUser)}`);
      expect(searchRes.status).toBe(200);
      expect(searchRes.body.data.businesses).toHaveLength(1);
      expect(searchRes.body.data.businesses[0].businessId).toBe(b1.id);

      // qrState filters
      const scannableRes = await request(app)
        .get("/api/v1/admin/analytics/qr/businesses?qrState=scannable")
        .set("Authorization", `Bearer ${makeToken(adminUser)}`);
      expect(scannableRes.body.data.businesses.map((b) => b.businessId)).toEqual([b1.id]);

      const notScannableRes = await request(app)
        .get("/api/v1/admin/analytics/qr/businesses?qrState=not_scannable")
        .set("Authorization", `Bearer ${makeToken(adminUser)}`);
      expect(notScannableRes.body.data.businesses.map((b) => b.businessId)).toEqual([b2.id]);

      const noQrRes = await request(app)
        .get("/api/v1/admin/analytics/qr/businesses?qrState=no_qr")
        .set("Authorization", `Bearer ${makeToken(adminUser)}`);
      expect(noQrRes.body.data.businesses).toHaveLength(1);
      expect(noQrRes.body.data.businesses[0].hasQr).toBe(false);

      // Pagination bound rejection
      const badPage = await request(app)
        .get("/api/v1/admin/analytics/qr/businesses?page=101")
        .set("Authorization", `Bearer ${makeToken(adminUser)}`);
      expect(badPage.status).toBe(400);

      const badLimit = await request(app)
        .get("/api/v1/admin/analytics/qr/businesses?limit=51")
        .set("Authorization", `Bearer ${makeToken(adminUser)}`);
      expect(badLimit.status).toBe(400);
    });
  });

  describe("API C — GET /api/v1/admin/analytics/qr/notifications", () => {
    it("returns read-only queue counts, terminal outcomes, clamped quota, preference summary, and unknown worker health", async () => {
      const owner = stores.UserModel.addUser();
      const member = stores.MemberModel.addMember(owner.id);

      stores.BusinessModel.addBusiness({
        ownerUserId: owner.id,
        ownerMemberId: member.id,
        notificationPreferences: { qrScanAlertsEnabled: true, qrScanAlertFrequency: "cooldown" },
      });
      stores.BusinessModel.addBusiness({
        ownerUserId: owner.id,
        ownerMemberId: member.id,
        notificationPreferences: { qrScanAlertsEnabled: true, qrScanAlertFrequency: "daily_digest" },
      });
      // Missing notificationPreferences treated as disabled
      stores.BusinessModel.addBusiness({
        ownerUserId: owner.id,
        ownerMemberId: member.id,
      });

      stores.NotificationJobModel.addJob({
        status: NOTIFICATION_JOB_STATUSES.ASSEMBLING,
        eventsFinalized: false,
      });
      stores.NotificationJobModel.addJob({
        status: NOTIFICATION_JOB_STATUSES.PENDING,
        runAfter: new Date(FIXED_NOW.getTime() - 60_000),
      });
      stores.NotificationJobModel.addJob({
        status: NOTIFICATION_JOB_STATUSES.PROCESSING,
        leaseExpiresAt: new Date(FIXED_NOW.getTime() - 10_000),
      });
      stores.NotificationJobModel.addJob({
        status: NOTIFICATION_JOB_STATUSES.SENT,
        completedAt: new Date("2026-12-28T05:00:00.000Z"),
      });
      stores.NotificationJobModel.addJob({
        status: NOTIFICATION_JOB_STATUSES.SKIPPED,
        completedAt: new Date("2026-12-27T05:00:00.000Z"),
      });
      stores.NotificationJobModel.addJob({
        status: NOTIFICATION_JOB_STATUSES.DEAD,
        completedAt: new Date("2026-12-26T05:00:00.000Z"),
      });

      // Set hourly bucket above configured limit (12 > 10) to verify clamping; leave daily bucket missing (= 0)
      const buckets = getQuotaBuckets(FIXED_NOW, "Asia/Kolkata");
      stores.NotificationQuotaModel.setBucket(buckets.hourKey, 12);

      const res = await request(app)
        .get("/api/v1/admin/analytics/qr/notifications")
        .set("Authorization", `Bearer ${makeToken(adminUser)}`);

      expect(res.status).toBe(200);
      const data = res.body.data;

      expect(data.queue).toEqual({
        assembling: 1,
        pending: 1,
        processing: 1,
        overduePending: 1,
        expiredProcessingLeases: 1,
        unfinishedFinalizations: 1,
      });
      expect(data.recentTerminalOutcomes).toEqual({ sent: 1, skipped: 1, dead: 1 });
      expect(data.preferencesSummary).toEqual({
        businessesWithAlertsEnabled: 2,
        cooldownModeCount: 1,
        dailyDigestModeCount: 1,
      });
      expect(data.quota.hourly).toEqual({
        used: 12,
        limit: 10,
        remaining: 0,
        resetAt: buckets.nextUtcHour.toISOString(),
        timezone: "UTC",
      });
      expect(data.quota.daily).toEqual({
        used: 0,
        limit: 50,
        remaining: 50,
        resetAt: buckets.nextIstMidnight.toISOString(),
        timezone: "Asia/Kolkata",
      });
      expect(data.worker).toEqual({
        configuredEnabled: false,
        runtimeHealth: "unknown",
      });

      // Never leaks internal fields or creates quota buckets
      const raw = JSON.stringify(res.body);
      expect(raw).not.toContain("secret@example.com");
      expect(raw).not.toContain("secret-claim-token");
      expect(raw).not.toContain("secret-dedupe-key");
      expect(raw).not.toContain("secret-smtp-error");
      expect(stores.NotificationQuotaModel.findOneAndUpdate).not.toHaveBeenCalled();
      expect(stores.NotificationQuotaModel.create).not.toHaveBeenCalled();
      expect(stores.emailService.sendMail).not.toHaveBeenCalled();
      expect(stores.auditWrites).toHaveLength(0);
    });

    it("enforces the 90-day terminal job retention window including partial coverage", async () => {
      const cutoff = new Date(FIXED_NOW.getTime() - NOTIFICATION_JOB_TERMINAL_TTL_SECONDS * 1000);
      const cutoffStr = formatDateInTimezone(cutoff, "Asia/Kolkata");
      const partialFrom = formatDateInTimezone(
        new Date(getZonedDayStartUtc(cutoffStr, "Asia/Kolkata").getTime() - 2 * 86_400_000),
        "Asia/Kolkata"
      );
      const partialTo = formatDateInTimezone(
        new Date(getZonedDayStartUtc(cutoffStr, "Asia/Kolkata").getTime() + 2 * 86_400_000),
        "Asia/Kolkata"
      );

      const partialRes = await request(app)
        .get(`/api/v1/admin/analytics/qr/notifications?from=${partialFrom}&to=${partialTo}`)
        .set("Authorization", `Bearer ${makeToken(adminUser)}`);
      expect(partialRes.status).toBe(200);
      expect(partialRes.body.data.retention.partiallyRetained).toBe(true);
      expect(partialRes.body.data.retention.effectiveFrom).toBe(cutoffStr);

      const expiredRes = await request(app)
        .get("/api/v1/admin/analytics/qr/notifications?from=2026-08-01&to=2026-08-10")
        .set("Authorization", `Bearer ${makeToken(adminUser)}`);
      expect(expiredRes.status).toBe(400);
      expect(expiredRes.body.code).toBe("RANGE_OUTSIDE_RETENTION");
    });
  });
});
