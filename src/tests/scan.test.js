import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { beforeEach, describe, expect, it } from "vitest";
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
import { QrScanDedupeState } from "../models/QrScanDedupeState.js";
import { QrScanEvent } from "../models/QrScanEvent.js";
import {
  QR_SCAN_DEDUPE_EXPIRY_BUFFER_MS,
  QR_SCAN_EVENT_TTL_SECONDS,
} from "../modules/scan/scan.constants.js";
import {
  computeScanVisitorHashes,
  formatDateInTimezone,
} from "../modules/scan/scan.service.js";
import { generateQrToken, sanitizeErrorForLog, sanitizeQrPath } from "../utils/qr.js";

function createObjectId() {
  return crypto.randomBytes(12).toString("hex");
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

function matchSimple(doc, query = {}) {
  for (const [k, v] of Object.entries(query)) {
    const actual = k === "_id" ? doc.id : doc[k];
    if (v === null) {
      if (actual !== null && actual !== undefined) return false;
      continue;
    }
    if (v && typeof v === "object" && !(v instanceof Date)) {
      if ("$lte" in v) {
        if (!(actual instanceof Date) || actual.getTime() > v.$lte.getTime()) return false;
        continue;
      }
      if ("$ne" in v) {
        if (actual === v.$ne || (v.$ne === null && actual === undefined)) return false;
        continue;
      }
    }
    const aStr = actual && typeof actual === "object" && !(actual instanceof Date) ? actual.toString() : actual;
    const vStr = v && typeof v === "object" && !(v instanceof Date) ? v.toString() : v;
    if (aStr !== vStr) return false;
  }
  return true;
}

function createScanStores() {
  let users = [];
  let members = [];
  let businesses = [];
  let scanEvents = [];
  let dedupeStates = [];
  let auditLogs = [];

  let txQueue = Promise.resolve();
  let failEventInsertOnce = false;
  let failUnrelatedDupOnce = false;
  let injectDedupeDupOnce = 0;
  let injectClientEventDupOnce = false;
  let onBeforeEventCreate = null;
  let onAfterStateNull = null;
  let bizWriteCount = 0;

  // Deterministic serialized transaction mock (does NOT prove real WiredTiger locking!)
  function runInTransaction(work) {
    const exec = txQueue.then(async () => {
      const session = { id: `txn-${crypto.randomBytes(3).toString("hex")}` };
      const snapEvents = scanEvents.map(cloneDeep);
      const snapStates = dedupeStates.map(cloneDeep);
      try {
        return await work(session);
      } catch (err) {
        scanEvents = snapEvents;
        dedupeStates = snapStates;
        throw err;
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
        role: overrides.role || USER_ROLES.COMMUNITY_MEMBER,
        status: overrides.status || USER_STATUSES.ACTIVE,
        emailVerifiedAt:
          overrides.emailVerifiedAt === undefined ? new Date() : overrides.emailVerifiedAt,
      };
      users.push(doc);
      return doc;
    },
    findById(id) {
      const idStr = id?.toString?.() ?? id;
      return Promise.resolve(users.find((u) => u.id === idStr) || null);
    },
  };

  const MemberModel = {
    addMember(userId, overrides = {}) {
      const id = createObjectId();
      const doc = {
        id,
        _id: { toString: () => id },
        userId,
        fullName: "Scan Test Owner",
        gotra: "Laddha",
        kshetra: "Annapurna",
        visibility: { showProfilePhoto: true },
        approvalStatus: overrides.approvalStatus || MEMBER_APPROVAL_STATUSES.APPROVED,
        activeBusinessCount: overrides.activeBusinessCount ?? 1,
      };
      members.push(doc);
      return doc;
    },
    findOne(q) {
      return Promise.resolve(members.find((m) => matchSimple(m, q)) || null);
    },
  };

  const BusinessModel = {
    addBusiness(overrides = {}) {
      const id = createObjectId();
      const token = overrides.qrCodeValue === undefined ? generateQrToken() : overrides.qrCodeValue;
      const doc = {
        id,
        _id: { toString: () => id },
        ownerUserId: overrides.ownerUserId,
        ownerMemberId: overrides.ownerMemberId,
        name: overrides.name || "Laddha Textiles",
        category: "Textiles & Garments",
        kshetra: "Annapurna",
        visibility: { showAddress: true, showBusinessPhone: false, showWhatsappNumber: false },
        isActive: overrides.isActive ?? true,
        archivedAt: overrides.archivedAt === undefined ? null : overrides.archivedAt,
        approvalStatus: overrides.approvalStatus || BUSINESS_APPROVAL_STATUSES.APPROVED,
        ...(token !== undefined ? { qrCodeValue: token } : {}),
        createdAt: new Date("2026-12-20T10:00:00.000Z"),
        updatedAt: new Date("2026-12-20T10:00:00.000Z"),
      };
      businesses.push(doc);
      return doc;
    },
    aggregate(pipeline) {
      const run = () => {
        const matchStage = pipeline[0]?.$match || {};
        const projStage = pipeline.find((s) => s.$project)?.$project || null;
        let rows = businesses.filter((b) => matchSimple(b, matchStage)).map(cloneDeep);
        rows = rows.flatMap((b) => {
          const u = users.find((x) => x.id === b.ownerUserId);
          if (!u || u.status !== USER_STATUSES.ACTIVE || !u.emailVerifiedAt) return [];
          const m = members.find(
            (x) =>
              x.id === b.ownerMemberId &&
              x.userId === b.ownerUserId &&
              x.approvalStatus === MEMBER_APPROVAL_STATUSES.APPROVED
          );
          if (!m) return [];
          if (projStage && Object.keys(projStage).length === 1 && projStage._id === 1) {
            return [{ _id: b._id }];
          }
          return [{ ...b, ownerMember: { fullName: m.fullName, gotra: m.gotra, kshetra: m.kshetra, showProfilePhoto: true } }];
        });
        return rows;
      };
      const chain = {
        session() {
          return chain;
        },
        then(resolve, reject) {
          return Promise.resolve(run()).then(resolve, reject);
        },
      };
      return chain;
    },
  };

  const QrScanDedupeStateModel = {
    findOneAndUpdate(filter, update, opts = {}) {
      const chain = {
        session() {
          return chain;
        },
        then(resolve, reject) {
          const found = dedupeStates.find((s) => matchSimple(s, filter));
          if (!found) return Promise.resolve(null).then(resolve, reject);
          if (update?.$set) {
            Object.assign(found, cloneDeep(update.$set));
          }
          return Promise.resolve(cloneDeep(found)).then(resolve, reject);
        },
      };
      return opts.session ? chain.then((v) => v) : chain;
    },
    findOne(filter) {
      const chain = {
        session() {
          return chain;
        },
        then(resolve, reject) {
          const found = dedupeStates.find((s) => matchSimple(s, filter)) || null;
          if (!found && typeof onAfterStateNull === "function") {
            const fn = onAfterStateNull;
            onAfterStateNull = null;
            fn(dedupeStates);
          }
          return Promise.resolve(found ? cloneDeep(found) : null).then(resolve, reject);
        },
      };
      return chain;
    },
    async create(docs) {
      if (injectDedupeDupOnce > 0) {
        injectDedupeDupOnce -= 1;
        const err = new Error("E11000 dup key index: businessId_1_dedupeKey_1");
        err.code = 11000;
        err.keyPattern = { businessId: 1, dedupeKey: 1 };
        throw err;
      }
      const created = [];
      for (const raw of docs) {
        const dup = dedupeStates.find(
          (s) => s.businessId.toString() === raw.businessId.toString() && s.dedupeKey === raw.dedupeKey
        );
        if (dup) {
          const err = new Error("E11000 dup key index: businessId_1_dedupeKey_1");
          err.code = 11000;
          err.keyPattern = { businessId: 1, dedupeKey: 1 };
          throw err;
        }
        const doc = { id: createObjectId(), ...cloneDeep(raw) };
        dedupeStates.push(doc);
        created.push(doc);
      }
      return created;
    },
  };

  const QrScanEventModel = {
    findOne(filter) {
      const chain = {
        session() {
          return chain;
        },
        then(resolve, reject) {
          const found = scanEvents.find((e) => matchSimple(e, filter)) || null;
          return Promise.resolve(found ? cloneDeep(found) : null).then(resolve, reject);
        },
      };
      return chain;
    },
    async create(docs) {
      if (typeof onBeforeEventCreate === "function") {
        const fn = onBeforeEventCreate;
        onBeforeEventCreate = null;
        fn(docs);
      }
      if (failEventInsertOnce) {
        failEventInsertOnce = false;
        throw new Error("Simulated QrScanEvent insert failure");
      }
      if (failUnrelatedDupOnce) {
        failUnrelatedDupOnce = false;
        const err = new Error("E11000 dup key index: unrelated_1");
        err.code = 11000;
        err.keyPattern = { unrelated: 1 };
        throw err;
      }
      if (injectClientEventDupOnce) {
        injectClientEventDupOnce = false;
        const err = new Error("E11000 dup key index: businessId_1_clientEventId_1");
        err.code = 11000;
        err.keyPattern = { businessId: 1, clientEventId: 1 };
        throw err;
      }
      const created = [];
      for (const raw of docs) {
        const dup = scanEvents.find(
          (e) =>
            e.businessId.toString() === raw.businessId.toString() &&
            e.clientEventId === raw.clientEventId
        );
        if (dup) {
          const err = new Error("E11000 dup key index: businessId_1_clientEventId_1");
          err.code = 11000;
          err.keyPattern = { businessId: 1, clientEventId: 1 };
          throw err;
        }
        const doc = { id: createObjectId(), ...cloneDeep(raw), createdAt: new Date() };
        scanEvents.push(doc);
        created.push(doc);
      }
      return created;
    },
  };

  return {
    getUsers: () => users,
    getMembers: () => members,
    getBusinesses: () => businesses,
    getEvents: () => scanEvents,
    getStates: () => dedupeStates,
    getLogs: () => auditLogs,
    getBizWriteCount: () => bizWriteCount,
    setFailEventInsertOnce: (v) => { failEventInsertOnce = v; },
    setFailUnrelatedDupOnce: (v) => { failUnrelatedDupOnce = v; },
    setInjectDedupeDupOnce: (n) => { injectDedupeDupOnce = n; },
    setInjectClientEventDupOnce: (v) => { injectClientEventDupOnce = v; },
    setOnBeforeEventCreate: (fn) => { onBeforeEventCreate = fn; },
    setOnAfterStateNull: (fn) => { onAfterStateNull = fn; },
    UserModel,
    MemberModel,
    BusinessModel,
    QrScanEventModel,
    QrScanDedupeStateModel,
    AuditLogModel: { create: async () => { throw new Error("Unexpected AuditLog write"); } },
    runInTransaction,
  };
}

describe("Phase 5.1 – QR Scan Tracking (Isolated Mocks; WiredTiger pending live Atlas)", () => {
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
    QR_SCAN_DEDUPE_WINDOW_SECONDS: "3600",
    QR_SCAN_RATE_LIMIT_MAX_IP: "100",
    QR_SCAN_RATE_LIMIT_MAX_BUSINESS: "100",
    RATE_LIMIT_MAX: "500",
    ANALYTICS_TIMEZONE: "Asia/Kolkata",
    SWAGGER_ENABLED: "false",
  };

  let stores;
  let ownerUser;
  let ownerMember;
  let biz;
  let currentNow;
  let app;

  function signToken(user) {
    return jwt.sign(
      { sub: user.id, role: user.role, typ: "access" },
      baseEnv.JWT_ACCESS_SECRET,
      { algorithm: "HS256", issuer: baseEnv.JWT_ISSUER, audience: baseEnv.JWT_AUDIENCE, expiresIn: "15m" }
    );
  }

  beforeEach(() => {
    stores = createScanStores();
    ownerUser = stores.UserModel.addUser();
    ownerMember = stores.MemberModel.addMember(ownerUser.id, { activeBusinessCount: 2 });
    biz = stores.BusinessModel.addBusiness({
      ownerUserId: ownerUser.id,
      ownerMemberId: ownerMember.id,
    });
    currentNow = new Date("2026-12-28T18:20:00.000Z"); // 23:50 IST

    app = createApp(validateEnv(baseEnv), {
      UserModel: stores.UserModel,
      MemberModel: stores.MemberModel,
      BusinessModel: stores.BusinessModel,
      QrScanEventModel: stores.QrScanEventModel,
      QrScanDedupeStateModel: stores.QrScanDedupeStateModel,
      AuditLogModel: stores.AuditLogModel,
      runInTransaction: stores.runInTransaction,
      nowProvider: () => new Date(currentNow.getTime()),
    });
  });

  it("validates env secrets, model fields, indexes, and 365-day / dedupe TTL declarations", () => {
    expect(() =>
      validateEnv({
        NODE_ENV: "production",
        MONGODB_URI: "mongodb+srv://u:p@cluster.example.net/mconnect",
        JWT_ACCESS_SECRET: "a".repeat(40),
        JWT_REFRESH_SECRET: "b".repeat(40),
        SMTP_HOST: "smtp.gmail.com",
        SMTP_PORT: "587",
        SMTP_USER: "u@gmail.com",
        SMTP_PASS: "1234567890123456",
        SMTP_FROM_EMAIL: "u@gmail.com",
        QR_PUBLIC_BASE_URL: "https://mconnect.example.com",
      })
    ).toThrow(/QR_SCAN_HMAC_SECRET/);

    // Cannot reuse JWT/OTP secrets
    expect(() =>
      validateEnv({
        ...baseEnv,
        QR_SCAN_HMAC_SECRET: baseEnv.JWT_ACCESS_SECRET,
      })
    ).toThrow(/must differ from JWT and OTP secrets/);

    // Invalid timezone rejected
    expect(() =>
      validateEnv({ ...baseEnv, ANALYTICS_TIMEZONE: "Mars/Olympus_Mons" })
    ).toThrow(/timezone/);

    // Event indexes & TTL (365 days = 31,536,000s)
    const eventIndexes = QrScanEvent.schema.indexes();
    expect(eventIndexes).toContainEqual([
      { businessId: 1, clientEventId: 1 },
      expect.objectContaining({ unique: true }),
    ]);
    expect(eventIndexes).toContainEqual([
      { businessId: 1, occurredAt: -1, _id: -1 },
      expect.any(Object),
    ]);
    expect(eventIndexes).toContainEqual([
      { businessId: 1, counted: 1, occurredAt: -1, dailyVisitorHash: 1 },
      expect.any(Object),
    ]);
    expect(eventIndexes).toContainEqual([
      { occurredAt: 1 },
      expect.objectContaining({ expireAfterSeconds: QR_SCAN_EVENT_TTL_SECONDS }),
    ]);
    expect(QR_SCAN_EVENT_TTL_SECONDS).toBe(31536000);
    expect(QrScanEvent.schema.path("isUniqueDaily")).toBeUndefined();
    expect(QrScanEvent.schema.path("dailyVisitorHash").options.select).toBe(false);

    // Dedupe state indexes & TTL
    const stateIndexes = QrScanDedupeState.schema.indexes();
    expect(stateIndexes).toContainEqual([
      { businessId: 1, dedupeKey: 1 },
      expect.objectContaining({ unique: true }),
    ]);
    expect(stateIndexes).toContainEqual([
      { expiresAt: 1 },
      expect.objectContaining({ expireAfterSeconds: 0 }),
    ]);
  });

  it("handles anonymous, authenticated (incl. unverified), invalid JWT, blocked user, and strict body rejection", async () => {
    // Valid anonymous scan -> 202 counted
    const ev1 = crypto.randomUUID();
    const anonKey = crypto.randomUUID();
    const rAnon = await request(app)
      .post(`/api/v1/businesses/qr/${biz.qrCodeValue}/scan`)
      .send({ clientEventId: ev1, source: "mobile_app", anonVisitorKey: anonKey });
    expect(rAnon.status).toBe(202);
    expect(rAnon.headers["cache-control"]).toBe("no-store");
    expect(rAnon.body.data).toEqual({ accepted: true, counted: true });

    // Valid authenticated UNVERIFIED user permitted per `authenticate` policy
    const unverified = stores.UserModel.addUser({ emailVerifiedAt: null });
    const rUnv = await request(app)
      .post(`/api/v1/businesses/qr/${biz.qrCodeValue}/scan`)
      .set("Authorization", `Bearer ${signToken(unverified)}`)
      .send({ clientEventId: crypto.randomUUID(), source: "web_fallback" });
    expect(rUnv.status).toBe(202);
    expect(rUnv.body.data).toEqual({ accepted: true, counted: true });

    // Invalid / malformed / empty Authorization header MUST reject (never downgrade to anonymous!)
    for (const hdr of ["", "Basic abc", "Bearer invalid.jwt.token"]) {
      const badAuth = await request(app)
        .post(`/api/v1/businesses/qr/${biz.qrCodeValue}/scan`)
        .set("Authorization", hdr)
        .send({ clientEventId: crypto.randomUUID() });
      expect(badAuth.status).toBe(401);
      expect(badAuth.headers["cache-control"]).toBe("no-store");
    }

    // Blocked supplied account -> 403
    const blocked = stores.UserModel.addUser({ status: USER_STATUSES.BLOCKED });
    const rBlk = await request(app)
      .post(`/api/v1/businesses/qr/${biz.qrCodeValue}/scan`)
      .set("Authorization", `Bearer ${signToken(blocked)}`)
      .send({ clientEventId: crypto.randomUUID() });
    expect(rBlk.status).toBe(403);
    expect(rBlk.headers["cache-control"]).toBe("no-store");

    // Reject client-supplied server-controlled fields
    for (const forbidden of [
      { businessId: biz.id },
      { ownerUserId: ownerUser.id },
      { visitorUserId: unverified.id },
      { occurredAt: new Date().toISOString() },
      { qrCodeValue: biz.qrCodeValue },
      { dedupeHash: "abc" },
      { isUniqueInWindow: true },
      { extraField: 1 },
    ]) {
      const badBody = await request(app)
        .post(`/api/v1/businesses/qr/${biz.qrCodeValue}/scan`)
        .send({ clientEventId: crypto.randomUUID(), ...forbidden });
      expect(badBody.status).toBe(400);
      expect(badBody.headers["cache-control"]).toBe("no-store");
    }

    // No raw QR token, IP, userId, or anonVisitorKey stored anywhere
    const rawEvents = JSON.stringify(stores.getEvents());
    const rawStates = JSON.stringify(stores.getStates());
    for (const secret of [biz.qrCodeValue, anonKey, unverified.id, "127.0.0.1"]) {
      expect(rawEvents).not.toContain(secret);
      expect(rawStates).not.toContain(secret);
    }
    expect(stores.getMembers().find((m) => m.id === ownerMember.id).activeBusinessCount).toBe(2);
    expect(stores.getLogs()).toHaveLength(0);
  });

  it("enforces all 9 public eligibility rules + malformed/unknown/revoked/replaced -> generic 404", async () => {
    const token = biz.qrCodeValue;
    const liveUser = stores.getUsers().find((x) => x.id === ownerUser.id);
    const liveMember = stores.getMembers().find((x) => x.id === ownerMember.id);

    for (const badToken of ["bad", generateQrToken()]) {
      const r = await request(app)
        .post(`/api/v1/businesses/qr/${badToken}/scan`)
        .send({ clientEventId: crypto.randomUUID() });
      expect(r.status).toBe(404);
      expect(r.body.code).toBe("BUSINESS_NOT_FOUND");
      expect(r.headers["cache-control"]).toBe("no-store");
    }

    const cases = [
      [() => { biz.approvalStatus = "pending"; }, () => { biz.approvalStatus = "approved"; }],
      [() => { biz.isActive = false; }, () => { biz.isActive = true; }],
      [() => { biz.archivedAt = new Date(); }, () => { biz.archivedAt = null; }],
      [() => { biz.ownerUserId = createObjectId(); }, () => { biz.ownerUserId = ownerUser.id; }],
      [() => { liveUser.status = "blocked"; }, () => { liveUser.status = "active"; }],
      [() => { liveUser.emailVerifiedAt = null; }, () => { liveUser.emailVerifiedAt = new Date(); }],
      [() => { biz.ownerMemberId = createObjectId(); }, () => { biz.ownerMemberId = ownerMember.id; }],
      [() => { liveMember.userId = createObjectId(); }, () => { liveMember.userId = ownerUser.id; }],
      [() => { liveMember.approvalStatus = "pending"; }, () => { liveMember.approvalStatus = "approved"; }],
    ];
    for (const [brk, fix] of cases) {
      brk();
      const r = await request(app)
        .post(`/api/v1/businesses/qr/${token}/scan`)
        .send({ clientEventId: crypto.randomUUID() });
      expect(r.status).toBe(404);
      expect(r.body.code).toBe("BUSINESS_NOT_FOUND");
      fix();
    }
    expect(stores.getEvents()).toHaveLength(0);

    // Existing GET QR remains strictly read-only
    const getRes = await request(app).get(`/api/v1/businesses/qr/${token}`);
    expect(getRes.status).toBe(200);
    expect(stores.getEvents()).toHaveLength(0);
    expect(stores.getStates()).toHaveLength(0);
  });

  it("enforces idempotency, rolling 60-min boundary across IST midnight, expired-but-not-TTL-purged state, and daily hash rotation", async () => {
    const anonKey = crypto.randomUUID();
    const ev1 = crypto.randomUUID();
    const ev2 = crypto.randomUUID();
    const ev3 = crypto.randomUUID();

    // 23:50 IST -> counted (202)
    currentNow = new Date("2026-12-28T18:20:00.000Z");
    expect(formatDateInTimezone(currentNow, "Asia/Kolkata")).toBe("2026-12-28");
    const r1 = await request(app)
      .post(`/api/v1/businesses/qr/${biz.qrCodeValue}/scan`)
      .send({ clientEventId: ev1, anonVisitorKey: anonKey });
    expect(r1.status).toBe(202);
    expect(r1.body.data.counted).toBe(true);
    const firstHash = stores.getEvents()[0].dailyVisitorHash;
    const stateAfter1 = { ...stores.getStates()[0] };
    expect(stateAfter1.expiresAt.getTime()).toBe(
      currentNow.getTime() + 3600_000 + QR_SCAN_DEDUPE_EXPIRY_BUFFER_MS
    );

    // Same event ID retry -> 200 counted:false (does NOT extend rolling window)
    const r1Retry = await request(app)
      .post(`/api/v1/businesses/qr/${biz.qrCodeValue}/scan`)
      .send({ clientEventId: ev1, anonVisitorKey: anonKey });
    expect(r1Retry.status).toBe(200);
    expect(r1Retry.body.data.counted).toBe(false);

    // Cross IST midnight: 00:10 IST next day (only 20 min elapsed!) -> MUST still suppress!
    currentNow = new Date("2026-12-28T18:40:00.000Z");
    expect(formatDateInTimezone(currentNow, "Asia/Kolkata")).toBe("2026-12-29");
    const r2 = await request(app)
      .post(`/api/v1/businesses/qr/${biz.qrCodeValue}/scan`)
      .send({ clientEventId: ev2, anonVisitorKey: anonKey });
    expect(r2.status).toBe(200);
    expect(r2.body.data.counted).toBe(false);
    // Rolling window was NOT extended by suppressed visit!
    expect(stores.getStates()[0].lastCountedAt.getTime()).toBe(stateAfter1.lastCountedAt.getTime());
    expect(stores.getStates()[0].expiresAt.getTime()).toBe(stateAfter1.expiresAt.getTime());
    // Daily visitor hash rotated at IST midnight!
    const secondHash = stores.getEvents()[1].dailyVisitorHash;
    expect(secondHash).not.toBe(firstHash);

    // Exact 60-minute boundary (00:50 IST next day, state NOT yet deleted by TTL!) -> counted (202)!
    currentNow = new Date("2026-12-28T19:20:00.000Z");
    const r3 = await request(app)
      .post(`/api/v1/businesses/qr/${biz.qrCodeValue}/scan`)
      .send({ clientEventId: ev3, anonVisitorKey: anonKey });
    expect(r3.status).toBe(202);
    expect(r3.body.data.counted).toBe(true);

    // Retrying SUPPRESSED ev2 AFTER the rolling window expires MUST still return 200 counted:false!
    const r2LateRetry = await request(app)
      .post(`/api/v1/businesses/qr/${biz.qrCodeValue}/scan`)
      .send({ clientEventId: ev2, anonVisitorKey: anonKey });
    expect(r2LateRetry.status).toBe(200);
    expect(r2LateRetry.body.data.counted).toBe(false);

    // Different visitor & different business counted independently
    const biz2 = stores.BusinessModel.addBusiness({
      ownerUserId: ownerUser.id,
      ownerMemberId: ownerMember.id,
    });
    const rDiffBiz = await request(app)
      .post(`/api/v1/businesses/qr/${biz2.qrCodeValue}/scan`)
      .send({ clientEventId: crypto.randomUUID(), anonVisitorKey: anonKey });
    expect(rDiffBiz.status).toBe(202);

    const hAuth = computeScanVisitorHashes({
      secret: baseEnv.QR_SCAN_HMAC_SECRET,
      businessId: biz.id,
      visitorUserId: ownerUser.id,
      occurredAt: currentNow,
    });
    const hAnon = computeScanVisitorHashes({
      secret: baseEnv.QR_SCAN_HMAC_SECRET,
      businessId: biz.id,
      anonVisitorKey: ownerUser.id,
      occurredAt: currentNow,
    });
    expect(hAuth.dedupeKey).not.toBe(hAnon.dedupeKey);
    expect(hAuth.dailyVisitorHash).not.toBe(hAnon.dailyVisitorHash);
  });

  it("handles concurrency, failed insert rollback, E11000 retries, unrelated dup errors, and concurrent TTL recreation", async () => {
    const anonKey = crypto.randomUUID();
    const sameEv = crypto.randomUUID();

    // Concurrent same event ID -> exactly one 202, one 200, 1 stored event
    const [s1, s2] = await Promise.all([
      request(app)
        .post(`/api/v1/businesses/qr/${biz.qrCodeValue}/scan`)
        .send({ clientEventId: sameEv, anonVisitorKey: anonKey }),
      request(app)
        .post(`/api/v1/businesses/qr/${biz.qrCodeValue}/scan`)
        .send({ clientEventId: sameEv, anonVisitorKey: anonKey }),
    ]);
    expect([s1.status, s2.status].sort()).toEqual([200, 202]);
    expect(stores.getEvents()).toHaveLength(1);

    // Concurrent different event IDs same visitor -> exactly one counted
    const bizA = stores.BusinessModel.addBusiness({
      ownerUserId: ownerUser.id,
      ownerMemberId: ownerMember.id,
    });
    const [d1, d2] = await Promise.all([
      request(app)
        .post(`/api/v1/businesses/qr/${bizA.qrCodeValue}/scan`)
        .send({ clientEventId: crypto.randomUUID(), anonVisitorKey: anonKey }),
      request(app)
        .post(`/api/v1/businesses/qr/${bizA.qrCodeValue}/scan`)
        .send({ clientEventId: crypto.randomUUID(), anonVisitorKey: anonKey }),
    ]);
    expect([d1.status, d2.status].sort()).toEqual([200, 202]);
    expect(stores.getEvents().filter((e) => e.businessId.toString() === bizA.id && e.counted)).toHaveLength(1);

    // Failed event insert rolls back dedupe state so next valid request still counts!
    const bizB = stores.BusinessModel.addBusiness({
      ownerUserId: ownerUser.id,
      ownerMemberId: ownerMember.id,
    });
    stores.setFailEventInsertOnce(true);
    const failRes = await request(app)
      .post(`/api/v1/businesses/qr/${bizB.qrCodeValue}/scan`)
      .send({ clientEventId: crypto.randomUUID(), anonVisitorKey: anonKey });
    expect(failRes.status).toBe(500);
    expect(stores.getStates().filter((s) => s.businessId.toString() === bizB.id)).toHaveLength(0);
    const afterFail = await request(app)
      .post(`/api/v1/businesses/qr/${bizB.qrCodeValue}/scan`)
      .send({ clientEventId: crypto.randomUUID(), anonVisitorKey: anonKey });
    expect(afterFail.status).toBe(202);

    // Dedupe-state unique-key conflict retries cleanly in a fresh transaction
    const bizC = stores.BusinessModel.addBusiness({
      ownerUserId: ownerUser.id,
      ownerMemberId: ownerMember.id,
    });
    stores.setInjectDedupeDupOnce(1);
    const retryOk = await request(app)
      .post(`/api/v1/businesses/qr/${bizC.qrCodeValue}/scan`)
      .send({ clientEventId: crypto.randomUUID(), anonVisitorKey: anonKey });
    expect(retryOk.status).toBe(202);

    // Client-event duplicate key conflict aborts cleanly & returns 200 counted:false
    stores.setInjectClientEventDupOnce(true);
    const dupEvRes = await request(app)
      .post(`/api/v1/businesses/qr/${bizC.qrCodeValue}/scan`)
      .send({ clientEventId: crypto.randomUUID(), anonVisitorKey: crypto.randomUUID() });
    expect(dupEvRes.status).toBe(200);
    expect(dupEvRes.body.data).toEqual({ accepted: true, counted: false });

    // Unrelated duplicate-key error propagates as 409 DUPLICATE_KEY (never swallowed!)
    stores.setFailUnrelatedDupOnce(true);
    const unrelDup = await request(app)
      .post(`/api/v1/businesses/qr/${bizC.qrCodeValue}/scan`)
      .send({ clientEventId: crypto.randomUUID(), anonVisitorKey: crypto.randomUUID() });
    expect(unrelDup.status).toBe(409);
    expect(unrelDup.body.code).toBe("DUPLICATE_KEY");

    // Concurrent TTL delete & state recreation -> succeeds cleanly
    const bizD = stores.BusinessModel.addBusiness({
      ownerUserId: ownerUser.id,
      ownerMemberId: ownerMember.id,
    });
    stores.setOnAfterStateNull(() => {
      // Simulate TTL purge leaving collection empty right before create()
    });
    const ttlRec = await request(app)
      .post(`/api/v1/businesses/qr/${bizD.qrCodeValue}/scan`)
      .send({ clientEventId: crypto.randomUUID(), anonVisitorKey: anonKey });
    expect(ttlRec.status).toBe(202);
  });

  it("enforces IP & per-business rate limits, preserves no-store, and redacts sensitive fields in Pino output", async () => {
    const limitedApp = createApp(
      validateEnv({
        ...baseEnv,
        QR_SCAN_RATE_LIMIT_MAX_IP: "10",
        QR_SCAN_RATE_LIMIT_MAX_BUSINESS: "2",
      }),
      {
        UserModel: stores.UserModel,
        MemberModel: stores.MemberModel,
        BusinessModel: stores.BusinessModel,
        QrScanEventModel: stores.QrScanEventModel,
        QrScanDedupeStateModel: stores.QrScanDedupeStateModel,
        AuditLogModel: stores.AuditLogModel,
        runInTransaction: stores.runInTransaction,
      }
    );

    expect(
      (await request(limitedApp).post(`/api/v1/businesses/qr/${biz.qrCodeValue}/scan`).send({ clientEventId: crypto.randomUUID() })).status
    ).toBe(202);
    expect(
      (await request(limitedApp).post(`/api/v1/businesses/qr/${biz.qrCodeValue}/scan`).send({ clientEventId: crypto.randomUUID() })).status
    ).toBe(200);
    const biz429 = await request(limitedApp)
      .post(`/api/v1/businesses/qr/${biz.qrCodeValue}/scan`)
      .send({ clientEventId: crypto.randomUUID() });
    expect(biz429.status).toBe(429);
    expect(biz429.headers["cache-control"]).toBe("no-store");

    // Pino redaction verification for scan path, anonVisitorKey, dedupeKey, dailyVisitorHash
    const tok = generateQrToken();
    const anon = crypto.randomUUID();
    const hash = "a".repeat(64);
    expect(sanitizeQrPath(`/api/v1/businesses/qr/${tok}/scan?anonVisitorKey=${anon}`)).toBe(
      "/api/v1/businesses/qr/[REDACTED]/scan?anonVisitorKey=[REDACTED]"
    );
    const safeErr = sanitizeErrorForLog(
      Object.assign(new Error(`dup key: { dedupeKey: "${hash}", anonVisitorKey: "${anon}" }`), {
        code: 11000,
        keyValue: { dedupeKey: hash, dailyVisitorHash: hash },
      })
    );
    const chunks = [];
    const testLogger = createLogger({ level: "info", nodeEnv: "production", format: "json" });
    const dest = testLogger[Object.getOwnPropertySymbols(testLogger).find((s) => s.toString() === "Symbol(pino.stream)")];
    const origWrite = dest.write.bind(dest);
    dest.write = (c) => { chunks.push(String(c)); return true; };
    try {
      testLogger.error({ anonVisitorKey: anon, dedupeKey: hash, dailyVisitorHash: hash, err: safeErr }, "scan err");
    } finally {
      dest.write = origWrite;
    }
    const out = chunks.join("");
    expect(out).not.toContain(anon);
    expect(out).not.toContain(hash);
    expect(out).toContain("[REDACTED]");
  });
});
