import pino from "pino";

/**
 * Creates a production-grade structured JSON (NDJSON) Pino logger instance.
 *
 * - Emits one compact JSON line per event (compatible with Render, Railway, Docker,
 *   CloudWatch, Datadog, Loki, etc.).
 * - Uses human-readable string level labels ("info", "warn", "error", ...).
 * - Redacts sensitive headers, cookies, OTP codes, tokens, and provider secrets.
 * - Optional: set LOG_FORMAT=pretty locally if you want colored dev formatting.
 *
 * @param {{ level?: string, nodeEnv?: string, serviceName?: string, format?: string }} options
 */
export function createLogger({
  level = process.env.LOG_LEVEL || "info",
  nodeEnv = process.env.NODE_ENV || "development",
  serviceName = process.env.SERVICE_NAME || "mconnect-backend",
  format = (process.env.LOG_FORMAT || "json").toLowerCase(),
} = {}) {
  const baseConfig = {
    level,
    base: {
      service: serviceName,
      env: nodeEnv,
    },
    redact: {
      paths: [
        "req.headers.authorization",
        "req.headers.cookie",
        "req.cookies",
        "res.headers['set-cookie']",
        "*.authorization",
        "*.cookie",
        "*.password",
        "*.code",
        "*.otp",
        "*.otpHash",
        "*.token",
        "*.rawToken",
        "*.tokenHash",
        "qrCodeValue",
        "qrPayload",
        "qrToken",
        "*.qrCodeValue",
        "*.qrPayload",
        "*.qrToken",
        "err.keyValue.qrCodeValue",
        "err.keyValue.qrPayload",
        "err.keyValue.qrToken",
        "*.QR_PUBLIC_BASE_URL",
        "*.accessToken",
        "*.refreshToken",
        "*.authToken",
        "*.apiKey",
        "*.pass",
        "*.smtpPass",
        "*.providerVerificationSid",
        "*.providerMessageId",
        "*.mongodbUri",
        "*.MONGODB_URI",
        "*.TWILIO_AUTH_TOKEN",
        "*.RESEND_API_KEY",
        "*.SMTP_USER",
        "*.SMTP_PASS",
        "*.JWT_ACCESS_SECRET",
        "*.JWT_REFRESH_SECRET",
        "*.OTP_HASH_SECRET",
        "*.ADMIN_BOOTSTRAP_SECRET",
      ],
      censor: "[REDACTED]",
    },
    serializers: {
      err: pino.stdSerializers.err,
    },
    timestamp: pino.stdTimeFunctions.isoTime,
  };

  // Only allow pretty output explicitly outside production
  if (format === "pretty" && nodeEnv !== "production") {
    return pino({
      ...baseConfig,
      transport: {
        target: "pino-pretty",
        options: {
          colorize: true,
          singleLine: true,
          translateTime: "SYS:HH:MM:ss",
          ignore: "pid,hostname,service,env",
        },
      },
    });
  }

  // Production-standard single-line NDJSON with readable level labels
  return pino({
    ...baseConfig,
    formatters: {
      level(label) {
        return { level: label };
      },
    },
  });
}

export const logger = createLogger();
