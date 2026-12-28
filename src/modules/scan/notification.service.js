import mongoose from "mongoose";
import {
  BUSINESS_APPROVAL_STATUSES,
  HTTP_STATUS,
  MEMBER_APPROVAL_STATUSES,
  USER_STATUSES,
} from "../../constants/domain.js";
import { Business } from "../../models/Business.js";
import { Member } from "../../models/Member.js";
import {
  NOTIFICATION_JOB_STATUSES,
  NOTIFICATION_JOB_TYPES,
  NotificationJob,
} from "../../models/NotificationJob.js";
import { NotificationQuota } from "../../models/NotificationQuota.js";
import { NotificationSchedule } from "../../models/NotificationSchedule.js";
import {
  QR_SCAN_NOTIFICATION_STATES,
  QrScanEvent,
} from "../../models/QrScanEvent.js";
import { User } from "../../models/User.js";
import { AppError } from "../../utils/AppError.js";
import { getZonedDayStartUtc } from "./analytics.service.js";
import {
  DEFAULT_ANALYTICS_TIMEZONE,
  QR_SCAN_EVENT_TTL_SECONDS,
} from "./scan.constants.js";
import { formatDateInTimezone } from "./scan.service.js";

export const DEFAULT_NOTIFICATION_PREFERENCES = Object.freeze({
  qrScanAlertsEnabled: false,
  qrScanAlertFrequency: "cooldown",
  cooldownMinutes: 60,
});

export const NOTIFICATION_FREQUENCY_LIST = Object.freeze(["cooldown", "daily_digest"]);
const MAX_DIGEST_CATCHUP_DAYS = 2;
const MAX_TRACKED_DIGEST_DATES = 14;
const QUOTA_TTL_BUFFER_MS = 48 * 60 * 60 * 1000;
const MAX_QUOTA_TX_RETRIES = 4;
const DEFAULT_EVENT_BATCH_SIZE = 100;
const MAX_ASSEMBLY_BATCHES_PER_TICK = 10;
const DEFAULT_MAX_COOLDOWN_EVENTS_PER_JOB = 1000;
const DEFAULT_MAX_COOLDOWN_ASSEMBLY_AGE_MS = 60_000;
const CLEANUP_BUSINESS_BATCH_SIZE = 25;

function defaultRunInTransaction(work) {
  return (async () => {
    const session = await mongoose.startSession();
    try {
      let result;
      await session.withTransaction(async () => {
        result = await work(session);
      });
      return result;
    } finally {
      await session.endSession();
    }
  })();
}

function applySelect(q, proj) {
  return typeof q?.select === "function" ? q.select(proj) : q;
}

function applySession(q, session) {
  return session && typeof q?.session === "function" ? q.session(session) : q;
}

function assertObjectId(id) {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new AppError("Invalid business ID", HTTP_STATUS.BAD_REQUEST, {
      code: "INVALID_ID",
    });
  }
}

export function normalizeNotificationPreferences(raw) {
  return {
    qrScanAlertsEnabled: Boolean(raw?.qrScanAlertsEnabled ?? false),
    qrScanAlertFrequency:
      raw?.qrScanAlertFrequency === "daily_digest" ? "daily_digest" : "cooldown",
    cooldownMinutes:
      Number.isInteger(raw?.cooldownMinutes) &&
      raw.cooldownMinutes >= 15 &&
      raw.cooldownMinutes <= 1440
        ? raw.cooldownMinutes
        : 60,
  };
}

function maxDate(a, b) {
  if (!a) return b || null;
  if (!b) return a || null;
  return a.getTime() >= b.getTime() ? a : b;
}

function minDate(a, b) {
  if (!a) return b || null;
  if (!b) return a || null;
  return a.getTime() <= b.getTime() ? a : b;
}

