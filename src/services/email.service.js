import nodemailer from "nodemailer";
import { logger } from "../config/logger.js";
import { HTTP_STATUS } from "../constants/domain.js";
import { AppError } from "../utils/AppError.js";

const SMTP_CONNECTION_TIMEOUT_MS = 10000;
const SMTP_GREETING_TIMEOUT_MS = 10000;
const SMTP_SOCKET_TIMEOUT_MS = 15000;

const ALLOWED_SMTP_ERROR_CODES = new Set([
  "ETIMEDOUT",
  "ESOCKET",
  "ECONNECTION",
  "EAUTH",
  "EENVELOPE",
  "EMESSAGE",
]);

function mapSmtpError(err) {
  const code = err?.code;
  const parsedResponseCode = Number(err?.responseCode);
  const safeResponseCode =
    Number.isInteger(parsedResponseCode) &&
    parsedResponseCode >= 400 &&
    parsedResponseCode < 600
      ? parsedResponseCode
      : undefined;
  const safeProviderCode = ALLOWED_SMTP_ERROR_CODES.has(code) ? code : undefined;

  const attachSafeMeta = (appErr) => {
    // F4: Attach validated numeric SMTP status & allowlisted provider code for internal
    // worker retry classification WITHOUT exposing raw SMTP responses/recipients/secrets.
    if (safeResponseCode !== undefined) appErr.responseCode = safeResponseCode;
    if (safeProviderCode !== undefined) appErr.providerCode = safeProviderCode;
    return appErr;
  };

  if (code === "ETIMEDOUT" || code === "ESOCKET" || /timeout/i.test(err?.message || "")) {
    return attachSafeMeta(
      new AppError(
        "Email service timed out. Please try again shortly.",
        HTTP_STATUS.SERVICE_UNAVAILABLE,
        { code: "EMAIL_PROVIDER_TIMEOUT" }
      )
    );
  }

  if (code === "EAUTH" || safeResponseCode === 535 || safeResponseCode === 534) {
    return attachSafeMeta(
      new AppError(
        "Unable to authenticate with email service right now.",
        HTTP_STATUS.BAD_GATEWAY,
        { code: "EMAIL_PROVIDER_ERROR" }
      )
    );
  }

  if (safeResponseCode !== undefined) {
    return attachSafeMeta(
      new AppError(
        "Unable to send email notification right now.",
        HTTP_STATUS.BAD_GATEWAY,
        { code: "EMAIL_PROVIDER_ERROR" }
      )
    );
  }

  return attachSafeMeta(
    new AppError(
      "Unable to send email notification right now.",
      HTTP_STATUS.SERVICE_UNAVAILABLE,
      { code: "EMAIL_PROVIDER_ERROR" }
    )
  );
}

function hasHeaderInjection(value) {
  if (Array.isArray(value)) {
    return value.some((item) => hasHeaderInjection(item));
  }
  return typeof value === "string" && /[\r\n\u0000]/.test(value);
}

/**
 * Creates a reusable SMTP email service powered by Nodemailer (e.g. Gmail SMTP on port 587 with STARTTLS).
 *
 * Security guarantees:
 * - Enforces STARTTLS (`requireTLS: true`) when `secure` is false (port 587).
 * - Never logs SMTP passwords, email bodies, OTP codes, or full error responses containing credentials.
 *
 * @param {{ host?: string, port?: number, secure?: boolean, user?: string, pass?: string, fromEmail?: string, isConfigured: boolean }} smtpConfig
 * @param {((options: object) => any)} [transportFactory]
 */
export function createEmailService(
  smtpConfig,
  transportFactory = (options) => nodemailer.createTransport(options)
) {
  let transporter = null;

  function getTransporter() {
    if (!smtpConfig?.isConfigured) {
      throw new AppError(
        "Email notification service is not configured",
        HTTP_STATUS.SERVICE_UNAVAILABLE,
        { code: "EMAIL_PROVIDER_NOT_CONFIGURED" }
      );
    }

    if (!transporter) {
      const useSecure = Boolean(smtpConfig.secure);
      transporter = transportFactory({
        host: smtpConfig.host,
        port: smtpConfig.port,
        secure: useSecure,
        requireTLS: !useSecure,
        auth: {
          user: smtpConfig.user,
          pass: smtpConfig.pass,
        },
        connectionTimeout: SMTP_CONNECTION_TIMEOUT_MS,
        greetingTimeout: SMTP_GREETING_TIMEOUT_MS,
        socketTimeout: SMTP_SOCKET_TIMEOUT_MS,
      });
    }

    return transporter;
  }

  /**
   * Sends a transactional email via configured SMTP transport.
   *
   * @param {{ to: string | string[], subject: string, html?: string, text?: string, replyTo?: string }} payload
   */
  async function sendEmail({ to, subject, html, text, replyTo }) {
    if (!to || !subject || (!html && !text)) {
      throw new AppError(
        "Email recipient, subject, and content are required",
        HTTP_STATUS.BAD_REQUEST,
        { code: "INVALID_EMAIL_PAYLOAD" }
      );
    }

    // F13: Reject CR/LF/NUL header-injection attempts without silently rewriting recipients
    if (
      hasHeaderInjection(to) ||
      hasHeaderInjection(subject) ||
      (replyTo !== undefined && hasHeaderInjection(replyTo))
    ) {
      throw new AppError(
        "Email header fields contain invalid control characters",
        HTTP_STATUS.BAD_REQUEST,
        { code: "INVALID_EMAIL_PAYLOAD" }
      );
    }

    const smtpTransporter = getTransporter();

    try {
      const info = await smtpTransporter.sendMail({
        from: smtpConfig.fromEmail,
        to,
        subject,
        ...(html ? { html } : {}),
        ...(text ? { text } : {}),
        ...(replyTo ? { replyTo } : {}),
      });

      return {
        sent: true,
        messageId: info?.messageId || null,
      };
    } catch (err) {
      logger.error(
        {
          provider: "smtp",
          action: "send_email",
          errorCode: err?.code,
          responseCode: err?.responseCode,
        },
        "SMTP email delivery failed"
      );
      throw mapSmtpError(err);
    }
  }

  /**
   * Optional SMTP handshake check (does not send mail and never exposes credentials).
   */
  async function verifyConnection() {
    const smtpTransporter = getTransporter();
    await smtpTransporter.verify();
    return { ok: true };
  }

  return {
    isConfigured: () => Boolean(smtpConfig?.isConfigured),
    sendEmail,
    verifyConnection,
  };
}
