import { HTTP_STATUS } from "../constants/domain.js";
import { AppError } from "../utils/AppError.js";

/**
 * Ensures the authenticated user has a verified email address (`emailVerifiedAt`).
 * Must always run after `authenticate` middleware.
 */
export function requireEmailVerified(req, _res, next) {
  if (!req.user) {
    return next(
      new AppError("Authentication required", HTTP_STATUS.UNAUTHORIZED, {
        code: "UNAUTHORIZED",
      })
    );
  }

  if (!req.user.emailVerifiedAt) {
    return next(
      new AppError(
        "Email verification is required before accessing member profiles.",
        HTTP_STATUS.FORBIDDEN,
        { code: "EMAIL_VERIFICATION_REQUIRED" }
      )
    );
  }

  return next();
}
