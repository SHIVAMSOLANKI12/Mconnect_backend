import mongoose from "mongoose";
import {
  BUSINESS_APPROVAL_STATUSES,
  BUSINESS_APPROVAL_STATUS_LIST,
  BUSINESS_CATEGORIES,
  COLLECTIONS,
  INDORE_KSHETRAS,
} from "../constants/domain.js";
import {
  BUSINESS_HOURS_TIMEZONE,
  BUSINESS_HOURS_TIME_REGEX,
  COUPON_CODE_REGEX,
  isValidSafeHttpUrl,
  validateMergedBusinessHours,
  validateMergedCommunityOffer,
} from "../modules/business/business.constants.js";
import {
  createLocationMongooseSchema,
  stripPrivateLocationFields,
  validateMergedLocation,
} from "../utils/location.js";

const safeHttpUrlValidator = {
  validator(value) {
    if (!value) return true;
    return isValidSafeHttpUrl(value);
  },
  message: "URL must be a valid http:// or https:// URL without embedded credentials",
};

/**
 * Normalizes `products` before Mongoose validation (matches Zod behavior):
 * - Trims string entries.
 * - Preserves oversized arrays (> 30) so the max-30 validator rejects them.
 * - Preserves empty/whitespace strings (trimmed to "") so minlength validation rejects them.
 * - Deduplicates non-empty strings case-insensitively while preserving first occurrence.
 */
function normalizeBusinessProducts(arr) {
  if (!Array.isArray(arr)) return arr;
  if (arr.length > 30) return arr;

  const seen = new Set();
  const deduped = [];
  for (const item of arr) {
    if (typeof item !== "string") {
      deduped.push(item);
      continue;
    }
    const trimmed = item.trim();
    if (trimmed.length === 0) {
      deduped.push(trimmed);
      continue;
    }
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(trimmed);
    }
  }
  return deduped;
}

const businessVisibilitySchema = new mongoose.Schema(
  {
    showBusinessPhone: {
      type: Boolean,
      default: false,
    },
    showWhatsappNumber: {
      type: Boolean,
      default: false,
    },
    showAddress: {
      type: Boolean,
      default: true,
    },
  },
  { _id: false }
);

const businessNotificationPreferencesSchema = new mongoose.Schema(
  {
    qrScanAlertsEnabled: {
      type: Boolean,
      default: false,
    },
    qrScanAlertFrequency: {
      type: String,
      enum: ["cooldown", "daily_digest"],
      default: "cooldown",
    },
    cooldownMinutes: {
      type: Number,
      default: 60,
      min: 15,
      max: 1440,
      validate: {
        validator: Number.isInteger,
        message: "cooldownMinutes must be an integer",
      },
    },
  },
  { _id: false }
);

const dayTimeValidator = {
  validator(value) {
    if (value === null || value === undefined) return true;
    return typeof value === "string" && BUSINESS_HOURS_TIME_REGEX.test(value);
  },
  message: "Time must be in strict 24-hour HH:mm format or null",
};

const dayHoursSchema = new mongoose.Schema(
  {
    isClosed: {
      type: Boolean,
      default: true,
    },
    openTime: {
      type: String,
      default: null,
      validate: dayTimeValidator,
    },
    closeTime: {
      type: String,
      default: null,
      validate: dayTimeValidator,
    },
  },
  { _id: false }
);

const businessHoursSchema = new mongoose.Schema(
  {
    timezone: {
      type: String,
      enum: [BUSINESS_HOURS_TIMEZONE],
      default: BUSINESS_HOURS_TIMEZONE,
      required: true,
    },
    days: {
      monday: { type: dayHoursSchema, default: () => ({ isClosed: true, openTime: null, closeTime: null }) },
      tuesday: { type: dayHoursSchema, default: () => ({ isClosed: true, openTime: null, closeTime: null }) },
      wednesday: { type: dayHoursSchema, default: () => ({ isClosed: true, openTime: null, closeTime: null }) },
      thursday: { type: dayHoursSchema, default: () => ({ isClosed: true, openTime: null, closeTime: null }) },
      friday: { type: dayHoursSchema, default: () => ({ isClosed: true, openTime: null, closeTime: null }) },
      saturday: { type: dayHoursSchema, default: () => ({ isClosed: true, openTime: null, closeTime: null }) },
      sunday: { type: dayHoursSchema, default: () => ({ isClosed: true, openTime: null, closeTime: null }) },
    },
  },
  { _id: false }
);

