import { randomBytes } from "node:crypto";

/**
 * Exact 32-character base64url opaque token (192 bits of CSPRNG entropy).
 * Allowed characters: A-Z, a-z, 0-9, _, -
 */
export const QR_TOKEN_BYTE_LENGTH = 24;
export const QR_TOKEN_REGEX = /^[A-Za-z0-9_-]{32}$/;

/**
 * Generates an opaque, unguessable 192-bit CSPRNG QR token (32 base64url characters).
 * Never uses business ObjectIds, JWTs, timestamps, sequential IDs, or Math.random().
 *
 * @returns {string}
 */
export function generateQrToken() {
  return randomBytes(QR_TOKEN_BYTE_LENGTH).toString("base64url");
}

/**
 * Validates that a candidate QR token matches the exact 32-char base64url format.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidQrToken(value) {
  return typeof value === "string" && QR_TOKEN_REGEX.test(value);
}

/**
 * Validates and normalizes `QR_PUBLIC_BASE_URL`.
 * Enforces:
 * - Absolute HTTPS URL with valid hostname
 * - No embedded username/password
 * - No query string or URL fragment
 * - Preserves explicitly configured base path, strips trailing slashes
 *
 * @param {string} raw
 * @returns {string | null} Normalized base URL, or null if invalid.
 */
export function normalizeQrPublicBaseUrl(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== "https:") return null;
  if (!parsed.hostname) return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.search || trimmed.includes("?")) return null;
  if (parsed.hash || trimmed.includes("#")) return null;

  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${cleanPath}`;
}

/**
 * Deterministically builds the HTTPS deep-link QR payload from validated config and opaque token.
 * Never derives the base URL from request headers (`Host`, `X-Forwarded-Host`, etc.).
 *
 * @param {string} normalizedBaseUrl
 * @param {string} token
 * @returns {string}
 */
export function buildQrPayload(normalizedBaseUrl, token) {
  const cleanBase = normalizedBaseUrl.replace(/\/+$/, "");
  return `${cleanBase}/b/${token}`;
}

const SENSITIVE_QR_KEYS = new Set([
  "qrcodevalue",
  "qrpayload",
  "qrtoken",
  "anonvisitorkey",
  "dedupekey",
  "dedupehash",
  "dailyvisitorhash",
]);

/**
 * Redacts opaque QR tokens from request URLs before logging (`requestLogger` & `errorHandler`).
 * Handles standard, double-slash, and URL-encoded (`%2F`) path forms as well as QR query params.
 *
 * @param {string | undefined} url
 * @returns {string}
 */
export function sanitizeQrPath(url) {
  if (typeof url !== "string" || url.length === 0) return "";
  return url
    .replace(
      /((?:\/|%2f)+businesses(?:\/|%2f)+qr(?:\/|%2f)+)([^/?#]+)/gi,
      (_match, prefix, seg) => {
        const encSlashIdx = seg.search(/%2f/i);
        if (encSlashIdx > 0) {
          return `${prefix}[REDACTED]${seg.slice(encSlashIdx)}`;
        }
        return `${prefix}[REDACTED]`;
      }
    )
    .replace(
      /([?&](?:qrCodeValue|qrPayload|qrToken|token|anonVisitorKey|dedupeKey|dedupeHash|dailyVisitorHash)=)([^&#]*)/gi,
      "$1[REDACTED]"
    );
}

function redactQrText(text) {
  if (typeof text !== "string" || text.length === 0) return text;
  return sanitizeQrPath(text)
    .replace(/(\/b\/)([A-Za-z0-9_-]{8,})/gi, "$1[REDACTED]")
    .replace(
      /((?:qrCodeValue|qrPayload|qrToken|anonVisitorKey|dedupeKey|dedupeHash|dailyVisitorHash)["']?\s*[:=]\s*["']?)([^"',}\s]+)/gi,
      "$1[REDACTED]"
    );
}

/**
 * Returns a log-safe error object with QR tokens scrubbed from message, stack, and keyValue
 * (because Pino property redaction cannot scrub strings or arbitrary depth under `err`).
 *
 * @param {unknown} err
 * @returns {unknown}
 */
export function sanitizeErrorForLog(err) {
  if (!err || typeof err !== "object") return err;
  const rawMsg = typeof err.message === "string" ? err.message : "";
  const rawStack = typeof err.stack === "string" ? err.stack : "";
  const hasSensitiveKeyValue =
    err.keyValue &&
    typeof err.keyValue === "object" &&
    Object.keys(err.keyValue).some((k) => SENSITIVE_QR_KEYS.has(k.toLowerCase()));

  const cleanMsg = redactQrText(rawMsg);
  const cleanStack = redactQrText(rawStack);

  if (!hasSensitiveKeyValue && cleanMsg === rawMsg && cleanStack === rawStack) {
    return err;
  }

  const sanitized = {
    type: err.constructor?.name || err.name || "Error",
    name: err.name || "Error",
    message: cleanMsg,
    ...(cleanStack ? { stack: cleanStack } : {}),
    ...(err.code !== undefined ? { code: err.code } : {}),
    ...(err.statusCode !== undefined ? { statusCode: err.statusCode } : {}),
    ...(err.keyPattern ? { keyPattern: err.keyPattern } : {}),
  };

  if (err.keyValue && typeof err.keyValue === "object") {
    sanitized.keyValue = {};
    for (const [k, v] of Object.entries(err.keyValue)) {
      sanitized.keyValue[k] = SENSITIVE_QR_KEYS.has(k.toLowerCase()) ? "[REDACTED]" : v;
    }
  }

  return sanitized;
}

/**
 * Returns true ONLY when a MongoDB duplicate-key error (11000) specifically targets `qrCodeValue`.
 * Unrelated duplicate-key errors must never be retried as QR collisions.
 *
 * @param {unknown} err
 * @returns {boolean}
 */
export function isQrDuplicateKeyError(err) {
  if (!err || typeof err !== "object" || err.code !== 11000) return false;
  const patternKeys = Object.keys(err.keyPattern || {});
  const valueKeys = Object.keys(err.keyValue || {});
  if (patternKeys.includes("qrCodeValue") || valueKeys.includes("qrCodeValue")) {
    return true;
  }
  const message = typeof err.message === "string" ? err.message : "";
  return /\bqrCodeValue(?:_1)?\b/.test(message);
}
