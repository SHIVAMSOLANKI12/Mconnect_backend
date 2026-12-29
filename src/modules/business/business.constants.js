/**
 * Constants isolated to the Business / Vyapar module (Phase 4.2).
 */

export const DEFAULT_MAX_ACTIVE_BUSINESSES = 10;

/**
 * Editing any of these fields on an `approved` business resets its `approvalStatus`
 * back to `pending` so moderation cannot be bypassed by bait-and-switch edits.
 */
export const BUSINESS_MAJOR_FIELDS = Object.freeze([
  "name",
  "category",
  "address",
  "products",
  "website",
  "mapUrl",
]);

export const BUSINESS_MAJOR_FIELD_SET = new Set(BUSINESS_MAJOR_FIELDS);

export const BUSINESS_MINOR_FIELDS = Object.freeze([
  "designation",
  "kshetra",
  "description",
  "logoUrl",
]);

export const BUSINESS_PHONE_FIELDS = Object.freeze([
  "businessPhone",
  "whatsappNumber",
]);

export const BUSINESS_VISIBILITY_FIELDS = Object.freeze([
  "showBusinessPhone",
  "showWhatsappNumber",
  "showAddress",
]);

export const BUSINESS_OWNER_SORT_FIELDS = Object.freeze([
  "name",
  "category",
  "kshetra",
  "approvalStatus",
  "createdAt",
  "updatedAt",
]);

export const BUSINESS_PUBLIC_SORT_FIELDS = Object.freeze([
  "createdAt",
  "name",
]);

export const BUSINESS_SORT_ORDERS = Object.freeze(["asc", "desc"]);

export const BUSINESS_HOURS_TIMEZONE = "Asia/Kolkata";

export const BUSINESS_DAYS = Object.freeze([
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
]);

export const BUSINESS_HOURS_TIME_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;

export const COUPON_CODE_REGEX = /^[A-Z0-9_-]{3,30}$/;

export function createClosedDayHours() {
  return { isClosed: true, openTime: null, closeTime: null };
}

export function createDefaultOffer() {
  return {
    enabled: false,
    title: "",
    description: "",
    discountPercent: null,
    couponCode: "",
  };
}

/**
 * Merges a partial incoming `businessHours` update onto an existing persisted schedule.
 * Preserves all untouched days and defaults missing days to closed (`isClosed: true`).
 * Always pins timezone to `Asia/Kolkata`.
 */
export function mergeBusinessHours(existing, incoming) {
  const mergedDays = {};
  const existingDays = existing?.days || {};
  const incomingDays = incoming?.days || {};

  for (const day of BUSINESS_DAYS) {
    const base = existingDays[day]
      ? {
          isClosed: Boolean(existingDays[day].isClosed),
          openTime: existingDays[day].openTime ?? null,
          closeTime: existingDays[day].closeTime ?? null,
        }
      : createClosedDayHours();

    const patch = incomingDays[day];
    if (patch) {
      const nextIsClosed = patch.isClosed !== undefined ? Boolean(patch.isClosed) : base.isClosed;
      if (nextIsClosed) {
        // Explicit closed day clears times unless caller supplied non-null times (validated below)
        const nextOpen =
          patch.openTime !== undefined ? patch.openTime : null;
        const nextClose =
          patch.closeTime !== undefined ? patch.closeTime : null;
        mergedDays[day] = {
          isClosed: true,
          openTime: nextOpen === "" ? null : nextOpen,
          closeTime: nextClose === "" ? null : nextClose,
        };
      } else {
        const nextOpen =
          patch.openTime !== undefined ? (patch.openTime === "" ? null : patch.openTime) : base.openTime;
        const nextClose =
          patch.closeTime !== undefined ? (patch.closeTime === "" ? null : patch.closeTime) : base.closeTime;
        mergedDays[day] = {
          isClosed: false,
          openTime: nextOpen,
          closeTime: nextClose,
        };
      }
    } else {
      mergedDays[day] = base;
    }
  }

  return {
    timezone: BUSINESS_HOURS_TIMEZONE,
    days: mergedDays,
  };
}

