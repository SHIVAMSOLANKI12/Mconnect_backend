import { HTTP_STATUS } from "../constants/domain.js";
import { AppError } from "./AppError.js";

export const MEMBER_CODE_TIMEZONE = "Asia/Kolkata";
export const MEMBER_CODE_MAX_SEQUENCE = 999999;
export const MEMBER_CODE_REGEX = /^MC-\d{4}-\d{6}$/;

/**
 * Returns the 4-digit calendar year in Asia/Kolkata (IST) for a given timestamp.
 * Handles UTC->IST rollover cleanly (e.g. 2026-12-31T18:30:00Z => 2027).
 */
export function getIstYear(date = new Date()) {
  const target = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(target.getTime())) {
    throw new AppError("Invalid timestamp for Member ID year calculation", HTTP_STATUS.INTERNAL_SERVER_ERROR, {
      code: "MEMBER_CODE_INVALID_DATE",
    });
  }

  try {
    const yearStr = new Intl.DateTimeFormat("en-CA", {
      timeZone: MEMBER_CODE_TIMEZONE,
      year: "numeric",
    }).format(target);
    const parsed = Number(yearStr);
    if (Number.isInteger(parsed) && parsed >= 1000 && parsed <= 9999) {
      return parsed;
    }
  } catch {
    // Fallback to fixed UTC+05:30 offset if Intl timezone data is unavailable
  }

  const istDate = new Date(target.getTime() + (5 * 60 + 30) * 60 * 1000);
  return istDate.getUTCFullYear();
}

export function getMemberCodeCounterId(year) {
  if (!Number.isInteger(year) || year < 1000 || year > 9999) {
    throw new AppError("Invalid year for Member ID counter", HTTP_STATUS.INTERNAL_SERVER_ERROR, {
      code: "MEMBER_CODE_INVALID_YEAR",
    });
  }
  return `member_code_${year}`;
}

/**
 * Formats an immutable MConnect Member ID: `MC-YYYY-XXXXXX`.
 * Fails loudly on overflow instead of truncating or wrapping around.
 */
export function formatMemberCode(year, seq) {
  if (!Number.isInteger(year) || year < 1000 || year > 9999) {
    throw new AppError("Invalid year for Member ID formatting", HTTP_STATUS.INTERNAL_SERVER_ERROR, {
      code: "MEMBER_CODE_INVALID_YEAR",
    });
  }
  if (!Number.isInteger(seq) || seq < 1) {
    throw new AppError("Invalid sequence value for Member ID generation", HTTP_STATUS.INTERNAL_SERVER_ERROR, {
      code: "MEMBER_CODE_INVALID_SEQUENCE",
    });
  }
  if (seq > MEMBER_CODE_MAX_SEQUENCE) {
    throw new AppError(
      `MConnect Member ID sequence capacity exceeded for year ${year}`,
      HTTP_STATUS.CONFLICT,
      { code: "MEMBER_CODE_SEQUENCE_OVERFLOW" }
    );
  }
  return `MC-${year}-${String(seq).padStart(6, "0")}`;
}

export function isValidMemberCode(value) {
  return typeof value === "string" && MEMBER_CODE_REGEX.test(value);
}

export function extractDuplicateKeyFields(err) {
  return Object.keys(err?.keyPattern || err?.keyValue || {});
}

export function isMemberCodeDuplicateKeyError(err) {
  return err?.code === 11000 && extractDuplicateKeyFields(err).includes("memberCode");
}

export function isUserIdDuplicateKeyError(err) {
  return err?.code === 11000 && extractDuplicateKeyFields(err).includes("userId");
}

export function isTransientTransactionError(err) {
  if (!err) return false;
  if (typeof err.hasErrorLabel === "function" && err.hasErrorLabel("TransientTransactionError")) {
    return true;
  }
  if (Array.isArray(err.errorLabels) && err.errorLabels.includes("TransientTransactionError")) {
    return true;
  }
  // MongoDB WriteConflict error code
  return err.code === 112;
}
