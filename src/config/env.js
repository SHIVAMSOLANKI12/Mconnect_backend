import dotenv from "dotenv";
import { z } from "zod";
import { parseDurationToMs } from "../utils/duration.js";
import { normalizeQrPublicBaseUrl } from "../utils/qr.js";

dotenv.config();

const booleanFromEnv = (defaultValue = false) =>
  z
    .string()
    .optional()
    .transform((val) => {
      if (val === undefined || val.trim() === "") return defaultValue;
      const normalized = val.trim().toLowerCase();
      if (["true", "1", "yes"].includes(normalized)) return true;
      if (["false", "0", "no"].includes(normalized)) return false;
      return val;
    })
    .refine((val) => typeof val === "boolean", {
      message: "must be a boolean (true/false)",
    });

const positiveIntFromEnv = (defaultValue, min = 1, max = Number.MAX_SAFE_INTEGER) =>
  z
    .string()
    .optional()
    .transform((val) => (val === undefined || val.trim() === "" ? defaultValue : Number(val)))
    .refine((val) => Number.isInteger(val) && val >= min && val <= max, {
      message: `must be an integer between ${min} and ${max}`,
    });

const durationFromEnv = (defaultValue) =>
  z
    .string()
    .optional()
    .transform((val) => (val === undefined || val.trim() === "" ? defaultValue : val.trim()))
    .refine((val) => parseDurationToMs(val) !== null, {
      message: "must be a valid duration such as 15m, 1h, or 30d",
    });

const optionalTrimmed = () =>
  z
    .string()
    .optional()
    .transform((val) => (val ?? "").trim());

const mongoUriSchema = optionalTrimmed().refine(
  (val) => val === "" || val.startsWith("mongodb://") || val.startsWith("mongodb+srv://"),
  { message: "must start with mongodb:// or mongodb+srv://" }
);

const rawEnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: positiveIntFromEnv(5000, 1, 65535),
  API_PREFIX: z
    .string()
    .default("/api/v1")
    .transform((val) => {
      const trimmed = val.trim() || "/api/v1";
      const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
      return withLeading.length > 1 ? withLeading.replace(/\/+$/, "") : withLeading;
    }),
  SERVICE_NAME: z.string().trim().min(1).default("mconnect-backend"),
  MONGODB_URI: mongoUriSchema,
  MONGODB_DB_NAME: z.string().trim().default("mconnect"),
  MONGODB_CONNECT_TIMEOUT_MS: positiveIntFromEnv(10000, 1000, 60000),
  FRONTEND_URL: optionalTrimmed().refine(
    (val) => val === "" || /^https?:\/\/.+/i.test(val),
    { message: "must be a valid http:// or https:// URL" }
  ),
  CORS_ORIGINS: z
    .string()
    .optional()
    .transform((val) => {
      if (!val || val.trim() === "") {
        return ["http://localhost:3000", "http://127.0.0.1:3000"];
      }
      return val
        .split(",")
        .map((origin) => origin.trim())
        .filter(Boolean);
    }),
  CORS_CREDENTIALS: booleanFromEnv(true),
  BODY_LIMIT: z
    .string()
    .trim()
    .default("1mb")
    .refine((val) => /^\d+(b|kb|mb)$/i.test(val), {
      message: "must be a valid size string such as 512kb or 1mb",
    }),
  RATE_LIMIT_WINDOW_MS: positiveIntFromEnv(15 * 60 * 1000, 1000, 24 * 60 * 60 * 1000),
  RATE_LIMIT_MAX: positiveIntFromEnv(100, 1, 100000),
  OTP_RATE_LIMIT_WINDOW_MS: positiveIntFromEnv(15 * 60 * 1000, 1000, 24 * 60 * 60 * 1000),
  OTP_RATE_LIMIT_MAX_IP: positiveIntFromEnv(10, 1, 1000),
  OTP_RATE_LIMIT_MAX_EMAIL: positiveIntFromEnv(5, 1, 100),
  AUTH_SESSION_RATE_LIMIT_WINDOW_MS: positiveIntFromEnv(15 * 60 * 1000, 1000, 24 * 60 * 60 * 1000),
  AUTH_SESSION_RATE_LIMIT_MAX: positiveIntFromEnv(60, 1, 5000),
  DIRECTORY_RATE_LIMIT_WINDOW_MS: positiveIntFromEnv(60 * 1000, 1000, 60 * 60 * 1000),
  DIRECTORY_RATE_LIMIT_MAX: positiveIntFromEnv(60, 1, 10000),
  PROFILE_WRITE_RATE_LIMIT_WINDOW_MS: positiveIntFromEnv(15 * 60 * 1000, 1000, 24 * 60 * 60 * 1000),
  PROFILE_WRITE_RATE_LIMIT_MAX: positiveIntFromEnv(20, 1, 1000),
  ADMIN_RATE_LIMIT_WINDOW_MS: positiveIntFromEnv(15 * 60 * 1000, 1000, 24 * 60 * 60 * 1000),
  ADMIN_READ_RATE_LIMIT_MAX: positiveIntFromEnv(120, 1, 10000),
  ADMIN_WRITE_RATE_LIMIT_MAX: positiveIntFromEnv(60, 1, 5000),
  BUSINESS_RATE_LIMIT_WINDOW_MS: positiveIntFromEnv(15 * 60 * 1000, 1000, 24 * 60 * 60 * 1000),
  BUSINESS_OWNER_READ_RATE_LIMIT_MAX: positiveIntFromEnv(120, 1, 10000),
  BUSINESS_WRITE_RATE_LIMIT_MAX: positiveIntFromEnv(30, 1, 5000),
  BUSINESS_DIRECTORY_RATE_LIMIT_WINDOW_MS: positiveIntFromEnv(60 * 1000, 1000, 60 * 60 * 1000),
  BUSINESS_DIRECTORY_RATE_LIMIT_MAX: positiveIntFromEnv(60, 1, 10000),
  QR_RESOLVE_RATE_LIMIT_WINDOW_MS: positiveIntFromEnv(60 * 1000, 1000, 60 * 60 * 1000),
  QR_RESOLVE_RATE_LIMIT_MAX: positiveIntFromEnv(60, 1, 10000),
  QR_MUTATION_RATE_LIMIT_WINDOW_MS: positiveIntFromEnv(15 * 60 * 1000, 1000, 24 * 60 * 60 * 1000),
  QR_GENERATE_RATE_LIMIT_MAX: positiveIntFromEnv(20, 1, 500),
  QR_REGENERATE_RATE_LIMIT_MAX: positiveIntFromEnv(10, 1, 200),
  QR_SCAN_HMAC_SECRET: optionalTrimmed(),
  QR_SCAN_DEDUPE_WINDOW_SECONDS: positiveIntFromEnv(3600, 60, 86400),
  QR_SCAN_RATE_LIMIT_WINDOW_MS: positiveIntFromEnv(60 * 1000, 1000, 60 * 60 * 1000),
  QR_SCAN_RATE_LIMIT_MAX_IP: positiveIntFromEnv(20, 1, 10000),
  QR_SCAN_RATE_LIMIT_MAX_BUSINESS: positiveIntFromEnv(60, 1, 10000),
  NOTIFICATION_WORKER_ENABLED: booleanFromEnv(false),
  NOTIFICATION_POLL_INTERVAL_MS: positiveIntFromEnv(15000, 1000, 3600000),
  NOTIFICATION_WORKER_CONCURRENCY: positiveIntFromEnv(2, 1, 20),
  NOTIFICATION_LEASE_DURATION_MS: positiveIntFromEnv(120000, 30000, 600000),
  NOTIFICATION_MAX_ATTEMPTS: positiveIntFromEnv(5, 1, 10),
  NOTIFICATION_MAX_EMAILS_PER_HOUR: positiveIntFromEnv(20, 1, 1000),
  NOTIFICATION_MAX_EMAILS_PER_DAY: positiveIntFromEnv(100, 1, 10000),
  NOTIFICATION_RECONCILE_BATCH_SIZE: positiveIntFromEnv(25, 1, 200),
  NOTIFICATION_RECONCILE_LAG_MS: positiveIntFromEnv(90000, 0, 600000),
  NOTIFICATION_DIGEST_HOUR_IST: z
    .string()
    .optional()
    .transform((v) => (v === undefined || v.trim() === "" ? 9 : Number(v.trim())))
    .refine((v) => Number.isInteger(v) && v >= 0 && v <= 23, {
      message: "must be an integer between 0 and 23",
    }),
  NOTIFICATION_DIGEST_MINUTE_IST: z
    .string()
    .optional()
    .transform((v) => (v === undefined || v.trim() === "" ? 0 : Number(v.trim())))
    .refine((v) => Number.isInteger(v) && v >= 0 && v <= 59, {
      message: "must be an integer between 0 and 59",
    }),
  ANALYTICS_TIMEZONE: z
    .string()
    .optional()
    .transform((val) => (val && val.trim() ? val.trim() : "Asia/Kolkata"))
    .refine(
      (tz) => {
        try {
          new Intl.DateTimeFormat("en-CA", { timeZone: tz });
          return true;
        } catch {
          return false;
        }
      },
      { message: "must be a valid IANA timezone name (e.g. Asia/Kolkata)" }
    ),
  QR_PUBLIC_BASE_URL: optionalTrimmed().refine(
    (val) => val === "" || normalizeQrPublicBaseUrl(val) !== null,
    {
      message:
        "must be an absolute HTTPS URL with valid hostname and no credentials, query string, or fragment",
    }
  ),
  MAX_ACTIVE_BUSINESSES_PER_MEMBER: positiveIntFromEnv(10, 1, 50),
  TRUST_PROXY: booleanFromEnv(false),
  LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .default("info"),
  SWAGGER_ENABLED: booleanFromEnv(true),
  SWAGGER_PATH: z
    .string()
    .default("/api/v1/docs")
    .transform((val) => {
      const trimmed = val.trim() || "/api/v1/docs";
      return trimmed.startsWith("/") ? trimmed.replace(/\/+$/, "") : `/${trimmed}`;
    }),

  // JWT & Cookie Configuration
  JWT_ACCESS_SECRET: optionalTrimmed(),
  JWT_REFRESH_SECRET: optionalTrimmed(),
  JWT_ACCESS_EXPIRES_IN: durationFromEnv("15m"),
  JWT_REFRESH_EXPIRES_IN: durationFromEnv("30d"),
  JWT_ISSUER: z.string().trim().min(1).default("mconnect-api"),
  JWT_AUDIENCE: z.string().trim().min(1).default("mconnect-client"),
  COOKIE_SECURE: optionalTrimmed(),
  COOKIE_SAME_SITE: z
    .string()
    .optional()
    .transform((val) => (val && val.trim() ? val.trim().toLowerCase() : "lax"))
    .refine((val) => ["lax", "strict", "none"].includes(val), {
      message: "must be one of: lax, strict, none",
    }),

  // Email OTP Policy Configuration
  OTP_SESSION_TTL_SECONDS: positiveIntFromEnv(300, 60, 1800),
  OTP_MAX_ATTEMPTS: positiveIntFromEnv(5, 1, 10),
  OTP_RESEND_COOLDOWN_SECONDS: positiveIntFromEnv(60, 10, 600),
  OTP_HASH_SECRET: optionalTrimmed(),

  // Gmail SMTP / Nodemailer Configuration (STARTTLS on port 587)
  SMTP_HOST: z
    .string()
    .optional()
    .transform((val) => (val && val.trim() ? val.trim() : "smtp.gmail.com")),
  SMTP_PORT: positiveIntFromEnv(587, 1, 65535),
  SMTP_SECURE: booleanFromEnv(false),
  SMTP_USER: optionalTrimmed(),
  SMTP_PASS: optionalTrimmed(),
  SMTP_FROM_EMAIL: optionalTrimmed().refine(
    (val) =>
      val === "" ||
      /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val) ||
      /<[^\s@]+@[^\s@]+\.[^\s@]+>/.test(val),
    { message: "must be a valid email address or 'Name <email@domain>'" }
  ),
});

