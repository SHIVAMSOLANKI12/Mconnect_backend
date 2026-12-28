import crypto from "node:crypto";
import os from "node:os";
import mongoose from "mongoose";
import { logger } from "../config/logger.js";
import {
  NOTIFICATION_JOB_STATUSES,
  NOTIFICATION_JOB_TYPES,
  NotificationJob,
} from "../models/NotificationJob.js";
import { NotificationSchedule } from "../models/NotificationSchedule.js";
import { QrScanEvent } from "../models/QrScanEvent.js";
import { buildQrAlertEmailContent } from "../utils/qrAlertEmail.js";

// Exponential retry backoff (in ms) after attempts 1..4; attempt 5 transitions to `dead`
export const RETRY_BACKOFF_MS = Object.freeze([
  60 * 1000,       // After attempt 1: 1 min
  5 * 60 * 1000,   // After attempt 2: 5 min
  15 * 60 * 1000,  // After attempt 3: 15 min
  60 * 60 * 1000,  // After attempt 4: 60 min
]);

const PERMANENT_SMTP_CODES = new Set([501, 502, 504, 535, 534, 550, 551, 552, 553, 554]);
const PERMANENT_ERROR_CODES = new Set([
  "EAUTH",
  "EENVELOPE",
  "EMAIL_PROVIDER_NOT_CONFIGURED",
  "INVALID_EMAIL_PAYLOAD",
]);

function isPermanentEmailError(err) {
  if (!err) return false;
  if (PERMANENT_ERROR_CODES.has(err.code) || PERMANENT_ERROR_CODES.has(err.providerCode)) {
    return true;
  }
  if (err.responseCode && PERMANENT_SMTP_CODES.has(Number(err.responseCode))) return true;
  if (err.statusCode === 502 && /authenticate/i.test(err.message || "")) return true;
  return false;
}

function safeErrorCode(err) {
  const code = err?.code || (err?.responseCode ? `SMTP_${err.responseCode}` : "SMTP_ERROR");
  return String(code).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 48);
}

/**
 * Lightweight MongoDB-backed polling worker for durable QR email notifications (Phase 5.3).
 *
 * - Disabled by default in tests (`enabled: false`).
 * - Unique `workerId` + random per-claim `claimToken` fencing.
 * - Lease expiry default `120s` (>3x worst-case Nodemailer 10s+10s+15s timeout).
 * - Non-overlapping poll loops within one worker instance.
 * - Graceful shutdown waits for any active tick before returning.
 * - Honest delivery guarantee: **at-least-once** (crash after SMTP 250 OK before DB
 *   completion may cause duplicate delivery).
 */
