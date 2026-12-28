import { HTTP_STATUS } from "../constants/domain.js";

/**
 * Sends a standardized success response envelope.
 *
 * @param {import("express").Response} res
 * @param {object} options
 * @param {number} [options.statusCode=200]
 * @param {string} [options.message="Operation successful"]
 * @param {unknown} [options.data={}]
 */
export function sendSuccess(
  res,
  { statusCode = HTTP_STATUS.OK, message = "Operation successful", data = {} } = {}
) {
  return res.status(statusCode).json({
    success: true,
    message,
    data,
  });
}
