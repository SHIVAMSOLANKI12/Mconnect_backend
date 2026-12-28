import { randomUUID } from "node:crypto";
import { logger } from "../config/logger.js";
import { sanitizeQrPath } from "../utils/qr.js";

const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Assigns a correlation request ID and logs structured HTTP request completion metadata.
 */
export function requestLogger(req, res, next) {
  const incomingId = req.headers["x-request-id"];
  const trimmedId = typeof incomingId === "string" ? incomingId.trim() : "";
  const requestId = SAFE_REQUEST_ID_RE.test(trimmedId) ? trimmedId : randomUUID();

  req.id = requestId;
  res.setHeader("X-Request-Id", requestId);

  const startedAt = process.hrtime.bigint();

  res.on("finish", () => {
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    const logPayload = {
      requestId,
      method: req.method,
      path: sanitizeQrPath(req.originalUrl || req.url),
      statusCode: res.statusCode,
      durationMs: Number(durationMs.toFixed(2)),
      ip: req.ip,
      userAgent: req.get("user-agent") || undefined,
    };

    if (res.statusCode >= 500) {
      logger.error(logPayload, "HTTP request completed with server error");
    } else if (res.statusCode >= 400) {
      logger.warn(logPayload, "HTTP request completed with client error");
    } else {
      logger.info(logPayload, "HTTP request completed");
    }
  });

  next();
}
