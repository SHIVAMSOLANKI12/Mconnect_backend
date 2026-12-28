import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { logger } from "../config/logger.js";
import { HTTP_STATUS } from "../constants/domain.js";
import { RefreshToken } from "../models/RefreshToken.js";
import { AppError } from "../utils/AppError.js";

export const JWT_ALGORITHM = "HS256";
export const REFRESH_COOKIE_NAME = "mconnect_refresh_token";

/**
 * Creates JWT access token and atomically rotating opaque refresh token management helpers.
 *
 * @param {ReturnType<import("../config/env.js").getEnv>} env
 * @param {{ RefreshTokenModel?: typeof RefreshToken, idFactory?: () => any }} [deps]
 */
export function createTokenService(
  env,
  {
    RefreshTokenModel = RefreshToken,
    idFactory = () => new mongoose.Types.ObjectId(),
  } = {}
) {
  function assertJwtConfigured() {
    if (!env.jwt?.isConfigured) {
      throw new AppError(
        "Authentication secrets are not configured",
        HTTP_STATUS.SERVICE_UNAVAILABLE,
        { code: "AUTH_NOT_CONFIGURED" }
      );
    }
  }

  function hashRefreshToken(rawToken) {
    assertJwtConfigured();
    // HMAC-SHA256 with server secret protects stored hashes even if DB is read
    return crypto
      .createHmac("sha256", env.jwt.refreshSecret)
      .update(rawToken)
      .digest("hex");
  }

  function generateOpaqueRefreshToken() {
    return crypto.randomBytes(48).toString("base64url");
  }

  /**
   * Signs a short-lived JWT access token with restricted HS256 algorithm.
   */
  function signAccessToken(user) {
    assertJwtConfigured();

    const userId = typeof user.id === "string" ? user.id : user._id.toString();
    const payload = {
      sub: userId,
      role: user.role,
      typ: "access",
    };

    const accessToken = jwt.sign(payload, env.jwt.accessSecret, {
      algorithm: JWT_ALGORITHM,
      expiresIn: env.jwt.accessExpiresIn,
      issuer: env.jwt.issuer,
      audience: env.jwt.audience,
    });

    return {
      accessToken,
      expiresIn: env.jwt.accessExpiresIn,
      expiresInSeconds: Math.floor(env.jwt.accessExpiresInMs / 1000),
    };
  }

  /**
   * Strictly verifies an access JWT (algorithm, issuer, audience, expiry, sub, and token type).
   */
  function verifyAccessToken(token) {
    assertJwtConfigured();

    if (!token || typeof token !== "string") {
      throw new AppError("Authentication token is required", HTTP_STATUS.UNAUTHORIZED, {
        code: "MISSING_ACCESS_TOKEN",
      });
    }

    try {
      const decoded = jwt.verify(token, env.jwt.accessSecret, {
        algorithms: [JWT_ALGORITHM],
        issuer: env.jwt.issuer,
        audience: env.jwt.audience,
        ignoreExpiration: false,
      });

      if (
        !decoded ||
        typeof decoded !== "object" ||
        decoded.typ !== "access" ||
        typeof decoded.sub !== "string" ||
        decoded.sub.trim().length === 0 ||
        typeof decoded.exp !== "number"
      ) {
        throw new AppError("Invalid authentication token", HTTP_STATUS.UNAUTHORIZED, {
          code: "INVALID_ACCESS_TOKEN",
        });
      }

      return decoded;
    } catch (err) {
      if (err instanceof AppError) throw err;

      if (err?.name === "TokenExpiredError") {
        throw new AppError("Authentication token has expired", HTTP_STATUS.UNAUTHORIZED, {
          code: "ACCESS_TOKEN_EXPIRED",
        });
      }

      throw new AppError("Invalid authentication token", HTTP_STATUS.UNAUTHORIZED, {
        code: "INVALID_ACCESS_TOKEN",
      });
    }
  }

  /**
   * Returns secure cookie options aligned with refresh-token expiry.
   */
  function getRefreshCookieOptions() {
    return {
      httpOnly: true,
      secure: env.cookie.secure,
      sameSite: env.cookie.sameSite,
      path: `${env.apiPrefix}/auth`,
      maxAge: env.jwt.refreshExpiresInMs,
    };
  }

  /**
   * Returns matching clearCookie options so browsers reliably remove the cookie.
   */
  function getClearRefreshCookieOptions() {
    return {
      httpOnly: true,
      secure: env.cookie.secure,
      sameSite: env.cookie.sameSite,
      path: `${env.apiPrefix}/auth`,
    };
  }

  /**
   * Creates a new persisted refresh token session (stores hash only).
   */
  async function createRefreshTokenSession(userId, existingFamilyId = null, customId = null) {
    const rawToken = generateOpaqueRefreshToken();
    const tokenHash = hashRefreshToken(rawToken);
    const familyId = existingFamilyId || crypto.randomUUID();
    const expiresAt = new Date(Date.now() + env.jwt.refreshExpiresInMs);

    const payload = {
      ...(customId ? { _id: customId } : {}),
      userId,
      familyId,
      tokenHash,
      expiresAt,
      revokedAt: null,
      revokedReason: null,
      reuseDetectedAt: null,
      replacedByTokenId: null,
      lastUsedAt: null,
    };

    const tokenDoc = await RefreshTokenModel.create(payload);

    return {
      rawToken,
      tokenDoc,
    };
  }

  /**
   * Revokes all tokens belonging to a token family.
   * When reason is "reuse_detected", stamps reuseDetectedAt across the family so
   * any in-flight concurrent rotation detects compromise and self-revokes.
   */
  async function revokeTokenFamily(familyId, reason = "session_invalid") {
    const now = new Date();

    if (reason === "reuse_detected") {
      await RefreshTokenModel.updateMany(
        {
          familyId,
          reuseDetectedAt: null,
          revokedReason: { $ne: "account_blocked" },
        },
        {
          $set: {
            revokedAt: now,
            revokedReason: "reuse_detected",
            reuseDetectedAt: now,
          },
        }
      );
      return;
    }

    await RefreshTokenModel.updateMany(
      { familyId, revokedAt: null },
      { $set: { revokedAt: now, revokedReason: reason } }
    );
  }

  /**
   * Atomically rotates a refresh token using conditional single-document claiming.
   *
   * Concurrency & Reuse Guarantees:
   * - Single-document conditional `findOneAndUpdate` ensures at most ONE concurrent
   *   caller can claim an active, unexpired refresh token.
   * - Any second/replayed caller fails the claim, stamps `reuseDetectedAt` on the
   *   entire token family, and receives `401 REFRESH_TOKEN_REUSED`.
   * - The winning caller verifies after creating the replacement token that the
   *   claimed record was not marked with `reuseDetectedAt` while in flight; if it
   *   was, the newly created token is revoked immediately and rejected with 401.
   */
  async function rotateRefreshToken(rawToken) {
    if (!rawToken || typeof rawToken !== "string") {
      throw new AppError("Refresh token is required", HTTP_STATUS.UNAUTHORIZED, {
        code: "MISSING_REFRESH_TOKEN",
      });
    }

    const tokenHash = hashRefreshToken(rawToken);
    const now = new Date();
    const nextTokenId = idFactory();

    // Step 1: Atomic conditional claim (only succeeds if active, unrotated, unexpired)
    const claimed = await RefreshTokenModel.findOneAndUpdate(
      {
        tokenHash,
        revokedAt: null,
        replacedByTokenId: null,
        expiresAt: { $gt: now },
      },
      {
        $set: {
          revokedAt: now,
          revokedReason: "rotated",
          lastUsedAt: now,
          replacedByTokenId: nextTokenId,
        },
      },
      { new: true }
    );

    // Step 2: Claim failed — determine exact cause (invalid, expired, or reused)
    if (!claimed) {
      const existing = await RefreshTokenModel.findOne({ tokenHash });

      if (!existing) {
        throw new AppError("Invalid refresh token", HTTP_STATUS.UNAUTHORIZED, {
          code: "INVALID_REFRESH_TOKEN",
        });
      }

      if (existing.revokedReason === "account_blocked") {
        throw new AppError(
          "Your account has been blocked. Please contact support.",
          HTTP_STATUS.FORBIDDEN,
          { code: "ACCOUNT_BLOCKED" }
        );
      }

      const isAlreadyConsumedOrRevoked = Boolean(
        existing.revokedAt || existing.replacedByTokenId
      );

      if (!isAlreadyConsumedOrRevoked && existing.expiresAt <= now) {
        await RefreshTokenModel.findOneAndUpdate(
          {
            _id: existing._id,
            revokedAt: null,
            replacedByTokenId: null,
          },
          {
            $set: {
              revokedAt: now,
              revokedReason: "expired",
            },
          },
          { new: true }
        );
        throw new AppError("Refresh token has expired", HTTP_STATUS.UNAUTHORIZED, {
          code: "REFRESH_TOKEN_EXPIRED",
        });
      }

      // Reuse / concurrent replay detected — revoke the entire token family
      await revokeTokenFamily(existing.familyId, "reuse_detected");
      logger.warn(
        { userId: existing.userId?.toString(), familyId: existing.familyId },
        "Refresh token reuse detected; revoked token family"
      );
      throw new AppError(
        "Refresh token has already been used. Please sign in again.",
        HTTP_STATUS.UNAUTHORIZED,
        { code: "REFRESH_TOKEN_REUSED" }
      );
    }

    // Step 3: Winner creates replacement token with pre-linked _id in the same family
    const { rawToken: nextRawToken, tokenDoc: nextTokenDoc } = await createRefreshTokenSession(
      claimed.userId,
      claimed.familyId,
      nextTokenId
    );

    // Step 4: Race check — if a concurrent loser flagged reuseDetectedAt while we were inserting,
    // immediately revoke the entire family (including the replacement token) so no live session survives.
    const postInsertState = await RefreshTokenModel.findById(claimed._id);
    if (postInsertState?.reuseDetectedAt) {
      await revokeTokenFamily(claimed.familyId, "reuse_detected");
      throw new AppError(
        "Refresh token has already been used. Please sign in again.",
        HTTP_STATUS.UNAUTHORIZED,
        { code: "REFRESH_TOKEN_REUSED" }
      );
    }

    return {
      userId: claimed.userId,
      familyId: claimed.familyId,
      rawToken: nextRawToken,
      tokenDoc: nextTokenDoc,
    };
  }

  /**
   * Revokes a single refresh token on logout (idempotent).
   */
  async function revokeRefreshToken(rawToken) {
    if (!rawToken || typeof rawToken !== "string") return false;
    const tokenHash = hashRefreshToken(rawToken);
    const result = await RefreshTokenModel.findOneAndUpdate(
      { tokenHash, revokedAt: null },
      { $set: { revokedAt: new Date(), revokedReason: "logout", lastUsedAt: new Date() } },
      { new: true }
    );
    return Boolean(result);
  }

  return {
    hashRefreshToken,
    signAccessToken,
    verifyAccessToken,
    getRefreshCookieOptions,
    getClearRefreshCookieOptions,
    createRefreshTokenSession,
    rotateRefreshToken,
    revokeRefreshToken,
    revokeTokenFamily,
  };
}
