import { z } from "zod";
import { BUSINESS_APPROVAL_STATUS_LIST } from "../../constants/domain.js";
import { ANALYTICS_PRESET_LIST } from "../scan/scan.constants.js";

const DATE_STRING_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export const ADMIN_QR_STATES = Object.freeze(["all", "scannable", "not_scannable", "no_qr"]);
export const ADMIN_QR_SORT_FIELDS = Object.freeze([
  "qualifiedVisits",
  "businessName",
  "lastVisitAt",
]);
export const ADMIN_QR_SORT_ORDERS = Object.freeze(["asc", "desc"]);

const positiveIntQuery = (defaultValue, min, max, label) =>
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
      message: `${label} must be an integer between ${min} and ${max}`,
    });

function validateRangeRefinement(data, ctx) {
  const hasPreset = data.preset !== undefined;
  const hasFrom = data.from !== undefined;
  const hasTo = data.to !== undefined;

  if (hasPreset && (hasFrom || hasTo)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["preset"],
      message: "Cannot combine 'preset' with custom 'from'/'to' date parameters",
    });
  }
  if (hasFrom !== hasTo) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [hasFrom ? "to" : "from"],
      message: "Both 'from' and 'to' dates are required when specifying a custom range",
    });
  }
}

export const adminQrDateRangeQuerySchema = z
  .object({
    preset: z.enum(ANALYTICS_PRESET_LIST).optional(),
    from: z
      .string()
      .trim()
      .regex(DATE_STRING_REGEX, "from must be in YYYY-MM-DD format")
      .optional(),
    to: z
      .string()
      .trim()
      .regex(DATE_STRING_REGEX, "to must be in YYYY-MM-DD format")
      .optional(),
  })
  .strict()
  .superRefine(validateRangeRefinement);

export const adminQrBusinessesQuerySchema = z
  .object({
    preset: z.enum(ANALYTICS_PRESET_LIST).optional(),
    from: z
      .string()
      .trim()
      .regex(DATE_STRING_REGEX, "from must be in YYYY-MM-DD format")
      .optional(),
    to: z
      .string()
      .trim()
      .regex(DATE_STRING_REGEX, "to must be in YYYY-MM-DD format")
      .optional(),
    page: positiveIntQuery(1, 1, 100, "page"),
    limit: positiveIntQuery(20, 1, 50, "limit"),
    search: z
      .string()
      .trim()
      .max(80, "Search query cannot exceed 80 characters")
      .transform((v) => v.replace(/[\u0000-\u001F\u007F]/g, "").trim())
      .optional(),
    status: z.enum(BUSINESS_APPROVAL_STATUS_LIST).optional(),
    qrState: z.enum(ADMIN_QR_STATES).default("all"),
    sortBy: z.enum(ADMIN_QR_SORT_FIELDS).default("qualifiedVisits"),
    sortOrder: z.enum(ADMIN_QR_SORT_ORDERS).default("desc"),
  })
  .strict()
  .superRefine(validateRangeRefinement);
