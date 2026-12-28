import { z } from "zod";
import {
  ANALYTICS_PRESET_LIST,
  QR_SCAN_SOURCES,
  QR_SCAN_SOURCE_LIST,
  SCAN_HISTORY_DEFAULT_LIMIT,
  SCAN_HISTORY_MAX_LIMIT,
  SCAN_HISTORY_MAX_PAGE,
} from "./scan.constants.js";

const UUID_V4_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const DATE_STRING_REGEX = /^\d{4}-\d{2}-\d{2}$/;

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

function validateDateRangeRefinement(data, ctx) {
  const hasPreset = data.preset !== undefined;
  const hasFrom = data.from !== undefined;
  const hasTo = data.to !== undefined;

  if (hasPreset && (hasFrom || hasTo)) {
    ctx.addIssue({
      code: "custom",
      path: ["preset"],
      message: "Cannot combine 'preset' with custom 'from'/'to' date parameters",
    });
  }
  if (hasFrom !== hasTo) {
    ctx.addIssue({
      code: "custom",
      path: [hasFrom ? "to" : "from"],
      message: "Both 'from' and 'to' dates are required when specifying a custom range",
    });
  }
}

export const businessAnalyticsQuerySchema = z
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
  .superRefine(validateDateRangeRefinement);

export const updateNotificationPreferencesSchema = z
  .object({
    qrScanAlertsEnabled: z.boolean().optional(),
    qrScanAlertFrequency: z.enum(["cooldown", "daily_digest"]).optional(),
    cooldownMinutes: z
      .number()
      .int("cooldownMinutes must be an integer")
      .min(15, "cooldownMinutes must be at least 15")
      .max(1440, "cooldownMinutes cannot exceed 1440")
      .optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, {
    message: "Provide at least one notification preference field to update",
  });

export const businessScansQuerySchema = z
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
    source: z.enum(QR_SCAN_SOURCE_LIST).optional(),
    page: positiveIntQuery(1, 1, SCAN_HISTORY_MAX_PAGE, "page"),
    limit: positiveIntQuery(
      SCAN_HISTORY_DEFAULT_LIMIT,
      1,
      SCAN_HISTORY_MAX_LIMIT,
      "limit"
    ),
  })
  .strict()
  .superRefine(validateDateRangeRefinement);

/**
 * Strict validation schema for POST /api/v1/businesses/qr/:token/scan.
 * Rejects any unknown or server-controlled fields (businessId, ownerUserId,
 * visitorUserId, occurredAt, qrCodeValue, dedupeHash, isUniqueInWindow, etc.).
 */
export const recordQrScanSchema = z
  .object({
    clientEventId: z
      .string({
        error: (issue) =>
          issue.input === undefined
            ? "clientEventId is required"
            : "clientEventId must be a string",
      })
      .trim()
      .regex(UUID_V4_REGEX, "clientEventId must be a valid UUID v4")
      .transform((val) => val.toLowerCase()),
    source: z.enum(QR_SCAN_SOURCE_LIST).default(QR_SCAN_SOURCES.UNKNOWN),
    anonVisitorKey: z
      .string()
      .trim()
      .regex(UUID_V4_REGEX, "anonVisitorKey must be a valid UUID v4")
      .transform((val) => val.toLowerCase())
      .optional(),
  })
  .strict();
