import { HTTP_STATUS } from "../constants/domain.js";

/**
 * Operational application error used by centralized error handling middleware.
 */
export class AppError extends Error {
  /**
   * @param {string} message - Safe, client-facing error message.
   * @param {number} [statusCode=500] - HTTP status code.
   * @param {object} [options={}]
   * @param {string} [options.code] - Machine-readable error code.
   * @param {unknown} [options.details] - Optional validation/structured details.
   * @param {boolean} [options.isOperational=true]
   */
  constructor(
    message,
    statusCode = HTTP_STATUS.INTERNAL_SERVER_ERROR,
    { code = "INTERNAL_ERROR", details = undefined, isOperational = true } = {}
  ) {
    super(message);
    this.name = "AppError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.isOperational = isOperational;
    Error.captureStackTrace?.(this, this.constructor);
  }
}
