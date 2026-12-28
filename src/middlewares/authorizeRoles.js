import { HTTP_STATUS } from "../constants/domain.js";
import { AppError } from "../utils/AppError.js";

/**
 * Role-based authorization middleware factory.
 * Must always run after `authenticate` middleware.
 *
 * @param {...string} allowedRoles
 */
export function authorizeRoles(...allowedRoles) {
  const roleSet = new Set(allowedRoles);

  return (req, _res, next) => {
    if (!req.user) {
      return next(
        new AppError("Authentication required", HTTP_STATUS.UNAUTHORIZED, {
          code: "UNAUTHORIZED",
        })
      );
    }

    if (!roleSet.has(req.user.role)) {
      return next(
        new AppError(
          "You do not have permission to perform this action",
          HTTP_STATUS.FORBIDDEN,
          { code: "FORBIDDEN" }
        )
      );
    }

    return next();
  };
}
