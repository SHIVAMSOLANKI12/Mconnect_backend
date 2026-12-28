import mongoose from "mongoose";
import { COLLECTIONS } from "../constants/domain.js";

/**
 * Atomic global notification SMTP sending budget buckets (`notification_quota` collection).
 *
 * - Protects shared Gmail SMTP capacity across multiple worker instances so QR alerts
 *   never starve authentication OTP emails.
 * - Hourly buckets use UTC hours (`hourly:YYYY-MM-DDTHH`).
 * - Daily buckets use IST calendar dates (`daily:YYYY-MM-DD`).
 * - Fixed buckets are intentional ONLY for platform SMTP budgets (NOT per-business cooldown).
 */
const notificationQuotaSchema = new mongoose.Schema(
  {
    bucketKey: {
      type: String,
      required: true,
      immutable: true,
    },
    count: {
      type: Number,
      default: 0,
      min: 0,
      required: true,
    },
    expiresAt: {
      type: Date,
      required: true,
    },
  },
  {
    collection: COLLECTIONS.NOTIFICATION_QUOTA,
    timestamps: false,
    versionKey: false,
  }
);

// Unique bucket key for atomic conditional `$inc` reservations
notificationQuotaSchema.index({ bucketKey: 1 }, { unique: true });
// Async TTL cleanup (48h after bucket close)
notificationQuotaSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const NotificationQuota =
  mongoose.models.NotificationQuota ||
  mongoose.model("NotificationQuota", notificationQuotaSchema);
