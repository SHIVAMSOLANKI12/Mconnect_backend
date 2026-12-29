import mongoose from "mongoose";
import {
  BUSINESS_CATEGORIES,
  CARD_THEMES,
  COLLECTIONS,
  INDORE_KSHETRAS,
  MEMBER_APPROVAL_STATUSES,
  MEMBER_APPROVAL_STATUS_LIST,
} from "../constants/domain.js";
import {
  createLocationMongooseSchema,
  stripPrivateLocationFields,
  validateMergedLocation,
} from "../utils/location.js";
import { MEMBER_CODE_REGEX } from "../utils/memberCode.js";

const httpUrlValidator = {
  validator(value) {
    if (!value) return true;
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
      if (parsed.username || parsed.password) return false;
      return true;
    } catch {
      return false;
    }
  },
  message: "URL must be a valid http:// or https:// URL without embedded credentials",
};

const businessSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      trim: true,
      maxlength: 150,
      default: "",
    },
    designation: {
      type: String,
      trim: true,
      maxlength: 120,
      default: "",
    },
    category: {
      type: String,
      enum: ["", ...BUSINESS_CATEGORIES],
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
      validate: httpUrlValidator,
    },
    website: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
      validate: httpUrlValidator,
    },
    products: {
      type: [
        {
          type: String,
          trim: true,
          maxlength: 80,
        },
      ],
      default: [],
      validate: {
        validator: (arr) => Array.isArray(arr) && arr.length <= 30,
        message: "Products list cannot exceed 30 items",
      },
    },
  },
  { _id: false }
);

const visibilitySchema = new mongoose.Schema(
  {
    showMobile: {
      type: Boolean,
      default: false,
    },
    showHomeAddress: {
      type: Boolean,
      default: false,
    },
    showBusinessInfo: {
      type: Boolean,
      default: true,
    },
    showProfilePhoto: {
      type: Boolean,
      default: true,
    },
  },
  { _id: false }
);

/**
 * Community Directory Member profile (`members` collection).
 * Kept strictly separate from authentication identity (`users`).
 * Never stores email credentials, passwords, tokens, OTP hashes, or RBAC roles.
 */
const memberSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      unique: true,
      immutable: true,
    },
    fullName: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 120,
    },
    gotra: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 80,
    },
    kshetra: {
      type: String,
      enum: INDORE_KSHETRAS,
      default: undefined,
    },
    // Structured location (Phase 5B). Private fields (postalCode, latitude, longitude)
    // are `select: false` and stripped by toJSON() and all public/admin allowlist projections.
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
    // Auto-generated immutable MConnect Member ID (`MC-YYYY-XXXXXX`, IST year).
    // Never repurposed from legacy official `abmmId`.
    memberCode: {
      type: String,
      trim: true,
      uppercase: true,
      immutable: true,
      default: undefined,
      match: [MEMBER_CODE_REGEX, "Member code must follow MC-YYYY-XXXXXX format"],
    },
    // Legacy optional official ABMM ID preserved read-only for existing records.
    abmmId: {
      type: String,
      trim: true,
      uppercase: true,
      maxlength: 50,
      default: undefined,
    },
    // Private optional contact number (excluded from default projections)
    mobile: {
      type: String,
      trim: true,
      default: undefined,
      select: false,
      match: [/^\+91[6-9]\d{9}$/, "Mobile must be a valid Indian E.164 number"],
    },
    // Private optional home address & map URL (excluded from default projections)
    homeAddress: {
      type: String,
      trim: true,
      maxlength: 300,
      default: "",
      select: false,
    },
    homeMapUrl: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
      select: false,
      validate: httpUrlValidator,
    },
    profilePhoto: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
      validate: httpUrlValidator,
    },
    cardTheme: {
      type: String,
      enum: CARD_THEMES,
      default: CARD_THEMES[0],
    },
    // Extensible business subdocument reserved for future business/shop modules
    business: {
      type: businessSchema,
      default: () => ({}),
    },
    visibility: {
      type: visibilitySchema,
      default: () => ({}),
    },
    // Directory moderation workflow — strictly separate from User.status (active/blocked)
    approvalStatus: {
      type: String,
      enum: MEMBER_APPROVAL_STATUS_LIST,
      default: MEMBER_APPROVAL_STATUSES.PENDING,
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
    // Internal concurrency-control counter for Phase 4.2 max-active-businesses enforcement.
    // Never exposed in owner, public, or admin API responses.
    activeBusinessCount: {
      type: Number,
      default: 0,
      min: 0,
      select: false,
    },
  },
  {
    collection: COLLECTIONS.MEMBERS,
    timestamps: true,
    versionKey: false,
    toJSON: {
      transform(_doc, ret) {
        ret.id = ret._id.toString();
        delete ret._id;
        // Fail-safe: never accidentally serialize internal/private fields via generic toJSON()
        delete ret.userId;
        delete ret.mobile;
        delete ret.homeAddress;
        delete ret.homeMapUrl;
        delete ret.approvalReviewedBy;
        delete ret.activeBusinessCount;
        stripPrivateLocationFields(ret);
        return ret;
      },
    },
  }
);

memberSchema.index({ memberCode: 1 }, { unique: true, sparse: true });
memberSchema.index({ abmmId: 1 }, { unique: true, sparse: true });
memberSchema.index({ kshetra: 1, "business.category": 1 });
memberSchema.index({ approvalStatus: 1, kshetra: 1, "business.category": 1 });
memberSchema.index({ approvalStatus: 1, "location.city": 1, "location.state": 1 });
memberSchema.index({ "location.city": 1, "location.area": 1 });
memberSchema.index({ gotra: 1, kshetra: 1 });
memberSchema.index({ fullName: 1 });
memberSchema.index({ createdAt: -1 });

/**
 * Projection string for owner-scoped queries (includes private fields for the authenticated owner).
 */
export const OWNER_MEMBER_PROJECTION =
  "+mobile +homeAddress +homeMapUrl +location.postalCode +location.latitude +location.longitude";

/**
 * Safe default projection string for public directory queries (excludes private fields).
 */
export const PUBLIC_MEMBER_PROJECTION =
  "-userId -mobile -homeAddress -homeMapUrl -location.postalCode -location.latitude -location.longitude -location.source";

export const Member = mongoose.models.Member || mongoose.model("Member", memberSchema);
