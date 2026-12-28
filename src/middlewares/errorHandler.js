import { logger } from "../config/logger.js";
import { HTTP_STATUS } from "../constants/domain.js";
import { sanitizeErrorForLog, sanitizeQrPath } from "../utils/qr.js";

/**
 * Centralized Express error handler.
 * Produces the consistent API error envelope: { success: false, message, code }.
 * Suppresses stack traces and internal details in production.
 */
export function createErrorHandler({ isProduction = false } = {}) {
  // eslint-disable-next-line no-unused-vars
  return (err, req, res, _next) => {
    let statusCode = err.statusCode || err.status || HTTP_STATUS.INTERNAL_SERVER_ERROR;
    let code = err.code || "INTERNAL_ERROR";
    let message = err.message || "An unexpected error occurred";
    let details = err.details;

    // Invalid JSON body sent by client
    if (err instanceof SyntaxError && err.status === 400 && "body" in err) {
      statusCode = HTTP_STATUS.BAD_REQUEST;
      code = "INVALID_JSON";
      message = "Request body contains malformed JSON";
      details = undefined;
    }

    // Request payload exceeded express.json / urlencoded body limit
    if (err.type === "entity.too.large") {
      statusCode = HTTP_STATUS.PAYLOAD_TOO_LARGE;
      code = "PAYLOAD_TOO_LARGE";
      message = "Request payload exceeds the allowed size limit";
      details = undefined;
    }

    // Mongoose CastError (invalid ObjectId)
    if (err.name === "CastError") {
      statusCode = HTTP_STATUS.BAD_REQUEST;
      code = "INVALID_ID";
      message = `Invalid value provided for ${err.path || "identifier"}`;
      details = undefined;
    }

    // Mongoose ValidationError
    if (err.name === "ValidationError" && err.errors) {
      statusCode = HTTP_STATUS.UNPROCESSABLE_ENTITY;
      code = "VALIDATION_ERROR";
      message = "Validation failed";
      details = Object.values(err.errors).map((fieldErr) => ({
        field: fieldErr.path,
        message: fieldErr.message,
      }));
    }

    // MongoDB duplicate key error
    if (err.code === 11000) {
      statusCode = HTTP_STATUS.CONFLICT;
      code = "DUPLICATE_KEY";
      const fields = Object.keys(err.keyPattern || err.keyValue || {});
      message = fields.length
        ? `A record with the same ${fields.join(", ")} already exists`
        : "Duplicate record conflict";
      details = undefined;
    }

    // Never leak internal error messages in production for unexpected 500s
    const isUnexpectedServerError = statusCode >= 500 && !err.isOperational;
    if (isUnexpectedServerError && isProduction) {
      message = "Internal server error";
      details = undefined;
    }

    const safeErr = sanitizeErrorForLog(err);

    logger[statusCode >= 500 ? "error" : "warn"](
      {
        requestId: req.id,
        method: req.method,
        path: sanitizeQrPath(req.originalUrl || req.url),
        statusCode,
        code,
        err: isProduction && statusCode < 500 ? undefined : safeErr,
      },
      sanitizeQrPath(message)
    );

    const payload = {
      success: false,
      message,
      code,
      ...(details !== undefined ? { details } : {}),
      ...(req.id ? { requestId: req.id } : {}),
      ...(!isProduction && safeErr?.stack ? { stack: safeErr.stack } : {}),
    };

    res.status(statusCode).json(payload);
  };
}
