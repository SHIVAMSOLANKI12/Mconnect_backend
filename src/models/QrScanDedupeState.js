import mongoose from "mongoose";
import { COLLECTIONS } from "../constants/domain.js";

/**
 * Rolling-window deduplication state (`qr_scan_dedupe_state` collection).
 *
 * Atomicity & Concurrency:
 * - Uniquely keyed by `{ businessId, dedupeKey }` so concurrent requests for the same
 *   business and visitor serialize via WiredTiger exclusive document write lock without
 *   locking or mutating `Business`, `User`, or `Member`.
 * - `dedupeKey` is a domain-separated keyed HMAC with NO daily rotation, ensuring the
 *   rolling 60-minute window behaves seamlessly across IST midnight.
 * - `expiresAt` is set to `lastCountedAt + dedupeWindowMs + 5m` buffer (never extended on
 *   suppressed visits). TTL deletion is asynchronous.
 */
const qrScanDedupeStateSchema = new mongoose.Schema(
  {
    businessId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Business",
      required: true,
      immutable: true,
    },
    dedupeKey: {
      type: String,
      required: true,
      immutable: true,
      match: [/^[a-f0-9]{64}$/, "dedupeKey must be a 64-char hex digest"],
    },
    lastCountedAt: {
      type: Date,
      required: true,
    },
    expiresAt: {
      type: Date,
      required: true,
    },
  },
  {
    collection: COLLECTIONS.QR_SCAN_DEDUPE_STATE,
    timestamps: false,
    versionKey: false,
  }
);

// Unique composite lock key for atomic rolling-window deduplication
qrScanDedupeStateSchema.index({ businessId: 1, dedupeKey: 1 }, { unique: true });
// Asynchronous TTL cleanup once `expiresAt` passes
qrScanDedupeStateSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const QrScanDedupeState =
  mongoose.models.QrScanDedupeState ||
  mongoose.model("QrScanDedupeState", qrScanDedupeStateSchema);