export function createNotificationWorker({
  NotificationJobModel = NotificationJob,
  NotificationScheduleModel = NotificationSchedule,
  QrScanEventModel = QrScanEvent,
  notificationService,
  emailService,
  config = {},
  workerId = `${os.hostname()}-${process.pid}-${crypto.randomBytes(4).toString("hex")}`,
  nowProvider = () => new Date(),
  claimTokenGenerator = () => crypto.randomUUID(),
} = {}) {
  const enabled = Boolean(config.enabled);
  const pollIntervalMs = config.pollIntervalMs ?? 15_000;
  const concurrency = Math.max(1, config.concurrency ?? 2);
  const leaseDurationMs = Math.max(30_000, config.leaseDurationMs ?? 120_000);
  const heartbeatIntervalMs =
    config.heartbeatIntervalMs ?? Math.max(5_000, Math.floor(leaseDurationMs / 3));

  let timer = null;
  let running = false;
  let tickPromise = null;

  async function claimNextJob() {
    const now = nowProvider();
    const leaseExpiresAt = new Date(now.getTime() + leaseDurationMs);
    const claimToken = claimTokenGenerator();

    const claimed = await NotificationJobModel.findOneAndUpdate(
      {
        $or: [
          { status: NOTIFICATION_JOB_STATUSES.PENDING, runAfter: { $lte: now } },
          { status: NOTIFICATION_JOB_STATUSES.PROCESSING, leaseExpiresAt: { $lte: now } },
        ],
      },
      {
        $set: {
          status: NOTIFICATION_JOB_STATUSES.PROCESSING,
          lockedAt: now,
          lockedBy: workerId,
          leaseExpiresAt,
          claimToken,
        },
        $inc: { attempts: 1 },
      },
      { new: true, sort: { runAfter: 1, _id: 1 } }
    );

    if (!claimed) return null;
    return { job: claimed, claimToken };
  }

  async function renewLease(jobId, claimToken) {
    const now = nowProvider();
    const leaseExpiresAt = new Date(now.getTime() + leaseDurationMs);
    const updated = await NotificationJobModel.findOneAndUpdate(
      {
        _id: jobId,
        status: NOTIFICATION_JOB_STATUSES.PROCESSING,
        claimToken,
        leaseExpiresAt: { $gt: now },
      },
      { $set: { leaseExpiresAt } },
      { new: true }
    );
    return Boolean(updated);
  }

  async function skipJobFenced(job, claimToken, reason, targetEventState = "skipped") {
    if (typeof notificationService?.markJobSkippedWithEvents === "function") {
      return notificationService.markJobSkippedWithEvents({
        job,
        claimToken,
        reason,
        targetEventState,
        skippedAt: nowProvider(),
      });
    }
    const now = nowProvider();
    return NotificationJobModel.findOneAndUpdate(
      {
        _id: job._id,
        status: NOTIFICATION_JOB_STATUSES.PROCESSING,
        claimToken,
      },
      {
        $set: {
          status: NOTIFICATION_JOB_STATUSES.SKIPPED,
          lastErrorCode: reason,
          completedAt: now,
          lockedAt: null,
          lockedBy: null,
          leaseExpiresAt: null,
        },
      },
      { new: true }
    );
  }

  async function deferJobFenced(job, claimToken, retryAfter, reason) {
    // Release lease & restore `attempts` so quota/cooldown deferrals NEVER burn a delivery attempt
    return NotificationJobModel.findOneAndUpdate(
      {
        _id: job._id,
        status: NOTIFICATION_JOB_STATUSES.PROCESSING,
        claimToken,
      },
      {
        $set: {
          status: NOTIFICATION_JOB_STATUSES.PENDING,
          runAfter: retryAfter,
          lastErrorCode: reason,
          lockedAt: null,
          lockedBy: null,
          leaseExpiresAt: null,
        },
        $inc: { attempts: -1 },
      },
      { new: true }
    );
  }

  async function processSingleClaim({ job, claimToken }) {
    const startedAt = Date.now();
    const now = nowProvider();

    try {
      // 1. Re-verify authoritative Business / User / Member / Preference eligibility
      const elig = await notificationService.evaluateSendEligibility(
        job.businessId,
        job.type
      );
      if (!elig.eligible) {
        // Safely release assigned events back to `pending` ONLY on mode switch when SMTP never started
        const releaseOnSwitch =
          elig.reason === "FREQUENCY_CHANGED" && !job.smtpAttemptStarted;
        await skipJobFenced(
          job,
          claimToken,
          elig.reason,
          releaseOnSwitch ? "pending" : "skipped"
        );
        logger.info(
          { jobId: job._id?.toString?.(), jobType: job.type, status: "skipped", reason: elig.reason },
          "Notification job skipped"
        );
        return { outcome: "skipped", reason: elig.reason };
      }

      // 2. For cooldown alerts, re-check rolling cooldown right before send
      // (increasing cooldown defers existing pending job without burning an attempt)
      if (job.type === NOTIFICATION_JOB_TYPES.QR_SCAN_ALERT) {
        const sched = await NotificationScheduleModel.findOne({ businessId: job.businessId });
        if (sched?.lastAlertSentAt) {
          const nextEligible = new Date(
            sched.lastAlertSentAt.getTime() + elig.preferences.cooldownMinutes * 60_000
          );
          if (now.getTime() < nextEligible.getTime()) {
            await deferJobFenced(job, claimToken, nextEligible, "DEFERRED_COOLDOWN");
            return { outcome: "deferred", reason: "DEFERRED_COOLDOWN" };
          }
        }
      }

      // 3. Use the frozen assigned event count & coverage window assembled during reconciliation.
      // Never overwrite with an unbounded timestamp recount so retries reuse exact frozen coverage.
      const windowStart = job.windowStart;
      const windowEnd = job.windowEnd;
      const visitCount = job.assignedCount > 0 ? job.assignedCount : job.scanCountSnapshot;

      if (visitCount <= 0) {
        await skipJobFenced(job, claimToken, "EMPTY_WINDOW");
        return { outcome: "skipped", reason: "EMPTY_WINDOW" };
      }

      // 4. F5: Atomic lease-verified hourly (UTC) + daily (IST) notification budget reservation
      const quota = await notificationService.reserveNotificationQuota({
        jobId: job._id,
        claimToken,
      });
      if (quota.staleClaim) {
        return { outcome: "stale_claim" };
      }
      if (!quota.allowed) {
        await deferJobFenced(job, claimToken, quota.retryAfter, "DEFERRED_QUOTA");
        logger.info(
          {
            jobId: job._id?.toString?.(),
            jobType: job.type,
            status: "deferred",
            bucket: quota.bucket,
          },
          "Notification job deferred due to SMTP budget"
        );
        return { outcome: "deferred", reason: "DEFERRED_QUOTA" };
      }

      // 5. Pre-send claim fencing check + mark `smtpAttemptStarted: true` strictly before SMTP send
      const stillOwned = await NotificationJobModel.findOneAndUpdate(
        {
          _id: job._id,
          status: NOTIFICATION_JOB_STATUSES.PROCESSING,
          claimToken,
          leaseExpiresAt: { $gt: nowProvider() },
        },
        {
          $set: {
            smtpAttemptStarted: true,
            payloadFrozenAt: job.payloadFrozenAt || now,
          },
        },
        { new: true }
      );
      if (!stillOwned) {
        return { outcome: "stale_claim" };
      }

      // 6. Send email OUTSIDE any MongoDB transaction with active lease-renewal heartbeat
      const email = buildQrAlertEmailContent({
        type: job.type,
        businessName: elig.businessName,
        visitCount,
        windowStart,
        windowEnd,
        coveredDate: job.coveredDate,
      });

      let leaseLost = false;
      let heartbeatInFlight = null;
      const heartbeatTimer = setInterval(() => {
        if (heartbeatInFlight || leaseLost) return;
        heartbeatInFlight = renewLease(job._id, claimToken)
          .then((ok) => {
            if (!ok) {
              leaseLost = true;
              logger.warn(
                { jobId: job._id?.toString?.(), jobType: job.type },
                "Notification job lease renewal failed; claim lost"
              );
            }
          })
          .catch(() => {
            leaseLost = true;
          })
          .finally(() => {
            heartbeatInFlight = null;
          });
      }, heartbeatIntervalMs);
      if (typeof heartbeatTimer.unref === "function") {
        heartbeatTimer.unref();
      }

      let sendResult;
      try {
        sendResult = await emailService.sendEmail({
          to: elig.recipientEmail,
          subject: email.subject,
          html: email.html,
          text: email.text,
        });
      } finally {
        clearInterval(heartbeatTimer);
        if (heartbeatInFlight) {
          await heartbeatInFlight;
        }
      }

      if (leaseLost) {
        logger.warn(
          { jobId: job._id?.toString?.(), jobType: job.type, status: "lease_lost_after_send" },
          "Skipping completion update because lease was lost during SMTP send"
        );
        return { outcome: "stale_claim" };
      }

      if (!sendResult?.sent) {
        throw Object.assign(new Error("SMTP did not confirm acceptance"), {
          code: "SMTP_NOT_ACCEPTED",
        });
      }

      // 7. Atomically mark job `sent` AND advance `notification_schedules` (fenced!)
      const sentAt = nowProvider();
      try {
        await notificationService.markJobSentAndAdvanceSchedule({
          job: {
            ...job,
            windowStart,
            windowEnd,
            scanCountSnapshot: visitCount,
          },
          claimToken,
          sentAt,
          messageId: sendResult.messageId || null,
        });
      } catch (completeErr) {
        if (completeErr?.__staleClaim) {
          logger.warn(
            { jobId: job._id?.toString?.(), jobType: job.type, status: "stale_claim_after_send" },
            "Stale worker could not record SMTP completion (fenced)"
          );
          return { outcome: "stale_claim" };
        }
        throw completeErr;
      }

      logger.info(
        {
          jobId: job._id?.toString?.(),
          jobType: job.type,
          status: "sent",
          attempts: job.attempts,
          durationMs: Date.now() - startedAt,
        },
        "QR notification email accepted by SMTP"
      );
      return { outcome: "sent" };
    } catch (err) {
      const code = safeErrorCode(err);
      const maxAttempts = job.maxAttempts ?? 5;
      const permanent = isPermanentEmailError(err);
      const exhausted = job.attempts >= maxAttempts;

      if (permanent || exhausted) {
        await notificationService.markJobDeadAndRecordFailure({
          job,
          claimToken,
          errorCode: code,
          failedAt: nowProvider(),
        });
        logger.error(
          {
            jobId: job._id?.toString?.(),
            jobType: job.type,
            status: "dead",
            attempts: job.attempts,
            errorCode: code,
          },
          "Notification job reached terminal dead state"
        );
        return { outcome: "dead", errorCode: code };
      }

      const backoffMs =
        RETRY_BACKOFF_MS[Math.min(job.attempts - 1, RETRY_BACKOFF_MS.length - 1)];
      const runAfter = new Date(nowProvider().getTime() + backoffMs);
      await NotificationJobModel.findOneAndUpdate(
        {
          _id: job._id,
          status: NOTIFICATION_JOB_STATUSES.PROCESSING,
          claimToken,
        },
        {
          $set: {
            status: NOTIFICATION_JOB_STATUSES.PENDING,
            runAfter,
            lastErrorCode: code,
            lockedAt: null,
            lockedBy: null,
            leaseExpiresAt: null,
          },
        },
        { new: true }
      );
      logger.warn(
        {
          jobId: job._id?.toString?.(),
          jobType: job.type,
          status: "retry_scheduled",
          attempts: job.attempts,
          errorCode: code,
        },
        "Notification job failed; scheduled for retry"
      );
      return { outcome: "retry", errorCode: code, runAfter };
    }
  }

  async function runTick() {
    if (tickPromise) return tickPromise;
    tickPromise = (async () => {
      try {
        if (typeof notificationService.finalizePendingJobs === "function") {
          await notificationService.finalizePendingJobs();
        }
        if (typeof notificationService.cleanupIneligiblePendingEvents === "function") {
          await notificationService.cleanupIneligiblePendingEvents();
        }
        await notificationService.reconcileSchedules();
        const claims = [];
        for (let i = 0; i < concurrency; i += 1) {
          const claim = await claimNextJob();
          if (!claim) break;
          claims.push(claim);
        }
        const results = await Promise.all(claims.map((c) => processSingleClaim(c)));
        return { processed: results.length, results };
      } catch (err) {
        logger.error({ errorCode: safeErrorCode(err) }, "Notification worker tick error");
        return { processed: 0, error: safeErrorCode(err) };
      } finally {
        tickPromise = null;
      }
    })();
    return tickPromise;
  }

  function start() {
    if (!enabled || running) return false;
    running = true;
    timer = setInterval(() => {
      if (!running || tickPromise) return;
      void runTick();
    }, pollIntervalMs);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
    logger.info({ workerId, pollIntervalMs, concurrency }, "Notification worker started");
    return true;
  }

  async function stop() {
    running = false;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (tickPromise) {
      await tickPromise;
    }
    logger.info({ workerId }, "Notification worker stopped");
  }

  return {
    workerId,
    isEnabled: () => enabled,
    isRunning: () => running,
    start,
    stop,
    runTick,
    claimNextJob,
    renewLease,
    processSingleClaim,
  };
}
