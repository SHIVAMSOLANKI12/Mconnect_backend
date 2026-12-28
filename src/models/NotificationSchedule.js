import mongoose from "mongoose";
import { COLLECTIONS } from "../constants/domain.js";

/**
 * Per-business durable notification schedule cursor (`notification_schedules` collection).
 *
 * Design:
 * - One tiny document per business that has ever opted in (zero backfill for existing records).
 * - NO TTL while the business exists so cooldown state, opt-in watermark, and dead-window
 *   guards never vanish. (Future business hard-delete workflows should remove its schedule doc.)
 * - Stores NO visitor identifiers, QR tokens, or recipient email addresses.
 * - `lastCoveredUntil` moves strictly forward (never backward) and records the latest
 *   successfully delivered event timestamp (durability is driven by `QrScanEvent.notificationState`,
 *   NOT by this watermark alone, so late-committed events remain discoverable).
 * - `deadAlertUntil` records terminal failed alert window boundaries separately from
 *   `lastCoveredUntil` so failed visits are NOT falsely marked delivered AND dead jobs are
 *   NOT endlessly recreated (even after 90-day terminal job TTL cleanup).
 * - `completedDigestDates` & `failedDigestDates` (bounded max 14 entries) track per-date
 *   digest status independently to handle out-of-order digest completion cleanly.
 * - `preferenceRevision` fences stale schedulers against concurrent disable/mode changes.
 * - `lastReconciledAt` enables fair round-robin reconciliation without starvation.
 */
const notificationScheduleSchema = new mongoose.Schema(
  {
    businessId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Business",
      required: true,
      immutable: true,
    },
    alertsEnabledAt: {
      type: Date,
      required: true,
    },
    lastAlertSentAt: {
      type: Date,
      default: null,
    },
    lastCoveredUntil: {
      type: Date,
      required: true,
    },
    deadAlertUntil: {
      type: Date,
      default: null,
    },
    lastDigestDate: {
      type: String,
      default: null,
    },
    completedDigestDates: {
      type: [String],
      default: [],
    },
    failedDigestDates: {
      type: [String],
      default: [],
    },
    preferenceRevision: {
      type: Number,
      default: 1,
      min: 0,
    },
    lastReconciledAt: {
      type: Date,
      default: () => new Date(0),
    },
  },
  {
    collection: COLLECTIONS.NOTIFICATION_SCHEDULES,
    timestamps: { createdAt: false, updatedAt: true },
    versionKey: false,
  }
);

// Unique schedule per business
notificationScheduleSchema.index({ businessId: 1 }, { unique: true });
// Fair round-robin reconciliation polling index
notificationScheduleSchema.index({ lastReconciledAt: 1, _id: 1 });

export const NotificationSchedule =
  mongoose.models.NotificationSchedule ||
  mongoose.model("NotificationSchedule", notificationScheduleSchema);
