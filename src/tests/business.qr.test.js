import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { createApp } from "../app.js";
import { validateEnv } from "../config/env.js";
import { createLogger } from "../config/logger.js";
import {
  BUSINESS_APPROVAL_STATUSES,
  MEMBER_APPROVAL_STATUSES,
  USER_ROLES,
  USER_STATUSES,
} from "../constants/domain.js";
import { Business } from "../models/Business.js";
import { createAdminAuditService } from "../modules/admin/admin.audit.service.js";
import { AUDIT_ACTIONS } from "../modules/admin/admin.constants.js";
import {
  buildQrPayload,
  generateQrToken,
  isQrDuplicateKeyError,
  isValidQrToken,
  normalizeQrPublicBaseUrl,
  QR_TOKEN_REGEX,
  sanitizeErrorForLog,
  sanitizeQrPath,
} from "../utils/qr.js";

function createObjectId() {
  return crypto.randomBytes(12).toString("hex");
}

function getNested(obj, path) {
  return path.split(".").reduce((acc, part) => (acc == null ? undefined : acc[part]), obj);
}

function matchCond(doc, cond = {}) {
  for (const [key, expected] of Object.entries(cond)) {
    if (key === "$expr") continue;
    const actual = key === "_id" ? doc.id : getNested(doc, key);

    if (expected === null) {
      if (actual !== null && actual !== undefined) return false;
      continue;
    }

    if (expected && typeof expected === "object" && !(expected instanceof Date)) {
      if ("$exists" in expected) {
        const exists = actual !== undefined;
        if (exists !== expected.$exists) return false;
        continue;
      }
      if ("$ne" in expected) {
        if (actual === expected.$ne || (expected.$ne === null && actual === undefined)) {
          return false;
        }
        continue;
      }
    }

    const expStr =
      expected && typeof expected === "object" && typeof expected.toString === "function" && !(expected instanceof Date)
        ? expected.toString()
        : expected;
    const actStr =
      actual && typeof actual === "object" && typeof actual.toString === "function" && !(actual instanceof Date)
        ? actual.toString()
        : actual;
    if (actStr !== expStr) return false;
  }
  return true;
}

function cloneDeep(value) {
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Date) return new Date(value.getTime());
  if (Array.isArray(value)) return value.map(cloneDeep);
  if (
    typeof value.toString === "function" &&
    value.constructor?.name === "Object" &&
    Object.keys(value).length === 1 &&
    "_id" in value
  ) {
    return value;
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = k === "_id" ? v : cloneDeep(v);
  }
  return out;
}

function applyUpdate(doc, update = {}) {
  if (update.$set) {
    for (const [k, v] of Object.entries(update.$set)) {
      if (k.includes(".")) {
        const parts = k.split(".");
        let cursor = doc;
        for (let i = 0; i < parts.length - 1; i += 1) {
          const part = parts[i];
          if (!cursor[part] || typeof cursor[part] !== "object") cursor[part] = {};
          cursor = cursor[part];
        }
        cursor[parts[parts.length - 1]] = cloneDeep(v);
      } else {
        doc[k] = cloneDeep(v);
      }
    }
  }
  if (update.$unset) {
    for (const k of Object.keys(update.$unset)) {
      delete doc[k];
    }
  }
}

