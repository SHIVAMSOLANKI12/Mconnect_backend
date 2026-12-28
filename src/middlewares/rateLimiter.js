import rateLimit from "express-rate-limit";
import { HTTP_STATUS } from "../constants/domain.js";
import { tryNormalizeEmail } from "../utils/email.js";

function rateLimitJsonHandler(message, code = "RATE_LIMIT_EXCEEDED") {
  return (req, res) => {
    res.status(HTTP_STATUS.TOO_MANY_REQUESTS).json({
      success: false,
      message,
      code,
      ...(req.id ? { requestId: req.id } : {}),
    });
  };
}

/**
 * Basic API rate limiter configured via environment variables.
 *
 * @param {{ windowMs: number, max: number }} rateLimitConfig
 */
export function createApiRateLimiter(rateLimitConfig) {
  return rateLimit({
    windowMs: rateLimitConfig.windowMs,
    max: rateLimitConfig.max,
    standardHeaders: true,
    legacyHeaders: false,
    handler: rateLimitJsonHandler("Too many requests. Please try again later."),
  });
}

/**
 * Rate limiter for OTP endpoints keyed by client IP.
 */
export function createOtpIpRateLimiter(rateLimitConfig) {
  return rateLimit({
    windowMs: rateLimitConfig.otpWindowMs,
    max: rateLimitConfig.otpMaxIp,
    standardHeaders: true,
    legacyHeaders: false,
    handler: rateLimitJsonHandler(
      "Too many OTP requests from this IP. Please try again later.",
      "OTP_RATE_LIMITED"
    ),
  });
}

/**
 * Rate limiter for authenticated member profile write operations (POST / PATCH).
 * Keyed by authenticated user ID (falls back to IP).
 */
export function createProfileWriteRateLimiter(rateLimitConfig) {
  return rateLimit({
    windowMs: rateLimitConfig.profileWriteWindowMs || 15 * 60 * 1000,
    max: rateLimitConfig.profileWriteMax || 20,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => (req.user?.id ? `user:${req.user.id}` : `ip:${req.ip}`),
    handler: rateLimitJsonHandler(
      "Too many profile updates. Please wait before trying again.",
      "RATE_LIMIT_EXCEEDED"
    ),
  });
}

/**
 * Rate limiter for Admin read endpoints (keyed by authenticated admin ID, fallback IP).
 */
export function createAdminReadRateLimiter(rateLimitConfig) {
  return rateLimit({
    windowMs: rateLimitConfig.adminWindowMs || 15 * 60 * 1000,
    max: rateLimitConfig.adminReadMax || 120,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => (req.user?.id ? `admin-read:${req.user.id}` : `ip:${req.ip}`),
    handler: rateLimitJsonHandler(
      "Too many admin requests. Please try again later.",
      "RATE_LIMIT_EXCEEDED"
    ),
  });
}

/**
 * Rate limiter for Admin mutating endpoints (keyed by authenticated admin ID, fallback IP).
 */
export function createAdminWriteRateLimiter(rateLimitConfig) {
  return rateLimit({
    windowMs: rateLimitConfig.adminWindowMs || 15 * 60 * 1000,
    max: rateLimitConfig.adminWriteMax || 60,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => (req.user?.id ? `admin-write:${req.user.id}` : `ip:${req.ip}`),
    handler: rateLimitJsonHandler(
      "Too many admin write requests. Please try again later.",
      "RATE_LIMIT_EXCEEDED"
    ),
  });
}

/**
 * Rate limiter for authenticated Business owner read endpoints (keyed by user ID, fallback IP).
 */
export function createBusinessOwnerReadRateLimiter(rateLimitConfig) {
  return rateLimit({
    windowMs: rateLimitConfig.businessWindowMs || 15 * 60 * 1000,
    max: rateLimitConfig.businessOwnerReadMax || 120,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => (req.user?.id ? `business-read:${req.user.id}` : `ip:${req.ip}`),
    handler: rateLimitJsonHandler(
      "Too many business read requests. Please try again later.",
      "RATE_LIMIT_EXCEEDED"
    ),
  });
}

/**
 * Rate limiter for authenticated Business owner write endpoints (keyed by user ID, fallback IP).
 */
export function createBusinessWriteRateLimiter(rateLimitConfig) {
  return rateLimit({
    windowMs: rateLimitConfig.businessWindowMs || 15 * 60 * 1000,
    max: rateLimitConfig.businessWriteMax || 30,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => (req.user?.id ? `business-write:${req.user.id}` : `ip:${req.ip}`),
    handler: rateLimitJsonHandler(
      "Too many business update requests. Please wait before trying again.",
      "RATE_LIMIT_EXCEEDED"
    ),
  });
}

/**
 * Rate limiter for public Business / Vyapar directory endpoints keyed by client IP.
 * Note: Uses default in-memory store (single Node.js instance only); use Redis before horizontal scaling.
 */
export function createBusinessDirectoryRateLimiter(rateLimitConfig) {
  return rateLimit({
    windowMs: rateLimitConfig.businessDirectoryWindowMs || 60 * 1000,
    max: rateLimitConfig.businessDirectoryMax || 60,
    standardHeaders: true,
    legacyHeaders: false,
    handler: rateLimitJsonHandler(
      "Too many business directory requests. Please try again shortly.",
      "RATE_LIMIT_EXCEEDED"
    ),
  });
}