/**
 * Validates a complete merged 7-day `businessHours` schedule.
 * - Closed days must have `openTime: null` and `closeTime: null`.
 * - Open days require both `openTime` and `closeTime` in strict 24-hour `HH:mm`.
 * - Overnight windows (`closeTime < openTime`) are allowed.
 * - Identical `openTime === closeTime` is rejected (no 24-hour mode in this phase).
 *
 * Returns an array of `{ field, message }` issues (empty if valid).
 */
export function validateMergedBusinessHours(schedule) {
  const issues = [];
  if (!schedule || typeof schedule !== "object") {
    return [{ field: "businessHours", message: "businessHours must be an object" }];
  }
  if (schedule.timezone !== BUSINESS_HOURS_TIMEZONE) {
    issues.push({
      field: "businessHours.timezone",
      message: `timezone must be '${BUSINESS_HOURS_TIMEZONE}'`,
    });
  }
  const days = schedule.days || {};
  for (const day of BUSINESS_DAYS) {
    const entry = days[day];
    if (!entry || typeof entry !== "object") {
      issues.push({ field: `businessHours.days.${day}`, message: `${day} hours are required` });
      continue;
    }
    const { isClosed, openTime, closeTime } = entry;
    if (isClosed) {
      if (openTime !== null || closeTime !== null) {
        issues.push({
          field: `businessHours.days.${day}`,
          message: `Closed day (${day}) must not specify openTime or closeTime`,
        });
      }
      continue;
    }
    if (typeof openTime !== "string" || !BUSINESS_HOURS_TIME_REGEX.test(openTime)) {
      issues.push({
        field: `businessHours.days.${day}.openTime`,
        message: `${day} openTime must be in strict 24-hour HH:mm format when open`,
      });
    }
    if (typeof closeTime !== "string" || !BUSINESS_HOURS_TIME_REGEX.test(closeTime)) {
      issues.push({
        field: `businessHours.days.${day}.closeTime`,
        message: `${day} closeTime must be in strict 24-hour HH:mm format when open`,
      });
    }
    if (
      typeof openTime === "string" &&
      typeof closeTime === "string" &&
      BUSINESS_HOURS_TIME_REGEX.test(openTime) &&
      BUSINESS_HOURS_TIME_REGEX.test(closeTime) &&
      openTime === closeTime
    ) {
      issues.push({
        field: `businessHours.days.${day}`,
        message: `${day} openTime and closeTime cannot be identical`,
      });
    }
  }
  return issues;
}

/**
 * Merges a partial incoming `communityOffer` update onto an existing persisted offer.
 */
export function mergeCommunityOffer(existing, incoming) {
  const base = existing
    ? {
        enabled: Boolean(existing.enabled),
        title: typeof existing.title === "string" ? existing.title : "",
        description: typeof existing.description === "string" ? existing.description : "",
        discountPercent:
          existing.discountPercent === undefined ? null : existing.discountPercent,
        couponCode: typeof existing.couponCode === "string" ? existing.couponCode : "",
      }
    : createDefaultOffer();

  return {
    enabled: incoming.enabled !== undefined ? Boolean(incoming.enabled) : base.enabled,
    title: incoming.title !== undefined ? incoming.title : base.title,
    description:
      incoming.description !== undefined ? incoming.description : base.description,
    discountPercent:
      incoming.discountPercent !== undefined
        ? incoming.discountPercent
        : base.discountPercent,
    couponCode:
      incoming.couponCode !== undefined
        ? incoming.couponCode === null
          ? ""
          : incoming.couponCode
        : base.couponCode,
  };
}

/**
 * Validates a complete merged `communityOffer` object.
 * - When `enabled === true`, `title` (min 2 chars) is required; `discountPercent` is optional.
 * - Returns an array of `{ field, message }` issues (empty if valid).
 */
