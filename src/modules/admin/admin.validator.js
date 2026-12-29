import { z } from "zod";
import {
  BUSINESS_CATEGORIES,
  CARD_THEMES,
  INDORE_KSHETRAS,
  MEMBER_APPROVAL_STATUS_LIST,
  USER_STATUS_LIST,
} from "../../constants/domain.js";
import {
  ADMIN_MEMBER_SORT_FIELDS,
  ADMIN_MEMBER_SORT_ORDERS,
  AUDIT_ACTION_LIST,
  AUDIT_TARGET_TYPE_LIST,
} from "./admin.constants.js";
import {
  coarseLocationPatchSchema,
  locationFilterQueryField,
} from "../../utils/location.js";

function sanitizeText(value) {
  return value.replace(/[\u0000-\u001F\u007F]/g, "").trim();
}

function isValidHttpUrl(value) {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    return true;
  } catch {
    return false;
  }
}

const cleanRequiredString = (fieldName, min, max) =>
  z
    .string({
      error: (issue) =>
        issue.input === undefined ? `${fieldName} is required` : `${fieldName} must be a string`,
    })
    .transform(sanitizeText)
    .refine((val) => val.length >= min, {
      message: `${fieldName} must be at least ${min} characters`,
    })
    .refine((val) => val.length <= max, {
      message: `${fieldName} cannot exceed ${max} characters`,
    });

const cleanOptionalString = (fieldName, max) =>
  z
    .string()
    .transform(sanitizeText)
    .refine((val) => val.length <= max, {
      message: `${fieldName} cannot exceed ${max} characters`,
    });

const optionalHttpUrl = (fieldName) =>
  z
    .string()
    .transform(sanitizeText)
    .refine((val) => val.length <= 500, {
      message: `${fieldName} cannot exceed 500 characters`,
    })
    .refine((val) => val === "" || isValidHttpUrl(val), {
      message: `${fieldName} must be a valid http:// or https:// URL`,
    });

const optionalAbmmId = z
  .union([z.string(), z.null()])
  .transform((val) => {
    if (val === null) return null;
    const cleaned = sanitizeText(val).toUpperCase();
    return cleaned === "" ? null : cleaned;
  })
  .refine((val) => val === null || (val.length >= 2 && val.length <= 50), {
    message: "ABMM ID must be between 2 and 50 characters",
  })
  .refine((val) => val === null || /^[A-Z0-9\-/]+$/.test(val), {
    message: "ABMM ID may only contain letters, numbers, hyphens, and slashes",
  });

const positiveIntQuery = (defaultValue, min, max, fieldLabel) =>
  z
    .string()
    .optional()
    .transform((val) => {
      if (val === undefined || val.trim() === "") return defaultValue;
      const trimmed = val.trim();
      if (!/^\d+$/.test(trimmed)) return Number.NaN;
      return Number(trimmed);
    })
    .refine((val) => Number.isInteger(val) && val >= min && val <= max, {
      message: `${fieldLabel} must be an integer between ${min} and ${max}`,
    });

const objectIdString = (label) =>
  z
    .string({
      error: (issue) =>
        issue.input === undefined ? `${label} is required` : `${label} must be a string`,
    })
    .trim()
    .regex(/^[a-fA-F0-9]{24}$/, `${label} must be a valid 24-character ObjectId`);

const isoDateQuery = (label) =>
  z
    .string()
    .trim()
    .refine((val) => !Number.isNaN(Date.parse(val)), {
      message: `${label} must be a valid ISO date string`,
    })
    .transform((val) => new Date(val));

export const adminMemberIdParamSchema = z.object({
  id: objectIdString("Member ID"),
});

