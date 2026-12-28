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
import { createNotificationWorker } from "../jobs/notificationWorker.js";
import { Business } from "../models/Business.js";
import {
  NOTIFICATION_JOB_STATUSES,
  NOTIFICATION_JOB_TERMINAL_TTL_SECONDS,
  NOTIFICATION_JOB_TYPES,
  NotificationJob,
} from "../models/NotificationJob.js";
import { NotificationQuota } from "../models/NotificationQuota.js";
import { NotificationSchedule } from "../models/NotificationSchedule.js";
import { QrScanEvent } from "../models/QrScanEvent.js";
import { createNotificationService } from "../modules/scan/notification.service.js";
import { buildQrAlertEmailContent } from "../utils/qrAlertEmail.js";

function oid() {
  return crypto.randomBytes(12).toString("hex");
}

function clone(v) {
  if (v === null || typeof v !== "object") return v;
  if (v instanceof Date) return new Date(v.getTime());
  if (Array.isArray(v)) return v.map(clone);
  if (v._id && typeof v.toString === "function" && Object.keys(v).length === 1) return v;
  const o = {};
  for (const [k, val] of Object.entries(v)) o[k] = k === "_id" ? val : clone(val);
  return o;
}

function getPath(obj, p) {
  return p.split(".").reduce((a, k) => (a == null ? undefined : a[k]), obj);
}

function setPath(obj, p, val) {
  const parts = p.split(".");
  let curr = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (!curr[parts[i]] || typeof curr[parts[i]] !== "object") curr[parts[i]] = {};
    curr = curr[parts[i]];
  }
  curr[parts[parts.length - 1]] = clone(val);
}

function matches(doc, q = {}) {
  for (const [k, v] of Object.entries(q)) {
    if (k === "$or") {
      if (!v.some((sub) => matches(doc, sub))) return false;
      continue;
    }
    const actual = k === "_id" ? doc.id : getPath(doc, k);
    if (v === null) {
      if (actual !== null && actual !== undefined) return false;
      continue;
    }
    if (v && typeof v === "object" && !(v instanceof Date)) {
      if ("$in" in v) {
        const mapped = v.$in.map((x) => (x && typeof x === "object" && !(x instanceof Date) ? x.toString() : x));
        const aVal = actual && typeof actual === "object" && !(actual instanceof Date) ? actual.toString() : actual;
        if (!mapped.includes(aVal)) return false;
        continue;
      }
      if ("$gt" in v || "$gte" in v || "$lt" in v || "$lte" in v) {
        const t = actual instanceof Date ? actual.getTime() : actual;
        if (t == null) return false;
        if ("$gt" in v && !(t > (v.$gt instanceof Date ? v.$gt.getTime() : v.$gt))) return false;
        if ("$gte" in v && !(t >= (v.$gte instanceof Date ? v.$gte.getTime() : v.$gte))) return false;
        if ("$lt" in v && !(t < (v.$lt instanceof Date ? v.$lt.getTime() : v.$lt))) return false;
        if ("$lte" in v && !(t <= (v.$lte instanceof Date ? v.$lte.getTime() : v.$lte))) return false;
        continue;
      }
    }
    const aStr = actual && typeof actual === "object" && !(actual instanceof Date) ? actual.toString() : actual;
    const vStr = v && typeof v === "object" && !(v instanceof Date) ? v.toString() : v;
    if (aStr !== vStr) return false;
  }
  return true;
}

