import { z } from "zod";
import { HTTP_STATUS, OTP_PURPOSE_LIST } from "../constants/domain.js";
import { AppError } from "../utils/AppError.js";
import { tryNormalizeEmail } from "../utils/email.js";
import { tryNormalizeIndianMobile } from "../utils/phone.js";

const emailSchema = z
  .string({ required_error: "Email address is required" })
  .trim()
  .refine((val) => tryNormalizeEmail(val) !== null, {
    message: "Please provide a valid email address",
  })
  .transform((val) => tryNormalizeEmail(val));

const optionalIndianMobileSchema = z
  .union([z.string(), z.undefined(), z.null()])
  .transform((val) => {
    if (val === undefined || val === null) return undefined;
    const trimmed = val.trim();
    return trimmed === "" ? undefined : trimmed;
  })
  .refine((val) => val === undefined || tryNormalizeIndianMobile(val) !== null, {
    message: "Please provide a valid 10-digit Indian mobile number",
  })
  .transform((val) => (val === undefined ? undefined : tryNormalizeIndianMobile(val)));

export const sendOtpSchema = z.object({
  email: emailSchema,
  purpose: z.enum(OTP_PURPOSE_LIST, {
    errorMap: () => ({ message: "Purpose must be either 'login' or 'registration'" }),
  }),
});

export const verifyOtpSchema = z.object({
  email: emailSchema,
  code: z
    .string({ required_error: "OTP code is required" })
    .trim()
    .regex(/^\d{6}$/, "OTP code must be exactly 6 digits"),
  purpose: z.enum(OTP_PURPOSE_LIST, {
    errorMap: () => ({ message: "Purpose must be either 'login' or 'registration'" }),
  }),
  // Optional unverified contact number collected during registration
  mobile: optionalIndianMobileSchema,
});

/**
 * Express middleware factory validating req.body with a Zod schema.
 * Strips unknown properties (e.g., client-supplied `role`, `status`, `mobileVerifiedAt`).
 *
 * @param {import("zod").ZodTypeAny} schema
 */
export function validateBody(schema) {
  return (req, _res, next) => {
    const result = schema.safeParse(req.body ?? {});

    if (!result.success) {
      const details = result.error.issues.map((issue) => ({
        field: issue.path.join(".") || "body",
        message: issue.message,
      }));

      return next(
        new AppError("Validation failed", HTTP_STATUS.BAD_REQUEST, {
          code: "VALIDATION_ERROR",
          details,
        })
      );
    }

    req.validatedBody = result.data;
    return next();
  };
}

/**
 * Express middleware factory validating req.query with a Zod schema.
 */
export function validateQuery(schema) {
  return (req, _res, next) => {
    const result = schema.safeParse(req.query ?? {});

    if (!result.success) {
      const details = result.error.issues.map((issue) => ({
        field: issue.path.join(".") || "query",
        message: issue.message,
      }));

      return next(
        new AppError("Invalid query parameters", HTTP_STATUS.BAD_REQUEST, {
          code: "VALIDATION_ERROR",
          details,
        })
      );
    }

    req.validatedQuery = result.data;
    return next();
  };
}

/**
 * Express middleware factory validating req.params with a Zod schema.
 */
export function validateParams(schema, errorCode = "INVALID_ID") {
  return (req, _res, next) => {
    const result = schema.safeParse(req.params ?? {});

    if (!result.success) {
      const details = result.error.issues.map((issue) => ({
        field: issue.path.join(".") || "params",
        message: issue.message,
      }));

      return next(
        new AppError("Invalid route parameter", HTTP_STATUS.BAD_REQUEST, {
          code: errorCode,
          details,
        })
      );
    }

    req.validatedParams = result.data;
    return next();
  };
}
