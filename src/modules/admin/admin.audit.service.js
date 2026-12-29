import mongoose from "mongoose";
import { AuditLog } from "../../models/AuditLog.js";

const FORBIDDEN_METADATA_KEYS = new Set([
  "password",
  "token",
  "accesstoken",
  "refreshtoken",
  "tokenhash",
  "otp",
  "otphash",
  "pass",
  "smtppass",
  "apikey",
  "email",
  "mobile",
  "businessphone",
  "whatsappnumber",
  "qrcodevalue",
  "qrpayload",
  "qrtoken",
  "homeaddress",
  "homemapurl",
  "latitude",
  "longitude",
  "postalcode",
  "lat",
  "lng",
  "coordinates",
]);

const MAX_METADATA_DEPTH = 10;

function sanitizeMetadataValue(value, seen, depth) {
  if (value === null || value === undefined) return value;
  if (typeof value !== "object") return value;
  if (value instanceof Date) return new Date(value.getTime());
  if (depth >= MAX_METADATA_DEPTH) return "[MaxDepth]";
  if (seen.has(value)) return "[Circular]";

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeMetadataValue(item, seen, depth + 1));
    }

    const clean = {};
    for (const [key, nestedValue] of Object.entries(value)) {
      if (FORBIDDEN_METADATA_KEYS.has(key.toLowerCase())) continue;
      clean[key] = sanitizeMetadataValue(nestedValue, seen, depth + 1);
    }
    return clean;
  } finally {
    seen.delete(value);
  }
}

export function sanitizeMetadata(input) {
  if (!input || typeof input !== "object" || Array.isArray(input) || input instanceof Date) {
    return {};
  }
  return sanitizeMetadataValue(input, new WeakSet(), 0);
}

function formatAuditLog(doc) {
  return {
    id: doc._id.toString(),
    actorUserId: doc.actorUserId?.toString?.() || doc.actorUserId,
    actorRole: doc.actorRole,
    action: doc.action,
    targetType: doc.targetType,
    targetId: doc.targetId?.toString?.() || doc.targetId,
    reason: doc.reason || "",
    changedFields: Array.isArray(doc.changedFields) ? doc.changedFields : [],
    metadata: doc.metadata || {},
    requestId: doc.requestId || null,
    ip: doc.ip || null,
    createdAt: doc.createdAt || null,
  };
}

/**
 * Strictly append-only Audit Log service.
 * Exposes NO update or delete methods.
 * All writes MUST run within the caller's MongoDB transaction session (fail-closed).
 */
export function createAdminAuditService({ AuditLogModel = AuditLog } = {}) {
  async function recordAuditLog(
    {
      actorUserId,
      actorRole,
      action,
      targetType,
      targetId,
      reason = "",
      changedFields = [],
      metadata = {},
      requestId = null,
      ip = null,
    },
    { session } = {}
  ) {
    if (!session) {
      throw new Error("AuditLog writes require an active MongoDB transaction session");
    }

    const entry = {
      actorUserId,
      actorRole,
      action,
      targetType,
      targetId,
      reason,
      changedFields,
      metadata: sanitizeMetadata(metadata),
      requestId,
      ip,
    };

    // Array syntax is required by Mongoose when passing `{ session }` to `create()`
    const [created] = await AuditLogModel.create([entry], { session });
    return formatAuditLog(created);
  }

  async function listAuditLogs({
    action,
    actorUserId,
    targetType,
    targetId,
    from,
    to,
    page = 1,
    limit = 20,
  } = {}) {
    const filter = {};
    if (action) filter.action = action;
    if (targetType) filter.targetType = targetType;
    if (actorUserId) filter.actorUserId = new mongoose.Types.ObjectId(actorUserId);
    if (targetId) filter.targetId = new mongoose.Types.ObjectId(targetId);

    if (from || to) {
      filter.createdAt = {};
      if (from) filter.createdAt.$gte = from;
      if (to) filter.createdAt.$lte = to;
    }

    const skip = (page - 1) * limit;

    const [docs, total] = await Promise.all([
      AuditLogModel.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit).lean(),
      AuditLogModel.countDocuments(filter),
    ]);

    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

    return {
      logs: docs.map(formatAuditLog),
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasNextPage: page < totalPages,
        hasPrevPage: page > 1 && totalPages > 0,
      },
    };
  }

  return {
    recordAuditLog,
    listAuditLogs,
  };
}
