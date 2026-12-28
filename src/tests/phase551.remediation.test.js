import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { describe, expect, it, vi } from "vitest";
import request from "supertest";
import { createApp } from "../app.js";
import { buildCorsOptions } from "../config/cors.js";
import { validateEnv } from "../config/env.js";
import {
  BUSINESS_APPROVAL_STATUSES,
  MEMBER_APPROVAL_STATUSES,
  OTP_SESSION_STATUSES,
  USER_ROLES,
  USER_STATUSES,
} from "../constants/domain.js";
import { createNotificationWorker } from "../jobs/notificationWorker.js";
import { Member } from "../models/Member.js";
import {
  NOTIFICATION_JOB_STATUSES,
  NOTIFICATION_JOB_TERMINAL_TTL_SECONDS,
  NOTIFICATION_JOB_TYPES,
  NotificationJob,
} from "../models/NotificationJob.js";
import { OtpSession } from "../models/OtpSession.js";
import { createAnalyticsService } from "../modules/scan/analytics.service.js";
import { createNotificationService } from "../modules/scan/notification.service.js";
import { createEmailService } from "../services/email.service.js";

function oid() {
  return crypto.randomBytes(12).toString("hex");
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
  curr[parts[parts.length - 1]] = val;
}

function toCmp(v) {
  if (v && typeof v === "object" && !(v instanceof Date)) {
    return typeof v.toString === "function" ? v.toString() : v;
  }
  return v;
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
    if (
      v &&
      typeof v === "object" &&
      !(v instanceof Date) &&
      ("$in" in v || "$gt" in v || "$gte" in v || "$lt" in v || "$lte" in v || "$ne" in v)
    ) {
      if ("$in" in v && !v.$in.map(toCmp).includes(toCmp(actual))) return false;
      if ("$ne" in v && toCmp(actual) === toCmp(v.$ne)) return false;
      const t = actual instanceof Date ? actual.getTime() : actual;
      if ("$gt" in v && (t == null || !(t > (v.$gt instanceof Date ? v.$gt.getTime() : v.$gt)))) return false;
      if ("$gte" in v && (t == null || !(t >= (v.$gte instanceof Date ? v.$gte.getTime() : v.$gte)))) return false;
      if ("$lt" in v && (t == null || !(t < (v.$lt instanceof Date ? v.$lt.getTime() : v.$lt)))) return false;
      if ("$lte" in v && (t == null || !(t <= (v.$lte instanceof Date ? v.$lte.getTime() : v.$lte)))) return false;
      continue;
    }
    if (toCmp(actual) !== toCmp(v)) return false;
  }
  return true;
}

function applyUpd(doc, upd = {}) {
  if (upd.$set) {
    for (const [k, v] of Object.entries(upd.$set)) setPath(doc, k, v);
  }
  if (upd.$inc) {
    for (const [k, v] of Object.entries(upd.$inc)) setPath(doc, k, (getPath(doc, k) || 0) + v);
  }
}

function makeQuery(arr, filter) {
  let sortSpec = null;
  let lim = null;
  const q = {
    select() { return q; },
    session() { return q; },
    sort(s) { sortSpec = s; return q; },
    limit(n) { lim = n; return q; },
    then(res, rej) {
      let out = arr.filter((d) => matches(d, filter));
      if (sortSpec) {
        const entries = Object.entries(sortSpec);
        out = [...out].sort((a, b) => {
          for (const [k, dir] of entries) {
            const av = k === "_id" ? a.id : a[k];
            const bv = k === "_id" ? b.id : b[k];
            const cmp =
              av instanceof Date && bv instanceof Date
                ? av.getTime() - bv.getTime()
                : String(av ?? "").localeCompare(String(bv ?? ""));
            if (cmp !== 0) return cmp * dir;
          }
          return 0;
        });
      }
      if (lim !== null) out = out.slice(0, lim);
      return Promise.resolve(out).then(res, rej);
    },
  };
  return q;
}

