import { HTTP_STATUS } from "../constants/domain.js";
import { AppError } from "../utils/AppError.js";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_INPUT_DEPTH = 8;

function inspectDangerousInput(value, depth = 0) {
  if (value === null || typeof value !== "object") {
    return null;
  }

  if (depth > MAX_INPUT_DEPTH) {
    return { kind: "depth" };
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = inspectDangerousInput(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }

  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key) || key.startsWith("$") || key.includes(".")) {
      return { kind: "key" };
    }
    const nestedHit = inspectDangerousInput(value[key], depth + 1);
    if (nestedHit) return nestedHit;
  }

  return null;
}

/**
 * Blocks MongoDB operator injection (`$ne`, `$gt`, `$set`, dot-paths),
 * prototype pollution keys (`__proto__`, `constructor`, `prototype`), and
 * excessively nested payloads (> 8 levels) in request inputs.
 * Zero external dependencies.
 */
export function rejectDangerousKeys(req, _res, next) {
  for (const source of [req.body, req.query, req.params]) {
    const hit = inspectDangerousInput(source);
    if (hit?.kind === "depth") {
      return next(
        new AppError("Request input nesting depth exceeds allowed limit", HTTP_STATUS.BAD_REQUEST, {
          code: "INVALID_INPUT_DEPTH",
        })
      );
    }
    if (hit?.kind === "key") {
      return next(
        new AppError("Request contains disallowed input key", HTTP_STATUS.BAD_REQUEST, {
          code: "INVALID_INPUT_KEY",
        })
      );
    }
  }
  return next();
}