function createQrStores() {
  let users = [];
  let members = [];
  let businesses = [];
  let auditLogs = [];

  let failAuditWrite = false;
  let duplicateKeyFailuresRemaining = 0;
  let failUnrelatedDbError = false;
  let onBeforeRegenerateUpdate = null;
  let externalQrOverrides = new Map();
  let txQueue = Promise.resolve();
  let txOpLog = [];
  let lastSession = null;
  let writeCount = 0;

  const stripQrIfHidden = (doc, includeQr = false) => {
    if (!doc) return null;
    const copy = cloneDeep(doc);
    if (!includeQr) delete copy.qrCodeValue;
    return copy;
  };

  function runInTransaction(work) {
    const exec = txQueue.then(async () => {
      const session = { id: `txn-${crypto.randomBytes(3).toString("hex")}` };
      lastSession = session;
      txOpLog = [];
      const snapBusinesses = businesses.map(cloneDeep);
      const snapLogs = auditLogs.map(cloneDeep);
      try {
        return await work(session);
      } catch (err) {
        businesses = snapBusinesses.map((b) => {
          if (externalQrOverrides.has(b.id)) {
            const override = externalQrOverrides.get(b.id);
            if (override === undefined) {
              delete b.qrCodeValue;
            } else {
              b.qrCodeValue = override;
            }
          }
          return b;
        });
        auditLogs = snapLogs;
        throw err;
      } finally {
        externalQrOverrides.clear();
      }
    });
    txQueue = exec.catch(() => {});
    return exec;
  }

  const UserModel = {
    addUser(overrides = {}) {
      const id = createObjectId();
      const doc = {
        id,
        _id: { toString: () => id },
        email: overrides.email || `${id}@example.com`,
        mobile: overrides.mobile || "+919826099999",
        role: overrides.role || USER_ROLES.COMMUNITY_MEMBER,
        status: overrides.status || USER_STATUSES.ACTIVE,
        emailVerifiedAt:
          overrides.emailVerifiedAt === undefined ? new Date() : overrides.emailVerifiedAt,
      };
      users.push(doc);
      return doc;
    },
    findById(id) {
      const idStr = typeof id === "string" ? id : id?.toString?.();
      const chain = {
        session() {
          return chain;
        },
        then(resolve, reject) {
          return Promise.resolve(users.find((u) => u.id === idStr) || null).then(resolve, reject);
        },
      };
      return chain;
    },
  };

  const MemberModel = {
    addMember(userId, overrides = {}) {
      const id = createObjectId();
      const doc = {
        id,
        _id: { toString: () => id },
        userId,
        fullName: overrides.fullName || "Rajat Laddha",
        gotra: overrides.gotra || "Laddha",
        kshetra: overrides.kshetra || "Annapurna",
        mobile: overrides.mobile || "+919826088888",
        homeAddress: "SECRET_HOME",
        homeMapUrl: "https://maps.google.com/?q=secret",
        profilePhoto: "https://example.com/owner.jpg",
        visibility: { showProfilePhoto: true, ...(overrides.visibility || {}) },
        approvalStatus: overrides.approvalStatus || MEMBER_APPROVAL_STATUSES.APPROVED,
        activeBusinessCount: overrides.activeBusinessCount ?? 1,
      };
      members.push(doc);
      return doc;
    },
    findOne(query) {
      const chain = {
        session(s) {
          if (s) txOpLog.push({ op: "Member.findOne", session: s });
          return chain;
        },
        then(resolve, reject) {
          return Promise.resolve(members.find((m) => matchCond(m, query)) || null).then(
            resolve,
            reject
          );
        },
      };
      return chain;
    },
  };

  const BusinessModel = {
    addBusiness(overrides = {}) {
      const id = createObjectId();
      const now = new Date("2026-12-20T10:00:00.000Z");
      const doc = {
        id,
        _id: { toString: () => id },
        ownerUserId: overrides.ownerUserId,
        ownerMemberId: overrides.ownerMemberId,
        name: overrides.name || "Laddha Silk Emporium",
        designation: "Founder",
        category: "Textiles & Garments",
        kshetra: "Annapurna",
        description: "Fine sarees",
        address: "Shop 10, Cloth Market",
        mapUrl: "https://maps.google.com/?q=market",
        website: "https://example.com",
        logoUrl: "https://example.com/logo.png",
        products: ["Chanderi Saree"],
        businessPhone: "+919826011122",
        whatsappNumber: "+919826033344",
        visibility: {
          showAddress: true,
          showBusinessPhone: false,
          showWhatsappNumber: false,
          ...(overrides.visibility || {}),
        },
        isPrimary: false,
        isActive: overrides.isActive ?? true,
        archivedAt: overrides.archivedAt === undefined ? null : overrides.archivedAt,
        approvalStatus: overrides.approvalStatus || BUSINESS_APPROVAL_STATUSES.APPROVED,
        rejectionReason: overrides.rejectionReason || "",
        approvalReviewedAt: overrides.approvalReviewedAt ?? new Date("2026-12-20T11:00:00.000Z"),
        approvalReviewedBy: overrides.approvalReviewedBy ?? createObjectId(),
        resubmittedAt: overrides.resubmittedAt ?? null,
        ...(overrides.qrCodeValue !== undefined ? { qrCodeValue: overrides.qrCodeValue } : {}),
        createdAt: now,
        updatedAt: now,
      };
      businesses.push(doc);
      return doc;
    },
    findById(id) {
      const idStr = typeof id === "string" ? id : id?.toString?.();
      let includeQr = false;
      const chain = {
        select(proj) {
          if (typeof proj === "string" && proj.includes("+qrCodeValue")) includeQr = true;
          return chain;
        },
        session(s) {
          if (s) txOpLog.push({ op: "Business.findById", session: s });
          return chain;
        },
        then(resolve, reject) {
          const found = businesses.find((b) => b.id === idStr);
          return Promise.resolve(stripQrIfHidden(found, includeQr)).then(resolve, reject);
        },
      };
      return chain;
    },
    findOne(query) {
      let includeQr = false;
      const chain = {
        select(proj) {
          if (typeof proj === "string" && proj.includes("+qrCodeValue")) includeQr = true;
          return chain;
        },
        session(s) {
          if (s) txOpLog.push({ op: "Business.findOne", session: s });
          return chain;
        },
        then(resolve, reject) {
          const found = businesses.find((b) => matchCond(b, query));
          return Promise.resolve(stripQrIfHidden(found, includeQr)).then(resolve, reject);
        },
      };
      return chain;
    },
    findOneAndUpdate(query, update, opts = {}) {
      let includeQr = false;
      const chain = {
        select(proj) {
          if (typeof proj === "string" && proj.includes("+qrCodeValue")) includeQr = true;
          return chain;
        },
        then(resolve, reject) {
          writeCount += 1;
          if (opts.session) txOpLog.push({ op: "Business.findOneAndUpdate", session: opts.session });

          if (typeof onBeforeRegenerateUpdate === "function" && typeof query.qrCodeValue === "string") {
            const hook = onBeforeRegenerateUpdate;
            onBeforeRegenerateUpdate = null;
            const beforeQr = new Map(businesses.map((b) => [b.id, b.qrCodeValue]));
            hook(businesses);
            for (const b of businesses) {
              if (beforeQr.get(b.id) !== b.qrCodeValue) {
                externalQrOverrides.set(b.id, b.qrCodeValue);
              }
            }
          }

          if (failUnrelatedDbError) {
            failUnrelatedDbError = false;
            return reject(new Error("Simulated unrelated DB error"));
          }

          if (duplicateKeyFailuresRemaining > 0 && update.$set?.qrCodeValue) {
            duplicateKeyFailuresRemaining -= 1;
            const dupErr = new Error("E11000 duplicate key error index: qrCodeValue_1");
            dupErr.code = 11000;
            dupErr.keyPattern = { qrCodeValue: 1 };
            return reject(dupErr);
          }

          const found = businesses.find((b) => matchCond(b, query));
          if (!found) return Promise.resolve(null).then(resolve, reject);
          applyUpdate(found, update);
          found.updatedAt = new Date();
          return Promise.resolve(stripQrIfHidden(found, includeQr)).then(resolve, reject);
        },
      };
      return chain;
    },
    async aggregate(pipeline) {
      let rows = businesses.map(cloneDeep);

      for (const stage of pipeline) {
        if (stage.$match) {
          rows = rows.filter((d) => matchCond(d, stage.$match));
        } else if (stage.$lookup && stage.$lookup.from === "users") {
          rows = rows.map((d) => {
            const u = users.find((x) => x.id === d.ownerUserId);
            return {
              ...d,
              ownerAccount: u
                ? [{ status: u.status, emailVerifiedAt: u.emailVerifiedAt }]
                : [],
            };
          });
        } else if (stage.$lookup && stage.$lookup.from === "members") {
          rows = rows.map((d) => {
            const m = members.find(
              (x) =>
                x.id === d.ownerMemberId &&
                x.userId === d.ownerUserId &&
                x.approvalStatus === MEMBER_APPROVAL_STATUSES.APPROVED
            );
            return {
              ...d,
              ownerMember: m
                ? [
                    {
                      fullName: m.fullName,
                      gotra: m.gotra,
                      kshetra: m.kshetra,
                      profilePhoto: m.profilePhoto,
                      visibility: m.visibility,
                      approvalStatus: m.approvalStatus,
                    },
                  ]
                : [],
            };
          });
        } else if (stage.$unwind) {
          const field = stage.$unwind.slice(1);
          rows = rows.flatMap((d) => (d[field] || []).map((item) => ({ ...d, [field]: item })));
        } else if (stage.$project) {
          rows = rows.map((d) => {
            const projected = {
              _id: d._id,
              id: d.id,
              name: d.name,
              designation: d.designation,
              category: d.category,
              kshetra: d.kshetra,
              description: d.description,
              mapUrl: d.mapUrl,
              website: d.website,
              logoUrl: d.logoUrl,
              products: d.products,
              businessHours: d.businessHours,
              ...(d.communityOffer?.enabled === true
                ? {
                    communityOffer: {
                      enabled: true,
                      title: d.communityOffer.title,
                      description: d.communityOffer.description,
                      discountPercent: d.communityOffer.discountPercent,
                      couponCode: d.communityOffer.couponCode,
                    },
                  }
                : {}),
              visibility: d.visibility,
              isPrimary: d.isPrimary,
              createdAt: d.createdAt,
              ownerMember: d.ownerMember,
            };
            if (d.visibility?.showAddress === true) {
              projected.address = d.address;
              projected.mapUrl = d.mapUrl;
            }
            if (d.visibility?.showBusinessPhone === true) projected.businessPhone = d.businessPhone;
            if (d.visibility?.showWhatsappNumber === true) projected.whatsappNumber = d.whatsappNumber;
            return projected;
          });
        } else if (stage.$limit !== undefined) {
          rows = rows.slice(0, stage.$limit);
        }
      }
      return rows;
    },
  };

  const AuditLogModel = {
    async create(docs, opts = {}) {
      if (opts.session) txOpLog.push({ op: "AuditLog.create", session: opts.session });
      if (failAuditWrite) throw new Error("Simulated AuditLog write failure");
      return docs.map((d) => {
        const id = createObjectId();
        const entry = { ...cloneDeep(d), id, _id: { toString: () => id }, createdAt: new Date() };
        auditLogs.push(entry);
        return entry;
      });
    },
  };

  return {
    getUsers: () => users,
    getMembers: () => members,
    getBusinesses: () => businesses,
    getLogs: () => auditLogs,
    getWriteCount: () => writeCount,
    resetWriteCount: () => {
      writeCount = 0;
    },
    getTxOpLog: () => txOpLog,
    getLastSession: () => lastSession,
    setFailAuditWrite: (v) => {
      failAuditWrite = v;
    },
    setDuplicateKeyFailuresRemaining: (n) => {
      duplicateKeyFailuresRemaining = n;
    },
    setFailUnrelatedDbError: (v) => {
      failUnrelatedDbError = v;
    },
    setOnBeforeRegenerateUpdate: (fn) => {
      onBeforeRegenerateUpdate = fn;
    },
    UserModel,
    MemberModel,
    BusinessModel,
    AuditLogModel,
    runInTransaction,
  };
}

