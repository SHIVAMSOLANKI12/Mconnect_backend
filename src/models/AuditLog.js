import mongoose from "mongoose";
import { COLLECTIONS, USER_ROLE_LIST } from "../constants/domain.js";
import { AUDIT_ACTION_LIST, AUDIT_TARGET_TYPE_LIST } from "../modules/admin/admin.constants.js";

/**
 * Append-only audit log (`audit_logs` collection).
 * Records administrative mutations without storing passwords, tokens, OTP hashes,
 * homeAddress, homeMapUrl, email, or mobile values inside metadata.
 */
const auditLogSchema = new mongoose.Schema(
  {
    actorUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      immutable: true,
    },
    actorRole: {
      type: String,
      enum: USER_ROLE_LIST,
      required: true,
      immutable: true,
    },
    action: {
      type: String,
      enum: AUDIT_ACTION_LIST,
      required: true,
      immutable: true,
    },
    targetType: {
      type: String,
      enum: AUDIT_TARGET_TYPE_LIST,
      required: true,
      immutable: true,
    },
    targetId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      immutable: true,
    },
    reason: {
      type: String,
      trim: true,
      maxlength: 300,
      default: "",
      immutable: true,
    },
    changedFields: {
      type: [String],
      default: [],
      immutable: true,
    },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: () => ({}),
      immutable: true,
    },
    requestId: {
      type: String,
      default: null,
      immutable: true,
    },
    ip: {
      type: String,
      default: null,
      immutable: true,
    },
  },
  {
    collection: COLLECTIONS.AUDIT_LOGS,
    timestamps: { createdAt: true, updatedAt: false },
    versionKey: false,
    toJSON: {
      transform(_doc, ret) {
        ret.id = ret._id.toString();
        delete ret._id;
        return ret;
      },
    },
  }
);

auditLogSchema.index({ createdAt: -1 });
auditLogSchema.index({ targetType: 1, targetId: 1, createdAt: -1 });
auditLogSchema.index({ actorUserId: 1, createdAt: -1 });
auditLogSchema.index({ action: 1, createdAt: -1 });

// Strictly append-only: reject update, replace, and delete operations at the Mongoose layer
const IMMUTABLE_QUERY_ONLY_OPS = [
  "updateMany",
  "findOneAndUpdate",
  "replaceOne",
  "deleteMany",
  "findOneAndDelete",
];

const IMMUTABLE_DUAL_OPS = ["updateOne", "deleteOne"];

// Mongoose 9 removed callback `next()` in pre middleware; throwing synchronously blocks mutation ops
function blockAuditLogMutation() {
  const err = new Error("AuditLog is append-only and cannot be modified or deleted");
  err.name = "AuditLogImmutableError";
  throw err;
}

for (const op of IMMUTABLE_QUERY_ONLY_OPS) {
  auditLogSchema.pre(op, blockAuditLogMutation);
}

for (const op of IMMUTABLE_DUAL_OPS) {
  auditLogSchema.pre(op, { query: true, document: true }, blockAuditLogMutation);
}

export const AuditLog = mongoose.models.AuditLog || mongoose.model("AuditLog", auditLogSchema);
