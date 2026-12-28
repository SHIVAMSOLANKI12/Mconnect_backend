import { describe, expect, it } from "vitest";
import { validateEnv } from "../config/env.js";

const VALID_PROD_ENV = {
  NODE_ENV: "production",
  PORT: "8080",
  API_PREFIX: "/api/v1/",
  MONGODB_URI: "mongodb+srv://placeholder:placeholder@cluster.example.net/mconnect",
  CORS_ORIGINS: "https://mconnect.example.com, https://admin.mconnect.example.com",
  FRONTEND_URL: "https://app.mconnect.example.com",
  BODY_LIMIT: "2mb",
  RATE_LIMIT_MAX: "250",
  SWAGGER_ENABLED: "false",
  JWT_ACCESS_SECRET: "a".repeat(40),
  JWT_REFRESH_SECRET: "b".repeat(40),
  OTP_HASH_SECRET: "o".repeat(40),
  SMTP_HOST: "smtp.gmail.com",
  SMTP_PORT: "587",
  SMTP_SECURE: "false",
  SMTP_USER: "sender@gmail.com",
  SMTP_PASS: "placeholder-app-pass",
  SMTP_FROM_EMAIL: "sender@gmail.com",
  COOKIE_SECURE: "true",
  COOKIE_SAME_SITE: "none",
  QR_PUBLIC_BASE_URL: "https://mconnect.example.com",
  QR_SCAN_HMAC_SECRET: "s".repeat(40),
};

describe("validateEnv", () => {
  it("applies safe defaults in development without DB or SMTP secrets", () => {
    const env = validateEnv({ NODE_ENV: "development" });

    expect(env.nodeEnv).toBe("development");
    expect(env.port).toBe(5000);
    expect(env.apiPrefix).toBe("/api/v1");
    expect(env.mongo.isConfigured).toBe(false);
    expect(env.smtp.host).toBe("smtp.gmail.com");
    expect(env.smtp.port).toBe(587);
    expect(env.smtp.secure).toBe(false);
    expect(env.smtp.isConfigured).toBe(false);
    expect(env.jwt.isConfigured).toBe(false);
    expect(env.otp.sessionTtlSeconds).toBe(300);
    expect(env.otp.maxAttempts).toBe(5);
    expect(env.otp.resendCooldownSeconds).toBe(60);
    expect(env.cors.origins).toEqual(["http://localhost:3000", "http://127.0.0.1:3000"]);
  });

  it("throws EnvValidationError in production when SMTP credentials are missing", () => {
    expect(() =>
      validateEnv({
        NODE_ENV: "production",
        MONGODB_URI: "",
      })
    ).toThrow(/SMTP_USER/);
  });

  it("rejects invalid SMTP_FROM_EMAIL and invalid SMTP_PORT", () => {
    expect(() =>
      validateEnv({
        NODE_ENV: "development",
        SMTP_PORT: "99999",
        SMTP_FROM_EMAIL: "not-an-email",
      })
    ).toThrow(/Invalid environment configuration/);
  });

  it("rejects identical JWT access and refresh secrets in production", () => {
    expect(() =>
      validateEnv({
        ...VALID_PROD_ENV,
        JWT_REFRESH_SECRET: VALID_PROD_ENV.JWT_ACCESS_SECRET,
      })
    ).toThrow(/must differ from JWT_ACCESS_SECRET/);
  });

  it("rejects COOKIE_SAME_SITE=none when COOKIE_SECURE=false", () => {
    expect(() =>
      validateEnv({
        ...VALID_PROD_ENV,
        COOKIE_SECURE: "false",
        COOKIE_SAME_SITE: "none",
      })
    ).toThrow(/COOKIE_SECURE/);
  });

  it("rejects invalid MONGODB_URI protocol", () => {
    expect(() =>
      validateEnv({
        NODE_ENV: "development",
        MONGODB_URI: "postgres://user:pass@localhost:5432/db",
      })
    ).toThrow(/mongodb:\/\//);
  });

  it("rejects out-of-range PORT and invalid BODY_LIMIT", () => {
    expect(() =>
      validateEnv({
        NODE_ENV: "development",
        PORT: "99999",
        BODY_LIMIT: "huge",
      })
    ).toThrow(/Invalid environment configuration/);
  });

  it("parses valid production SMTP configuration and merges FRONTEND_URL into CORS", () => {
    const env = validateEnv(VALID_PROD_ENV);

    expect(env.isProduction).toBe(true);
    expect(env.port).toBe(8080);
    expect(env.apiPrefix).toBe("/api/v1");
    expect(env.mongo.isConfigured).toBe(true);
    expect(env.smtp.isConfigured).toBe(true);
    expect(env.smtp.host).toBe("smtp.gmail.com");
    expect(env.smtp.port).toBe(587);
    expect(env.smtp.secure).toBe(false);
    expect(env.jwt.isConfigured).toBe(true);
    expect(env.cookie.secure).toBe(true);
    expect(env.cookie.sameSite).toBe("none");
    expect(env.cors.origins).toEqual([
      "https://mconnect.example.com",
      "https://admin.mconnect.example.com",
      "https://app.mconnect.example.com",
    ]);
    expect(env.swagger.enabled).toBe(false);
    expect(env.qr.publicBaseUrl).toBe("https://mconnect.example.com");
    expect(env.qrScan.isConfigured).toBe(true);
    expect(env.qrScan.dedupeWindowSeconds).toBe(3600);
    expect(env.qrScan.analyticsTimezone).toBe("Asia/Kolkata");
  });
});
