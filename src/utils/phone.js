import { HTTP_STATUS } from "../constants/domain.js";
import { AppError } from "./AppError.js";

const INDIAN_MOBILE_10_REGEX = /^[6-9]\d{9}$/;

/**
 * Normalizes an Indian mobile number to strict E.164 format (+91XXXXXXXXXX).
 * Accepts 10-digit local numbers, optional leading 0, 91, or +91, and spaces/hyphens.
 *
 * @param {string} input
 * @returns {string | null} Normalized E.164 number, or null if invalid.
 */
export function tryNormalizeIndianMobile(input) {
  if (typeof input !== "string") return null;

  const trimmed = input.trim();
  if (!trimmed) return null;

  // Reject alphabetic or unexpected punctuation characters before stripping separators
  if (!/^[+\d\s\-()]+$/.test(trimmed)) return null;

  const digitsOnly = trimmed.replace(/\D/g, "");
  let nationalNumber = null;

  if (digitsOnly.length === 10) {
    nationalNumber = digitsOnly;
  } else if (digitsOnly.length === 11 && digitsOnly.startsWith("0")) {
    nationalNumber = digitsOnly.slice(1);
  } else if (digitsOnly.length === 12 && digitsOnly.startsWith("91")) {
    nationalNumber = digitsOnly.slice(2);
  }

  if (!nationalNumber || !INDIAN_MOBILE_10_REGEX.test(nationalNumber)) {
    return null;
  }

  return `+91${nationalNumber}`;
}

/**
 * Normalizes an Indian mobile number to E.164 or throws a 400 AppError.
 *
 * @param {string} input
 * @returns {string}
 */
export function normalizeIndianMobile(input) {
  const normalized = tryNormalizeIndianMobile(input);
  if (!normalized) {
    throw new AppError(
      "Please provide a valid 10-digit Indian mobile number",
      HTTP_STATUS.BAD_REQUEST,
      { code: "INVALID_MOBILE_NUMBER" }
    );
  }
  return normalized;
}

/**
 * Masks an E.164 phone number for safe logging (keeps only country code and last 2 digits).
 *
 * @param {string} mobile
 * @returns {string}
 */
export function maskMobile(mobile) {
  if (typeof mobile !== "string" || mobile.length < 4) return "****";
  return `${mobile.slice(0, 3)}******${mobile.slice(-2)}`;
}