const communityOfferSchema = new mongoose.Schema(
  {
    enabled: {
      type: Boolean,
      default: false,
    },
    title: {
      type: String,
      trim: true,
      maxlength: 80,
      default: "",
    },
    description: {
      type: String,
      trim: true,
      maxlength: 300,
      default: "",
    },
    discountPercent: {
      type: Number,
      default: null,
      min: 1,
      max: 100,
      validate: {
        validator(value) {
          if (value === null || value === undefined) return true;
          return Number.isInteger(value);
        },
        message: "discountPercent must be an integer between 1 and 100 or null",
      },
    },
    couponCode: {
      type: String,
      trim: true,
      uppercase: true,
      maxlength: 30,
      default: "",
      validate: {
        validator(value) {
          if (!value) return true;
          return COUPON_CODE_REGEX.test(value);
        },
        message: "couponCode must be 3-30 uppercase letters, digits, hyphens, or underscores",
      },
    },
  },
  { _id: false }
);

/**
 * Community Business / Vyapar listing (`businesses` collection).
 * One `Member` / `User` may own multiple businesses (max 10 active).
 * Kept strictly separate from `User` auth identity and `Member.business` legacy subdocument.
 */
const businessSchema = new mongoose.Schema(
  {
    ownerUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      immutable: true,
    },
    ownerMemberId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Member",
      required: true,
      immutable: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 150,
    },
    designation: {
      type: String,
      trim: true,
      maxlength: 120,
      default: "",
    },
    category: {
      type: String,
      required: true,
      enum: BUSINESS_CATEGORIES,
    },
    kshetra: {
      type: String,
      enum: INDORE_KSHETRAS,
      default: undefined,
    },
    // Independent business structured location (Phase 5B).
    // Private fields (postalCode, latitude, longitude) are `select: false` and stripped everywhere public/admin.
    location: {
      type: createLocationMongooseSchema(),
      default: undefined,
      validate: {
        validator(value) {
          if (value === undefined || value === null) return true;
          return validateMergedLocation(value).length === 0;
        },
        message: "Invalid structured location",
      },
    },
    description: {
      type: String,
      trim: true,
      maxlength: 600,
      default: "",
    },
    address: {
      type: String,
      trim: true,
      maxlength: 300,
      default: "",
    },
    mapUrl: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
      validate: safeHttpUrlValidator,
    },
    website: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
      validate: safeHttpUrlValidator,
    },
    logoUrl: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
      validate: safeHttpUrlValidator,
    },
    products: {
      type: [
        {
          type: String,
          required: [true, "Product name is required"],
          trim: true,
          minlength: [1, "Product name must be at least 1 character"],
          maxlength: [80, "Product name cannot exceed 80 characters"],
        },
      ],
      default: [],
      set: normalizeBusinessProducts,
      validate: [
        {
          validator: (arr) => Array.isArray(arr) && arr.length <= 30,
          message: "Products list cannot exceed 30 items",
        },
        {
          validator: (arr) =>
            Array.isArray(arr) &&
            arr.every(
              (item) => typeof item === "string" && item.trim().length >= 1 && item.trim().length <= 80
            ),
          message: "Each product must be a non-empty string up to 80 characters",
        },
        {
          validator: (arr) => {
            if (!Array.isArray(arr)) return false;
            const seen = new Set();
            for (const item of arr) {
              if (typeof item !== "string") return false;
              const key = item.trim().toLowerCase();
              if (seen.has(key)) return false;
              seen.add(key);
            }
            return true;
          },
          message: "Products list must not contain case-insensitive duplicates",
        },
      ],
    },
    // Business-specific contact fields — strictly separate from User/Member personal mobile.
    // Hidden from default queries (`select: false`) and generic `toJSON()`.
    businessPhone: {
      type: String,
      trim: true,
      default: undefined,
      select: false,
      match: [/^\+91[6-9]\d{9}$/, "Business phone must be a valid Indian E.164 number"],
    },
    whatsappNumber: {
      type: String,
      trim: true,
      default: undefined,
      select: false,
      match: [/^\+91[6-9]\d{9}$/, "WhatsApp number must be a valid Indian E.164 number"],
    },
    visibility: {
      type: businessVisibilitySchema,
      default: () => ({}),
    },
    // Optional 7-day business hours schedule (IST). Undefined/null means "not provided".
    businessHours: {
      type: businessHoursSchema,
      default: undefined,
      validate: {
        validator(value) {
          if (value === undefined || value === null) return true;
          return validateMergedBusinessHours(value).length === 0;
        },
        message: "Invalid businessHours schedule",
      },
    },
    // Optional informational community discount/offer (no payment or checkout logic).
    // Public APIs must expose ONLY when enabled === true via explicit allowlist.
    communityOffer: {
      type: communityOfferSchema,
      default: undefined,
      validate: {
        validator(value) {
          if (value === undefined || value === null) return true;
          return validateMergedCommunityOffer(value).length === 0;
        },
        message: "Invalid communityOffer configuration",
      },
    },
    // Optional owner notification preferences (Phase 5.3). Hidden from public APIs & default toJSON().
    notificationPreferences: {
      type: businessNotificationPreferencesSchema,
      default: undefined,
      select: false,
    },
    // Backend-controlled primary flag (not client-writable in Phase 4.2)
    isPrimary: {
      type: Boolean,
      default: false,
    },
    // Soft-archive lifecycle preserves audit references & future QR scan history
    isActive: {
      type: Boolean,
      default: true,
    },
    archivedAt: {
      type: Date,
      default: null,
    },
    // Directory moderation workflow — separate from User.status and Member.approvalStatus
    approvalStatus: {
      type: String,
      enum: BUSINESS_APPROVAL_STATUS_LIST,
      default: BUSINESS_APPROVAL_STATUSES.PENDING,
      required: true,
    },
    approvalReviewedAt: {
      type: Date,
      default: null,
    },
    approvalReviewedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    rejectionReason: {
      type: String,
      trim: true,
      maxlength: 300,
      default: "",
    },
    resubmittedAt: {
      type: Date,
      default: null,
    },
    // Reserved optional fields for future QR scanning & Member.business backfill
    qrCodeValue: {
      type: String,
      trim: true,
      default: undefined,
      select: false,
    },
    migratedFromMemberId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Member",
      default: undefined,
    },
  },
  {
    collection: COLLECTIONS.BUSINESSES,
    timestamps: true,
    versionKey: false,
    toJSON: {
      transform(_doc, ret) {
        ret.id = ret._id.toString();
        delete ret._id;
        // Fail-safe: never accidentally leak internal ownership, contact, or reviewer fields
        delete ret.ownerUserId;
        delete ret.ownerMemberId;
        delete ret.businessPhone;
        delete ret.whatsappNumber;
        delete ret.approvalReviewedBy;
        delete ret.migratedFromMemberId;
        delete ret.qrCodeValue;
        delete ret.notificationPreferences;
        // Fail-safe: never leak disabled/draft community offers through generic toJSON()
        if (!ret.communityOffer || ret.communityOffer.enabled !== true) {
          delete ret.communityOffer;
        }
        stripPrivateLocationFields(ret);
        return ret;
      },
    },
  }
);