export const adminListMembersQuerySchema = z
  .object({
    search: z
      .string()
      .transform(sanitizeText)
      .refine((val) => val.length <= 80, {
        message: "Search query cannot exceed 80 characters",
      })
      .optional(),
    gotra: z
      .string()
      .transform(sanitizeText)
      .refine((val) => val.length <= 80, {
        message: "Gotra filter cannot exceed 80 characters",
      })
      .optional(),
    kshetra: z.enum(INDORE_KSHETRAS).optional(),
    city: locationFilterQueryField("City", 100),
    state: locationFilterQueryField("State", 80),
    area: locationFilterQueryField("Area", 120),
    businessCategory: z.enum(BUSINESS_CATEGORIES).optional(),
    approvalStatus: z.enum(MEMBER_APPROVAL_STATUS_LIST).optional(),
    accountStatus: z.enum(USER_STATUS_LIST).optional(),
    page: positiveIntQuery(1, 1, 10000, "page"),
    limit: positiveIntQuery(20, 1, 50, "limit"),
    sortBy: z.enum(ADMIN_MEMBER_SORT_FIELDS).default("createdAt"),
    sortOrder: z.enum(ADMIN_MEMBER_SORT_ORDERS).default("desc"),
  })
  .strict();

export const adminApprovalSchema = z
  .object({
    decision: z.enum(["approved", "rejected"], {
      error: "Decision must be 'approved' or 'rejected'",
    }),
    reason: cleanOptionalString("Reason", 300).optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.decision === "rejected" && (!data.reason || data.reason.length < 3)) {
      ctx.addIssue({
        code: "custom",
        path: ["reason"],
        message: "A rejection reason (at least 3 characters) is required when rejecting a member",
      });
    }
  });

export const adminAccountStatusSchema = z
  .object({
    status: z.enum(USER_STATUS_LIST, {
      error: "Status must be 'active' or 'blocked'",
    }),
    reason: cleanOptionalString("Reason", 300).optional(),
  })
  .strict();

const adminBusinessSchema = z
  .object({
    name: cleanOptionalString("Business name", 150).optional(),
    designation: cleanOptionalString("Designation", 120).optional(),
    category: z.enum(["", ...BUSINESS_CATEGORIES]).optional(),
    address: cleanOptionalString("Business address", 300).optional(),
    mapUrl: optionalHttpUrl("Business map URL").optional(),
    website: optionalHttpUrl("Website URL").optional(),
    products: z
      .array(cleanRequiredString("Product name", 1, 80))
      .max(30, "Products list cannot exceed 30 items")
      .transform((items) => {
        const seen = new Set();
        const deduped = [];
        for (const item of items) {
          const key = item.toLowerCase();
          if (!seen.has(key)) {
            seen.add(key);
            deduped.push(item);
          }
        }
        return deduped;
      })
      .optional(),
  })
  .strict();

const adminVisibilitySchema = z
  .object({
    showMobile: z.boolean().optional(),
    showHomeAddress: z
      .boolean()
      .refine((val) => val === false, {
        message: "Home address must remain private and cannot be enabled for public display",
      })
      .optional(),
    showBusinessInfo: z.boolean().optional(),
    showProfilePhoto: z.boolean().optional(),
  })
  .strict();

/**
 * Strict Admin member-edit allowlist.
 * Explicitly excludes `mobile`, `homeAddress`, `homeMapUrl`, `userId`, `role`, `status`,
 * `email`, verification timestamps, and moderation fields.
 */
export const adminUpdateMemberSchema = z
  .object({
    fullName: cleanRequiredString("Full name", 2, 120).optional(),
    gotra: cleanRequiredString("Gotra", 2, 80).optional(),
    kshetra: z.enum(INDORE_KSHETRAS).optional(),
    location: coarseLocationPatchSchema.optional(),
    abmmId: optionalAbmmId.optional(),
    profilePhoto: optionalHttpUrl("Profile photo URL").optional(),
    cardTheme: z.enum(CARD_THEMES).optional(),
    business: adminBusinessSchema.optional(),
    visibility: adminVisibilitySchema.optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, {
    message: "Provide at least one permitted member field to update",
  });

export const adminAuditLogsQuerySchema = z
  .object({
    action: z.enum(AUDIT_ACTION_LIST).optional(),
    actorUserId: objectIdString("actorUserId").optional(),
    targetType: z.enum(AUDIT_TARGET_TYPE_LIST).optional(),
    targetId: objectIdString("targetId").optional(),
    from: isoDateQuery("from").optional(),
    to: isoDateQuery("to").optional(),
    page: positiveIntQuery(1, 1, 10000, "page"),
    limit: positiveIntQuery(20, 1, 50, "limit"),
  })
  .strict()
  .refine(
    (data) => !data.from || !data.to || data.from.getTime() <= data.to.getTime(),
    { message: "'from' date must be before or equal to 'to' date" }
  );
