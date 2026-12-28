import { HTTP_STATUS } from "../constants/domain.js";
import { AppError } from "../utils/AppError.js";

/**
 * 404 handler for any route not matched by registered routers.
 */
export function notFoundHandler(req, _res, next) {
  next(
    new AppError(`Route not found: ${req.method} ${req.originalUrl}`, HTTP_STATUS.NOT_FOUND, {
      code: "ROUTE_NOT_FOUND",
    })
  );
}