// Owner & public directory indexes
businessSchema.index({ ownerUserId: 1, isActive: 1, createdAt: -1 });
businessSchema.index({ ownerMemberId: 1, isActive: 1 });
businessSchema.index({ approvalStatus: 1, isActive: 1, archivedAt: 1, createdAt: -1 });
businessSchema.index({ approvalStatus: 1, isActive: 1, kshetra: 1, category: 1, createdAt: -1 });
businessSchema.index({ approvalStatus: 1, isActive: 1, "location.city": 1, "location.state": 1, category: 1, createdAt: -1 });
businessSchema.index({ approvalStatus: 1, isActive: 1, "location.city": 1, "location.area": 1 });
businessSchema.index({ approvalStatus: 1, isActive: 1, category: 1, name: 1 });
businessSchema.index({ approvalStatus: 1, isActive: 1, name: 1 });
businessSchema.index({ approvalStatus: 1, isActive: 1, products: 1 });
// Sparse unique hooks for future QR scanning (Phase 5) & optional idempotent backfill
businessSchema.index({ qrCodeValue: 1 }, { unique: true, sparse: true });
businessSchema.index({ migratedFromMemberId: 1 }, { unique: true, sparse: true });

/**
 * Projection string for authenticated owner-scoped queries.
 */
export const OWNER_BUSINESS_PROJECTION =
  "+businessPhone +whatsappNumber +location.postalCode +location.latitude +location.longitude";

export const Business =
  mongoose.models.Business || mongoose.model("Business", businessSchema);
