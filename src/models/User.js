import mongoose from "mongoose";
import {
  COLLECTIONS,
  USER_ROLES,
  USER_ROLE_LIST,
  USER_STATUSES,
  USER_STATUS_LIST,
} from "../constants/domain.js";

/**
 * Authentication identity model (`users` collection).
 * Email is the verified authentication identifier (via Email OTP over Gmail SMTP / Nodemailer).
 * Mobile number may be collected as an unverified contact field (`mobileVerifiedAt` remains null).
 * Kept strictly separate from the future community directory profile (`members`).
 */
const userSchema = new mongoose.Schema(
  {
    email: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      lowercase: true,
      match: [/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/, "Email must be a valid email address"],
    },
    mobile: {
      type: String,
      trim: true,
      default: undefined,
      match: [/^\+91[6-9]\d{9}$/, "Mobile must be a valid Indian E.164 number"],
    },
    role: {
      type: String,
      enum: USER_ROLE_LIST,
      default: USER_ROLES.COMMUNITY_MEMBER,
      required: true,
    },
    status: {
      type: String,
      enum: USER_STATUS_LIST,
      default: USER_STATUSES.ACTIVE,
      required: true,
    },
    emailVerifiedAt: {
      type: Date,
      default: null,
    },
    mobileVerifiedAt: {
      type: Date,
      default: null,
    },
    lastLoginAt: {
      type: Date,
      default: null,
    },
  },
  {
    collection: COLLECTIONS.USERS,
    timestamps: true,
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

userSchema.index({ mobile: 1 }, { unique: true, sparse: true });
userSchema.index({ role: 1, status: 1 });

/**
 * Returns only fields safe to expose to authenticated clients.
 */
userSchema.methods.toSafeProfile = function toSafeProfile() {
  return {
    id: this._id.toString(),
    email: this.email,
    emailVerifiedAt: this.emailVerifiedAt || null,
    mobile: this.mobile || null,
    mobileVerifiedAt: this.mobileVerifiedAt || null,
    role: this.role,
    status: this.status,
  };
};

export const User = mongoose.models.User || mongoose.model("User", userSchema);