function parseCookieSecure(rawValue, isProduction) {
  if (!rawValue) return isProduction;
  const normalized = rawValue.toLowerCase();
  if (["true", "1", "yes"].includes(normalized)) return true;
  if (["false", "0", "no"].includes(normalized)) return false;
  return null;
}

/**
 * Validates environment variables safely without exposing raw secret values.
 * In production, MongoDB, JWT secrets, and Gmail SMTP credentials are mandatory.
 *
 * @param {Record<string, string | undefined>} [source=process.env]
 * @param {{ requireDb?: boolean, requireAuthProviders?: boolean }} [options={}]
 */
export function validateEnv(
  source = process.env,
  { requireDb = false, requireAuthProviders = false } = {}
) {
  const result = rawEnvSchema.safeParse(source);

  if (!result.success) {
    const issues = result.error.issues.map(
      (issue) => `${issue.path.join(".") || "ENV"}: ${issue.message}`
    );
    const err = new Error(`Invalid environment configuration:\n - ${issues.join("\n - ")}`);
    err.name = "EnvValidationError";
    err.issues = issues;
    throw err;
  }

  const parsed = result.data;
  const isProduction = parsed.NODE_ENV === "production";
  const cookieSecure = parseCookieSecure(parsed.COOKIE_SECURE, isProduction);
  const missingRequired = [];

  if (cookieSecure === null) {
    missingRequired.push("COOKIE_SECURE: must be a boolean (true/false)");
  }

  if (parsed.COOKIE_SAME_SITE === "none" && cookieSecure === false) {
    missingRequired.push("COOKIE_SECURE: must be true when COOKIE_SAME_SITE=none");
  }

  // F9: Wildcard CORS origins cannot be safely combined with credentialed requests
  if (parsed.CORS_CREDENTIALS && parsed.CORS_ORIGINS.includes("*")) {
    missingRequired.push(
      "CORS_ORIGINS: wildcard '*' is forbidden when CORS_CREDENTIALS=true"
    );
  }

  if ((requireDb || isProduction) && !parsed.MONGODB_URI) {
    missingRequired.push("MONGODB_URI: required in production or strict mode");
  }

  if (isProduction && !parsed.QR_PUBLIC_BASE_URL) {
    missingRequired.push("QR_PUBLIC_BASE_URL: required HTTPS base URL in production");
  }

  if (parsed.QR_SCAN_HMAC_SECRET) {
    if (parsed.QR_SCAN_HMAC_SECRET.length < 32) {
      missingRequired.push("QR_SCAN_HMAC_SECRET: must be at least 32 characters when provided");
    }
    if (
      (parsed.JWT_ACCESS_SECRET && parsed.QR_SCAN_HMAC_SECRET === parsed.JWT_ACCESS_SECRET) ||
      (parsed.JWT_REFRESH_SECRET && parsed.QR_SCAN_HMAC_SECRET === parsed.JWT_REFRESH_SECRET) ||
      (parsed.OTP_HASH_SECRET && parsed.QR_SCAN_HMAC_SECRET === parsed.OTP_HASH_SECRET)
    ) {
      missingRequired.push("QR_SCAN_HMAC_SECRET: must differ from JWT and OTP secrets");
    }
  } else if (isProduction) {
    missingRequired.push(
      "QR_SCAN_HMAC_SECRET: required (minimum 32 characters) in production"
    );
  }

  if (requireAuthProviders || isProduction) {
    if (!parsed.JWT_ACCESS_SECRET || parsed.JWT_ACCESS_SECRET.length < 32) {
      missingRequired.push("JWT_ACCESS_SECRET: required (minimum 32 characters) in production");
    }
    if (!parsed.JWT_REFRESH_SECRET || parsed.JWT_REFRESH_SECRET.length < 32) {
      missingRequired.push("JWT_REFRESH_SECRET: required (minimum 32 characters) in production");
    }
    if (
      parsed.JWT_ACCESS_SECRET &&
      parsed.JWT_REFRESH_SECRET &&
      parsed.JWT_ACCESS_SECRET === parsed.JWT_REFRESH_SECRET
    ) {
      missingRequired.push("JWT_REFRESH_SECRET: must differ from JWT_ACCESS_SECRET");
    }
    if (parsed.OTP_HASH_SECRET) {
      if (parsed.OTP_HASH_SECRET.length < 32) {
        missingRequired.push("OTP_HASH_SECRET: must be at least 32 characters when provided");
      }
      if (
        (parsed.JWT_ACCESS_SECRET && parsed.OTP_HASH_SECRET === parsed.JWT_ACCESS_SECRET) ||
        (parsed.JWT_REFRESH_SECRET && parsed.OTP_HASH_SECRET === parsed.JWT_REFRESH_SECRET) ||
        (parsed.QR_SCAN_HMAC_SECRET && parsed.OTP_HASH_SECRET === parsed.QR_SCAN_HMAC_SECRET)
      ) {
        missingRequired.push(
          "OTP_HASH_SECRET: must differ from JWT and QR scan HMAC secrets"
        );
      }
    } else if (isProduction) {
      missingRequired.push(
        "OTP_HASH_SECRET: required dedicated secret (minimum 32 characters) in production"
      );
    }
    if (!parsed.SMTP_HOST) {
      missingRequired.push("SMTP_HOST: required in production for Email OTP");
    }
    if (!parsed.SMTP_PORT) {
      missingRequired.push("SMTP_PORT: required in production for Email OTP");
    }
    if (!parsed.SMTP_USER) {
      missingRequired.push("SMTP_USER: required in production for Email OTP");
    }
    if (!parsed.SMTP_PASS) {
      missingRequired.push("SMTP_PASS: required in production for Email OTP");
    }
    if (!parsed.SMTP_FROM_EMAIL) {
      missingRequired.push("SMTP_FROM_EMAIL: required in production for Email OTP");
    }
  }

  if (missingRequired.length > 0) {
    const err = new Error(
      `Missing or invalid required environment variables:\n - ${missingRequired.join("\n - ")}`
    );
    err.name = "EnvValidationError";
    err.issues = missingRequired;
    throw err;
  }

  const corsOrigins = [...parsed.CORS_ORIGINS];
  if (parsed.FRONTEND_URL && !corsOrigins.includes(parsed.FRONTEND_URL)) {
    corsOrigins.push(parsed.FRONTEND_URL);
  }

  const smtpConfigured = Boolean(
    parsed.SMTP_HOST &&
      parsed.SMTP_PORT &&
      parsed.SMTP_USER &&
      parsed.SMTP_PASS &&
      parsed.SMTP_FROM_EMAIL
  );
  // F13: Never fall back to JWT_REFRESH_SECRET in production
  const otpHashSecret = isProduction
    ? parsed.OTP_HASH_SECRET
    : parsed.OTP_HASH_SECRET || parsed.JWT_REFRESH_SECRET;

  return Object.freeze({
    nodeEnv: parsed.NODE_ENV,
    isProduction,
    isTest: parsed.NODE_ENV === "test",
    port: parsed.PORT,
    apiPrefix: parsed.API_PREFIX,
    serviceName: parsed.SERVICE_NAME,
    frontendUrl: parsed.FRONTEND_URL || null,
    mongo: Object.freeze({
      uri: parsed.MONGODB_URI,
      dbName: parsed.MONGODB_DB_NAME,
      connectTimeoutMs: parsed.MONGODB_CONNECT_TIMEOUT_MS,
      isConfigured: Boolean(parsed.MONGODB_URI),
    }),
    cors: Object.freeze({
      origins: Object.freeze(corsOrigins),
      credentials: parsed.CORS_CREDENTIALS,
    }),
    bodyLimit: parsed.BODY_LIMIT,
    rateLimit: Object.freeze({
      windowMs: parsed.RATE_LIMIT_WINDOW_MS,
      max: parsed.RATE_LIMIT_MAX,
      otpWindowMs: parsed.OTP_RATE_LIMIT_WINDOW_MS,
      otpMaxIp: parsed.OTP_RATE_LIMIT_MAX_IP,
      otpMaxEmail: parsed.OTP_RATE_LIMIT_MAX_EMAIL,
      authSessionWindowMs: parsed.AUTH_SESSION_RATE_LIMIT_WINDOW_MS,
      authSessionMax: parsed.AUTH_SESSION_RATE_LIMIT_MAX,
      directoryWindowMs: parsed.DIRECTORY_RATE_LIMIT_WINDOW_MS,
      directoryMax: parsed.DIRECTORY_RATE_LIMIT_MAX,
      profileWriteWindowMs: parsed.PROFILE_WRITE_RATE_LIMIT_WINDOW_MS,
      profileWriteMax: parsed.PROFILE_WRITE_RATE_LIMIT_MAX,
      adminWindowMs: parsed.ADMIN_RATE_LIMIT_WINDOW_MS,
      adminReadMax: parsed.ADMIN_READ_RATE_LIMIT_MAX,
      adminWriteMax: parsed.ADMIN_WRITE_RATE_LIMIT_MAX,
      businessWindowMs: parsed.BUSINESS_RATE_LIMIT_WINDOW_MS,
      businessOwnerReadMax: parsed.BUSINESS_OWNER_READ_RATE_LIMIT_MAX,
      businessWriteMax: parsed.BUSINESS_WRITE_RATE_LIMIT_MAX,
      businessDirectoryWindowMs: parsed.BUSINESS_DIRECTORY_RATE_LIMIT_WINDOW_MS,
      businessDirectoryMax: parsed.BUSINESS_DIRECTORY_RATE_LIMIT_MAX,
      qrResolveWindowMs: parsed.QR_RESOLVE_RATE_LIMIT_WINDOW_MS,
      qrResolveMax: parsed.QR_RESOLVE_RATE_LIMIT_MAX,
      qrMutationWindowMs: parsed.QR_MUTATION_RATE_LIMIT_WINDOW_MS,
      qrGenerateMax: parsed.QR_GENERATE_RATE_LIMIT_MAX,
      qrRegenerateMax: parsed.QR_REGENERATE_RATE_LIMIT_MAX,
      qrScanWindowMs: parsed.QR_SCAN_RATE_LIMIT_WINDOW_MS,
      qrScanMaxIp: parsed.QR_SCAN_RATE_LIMIT_MAX_IP,
      qrScanMaxBusiness: parsed.QR_SCAN_RATE_LIMIT_MAX_BUSINESS,
    }),
    business: Object.freeze({
      maxActivePerMember: parsed.MAX_ACTIVE_BUSINESSES_PER_MEMBER,
    }),
    qr: Object.freeze({
      publicBaseUrl: parsed.QR_PUBLIC_BASE_URL
        ? normalizeQrPublicBaseUrl(parsed.QR_PUBLIC_BASE_URL)
        : null,
      isConfigured: Boolean(parsed.QR_PUBLIC_BASE_URL),
    }),
    qrScan: Object.freeze({
      hmacSecret: parsed.QR_SCAN_HMAC_SECRET || null,
      isConfigured: Boolean(parsed.QR_SCAN_HMAC_SECRET),
      dedupeWindowSeconds: parsed.QR_SCAN_DEDUPE_WINDOW_SECONDS,
      analyticsTimezone: parsed.ANALYTICS_TIMEZONE,
    }),
    notifications: Object.freeze({
      enabled: parsed.NOTIFICATION_WORKER_ENABLED,
      pollIntervalMs: parsed.NOTIFICATION_POLL_INTERVAL_MS,
      concurrency: parsed.NOTIFICATION_WORKER_CONCURRENCY,
      leaseDurationMs: parsed.NOTIFICATION_LEASE_DURATION_MS,
      maxAttempts: parsed.NOTIFICATION_MAX_ATTEMPTS,
      maxEmailsPerHour: parsed.NOTIFICATION_MAX_EMAILS_PER_HOUR,
      maxEmailsPerDay: parsed.NOTIFICATION_MAX_EMAILS_PER_DAY,
      reconcileBatchSize: parsed.NOTIFICATION_RECONCILE_BATCH_SIZE,
      reconcileLagMs: parsed.NOTIFICATION_RECONCILE_LAG_MS,
      digestHourIst: parsed.NOTIFICATION_DIGEST_HOUR_IST,
      digestMinuteIst: parsed.NOTIFICATION_DIGEST_MINUTE_IST,
      analyticsTimezone: parsed.ANALYTICS_TIMEZONE,
    }),
    trustProxy: parsed.TRUST_PROXY,
    logLevel: parsed.LOG_LEVEL,
    swagger: Object.freeze({
      enabled: parsed.SWAGGER_ENABLED,
      path: parsed.SWAGGER_PATH,
    }),
    jwt: Object.freeze({
      accessSecret: parsed.JWT_ACCESS_SECRET,
      refreshSecret: parsed.JWT_REFRESH_SECRET,
      accessExpiresIn: parsed.JWT_ACCESS_EXPIRES_IN,
      refreshExpiresIn: parsed.JWT_REFRESH_EXPIRES_IN,
      accessExpiresInMs: parseDurationToMs(parsed.JWT_ACCESS_EXPIRES_IN),
      refreshExpiresInMs: parseDurationToMs(parsed.JWT_REFRESH_EXPIRES_IN),
      issuer: parsed.JWT_ISSUER,
      audience: parsed.JWT_AUDIENCE,
      isConfigured: Boolean(parsed.JWT_ACCESS_SECRET && parsed.JWT_REFRESH_SECRET),
    }),
    cookie: Object.freeze({
      secure: cookieSecure,
      sameSite: parsed.COOKIE_SAME_SITE,
    }),
    otp: Object.freeze({
      sessionTtlSeconds: parsed.OTP_SESSION_TTL_SECONDS,
      maxAttempts: parsed.OTP_MAX_ATTEMPTS,
      resendCooldownSeconds: parsed.OTP_RESEND_COOLDOWN_SECONDS,
      hashSecret: otpHashSecret,
      isHashConfigured: Boolean(otpHashSecret),
    }),
    smtp: Object.freeze({
      host: parsed.SMTP_HOST,
      port: parsed.SMTP_PORT,
      secure: parsed.SMTP_SECURE,
      user: parsed.SMTP_USER,
      pass: parsed.SMTP_PASS,
      fromEmail: parsed.SMTP_FROM_EMAIL,
      isConfigured: smtpConfigured,
    }),
  });
}

let cachedEnv = null;

/**
 * Returns the validated process environment configuration (cached after first call).
 */
export function getEnv() {
  if (!cachedEnv) {
    cachedEnv = validateEnv(process.env);
  }
  return cachedEnv;
}

/**
 * Clears cached env (useful for isolated unit tests).
 */
export function resetEnvCache() {
  cachedEnv = null;
}
