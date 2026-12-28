import { z } from "zod";
import { BUSINESS_CATEGORIES, INDORE_KSHETRAS } from "../../constants/domain.js";
import { tryNormalizeIndianMobile } from "../../utils/phone.js";
import {
  BUSINESS_OWNER_SORT_FIELDS,
  BUSINESS_PUBLIC_SORT_FIELDS,
  BUSINESS_SORT_ORDERS,
  isValidSafeHttpUrl,
} from "./business.constants.js";

function sanitizeText(value) {
  return value.replace(/[\u0000-\u001F\u007F]/g, "").trim();
}

const cleanRequiredString = (fieldName, min, max) =>
  z
    .string({ required_error: `${fieldName} is required` })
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

const optionalBusinessPhone = (fieldName) =>
  z
    .union([z.string(), z.null()])
    .transform((val) => {
      if (val === null) return null;
      const cleaned = sanitizeText(val);
      return cleaned === "" ? null : cleaned;
    })
    .refine((val) => val === null || tryNormalizeIndianMobile(val) !== null, {
      message: `${fieldName} must be a valid 10-digit Indian phone number`,
    })
    .transform((val) => (val === null ? null : tryNormalizeIndianMobile(val)));

const productsSchema = z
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

const businessVisibilitySchema = z
  .object({
    showBusinessPhone: z.boolean().optional(),
    showWhatsappNumber: z.boolean().optional(),
    showAddress: z.boolean().optional(),
  })
  .strict();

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

const booleanQuery = (defaultValue, fieldLabel) =>
  z
    .string()
    .optional()
    .transform((val) => {
      if (val === undefined || val.trim() === "") return defaultValue;
      const normalized = val.trim().toLowerCase();
      if (normalized === "true") return true;
      if (normalized === "false") return false;
      return "__invalid__";
    })
    .refine((val) => typeof val === "boolean", {
      message: `${fieldLabel} must be 'true' or 'false'`,
    });

/**
 * Route parameter schema for `/api/v1/businesses/mine/:id*`.
 */
export const businessIdParamSchema = z.object({
  id: z
    .string({ required_error: "Business ID is required" })
    .trim()
    .regex(/^[a-fA-F0-9]{24}$/, "Business ID must be a valid 24-character ObjectId"),
});

/**
 * Schema for POST /api/v1/businesses.
 * `.strict()` rejects ownership, role, status, approval, archive, primary, QR, and migration fields.
 */
export const createBusinessSchema = z
  .object({
    name: cleanRequiredString("Business name", 2, 150),
    designation: cleanOptionalString("Designation", 120).optional(),
    category: z.enum(BUSINESS_CATEGORIES, {
      errorMap: () => ({
        message: `Category must be one of: ${BUSINESS_CATEGORIES.join(", ")}`,
      }),
    }),
    kshetra: z.enum(INDORE_KSHETRAS, {
      errorMap: () => ({
        message: `Kshetra must be one of: ${INDORE_KSHETRAS.join(", ")}`,
      }),
    }),
    description: cleanOptionalString("Description", 600).optional(),
    address: cleanOptionalString("Business address", 300).optional(),
    mapUrl: optionalSafeHttpUrl("Business map URL").optional(),
    website: optionalSafeHttpUrl("Website URL").optional(),
    logoUrl: optionalSafeHttpUrl("Logo URL").optional(),
    products: productsSchema.optional(),
    businessPhone: optionalBusinessPhone("Business phone").optional(),
    whatsappNumber: optionalBusinessPhone("WhatsApp number").optional(),
    visibility: businessVisibilitySchema.optional(),
  })
  .strict();

/**
 * Schema for PATCH /api/v1/businesses/mine/:id.
 * `.strict()` rejects ownership, moderation, archive, primary, QR, and migration fields.
 */
export const updateBusinessSchema = z
  .object({
    name: cleanRequiredString("Business name", 2, 150).optional(),
    designation: cleanOptionalString("Designation", 120).optional(),
    category: z
      .enum(BUSINESS_CATEGORIES, {
        errorMap: () => ({
          message: `Category must be one of: ${BUSINESS_CATEGORIES.join(", ")}`,
        }),
      })
      .optional(),
    kshetra: z
      .enum(INDORE_KSHETRAS, {
        errorMap: () => ({
          message: `Kshetra must be one of: ${INDORE_KSHETRAS.join(", ")}`,
        }),
      })
      .optional(),
    description: cleanOptionalString("Description", 600).optional(),
    address: cleanOptionalString("Business address", 300).optional(),
    mapUrl: optionalSafeHttpUrl("Business map URL").optional(),
    website: optionalSafeHttpUrl("Website URL").optional(),
    logoUrl: optionalSafeHttpUrl("Logo URL").optional(),
    products: productsSchema.optional(),
    businessPhone: optionalBusinessPhone("Business phone").optional(),
    whatsappNumber: optionalBusinessPhone("WhatsApp number").optional(),
    visibility: businessVisibilitySchema.optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, {
    message: "Provide at least one business field to update",
  });

/**
 * Query schema for GET /api/v1/businesses/mine.
 */
export const listMyBusinessesQuerySchema = z
  .object({
    includeArchived: booleanQuery(false, "includeArchived"),
    page: positiveIntQuery(1, 1, 10000, "page"),
    limit: positiveIntQuery(20, 1, 50, "limit"),
    sortBy: z.enum(BUSINESS_OWNER_SORT_FIELDS).default("createdAt"),
    sortOrder: z.enum(BUSINESS_SORT_ORDERS).default("desc"),
  })
  .strict();

/**
 * Query schema for public GET /api/v1/businesses directory.
 * `.strict()` rejects unknown parameters and enforces strict sorting/length limits.
 */
export const listPublicBusinessesQuerySchema = z
  .object({
    search: z
      .string()
      .transform(sanitizeText)
      .refine((val) => val.length <= 80, {
        message: "Search query cannot exceed 80 characters",
      })
      .optional(),
    category: z
      .enum(BUSINESS_CATEGORIES, {
        errorMap: () => ({
          message: `Category must be one of: ${BUSINESS_CATEGORIES.join(", ")}`,
        }),
      })
      .optional(),
    kshetra: z
      .enum(INDORE_KSHETRAS, {
        errorMap: () => ({
          message: `Kshetra must be one of: ${INDORE_KSHETRAS.join(", ")}`,
        }),
      })
      .optional(),
    product: z
      .string()
      .transform(sanitizeText)
      .refine((val) => val.length <= 80, {
        message: "Product search cannot exceed 80 characters",
      })
      .optional(),
    page: positiveIntQuery(1, 1, 10000, "page"),
    limit: positiveIntQuery(20, 1, 50, "limit"),
    sortBy: z.enum(BUSINESS_PUBLIC_SORT_FIELDS).default("createdAt"),
    sortOrder: z.enum(BUSINESS_SORT_ORDERS).default("desc"),
  })
  .strict();

/**
 * Strict empty request body schema for explicit QR generation and regeneration.
 * Rejects client-supplied tokens, owner IDs, status, or any unexpected properties.
 */
export const emptyQrBodySchema = z.object({}).strict();