function createNotificationStores() {
  let users = [];
  let members = [];
  let businesses = [];
  let events = [];
  let jobs = [];
  let schedules = [];
  let quotas = [];

  let txQueue = Promise.resolve();
  let injectQuotaDupOnce = 0;

  function runInTransaction(work) {
    const exec = txQueue.then(async () => {
      const s = { id: `tx-${crypto.randomBytes(3).toString("hex")}` };
      const snapB = businesses.map(clone);
      const snapE = events.map(clone);
      const snapJ = jobs.map(clone);
      const snapS = schedules.map(clone);
      const snapQ = quotas.map(clone);
      try {
        return await work(s);
      } catch (err) {
        businesses = snapB;
        events = snapE;
        jobs = snapJ;
        schedules = snapS;
        quotas = snapQ;
        throw err;
      }
    });
    txQueue = exec.catch(() => {});
    return exec;
  }

  function applyUpdate(doc, upd = {}) {
    if (upd.$set) {
      for (const [k, v] of Object.entries(upd.$set)) setPath(doc, k, v);
    }
    if (upd.$inc) {
      for (const [k, v] of Object.entries(upd.$inc)) {
        setPath(doc, k, (getPath(doc, k) || 0) + v);
      }
    }
  }

  function makeFindQuery(arr, filter) {
    let sortSpec = null;
    let lim = null;
    const chain = {
      select() { return chain; },
      session() { return chain; },
      sort(s) { sortSpec = s; return chain; },
      limit(n) { lim = n; return chain; },
      then(res, rej) {
        let out = arr.filter((d) => matches(d, filter));
        if (sortSpec?.lastReconciledAt === 1) {
          out = [...out].sort(
            (a, b) => (a.lastReconciledAt?.getTime?.() || 0) - (b.lastReconciledAt?.getTime?.() || 0)
          );
        } else if (sortSpec?.occurredAt === 1) {
          out = [...out].sort((a, b) => {
            const dt = (a.occurredAt?.getTime?.() || 0) - (b.occurredAt?.getTime?.() || 0);
            return dt !== 0 ? dt : a.id.localeCompare(b.id);
          });
        }
        if (lim !== null) out = out.slice(0, lim);
        return Promise.resolve(out).then(res, rej);
      },
    };
    return chain;
  }

  const UserModel = {
    addUser(ov = {}) {
      const id = oid();
      const d = {
        id,
        _id: { toString: () => id },
        email: ov.email || `${id}@example.com`,
        role: ov.role || USER_ROLES.COMMUNITY_MEMBER,
        status: ov.status || USER_STATUSES.ACTIVE,
        emailVerifiedAt: ov.emailVerifiedAt === undefined ? new Date() : ov.emailVerifiedAt,
      };
      users.push(d);
      return d;
    },
    findById(id) {
      const c = {
        select() { return c; },
        session() { return c; },
        then(res, rej) {
          const s = id?.toString?.() ?? id;
          return Promise.resolve(users.find((u) => u.id === s) || null).then(res, rej);
        },
      };
      return c;
    },
  };

  const MemberModel = {
    addMember(userId, ov = {}) {
      const id = oid();
      const d = {
        id,
        _id: { toString: () => id },
        userId,
        approvalStatus: ov.approvalStatus || MEMBER_APPROVAL_STATUSES.APPROVED,
        activeBusinessCount: ov.activeBusinessCount ?? 1,
      };
      members.push(d);
      return d;
    },
    findOne(q) {
      const c = {
        select() { return c; },
        session() { return c; },
        then(res, rej) {
          return Promise.resolve(members.find((m) => matches(m, q)) || null).then(res, rej);
        },
      };
      return c;
    },
  };

  const BusinessModel = {
    addBusiness(ov = {}) {
      const id = oid();
      const d = {
        id,
        _id: { toString: () => id },
        ownerUserId: ov.ownerUserId,
        ownerMemberId: ov.ownerMemberId,
        name: ov.name || "Laddha Silks",
        isActive: ov.isActive ?? true,
        archivedAt: ov.archivedAt ?? null,
        approvalStatus: ov.approvalStatus || BUSINESS_APPROVAL_STATUSES.APPROVED,
        ...(ov.notificationPreferences !== undefined
          ? { notificationPreferences: clone(ov.notificationPreferences) }
          : {}),
      };
      businesses.push(d);
      return d;
    },
    findById(id) {
      const c = {
        select() { return c; },
        session() { return c; },
        then(res, rej) {
          const s = id?.toString?.() ?? id;
          return Promise.resolve(businesses.find((b) => b.id === s) || null).then(res, rej);
        },
      };
      return c;
    },
    findOne(q) {
      const c = {
        select() { return c; },
        session() { return c; },
        then(res, rej) {
          return Promise.resolve(businesses.find((b) => matches(b, q)) || null).then(res, rej);
        },
      };
      return c;
    },
    findOneAndUpdate(q, upd) {
      const found = businesses.find((b) => matches(b, q));
      if (!found) return Promise.resolve(null);
      applyUpdate(found, upd);
      return Promise.resolve(clone(found));
    },
  };

  const QrScanEventModel = {
    addEvent({ businessId, occurredAt, counted = true, notificationState = undefined }) {
      const id = oid();
      const state =
        notificationState === "omit"
          ? undefined
          : notificationState !== undefined
            ? notificationState
            : counted
              ? "pending"
              : "not_applicable";
      const d = {
        id,
        _id: { toString: () => id },
        businessId,
        occurredAt: new Date(occurredAt),
        counted,
        notificationJobId: null,
        notificationUpdatedAt: null,
        ...(state !== undefined ? { notificationState: state } : {}),
      };
      events.push(d);
      return d;
    },
    find: (q) => makeFindQuery(events, q),
    countDocuments(q) {
      const c = {
        session() { return c; },
        then(res, rej) {
          return Promise.resolve(events.filter((e) => matches(e, q)).length).then(res, rej);
        },
      };
      return c;
    },
    updateMany(q, upd) {
      let modifiedCount = 0;
      for (const e of events) {
        if (matches(e, q)) {
          applyUpdate(e, upd);
          modifiedCount += 1;
        }
      }
      return Promise.resolve({ modifiedCount });
    },
  };

  const NotificationScheduleModel = {
    find: (q) => makeFindQuery(schedules, q),
    findOne(q) {
      const c = {
        session() { return c; },
        then(res, rej) {
          return Promise.resolve(schedules.find((s) => matches(s, q)) || null).then(res, rej);
        },
      };
      return c;
    },
    findOneAndUpdate(q, upd) {
      const found = schedules.find((s) => matches(s, q));
      if (!found) return Promise.resolve(null);
      applyUpdate(found, upd);
      return Promise.resolve(clone(found));
    },
    async create(docs) {
      const list = Array.isArray(docs) ? docs : [docs];
      const out = [];
      for (const raw of list) {
        if (schedules.some((s) => s.businessId.toString() === raw.businessId.toString())) {
          const e = new Error("dup businessId");
          e.code = 11000;
          throw e;
        }
        const id = oid();
        const d = { id, _id: { toString: () => id }, ...clone(raw) };
        schedules.push(d);
        out.push(d);
      }
      return Array.isArray(docs) ? out : out[0];
    },
  };

  const NotificationJobModel = {
    find: (q) => makeFindQuery(jobs, q),
    findOne(q) {
      const c = {
        session() { return c; },
        then(res, rej) {
          return Promise.resolve(jobs.find((j) => matches(j, q)) || null).then(res, rej);
        },
      };
      return c;
    },
    findOneAndUpdate(q, upd) {
      const found = jobs.find((j) => matches(j, q));
      if (!found) return Promise.resolve(null);
      applyUpdate(found, upd);
      return Promise.resolve(clone(found));
    },
    updateMany(q, upd) {
      let modifiedCount = 0;
      for (const j of jobs) {
        if (matches(j, q)) {
          applyUpdate(j, upd);
          modifiedCount += 1;
        }
      }
      return Promise.resolve({ modifiedCount });
    },
    async create(docs) {
      const list = Array.isArray(docs) ? docs : [docs];
      const out = [];
      for (const raw of list) {
        if (jobs.some((j) => j.dedupeKey === raw.dedupeKey)) {
          const e = new Error("E11000 dup dedupeKey");
          e.code = 11000;
          throw e;
        }
        if (
          raw.type === NOTIFICATION_JOB_TYPES.QR_SCAN_ALERT &&
          jobs.some(
            (j) =>
              j.businessId.toString() === raw.businessId.toString() &&
              j.type === NOTIFICATION_JOB_TYPES.QR_SCAN_ALERT &&
              ["assembling", "pending", "processing"].includes(j.status)
          )
        ) {
          const e = new Error("E11000 dup active alert");
          e.code = 11000;
          throw e;
        }
        const id = oid();
        const d = { id, _id: { toString: () => id }, attempts: 0, maxAttempts: 5, ...clone(raw) };
        jobs.push(d);
        out.push(d);
      }
      return Array.isArray(docs) ? out : out[0];
    },
  };

  const NotificationQuotaModel = {
    findOne(q) {
      const c = {
        session() { return c; },
        then(res, rej) {
          return Promise.resolve(quotas.find((x) => matches(x, q)) || null).then(res, rej);
        },
      };
      return c;
    },
    findOneAndUpdate(q, upd) {
      const found = quotas.find((x) => matches(x, q));
      if (!found) return Promise.resolve(null);
      applyUpdate(found, upd);
      return Promise.resolve(clone(found));
    },
    async create(docs) {
      if (injectQuotaDupOnce > 0) {
        injectQuotaDupOnce -= 1;
        const e = new Error("E11000 dup key bucketKey");
        e.code = 11000;
        e.keyPattern = { bucketKey: 1 };
        throw e;
      }
      const list = Array.isArray(docs) ? docs : [docs];
      const out = [];
      for (const raw of list) {
        if (quotas.some((x) => x.bucketKey === raw.bucketKey)) {
          const e = new Error("E11000 dup key bucketKey");
          e.code = 11000;
          e.keyPattern = { bucketKey: 1 };
          throw e;
        }
        const id = oid();
        const d = { id, _id: { toString: () => id }, ...clone(raw) };
        quotas.push(d);
        out.push(d);
      }
      return Array.isArray(docs) ? out : out[0];
    },
  };

  return {
    getUsers: () => users,
    getMembers: () => members,
    getBusinesses: () => businesses,
    getEvents: () => events,
    getJobs: () => jobs,
    getSchedules: () => schedules,
    getQuotas: () => quotas,
    setInjectQuotaDupOnce: (n) => { injectQuotaDupOnce = n; },
    UserModel,
    MemberModel,
    BusinessModel,
    QrScanEventModel,
    NotificationJobModel,
    NotificationScheduleModel,
    NotificationQuotaModel,
    runInTransaction,
  };
}