function addCalendarDays(dateStr, deltaDays) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return `${String(dt.getUTCFullYear()).padStart(4, "0")}-${String(
    dt.getUTCMonth() + 1
  ).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
}

function pushBoundedUnique(arr, value, maxLen = MAX_TRACKED_DIGEST_DATES) {
  const set = new Set(Array.isArray(arr) ? arr : []);
  set.add(value);
  return Array.from(set).sort().slice(-maxLen);
}

function isQuotaDuplicateKeyError(err) {
  if (!err || typeof err !== "object" || err.code !== 11000) return false;
  const keys = [
    ...Object.keys(err.keyPattern || {}),
    ...Object.keys(err.keyValue || {}),
  ];
  return keys.includes("bucketKey") || /\bbucketKey\b/.test(err.message || "");
}

function isNotificationJobDupError(err) {
  return Boolean(err && typeof err === "object" && err.code === 11000);
}

/**
 * Computes UTC hourly bucket and IST daily bucket keys & next reset timestamps.
 */
export function getQuotaBuckets(now, timeZone = DEFAULT_ANALYTICS_TIMEZONE) {
  const utcIso = now.toISOString();
  const hourKey = `hourly:${utcIso.slice(0, 13)}`;
  const nextUtcHour = new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      now.getUTCHours() + 1,
      0,
      0,
      0
    )
  );

  const istDate = formatDateInTimezone(now, timeZone);
  const dayKey = `daily:${istDate}`;
  const nextIstDayStr = addCalendarDays(istDate, 1);
  const nextIstMidnight = getZonedDayStartUtc(nextIstDayStr, timeZone);

  return {
    hourKey,
    hourExpiresAt: new Date(nextUtcHour.getTime() + QUOTA_TTL_BUFFER_MS),
    nextUtcHour,
    dayKey,
    dayExpiresAt: new Date(nextIstMidnight.getTime() + QUOTA_TTL_BUFFER_MS),
    nextIstMidnight,
  };
}

/**
 * Phase 5.3 + 5.3.1 Business Notification Preferences, Durable Event-State Reconciliation & Quota service.
 *
 * Durability Guarantees (Phase 5.3.1):
 * - Discovers eligible committed counted events via `QrScanEvent.notificationState === "pending"`
 *   (partial index) — NOT timestamp watermarks alone — so late-committed events (>90s) and
 *   equal-timestamp events remain independently discoverable within 365-day retention.
 * - Multi-batch bounded assembly (`eventBatchSize`, default 100) keeps jobs in `status: "assembling"`
 *   (unclaimable by SMTP workers) until all currently eligible events are attached, then freezes
 *   `scanCountSnapshot = assignedCount` and flips to `status: "pending"`.
 * - Every assignment transaction acquires an exclusive conditional write lock on
 *   `NotificationSchedule` matching `preferenceRevision` so stale schedulers cannot create
 *   deliverable jobs under obsolete preferences.
 * - Option A for late daily-digest events: events for an already-delivered, failed, or >2-day-old
 *   IST calendar date are marked `"skipped"` (analytics & scan history remain intact).
 * - Bounded multi-batch event finalization (`eventsFinalized`, `finalizeTargetState`) ensures
 *   terminal job completion never re-sends SMTP even if a crash occurs mid-finalization.
 */
export function createNotificationService({
  BusinessModel = Business,
  MemberModel = Member,
  UserModel = User,
  QrScanEventModel = QrScanEvent,
  NotificationJobModel = NotificationJob,
  NotificationScheduleModel = NotificationSchedule,
  NotificationQuotaModel = NotificationQuota,
  notificationConfig = {
    maxEmailsPerHour: 20,
    maxEmailsPerDay: 100,
    maxAttempts: 5,
    reconcileBatchSize: 25,
    eventBatchSize: DEFAULT_EVENT_BATCH_SIZE,
    digestHourIst: 9,
    digestMinuteIst: 0,
    analyticsTimezone: DEFAULT_ANALYTICS_TIMEZONE,
  },
  runInTransaction = defaultRunInTransaction,
  nowProvider = () => new Date(),
} = {}) {
  const timeZone = notificationConfig.analyticsTimezone || DEFAULT_ANALYTICS_TIMEZONE;
  const eventBatchSize = Math.max(1, notificationConfig.eventBatchSize ?? DEFAULT_EVENT_BATCH_SIZE);
  const maxCooldownEventsPerJob = Math.max(
    1,
    notificationConfig.maxCooldownEventsPerJob ?? DEFAULT_MAX_COOLDOWN_EVENTS_PER_JOB
  );
  const maxCooldownAssemblyAgeMs = Math.max(
    1000,
    notificationConfig.maxCooldownAssemblyAgeMs ?? DEFAULT_MAX_COOLDOWN_ASSEMBLY_AGE_MS
  );
  // F7: Rotating in-memory cursor across businesses so healthy opted-in businesses never starve cleanup
  let cleanupCursorBusinessId = null;

  /**
   * Bounded single-batch transition of events assigned to `jobId` into `targetState`
   * (`"sent" | "skipped" | "dead" | "pending"`). Sets `notificationJobId: null` only when releasing to `"pending"`.
   */
  async function finalizeEventBatchForJob({ jobId, targetState, session = null, now = nowProvider() }) {
    const query = applySession(
      applySelect(
        QrScanEventModel.find({
          notificationJobId: jobId,
          notificationState: QR_SCAN_NOTIFICATION_STATES.ASSIGNED,
        }),
        "_id"
      ),
      session
    );
    const docs = await (typeof query?.limit === "function" ? query.limit(eventBatchSize) : query);
    const ids = (docs || []).map((d) => d._id);
    if (ids.length === 0) {
      return { finalizedCount: 0, hasMore: false };
    }

    const $set = {
      notificationState: targetState,
      notificationUpdatedAt: now,
    };
    if (targetState === QR_SCAN_NOTIFICATION_STATES.PENDING) {
      $set.notificationJobId = null;
    }

    const upd = await QrScanEventModel.updateMany(
      {
        _id: { $in: ids },
        notificationJobId: jobId,
        notificationState: QR_SCAN_NOTIFICATION_STATES.ASSIGNED,
      },
      { $set },
      session ? { session } : {}
    );

    const remaining = await applySession(
      QrScanEventModel.countDocuments({
        notificationJobId: jobId,
        notificationState: QR_SCAN_NOTIFICATION_STATES.ASSIGNED,
      }),
      session
    );
    return {
      finalizedCount: upd?.modifiedCount ?? ids.length,
      hasMore: remaining > 0,
    };
  }

  /**
   * Resumes bounded multi-batch finalization for any jobs whose event states are not yet finalized.
   * Never touches `status` or triggers SMTP delivery.
   */
  async function finalizePendingJobs() {
    if (typeof NotificationJobModel.find !== "function") {
      return { finalizedJobs: 0, eventsUpdated: 0 };
    }
    const jobs = await NotificationJobModel.find({
      eventsFinalized: false,
      finalizeTargetState: {
        $in: [
          QR_SCAN_NOTIFICATION_STATES.PENDING,
          QR_SCAN_NOTIFICATION_STATES.SENT,
          QR_SCAN_NOTIFICATION_STATES.SKIPPED,
          QR_SCAN_NOTIFICATION_STATES.DEAD,
        ],
      },
    }).limit(notificationConfig.reconcileBatchSize ?? 25);

    let finalizedJobs = 0;
    let eventsUpdated = 0;

    for (const job of jobs || []) {
      const now = nowProvider();
      const { finalizedCount, hasMore } = await finalizeEventBatchForJob({
        jobId: job._id,
        targetState: job.finalizeTargetState,
        now,
      });
      eventsUpdated += finalizedCount;
      if (!hasMore) {
        await NotificationJobModel.findOneAndUpdate(
          { _id: job._id, eventsFinalized: false },
          { $set: { eventsFinalized: true, finalizeTargetState: null } }
        );
        finalizedJobs += 1;
      }
    }

    return { finalizedJobs, eventsUpdated };
  }

  /**
   * Bounded cleanup for pending events belonging to:
   * - Events older than the 365-day logical retention cutoff
   * - Businesses that never opted in, disabled notifications, are archived, or rejected.
   */
  async function cleanupIneligiblePendingEvents() {
    if (typeof QrScanEventModel.find !== "function") {
      return { skippedCount: 0 };
    }
    const now = nowProvider();
    const retentionCutoff = new Date(now.getTime() - QR_SCAN_EVENT_TTL_SECONDS * 1000);
    let skippedCount = 0;

    // 1. Logically expired pending events (>365 days)
    const expiredDocs = await applySelect(
      QrScanEventModel.find({
        notificationState: QR_SCAN_NOTIFICATION_STATES.PENDING,
        occurredAt: { $lt: retentionCutoff },
      }),
      "_id"
    ).limit(eventBatchSize);
    const expiredIds = (expiredDocs || []).map((d) => d._id);
    if (expiredIds.length > 0) {
      const res = await QrScanEventModel.updateMany(
        {
          _id: { $in: expiredIds },
          notificationState: QR_SCAN_NOTIFICATION_STATES.PENDING,
        },
        {
          $set: {
            notificationState: QR_SCAN_NOTIFICATION_STATES.SKIPPED,
            notificationUpdatedAt: now,
          },
        }
      );
      skippedCount += res?.modifiedCount ?? expiredIds.length;
    }

    // 2. F7: Fair bounded business-cursor traversal (avoids loading all pending events
    // or crowding out disabled businesses behind a healthy business's first 100 events).
    let businessIdsToCheck = [];
    if (typeof QrScanEventModel.aggregate === "function") {
      const fetchBizSlice = async (afterId) => {
        const matchStage = { notificationState: QR_SCAN_NOTIFICATION_STATES.PENDING };
        if (afterId) {
          matchStage.businessId = { $gt: afterId };
        }
        return QrScanEventModel.aggregate([
          { $match: matchStage },
          { $group: { _id: "$businessId" } },
          { $sort: { _id: 1 } },
          { $limit: CLEANUP_BUSINESS_BATCH_SIZE },
        ]);
      };

      let rows = await fetchBizSlice(cleanupCursorBusinessId);
      if ((!rows || rows.length === 0) && cleanupCursorBusinessId !== null) {
        cleanupCursorBusinessId = null;
        rows = await fetchBizSlice(null);
      }
      if (rows && rows.length > 0) {
        cleanupCursorBusinessId = rows[rows.length - 1]._id;
        businessIdsToCheck = rows.map((r) => r._id);
      }
    } else {
      const sampleDocs = await applySelect(
        QrScanEventModel.find({
          notificationState: QR_SCAN_NOTIFICATION_STATES.PENDING,
        }),
        "_id businessId"
      ).limit(eventBatchSize);
      const seen = new Set();
      for (const d of sampleDocs || []) {
        const key = d.businessId.toString();
        if (!seen.has(key)) {
          seen.add(key);
          businessIdsToCheck.push(d.businessId);
        }
      }
    }

    for (const bizId of businessIdsToCheck) {
      const biz = await applySelect(
        BusinessModel.findById(bizId.toString()),
        "_id approvalStatus isActive archivedAt notificationPreferences"
      );
      const prefs = normalizeNotificationPreferences(biz?.notificationPreferences);
      const isIneligible =
        !biz ||
        !prefs.qrScanAlertsEnabled ||
        biz.approvalStatus !== BUSINESS_APPROVAL_STATUSES.APPROVED ||
        biz.isActive !== true ||
        (biz.archivedAt !== null && biz.archivedAt !== undefined);

      if (isIneligible) {
        const docsToSkip = await applySelect(
          QrScanEventModel.find({
            businessId: bizId,
            notificationState: QR_SCAN_NOTIFICATION_STATES.PENDING,
          }),
          "_id"
        ).limit(eventBatchSize);
        const ids = (docsToSkip || []).map((d) => d._id);
        if (ids.length > 0) {
          const res = await QrScanEventModel.updateMany(
            {
              _id: { $in: ids },
              notificationState: QR_SCAN_NOTIFICATION_STATES.PENDING,
            },
            {
              $set: {
                notificationState: QR_SCAN_NOTIFICATION_STATES.SKIPPED,
                notificationUpdatedAt: now,
              },
            }
          );
          skippedCount += res?.modifiedCount ?? ids.length;
        }
      }
    }

    return { skippedCount };
  }

  /**
   * Owner GET /api/v1/businesses/mine/:id/notifications (strictly read-only).
   */
  async function getBusinessNotifications(userId, businessId) {
    assertObjectId(businessId);
    const biz = await applySelect(
      BusinessModel.findOne({ _id: businessId, ownerUserId: userId }),
      "_id notificationPreferences"
    );
    if (!biz?._id) {
      throw new AppError("Business not found", HTTP_STATUS.NOT_FOUND, {
        code: "BUSINESS_NOT_FOUND",
      });
    }
    return {
      businessId: biz._id.toString(),
      ...normalizeNotificationPreferences(biz.notificationPreferences),
    };
  }

  /**
   * Owner PATCH /api/v1/businesses/mine/:id/notifications (transactional).
   * - Safely handles mode switches: ONLY cancels/releases jobs with `smtpAttemptStarted: false`
   *   and `status in ["assembling", "pending"]`. Never releases already-started/in-flight SMTP jobs.
   */
  async function updateBusinessNotifications(userId, businessId, input) {
    assertObjectId(businessId);

    return runInTransaction(async (session) => {
      const current = await applySession(
        applySelect(
          BusinessModel.findOne({ _id: businessId, ownerUserId: userId }),
          "_id ownerUserId notificationPreferences"
        ),
        session
      );
      if (!current?._id) {
        throw new AppError("Business not found", HTTP_STATUS.NOT_FOUND, {
          code: "BUSINESS_NOT_FOUND",
        });
      }

      const prev = normalizeNotificationPreferences(current.notificationPreferences);
      const next = {
        qrScanAlertsEnabled:
          input.qrScanAlertsEnabled !== undefined
            ? input.qrScanAlertsEnabled
            : prev.qrScanAlertsEnabled,
        qrScanAlertFrequency:
          input.qrScanAlertFrequency !== undefined
            ? input.qrScanAlertFrequency
            : prev.qrScanAlertFrequency,
        cooldownMinutes:
          input.cooldownMinutes !== undefined
            ? input.cooldownMinutes
            : prev.cooldownMinutes,
      };

      const $set = {};
      if (input.qrScanAlertsEnabled !== undefined) {
        $set["notificationPreferences.qrScanAlertsEnabled"] = next.qrScanAlertsEnabled;
      }
      if (input.qrScanAlertFrequency !== undefined) {
        $set["notificationPreferences.qrScanAlertFrequency"] = next.qrScanAlertFrequency;
      }
      if (input.cooldownMinutes !== undefined) {
        $set["notificationPreferences.cooldownMinutes"] = next.cooldownMinutes;
      }

      await BusinessModel.findOneAndUpdate(
        { _id: current._id, ownerUserId: userId },
        { $set },
        { new: true, runValidators: true, session }
      );

      const now = nowProvider();
      const schedule = await applySession(
        NotificationScheduleModel.findOne({ businessId: current._id }),
        session
      );

      const frequencyChanged = prev.qrScanAlertFrequency !== next.qrScanAlertFrequency;
      const cooldownChanged = prev.cooldownMinutes !== next.cooldownMinutes;

      if (!prev.qrScanAlertsEnabled && next.qrScanAlertsEnabled) {
        const nextCovered = maxDate(schedule?.lastCoveredUntil, now);
        if (schedule) {
          await NotificationScheduleModel.findOneAndUpdate(
            { businessId: current._id },
            {
              $set: {
                alertsEnabledAt: now,
                lastCoveredUntil: nextCovered,
                lastReconciledAt: new Date(0),
              },
              $inc: { preferenceRevision: 1 },
            },
            { session }
          );
        } else {
          await NotificationScheduleModel.create(
            [
              {
                businessId: current._id,
                alertsEnabledAt: now,
                lastAlertSentAt: null,
                lastCoveredUntil: now,
                deadAlertUntil: null,
                lastDigestDate: null,
                completedDigestDates: [],
                failedDigestDates: [],
                preferenceRevision: 1,
                lastReconciledAt: new Date(0),
              },
            ],
            { session }
          );
        }
      } else if (prev.qrScanAlertsEnabled && !next.qrScanAlertsEnabled) {
        if (schedule) {
          await NotificationScheduleModel.findOneAndUpdate(
            { businessId: current._id },
            { $inc: { preferenceRevision: 1 } },
            { session }
          );
        }
        // Only skip never-started assembling/pending jobs (leave in-flight SMTP jobs fenced)
        const cancellable = await applySession(
          NotificationJobModel.find({
            businessId: current._id,
            status: {
              $in: [
                NOTIFICATION_JOB_STATUSES.ASSEMBLING,
                NOTIFICATION_JOB_STATUSES.PENDING,
              ],
            },
            smtpAttemptStarted: false,
          }),
          session
        );
        for (const j of cancellable || []) {
          const { hasMore } = await finalizeEventBatchForJob({
            jobId: j._id,
            targetState: QR_SCAN_NOTIFICATION_STATES.SKIPPED,
            session,
            now,
          });
          await NotificationJobModel.findOneAndUpdate(
            { _id: j._id, smtpAttemptStarted: false },
            {
              $set: {
                status: NOTIFICATION_JOB_STATUSES.SKIPPED,
                lastErrorCode: "ALERTS_DISABLED",
                completedAt: now,
                eventsFinalized: !hasMore,
                finalizeTargetState: hasMore ? QR_SCAN_NOTIFICATION_STATES.SKIPPED : null,
              },
            },
            { session }
          );
        }
      } else if (next.qrScanAlertsEnabled && (frequencyChanged || cooldownChanged)) {
        if (schedule) {
          await NotificationScheduleModel.findOneAndUpdate(
            { businessId: current._id },
            { $inc: { preferenceRevision: 1 } },
            { session }
          );
        }
        if (frequencyChanged) {
          const staleType =
            next.qrScanAlertFrequency === "daily_digest"
              ? NOTIFICATION_JOB_TYPES.QR_SCAN_ALERT
              : NOTIFICATION_JOB_TYPES.QR_DAILY_DIGEST;
          // Release assigned events back to `pending` ONLY if SMTP was never attempted
          const releasable = await applySession(
            NotificationJobModel.find({
              businessId: current._id,
              type: staleType,
              status: {
                $in: [
                  NOTIFICATION_JOB_STATUSES.ASSEMBLING,
                  NOTIFICATION_JOB_STATUSES.PENDING,
                ],
              },
              smtpAttemptStarted: false,
            }),
            session
          );
          for (const j of releasable || []) {
            const { hasMore } = await finalizeEventBatchForJob({
              jobId: j._id,
              targetState: QR_SCAN_NOTIFICATION_STATES.PENDING,
              session,
              now,
            });
            await NotificationJobModel.findOneAndUpdate(
              { _id: j._id, smtpAttemptStarted: false },
              {
                $set: {
                  status: NOTIFICATION_JOB_STATUSES.SKIPPED,
                  lastErrorCode: "FREQUENCY_CHANGED",
                  completedAt: now,
                  eventsFinalized: !hasMore,
                  finalizeTargetState: hasMore ? QR_SCAN_NOTIFICATION_STATES.PENDING : null,
                },
              },
              { session }
            );
          }
        } else if (cooldownChanged && next.qrScanAlertFrequency === "cooldown") {
          const nextRunAfter = schedule?.lastAlertSentAt
            ? maxDate(
                now,
                new Date(schedule.lastAlertSentAt.getTime() + next.cooldownMinutes * 60_000)
              )
            : now;
          await NotificationJobModel.updateMany(
            {
              businessId: current._id,
              type: NOTIFICATION_JOB_TYPES.QR_SCAN_ALERT,
              status: NOTIFICATION_JOB_STATUSES.PENDING,
            },
            {
              $set: { runAfter: nextRunAfter },
            },
            { session }
          );
        }
      }

      return {
        businessId: current._id.toString(),
        ...next,
      };
    });
  }

  /**
   * Authoritative 9-rule eligibility check + owner email resolution + preference check.
   */
  async function evaluateSendEligibility(businessId, jobType) {
    const biz = await applySelect(
      BusinessModel.findById(businessId),
      "ownerUserId ownerMemberId name approvalStatus isActive archivedAt notificationPreferences"
    );
    if (
      !biz ||
      biz.approvalStatus !== BUSINESS_APPROVAL_STATUSES.APPROVED ||
      biz.isActive !== true ||
      (biz.archivedAt !== null && biz.archivedAt !== undefined)
    ) {
      return { eligible: false, reason: "BUSINESS_INELIGIBLE" };
    }

    const prefs = normalizeNotificationPreferences(biz.notificationPreferences);
    if (!prefs.qrScanAlertsEnabled) {
      return { eligible: false, reason: "ALERTS_DISABLED" };
    }

    const expectedType =
      prefs.qrScanAlertFrequency === "daily_digest"
        ? NOTIFICATION_JOB_TYPES.QR_DAILY_DIGEST
        : NOTIFICATION_JOB_TYPES.QR_SCAN_ALERT;
    if (jobType !== expectedType) {
      return { eligible: false, reason: "FREQUENCY_CHANGED" };
    }

    const ownerUser = await applySelect(
      UserModel.findById(biz.ownerUserId),
      "email status emailVerifiedAt"
    );
    if (!ownerUser || ownerUser.status !== USER_STATUSES.ACTIVE || !ownerUser.emailVerifiedAt) {
      return { eligible: false, reason: "OWNER_INELIGIBLE" };
    }

    const ownerMember = await applySelect(
      MemberModel.findOne({ _id: biz.ownerMemberId }),
      "userId approvalStatus"
    );
    if (
      !ownerMember ||
      ownerMember.userId?.toString?.() !== biz.ownerUserId?.toString?.() ||
      ownerMember.approvalStatus !== MEMBER_APPROVAL_STATUSES.APPROVED
    ) {
      return { eligible: false, reason: "MEMBER_INELIGIBLE" };
    }

    return {
      eligible: true,
      businessName: biz.name,
      ownerUserId: biz.ownerUserId,
      recipientEmail: ownerUser.email,
      preferences: prefs,
    };
  }

  /**
   * Atomically reserves BOTH hourly (UTC) and daily (IST) notification SMTP budget in one tx.
   * F5: When `jobId` + `claimToken` are supplied, acquires a conditional write lock on the
   * active unexpired `NotificationJob` inside the EXACT SAME transaction so a stale worker
   * can never consume quota after losing its lease.
   */
  async function reserveNotificationQuota({ jobId = null, claimToken = null } = {}) {
    const maxHour = notificationConfig.maxEmailsPerHour ?? 20;
    const maxDay = notificationConfig.maxEmailsPerDay ?? 100;

    for (let attempt = 1; attempt <= MAX_QUOTA_TX_RETRIES; attempt += 1) {
      try {
        return await runInTransaction(async (session) => {
          const now = nowProvider();

          if (jobId && claimToken) {
            const ownedJob = await NotificationJobModel.findOneAndUpdate(
              {
                _id: jobId,
                status: NOTIFICATION_JOB_STATUSES.PROCESSING,
                claimToken,
                leaseExpiresAt: { $gt: now },
              },
              { $set: { updatedAt: now } },
              { new: true, session }
            );
            if (!ownedJob) {
              throw Object.assign(new Error("STALE_CLAIM"), { __staleClaim: true });
            }
          }

          const b = getQuotaBuckets(now, timeZone);

          async function reserveBucket(bucketKey, limit, expiresAt, resetAt) {
            if (limit <= 0) return { ok: false, resetAt };
            const inc = await NotificationQuotaModel.findOneAndUpdate(
              { bucketKey, count: { $lt: limit } },
              { $inc: { count: 1 } },
              { upsert: false, new: true, session }
            );
            if (inc) return { ok: true };

            const existing = await applySession(
              NotificationQuotaModel.findOne({ bucketKey }),
              session
            );
            if (existing) {
              return { ok: false, resetAt };
            }

            await NotificationQuotaModel.create(
              [{ bucketKey, count: 1, expiresAt }],
              { session }
            );
            return { ok: true };
          }

          const hourRes = await reserveBucket(b.hourKey, maxHour, b.hourExpiresAt, b.nextUtcHour);
          if (!hourRes.ok) {
            throw Object.assign(new Error("QUOTA_EXHAUSTED"), {
              __quotaExhausted: true,
              retryAfter: hourRes.resetAt,
              bucket: "hourly",
            });
          }

          const dayRes = await reserveBucket(b.dayKey, maxDay, b.dayExpiresAt, b.nextIstMidnight);
          if (!dayRes.ok) {
            throw Object.assign(new Error("QUOTA_EXHAUSTED"), {
              __quotaExhausted: true,
              retryAfter: dayRes.resetAt,
              bucket: "daily",
            });
          }

          return { allowed: true };
        });
      } catch (err) {
        if (err?.__staleClaim) {
          return {
            allowed: false,
            staleClaim: true,
            bucket: "lease_lost",
            retryAfter: null,
          };
        }
        if (err?.__quotaExhausted) {
          return {
            allowed: false,
            staleClaim: false,
            bucket: err.bucket,
            retryAfter: err.retryAfter,
          };
        }
        if (isQuotaDuplicateKeyError(err) && attempt < MAX_QUOTA_TX_RETRIES) {
          continue;
        }
        throw err;
      }
    }

    return {
      allowed: false,
      staleClaim: false,
      bucket: "conflict",
      retryAfter: new Date(nowProvider().getTime() + 60_000),
    };
  }

  /**
   * Transactionally assigns a bounded batch of pending events to a logical job while holding
   * an exclusive conditional write lock on `NotificationSchedule.preferenceRevision`.
   */
  async function assignEventBatchToJob({
    businessId,
    ownerUserId,
    expectedRevision,
    jobType,
    dedupeKey,
    coveredDate = null,
    batchDocs,
    runAfter,
    existingJob = null,
    now,
  }) {
    const ids = batchDocs.map((d) => d._id);
    const batchMin = batchDocs.reduce((acc, d) => minDate(acc, d.occurredAt), null);
    const batchMax = batchDocs.reduce((acc, d) => maxDate(acc, d.occurredAt), null);

    try {
      return await runInTransaction(async (session) => {
        // Real conditional write lock on NotificationSchedule.preferenceRevision!
        const lockedSched = await NotificationScheduleModel.findOneAndUpdate(
          { businessId, preferenceRevision: expectedRevision },
          { $set: { lastReconciledAt: now } },
          { new: true, session }
        );
        if (!lockedSched) {
          throw Object.assign(new Error("STALE_PREFERENCE_REVISION"), { __staleRevision: true });
        }

        let job = existingJob;
        if (!job) {
          const [created] = await NotificationJobModel.create(
            [
              {
                type: jobType,
                businessId,
                ownerUserId,
                dedupeKey,
                status: NOTIFICATION_JOB_STATUSES.ASSEMBLING,
                windowStart: batchMin,
                windowEnd: batchMax,
                coveredDate,
                scanCountSnapshot: 0,
                assignedCount: 0,
                smtpAttemptStarted: false,
                eventsFinalized: true,
                finalizeTargetState: null,
                payloadFrozenAt: null,
                preferenceRevision: expectedRevision,
                runAfter,
                attempts: 0,
                maxAttempts: notificationConfig.maxAttempts ?? 5,
              },
            ],
            { session }
          );
          job = created;
        }

        const upd = await QrScanEventModel.updateMany(
          {
            _id: { $in: ids },
            notificationState: QR_SCAN_NOTIFICATION_STATES.PENDING,
          },
          {
            $set: {
              notificationState: QR_SCAN_NOTIFICATION_STATES.ASSIGNED,
              notificationJobId: job._id,
              notificationUpdatedAt: now,
            },
          },
          { session }
        );

        const assignedInBatch = upd?.modifiedCount ?? 0;
        if (assignedInBatch === 0) {
          throw Object.assign(new Error("NO_EVENTS_ASSIGNED"), { __noEventsAssigned: true });
        }

        const updatedJob = await NotificationJobModel.findOneAndUpdate(
          { _id: job._id, status: NOTIFICATION_JOB_STATUSES.ASSEMBLING },
          {
            $inc: { assignedCount: assignedInBatch },
            $set: {
              windowStart: minDate(job.windowStart, batchMin),
              windowEnd: maxDate(job.windowEnd, batchMax),
            },
          },
          { new: true, session }
        );
        if (!updatedJob) {
          throw Object.assign(new Error("JOB_NOT_ASSEMBLING"), { __staleRevision: true });
        }

        return { job: updatedJob, assignedCount: assignedInBatch };
      });
    } catch (err) {
      if (err?.__staleRevision || err?.__noEventsAssigned) {
        return { job: null, assignedCount: 0, aborted: true };
      }
      if (isNotificationJobDupError(err)) {
        return { job: null, assignedCount: 0, duplicate: true };
      }
      throw err;
    }
  }

  /**
   * Fair round-robin durable event-state reconciliation.
   * Discovers `QrScanEvent.notificationState === "pending"` independently of timestamp watermarks.
   */
  async function reconcileSchedules() {
    const now = nowProvider();
    const batchSize = notificationConfig.reconcileBatchSize ?? 25;
    const schedules = await NotificationScheduleModel.find({})
      .sort({ lastReconciledAt: 1, _id: 1 })
      .limit(batchSize);

    let scheduledCount = 0;

    for (const schedule of schedules) {
      await NotificationScheduleModel.findOneAndUpdate(
        { _id: schedule._id },
        { $set: { lastReconciledAt: now } }
      );

      const biz = await applySelect(
        BusinessModel.findById(schedule.businessId),
        "_id ownerUserId ownerMemberId approvalStatus isActive archivedAt notificationPreferences"
      );
      if (!biz) continue;

      const prefs = normalizeNotificationPreferences(biz.notificationPreferences);
      if (!prefs.qrScanAlertsEnabled) continue;

      if (
        biz.approvalStatus !== BUSINESS_APPROVAL_STATUSES.APPROVED ||
        biz.isActive !== true ||
        (biz.archivedAt !== null && biz.archivedAt !== undefined)
      ) {
        continue;
      }

      const bizObjId =
        typeof biz._id === "string" ? new mongoose.Types.ObjectId(biz._id) : biz._id;

      // Skip pre-opt-in pending events in bounded batch (never send historical backlog!)
      const preOptInDocs = await applySelect(
        QrScanEventModel.find({
          businessId: bizObjId,
          counted: true,
          notificationState: QR_SCAN_NOTIFICATION_STATES.PENDING,
          occurredAt: { $lt: schedule.alertsEnabledAt },
        }),
        "_id"
      ).limit(eventBatchSize);
      if (preOptInDocs && preOptInDocs.length > 0) {
        await QrScanEventModel.updateMany(
          {
            _id: { $in: preOptInDocs.map((d) => d._id) },
            notificationState: QR_SCAN_NOTIFICATION_STATES.PENDING,
          },
          {
            $set: {
              notificationState: QR_SCAN_NOTIFICATION_STATES.SKIPPED,
              notificationUpdatedAt: now,
            },
          }
        );
      }

      if (prefs.qrScanAlertFrequency === "cooldown") {
        const activeJob = await NotificationJobModel.findOne({
          businessId: biz._id,
          type: NOTIFICATION_JOB_TYPES.QR_SCAN_ALERT,
          status: {
            $in: [
              NOTIFICATION_JOB_STATUSES.ASSEMBLING,
              NOTIFICATION_JOB_STATUSES.PENDING,
              NOTIFICATION_JOB_STATUSES.PROCESSING,
            ],
          },
        });
        if (
          activeJob &&
          activeJob.status !== NOTIFICATION_JOB_STATUSES.ASSEMBLING
        ) {
          continue;
        }

        let assemblingJob = activeJob || null;
        const cooldownMs = prefs.cooldownMinutes * 60_000;
        const runAfter = schedule.lastAlertSentAt
          ? maxDate(now, new Date(schedule.lastAlertSentAt.getTime() + cooldownMs))
          : now;

        const finalizeAssemblingCooldownJob = async (jobDoc) => {
          if (!jobDoc || jobDoc.assignedCount <= 0) return false;
          const flipped = await NotificationJobModel.findOneAndUpdate(
            { _id: jobDoc._id, status: NOTIFICATION_JOB_STATUSES.ASSEMBLING },
            {
              $set: {
                status: NOTIFICATION_JOB_STATUSES.PENDING,
                scanCountSnapshot: jobDoc.assignedCount,
                payloadFrozenAt: now,
              },
            }
          );
          if (flipped) {
            scheduledCount += 1;
            return true;
          }
          return false;
        };

        // F3: If an existing assembling job already exceeded event cap or max assembly age,
        // freeze and flip it to `pending` immediately so continuous traffic never starves delivery.
        if (assemblingJob && assemblingJob.assignedCount > 0) {
          const assemblyAgeMs = assemblingJob.createdAt
            ? now.getTime() - new Date(assemblingJob.createdAt).getTime()
            : 0;
          if (
            assemblingJob.assignedCount >= maxCooldownEventsPerJob ||
            assemblyAgeMs >= maxCooldownAssemblyAgeMs
          ) {
            await finalizeAssemblingCooldownJob(assemblingJob);
            continue;
          }
        }

        for (let b = 0; b < MAX_ASSEMBLY_BATCHES_PER_TICK; b += 1) {
          const remainingCapacity = Math.max(
            0,
            maxCooldownEventsPerJob - (assemblingJob?.assignedCount || 0)
          );
          if (remainingCapacity <= 0) {
            await finalizeAssemblingCooldownJob(assemblingJob);
            break;
          }
          const batchLimit = Math.min(eventBatchSize, remainingCapacity);

          const pendingDocs = await applySelect(
            QrScanEventModel.find({
              businessId: bizObjId,
              counted: true,
              notificationState: QR_SCAN_NOTIFICATION_STATES.PENDING,
              occurredAt: { $gte: schedule.alertsEnabledAt },
            }),
            "_id occurredAt"
          )
            .sort({ occurredAt: 1, _id: 1 })
            .limit(batchLimit);

          if (!pendingDocs || pendingDocs.length === 0) {
            // No more pending events: finalize assembly -> pending!
            await finalizeAssemblingCooldownJob(assemblingJob);
            break;
          }

          const dedupeKey = assemblingJob
            ? assemblingJob.dedupeKey
            : `alert:${biz._id.toString()}:r${schedule.preferenceRevision}:${pendingDocs[0]._id.toString()}`;
          const res = await assignEventBatchToJob({
            businessId: biz._id,
            ownerUserId: biz.ownerUserId,
            expectedRevision: schedule.preferenceRevision,
            jobType: NOTIFICATION_JOB_TYPES.QR_SCAN_ALERT,
            dedupeKey,
            batchDocs: pendingDocs,
            runAfter,
            existingJob: assemblingJob,
            now,
          });
          if (!res.job) break;
          assemblingJob = res.job;

          const assemblyAgeMs = assemblingJob.createdAt
            ? now.getTime() - new Date(assemblingJob.createdAt).getTime()
            : 0;
          if (
            pendingDocs.length < batchLimit ||
            assemblingJob.assignedCount >= maxCooldownEventsPerJob ||
            assemblyAgeMs >= maxCooldownAssemblyAgeMs
          ) {
            await finalizeAssemblingCooldownJob(assemblingJob);
            break;
          }
        }
      } else if (prefs.qrScanAlertFrequency === "daily_digest") {
        // Option A — Intentional Exclusion for late / failed / >2-day-old digest dates
        const todayIst = formatDateInTimezone(now, timeZone);
        const oldestCatchupDate = addCalendarDays(todayIst, -MAX_DIGEST_CATCHUP_DAYS);
        const digestHour = notificationConfig.digestHourIst ?? 9;
        const digestMinute = notificationConfig.digestMinuteIst ?? 0;
        const digestTodayAt = new Date(
          getZonedDayStartUtc(todayIst, timeZone).getTime() +
            (digestHour * 60 + digestMinute) * 60_000
        );
        const yesterdayIst = addCalendarDays(todayIst, -1);
        const completedSet = new Set(schedule.completedDigestDates || []);
        const failedSet = new Set(schedule.failedDigestDates || []);

        // Track per-date assembling jobs touched in this tick
        const touchedDates = new Set();

        for (let b = 0; b < MAX_ASSEMBLY_BATCHES_PER_TICK; b += 1) {
          const pendingDocs = await applySelect(
            QrScanEventModel.find({
              businessId: bizObjId,
              counted: true,
              notificationState: QR_SCAN_NOTIFICATION_STATES.PENDING,
              occurredAt: {
                $gte: schedule.alertsEnabledAt,
                $lt: getZonedDayStartUtc(todayIst, timeZone),
              },
            }),
            "_id occurredAt"
          )
            .sort({ occurredAt: 1, _id: 1 })
            .limit(eventBatchSize);

          if (!pendingDocs || pendingDocs.length === 0) break;

          const skipIds = [];
          const byDate = new Map();

          for (const d of pendingDocs) {
            const istDate = formatDateInTimezone(d.occurredAt, timeZone);
            if (
              completedSet.has(istDate) ||
              failedSet.has(istDate) ||
              istDate < oldestCatchupDate
            ) {
              // Option A: intentionally exclude late/already-delivered/out-of-window events
              skipIds.push(d._id);
              continue;
            }
            if (istDate === yesterdayIst && now.getTime() < digestTodayAt.getTime()) {
              continue; // Wait until ~09:00 IST
            }
            if (!byDate.has(istDate)) byDate.set(istDate, []);
            byDate.get(istDate).push(d);
          }

          if (skipIds.length > 0) {
            await QrScanEventModel.updateMany(
              {
                _id: { $in: skipIds },
                notificationState: QR_SCAN_NOTIFICATION_STATES.PENDING,
              },
              {
                $set: {
                  notificationState: QR_SCAN_NOTIFICATION_STATES.SKIPPED,
                  notificationUpdatedAt: now,
                },
              }
            );
          }

          let progressed = skipIds.length > 0;
          for (const [istDate, docs] of byDate.entries()) {
            // F2: Find any NON-SKIPPED digest job for this business + IST date so a previous
            // `skipped` (`FREQUENCY_CHANGED`) unattempted job never permanently wedges round-trips,
            // while never allowing duplicate active, attempted, sent, or dead digests.
            const existing = await NotificationJobModel.findOne({
              businessId: biz._id,
              type: NOTIFICATION_JOB_TYPES.QR_DAILY_DIGEST,
              coveredDate: istDate,
              status: {
                $in: [
                  NOTIFICATION_JOB_STATUSES.ASSEMBLING,
                  NOTIFICATION_JOB_STATUSES.PENDING,
                  NOTIFICATION_JOB_STATUSES.PROCESSING,
                  NOTIFICATION_JOB_STATUSES.SENT,
                  NOTIFICATION_JOB_STATUSES.DEAD,
                ],
              },
            });
            if (existing && existing.status !== NOTIFICATION_JOB_STATUSES.ASSEMBLING) {
              // Already pending/processing/sent/dead -> Option A skip late event for delivered/dead digest
              if (
                existing.status === NOTIFICATION_JOB_STATUSES.SENT ||
                existing.status === NOTIFICATION_JOB_STATUSES.DEAD
              ) {
                await QrScanEventModel.updateMany(
                  {
                    _id: { $in: docs.map((x) => x._id) },
                    notificationState: QR_SCAN_NOTIFICATION_STATES.PENDING,
                  },
                  {
                    $set: {
                      notificationState: QR_SCAN_NOTIFICATION_STATES.SKIPPED,
                      notificationUpdatedAt: now,
                    },
                  }
                );
                progressed = true;
              }
              continue;
            }
            const dedupeKey = existing
              ? existing.dedupeKey
              : `digest:${biz._id.toString()}:${istDate}:r${schedule.preferenceRevision}`;
            const res = await assignEventBatchToJob({
              businessId: biz._id,
              ownerUserId: biz.ownerUserId,
              expectedRevision: schedule.preferenceRevision,
              jobType: NOTIFICATION_JOB_TYPES.QR_DAILY_DIGEST,
              dedupeKey,
              coveredDate: istDate,
              batchDocs: docs,
              runAfter: now,
              existingJob: existing || null,
              now,
            });
            if (res.job) {
              touchedDates.add(istDate);
              progressed = true;
            }
          }

          if (!progressed || pendingDocs.length < eventBatchSize) break;
        }

        // Flip any assembling digest jobs that have ZERO remaining pending events for their date
        for (const istDate of touchedDates) {
          const dayStart = getZonedDayStartUtc(istDate, timeZone);
          const dayEnd = getZonedDayStartUtc(addCalendarDays(istDate, 1), timeZone);
          const remaining = await QrScanEventModel.countDocuments({
            businessId: bizObjId,
            counted: true,
            notificationState: QR_SCAN_NOTIFICATION_STATES.PENDING,
            occurredAt: { $gte: maxDate(dayStart, schedule.alertsEnabledAt), $lt: dayEnd },
          });
          if (remaining === 0) {
            const assembling = await NotificationJobModel.findOne({
              businessId: biz._id,
              type: NOTIFICATION_JOB_TYPES.QR_DAILY_DIGEST,
              coveredDate: istDate,
              status: NOTIFICATION_JOB_STATUSES.ASSEMBLING,
            });
            if (assembling && assembling.assignedCount > 0) {
              await NotificationJobModel.findOneAndUpdate(
                { _id: assembling._id, status: NOTIFICATION_JOB_STATUSES.ASSEMBLING },
                {
                  $set: {
                    status: NOTIFICATION_JOB_STATUSES.PENDING,
                    scanCountSnapshot: assembling.assignedCount,
                    windowStart: dayStart,
                    windowEnd: dayEnd,
                    payloadFrozenAt: now,
                  },
                }
              );
              scheduledCount += 1;
            }
          }
        }
      }
    }

    return { reconciledBusinesses: schedules.length, scheduledCount };
  }

  /**
   * Atomically marks job `sent`, advances `notification_schedules`, and finalizes the first batch
   * of assigned events inside ONE transaction, fenced strictly by `claimToken`.
   */
  async function markJobSentAndAdvanceSchedule({ job, claimToken, sentAt, messageId }) {
    return runInTransaction(async (session) => {
      const { hasMore } = await finalizeEventBatchForJob({
        jobId: job._id,
        targetState: QR_SCAN_NOTIFICATION_STATES.SENT,
        session,
        now: sentAt,
      });

      const updatedJob = await NotificationJobModel.findOneAndUpdate(
        {
          _id: job._id,
          status: NOTIFICATION_JOB_STATUSES.PROCESSING,
          claimToken,
        },
        {
          $set: {
            status: NOTIFICATION_JOB_STATUSES.SENT,
            sentAt,
            completedAt: sentAt,
            providerMessageId: messageId || null,
            lastErrorCode: null,
            eventsFinalized: !hasMore,
            finalizeTargetState: hasMore ? QR_SCAN_NOTIFICATION_STATES.SENT : null,
            lockedAt: null,
            lockedBy: null,
            leaseExpiresAt: null,
          },
        },
        { new: true, session }
      );

      if (!updatedJob) {
        throw Object.assign(new Error("STALE_CLAIM"), { __staleClaim: true });
      }

      const sched = await applySession(
        NotificationScheduleModel.findOne({ businessId: job.businessId }),
        session
      );
      if (sched) {
        const nextCovered = maxDate(sched.lastCoveredUntil, job.windowEnd);
        const setFields = { lastCoveredUntil: nextCovered };
        if (job.type === NOTIFICATION_JOB_TYPES.QR_SCAN_ALERT) {
          setFields.lastAlertSentAt = sentAt;
        } else if (job.type === NOTIFICATION_JOB_TYPES.QR_DAILY_DIGEST && job.coveredDate) {
          setFields.completedDigestDates = pushBoundedUnique(
            sched.completedDigestDates,
            job.coveredDate
          );
          if (!sched.lastDigestDate || job.coveredDate > sched.lastDigestDate) {
            setFields.lastDigestDate = job.coveredDate;
          }
        }
        await NotificationScheduleModel.findOneAndUpdate(
          { businessId: job.businessId },
          { $set: setFields },
          { session }
        );
      }

      return updatedJob;
    });
  }

  /**
   * Marks job `dead` (fenced), records dead boundary, and marks assigned events `dead`
   * (first batch inside same tx; remainder finished by `finalizePendingJobs()`).
   */
  async function markJobDeadAndRecordFailure({ job, claimToken, errorCode, failedAt }) {
    return runInTransaction(async (session) => {
      const updatedJob = await NotificationJobModel.findOneAndUpdate(
        {
          _id: job._id,
          status: NOTIFICATION_JOB_STATUSES.PROCESSING,
          claimToken,
        },
        {
          $set: {
            status: NOTIFICATION_JOB_STATUSES.DEAD,
            completedAt: failedAt,
            lastErrorCode: errorCode,
            lockedAt: null,
            lockedBy: null,
            leaseExpiresAt: null,
          },
        },
        { new: true, session }
      );
      if (!updatedJob) return null;

      const { hasMore } = await finalizeEventBatchForJob({
        jobId: job._id,
        targetState: QR_SCAN_NOTIFICATION_STATES.DEAD,
        session,
        now: failedAt,
      });
      if (hasMore) {
        await NotificationJobModel.findOneAndUpdate(
          { _id: job._id },
          {
            $set: {
              eventsFinalized: false,
              finalizeTargetState: QR_SCAN_NOTIFICATION_STATES.DEAD,
            },
          },
          { session }
        );
      }

      const sched = await applySession(
        NotificationScheduleModel.findOne({ businessId: job.businessId }),
        session
      );
      if (sched) {
        const setFields = {};
        if (job.type === NOTIFICATION_JOB_TYPES.QR_SCAN_ALERT) {
          setFields.deadAlertUntil = maxDate(sched.deadAlertUntil, job.windowEnd);
        } else if (job.type === NOTIFICATION_JOB_TYPES.QR_DAILY_DIGEST && job.coveredDate) {
          setFields.failedDigestDates = pushBoundedUnique(
            sched.failedDigestDates,
            job.coveredDate
          );
        }
        if (Object.keys(setFields).length > 0) {
          await NotificationScheduleModel.findOneAndUpdate(
            { businessId: job.businessId },
            { $set: setFields },
            { session }
          );
        }
      }
      return updatedJob;
    });
  }

  /**
   * Marks job `skipped` (fenced) and transitions assigned events to `targetEventState`
   * (`"skipped"` by default, or `"pending"` when safely releasing a never-attempted job).
   */
  async function markJobSkippedWithEvents({
    job,
    claimToken,
    reason,
    targetEventState = QR_SCAN_NOTIFICATION_STATES.SKIPPED,
    skippedAt = nowProvider(),
  }) {
    return runInTransaction(async (session) => {
      const updatedJob = await NotificationJobModel.findOneAndUpdate(
        {
          _id: job._id,
          status: NOTIFICATION_JOB_STATUSES.PROCESSING,
          claimToken,
        },
        {
          $set: {
            status: NOTIFICATION_JOB_STATUSES.SKIPPED,
            lastErrorCode: reason,
            completedAt: skippedAt,
            lockedAt: null,
            lockedBy: null,
            leaseExpiresAt: null,
          },
        },
        { new: true, session }
      );
      if (!updatedJob) return null;

      const { hasMore } = await finalizeEventBatchForJob({
        jobId: job._id,
        targetState: targetEventState,
        session,
        now: skippedAt,
      });
      await NotificationJobModel.findOneAndUpdate(
        { _id: job._id },
        {
          $set: {
            eventsFinalized: !hasMore,
            finalizeTargetState: hasMore ? targetEventState : null,
          },
        },
        { session }
      );
      return updatedJob;
    });
  }

  return {
    getBusinessNotifications,
    updateBusinessNotifications,
    evaluateSendEligibility,
    reserveNotificationQuota,
    reconcileSchedules,
    finalizePendingJobs,
    cleanupIneligiblePendingEvents,
    markJobSentAndAdvanceSchedule,
    markJobDeadAndRecordFailure,
    markJobSkippedWithEvents,
  };
}
