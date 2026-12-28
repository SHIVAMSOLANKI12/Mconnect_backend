import crypto from "node:crypto";
import mongoose from "mongoose";
import { BUSINESS_APPROVAL_STATUSES, HTTP_STATUS } from "../../constants/domain.js";
import { Business } from "../../models/Business.js";
import { QrScanDedupeState } from "../../models/QrScanDedupeState.js";
import { QrScanEvent } from "../../models/QrScanEvent.js";
import { AppError } from "../../utils/AppError.js";
import { isValidQrToken } from "../../utils/qr.js";
import { PUBLIC_ELIGIBILITY_LOOKUP_STAGES } from "../business/business.service.js";
import {
  DEFAULT_ANALYTICS_TIMEZONE,
  DEFAULT_QR_SCAN_DEDUPE_WINDOW_SECONDS,
  MAX_SCAN_TX_RETRIES,
  QR_SCAN_DEDUPE_EXPIRY_BUFFER_MS,
  QR_SCAN_SOURCES,
} from "./scan.constants.js";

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

function applySession(query, session) {
  return session && typeof query?.session === "function" ? query.session(session) : query;
}

function getDuplicateKeyFields(err) {
  if (!err || typeof err !== "object" || err.code !== 11000) return [];
  return [
    ...Object.keys(err.keyPattern || {}),
    ...Object.keys(err.keyValue || {}),
  ];
}

function isClientEventDuplicateKeyError(err) {
  if (!err || typeof err !== "object" || err.code !== 11000) return false;
  if (getDuplicateKeyFields(err).includes("clientEventId")) return true;
  const msg = typeof err.message === "string" ? err.message : "";
  return /\bclientEventId\b|\bbusinessId_1_clientEventId_1\b/.test(msg);
}

function isDedupeStateDuplicateKeyError(err) {
  if (!err || typeof err !== "object" || err.code !== 11000) return false;
  if (getDuplicateKeyFields(err).includes("dedupeKey")) return true;
  const msg = typeof err.message === "string" ? err.message : "";
  return /\bdedupeKey\b|\bbusinessId_1_dedupeKey_1\b/.test(msg);
}

/**
 * Formats a Date as `YYYY-MM-DD` in the configured timezone (default `Asia/Kolkata`).
 */
export function formatDateInTimezone(date, timeZone = DEFAULT_ANALYTICS_TIMEZONE) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

/**
 * Computes domain-separated keyed HMAC-SHA256 visitor identifiers:
 * - `dedupeKey`: stable across the rolling window & IST midnight (stored ONLY in `qr_scan_dedupe_state`).
 * - `dailyVisitorHash`: scoped to business + IST calendar date (stored in `qr_scan_events`).
 *
 * Namespaces are strictly separated for authenticated users (`u:`), client anonymous IDs (`a:`),
 * and IP fallback (`ip:`). Never persists raw user IDs, anonymous keys, or IP addresses.
 */
export function computeScanVisitorHashes({
  secret,
  businessId,
  visitorUserId = null,
  anonVisitorKey = null,
  clientIp = null,
  occurredAt,
  timeZone = DEFAULT_ANALYTICS_TIMEZONE,
}) {
  const businessIdStr = businessId.toString();
  let visitorNs;
  if (visitorUserId) {
    visitorNs = `u:${visitorUserId.toString()}`;
  } else if (anonVisitorKey) {
    visitorNs = `a:${anonVisitorKey.toLowerCase()}`;
  } else {
    visitorNs = `ip:${(clientIp || "unknown").trim()}`;
  }

  const dedupeKey = crypto
    .createHmac("sha256", secret)
    .update(`rolling:v1:${businessIdStr}:${visitorNs}`)
    .digest("hex");

  const istDate = formatDateInTimezone(occurredAt, timeZone);
  const dailyVisitorHash = crypto
    .createHmac("sha256", secret)
    .update(`daily:v1:${istDate}:${businessIdStr}:${visitorNs}`)
    .digest("hex");

  return { dedupeKey, dailyVisitorHash, istDate };
}

