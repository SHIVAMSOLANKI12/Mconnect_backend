import { HTTP_STATUS, USER_STATUSES } from "../constants/domain.js";
import { User } from "../models/User.js";
import { formatSafeUser } from "../services/auth.service.js";
import { AppError } from "../utils/AppError.js";

function extractBearerToken(authHeader) {
  if (!authHeader || typeof authHeader !== "string") return null;
  const parts = authHeader.trim().split(/\s+/);
  if (parts.length !== 2 || parts[0].toLowerCase() !== "bearer") return null;
  return parts[1] || null;
}

/**
 * Creates JWT authentication middleware.
 * Validates Bearer access token and reloads current User from DB so blocked/deleted users lose access immediately.
 *
 * @param {{ tokenService: ReturnType<import("../services/token.service.js").createTokenService>, UserModel?: typeof User }} deps
 */
export function createAuthenticateMiddleware({ tokenService, UserModel = User }) {
  return async (req, _res, next) => {
    try {
      const token = extractBearerToken(req.headers.authorization);
      if (!token) {
        throw new AppError("Authentication required", HTTP_STATUS.UNAUTHORIZED, {
          code: "MISSING_ACCESS_TOKEN",
        });
      }

      const decoded = tokenService.verifyAccessToken(token);
      let user;
      try {
        user = await UserModel.findById(decoded.sub);
      } catch (lookupErr) {
        if (lookupErr?.name === "CastError") {
          throw new AppError("Invalid authentication token", HTTP_STATUS.UNAUTHORIZED, {
            code: "INVALID_ACCESS_TOKEN",
          });
        }
        throw lookupErr;
      }

      if (!user) {
        throw new AppError("Account not found or no longer active", HTTP_STATUS.UNAUTHORIZED, {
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

      // Attach authoritative DB user state — never trust role claim alone from client or stale token
      req.user = formatSafeUser(user);
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

/**
 * Optional JWT authentication middleware for public endpoints accepting logged-in visitors
 * (e.g. POST /api/v1/businesses/qr/:token/scan).
 *
 * - If Authorization header is completely absent (`undefined`), continues anonymously.
 * - If Authorization header IS supplied (including empty string, malformed, invalid, expired,
 *   deleted user, or blocked account), validates strictly and rejects with 401/403 —
 *   NEVER silently degrades invalid credentials to anonymous.
 * - Unverified email accounts with valid JWTs are permitted per `authenticate` middleware policy.
 */
export function createOptionalAuthenticateMiddleware({ tokenService, UserModel = User }) {
  const strictAuthenticate = createAuthenticateMiddleware({ tokenService, UserModel });
  return (req, res, next) => {
    if (req.headers.authorization === undefined) {
      return next();
    }
    return strictAuthenticate(req, res, next);
  };
}
