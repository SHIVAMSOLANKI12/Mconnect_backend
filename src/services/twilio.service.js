import twilio from "twilio";
import { logger } from "../config/logger.js";
import { HTTP_STATUS } from "../constants/domain.js";
import { AppError } from "../utils/AppError.js";
import { maskMobile } from "../utils/phone.js";

const DEFAULT_TIMEOUT_MS = 10000;

function mapTwilioError(err, action) {
  const code = err?.code;
  const status = err?.status;

  if (code === 20404 || code === 60204) {
    return new AppError("OTP has expired or is no longer valid", HTTP_STATUS.BAD_REQUEST, {
      code: "OTP_EXPIRED",
    });
  }

  if (code === 60202 || code === 60203 || status === 429 || code === 20429) {
    return new AppError(
      "Too many OTP attempts. Please wait before trying again.",
      HTTP_STATUS.TOO_MANY_REQUESTS,
      { code: "OTP_RATE_LIMITED" }
    );
  }

  if (code === 60200 || code === 21211) {
    return new AppError(
      "Please provide a valid mobile number for OTP verification",
      HTTP_STATUS.BAD_REQUEST,
      { code: "INVALID_MOBILE_NUMBER" }
    );
  }

  if (err?.code === "ECONNABORTED" || err?.code === "ETIMEDOUT" || /timeout/i.test(err?.message || "")) {
    return new AppError(
      "OTP service timed out. Please try again shortly.",
      HTTP_STATUS.SERVICE_UNAVAILABLE,
      { code: "OTP_PROVIDER_TIMEOUT" }
    );
  }

  return new AppError(
    action === "send"
      ? "Unable to send OTP right now. Please try again later."
      : "Unable to verify OTP right now. Please try again later.",
    HTTP_STATUS.SERVICE_UNAVAILABLE,
    { code: "OTP_PROVIDER_ERROR" }
  );
}

/**
 * Creates a Twilio Verify service wrapper.
 * Uses Twilio Verify to generate, deliver, and check OTPs (never custom OTP generation).
 *
 * @param {{ accountSid?: string, authToken?: string, verifyServiceSid?: string, isConfigured: boolean }} twilioConfig
 * @param {((sid: string, token: string, opts: object) => any)} [clientFactory]
 */
export function createTwilioService(twilioConfig, clientFactory = twilio) {
  let client = null;

  function getClient() {
    if (!twilioConfig?.isConfigured) {
      throw new AppError(
        "OTP verification service is not configured",
        HTTP_STATUS.SERVICE_UNAVAILABLE,
        { code: "OTP_PROVIDER_NOT_CONFIGURED" }
      );
    }

    if (!client) {
      client = clientFactory(twilioConfig.accountSid, twilioConfig.authToken, {
        timeout: DEFAULT_TIMEOUT_MS,
      });
    }

    return client;
  }

  /**
   * Sends an SMS OTP to a normalized E.164 mobile number using Twilio Verify.
   * @param {string} mobileE164
   */
  async function sendVerificationOtp(mobileE164) {
    const twilioClient = getClient();

    try {
      const verification = await twilioClient.verify.v2
        .services(twilioConfig.verifyServiceSid)
        .verifications.create({
          to: mobileE164,
          channel: "sms",
        });

      return {
        sid: verification?.sid || null,
        status: verification?.status || "pending",
      };
    } catch (err) {
      logger.error(
        {
          provider: "twilio",
          action: "send_otp",
          mobile: maskMobile(mobileE164),
          providerCode: err?.code,
          providerStatus: err?.status,
        },
        "Twilio Verify send OTP failed"
      );
      throw mapTwilioError(err, "send");
    }
  }

  /**
   * Verifies an OTP code via Twilio Verify. Never logs or returns the OTP code.
   * @param {string} mobileE164
   * @param {string} otpCode
   */
  async function checkVerificationOtp(mobileE164, otpCode) {
    const twilioClient = getClient();

    try {
      const check = await twilioClient.verify.v2
        .services(twilioConfig.verifyServiceSid)
        .verificationChecks.create({
          to: mobileE164,
          code: otpCode,
        });

      return {
        sid: check?.sid || null,
        status: check?.status || "pending",
        approved: check?.status === "approved",
      };
    } catch (err) {
      logger.error(
        {
          provider: "twilio",
          action: "verify_otp",
          mobile: maskMobile(mobileE164),
          providerCode: err?.code,
          providerStatus: err?.status,
        },
        "Twilio Verify check OTP failed"
      );
      throw mapTwilioError(err, "verify");
    }
  }

  return {
    isConfigured: () => Boolean(twilioConfig?.isConfigured),
    sendVerificationOtp,
    checkVerificationOtp,
  };
}