export function validateMergedCommunityOffer(offer) {
  const issues = [];
  if (!offer || typeof offer !== "object") {
    return [{ field: "communityOffer", message: "communityOffer must be an object" }];
  }
  if (typeof offer.title !== "string" || offer.title.length > 80) {
    issues.push({
      field: "communityOffer.title",
      message: "Offer title cannot exceed 80 characters",
    });
  } else if (offer.enabled && offer.title.trim().length < 2) {
    issues.push({
      field: "communityOffer.title",
      message: "Offer title (at least 2 characters) is required when community offer is enabled",
    });
  }
  if (typeof offer.description !== "string" || offer.description.length > 300) {
    issues.push({
      field: "communityOffer.description",
      message: "Offer description cannot exceed 300 characters",
    });
  }
  if (offer.discountPercent !== null && offer.discountPercent !== undefined) {
    if (
      typeof offer.discountPercent !== "number" ||
      !Number.isInteger(offer.discountPercent) ||
      offer.discountPercent < 1 ||
      offer.discountPercent > 100
    ) {
      issues.push({
        field: "communityOffer.discountPercent",
        message: "discountPercent must be an integer between 1 and 100, or null",
      });
    }
  }
  if (typeof offer.couponCode !== "string") {
    issues.push({
      field: "communityOffer.couponCode",
      message: "couponCode must be a string",
    });
  } else if (offer.couponCode.length > 0 && !COUPON_CODE_REGEX.test(offer.couponCode)) {
    issues.push({
      field: "communityOffer.couponCode",
      message:
        "couponCode must be 3-30 uppercase letters, digits, hyphens, or underscores",
    });
  }
  return issues;
}

/**
 * Formats stored `businessHours` for owner, admin, and public responses.
 * Returns `null` when missing — NEVER treats missing hours as closed.
 */
export function formatBusinessHours(hours) {
  if (!hours || !hours.days) return null;
  const formattedDays = {};
  for (const day of BUSINESS_DAYS) {
    const entry = hours.days[day];
    if (!entry) {
      formattedDays[day] = createClosedDayHours();
    } else {
      const isClosed = Boolean(entry.isClosed);
      formattedDays[day] = {
        isClosed,
        openTime: isClosed ? null : entry.openTime ?? null,
        closeTime: isClosed ? null : entry.closeTime ?? null,
      };
    }
  }
  return {
    timezone: hours.timezone || BUSINESS_HOURS_TIMEZONE,
    days: formattedDays,
  };
}

/**
 * Formats `communityOffer` for authenticated owner & admin views (full config).
 */
export function formatOwnerCommunityOffer(offer) {
  if (!offer) return createDefaultOffer();
  return {
    enabled: Boolean(offer.enabled),
    title: typeof offer.title === "string" ? offer.title : "",
    description: typeof offer.description === "string" ? offer.description : "",
    discountPercent:
      offer.discountPercent === undefined ? null : offer.discountPercent,
    couponCode: typeof offer.couponCode === "string" ? offer.couponCode : "",
  };
}

/**
 * Formats `communityOffer` strictly for public responses.
 * Returns `null` when disabled or unset so draft titles/descriptions/codes never leak.
 */
export function formatPublicCommunityOffer(offer) {
  if (!offer || offer.enabled !== true) return null;
  const out = {
    enabled: true,
    title: typeof offer.title === "string" ? offer.title : "",
  };
  if (typeof offer.description === "string" && offer.description.length > 0) {
    out.description = offer.description;
  }
  if (typeof offer.discountPercent === "number" && Number.isInteger(offer.discountPercent)) {
    out.discountPercent = offer.discountPercent;
  }
  if (typeof offer.couponCode === "string" && offer.couponCode.length > 0) {
    out.couponCode = offer.couponCode;
  }
  return out;
}

export function areBusinessHoursEqual(a, b) {
  const normA = formatBusinessHours(a);
  const normB = formatBusinessHours(b);
  if (normA === null && normB === null) return true;
  if (normA === null || normB === null) return false;
  if (normA.timezone !== normB.timezone) return false;
  return BUSINESS_DAYS.every((day) => {
    const da = normA.days[day];
    const db = normB.days[day];
    return (
      da.isClosed === db.isClosed &&
      da.openTime === db.openTime &&
      da.closeTime === db.closeTime
    );
  });
}

export function areCommunityOffersEqual(a, b) {
  const na = formatOwnerCommunityOffer(a);
  const nb = formatOwnerCommunityOffer(b);
  return (
    na.enabled === nb.enabled &&
    na.title === nb.title &&
    na.description === nb.description &&
    na.discountPercent === nb.discountPercent &&
    na.couponCode === nb.couponCode
  );
}

/**
 * Strict HTTP/HTTPS URL check that also rejects embedded credentials (`user:pass@host`).
 * Shared between Mongoose schema validation and Zod request validation.
 */
export function isValidSafeHttpUrl(value) {
  if (typeof value !== "string" || value.length === 0) return false;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    return true;
  } catch {
    return false;
  }
}