/**
 * Phase 5.1 QR Scan Tracking service.
 *
 * Atomicity & Concurrency Semantics:
 * - Reuses the exact Phase 4.3/4.6 9-rule `PUBLIC_ELIGIBILITY_LOOKUP_STAGES` pipeline.
 * - Never locks or mutates `Business`, `User`, or `Member` documents.
 * - Uses conditional atomic write on `qr_scan_dedupe_state` (`lastCountedAt <= cutoff`)
 *   within the same MongoDB transaction as `QrScanEvent.create(...)`.
 * - Never catches duplicate-key errors inside an aborted transaction; unique-index
 *   conflicts abort the transaction cleanly and retry in a fresh transaction context.
 * - Preserves Phase 4 Path 1 concurrency policy (overlapping User/Member eligibility changes
 *   may commit concurrently under snapshot isolation, while post-change requests return 404).
 */
export function createScanService({
  BusinessModel = Business,
  QrScanEventModel = QrScanEvent,
  QrScanDedupeStateModel = QrScanDedupeState,
  qrScanConfig = {
    hmacSecret: null,
    isConfigured: false,
    dedupeWindowSeconds: DEFAULT_QR_SCAN_DEDUPE_WINDOW_SECONDS,
    analyticsTimezone: DEFAULT_ANALYTICS_TIMEZONE,
  },
  runInTransaction = defaultRunInTransaction,
  nowProvider = () => new Date(),
} = {}) {
  function assertScanConfigured() {
    if (!qrScanConfig?.isConfigured || !qrScanConfig?.hmacSecret) {
      throw new AppError(
        "QR scan tracking is not configured",
        HTTP_STATUS.SERVICE_UNAVAILABLE,
        { code: "QR_SCAN_NOT_CONFIGURED" }
      );
    }
    return qrScanConfig;
  }

  /**
   * Resolves a QR token strictly through the existing 9-rule public eligibility pipeline.
   * Returns only the minimal `{ _id }` reference (never exposes public or private fields).
   */
  async function resolveEligibleBusinessByToken(token, session = null) {
    if (!isValidQrToken(token)) {
      throw new AppError("Business not found", HTTP_STATUS.NOT_FOUND, {
        code: "BUSINESS_NOT_FOUND",
      });
    }

    const pipeline = [
      {
        $match: {
          qrCodeValue: token,
          approvalStatus: BUSINESS_APPROVAL_STATUSES.APPROVED,
          isActive: true,
          archivedAt: null,
        },
      },
      ...PUBLIC_ELIGIBILITY_LOOKUP_STAGES,
      { $project: { _id: 1 } },
      { $limit: 1 },
    ];

    const agg = BusinessModel.aggregate(pipeline);
    const docs = await applySession(agg, session);
    const doc = Array.isArray(docs) ? docs[0] : null;

    if (!doc?._id) {
      throw new AppError("Business not found", HTTP_STATUS.NOT_FOUND, {
        code: "BUSINESS_NOT_FOUND",
      });
    }

    return doc._id;
  }

  async function recordQrScan({
    token,
    clientEventId,
    source = QR_SCAN_SOURCES.UNKNOWN,
    anonVisitorKey = null,
    visitorUserId = null,
    clientIp = null,
  }) {
    const cfg = assertScanConfigured();
    const windowMs =
      (cfg.dedupeWindowSeconds || DEFAULT_QR_SCAN_DEDUPE_WINDOW_SECONDS) * 1000;
    const timeZone = cfg.analyticsTimezone || DEFAULT_ANALYTICS_TIMEZONE;

    if (!isValidQrToken(token)) {
      throw new AppError("Business not found", HTTP_STATUS.NOT_FOUND, {
        code: "BUSINESS_NOT_FOUND",
      });
    }

    for (let attempt = 1; attempt <= MAX_SCAN_TX_RETRIES; attempt += 1) {
      try {
        return await runInTransaction(async (session) => {
          // Re-verify all 9 public eligibility rules inside every fresh transaction attempt
          const businessId = await resolveEligibleBusinessByToken(token, session);
          const now = nowProvider();
          const cutoff = new Date(now.getTime() - windowMs);
          const expiresAt = new Date(
            now.getTime() + windowMs + QR_SCAN_DEDUPE_EXPIRY_BUFFER_MS
          );

          // 1. Check retry idempotency FIRST (covers both counted and suppressed events)
          // so retrying a suppressed event after the rolling window expires NEVER counts.
          const existingEvent = await applySession(
            QrScanEventModel.findOne({ businessId, clientEventId }),
            session
          );
          if (existingEvent) {
            return {
              accepted: true,
              counted: false,
              isNew: false,
            };
          }

          // 2. Derive domain-separated pseudonymous hashes
          const { dedupeKey, dailyVisitorHash } = computeScanVisitorHashes({
            secret: cfg.hmacSecret,
            businessId,
            visitorUserId,
            anonVisitorKey,
            clientIp,
            occurredAt: now,
            timeZone,
          });

          // 3. Atomic conditional write on existing expired dedupe state (upsert: false).
          // Takes an exclusive WiredTiger doc lock; NEVER a no-op `$setOnInsert`.
          let counted = false;
          const claimedExisting = await QrScanDedupeStateModel.findOneAndUpdate(
            {
              businessId,
              dedupeKey,
              lastCountedAt: { $lte: cutoff },
            },
            {
              $set: {
                lastCountedAt: now,
                expiresAt,
              },
            },
            {
              upsert: false,
              new: true,
              session,
            }
          );

          if (claimedExisting) {
            counted = true;
          } else {
            // Check whether an unexpired rolling window exists (even if TTL hasn't purged expired docs)
            const currentState = await applySession(
              QrScanDedupeStateModel.findOne({ businessId, dedupeKey }),
              session
            );

            if (currentState) {
              // Unexpired rolling window: suppress WITHOUT extending `lastCountedAt` or `expiresAt`
              counted = false;
            } else {
              // First-ever visit OR concurrent TTL deletion: insert atomically under unique index.
              // A concurrent creator triggers E11000 -> aborts tx -> retried cleanly in fresh tx.
              await QrScanDedupeStateModel.create(
                [
                  {
                    businessId,
                    dedupeKey,
                    lastCountedAt: now,
                    expiresAt,
                  },
                ],
                { session }
              );
              counted = true;
            }
          }

          // 4. Persist event record (counted or suppressed) inside the exact same transaction.
          // If this fails, the transaction rolls back `qr_scan_dedupe_state` automatically.
          await QrScanEventModel.create(
            [
              {
                businessId,
                occurredAt: now,
                source,
                clientEventId,
                counted,
                dailyVisitorHash,
                notificationState: counted ? "pending" : "not_applicable",
              },
            ],
            { session }
          );

          return {
            accepted: true,
            counted,
            isNew: counted,
          };
        });
      } catch (err) {
        // Caught strictly OUTSIDE the aborted transaction (never continues using an aborted session)
        if (isClientEventDuplicateKeyError(err)) {
          return {
            accepted: true,
            counted: false,
            isNew: false,
          };
        }
        if (isDedupeStateDuplicateKeyError(err) && attempt < MAX_SCAN_TX_RETRIES) {
          continue;
        }
        throw err;
      }
    }

    throw new AppError(
      "Unable to record scan right now due to concurrent activity. Please retry.",
      HTTP_STATUS.CONFLICT,
      { code: "SCAN_CONFLICT" }
    );
  }

  return {
    resolveEligibleBusinessByToken,
    recordQrScan,
  };
}