/**
 * Rate limiter for public Business QR resolution endpoints keyed by client IP.
 * Note: Uses default in-memory store (single Node.js instance only); use Redis before horizontal scaling.
 */
export function createQrResolveRateLimiter(rateLimitConfig) {
  return rateLimit({
    windowMs: rateLimitConfig.qrResolveWindowMs || 60 * 1000,
    max: rateLimitConfig.qrResolveMax || 60,
    standardHeaders: true,
    legacyHeaders: false,
    handler: rateLimitJsonHandler(
      "Too many QR scan requests. Please try again shortly.",
      "RATE_LIMIT_EXCEEDED"
    ),
  });
}

/**
 * Rate limiter for public Business QR scan tracking keyed by client IP.
 * Runs BEFORE database lookup to drop abusive bursts cheaply.
 */
export function createQrScanIpRateLimiter(rateLimitConfig) {
  return rateLimit({
    windowMs: rateLimitConfig.qrScanWindowMs || 60 * 1000,
    max: rateLimitConfig.qrScanMaxIp || 20,
    standardHeaders: true,
    legacyHeaders: false,
    handler: rateLimitJsonHandler(
      "Too many QR scan tracking requests from this IP. Please try again shortly.",
      "RATE_LIMIT_EXCEEDED"
    ),
  });
}

/**
 * Rate limiter for public Business QR scan tracking keyed by resolved business ID.
 * MUST run ONLY after token validation and eligible business resolution so invalid
 * random tokens never create unbounded in-memory keys and raw tokens never appear in keys.
 */
export function createQrScanBusinessRateLimiter(rateLimitConfig) {
  return rateLimit({
    windowMs: rateLimitConfig.qrScanWindowMs || 60 * 1000,
    max: rateLimitConfig.qrScanMaxBusiness || 60,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) =>
      req.resolvedScanBusinessId ? `scan-biz:${req.resolvedScanBusinessId}` : `ip:${req.ip}`,
    handler: rateLimitJsonHandler(
      "Too many QR scan tracking requests for this business. Please try again shortly.",
      "RATE_LIMIT_EXCEEDED"
    ),
  });
}

/**
 * Rate limiter for owner explicit QR generation endpoint keyed by authenticated user ID.
 */
export function createQrGenerateRateLimiter(rateLimitConfig) {
  return rateLimit({
    windowMs: rateLimitConfig.qrMutationWindowMs || 15 * 60 * 1000,
    max: rateLimitConfig.qrGenerateMax || 20,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => (req.user?.id ? `qr-gen:${req.user.id}` : `ip:${req.ip}`),
    handler: rateLimitJsonHandler(
      "Too many QR generation requests. Please wait before trying again.",
      "RATE_LIMIT_EXCEEDED"
    ),
  });
}

/**
 * Stricter rate limiter for owner QR regeneration endpoint keyed by authenticated user ID.
 */
export function createQrRegenerateRateLimiter(rateLimitConfig) {
  return rateLimit({
    windowMs: rateLimitConfig.qrMutationWindowMs || 15 * 60 * 1000,
    max: rateLimitConfig.qrRegenerateMax || 10,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => (req.user?.id ? `qr-regen:${req.user.id}` : `ip:${req.ip}`),
    handler: rateLimitJsonHandler(
      "Too many QR regeneration requests. Please wait before trying again.",
      "RATE_LIMIT_EXCEEDED"
    ),
  });
}

/**
 * Rate limiter for public community directory endpoints keyed by client IP.
 */
export function createDirectoryRateLimiter(rateLimitConfig) {
  return rateLimit({
    windowMs: rateLimitConfig.directoryWindowMs || 60 * 1000,
    max: rateLimitConfig.directoryMax || 60,
    standardHeaders: true,
    legacyHeaders: false,
    handler: rateLimitJsonHandler(
      "Too many directory requests. Please try again shortly.",
      "RATE_LIMIT_EXCEEDED"
    ),
  });
}

/**
 * Rate limiter for cookie-authenticated session endpoints (/auth/refresh, /auth/logout).
 */
export function createAuthSessionRateLimiter(rateLimitConfig) {
  return rateLimit({
    windowMs: rateLimitConfig.authSessionWindowMs || 15 * 60 * 1000,
    max: rateLimitConfig.authSessionMax || 60,
    standardHeaders: true,
    legacyHeaders: false,
    handler: rateLimitJsonHandler(
      "Too many session requests. Please try again later.",
      "RATE_LIMIT_EXCEEDED"
    ),
  });
}

/**
 * Rate limiter for OTP endpoints keyed by normalized email address (falls back to IP).
 */
export function createOtpEmailRateLimiter(rateLimitConfig) {
  return rateLimit({
    windowMs: rateLimitConfig.otpWindowMs,
    max: rateLimitConfig.otpMaxEmail,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => {
      const normalized = tryNormalizeEmail(req.body?.email);
      return normalized ? `email:${normalized}` : `ip:${req.ip}`;
    },
    handler: rateLimitJsonHandler(
      "Too many OTP requests for this email address. Please try again later.",
      "OTP_RATE_LIMITED"
    ),
  });
}
