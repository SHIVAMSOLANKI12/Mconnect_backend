import { logger } from "../config/logger.js";
import {
  HTTP_STATUS,
  OTP_PROVIDERS,
  OTP_PURPOSES,
  OTP_SESSION_STATUSES,
  USER_ROLES,
  USER_STATUSES,
} from "../constants/domain.js";
import { OtpSession } from "../models/OtpSession.js";
import { User } from "../models/User.js";
import { AppError } from "../utils/AppError.js";
import { maskEmail, normalizeEmail } from "../utils/email.js";
import {
  buildOtpEmailContent,
  DEFAULT_OTP_LENGTH,
  generateNumericOtp,
  hashOtp,
  verifyOtpHash,
} from "../utils/otp.js";
import { tryNormalizeIndianMobile } from "../utils/phone.js";

/**
 * Formats a User document into a strictly safe client profile.
 * Clearly distinguishes verified email from unverified optional mobile.
 */
export function formatSafeUser(user) {
  return {
    id: user._id.toString(),
    email: user.email,
    emailVerifiedAt: user.emailVerifiedAt || null,
    mobile: user.mobile || null,
    mobileVerifiedAt: user.mobileVerifiedAt || null,
    role: user.role,
    status: user.status,
  };
}

/**
 * Creates Email OTP authentication orchestration service (powered by Gmail SMTP / Nodemailer).
 * Keeps `User` strictly separate from future `Member` directory profiles.
 */
