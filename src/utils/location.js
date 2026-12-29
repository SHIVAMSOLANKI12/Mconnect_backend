import mongoose from "mongoose";
import { z } from "zod";

export const LOCATION_SOURCES = Object.freeze(["gps", "manual"]);
export const LOCATION_COARSE_FIELDS = Object.freeze(["country", "state", "city", "area"]);
export const LOCATION_PRIVATE_FIELDS = Object.freeze(["postalCode", "latitude", "longitude"]);
export const LOCATION_ALL_FIELDS = Object.freeze([
  ...LOCATION_COARSE_FIELDS,
  ...LOCATION_PRIVATE_FIELDS,
  "source",
]);

export const POSTAL_CODE_REGEX = /^[A-Za-z0-9][A-Za-z0-9\- ]{1,10}[A-Za-z0-9]$/;

function sanitizeText(value) {
  return String(value).replace(/[\u0000-\u001F\u007F]/g, "").trim();
}

export function escapeRegexForFilter(input) {
  return String(input).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isFiniteCoord(value) {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Validates a merged structured `location` object.
 * - `country`, `state`, `city` are required (min 2 chars) when `requireCoarse` is true
 *   or when any location data is supplied.
 * - `latitude` and `longitude` must be provided together (both finite numbers) or both null/undefined.
 * - `postalCode` is optional; when provided must match safe alphanumeric format.
 *
 * Returns an array of `{ field, message }` issues (empty if valid).
 */
export function validateMergedLocation(location, { requireCoarse = false, fieldPrefix = "location" } = {}) {
  const issues = [];
  if (location === undefined || location === null) {
    if (requireCoarse) {
      issues.push({
        field: fieldPrefix,
        message: "Location with country, state, and city is required",
      });
    }
    return issues;
  }

  if (typeof location !== "object") {
    return [{ field: fieldPrefix, message: `${fieldPrefix} must be an object` }];
  }

  const hasAnyValue =
    Boolean(location.country) ||
    Boolean(location.state) ||
    Boolean(location.city) ||
    Boolean(location.area) ||
    (location.postalCode !== undefined && location.postalCode !== null && location.postalCode !== "") ||
    (location.latitude !== undefined && location.latitude !== null) ||
    (location.longitude !== undefined && location.longitude !== null);

  if (!hasAnyValue && !requireCoarse) {
    return issues;
  }

  const checkRequired = (key, label, max) => {
    const val = typeof location[key] === "string" ? sanitizeText(location[key]) : "";
    if (val.length < 2) {
      issues.push({
        field: `${fieldPrefix}.${key}`,
        message: `${label} must be at least 2 characters`,
      });
    } else if (val.length > max) {
      issues.push({
        field: `${fieldPrefix}.${key}`,
        message: `${label} cannot exceed ${max} characters`,
      });
    }
  };

  checkRequired("country", "Country", 80);
  checkRequired("state", "State", 80);
  checkRequired("city", "City", 100);

  if (location.area !== undefined && location.area !== null) {
    if (typeof location.area !== "string" || location.area.length > 120) {
      issues.push({
        field: `${fieldPrefix}.area`,
        message: "Area cannot exceed 120 characters",
      });
    }
  }

  if (location.postalCode !== undefined && location.postalCode !== null && location.postalCode !== "") {
    const postal = typeof location.postalCode === "string" ? sanitizeText(location.postalCode) : "";
    if (!POSTAL_CODE_REGEX.test(postal)) {
      issues.push({
        field: `${fieldPrefix}.postalCode`,
        message: "Postal code must be 3-12 alphanumeric characters",
      });
    }
  }

  const hasLat = location.latitude !== undefined && location.latitude !== null;
  const hasLng = location.longitude !== undefined && location.longitude !== null;

  if (hasLat !== hasLng) {
    issues.push({
      field: `${fieldPrefix}.coordinates`,
      message: "Latitude and longitude must be provided together or omitted together",
    });
  } else if (hasLat && hasLng) {
    if (!isFiniteCoord(location.latitude) || location.latitude < -90 || location.latitude > 90) {
      issues.push({
        field: `${fieldPrefix}.latitude`,
        message: "Latitude must be a finite number between -90 and 90",
      });
    }
    if (!isFiniteCoord(location.longitude) || location.longitude < -180 || location.longitude > 180) {
      issues.push({
        field: `${fieldPrefix}.longitude`,
        message: "Longitude must be a finite number between -180 and 180",
      });
    }
  }

  if (location.source !== undefined && !LOCATION_SOURCES.includes(location.source)) {
    issues.push({
      field: `${fieldPrefix}.source`,
      message: `Location source must be one of: ${LOCATION_SOURCES.join(", ")}`,
    });
  }

  return issues;
}

/**
 * Merges a partial incoming `location` patch onto an existing persisted `location`.
 * Preserves untouched sibling fields so partial updates never wipe coordinates,
 * postal code, or unrelated coarse location fields.
 */
export function mergeLocation(existing, incoming) {
  const base = existing || {};
  const patch = incoming || {};

  const pickStr = (key) => {
    if (patch[key] !== undefined) {
      if (patch[key] === null) return "";
      return sanitizeText(patch[key]);
    }
    return typeof base[key] === "string" ? sanitizeText(base[key]) : "";
  };

  const pickNullableStr = (key) => {
    if (patch[key] !== undefined) {
      if (patch[key] === null) return null;
      const cleaned = sanitizeText(patch[key]).toUpperCase();
      return cleaned === "" ? null : cleaned;
    }
    if (base[key] === undefined || base[key] === null || base[key] === "") return null;
    return sanitizeText(base[key]).toUpperCase();
  };

  const pickCoord = (key) => {
    if (patch[key] !== undefined) {
      return patch[key] === null ? null : patch[key];
    }
    return base[key] === undefined ? null : base[key];
  };

  return {
    country: pickStr("country"),
    state: pickStr("state"),
    city: pickStr("city"),
    area: pickStr("area"),
    postalCode: pickNullableStr("postalCode"),
    latitude: pickCoord("latitude"),
    longitude: pickCoord("longitude"),
    source: patch.source !== undefined ? patch.source : base.source || "manual",
  };
}

/**
 * Checks whether coarse location fields (`country`, `state`, `city`, `area`) differ.
 * Comparison is trimmed and case-insensitive.
 */
export function hasCoarseLocationChanged(existing, merged) {
  const norm = (val) => (typeof val === "string" ? sanitizeText(val).toLowerCase() : "");
  return LOCATION_COARSE_FIELDS.some((key) => norm(existing?.[key]) !== norm(merged?.[key]));
}

export function hasAnyLocationChanged(existing, merged) {
  if (hasCoarseLocationChanged(existing, merged)) return true;
  const normPostal = (v) => (v ? sanitizeText(v).toUpperCase() : null);
  if (normPostal(existing?.postalCode) !== normPostal(merged?.postalCode)) return true;
  const normCoord = (v) => (v === undefined || v === null ? null : v);
  if (normCoord(existing?.latitude) !== normCoord(merged?.latitude)) return true;
  if (normCoord(existing?.longitude) !== normCoord(merged?.longitude)) return true;
  if ((existing?.source || "manual") !== (merged?.source || "manual")) return true;
  return false;
}

/**
 * Strictly public coarse location formatter.
 * NEVER exposes `postalCode`, `latitude`, `longitude`, or internal metadata.
 * Returns `null` for legacy records without structured location.
 */
export function formatCoarseLocation(location) {
  if (!location || typeof location !== "object") return null;
  const country = typeof location.country === "string" ? sanitizeText(location.country) : "";
  const state = typeof location.state === "string" ? sanitizeText(location.state) : "";
  const city = typeof location.city === "string" ? sanitizeText(location.city) : "";
  const area = typeof location.area === "string" ? sanitizeText(location.area) : "";
  if (!country && !state && !city && !area) return null;
  return { country, state, city, area };
}

/**
 * Owner-scoped location formatter (includes private `postalCode`, `latitude`, `longitude`).
 * Returns `null` for legacy records without structured location.
 */
export function formatOwnerLocation(location) {
  const coarse = formatCoarseLocation(location);
  const hasPrivate =
    (location?.postalCode !== undefined && location?.postalCode !== null && location?.postalCode !== "") ||
    (location?.latitude !== undefined && location?.latitude !== null) ||
    (location?.longitude !== undefined && location?.longitude !== null);
  if (!coarse && !hasPrivate) return null;

  return {
    country: coarse?.country || "",
    state: coarse?.state || "",
    city: coarse?.city || "",
    area: coarse?.area || "",
    postalCode:
      location?.postalCode && typeof location.postalCode === "string"
        ? sanitizeText(location.postalCode).toUpperCase()
        : null,
    latitude: typeof location?.latitude === "number" ? location.latitude : null,
    longitude: typeof location?.longitude === "number" ? location.longitude : null,
    source: LOCATION_SOURCES.includes(location?.source) ? location.source : "manual",
  };
}

/**
 * Strips private `postalCode`, `latitude`, and `longitude` from a serialized location object
 * (fail-safe helper for Mongoose `toJSON()` transforms).
 */
export function stripPrivateLocationFields(ret) {
  if (!ret || !ret.location || typeof ret.location !== "object") return;
  delete ret.location.postalCode;
  delete ret.location.latitude;
  delete ret.location.longitude;
  delete ret.location.source;
}

/**
 * Adds safe case-insensitive exact match filters for `city`, `state`, and `area`.
 */
export function applyLocationQueryFilters(match, { city, state, area } = {}) {
  if (city && city.length > 0) {
    match["location.city"] = new RegExp(`^${escapeRegexForFilter(city)}$`, "i");
  }
  if (state && state.length > 0) {
    match["location.state"] = new RegExp(`^${escapeRegexForFilter(state)}$`, "i");
  }
  if (area && area.length > 0) {
    match["location.area"] = new RegExp(`^${escapeRegexForFilter(area)}$`, "i");
  }
}

/**
 * Builds MongoDB aggregation projection expression exposing strictly coarse location fields
 * (`country`, `state`, `city`, `area`), or `$$REMOVE` when absent.
 */
export function buildPublicLocationProjection(path = "$location") {
  return {
    $cond: [
      {
        $or: [
          { $gt: [{ $strLenCP: { $ifNull: [`${path}.city`, ""] } }, 0] },
          { $gt: [{ $strLenCP: { $ifNull: [`${path}.state`, ""] } }, 0] },
          { $gt: [{ $strLenCP: { $ifNull: [`${path}.country`, ""] } }, 0] },
          { $gt: [{ $strLenCP: { $ifNull: [`${path}.area`, ""] } }, 0] },
        ],
      },
      {
        country: { $ifNull: [`${path}.country`, ""] },
        state: { $ifNull: [`${path}.state`, ""] },
        city: { $ifNull: [`${path}.city`, ""] },
        area: { $ifNull: [`${path}.area`, ""] },
      },
      "$$REMOVE",
    ],
  };
}

/**
 * Reusable Mongoose subdocument schema for structured `location` on Member & Business.
 * Private fields (`postalCode`, `latitude`, `longitude`) are marked `select: false`
 * as defense in depth (all public/admin queries also use explicit allowlist projections).
 */
export function createLocationMongooseSchema() {
  return new mongoose.Schema(
    {
      country: {
        type: String,
        trim: true,
        maxlength: 80,
        default: "",
      },
      state: {
        type: String,
        trim: true,
        maxlength: 80,
        default: "",
      },
      city: {
        type: String,
        trim: true,
        maxlength: 100,
        default: "",
      },
      area: {
        type: String,
        trim: true,
        maxlength: 120,
        default: "",
      },
      postalCode: {
        type: String,
        trim: true,
        uppercase: true,
        maxlength: 12,
        default: null,
        select: false,
      },
      latitude: {
        type: Number,
        min: -90,
        max: 90,
        default: null,
        select: false,
      },
      longitude: {
        type: Number,
        min: -180,
        max: 180,
        default: null,
        select: false,
      },
      source: {
        type: String,
        enum: LOCATION_SOURCES,
        default: "manual",
      },
    },
    { _id: false }
  );
}

const cleanLocationStr = (fieldName, min, max) =>
  z
    .string({
      error: (issue) =>
        issue.input === undefined ? `${fieldName} is required` : `${fieldName} must be a string`,
    })
    .transform(sanitizeText)
    .refine((val) => val.length >= min, {
      message: `${fieldName} must be at least ${min} characters`,
    })
    .refine((val) => val.length <= max, {
      message: `${fieldName} cannot exceed ${max} characters`,
    });

const optionalPostalCode = z
  .union([z.string(), z.null()])
  .transform((val) => {
    if (val === null) return null;
    const cleaned = sanitizeText(val).toUpperCase();
    return cleaned === "" ? null : cleaned;
  })
  .refine((val) => val === null || POSTAL_CODE_REGEX.test(val), {
    message: "Postal code must be 3-12 alphanumeric characters",
  });

const optionalCoord = (label, min, max) =>
  z
    .union([
      z.number().refine((v) => Number.isFinite(v), { message: `${label} must be a finite number` }),
      z.null(),
    ])
    .refine((val) => val === null || (val >= min && val <= max), {
      message: `${label} must be between ${min} and ${max}`,
    });

/**
 * Full structured location schema for create operations (`country`, `state`, `city` required).
 */
export const locationInputSchema = z
  .object({
    country: cleanLocationStr("Country", 2, 80),
    state: cleanLocationStr("State", 2, 80),
    city: cleanLocationStr("City", 2, 100),
    area: cleanLocationStr("Area", 0, 120).optional(),
    postalCode: optionalPostalCode.optional(),
    latitude: optionalCoord("Latitude", -90, 90).optional(),
    longitude: optionalCoord("Longitude", -180, 180).optional(),
    source: z.enum(LOCATION_SOURCES).optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    const hasLat = data.latitude !== undefined && data.latitude !== null;
    const hasLng = data.longitude !== undefined && data.longitude !== null;
    if (hasLat !== hasLng) {
      ctx.addIssue({
        code: "custom",
        path: ["coordinates"],
        message: "Latitude and longitude must be provided together or omitted together",
      });
    }
  });

/**
 * Partial structured location schema for owner PATCH operations.
 * Merged with persisted location and re-validated before saving.
 */
export const locationPatchSchema = z
  .object({
    country: cleanLocationStr("Country", 2, 80).optional(),
    state: cleanLocationStr("State", 2, 80).optional(),
    city: cleanLocationStr("City", 2, 100).optional(),
    area: z
      .union([z.string(), z.null()])
      .transform((val) => (val === null ? "" : sanitizeText(val)))
      .refine((val) => val.length <= 120, { message: "Area cannot exceed 120 characters" })
      .optional(),
    postalCode: optionalPostalCode.optional(),
    latitude: optionalCoord("Latitude", -90, 90).optional(),
    longitude: optionalCoord("Longitude", -180, 180).optional(),
    source: z.enum(LOCATION_SOURCES).optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, {
    message: "Provide at least one location field to update",
  });

/**
 * Coarse-only location patch schema for ordinary Admin APIs.
 * Strictly forbids `postalCode`, `latitude`, `longitude`, and `source` via `.strict()`.
 */
export const coarseLocationPatchSchema = z
  .object({
    country: cleanLocationStr("Country", 2, 80).optional(),
    state: cleanLocationStr("State", 2, 80).optional(),
    city: cleanLocationStr("City", 2, 100).optional(),
    area: z
      .union([z.string(), z.null()])
      .transform((val) => (val === null ? "" : sanitizeText(val)))
      .refine((val) => val.length <= 120, { message: "Area cannot exceed 120 characters" })
      .optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, {
    message: "Provide at least one coarse location field to update",
  });

export const locationFilterQueryField = (label, max) =>
  z
    .string()
    .transform(sanitizeText)
    .refine((val) => val.length <= max, {
      message: `${label} filter cannot exceed ${max} characters`,
    })
    .optional();
