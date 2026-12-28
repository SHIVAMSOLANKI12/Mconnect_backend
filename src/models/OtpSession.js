import mongoose from "mongoose";
import {
  COLLECTIONS,
  OTP_PROVIDERS,
  OTP_PURPOSE_LIST,
  OTP_SESSION_STATUSES,
  OTP_SESSION_STATUS_LIST,
} from "../constants/domain.js";

/**
 * Email OTP session (`otp_sessions` collection).
 * Stores ONLY an HMAC-SHA256 hash of the 6-digit OTP (`otpHash`).
 * NEVER stores plaintext OTP codes.
 */
const otpSessionSchema = new mongoose.Schema(
  {
    email: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      match: [/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/, "Email must be a valid email address"],
    },
    purpose: {
      type: String,
      enum: OTP_PURPOSE_LIST,
      required: true,
    },
    provider: {
      type: String,
      enum: [OTP_PROVIDERS.SMTP],
      default: OTP_PROVIDERS.SMTP,
      required: true,
    },
    providerMessageId: {
      type: String,
      trim: true,
      default: null,
    },
    otpHash: {
      type: String,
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
    },
    status: {
      type: String,
      enum: OTP_SESSION_STATUS_LIST,
      default: OTP_SESSION_STATUSES.PENDING,
      required: true,
    },
    expiresAt: {
      type: Date,
      required: true,
    },
    verifiedAt: {
      type: Date,
      default: null,
    },
  },
  {
    collection: COLLECTIONS.OTP_SESSIONS,
    timestamps: { createdAt: true, updatedAt: false },
    versionKey: false,
  }
);

otpSessionSchema.index({ email: 1, purpose: 1, status: 1, createdAt: -1 });
otpSessionSchema.index({ email: 1, createdAt: -1 });
// F10: At most one concurrent in-flight OTP send reservation per normalized email
otpSessionSchema.index(
  { email: 1 },
  {
    unique: true,
    partialFilterExpression: { status: OTP_SESSION_STATUSES.RESERVING },
  }
);
// Automatic MongoDB TTL cleanup once expiresAt passes
otpSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const OtpSession =
  mongoose.models.OtpSession || mongoose.model("OtpSession", otpSessionSchema);