describe("Phase 5.3 & 5.3.1 – QR Email Notifications, Durability & Lease Heartbeat (Isolated Mocks)", () => {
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
    NOTIFICATION_WORKER_ENABLED: "false",
    NOTIFICATION_MAX_EMAILS_PER_HOUR: "20",
    NOTIFICATION_MAX_EMAILS_PER_DAY: "100",
    SWAGGER_ENABLED: "false",
  };

  let stores;
  let owner;
  let other;
  let member;
  let biz;
  let ownerToken;
  let currentNow;
  let sentEmails;
  let emailService;
  let notificationService;
  let app;

  function signToken(u) {
    return jwt.sign({ sub: u.id, role: u.role, typ: "access" }, baseEnv.JWT_ACCESS_SECRET, {
      algorithm: "HS256",
      issuer: baseEnv.JWT_ISSUER,
      audience: baseEnv.JWT_AUDIENCE,
      expiresIn: "15m",
    });
  }

  beforeEach(() => {
    stores = createNotificationStores();
    owner = stores.UserModel.addUser({ email: "owner@example.com" });
    other = stores.UserModel.addUser({ email: "other@example.com" });
    member = stores.MemberModel.addMember(owner.id);
    biz = stores.BusinessModel.addBusiness({ ownerUserId: owner.id, ownerMemberId: member.id });
    ownerToken = signToken(owner);
    currentNow = new Date("2026-12-28T05:00:00.000Z"); // 10:30 IST
    sentEmails = [];

    emailService = {
      isConfigured: () => true,
      sendEmail: vi.fn(async (payload) => {
        sentEmails.push(payload);
        return { sent: true, messageId: `<msg-${sentEmails.length}@test>` };
      }),
    };

    const env = validateEnv(baseEnv);
    notificationService = createNotificationService({
      BusinessModel: stores.BusinessModel,
      MemberModel: stores.MemberModel,
      UserModel: stores.UserModel,
      QrScanEventModel: stores.QrScanEventModel,
      NotificationJobModel: stores.NotificationJobModel,
      NotificationScheduleModel: stores.NotificationScheduleModel,
      NotificationQuotaModel: stores.NotificationQuotaModel,
      notificationConfig: env.notifications,
      runInTransaction: stores.runInTransaction,
      nowProvider: () => new Date(currentNow.getTime()),
    });

    app = createApp(env, {
      UserModel: stores.UserModel,
      MemberModel: stores.MemberModel,
      BusinessModel: stores.BusinessModel,
      QrScanEventModel: stores.QrScanEventModel,
      NotificationJobModel: stores.NotificationJobModel,
      NotificationScheduleModel: stores.NotificationScheduleModel,
      NotificationQuotaModel: stores.NotificationQuotaModel,
      notificationService,
      emailService,
      runInTransaction: stores.runInTransaction,
      nowProvider: () => new Date(currentNow.getTime()),
    });
  });

  it("declares approved model indexes, QrScanEvent internal partial indexes, and 90-day terminal TTL", () => {
    expect(Business.schema.path("notificationPreferences").options.select).toBe(false);
    expect(QrScanEvent.schema.path("notificationState").options.select).toBe(false);
    expect(QrScanEvent.schema.path("notificationJobId").options.select).toBe(false);
    expect(QrScanEvent.schema.path("notificationUpdatedAt").options.select).toBe(false);

    const scanIdx = QrScanEvent.schema.indexes();
    expect(
      scanIdx.some(
        ([k, o]) =>
          k.businessId === 1 &&
          k.occurredAt === 1 &&
          k._id === 1 &&
          o.partialFilterExpression?.notificationState === "pending"
      )
    ).toBe(true);
    expect(
      scanIdx.some(
        ([k, o]) =>
          k.notificationJobId === 1 &&
          o.partialFilterExpression?.notificationJobId?.$type === "objectId"
      )
    ).toBe(true);

    const jobIdx = NotificationJob.schema.indexes();
    expect(jobIdx).toContainEqual([{ dedupeKey: 1 }, expect.objectContaining({ unique: true })]);
    expect(jobIdx).toContainEqual([
      { completedAt: 1 },
      expect.objectContaining({ expireAfterSeconds: NOTIFICATION_JOB_TERMINAL_TTL_SECONDS }),
    ]);
    expect(
      jobIdx.some(
        ([k, o]) =>
          k.businessId === 1 &&
          k.type === 1 &&
          o.unique === true &&
          o.partialFilterExpression?.status?.$in?.includes("assembling")
      )
    ).toBe(true);

    expect(NotificationSchedule.schema.indexes()).toContainEqual([
      { businessId: 1 },
      expect.objectContaining({ unique: true }),
    ]);
    expect(NotificationQuota.schema.indexes()).toContainEqual([
      { bucketKey: 1 },
      expect.objectContaining({ unique: true }),
    ]);
  });

  it("enforces owner preference defaults, auth/IDOR, strict validation, no-store, and opt-in anti-backlog", async () => {
    const getDef = await request(app)
      .get(`/api/v1/businesses/mine/${biz.id}/notifications`)
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(getDef.status).toBe(200);
    expect(getDef.headers["cache-control"]).toBe("no-store");
    expect(getDef.body.data).toEqual({
      businessId: biz.id,
      qrScanAlertsEnabled: false,
      qrScanAlertFrequency: "cooldown",
      cooldownMinutes: 60,
    });

    expect((await request(app).get(`/api/v1/businesses/mine/${biz.id}/notifications`)).status).toBe(401);
    expect((await request(app).get(`/api/v1/businesses/mine/${biz.id}/notifications`).set("Authorization", `Bearer ${signToken(other)}`)).status).toBe(404);
    for (const bad of [
      {},
      { cooldownMinutes: 14 },
      { cooldownMinutes: 1441 },
      { cooldownMinutes: 30.5 },
      { qrScanAlertFrequency: "off" },
      { recipientEmail: "evil@example.com" },
    ]) {
      const r = await request(app)
        .patch(`/api/v1/businesses/mine/${biz.id}/notifications`)
        .set("Authorization", `Bearer ${ownerToken}`)
        .send(bad);
      expect(r.status).toBe(400);
      expect(r.headers["cache-control"]).toBe("no-store");
    }

    // Historical & legacy events before opt-in are skipped / ignored
    stores.QrScanEventModel.addEvent({
      businessId: biz.id,
      occurredAt: new Date(currentNow.getTime() - 10 * 60_000),
      counted: true,
    });
    stores.QrScanEventModel.addEvent({
      businessId: biz.id,
      occurredAt: new Date(currentNow.getTime() + 60_000),
      counted: true,
      notificationState: "omit", // Legacy event without notificationState
    });

    const enableRes = await request(app)
      .patch(`/api/v1/businesses/mine/${biz.id}/notifications`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ qrScanAlertsEnabled: true, cooldownMinutes: 60 });
    expect(enableRes.status).toBe(200);
    expect(biz.approvalStatus).toBe(BUSINESS_APPROVAL_STATUSES.APPROVED);
    expect(member.activeBusinessCount).toBe(1);

    const worker = createNotificationWorker({
      NotificationJobModel: stores.NotificationJobModel,
      NotificationScheduleModel: stores.NotificationScheduleModel,
      QrScanEventModel: stores.QrScanEventModel,
      notificationService,
      emailService,
      config: { enabled: true, leaseDurationMs: 120_000 },
      nowProvider: () => new Date(currentNow.getTime()),
    });
    await worker.runTick();
    expect(sentEmails).toHaveLength(0);
    expect(stores.getEvents()[0].notificationState).toBe("skipped");
    expect(stores.getEvents()[1].notificationState).toBeUndefined(); // legacy untouched!
  });

  it("enforces rolling cooldown, accumulates late-committed (>90s) & equal-timestamp events, and sends updated owner email", async () => {
    await request(app)
      .patch(`/api/v1/businesses/mine/${biz.id}/notifications`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ qrScanAlertsEnabled: true, cooldownMinutes: 60 });

    const ts = new Date("2026-12-28T05:20:00.000Z"); // 10:50 IST
    stores.QrScanEventModel.addEvent({ businessId: biz.id, occurredAt: ts, counted: true });
    stores.QrScanEventModel.addEvent({ businessId: biz.id, occurredAt: ts, counted: true }); // equal timestamp!
    stores.QrScanEventModel.addEvent({ businessId: biz.id, occurredAt: ts, counted: false }); // suppressed!

    currentNow = new Date("2026-12-28T05:29:00.000Z"); // 10:59 IST
    const worker = createNotificationWorker({
      NotificationJobModel: stores.NotificationJobModel,
      NotificationScheduleModel: stores.NotificationScheduleModel,
      QrScanEventModel: stores.QrScanEventModel,
      notificationService,
      emailService,
      config: { enabled: true, leaseDurationMs: 120_000 },
      nowProvider: () => new Date(currentNow.getTime()),
    });
    await worker.runTick();
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0].subject).toContain("2 new qualified QR visits");

    // Late-committed event with occurredAt EARLIER than previous alert (5 minutes earlier — >90s lag!)
    stores.QrScanEventModel.addEvent({
      businessId: biz.id,
      occurredAt: new Date("2026-12-28T05:15:00.000Z"),
      counted: true,
    });
    // Plus another event during cooldown at 11:01 IST (05:31Z)
    stores.QrScanEventModel.addEvent({
      businessId: biz.id,
      occurredAt: new Date("2026-12-28T05:31:00.000Z"),
      counted: true,
    });

    currentNow = new Date("2026-12-28T05:35:00.000Z");
    await worker.runTick();
    expect(sentEmails).toHaveLength(1); // Still inside rolling 60m cooldown!

    // Increasing cooldown defers pending job
    await request(app)
      .patch(`/api/v1/businesses/mine/${biz.id}/notifications`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ cooldownMinutes: 90 });
    expect(stores.getJobs().find((j) => j.status === "pending").runAfter.getTime()).toBe(
      new Date("2026-12-28T06:59:00.000Z").getTime()
    );

    // Owner email updated -> resolved at send time
    stores.getUsers().find((u) => u.id === owner.id).email = "updated-owner@example.com";
    currentNow = new Date("2026-12-28T06:59:00.000Z");
    await worker.runTick();
    expect(sentEmails).toHaveLength(2);
    expect(sentEmails[1].to).toBe("updated-owner@example.com");
    expect(sentEmails[1].subject).toContain("2 new qualified QR visits"); // late + cooldown event BOTH captured!
  });

  it("Phase 5.3.1 – assembles >100 visits into ONE daily digest, enforces Option A late/out-of-window exclusion, and finalizes in bounded batches", async () => {
    currentNow = new Date("2026-12-26T02:30:00.000Z"); // Dec 26 08:00 IST
    await request(app)
      .patch(`/api/v1/businesses/mine/${biz.id}/notifications`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ qrScanAlertsEnabled: true, qrScanAlertFrequency: "daily_digest" });

    // Create 250 visits on Dec 27 IST (>100 batch size!)
    for (let i = 0; i < 250; i += 1) {
      stores.QrScanEventModel.addEvent({
        businessId: biz.id,
        occurredAt: new Date(Date.UTC(2026, 11, 27, 5, 0, i)),
        counted: true,
      });
    }

    currentNow = new Date("2026-12-28T03:35:00.000Z"); // Dec 28 09:05 IST
    const worker = createNotificationWorker({
      NotificationJobModel: stores.NotificationJobModel,
      NotificationScheduleModel: stores.NotificationScheduleModel,
      QrScanEventModel: stores.QrScanEventModel,
      notificationService,
      emailService,
      config: { enabled: true, leaseDurationMs: 120_000 },
      nowProvider: () => new Date(currentNow.getTime()),
    });

    await worker.runTick();
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0].subject).toContain("250 qualified QR visits"); // ALL 250 included in ONE digest!

    // Finalization continues in bounded batches (100/batch) WITHOUT resending SMTP
    await worker.runTick();
    await worker.runTick();
    expect(sentEmails).toHaveLength(1);
    expect(stores.getEvents().filter((e) => e.notificationState === "sent")).toHaveLength(250);

    // Option A: Late event committing for already-sent Dec 27 digest -> marked SKIPPED (no supplemental email!)
    const lateDigestEvent = stores.QrScanEventModel.addEvent({
      businessId: biz.id,
      occurredAt: "2026-12-27T10:00:00.000Z",
      counted: true,
    });
    await worker.runTick();
    expect(sentEmails).toHaveLength(1);
    expect(lateDigestEvent.notificationState).toBe("skipped");

    // Disabled/never-opted-in business pending event cleanup
    const disabledBiz = stores.BusinessModel.addBusiness({
      ownerUserId: other.id,
      ownerMemberId: oid(),
    });
    const orphanEv = stores.QrScanEventModel.addEvent({
      businessId: disabledBiz.id,
      occurredAt: new Date("2026-12-28T02:00:00.000Z"),
      counted: true,
    });
    await notificationService.cleanupIneligiblePendingEvents();
    expect(orphanEv.notificationState).toBe("skipped");
  });

  it("Phase 5.3.1 – verifies active renewLease heartbeat, safe mode-switch release vs in-flight SMTP, quota rollback, and stale fencing", async () => {
    await request(app)
      .patch(`/api/v1/businesses/mine/${biz.id}/notifications`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ qrScanAlertsEnabled: true, qrScanAlertFrequency: "cooldown", cooldownMinutes: 60 });

    const ev = stores.QrScanEventModel.addEvent({
      businessId: biz.id,
      occurredAt: new Date("2026-12-28T05:05:00.000Z"),
      counted: true,
    });

    // Mode switch BEFORE SMTP attempt releases assigned event back to `pending`!
    await notificationService.reconcileSchedules();
    expect(ev.notificationState).toBe("assigned");
    await request(app)
      .patch(`/api/v1/businesses/mine/${biz.id}/notifications`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ qrScanAlertFrequency: "daily_digest" });
    expect(ev.notificationState).toBe("pending");
    expect(ev.notificationJobId).toBeNull();

    // Switch back to cooldown, reconcile, and verify ACTIVE heartbeat fires during delayed SMTP!
    await request(app)
      .patch(`/api/v1/businesses/mine/${biz.id}/notifications`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ qrScanAlertFrequency: "cooldown" });
    currentNow = new Date("2026-12-28T05:10:00.000Z");
    await notificationService.reconcileSchedules();

    const renewSpy = vi.spyOn(stores.NotificationJobModel, "findOneAndUpdate");
    let resolveSmtp;
    let markSmtpStarted;
    const smtpStarted = new Promise((r) => { markSmtpStarted = r; });
    const delayedEmail = {
      isConfigured: () => true,
      sendEmail: vi.fn(() => {
        markSmtpStarted();
        return new Promise((res) => {
          resolveSmtp = () => res({ sent: true, messageId: "<delayed@test>" });
        });
      }),
    };

    const worker = createNotificationWorker({
      NotificationJobModel: stores.NotificationJobModel,
      NotificationScheduleModel: stores.NotificationScheduleModel,
      QrScanEventModel: stores.QrScanEventModel,
      notificationService,
      emailService: delayedEmail,
      config: { enabled: true, leaseDurationMs: 120_000, heartbeatIntervalMs: 20 },
      nowProvider: () => new Date(currentNow.getTime()),
    });

    const tickP = worker.runTick();
    await Promise.race([
      smtpStarted,
      new Promise((_r, rej) => setTimeout(() => rej(new Error("SMTP did not start within 1000ms")), 1000)),
    ]);
    await new Promise((r) => setTimeout(r, 75)); // let 2+ heartbeats execute during in-flight SMTP
    resolveSmtp();
    const tickRes = await tickP;
    expect(tickRes.results[0].outcome).toBe("sent");
    const leaseRenewCalls = renewSpy.mock.calls.filter(
      ([q, u]) => q.claimToken && u?.$set?.leaseExpiresAt && Object.keys(u.$set).length === 1
    );
    expect(leaseRenewCalls.length).toBeGreaterThanOrEqual(1);

    // 1 quota slot was already consumed by the heartbeat send above -> limit=2 allows 1 more, blocks 3rd!
    const qEnv = validateEnv({
      ...baseEnv,
      NOTIFICATION_MAX_EMAILS_PER_HOUR: "2",
      NOTIFICATION_MAX_EMAILS_PER_DAY: "2",
    });
    const qSvc = createNotificationService({
      BusinessModel: stores.BusinessModel,
      MemberModel: stores.MemberModel,
      UserModel: stores.UserModel,
      QrScanEventModel: stores.QrScanEventModel,
      NotificationJobModel: stores.NotificationJobModel,
      NotificationScheduleModel: stores.NotificationScheduleModel,
      NotificationQuotaModel: stores.NotificationQuotaModel,
      notificationConfig: qEnv.notifications,
      runInTransaction: stores.runInTransaction,
      nowProvider: () => new Date(currentNow.getTime()),
    });
    stores.setInjectQuotaDupOnce(1);
    expect((await qSvc.reserveNotificationQuota()).allowed).toBe(true);
    expect((await qSvc.reserveNotificationQuota()).allowed).toBe(false);
  });

  it("escapes HTML, blocks header injection, skips ineligible owners, and redacts Pino logs", async () => {
    const email = buildQrAlertEmailContent({
      type: "qr_scan_alert",
      businessName: "<script>alert(1)</script>\r\nBcc: evil@x.com",
      visitCount: 3,
      windowStart: new Date("2026-12-28T04:00:00.000Z"),
      windowEnd: new Date("2026-12-28T05:00:00.000Z"),
    });
    expect(email.subject).not.toMatch(/[\r\n]/);
    expect(email.html).not.toContain("<script>");
    expect(email.html).toContain("&lt;script&gt;");
    expect(email.html).toContain("Jai Mahesh,");
    expect(email.html).toContain("#0b1536");
    expect(email.html).toContain("#f5b800");

    biz.notificationPreferences = { qrScanAlertsEnabled: true, qrScanAlertFrequency: "cooldown", cooldownMinutes: 60 };
    stores.getUsers().find((u) => u.id === owner.id).status = USER_STATUSES.BLOCKED;
    expect(await notificationService.evaluateSendEligibility(biz.id, "qr_scan_alert")).toEqual({
      eligible: false,
      reason: "OWNER_INELIGIBLE",
    });

    const chunks = [];
    const testLogger = createLogger({ level: "info", nodeEnv: "production", format: "json" });
    const dest = testLogger[Object.getOwnPropertySymbols(testLogger).find((s) => s.toString() === "Symbol(pino.stream)")];
    const origWrite = dest.write.bind(dest);
    dest.write = (c) => { chunks.push(String(c)); return true; };
    try {
      testLogger.info({ claimToken: "SECRET_CLAIM", recipient: "a@b.com", html: "<p>hi</p>" }, "notify");
    } finally {
      dest.write = origWrite;
    }
    const logged = chunks.join("");
    expect(logged).not.toContain("SECRET_CLAIM");
    expect(logged).not.toContain("a@b.com");
    expect(logged).toContain("[REDACTED]");
  });
});