describe("Phase 4.6 – QR Helpers & Environment Validation", () => {
  it("generates independent 32-char base64url CSPRNG tokens (192 bits)", () => {
    const tokens = Array.from({ length: 30 }, () => generateQrToken());
    for (const t of tokens) {
      expect(t).toHaveLength(32);
      expect(QR_TOKEN_REGEX.test(t)).toBe(true);
      expect(isValidQrToken(t)).toBe(true);
    }
    expect(new Set(tokens).size).toBe(30);
    expect(isValidQrToken("short")).toBe(false);
    expect(isValidQrToken("a".repeat(32) + "!")).toBe(false);
    expect(isValidQrToken(null)).toBe(false);
  });

  it("validates & normalizes QR_PUBLIC_BASE_URL strictly", () => {
    expect(normalizeQrPublicBaseUrl("https://mconnect.example.com/")).toBe(
      "https://mconnect.example.com"
    );
    expect(normalizeQrPublicBaseUrl("https://mconnect.example.com/app///")).toBe(
      "https://mconnect.example.com/app"
    );
    expect(buildQrPayload("https://mconnect.example.com/", "A".repeat(32))).toBe(
      `https://mconnect.example.com/b/${"A".repeat(32)}`
    );

    expect(normalizeQrPublicBaseUrl("http://mconnect.example.com")).toBeNull();
    expect(normalizeQrPublicBaseUrl("https://user:pass@mconnect.example.com")).toBeNull();
    expect(normalizeQrPublicBaseUrl("https://mconnect.example.com?foo=bar")).toBeNull();
    expect(normalizeQrPublicBaseUrl("https://mconnect.example.com#frag")).toBeNull();
    expect(normalizeQrPublicBaseUrl("not-a-url")).toBeNull();

    // Production requires QR_PUBLIC_BASE_URL
    expect(() =>
      validateEnv({
        NODE_ENV: "production",
        MONGODB_URI: "mongodb+srv://u:p@cluster.mongodb.net/mconnect",
        JWT_ACCESS_SECRET: "a".repeat(40),
        JWT_REFRESH_SECRET: "b".repeat(40),
        SMTP_HOST: "smtp.gmail.com",
        SMTP_PORT: "587",
        SMTP_USER: "u@gmail.com",
        SMTP_PASS: "1234567890123456",
        SMTP_FROM_EMAIL: "u@gmail.com",
      })
    ).toThrow(/QR_PUBLIC_BASE_URL/);

    // Invalid QR_PUBLIC_BASE_URL rejected immediately
    expect(() =>
      validateEnv({ NODE_ENV: "test", QR_PUBLIC_BASE_URL: "http://insecure.example.com" })
    ).toThrow(/QR_PUBLIC_BASE_URL/);
  });

  it("sanitizes QR paths in logs and matches only qrCodeValue duplicate-key errors", () => {
    const token = generateQrToken();
    expect(sanitizeQrPath(`/api/v1/businesses/qr/${token}`)).toBe(
      "/api/v1/businesses/qr/[REDACTED]"
    );
    expect(sanitizeQrPath(`/api/v1/businesses/qr/${token}?foo=1`)).toBe(
      "/api/v1/businesses/qr/[REDACTED]?foo=1"
    );
    expect(sanitizeQrPath("/api/v1/businesses/mine")).toBe("/api/v1/businesses/mine");

    expect(isQrDuplicateKeyError({ code: 11000, keyPattern: { qrCodeValue: 1 } })).toBe(true);
    expect(
      isQrDuplicateKeyError({ code: 11000, message: "dup key index: qrCodeValue_1" })
    ).toBe(true);
    expect(isQrDuplicateKeyError({ code: 11000, keyPattern: { abmmId: 1 } })).toBe(false);
    expect(isQrDuplicateKeyError(new Error("boom"))).toBe(false);
  });
});

