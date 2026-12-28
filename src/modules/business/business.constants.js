/**
 * Constants isolated to the Business / Vyapar module (Phase 4.2).
 */

export const DEFAULT_MAX_ACTIVE_BUSINESSES = 10;

/**
 * Editing any of these fields on an `approved` business resets its `approvalStatus`
 * back to `pending` so moderation cannot be bypassed by bait-and-switch edits.
 */
export const BUSINESS_MAJOR_FIELDS = Object.freeze([
  "name",
  "category",
  "address",
  "products",
  "website",
  "mapUrl",
]);

export const BUSINESS_MAJOR_FIELD_SET = new Set(BUSINESS_MAJOR_FIELDS);

export const BUSINESS_MINOR_FIELDS = Object.freeze([
  "designation",
  "kshetra",
  "description",
  "logoUrl",
]);

export const BUSINESS_PHONE_FIELDS = Object.freeze([
  "businessPhone",
  "whatsappNumber",
]);

export const BUSINESS_VISIBILITY_FIELDS = Object.freeze([
  "showBusinessPhone",
  "showWhatsappNumber",
  "showAddress",
]);

export const BUSINESS_OWNER_SORT_FIELDS = Object.freeze([
  "name",
  "category",
  "kshetra",
  "approvalStatus",
  "createdAt",
  "updatedAt",
]);

export const BUSINESS_PUBLIC_SORT_FIELDS = Object.freeze([
  "createdAt",
  "name",
]);

export const BUSINESS_SORT_ORDERS = Object.freeze(["asc", "desc"]);

/**
 * Strict HTTP/HTTPS URL check that also rejects embedded credentials (`user:pass@host`).
 * Shared between Mongoose schema validation and Zod request validation.
 */
export function isValidSafeHttpUrl(value) {
  if (typeof value !== "string" || value.length === 0) return false;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    return true;
  } catch {
    return false;
  }
}
