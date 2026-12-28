import { HTTP_STATUS } from "../constants/domain.js";
import { AppError } from "../utils/AppError.js";

/**
 * Builds CORS options driven by the CORS_ORIGINS environment variable.
 *
 * @param {{ origins: readonly string[], credentials: boolean }} corsConfig
 * @returns {import("cors").CorsOptions}
 */
export function buildCorsOptions(corsConfig) {
  const allowedOrigins = new Set(corsConfig.origins);

  return {
    origin(origin, callback) {
      // Allow server-to-server requests, curl, Postman, and same-origin requests without Origin header.
      if (!origin) {
        return callback(null, true);
      }

      if (
        (!corsConfig.credentials && allowedOrigins.has("*")) ||
        allowedOrigins.has(origin)
      ) {
        return callback(null, true);
      }

      return callback(
        new AppError("Origin is not allowed by CORS policy", HTTP_STATUS.FORBIDDEN, {
          code: "CORS_ORIGIN_DENIED",
        })
      );
    },
    credentials: corsConfig.credentials,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "X-Request-Id"],
    exposedHeaders: ["X-Request-Id", "RateLimit-Limit", "RateLimit-Remaining", "RateLimit-Reset"],
    maxAge: 600,
  };
}