export function createAuthService({
  env,
  emailService,
  tokenService,
  UserModel = User,
  OtpSessionModel = OtpSession,
  otpGenerator = generateNumericOtp,
}) {
  function assertOtpHashSecret() {
    if (!env.otp?.isHashConfigured) {
      throw new AppError(
        "Authentication secrets are not configured",
        HTTP_STATUS.SERVICE_UNAVAILABLE,
        { code: "AUTH_NOT_CONFIGURED" }
      );
    }
  }

  /**
   * Generates a CSPRNG 6-digit OTP, enforces resend cooldown, sends email via Resend,
   * and persists ONLY its HMAC-SHA256 hash in MongoDB.
   * Returns a generic response to avoid exposing account existence.
   */
  async function sendOtp({ email, purpose }) {
    const normalizedEmail = normalizeEmail(email);
    assertOtpHashSecret();

    if (!emailService?.isConfigured()) {
      throw new AppError(
        "Email verification service is not configured",
        HTTP_STATUS.SERVICE_UNAVAILABLE,
        { code: "EMAIL_PROVIDER_NOT_CONFIGURED" }
      );
    }

    const now = Date.now();
    const nowDate = new Date(now);
    const cooldownMs = env.otp.resendCooldownSeconds * 1000;
    const reservationExpiry = new Date(now + cooldownMs);

    // Enforce per-email resend cooldown across all active/historical sends
    const latestAnyPurpose = await OtpSessionModel.findOne({
      email: normalizedEmail,
    }).sort({ createdAt: -1 });

    if (latestAnyPurpose?.createdAt) {
      const elapsedMs = now - new Date(latestAnyPurpose.createdAt).getTime();
      if (elapsedMs < cooldownMs) {
        const retryAfterSeconds = Math.max(1, Math.ceil((cooldownMs - elapsedMs) / 1000));
        throw new AppError(
          `Please wait ${retryAfterSeconds} second(s) before requesting another OTP.`,
          HTTP_STATUS.TOO_MANY_REQUESTS,
          { code: "OTP_RESEND_COOLDOWN", details: { retryAfterSeconds } }
        );
      }
    }

    const otpCode = otpGenerator(DEFAULT_OTP_LENGTH);
    const otpHash = hashOtp({
      email: normalizedEmail,
      purpose,
      code: otpCode,
      secret: env.otp.hashSecret,
    });

    // F10: Atomically reserve in-flight send eligibility per email using partial unique index
    // (`status: "reserving"`) BEFORE calling SMTP (SMTP never runs inside a MongoDB transaction).
    // If a crashed reservation has expired, reclaim it atomically.
    let reservation = await OtpSessionModel.findOneAndUpdate(
      {
        email: normalizedEmail,
        status: OTP_SESSION_STATUSES.RESERVING,
        expiresAt: { $lte: nowDate },
      },
      {
        $set: {
          purpose,
          provider: OTP_PROVIDERS.SMTP,
          providerMessageId: null,
          otpHash,
          attempts: 0,
          maxAttempts: env.otp.maxAttempts,
          expiresAt: reservationExpiry,
          verifiedAt: null,
        },
      },
      { new: true }
    );

    if (!reservation) {
      try {
        reservation = await OtpSessionModel.create({
          email: normalizedEmail,
          purpose,
          provider: OTP_PROVIDERS.SMTP,
          providerMessageId: null,
          otpHash,
          attempts: 0,
          maxAttempts: env.otp.maxAttempts,
          status: OTP_SESSION_STATUSES.RESERVING,
          expiresAt: reservationExpiry,
          verifiedAt: null,
        });
      } catch (err) {
        if (err?.code === 11000) {
          throw new AppError(
            `Please wait ${env.otp.resendCooldownSeconds} second(s) before requesting another OTP.`,
            HTTP_STATUS.TOO_MANY_REQUESTS,
            {
              code: "OTP_RESEND_COOLDOWN",
              details: { retryAfterSeconds: env.otp.resendCooldownSeconds },
            }
          );
        }
        throw err;
      }
    }

    const emailContent = buildOtpEmailContent({
      code: otpCode,
      purpose,
      expiresInSeconds: env.otp.sessionTtlSeconds,
    });

    // Deliver email via SMTP OUTSIDE any DB transaction; on delivery failure, release ONLY the
    // reservation doc so any previously valid `pending` OTP session remains intact.
    let sendResult;
    try {
      sendResult = await emailService.sendEmail({
        to: normalizedEmail,
        subject: emailContent.subject,
        text: emailContent.text,
        html: emailContent.html,
      });
    } catch (err) {
      // Keep reservation briefly on timeout/ambiguous outcome to discourage spam retries;
      // mark failed immediately on definite rejections.
      const isTimeout = err?.code === "EMAIL_PROVIDER_TIMEOUT";
      if (isTimeout) {
        await OtpSessionModel.findOneAndUpdate(
          { _id: reservation._id, status: OTP_SESSION_STATUSES.RESERVING },
          {
            $set: {
              status: OTP_SESSION_STATUSES.FAILED,
              expiresAt: reservationExpiry,
            },
          },
          { new: true }
        );
      } else if (typeof OtpSessionModel.deleteOne === "function") {
        await OtpSessionModel.deleteOne({
          _id: reservation._id,
          status: OTP_SESSION_STATUSES.RESERVING,
        });
      } else {
        await OtpSessionModel.findOneAndUpdate(
          { _id: reservation._id, status: OTP_SESSION_STATUSES.RESERVING },
          {
            $set: {
              status: OTP_SESSION_STATUSES.FAILED,
              expiresAt: nowDate,
            },
          },
          { new: true }
        );
      }
      logger.warn(
        {
          provider: "smtp",
          action: "send_otp_email",
          email: maskEmail(normalizedEmail),
          purpose,
          errorCode: err?.code,
        },
        "Failed to deliver Email OTP"
      );
      throw err;
    }

    // Expire any older pending sessions for the same email + purpose
    if (typeof OtpSessionModel.updateMany === "function") {
      await OtpSessionModel.updateMany(
        {
          email: normalizedEmail,
          purpose,
          status: OTP_SESSION_STATUSES.PENDING,
        },
        {
          $set: { status: OTP_SESSION_STATUSES.EXPIRED },
        }
      );
    }

    const expiresAt = new Date(now + env.otp.sessionTtlSeconds * 1000);

    // Activate reservation into the verifiable `pending` OTP session (releases unique reserving slot)
    await OtpSessionModel.findOneAndUpdate(
      {
        _id: reservation._id,
        status: OTP_SESSION_STATUSES.RESERVING,
      },
      {
        $set: {
          status: OTP_SESSION_STATUSES.PENDING,
          providerMessageId: sendResult?.messageId || null,
          otpHash,
          expiresAt,
        },
      },
      { new: true }
    );

    logger.info(
      {
        provider: "smtp",
        action: "send_otp_email",
        email: maskEmail(normalizedEmail),
        purpose,
        expiresInSeconds: env.otp.sessionTtlSeconds,
      },
      "Email OTP dispatched"
    );

    return {
      purpose,
      expiresInSeconds: env.otp.sessionTtlSeconds,
      resendCooldownSeconds: env.otp.resendCooldownSeconds,
    };
  }

  /**
   * Verifies a 6-digit Email OTP against an active hashed OTP session.
   * - Enforces exact email + purpose match, expiry, max attempts, and constant-time comparison.
   * - Atomically increments attempts BEFORE checking the hash to block concurrent brute force.
   * - Atomically consumes pending -> approved to prevent concurrent replay.
   * - Registration stores optional mobile as UNVERIFIED (`mobileVerifiedAt: null`).
   * - Never allows blocked users to authenticate.
   */
  async function verifyOtp({ email, code, purpose, mobile }) {
    const normalizedEmail = normalizeEmail(email);
    assertOtpHashSecret();
    const now = new Date();

    const session = await OtpSessionModel.findOne({
      email: normalizedEmail,
      purpose,
      status: OTP_SESSION_STATUSES.PENDING,
    }).sort({ createdAt: -1 });

    if (!session) {
      throw new AppError(
        "No active OTP request found. Please request a new OTP.",
        HTTP_STATUS.BAD_REQUEST,
        { code: "OTP_SESSION_NOT_FOUND" }
      );
    }

    if (session.expiresAt <= now) {
      await OtpSessionModel.findOneAndUpdate(
        { _id: session._id, status: OTP_SESSION_STATUSES.PENDING },
        { $set: { status: OTP_SESSION_STATUSES.EXPIRED } },
        { new: true }
      );
      throw new AppError(
        "OTP has expired. Please request a new OTP.",
        HTTP_STATUS.BAD_REQUEST,
        { code: "OTP_EXPIRED" }
      );
    }

    const maxAttempts = session.maxAttempts || env.otp.maxAttempts;
    if (session.attempts >= maxAttempts) {
      await OtpSessionModel.findOneAndUpdate(
        { _id: session._id, status: OTP_SESSION_STATUSES.PENDING },
        { $set: { status: OTP_SESSION_STATUSES.FAILED } },
        { new: true }
      );
      throw new AppError(
        "Maximum OTP verification attempts exceeded. Please request a new OTP.",
        HTTP_STATUS.TOO_MANY_REQUESTS,
        { code: "OTP_MAX_ATTEMPTS_EXCEEDED" }
      );
    }

    // Atomically reserve one verification attempt before comparing the hash
    const attemptSession = await OtpSessionModel.findOneAndUpdate(
      {
        _id: session._id,
        email: normalizedEmail,
        purpose,
        status: OTP_SESSION_STATUSES.PENDING,
        expiresAt: { $gt: now },
        attempts: { $lt: maxAttempts },
      },
      {
        $inc: { attempts: 1 },
      },
      { new: true }
    );

    if (!attemptSession) {
      const latest = await OtpSessionModel.findById(session._id);
      if (latest && latest.attempts >= (latest.maxAttempts || maxAttempts)) {
        throw new AppError(
          "Maximum OTP verification attempts exceeded. Please request a new OTP.",
          HTTP_STATUS.TOO_MANY_REQUESTS,
          { code: "OTP_MAX_ATTEMPTS_EXCEEDED" }
        );
      }
      throw new AppError(
        "OTP session has already been used or expired. Please request a new OTP.",
        HTTP_STATUS.BAD_REQUEST,
        { code: "OTP_SESSION_ALREADY_USED" }
      );
    }

    const isMatch = verifyOtpHash({
      email: normalizedEmail,
      purpose,
      code,
      expectedHash: attemptSession.otpHash,
      secret: env.otp.hashSecret,
    });

    if (!isMatch) {
      if (attemptSession.attempts >= maxAttempts) {
        await OtpSessionModel.findOneAndUpdate(
          { _id: session._id, status: OTP_SESSION_STATUSES.PENDING },
          { $set: { status: OTP_SESSION_STATUSES.FAILED } },
          { new: true }
        );
        throw new AppError(
          "Maximum OTP verification attempts exceeded. Please request a new OTP.",
          HTTP_STATUS.TOO_MANY_REQUESTS,
          { code: "OTP_MAX_ATTEMPTS_EXCEEDED" }
        );
      }

      throw new AppError("Invalid OTP code. Please try again.", HTTP_STATUS.BAD_REQUEST, {
        code: "INVALID_OTP",
      });
    }

    // Atomic conditional consume prevents concurrent OTP replay against the same session
    const consumedSession = await OtpSessionModel.findOneAndUpdate(
      {
        _id: session._id,
        email: normalizedEmail,
        purpose,
        status: OTP_SESSION_STATUSES.PENDING,
        expiresAt: { $gt: now },
      },
      {
        $set: {
          status: OTP_SESSION_STATUSES.APPROVED,
          verifiedAt: now,
        },
      },
      { new: true }
    );

    if (!consumedSession) {
      throw new AppError(
        "OTP session has already been used or expired. Please request a new OTP.",
        HTTP_STATUS.BAD_REQUEST,
        { code: "OTP_SESSION_ALREADY_USED" }
      );
    }

    let user = await UserModel.findOne({ email: normalizedEmail });
    let isNewUser = false;

    if (purpose === OTP_PURPOSES.REGISTRATION) {
      if (user) {
        if (user.status === USER_STATUSES.BLOCKED) {
          throw new AppError(
            "Your account has been blocked. Please contact support.",
            HTTP_STATUS.FORBIDDEN,
            { code: "ACCOUNT_BLOCKED" }
          );
        }
        throw new AppError(
          "An account with this email address already exists. Please log in.",
          HTTP_STATUS.CONFLICT,
          { code: "ACCOUNT_ALREADY_EXISTS" }
        );
      }

      const normalizedMobile = mobile ? tryNormalizeIndianMobile(mobile) : null;

      // Hardcode default role; mobile is optional and NEVER marked verified by email OTP
      try {
        user = await UserModel.create({
          email: normalizedEmail,
          ...(normalizedMobile ? { mobile: normalizedMobile } : {}),
          role: USER_ROLES.COMMUNITY_MEMBER,
          status: USER_STATUSES.ACTIVE,
          emailVerifiedAt: now,
          mobileVerifiedAt: null,
          lastLoginAt: now,
        });
      } catch (err) {
        if (err?.code === 11000) {
          throw new AppError(
            "An account with this email or mobile number already exists.",
            HTTP_STATUS.CONFLICT,
            { code: "ACCOUNT_ALREADY_EXISTS" }
          );
        }
        throw err;
      }
      isNewUser = true;
    } else {
      if (!user) {
        throw new AppError(
          "Invalid credentials or account not registered.",
          HTTP_STATUS.UNAUTHORIZED,
          { code: "AUTHENTICATION_FAILED" }
        );
      }

      if (user.status === USER_STATUSES.BLOCKED) {
        throw new AppError(
          "Your account has been blocked. Please contact support.",
          HTTP_STATUS.FORBIDDEN,
          { code: "ACCOUNT_BLOCKED" }
        );
      }

      if (!user.emailVerifiedAt) {
        user.emailVerifiedAt = now;
      }
      user.lastLoginAt = now;
      await user.save();
    }

    const access = tokenService.signAccessToken(user);
    const refresh = await tokenService.createRefreshTokenSession(user._id);

    return {
      accessToken: access.accessToken,
      expiresIn: access.expiresIn,
      expiresInSeconds: access.expiresInSeconds,
      refreshToken: refresh.rawToken,
      isNewUser,
      user: formatSafeUser(user),
    };
  }

  /**
   * Atomically rotates a valid refresh token and issues a fresh access token.
   */
  async function refreshSession(rawRefreshToken) {
    const rotated = await tokenService.rotateRefreshToken(rawRefreshToken);
    const user = await UserModel.findById(rotated.userId);

    if (!user) {
      await tokenService.revokeTokenFamily(rotated.familyId, "session_invalid");
      throw new AppError("Account no longer exists", HTTP_STATUS.UNAUTHORIZED, {
        code: "INVALID_SESSION",
      });
    }

    if (user.status === USER_STATUSES.BLOCKED) {
      await tokenService.revokeTokenFamily(rotated.familyId, "account_blocked");
      throw new AppError(
        "Your account has been blocked. Please contact support.",
        HTTP_STATUS.FORBIDDEN,
        { code: "ACCOUNT_BLOCKED" }
      );
    }

    const access = tokenService.signAccessToken(user);

    return {
      accessToken: access.accessToken,
      expiresIn: access.expiresIn,
      expiresInSeconds: access.expiresInSeconds,
      refreshToken: rotated.rawToken,
      user: formatSafeUser(user),
    };
  }

  /**
   * Revokes the current refresh token session.
   */
  async function logoutSession(rawRefreshToken) {
    await tokenService.revokeRefreshToken(rawRefreshToken);
  }

  /**
   * Loads safe user profile for GET /api/v1/auth/me.
   */
  async function getCurrentUser(userId) {
    const user = await UserModel.findById(userId);
    if (!user) {
      throw new AppError("User not found", HTTP_STATUS.UNAUTHORIZED, {
        code: "INVALID_SESSION",
      });
    }
    if (user.status === USER_STATUSES.BLOCKED) {
      throw new AppError(
        "Your account has been blocked. Please contact support.",
        HTTP_STATUS.FORBIDDEN,
        { code: "ACCOUNT_BLOCKED" }
      );
    }
    return formatSafeUser(user);
  }

  return {
    sendOtp,
    verifyOtp,
    refreshSession,
    logoutSession,
    getCurrentUser,
  };
}