describe("Phase 4.6 – Business QR Code APIs", () => {
  const baseEnv = {
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    API_PREFIX: "/api/v1",
    JWT_ACCESS_SECRET: "test_access_secret_at_least_32_characters_long",
    JWT_REFRESH_SECRET: "test_refresh_secret_at_least_32_characters_long",
    JWT_ISSUER: "mconnect-api",
    JWT_AUDIENCE: "mconnect-client",
    QR_PUBLIC_BASE_URL: "https://mconnect.example.com/",
    QR_RESOLVE_RATE_LIMIT_MAX: "100",
    QR_GENERATE_RATE_LIMIT_MAX: "50",
    QR_REGENERATE_RATE_LIMIT_MAX: "50",
    RATE_LIMIT_MAX: "500",
    SWAGGER_ENABLED: "false",
  };

  let stores;
  let ownerUser;
  let ownerMember;
  let ownerToken;
  let adminUser;
  let adminToken;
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
    stores = createQrStores();
    ownerUser = stores.UserModel.addUser({ email: "owner@example.com" });
    ownerMember = stores.MemberModel.addMember(ownerUser.id);
    ownerToken = signToken(ownerUser);
    adminUser = stores.UserModel.addUser({
      email: "admin@example.com",
      role: USER_ROLES.DIRECTORY_ADMIN,
    });
    adminToken = signToken(adminUser);
    biz = stores.BusinessModel.addBusiness({
      ownerUserId: ownerUser.id,
      ownerMemberId: ownerMember.id,
    });

    app = createApp(validateEnv(baseEnv), {
      UserModel: stores.UserModel,
      MemberModel: stores.MemberModel,
      BusinessModel: stores.BusinessModel,
      AuditLogModel: stores.AuditLogModel,
      runInTransaction: stores.runInTransaction,
    });
  });

  it("Owner GET QR is strictly read-only, enforces IDOR/auth, and sets no-store", async () => {
    const otherUser = stores.UserModel.addUser();
    expect((await request(app).get(`/api/v1/businesses/mine/${biz.id}/qr`)).status).toBe(401);
    expect(
      (
        await request(app)
          .get(`/api/v1/businesses/mine/${biz.id}/qr`)
          .set("Authorization", `Bearer ${signToken(otherUser)}`)
      ).status
    ).toBe(404);
    expect(
      (
        await request(app)
          .get("/api/v1/businesses/mine/bad-id/qr")
          .set("Authorization", `Bearer ${ownerToken}`)
      ).status
    ).toBe(400);

    stores.resetWriteCount();
    const res = await request(app)
      .get(`/api/v1/businesses/mine/${biz.id}/qr`)
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body.data).toEqual({
      businessId: biz.id,
      hasQr: false,
      qrPayload: null,
      isScannable: false,
    });
    expect(stores.getWriteCount()).toBe(0);
    expect(stores.getLogs()).toHaveLength(0);
  });

  it("Owner POST generates idempotently, handles concurrency & duplicate-key retry, and rejects body fields", async () => {
    // Reject client-supplied QR token or unexpected body
    expect(
      (
        await request(app)
          .post(`/api/v1/businesses/mine/${biz.id}/qr`)
          .set("Authorization", `Bearer ${ownerToken}`)
          .send({ qrCodeValue: "A".repeat(32) })
      ).status
    ).toBe(400);

    // Ineligible business rejected
    const pendBiz = stores.BusinessModel.addBusiness({
      ownerUserId: ownerUser.id,
      ownerMemberId: ownerMember.id,
      approvalStatus: "pending",
    });
    const inelig = await request(app)
      .post(`/api/v1/businesses/mine/${pendBiz.id}/qr`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({});
    expect(inelig.status).toBe(409);
    expect(inelig.body.code).toBe("BUSINESS_NOT_ELIGIBLE_FOR_QR");

    // Duplicate-key collision retries cleanly
    stores.setDuplicateKeyFailuresRemaining(2);
    const created = await request(app)
      .post(`/api/v1/businesses/mine/${biz.id}/qr`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({});
    expect(created.status).toBe(201);
    expect(created.headers["cache-control"]).toBe("no-store");
    expect(created.body.data.hasQr).toBe(true);
    expect(created.body.data.isScannable).toBe(true);
    expect(created.body.data.qrPayload).toMatch(
      /^https:\/\/mconnect\.example\.com\/b\/[A-Za-z0-9_-]{32}$/
    );
    expect(created.body.data.qrCodeValue).toBeUndefined();

    // Unrelated DB error is NOT swallowed as QR collision
    const biz2 = stores.BusinessModel.addBusiness({
      ownerUserId: ownerUser.id,
      ownerMemberId: ownerMember.id,
    });
    stores.setFailUnrelatedDbError(true);
    const errRes = await request(app)
      .post(`/api/v1/businesses/mine/${biz2.id}/qr`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({});
    expect(errRes.status).toBe(500);

    // Repeat generate is idempotent (200, exact same payload)
    const repeat = await request(app)
      .post(`/api/v1/businesses/mine/${biz.id}/qr`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({});
    expect(repeat.status).toBe(200);
    expect(repeat.body.data.qrPayload).toBe(created.body.data.qrPayload);

    // Concurrent generate produces one single active token
    const biz3 = stores.BusinessModel.addBusiness({
      ownerUserId: ownerUser.id,
      ownerMemberId: ownerMember.id,
    });
    const [g1, g2] = await Promise.all([
      request(app)
        .post(`/api/v1/businesses/mine/${biz3.id}/qr`)
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({}),
      request(app)
        .post(`/api/v1/businesses/mine/${biz3.id}/qr`)
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({}),
    ]);
    expect([g1.status, g2.status].sort()).toEqual([200, 201]);
    expect(g1.body.data.qrPayload).toBe(g2.body.data.qrPayload);
    expect(stores.getMembers()[0].activeBusinessCount).toBe(1);
    expect(stores.getBusinesses().find((x) => x.id === biz.id).approvalStatus).toBe("approved");
  });

  it("Regenerate rotates atomically, kills old token, fails without existing QR, and cannot resurrect revoked QR", async () => {
    // Missing QR -> 409 QR_CODE_NOT_FOUND
    const noQr = await request(app)
      .post(`/api/v1/businesses/mine/${biz.id}/qr/regenerate`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({});
    expect(noQr.status).toBe(409);
    expect(noQr.body.code).toBe("QR_CODE_NOT_FOUND");

    // Generate initial QR
    const gen = await request(app)
      .post(`/api/v1/businesses/mine/${biz.id}/qr`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({});
    const oldToken = gen.body.data.qrPayload.split("/b/")[1];

    // Regenerate -> new token, old token immediately 404, new token 200
    const regen = await request(app)
      .post(`/api/v1/businesses/mine/${biz.id}/qr/regenerate`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({});
    expect(regen.status).toBe(200);
    expect(regen.headers["cache-control"]).toBe("no-store");
    const newToken = regen.body.data.qrPayload.split("/b/")[1];
    expect(newToken).not.toBe(oldToken);

    expect((await request(app).get(`/api/v1/businesses/qr/${oldToken}`)).status).toBe(404);
    expect((await request(app).get(`/api/v1/businesses/qr/${newToken}`)).status).toBe(200);

    // Concurrent revoke beats stale regeneration -> 409, revoked QR NOT resurrected!
    stores.setOnBeforeRegenerateUpdate((all) => {
      const t = all.find((x) => x.id === biz.id);
      if (t) delete t.qrCodeValue;
    });
    const staleRegen = await request(app)
      .post(`/api/v1/businesses/mine/${biz.id}/qr/regenerate`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({});
    expect(staleRegen.status).toBe(409);
    expect(staleRegen.body.code).toBe("CONCURRENT_MODIFICATION");
    expect(stores.getBusinesses().find((x) => x.id === biz.id).qrCodeValue).toBeUndefined();
  });

  it("Public QR resolution enforces all eligibility rules, privacy projection, generic 404, no-store, and read-only", async () => {
    const gen = await request(app)
      .post(`/api/v1/businesses/mine/${biz.id}/qr`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({});
    const token = gen.body.data.qrPayload.split("/b/")[1];

    // Malformed & unknown tokens return identical generic 404 with no-store
    const malformed = await request(app).get("/api/v1/businesses/qr/not-valid-token");
    const unknown = await request(app).get(`/api/v1/businesses/qr/${generateQrToken()}`);
    expect(malformed.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(malformed.headers["cache-control"]).toBe("no-store");
    expect(malformed.body.code).toBe("BUSINESS_NOT_FOUND");
    expect(unknown.body.code).toBe("BUSINESS_NOT_FOUND");

    // Valid scan matches public detail contract & leaks zero private/internal fields
    stores.resetWriteCount();
    const scanOk = await request(app).get(`/api/v1/businesses/qr/${token}`);
    expect(scanOk.status).toBe(200);
    expect(scanOk.headers["cache-control"]).toBe("no-store");
    expect(stores.getWriteCount()).toBe(0);
    expect(stores.getLogs()).toHaveLength(0);
    const raw = JSON.stringify(scanOk.body);
    for (const forbidden of [
      token,
      "qrCodeValue",
      "ownerUserId",
      "ownerMemberId",
      "SECRET_HOME",
      "+919826011122",
      "+919826088888",
      "owner@example.com",
      "approvalStatus",
      "rejectionReason",
    ]) {
      expect(raw).not.toContain(forbidden);
    }

    // Lifecycle retention: temporary ineligibility hides (404), keeps token, recovers automatically!
    const liveBiz = stores.getBusinesses().find((x) => x.id === biz.id);
    const liveUser = stores.getUsers().find((x) => x.id === ownerUser.id);
    const liveMember = stores.getMembers().find((x) => x.id === ownerMember.id);

    for (const [mutate, restore] of [
      [() => { liveBiz.approvalStatus = "pending"; }, () => { liveBiz.approvalStatus = "approved"; }],
      [() => { liveBiz.approvalStatus = "rejected"; }, () => { liveBiz.approvalStatus = "approved"; }],
      [() => { liveBiz.isActive = false; liveBiz.archivedAt = new Date(); }, () => { liveBiz.isActive = true; liveBiz.archivedAt = null; }],
      [() => { liveUser.status = "blocked"; }, () => { liveUser.status = "active"; }],
      [() => { liveUser.emailVerifiedAt = null; }, () => { liveUser.emailVerifiedAt = new Date(); }],
      [() => { liveMember.approvalStatus = "pending"; }, () => { liveMember.approvalStatus = "approved"; }],
    ]) {
      mutate();
      const hidden = await request(app).get(`/api/v1/businesses/qr/${token}`);
      expect(hidden.status).toBe(404);
      expect(liveBiz.qrCodeValue).toBe(token); // NEVER deleted on temporary ineligibility!
      restore();
      const recovered = await request(app).get(`/api/v1/businesses/qr/${token}`);
      expect(recovered.status).toBe(200);
    }
  });

  it("Admin DELETE /admin/businesses/:id/qr uses $unset, tx + fail-closed AuditLog, redacts metadata, and is idempotent", async () => {
    const gen = await request(app)
      .post(`/api/v1/businesses/mine/${biz.id}/qr`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({});
    const token = gen.body.data.qrPayload.split("/b/")[1];

    // Auth / RBAC
    expect((await request(app).delete(`/api/v1/admin/businesses/${biz.id}/qr`)).status).toBe(401);
    expect(
      (
        await request(app)
          .delete(`/api/v1/admin/businesses/${biz.id}/qr`)
          .set("Authorization", `Bearer ${ownerToken}`)
      ).status
    ).toBe(403);

    // AuditLog failure rolls back revocation and preserves qrCodeValue
    stores.setFailAuditWrite(true);
    const failRevoke = await request(app)
      .delete(`/api/v1/admin/businesses/${biz.id}/qr`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ reason: "Should rollback" });
    expect(failRevoke.status).toBe(500);
    expect(stores.getBusinesses().find((x) => x.id === biz.id).qrCodeValue).toBe(token);

    // Works even when business is temporarily ineligible (archived)
    stores.setFailAuditWrite(false);
    stores.getBusinesses().find((x) => x.id === biz.id).isActive = false;

    const okRevoke = await request(app)
      .delete(`/api/v1/admin/businesses/${biz.id}/qr`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ reason: "QR misuse report" });
    expect(okRevoke.status).toBe(200);
    expect(okRevoke.headers["cache-control"]).toBe("no-store");
    expect(okRevoke.body.data).toEqual({ businessId: biz.id, hasQr: false, revoked: true });
    expect("qrCodeValue" in stores.getBusinesses().find((x) => x.id === biz.id)).toBe(false);

    // Verify strict lock order Member -> Business -> AuditLog
    const txOps = stores.getTxOpLog().map((o) => o.op);
    expect(txOps).toEqual([
      "Business.findById",
      "Member.findOne",
      "Business.findOneAndUpdate",
      "AuditLog.create",
    ]);

    // Verify AuditLog contains NO raw QR token or URL
    expect(stores.getLogs()).toHaveLength(1);
    expect(stores.getLogs()[0].action).toBe(AUDIT_ACTIONS.BUSINESS_QR_REVOKED);
    const logJson = JSON.stringify(stores.getLogs()[0]);
    expect(logJson).not.toContain(token);
    expect(logJson).not.toContain("mconnect.example.com");

    // Restoring business does NOT resurrect explicitly revoked QR
    stores.getBusinesses().find((x) => x.id === biz.id).isActive = true;
    expect((await request(app).get(`/api/v1/businesses/qr/${token}`)).status).toBe(404);

    // Repeated revoke is idempotent (NO duplicate audit event)
    const repeatRevoke = await request(app)
      .delete(`/api/v1/admin/businesses/${biz.id}/qr`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({});
    expect(repeatRevoke.status).toBe(200);
    expect(repeatRevoke.body.data.revoked).toBe(false);
    expect(stores.getLogs()).toHaveLength(1);

    // Metadata sanitizer strips qrCodeValue/qrPayload/qrToken even if nested
    const auditSvc = createAdminAuditService({ AuditLogModel: stores.AuditLogModel });
    const sanitized = await auditSvc.recordAuditLog(
      {
        actorUserId: adminUser.id,
        actorRole: adminUser.role,
        action: AUDIT_ACTIONS.BUSINESS_QR_REVOKED,
        targetType: "business",
        targetId: biz.id,
        metadata: {
          keep: true,
          nested: { qrCodeValue: token, qrPayload: "https://x/b/y", qrToken: token },
        },
      },
      { session: { id: "s-qr-san" } }
    );
    expect(sanitized.metadata).toEqual({ keep: true, nested: {} });
  });

  it("enforces QR rate limits and keeps qrCodeValue excluded from Business schema default serialization", async () => {
    const doc = new Business({
      ownerUserId: createObjectId(),
      ownerMemberId: createObjectId(),
      name: "QR Serialize Test",
      category: "Textiles & Garments",
      kshetra: "Annapurna",
      qrCodeValue: generateQrToken(),
    });
    expect(Business.schema.path("qrCodeValue").options.select).toBe(false);
    expect(doc.toJSON().qrCodeValue).toBeUndefined();

    const limitedApp = createApp(
      validateEnv({
        ...baseEnv,
        QR_RESOLVE_RATE_LIMIT_MAX: "2",
        QR_REGENERATE_RATE_LIMIT_MAX: "1",
      }),
      {
        UserModel: stores.UserModel,
        MemberModel: stores.MemberModel,
        BusinessModel: stores.BusinessModel,
        AuditLogModel: stores.AuditLogModel,
        runInTransaction: stores.runInTransaction,
      }
    );

    expect((await request(limitedApp).get(`/api/v1/businesses/qr/${generateQrToken()}`)).status).toBe(404);
    expect((await request(limitedApp).get(`/api/v1/businesses/qr/${generateQrToken()}`)).status).toBe(404);
    expect((await request(limitedApp).get(`/api/v1/businesses/qr/${generateQrToken()}`)).status).toBe(429);

    const gen = await request(limitedApp)
      .post(`/api/v1/businesses/mine/${biz.id}/qr`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({});
    expect(gen.status).toBe(201);
    expect(
      (
        await request(limitedApp)
          .post(`/api/v1/businesses/mine/${biz.id}/qr/regenerate`)
          .set("Authorization", `Bearer ${ownerToken}`)
          .send({})
      ).status
    ).toBe(200);
    expect(
      (
        await request(limitedApp)
          .post(`/api/v1/businesses/mine/${biz.id}/qr/regenerate`)
          .set("Authorization", `Bearer ${ownerToken}`)
          .send({})
      ).status
    ).toBe(429);
  });

  it("Phase 4.6.1 – redacts encoded/double-slash/query QR tokens and MongoDB E11000 errors in logs", () => {
    const token = generateQrToken();
    const payloadUrl = `https://mconnect.example.com/b/${token}`;

    // Encoded slashes, double slashes, and QR query parameters
    expect(sanitizeQrPath(`/api/v1/businesses/qr%2F${token}`)).toBe(
      "/api/v1/businesses/qr%2F[REDACTED]"
    );
    expect(sanitizeQrPath(`/api/v1/businesses//qr/${token}`)).toBe(
      "/api/v1/businesses//qr/[REDACTED]"
    );
    expect(sanitizeQrPath(`/api/v1/businesses/qr/${token}?qrToken=${token}&foo=bar`)).toBe(
      "/api/v1/businesses/qr/[REDACTED]?qrToken=[REDACTED]&foo=bar"
    );
    expect(
      sanitizeQrPath(`/api/v1/businesses/mine?qrCodeValue=${token}&qrPayload=${encodeURIComponent(payloadUrl)}`)
    ).toBe("/api/v1/businesses/mine?qrCodeValue=[REDACTED]&qrPayload=[REDACTED]");

    // Synthetic MongoDB E11000 error containing raw token in message, stack, and keyValue
    const dupErr = new Error(`E11000 dup key: { qrCodeValue: "${token}" }`);
    dupErr.code = 11000;
    dupErr.keyPattern = { qrCodeValue: 1 };
    dupErr.keyValue = { qrCodeValue: token };

    const safeErr = sanitizeErrorForLog(dupErr);
    expect(JSON.stringify(safeErr)).not.toContain(token);
    expect(safeErr.code).toBe(11000);
    expect(safeErr.keyValue.qrCodeValue).toBe("[REDACTED]");

    // Verify Pino redacts top-level & err.keyValue fields (not just 1-level wildcards)
    const chunks = [];
    const testLogger = createLogger({ level: "info", nodeEnv: "production", format: "json" });
    testLogger.error = testLogger.error.bind(testLogger);
    const dest = testLogger[Object.getOwnPropertySymbols(testLogger).find((s) => s.toString() === "Symbol(pino.stream)")];
    expect(dest && typeof dest.write === "function").toBe(true);
    const origWrite = dest.write.bind(dest);
    dest.write = (chunk) => {
      chunks.push(String(chunk));
      return true;
    };
    try {
      testLogger.error(
        { qrCodeValue: token, err: safeErr, nested: { qrPayload: payloadUrl } },
        "Synthetic duplicate key"
      );
    } finally {
      dest.write = origWrite;
    }
    const combined = chunks.join("");
    expect(combined).not.toContain(token);
    expect(combined).toContain("[REDACTED]");
  });

  it("includes businessHours and enabled-only communityOffer in QR resolution while hiding mapUrl when showAddress is false", async () => {
    const biz = stores.BusinessModel.addBusiness({
      ownerUserId: ownerUser.id,
      ownerMemberId: ownerMember.id,
      name: "QR Offer & Hours Shop",
      visibility: { showAddress: false, showBusinessPhone: false, showWhatsappNumber: false },
    });

    // Generate QR
    const gen = await request(app)
      .post(`/api/v1/businesses/mine/${biz.id}/qr`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({});
    expect(gen.status).toBe(201);
    const token = gen.body.data.qrPayload.split("/b/")[1];

    // Update businessHours + disabled draft offer (minor edits must keep QR scannable)
    const draftEdit = await request(app)
      .patch(`/api/v1/businesses/mine/${biz.id}`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        businessHours: {
          days: { monday: { isClosed: false, openTime: "11:00", closeTime: "21:00" } },
        },
        communityOffer: {
          enabled: false,
          title: "HIDDEN_QR_DRAFT",
          couponCode: "HIDDENQR",
        },
      });
    expect(draftEdit.status).toBe(200);
    expect(draftEdit.body.data.business.approvalStatus).toBe("approved");

    const qrDraftRes = await request(app).get(`/api/v1/businesses/qr/${token}`);
    expect(qrDraftRes.status).toBe(200);
    expect(qrDraftRes.body.data.business.address).toBeUndefined();
    expect(qrDraftRes.body.data.business.mapUrl).toBeUndefined();
    expect(qrDraftRes.body.data.business.businessHours.days.monday).toEqual({
      isClosed: false,
      openTime: "11:00",
      closeTime: "21:00",
    });
    expect(qrDraftRes.body.data.business.communityOffer).toBeUndefined();
    expect(JSON.stringify(qrDraftRes.body)).not.toContain("HIDDEN_QR_DRAFT");
    expect(JSON.stringify(qrDraftRes.body)).not.toContain(token);

    // Enable offer -> immediately visible in QR resolution without regenerating QR
    const enableRes = await request(app)
      .patch(`/api/v1/businesses/mine/${biz.id}`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        communityOffer: { enabled: true, discountPercent: 10 },
      });
    expect(enableRes.status).toBe(200);
    expect(enableRes.body.data.business.approvalStatus).toBe("approved");

    const qrEnabledRes = await request(app).get(`/api/v1/businesses/qr/${token}`);
    expect(qrEnabledRes.status).toBe(200);
    expect(qrEnabledRes.body.data.business.communityOffer).toEqual({
      enabled: true,
      title: "HIDDEN_QR_DRAFT",
      discountPercent: 10,
      couponCode: "HIDDENQR",
    });
    expect(JSON.stringify(qrEnabledRes.body)).not.toContain(token);
  });

  it("Phase 4.6.1 – regenerate retry loop refuses to silently rotate a concurrently replaced token", async () => {
    const gen = await request(app)
      .post(`/api/v1/businesses/mine/${biz.id}/qr`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({});
    const t1 = gen.body.data.qrPayload.split("/b/")[1];
    const t2 = generateQrToken();

    // Simulate attempt 1 hitting E11000 while an external request rotates T1 -> T2 before attempt 2
    stores.setDuplicateKeyFailuresRemaining(1);
    stores.setOnBeforeRegenerateUpdate((all) => {
      const target = all.find((x) => x.id === biz.id);
      if (target) target.qrCodeValue = t2;
    });

    const res = await request(app)
      .post(`/api/v1/businesses/mine/${biz.id}/qr/regenerate`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({});

    expect(res.status).toBe(409);
    expect(res.body.code).toBe("CONCURRENT_MODIFICATION");
    expect(stores.getBusinesses().find((x) => x.id === biz.id).qrCodeValue).toBe(t2);
  });

  it("Phase 4.6.1 – enforces Cache-Control: no-store on pre-controller QR errors and leaves health untouched", async () => {
    // Admin revoke 401 & 403 (rejected before router-level noStore!)
    const admin401 = await request(app).delete(`/api/v1/admin/businesses/${biz.id}/qr`);
    expect(admin401.status).toBe(401);
    expect(admin401.headers["cache-control"]).toBe("no-store");

    const admin403 = await request(app)
      .delete(`/api/v1/admin/businesses/${biz.id}/qr`)
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(admin403.status).toBe(403);
    expect(admin403.headers["cache-control"]).toBe("no-store");

    // Malformed JSON 400 (express.json error before router)
    const badJson = await request(app)
      .post(`/api/v1/businesses/mine/${biz.id}/qr`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .set("Content-Type", "application/json")
      .send("{not-valid-json");
    expect(badJson.status).toBe(400);
    expect(badJson.headers["cache-control"]).toBe("no-store");

    // Dangerous key 400 (rejectDangerousKeys before router)
    const badKey = await request(app)
      .post(`/api/v1/businesses/mine/${biz.id}/qr`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ $ne: 1 });
    expect(badKey.status).toBe(400);
    expect(badKey.headers["cache-control"]).toBe("no-store");

    // Global API rate limiter 429 before router
    const globalLimitedApp = createApp(
      validateEnv({ ...baseEnv, RATE_LIMIT_MAX: "1" }),
      {
        UserModel: stores.UserModel,
        MemberModel: stores.MemberModel,
        BusinessModel: stores.BusinessModel,
        AuditLogModel: stores.AuditLogModel,
        runInTransaction: stores.runInTransaction,
      }
    );
    await request(globalLimitedApp).get(`/api/v1/businesses/qr/${generateQrToken()}`);
    const global429 = await request(globalLimitedApp).get(`/api/v1/businesses/qr/${generateQrToken()}`);
    expect(global429.status).toBe(429);
    expect(global429.headers["cache-control"]).toBe("no-store");

    // Non-QR endpoint is NOT altered by qrNoStore
    const health = await request(app).get("/api/v1/health");
    expect(health.headers["cache-control"]).not.toBe("no-store");
  });

  it("Phase 4.6.1 – verifies public detail parity, member-owner mismatch, RBAC matrix, and concurrent revoke audit uniqueness", async () => {
    const gen = await request(app)
      .post(`/api/v1/businesses/mine/${biz.id}/qr`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({});
    const token = gen.body.data.qrPayload.split("/b/")[1];

    // Exact public response deep-equality parity between /:id and /qr/:token
    const byId = await request(app).get(`/api/v1/businesses/${biz.id}`);
    const byQr = await request(app).get(`/api/v1/businesses/qr/${token}`);
    expect(byId.status).toBe(200);
    expect(byQr.status).toBe(200);
    expect(byQr.body.data.business).toEqual(byId.body.data.business);

    // Member-owner mismatch blocks both public scan and owner readiness/generation
    const liveMember = stores.getMembers().find((x) => x.id === ownerMember.id);
    const savedUserId = liveMember.userId;
    liveMember.userId = createObjectId();
    expect((await request(app).get(`/api/v1/businesses/qr/${token}`)).status).toBe(404);
    const ownerRead = await request(app)
      .get(`/api/v1/businesses/mine/${biz.id}/qr`)
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(ownerRead.status).toBe(200);
    expect(ownerRead.body.data.isScannable).toBe(false);
    expect(ownerRead.body.data.hasQr).toBe(true);
    liveMember.userId = savedUserId;

    // RBAC matrix: business_owner owning -> allowed; non-owning business_owner -> 404; unverified/blocked -> 403
    const boUser = stores.UserModel.addUser({ role: USER_ROLES.BUSINESS_OWNER });
    const boMember = stores.MemberModel.addMember(boUser.id);
    const boBiz = stores.BusinessModel.addBusiness({
      ownerUserId: boUser.id,
      ownerMemberId: boMember.id,
    });
    const boOther = stores.UserModel.addUser({ role: USER_ROLES.BUSINESS_OWNER });
    const unverifiedUser = stores.UserModel.addUser({ emailVerifiedAt: null });
    const blockedUser = stores.UserModel.addUser({ status: USER_STATUSES.BLOCKED });

    expect(
      (await request(app).get(`/api/v1/businesses/mine/${boBiz.id}/qr`).set("Authorization", `Bearer ${signToken(boUser)}`)).status
    ).toBe(200);
    expect(
      (await request(app).get(`/api/v1/businesses/mine/${boBiz.id}/qr`).set("Authorization", `Bearer ${signToken(boOther)}`)).status
    ).toBe(404);
    expect(
      (await request(app).get(`/api/v1/businesses/mine/${biz.id}/qr`).set("Authorization", `Bearer ${signToken(unverifiedUser)}`)).status
    ).toBe(403);
    expect(
      (await request(app).get(`/api/v1/businesses/mine/${biz.id}/qr`).set("Authorization", `Bearer ${signToken(blockedUser)}`)).status
    ).toBe(403);

    // Direct qrCodeValue injection rejected on existing POST/PATCH business endpoints
    expect(
      (
        await request(app)
          .post("/api/v1/businesses")
          .set("Authorization", `Bearer ${ownerToken}`)
          .send({
            name: "Inject Attempt",
            category: "Textiles & Garments",
            kshetra: "Annapurna",
            qrCodeValue: generateQrToken(),
          })
      ).status
    ).toBe(400);

    // Concurrent Admin revoke calls produce AT MOST 1 BUSINESS_QR_REVOKED audit event
    const [r1, r2] = await Promise.all([
      request(app)
        .delete(`/api/v1/admin/businesses/${biz.id}/qr`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ reason: "Concurrent revoke 1" }),
      request(app)
        .delete(`/api/v1/admin/businesses/${biz.id}/qr`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ reason: "Concurrent revoke 2" }),
    ]);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    expect([r1.body.data.revoked, r2.body.data.revoked].sort()).toEqual([false, true]);
    expect(
      stores.getLogs().filter((l) => l.action === AUDIT_ACTIONS.BUSINESS_QR_REVOKED)
    ).toHaveLength(1);
  });
});
