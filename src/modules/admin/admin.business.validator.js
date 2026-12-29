import { z } from "zod";
import {
  BUSINESS_APPROVAL_STATUS_LIST,
  BUSINESS_CATEGORIES,
  INDORE_KSHETRAS,
} from "../../constants/domain.js";
import { isValidSafeHttpUrl } from "../business/business.constants.js";
import {
  businessHoursInputSchema,
  communityOfferInputSchema,
} from "../business/business.validator.js";
import {
  ADMIN_BUSINESS_ACCOUNT_STATUS_LIST,
  ADMIN_BUSINESS_SORT_FIELDS,
  ADMIN_MEMBER_SORT_ORDERS,
  BUSINESS_AUDIT_ACTION_LIST,
} from "./admin.constants.js";
import {
  coarseLocationPatchSchema,
  locationFilterQueryField,
} from "../../utils/location.js";

function sanitizeText(value) {
  return value.replace(/[\u0000-\u001F\u007F]/g, "").trim();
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

const optionalSafeHttpUrl = (fieldName) =>
  z
    .string()
    .transform(sanitizeText)
    .refine((val) => val.length <= 500, {
      message: `${fieldName} cannot exceed 500 characters`,
    })
    .refine((val) => val === "" || isValidSafeHttpUrl(val), {
      message: `${fieldName} must be a valid http:// or https:// URL without embedded credentials`,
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

const optionalBooleanQuery = (fieldLabel) =>
  z
    .string()
    .optional()
    .transform((val) => {
      if (val === undefined || val.trim() === "") return undefined;
      const normalized = val.trim().toLowerCase();
      if (normalized === "true") return true;
      if (normalized === "false") return false;
      return "__invalid__";
    })
    .refine((val) => val === undefined || typeof val === "boolean", {
      message: `${fieldLabel} must be 'true' or 'false'`,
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

export const adminBusinessIdParamSchema = z.object({
  id: objectIdString("Business ID"),
});

export const adminListBusinessesQuerySchema = z
  .object({
    search: z
      .string()
      .transform(sanitizeText)
      .refine((val) => val.length <= 80, {
        message: "Search query cannot exceed 80 characters",
      })
      .optional(),
    category: z.enum(BUSINESS_CATEGORIES).optional(),
    kshetra: z.enum(INDORE_KSHETRAS).optional(),
    city: locationFilterQueryField("City", 100),
    state: locationFilterQueryField("State", 80),
    area: locationFilterQueryField("Area", 120),
    approvalStatus: z.enum(BUSINESS_APPROVAL_STATUS_LIST).optional(),
    isActive: optionalBooleanQuery("isActive"),
    page: positiveIntQuery(1, 1, 10000, "page"),
    limit: positiveIntQuery(20, 1, 50, "limit"),
    sortBy: z.enum(ADMIN_BUSINESS_SORT_FIELDS).default("createdAt"),
    sortOrder: z.enum(ADMIN_MEMBER_SORT_ORDERS).default("desc"),
  })
  .strict();

export const adminBusinessApprovalSchema = z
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
        message: "A rejection reason (at least 3 characters) is required when rejecting a business",
      });
    }
  });

export const adminBusinessAccountStatusSchema = z
  .object({
    status: z.enum(ADMIN_BUSINESS_ACCOUNT_STATUS_LIST, {
      error: "Status must be 'active' or 'archived'",
    }),
    reason: cleanOptionalString("Reason", 300).optional(),
  })
  .strict();

const adminBusinessVisibilitySchema = z
  .object({
    showBusinessPhone: z.boolean().optional(),
    showWhatsappNumber: z.boolean().optional(),
    showAddress: z.boolean().optional(),
  })
  .strict();

const adminProductsSchema = z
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
  });

/**
 * Strict Admin business-edit allowlist.
 * Explicitly excludes ownership IDs, reviewer metadata, moderation state, archive state,
 * phone/WhatsApp (consistent with Phase 3.4 mobile policy), QR, counters, and migration fields.
 */
export const adminUpdateBusinessSchema = z
  .object({
    name: cleanRequiredString("Business name", 2, 150).optional(),
    designation: cleanOptionalString("Designation", 120).optional(),
    category: z.enum(BUSINESS_CATEGORIES).optional(),
    kshetra: z.enum(INDORE_KSHETRAS).optional(),
    location: coarseLocationPatchSchema.optional(),
    description: cleanOptionalString("Description", 600).optional(),
    address: cleanOptionalString("Business address", 300).optional(),
    mapUrl: optionalSafeHttpUrl("Business map URL").optional(),
    website: optionalSafeHttpUrl("Website URL").optional(),
    logoUrl: optionalSafeHttpUrl("Logo URL").optional(),
    products: adminProductsSchema.optional(),
    visibility: adminBusinessVisibilitySchema.optional(),
    businessHours: businessHoursInputSchema.optional(),
    communityOffer: communityOfferInputSchema.optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, {
    message: "Provide at least one permitted business field to update",
  });

export const adminBusinessAuditLogsQuerySchema = z
  .object({
    action: z.enum(BUSINESS_AUDIT_ACTION_LIST).optional(),
    actorUserId: objectIdString("actorUserId").optional(),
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

/**
 * Schema for DELETE /api/v1/admin/businesses/:id/qr.
 * Matches existing optional-reason pattern (e.g. account-status) while rejecting unknown keys.
 */
export const adminRevokeQrSchema = z
  .object({
    reason: cleanOptionalString("Reason", 300).optional(),
  })
  .strict();
