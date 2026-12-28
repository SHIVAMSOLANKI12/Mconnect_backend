import mongoose from "mongoose";
import { COLLECTIONS } from "../constants/domain.js";
import {
  QR_SCAN_EVENT_TTL_SECONDS,
  QR_SCAN_SOURCES,
  QR_SCAN_SOURCE_LIST,
} from "../modules/scan/scan.constants.js";

export const QR_SCAN_NOTIFICATION_STATES = Object.freeze({
  NOT_APPLICABLE: "not_applicable",
  PENDING: "pending",
  ASSIGNED: "assigned",
  SENT: "sent",
  SKIPPED: "skipped",
  DEAD: "dead",
});
export const QR_SCAN_NOTIFICATION_STATE_LIST = Object.freeze(
  Object.values(QR_SCAN_NOTIFICATION_STATES)
);

const UUID_V4_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Qualified QR visit event history (`qr_scan_events` collection).
 *
 * Privacy & Retention:
 * - Stores NO raw QR tokens, URLs, token fingerprints, userIds, anonVisitorKeys,
 *   IP addresses, emails, phones, GPS coordinates, or User-Agent strings.
 * - `dailyVisitorHash` is a domain-separated, IST-date-scoped keyed HMAC (pseudonymous,
 *   privacy-sensitive — never exposed publicly).
 * - Stores BOTH `counted: true` and `counted: false` (suppressed) records so
 *   `clientEventId` retry idempotency holds for the 365-day retention period.
 * - Every future analytics query MUST filter `{ counted: true }`.
 * - TTL index deletes documents asynchronously ~365 days after `occurredAt`.
 */
const qrScanEventSchema = new mongoose.Schema(
  {
    businessId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Business",
      required: true,
      immutable: true,
    },
    occurredAt: {
      type: Date,
      required: true,
      immutable: true,
    },
    source: {
      type: String,
      enum: QR_SCAN_SOURCE_LIST,
      default: QR_SCAN_SOURCES.UNKNOWN,
      required: true,
      immutable: true,
    },
    clientEventId: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      immutable: true,
      match: [UUID_V4_REGEX, "clientEventId must be a valid UUID v4"],
    },
    counted: {
      type: Boolean,
      required: true,
      immutable: true,
    },
    dailyVisitorHash: {
      type: String,
      required: true,
      immutable: true,
      select: false,
      match: [/^[a-f0-9]{64}$/, "dailyVisitorHash must be a 64-char hex digest"],
    },
    // Phase 5.3.1 internal durable notification processing metadata.
    // Default is `undefined` so legacy pre-5.3.1 records are NEVER matched by `{ notificationState: "pending" }`.
    notificationState: {
      type: String,
      enum: QR_SCAN_NOTIFICATION_STATE_LIST,
      default: undefined,
      select: false,
    },
    notificationJobId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "NotificationJob",
      default: null,
      select: false,
    },
    notificationUpdatedAt: {
      type: Date,
      default: null,
      select: false,
    },
  },
  {
    collection: COLLECTIONS.QR_SCAN_EVENTS,
    timestamps: { createdAt: true, updatedAt: false },
    versionKey: false,
    toJSON: {
      transform(_doc, ret) {
        delete ret.dailyVisitorHash;
        delete ret.notificationState;
        delete ret.notificationJobId;
        delete ret.notificationUpdatedAt;
        return ret;
      },
    },
  }
);

// 1. Database-enforced retry idempotency within the 365-day retention window
qrScanEventSchema.index({ businessId: 1, clientEventId: 1 }, { unique: true });
// 2. Owner analytics & paginated scan history (descending order)
qrScanEventSchema.index({ businessId: 1, occurredAt: -1, _id: -1 });
// 3. Date-range analytics & distinct dailyVisitorHash among counted events
qrScanEventSchema.index({ businessId: 1, counted: 1, occurredAt: -1, dailyVisitorHash: 1 });
// 4. Asynchronous 365-day retention TTL (31,536,000 seconds)
qrScanEventSchema.index(
  { occurredAt: 1 },
  { expireAfterSeconds: QR_SCAN_EVENT_TTL_SECONDS }
);
// 5. Phase 5.3.1 tiny self-shrinking partial index for durable late-commit event discovery
qrScanEventSchema.index(
  { businessId: 1, occurredAt: 1, _id: 1 },
  { partialFilterExpression: { notificationState: QR_SCAN_NOTIFICATION_STATES.PENDING } }
);
// 6. Phase 5.3.1 partial index for fast bounded event finalization by assigned job
qrScanEventSchema.index(
  { notificationJobId: 1 },
  { partialFilterExpression: { notificationJobId: { $type: "objectId" } } }
);
// 7. Phase 5.4 global platform-wide date-range overview & business ranking index
// (existing owner indexes lead with `businessId`, so platform queries need `counted + occurredAt` first)
qrScanEventSchema.index({ counted: 1, occurredAt: -1, businessId: 1 });

export const QrScanEvent =
  mongoose.models.QrScanEvent || mongoose.model("QrScanEvent", qrScanEventSchema);
