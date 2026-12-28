import mongoose from "mongoose";
import { COLLECTIONS } from "../constants/domain.js";

/**
 * Refresh token session metadata (`refresh_tokens` collection).
 * Stores ONLY cryptographic hashes (HMAC-SHA256 / SHA-256), never raw tokens.
 * Supports rotation and reuse detection via `familyId` and `replacedByTokenId`.
 */
const refreshTokenSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    familyId: {
      type: String,
      required: true,
      index: true,
    },
    tokenHash: {
      type: String,
      required: true,
      unique: true,
    },
    expiresAt: {
      type: Date,
      required: true,
    },
    revokedAt: {
      type: Date,
      default: null,
    },
    revokedReason: {
      type: String,
      enum: [
        "rotated",
        "logout",
        "reuse_detected",
        "expired",
        "account_blocked",
        "session_invalid",
      ],
      default: null,
    },
    reuseDetectedAt: {
      type: Date,
      default: null,
    },
    replacedByTokenId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "RefreshToken",
      default: null,
    },
    lastUsedAt: {
      type: Date,
      default: null,
    },
  },
  {
    collection: COLLECTIONS.REFRESH_TOKENS,
    timestamps: { createdAt: true, updatedAt: false },
    versionKey: false,
  }
);

refreshTokenSchema.index({ userId: 1, revokedAt: 1 });
// Automatic MongoDB TTL cleanup after token expiration
refreshTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const RefreshToken =
  mongoose.models.RefreshToken || mongoose.model("RefreshToken", refreshTokenSchema);