const VALID_PROD = {
  NODE_ENV: "production",
  MONGODB_URI: "mongodb+srv://u:p@cluster.example.net/mconnect",
  CORS_ORIGINS: "https://app.example.com",
  CORS_CREDENTIALS: "true",
  JWT_ACCESS_SECRET: "a".repeat(40),
  JWT_REFRESH_SECRET: "b".repeat(40),
  OTP_HASH_SECRET: "o".repeat(40),
  QR_PUBLIC_BASE_URL: "https://app.example.com",
  QR_SCAN_HMAC_SECRET: "s".repeat(40),
  SMTP_HOST: "smtp.gmail.com",
  SMTP_PORT: "587",
  SMTP_SECURE: "false",
  SMTP_USER: "sender@example.com",
  SMTP_PASS: "placeholder-pass",
  SMTP_FROM_EMAIL: "sender@example.com",
  COOKIE_SECURE: "true",
};

describe("Phase 5.5.1 — Targeted Security & Reliability Remediation", () => {
  it("F11 & F2 & F10: declares required partial indexes on NotificationJob and OtpSession schemas", () => {
    const jobIdx = NotificationJob.schema.indexes();
    const ttlIdx = jobIdx.find(([spec]) => spec.completedAt === 1);
    expect(ttlIdx).toBeTruthy();
    expect(ttlIdx[1]).toMatchObject({
      expireAfterSeconds: NOTIFICATION_JOB_TERMINAL_TTL_SECONDS,
      partialFilterExpression: { eventsFinalized: true },
    });

    const digestUniqueIdx = jobIdx.find(
      ([spec, opts]) =>
        spec.businessId === 1 &&
        spec.type === 1 &&
        spec.coveredDate === 1 &&
        opts?.unique === true
    );
    expect(digestUniqueIdx).toBeTruthy();
    expect(digestUniqueIdx[1].partialFilterExpression.type).toBe(
      NOTIFICATION_JOB_TYPES.QR_DAILY_DIGEST
    );
    expect(digestUniqueIdx[1].partialFilterExpression.status.$in).not.toContain(
      NOTIFICATION_JOB_STATUSES.SKIPPED
    );

    const otpIdx = OtpSession.schema.indexes();
    const reserveIdx = otpIdx.find(
      ([spec, opts]) =>
        spec.email === 1 &&
        opts?.unique === true &&
        opts?.partialFilterExpression?.status === OTP_SESSION_STATUSES.RESERVING
    );
    expect(reserveIdx).toBeTruthy();
  });

  it("F2: daily_digest -> cooldown -> daily_digest round-trip reschedules released events without permanent wedge", async () => {
    let now = new Date("2026-12-28T04:00:00.000Z"); // 2026-12-28 09:30 IST
    const ownerId = oid();
    const memberId = oid();
    const bizId = oid();
    const businesses = [
      {
        id: bizId,
        _id: { toString: () => bizId },
        ownerUserId: ownerId,
        ownerMemberId: memberId,
        name: "Digest Biz",
        approvalStatus: BUSINESS_APPROVAL_STATUSES.APPROVED,
        isActive: true,
        archivedAt: null,
        notificationPreferences: {
          qrScanAlertsEnabled: true,
          qrScanAlertFrequency: "daily_digest",
          cooldownMinutes: 60,
        },
      },
    ];
    const schedules = [
      {
        id: oid(),
        _id: { toString: () => schedules[0].id },
        businessId: bizId,
        alertsEnabledAt: new Date("2026-12-26T00:00:00.000Z"),
        lastAlertSentAt: null,
        lastCoveredUntil: new Date("2026-12-26T00:00:00.000Z"),
        completedDigestDates: [],
        failedDigestDates: [],
        preferenceRevision: 1,
        lastReconciledAt: new Date(0),
      },
    ];
    const events = [
      {
        id: oid(),
        _id: { toString: () => events[0].id },
        businessId: bizId,
        counted: true,
        occurredAt: new Date("2026-12-27T05:00:00.000Z"), // 2026-12-27 IST
        notificationState: "pending",
        notificationJobId: null,
      },
    ];
    const jobs = [];

    const service = createNotificationService({
      BusinessModel: {
        findById: (id) => Promise.resolve(businesses.find((b) => b.id === id.toString()) || null),
        findOne: (q) => Promise.resolve(businesses.find((b) => matches(b, q)) || null),
        findOneAndUpdate: (q, u) => {
          const b = businesses.find((x) => matches(x, q));
          if (!b) return Promise.resolve(null);
          applyUpd(b, u);
          return Promise.resolve(b);
        },
      },
      NotificationScheduleModel: {
        find: (q) => makeQuery(schedules, q),
        findOne: (q) => Promise.resolve(schedules.find((s) => matches(s, q)) || null),
        findOneAndUpdate: (q, u) => {
          const s = schedules.find((x) => matches(x, q));
          if (!s) return Promise.resolve(null);
          applyUpd(s, u);
          return Promise.resolve(s);
        },
      },
      QrScanEventModel: {
        find: (q) => makeQuery(events, q),
        countDocuments: (q) => Promise.resolve(events.filter((e) => matches(e, q)).length),
        updateMany: (q, u) => {
          let modifiedCount = 0;
          for (const e of events) {
            if (!matches(e, q)) continue;
            applyUpd(e, u);
            modifiedCount += 1;
          }
          return Promise.resolve({ modifiedCount });
        },
      },
      NotificationJobModel: {
        find: (q) => makeQuery(jobs, q),
        findOne: (q) => Promise.resolve(jobs.find((j) => matches(j, q)) || null),
        create: (docs) => {
          const created = docs.map((d) => {
            const id = oid();
            const doc = { ...d, id, _id: { toString: () => id }, createdAt: new Date(now.getTime()) };
            jobs.push(doc);
            return doc;
          });
          return Promise.resolve(created);
        },
        findOneAndUpdate: (q, u) => {
          const j = jobs.find((x) => matches(x, q));
          if (!j) return Promise.resolve(null);
          applyUpd(j, u);
          return Promise.resolve(j);
        },
        updateMany: () => Promise.resolve({ modifiedCount: 0 }),
      },
      runInTransaction: (work) => work({}),
      nowProvider: () => new Date(now.getTime()),
    });

    // 1. Schedule daily digest (rev 1)
    await service.reconcileSchedules();
    expect(jobs).toHaveLength(1);
    expect(jobs[0].status).toBe(NOTIFICATION_JOB_STATUSES.PENDING);
    expect(events[0].notificationState).toBe("assigned");

    // 2. Switch daily_digest -> cooldown (releases events, skips job with FREQUENCY_CHANGED)
    await service.updateBusinessNotifications(ownerId, bizId, {
      qrScanAlertFrequency: "cooldown",
    });
    expect(jobs[0].status).toBe(NOTIFICATION_JOB_STATUSES.SKIPPED);
    expect(jobs[0].lastErrorCode).toBe("FREQUENCY_CHANGED");
    expect(events[0].notificationState).toBe("pending");

    // 3. Switch back cooldown -> daily_digest (rev 3)
    await service.updateBusinessNotifications(ownerId, bizId, {
      qrScanAlertFrequency: "daily_digest",
    });
    await service.reconcileSchedules();

    expect(jobs).toHaveLength(2);
    expect(jobs[1].status).toBe(NOTIFICATION_JOB_STATUSES.PENDING);
    expect(jobs[1].coveredDate).toBe("2026-12-27");
    expect(jobs[1].dedupeKey).not.toBe(jobs[0].dedupeKey);
    expect(events[0].notificationState).toBe("assigned");

    // 4. Option A preserved: if job is marked `sent`, a new late event for 2026-12-27 is skipped
    jobs[1].status = NOTIFICATION_JOB_STATUSES.SENT;
    const lateId = oid();
    events.push({
      id: lateId,
      _id: { toString: () => lateId },
      businessId: bizId,
      counted: true,
      occurredAt: new Date("2026-12-27T06:00:00.000Z"),
      notificationState: "pending",
      notificationJobId: null,
    });
    await service.reconcileSchedules();
    expect(jobs).toHaveLength(2);
    expect(events[1].notificationState).toBe("skipped");
  });

  it("F3: freezes and flips cooldown job to pending once maxCooldownEventsPerJob is hit under continuous arrivals", async () => {
    const now = new Date("2026-12-28T05:00:00.000Z");
    const bizId = oid();
    const businesses = [
      {
        id: bizId,
        _id: { toString: () => bizId },
        ownerUserId: oid(),
        ownerMemberId: oid(),
        approvalStatus: BUSINESS_APPROVAL_STATUSES.APPROVED,
        isActive: true,
        archivedAt: null,
        notificationPreferences: {
          qrScanAlertsEnabled: true,
          qrScanAlertFrequency: "cooldown",
          cooldownMinutes: 60,
        },
      },
    ];
    const schedules = [
      {
        id: oid(),
        _id: { toString: () => schedules[0].id },
        businessId: bizId,
        alertsEnabledAt: new Date("2026-12-28T00:00:00.000Z"),
        lastAlertSentAt: null,
        lastCoveredUntil: new Date("2026-12-28T00:00:00.000Z"),
        preferenceRevision: 1,
        lastReconciledAt: new Date(0),
      },
    ];
    // Create 15 pending events with eventBatchSize=5 and maxCooldownEventsPerJob=10
    const events = Array.from({ length: 15 }, (_, idx) => {
      const id = oid();
      return {
        id,
        _id: { toString: () => id },
        businessId: bizId,
        counted: true,
        occurredAt: new Date(now.getTime() - (20 - idx) * 1000),
        notificationState: "pending",
        notificationJobId: null,
      };
    });
    const jobs = [];

    const service = createNotificationService({
      BusinessModel: {
        findById: (id) => Promise.resolve(businesses.find((b) => b.id === id.toString()) || null),
      },
      NotificationScheduleModel: {
        find: (q) => makeQuery(schedules, q),
        findOneAndUpdate: (q, u) => {
          const s = schedules.find((x) => matches(x, q));
          if (!s) return Promise.resolve(null);
          applyUpd(s, u);
          return Promise.resolve(s);
        },
      },
      QrScanEventModel: {
        find: (q) => makeQuery(events, q),
        updateMany: (q, u) => {
          let modifiedCount = 0;
          for (const e of events) {
            if (!matches(e, q)) continue;
            applyUpd(e, u);
            modifiedCount += 1;
          }
          return Promise.resolve({ modifiedCount });
        },
      },
      NotificationJobModel: {
        findOne: (q) => Promise.resolve(jobs.find((j) => matches(j, q)) || null),
        create: (docs) => {
          const created = docs.map((d) => {
            const id = oid();
            const doc = { ...d, id, _id: { toString: () => id }, createdAt: new Date(now.getTime()) };
            jobs.push(doc);
            return doc;
          });
          return Promise.resolve(created);
        },
        findOneAndUpdate: (q, u) => {
          const j = jobs.find((x) => matches(x, q));
          if (!j) return Promise.resolve(null);
          applyUpd(j, u);
          return Promise.resolve(j);
        },
      },
      notificationConfig: {
        eventBatchSize: 5,
        maxCooldownEventsPerJob: 10,
        maxCooldownAssemblyAgeMs: 60_000,
      },
      runInTransaction: (work) => work({}),
      nowProvider: () => new Date(now.getTime()),
    });

    await service.reconcileSchedules();
    expect(jobs).toHaveLength(1);
    expect(jobs[0].status).toBe(NOTIFICATION_JOB_STATUSES.PENDING);
    expect(jobs[0].assignedCount).toBe(10);
    expect(jobs[0].scanCountSnapshot).toBe(10);
    // Overflow 5 visits remain pending (never discarded!)
    expect(events.filter((e) => e.notificationState === "pending")).toHaveLength(5);
    expect(events.filter((e) => e.notificationState === "assigned")).toHaveLength(10);
  });

  it("F4 & F13: emailService preserves numeric SMTP responseCode (550 dead / 451 retry) and rejects CR/LF header injection", async () => {
    const smtpCfg = {
      host: "smtp.gmail.com",
      port: 587,
      secure: false,
      user: "sender@example.com",
      pass: "secret-pass",
      fromEmail: "sender@example.com",
      isConfigured: true,
    };

    // F13: Header injection rejected without rewriting recipient; body newlines preserved
    const safeTransport = { sendMail: vi.fn().mockResolvedValue({ messageId: "m1" }) };
    const safeEmail = createEmailService(smtpCfg, () => safeTransport);
    await expect(
      safeEmail.sendEmail({ to: "a@example.com\r\nBcc: evil@example.com", subject: "Hi", text: "Line1\nLine2" })
    ).rejects.toMatchObject({ statusCode: 400, code: "INVALID_EMAIL_PAYLOAD" });
    await expect(
      safeEmail.sendEmail({ to: "a@example.com", subject: "Hi\nInjected", text: "Line1\nLine2" })
    ).rejects.toMatchObject({ statusCode: 400, code: "INVALID_EMAIL_PAYLOAD" });
    await safeEmail.sendEmail({ to: "a@example.com", subject: "Valid", text: "Line1\nLine2" });
    expect(safeTransport.sendMail).toHaveBeenCalledTimes(1);

    // F4: Permanent 550 goes straight to dead via real createEmailService
    const permEmail = createEmailService(smtpCfg, () => ({
      sendMail: vi.fn().mockRejectedValue(
        Object.assign(new Error("550 User unknown private@example.com"), {
          code: "EENVELOPE",
          responseCode: 550,
        })
      ),
    }));
    const markDead = vi.fn().mockResolvedValue({});
    const permWorker = createNotificationWorker({
      NotificationJobModel: { findOneAndUpdate: vi.fn().mockResolvedValue({}) },
      NotificationScheduleModel: { findOne: vi.fn().mockResolvedValue(null) },
      notificationService: {
        evaluateSendEligibility: vi.fn().mockResolvedValue({
          eligible: true,
          businessName: "Test Biz",
          recipientEmail: "private@example.com",
          preferences: { cooldownMinutes: 60 },
        }),
        reserveNotificationQuota: vi.fn().mockResolvedValue({ allowed: true }),
        markJobDeadAndRecordFailure: markDead,
      },
      emailService: permEmail,
      config: { enabled: false },
    });
    const permRes = await permWorker.processSingleClaim({
      job: {
        _id: oid(),
        type: NOTIFICATION_JOB_TYPES.QR_SCAN_ALERT,
        businessId: oid(),
        attempts: 1,
        maxAttempts: 5,
        assignedCount: 1,
        scanCountSnapshot: 1,
        windowStart: new Date(),
        windowEnd: new Date(),
      },
      claimToken: "ct-1",
    });
    expect(permRes.outcome).toBe("dead");
    expect(markDead).toHaveBeenCalledTimes(1);

    // F4: Transient 451 schedules retry (NOT dead)
    const tempEmail = createEmailService(smtpCfg, () => ({
      sendMail: vi.fn().mockRejectedValue(
        Object.assign(new Error("451 Temporary failure"), { responseCode: 451 })
      ),
    }));
    const retryUpdate = vi.fn().mockResolvedValue({});
    const tempWorker = createNotificationWorker({
      NotificationJobModel: { findOneAndUpdate: retryUpdate },
      NotificationScheduleModel: { findOne: vi.fn().mockResolvedValue(null) },
      notificationService: {
        evaluateSendEligibility: vi.fn().mockResolvedValue({
          eligible: true,
          businessName: "Test Biz",
          recipientEmail: "private@example.com",
          preferences: { cooldownMinutes: 60 },
        }),
        reserveNotificationQuota: vi.fn().mockResolvedValue({ allowed: true }),
        markJobDeadAndRecordFailure: vi.fn(),
      },
      emailService: tempEmail,
      config: { enabled: false },
    });
    const tempRes = await tempWorker.processSingleClaim({
      job: {
        _id: oid(),
        type: NOTIFICATION_JOB_TYPES.QR_SCAN_ALERT,
        businessId: oid(),
        attempts: 1,
        maxAttempts: 5,
        assignedCount: 1,
        scanCountSnapshot: 1,
        windowStart: new Date(),
        windowEnd: new Date(),
      },
      claimToken: "ct-2",
    });
    expect(tempRes.outcome).toBe("retry");
  });

  it("F5 & F6: rejects quota reservation on stale lease and claims jobs with deterministic sort { runAfter: 1, _id: 1 }", async () => {
    const quotaCreate = vi.fn();
    const svc = createNotificationService({
      NotificationJobModel: {
        findOneAndUpdate: vi.fn().mockResolvedValue(null), // lease lost / expired
      },
      NotificationQuotaModel: {
        findOneAndUpdate: vi.fn(),
        findOne: vi.fn(),
        create: quotaCreate,
      },
      runInTransaction: (work) => work({}),
    });
    const qRes = await svc.reserveNotificationQuota({ jobId: oid(), claimToken: "stale-token" });
    expect(qRes).toMatchObject({ allowed: false, staleClaim: true });
    expect(quotaCreate).not.toHaveBeenCalled();

    const findOneAndUpdate = vi.fn().mockResolvedValue(null);
    const worker = createNotificationWorker({
      NotificationJobModel: { findOneAndUpdate },
      notificationService: {},
      emailService: {},
    });
    await worker.claimNextJob();
    expect(findOneAndUpdate).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(Object),
      expect.objectContaining({ sort: { runAfter: 1, _id: 1 } })
    );
  });

  it("F7: fair business-cursor cleanup skips disabled businesses even when healthy business owns first 100 pending events", async () => {
    const healthyBizId = "000000000000000000000001";
    const disabledBizId = "000000000000000000000002";
    const now = new Date("2026-12-28T05:00:00.000Z");
    const businesses = [
      {
        id: healthyBizId,
        approvalStatus: BUSINESS_APPROVAL_STATUSES.APPROVED,
        isActive: true,
        archivedAt: null,
        notificationPreferences: { qrScanAlertsEnabled: true },
      },
      {
        id: disabledBizId,
        approvalStatus: BUSINESS_APPROVAL_STATUSES.APPROVED,
        isActive: true,
        archivedAt: null,
        notificationPreferences: { qrScanAlertsEnabled: false },
      },
    ];
    const events = [
      ...Array.from({ length: 105 }, () => {
        const id = oid();
        return {
          id,
          _id: { toString: () => id },
          businessId: healthyBizId,
          occurredAt: now,
          notificationState: "pending",
        };
      }),
      ...Array.from({ length: 3 }, () => {
        const id = oid();
        return {
          id,
          _id: { toString: () => id },
          businessId: disabledBizId,
          occurredAt: now,
          notificationState: "pending",
        };
      }),
    ];

    const service = createNotificationService({
      BusinessModel: {
        findById: (id) => Promise.resolve(businesses.find((b) => b.id === id.toString()) || null),
      },
      QrScanEventModel: {
        find: (q) => makeQuery(events, q),
        aggregate: vi.fn(async (pipeline) => {
          const match = pipeline[0].$match;
          const pendingBiz = [...new Set(events.filter((e) => matches(e, match)).map((e) => e.businessId))].sort();
          return pendingBiz.map((id) => ({ _id: id }));
        }),
        updateMany: (q, u) => {
          let modifiedCount = 0;
          for (const e of events) {
            if (!matches(e, q)) continue;
            applyUpd(e, u);
            modifiedCount += 1;
          }
          return Promise.resolve({ modifiedCount });
        },
      },
      nowProvider: () => now,
    });

    const out = await service.cleanupIneligiblePendingEvents();
    expect(out.skippedCount).toBe(3);
    expect(events.filter((e) => e.businessId === healthyBizId && e.notificationState === "pending")).toHaveLength(105);
    expect(events.filter((e) => e.businessId === disabledBizId && e.notificationState === "skipped")).toHaveLength(3);
  });

  it("F8: owner analytics starts dailyTrend at effectiveFrom and divides averages by retainedDayCount", async () => {
    const ownerId = oid();
    const bizId = oid();
    const fixedNow = new Date("2026-12-28T19:00:00.000Z"); // 2026-12-29 00:30 IST
    const analytics = createAnalyticsService({
      BusinessModel: {
        findOne: () => ({ select: () => Promise.resolve({ _id: bizId }) }),
      },
      QrScanEventModel: {
        aggregate: vi.fn().mockResolvedValue([
          {
            dailyVisits: [{ _id: "2025-12-30", qualifiedVisits: 6 }],
            dailyUniques: [{ _id: "2025-12-30", approximateUniqueVisitors: 4 }],
            sources: [{ _id: "mobile_app", count: 6 }],
          },
        ]),
        countDocuments: vi.fn().mockResolvedValue(0),
      },
      nowProvider: () => fixedNow,
    });

    const res = await analytics.getBusinessAnalytics(ownerId, bizId, {
      from: "2025-12-25",
      to: "2026-01-01",
    });
    expect(res.retention.partiallyRetained).toBe(true);
    expect(res.retention.effectiveFrom).toBe("2025-12-29");
    expect(res.retention.retainedDayCount).toBe(4); // Dec 29, 30, 31, Jan 1
    expect(res.dailyTrend).toHaveLength(4);
    expect(res.dailyTrend[0].date).toBe("2025-12-29");
    expect(res.summary.averageDailyQualifiedVisits).toBe(1.5); // 6 / 4
    expect(res.summary.averageDailyApproximateUniqueVisitors).toBe(1); // 4 / 4
  });

  it("F9 & F13: validates CORS wildcard rejection, dedicated OTP_HASH_SECRET in prod, and Member URL credential rejection", () => {
    expect(() => validateEnv({ ...VALID_PROD, CORS_ORIGINS: "*", CORS_CREDENTIALS: "true" })).toThrow(/CORS_ORIGINS/);
    expect(() => validateEnv({ ...VALID_PROD, OTP_HASH_SECRET: "" })).toThrow(/OTP_HASH_SECRET/);
    expect(() =>
      validateEnv({ ...VALID_PROD, OTP_HASH_SECRET: VALID_PROD.JWT_REFRESH_SECRET })
    ).toThrow(/must differ/);

    const corsOpts = buildCorsOptions({ origins: ["*"], credentials: true });
    let corsErr = null;
    corsOpts.origin("https://evil.example.com", (err) => { corsErr = err; });
    expect(corsErr?.code).toBe("CORS_ORIGIN_DENIED");

    // Member URL validator rejects embedded credentials
    const member = new Member({
      userId: oid(),
      fullName: "Test Member",
      gotra: "Laddha",
      kshetra: "Annapurna",
      profilePhoto: "https://user:pass@example.com/photo.jpg",
    });
    expect(member.validateSync()?.errors?.profilePhoto).toBeTruthy();
  });

  it("F10 & F12 & F13: atomic OTP send reservation, Origin CSRF rejection, X-Request-Id validation, nesting depth rejection", async () => {
    const otpSessions = [];
    const env = validateEnv({
      NODE_ENV: "test",
      LOG_LEVEL: "silent",
      CORS_ORIGINS: "https://trusted.example.com",
      CORS_CREDENTIALS: "true",
      JWT_ACCESS_SECRET: "a".repeat(40),
      JWT_REFRESH_SECRET: "b".repeat(40),
      OTP_HASH_SECRET: "o".repeat(40),
      AUTH_SESSION_RATE_LIMIT_MAX: "5",
      OTP_RATE_LIMIT_MAX_IP: "100",
      OTP_RATE_LIMIT_MAX_EMAIL: "100",
      RATE_LIMIT_MAX: "500",
      SWAGGER_ENABLED: "false",
    });
    const emailService = {
      isConfigured: () => true,
      sendEmail: vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 25));
        return { sent: true, messageId: "m1" };
      }),
    };
    const app = createApp(env, {
      emailService,
      OtpSessionModel: {
        findOne: (q) => ({
          sort: () => Promise.resolve(otpSessions.filter((s) => matches(s, q)).at(-1) || null),
        }),
        create: async (doc) => {
          if (
            doc.status === OTP_SESSION_STATUSES.RESERVING &&
            otpSessions.some((s) => s.email === doc.email && s.status === OTP_SESSION_STATUSES.RESERVING)
          ) {
            throw Object.assign(new Error("dup"), { code: 11000 });
          }
          const id = oid();
          const saved = { ...doc, id, _id: { toString: () => id }, createdAt: new Date() };
          otpSessions.push(saved);
          return saved;
        },
        findOneAndUpdate: async (q, u) => {
          const found = otpSessions.find((s) => matches(s, q));
          if (!found) return null;
          applyUpd(found, u);
          return found;
        },
        updateMany: async () => ({ modifiedCount: 0 }),
        deleteOne: async (q) => {
          const idx = otpSessions.findIndex((s) => matches(s, q));
          if (idx >= 0) otpSessions.splice(idx, 1);
          return { deletedCount: idx >= 0 ? 1 : 0 };
        },
      },
    });

    // F10: Concurrent send-otp dispatches only 1 email; loser gets 429
    const [r1, r2] = await Promise.all([
      request(app).post("/api/v1/auth/send-otp").send({ email: "race@example.com", purpose: "login" }),
      request(app).post("/api/v1/auth/send-otp").send({ email: "race@example.com", purpose: "login" }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 429]);
    expect(emailService.sendEmail).toHaveBeenCalledTimes(1);

    // F10: Untrusted Origin rejected on /auth/refresh & /auth/logout (by global CORS or route CSRF guard)
    const badOrigin = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Origin", "https://evil.example.com");
    expect(badOrigin.status).toBe(403);
    expect(["CORS_ORIGIN_DENIED", "CSRF_ORIGIN_DENIED"]).toContain(badOrigin.body.code);

    const badLogoutOrigin = await request(app)
      .post("/api/v1/auth/logout")
      .set("Origin", "https://evil.example.com");
    expect(badLogoutOrigin.status).toBe(403);
    expect(["CORS_ORIGIN_DENIED", "CSRF_ORIGIN_DENIED"]).toContain(badLogoutOrigin.body.code);

    // F12: X-Request-Id allows safe token and replaces unsafe value with UUID
    const okReq = await request(app).get("/api/v1/health").set("X-Request-Id", "req-abc_123.45");
    expect(okReq.headers["x-request-id"]).toBe("req-abc_123.45");

    const badReq = await request(app).get("/api/v1/health").set("X-Request-Id", "bad value/<script>");
    expect(badReq.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/i);

    // F13: Excessive nesting (>8 levels) rejected with 400 INVALID_INPUT_DEPTH
    let deep = { leaf: 1 };
    for (let i = 0; i < 12; i += 1) deep = { nested: deep };
    const deepRes = await request(app).post("/api/v1/auth/send-otp").send(deep);
    expect(deepRes.status).toBe(400);
    expect(deepRes.body.code).toBe("INVALID_INPUT_DEPTH");
  });
});
