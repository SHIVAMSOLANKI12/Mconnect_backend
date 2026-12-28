import mongoose from "mongoose";
import { COLLECTIONS } from "../constants/domain.js";

export const NOTIFICATION_JOB_TYPES = Object.freeze({
  QR_SCAN_ALERT: "qr_scan_alert",
  QR_DAILY_DIGEST: "qr_daily_digest",
});
export const NOTIFICATION_JOB_TYPE_LIST = Object.freeze(Object.values(NOTIFICATION_JOB_TYPES));

export const NOTIFICATION_JOB_STATUSES = Object.freeze({
  ASSEMBLING: "assembling",
  PENDING: "pending",
  PROCESSING: "processing",
  SENT: "sent",
  SKIPPED: "skipped",
  DEAD: "dead",
});
export const NOTIFICATION_JOB_STATUS_LIST = Object.freeze(Object.values(NOTIFICATION_JOB_STATUSES));

// 90-day TTL retention for TERMINAL jobs only (sent, skipped, dead).
// Pending/processing jobs have `completedAt: null` and are NEVER expired by TTL.
export const NOTIFICATION_JOB_TERMINAL_TTL_SECONDS = 90 * 24 * 60 * 60; // 7_776_000

/**
 * Durable MongoDB-backed notification job queue (`notification_jobs` collection).
 *
 * Privacy:
 * - Stores NO recipient email addresses, email bodies, SMTP credentials,
 *   raw QR tokens, or visitor identifiers/hashes.
 * - Recipient email is resolved authoritatively from `User` at send time.
 */
const notificationJobSchema = new mongoose.Schema(
  {
    type: {
      type: String,
      enum: NOTIFICATION_JOB_TYPE_LIST,
      required: true,
      immutable: true,
    },
    businessId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Business",
      required: true,
      immutable: true,
    },
    ownerUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      immutable: true,
    },
    dedupeKey: {
      type: String,
      required: true,
      immutable: true,
    },
    status: {
      type: String,
      enum: NOTIFICATION_JOB_STATUS_LIST,
      default: NOTIFICATION_JOB_STATUSES.PENDING,
      required: true,
    },
    windowStart: {
      type: Date,
      required: true,
    },
    windowEnd: {
      type: Date,
      required: true,
    },
    // IST calendar date string (YYYY-MM-DD) for daily digest jobs
    coveredDate: {
      type: String,
      default: null,
    },
    scanCountSnapshot: {
      type: Number,
      required: true,
      min: 0,
    },
    // Authoritative count of events assigned via bounded batches (Phase 5.3.1)
    assignedCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    // Set strictly before SMTP send #1 so mode-switch never releases already-started jobs
    smtpAttemptStarted: {
      type: Boolean,
      default: false,
    },
    // Tracks bounded multi-batch finalization of assigned QrScanEvent documents
    eventsFinalized: {
      type: Boolean,
      default: true,
    },
    finalizeTargetState: {
      type: String,
      enum: [null, "pending", "sent", "skipped", "dead"],
      default: null,
    },
    // Once set right before SMTP attempt #1, payload window & count stay frozen across retries
    payloadFrozenAt: {
      type: Date,
      default: null,
    },
    // Fence matching Business/schedule revision at scheduling time
    preferenceRevision: {
      type: Number,
      default: 0,
    },
    runAfter: {
      type: Date,
      required: true,
    },
    attempts: {
      type: Number,
      default: 0,
      min: 0,
    },
    maxAttempts: {
      type: Number,
      default: 5,
      min: 1,
      max: 10,
    },
    lockedAt: {
      type: Date,
      default: null,
    },
    lockedBy: {
      type: String,
      default: null,
    },
    leaseExpiresAt: {
      type: Date,
      default: null,
    },
    claimToken: {
      type: String,
      default: null,
      select: false,
    },
    lastErrorCode: {
      type: String,
      default: null,
    },
    providerMessageId: {
      type: String,
      default: null,
    },
    sentAt: {
      type: Date,
      default: null,
    },
    // Set ONLY when transitioning to terminal state (sent, skipped, dead)
    completedAt: {
      type: Date,
      default: null,
    },
  },
  {
    collection: COLLECTIONS.NOTIFICATION_JOBS,
    timestamps: true,
    versionKey: false,
  }
);

// 1. Unique logical job key preventing duplicate digest/alert scheduling
notificationJobSchema.index({ dedupeKey: 1 }, { unique: true });
// 2. At most ONE active cooldown alert job per business across all worker instances
notificationJobSchema.index(
  { businessId: 1, type: 1 },
  {
    unique: true,
    partialFilterExpression: {
      type: NOTIFICATION_JOB_TYPES.QR_SCAN_ALERT,
      status: {
        $in: [
          NOTIFICATION_JOB_STATUSES.ASSEMBLING,
          NOTIFICATION_JOB_STATUSES.PENDING,
          NOTIFICATION_JOB_STATUSES.PROCESSING,
        ],
      },
    },
  }
);
// 2b. F2: At most ONE non-skipped digest job per business + IST calendar date across schedulers
// (skipped unattempted jobs from mode switches never block rescheduling)
notificationJobSchema.index(
  { businessId: 1, type: 1, coveredDate: 1 },
  {
    unique: true,
    partialFilterExpression: {
      type: NOTIFICATION_JOB_TYPES.QR_DAILY_DIGEST,
      status: {
        $in: [
          NOTIFICATION_JOB_STATUSES.ASSEMBLING,
          NOTIFICATION_JOB_STATUSES.PENDING,
          NOTIFICATION_JOB_STATUSES.PROCESSING,
          NOTIFICATION_JOB_STATUSES.SENT,
          NOTIFICATION_JOB_STATUSES.DEAD,
        ],
      },
    },
  }
);
// 3. Pending job claim index
notificationJobSchema.index({ status: 1, runAfter: 1 });
// 4. Expired lease recovery index
notificationJobSchema.index({ status: 1, leaseExpiresAt: 1 });
// 5. Business-level scheduling diagnostics index
notificationJobSchema.index({ businessId: 1, createdAt: -1 });
// 6. 90-day TTL for finalized terminal jobs only (F11: unfinalized jobs with
// `eventsFinalized: false` remain exempt from TTL deletion until event finalization completes;
// `completedAt` remains the retention timestamp.)
notificationJobSchema.index(
  { completedAt: 1 },
  {
    expireAfterSeconds: NOTIFICATION_JOB_TERMINAL_TTL_SECONDS,
    partialFilterExpression: { eventsFinalized: true },
  }
);

export const NotificationJob =
  mongoose.models.NotificationJob ||
  mongoose.model("NotificationJob", notificationJobSchema);
