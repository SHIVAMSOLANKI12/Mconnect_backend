import { z } from "zod";
import {
  BUSINESS_CATEGORIES,
  CARD_THEMES,
  INDORE_KSHETRAS,
} from "../constants/domain.js";
import {
  locationFilterQueryField,
  locationInputSchema,
  locationPatchSchema,
} from "../utils/location.js";
import { tryNormalizeIndianMobile } from "../utils/phone.js";

function sanitizeText(value) {
  // Trim outer whitespace and strip ASCII control characters
  return value.replace(/[\u0000-\u001F\u007F]/g, "").trim();
}

function isValidHttpUrl(value) {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    // Block embedded credentials in URLs (phishing / credential-leak vector)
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

const optionalMobile = z
  .union([z.string(), z.null()])
  .transform((val) => {
    if (val === null) return null;
    const cleaned = sanitizeText(val);
    return cleaned === "" ? null : cleaned;
  })
  .refine((val) => val === null || tryNormalizeIndianMobile(val) !== null, {
    message: "Please provide a valid 10-digit Indian mobile number",
  })
  .transform((val) => (val === null ? null : tryNormalizeIndianMobile(val)));

const businessInputSchema = z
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

const visibilityInputSchema = z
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
 * Schema for POST /api/v1/members/profile.
 * `.strict()` rejects unknown or forbidden fields (userId, role, status, email,
 * verification flags, client-supplied memberCode, and removed manual abmmId input).
 * Accepts structured `location` (new flow) OR legacy `kshetra` (older-client compatibility).
 */
export const createMemberProfileSchema = z
  .object({
    fullName: cleanRequiredString("Full name", 2, 120),
    gotra: cleanRequiredString("Gotra", 2, 80),
    kshetra: z
      .enum(INDORE_KSHETRAS, {
        error: `Kshetra must be one of: ${INDORE_KSHETRAS.join(", ")}`,
      })
      .optional(),
    location: locationInputSchema.optional(),
    mobile: optionalMobile.optional(),
    homeAddress: cleanOptionalString("Home address", 300).optional(),
    homeMapUrl: optionalHttpUrl("Home map URL").optional(),
    profilePhoto: optionalHttpUrl("Profile photo URL").optional(),
    cardTheme: z.enum(CARD_THEMES).optional(),
    business: businessInputSchema.optional(),
    visibility: visibilityInputSchema.optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (!data.location && !data.kshetra) {
      ctx.addIssue({
        code: "custom",
        path: ["location"],
        message: "Provide a structured location (country, state, city) or a legacy Kshetra",
      });
    }
  });

/**
 * Schema for PATCH /api/v1/members/profile.
 * `.strict()` prevents mass assignment and rejects forbidden fields loudly
 * (including client-supplied `memberCode` and manual `abmmId`).
 */
export const updateMemberProfileSchema = z
  .object({
    fullName: cleanRequiredString("Full name", 2, 120).optional(),
    gotra: cleanRequiredString("Gotra", 2, 80).optional(),
    kshetra: z
      .enum(INDORE_KSHETRAS, {
        error: `Kshetra must be one of: ${INDORE_KSHETRAS.join(", ")}`,
      })
      .optional(),
    location: locationPatchSchema.optional(),
    mobile: optionalMobile.optional(),
    homeAddress: cleanOptionalString("Home address", 300).optional(),
    homeMapUrl: optionalHttpUrl("Home map URL").optional(),
    profilePhoto: optionalHttpUrl("Profile photo URL").optional(),
    cardTheme: z.enum(CARD_THEMES).optional(),
    business: businessInputSchema.optional(),
    visibility: visibilityInputSchema.optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, {
    message: "Provide at least one profile field to update",
  });

export const MEMBER_SORT_FIELDS = Object.freeze([
  "fullName",
  "kshetra",
  "gotra",
  "createdAt",
]);

export const MEMBER_SORT_ORDERS = Object.freeze(["asc", "desc"]);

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

/**
 * Query schema for GET /api/v1/members (public community directory).
 * `.strict()` rejects unknown query parameters to keep the query allowlist airtight.
 */
export const listMembersQuerySchema = z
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
    kshetra: z
      .enum(INDORE_KSHETRAS, {
        error: `Kshetra must be one of: ${INDORE_KSHETRAS.join(", ")}`,
      })
      .optional(),
    city: locationFilterQueryField("City", 100),
    state: locationFilterQueryField("State", 80),
    area: locationFilterQueryField("Area", 120),
    businessCategory: z
      .enum(BUSINESS_CATEGORIES, {
        error: `Business category must be one of: ${BUSINESS_CATEGORIES.join(", ")}`,
      })
      .optional(),
    page: positiveIntQuery(1, 1, 10000, "page"),
    limit: positiveIntQuery(20, 1, 50, "limit"),
    sortBy: z.enum(MEMBER_SORT_FIELDS).default("createdAt"),
    sortOrder: z.enum(MEMBER_SORT_ORDERS).default("desc"),
  })
  .strict();

/**
 * Route parameter schema for GET /api/v1/members/:id.
 */
export const memberIdParamSchema = z.object({
  id: z
    .string({
      error: (issue) =>
        issue.input === undefined ? "Member ID is required" : "Member ID must be a string",
    })
    .trim()
    .regex(/^[a-fA-F0-9]{24}$/, "Member ID must be a valid 24-character ObjectId"),
});
