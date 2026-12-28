import { HTTP_STATUS } from "../constants/domain.js";
import { AppError } from "../utils/AppError.js";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function hasDangerousKey(value, depth = 0) {
  if (depth > 8 || value === null || typeof value !== "object") {
    return null;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = hasDangerousKey(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }

  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key) || key.startsWith("$") || key.includes(".")) {
      return key;
    }
    const nestedHit = hasDangerousKey(value[key], depth + 1);
    if (nestedHit) return nestedHit;
  }

  return null;
}

/**
 * Blocks MongoDB operator injection (`$ne`, `$gt`, `$set`, dot-paths) and
 * prototype pollution keys (`__proto__`, `constructor`, `prototype`) in request inputs.
 * Zero external dependencies.
 */
export function rejectDangerousKeys(req, _res, next) {
  for (const source of [req.body, req.query, req.params]) {
    const dangerousKey = hasDangerousKey(source);
    if (dangerousKey) {
      return next(
        new AppError("Request contains disallowed input key", HTTP_STATUS.BAD_REQUEST, {
          code: "INVALID_INPUT_KEY",
        })
      );
    }
  }
  return next();
}
