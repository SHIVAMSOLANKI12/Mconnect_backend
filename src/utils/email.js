import { HTTP_STATUS } from "../constants/domain.js";
import { AppError } from "./AppError.js";

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/**
 * Normalizes an email address (trim + lowercase) or returns null if invalid.
 *
 * @param {string} input
 * @returns {string | null}
 */
export function tryNormalizeEmail(input) {
  if (typeof input !== "string") return null;
  const normalized = input.trim().toLowerCase();
  if (!normalized || normalized.length > 254) return null;
  if (!EMAIL_REGEX.test(normalized)) return null;
  return normalized;
}

/**
 * Normalizes an email address or throws a 400 AppError.
 *
 * @param {string} input
 * @returns {string}
 */
export function normalizeEmail(input) {
  const normalized = tryNormalizeEmail(input);
  if (!normalized) {
    throw new AppError("Please provide a valid email address", HTTP_STATUS.BAD_REQUEST, {
      code: "INVALID_EMAIL",
    });
  }
  return normalized;
}

/**
 * Masks an email address for safe structured logging (e.g. "r***a@gmail.com").
 *
 * @param {string} email
 * @returns {string}
 */
export function maskEmail(email) {
  if (typeof email !== "string" || !email.includes("@")) return "****";
  const [local, domain] = email.split("@");
  if (!local || !domain) return "****";
  if (local.length <= 2) return `${local[0]}*@${domain}`;
  return `${local[0]}***${local[local.length - 1]}@${domain}`;
}
