import mongoose from "mongoose";
import { HTTP_STATUS } from "../../constants/domain.js";
import { Business } from "../../models/Business.js";
import { QrScanEvent } from "../../models/QrScanEvent.js";
import { AppError } from "../../utils/AppError.js";
import {
  ANALYTICS_MAX_RANGE_DAYS,
  ANALYTICS_PRESETS,
  ANALYTICS_RETENTION_DAYS,
  DEFAULT_ANALYTICS_TIMEZONE,
  QR_SCAN_EVENT_TTL_SECONDS,
  QR_SCAN_SOURCES,
  SCAN_HISTORY_DEFAULT_LIMIT,
} from "./scan.constants.js";
import { formatDateInTimezone } from "./scan.service.js";

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function parseCalendarDate(dateStr) {
  const m = DATE_RE.exec(dateStr);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const d = new Date(Date.UTC(year, month - 1, day));
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

export function addCalendarDays(dateStr, deltaDays) {
  const parts = parseCalendarDate(dateStr);
  const d = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + deltaDays));
  const y = String(d.getUTCFullYear()).padStart(4, "0");
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function diffCalendarDaysInclusive(fromStr, toStr) {
  const a = parseCalendarDate(fromStr);
  const b = parseCalendarDate(toStr);
  const msA = Date.UTC(a.year, a.month - 1, a.day);
  const msB = Date.UTC(b.year, b.month - 1, b.day);
  return Math.round((msB - msA) / 86_400_000) + 1;
}

/**
 * Returns the UTC instant corresponding to 00:00:00.000 of `dateStr` in `timeZone`
 * without relying on server local timezone or external date libraries.
 */
export function getZonedDayStartUtc(dateStr, timeZone = DEFAULT_ANALYTICS_TIMEZONE) {
  if (timeZone === "Asia/Kolkata") {
    return new Date(`${dateStr}T00:00:00.000+05:30`);
  }
  const { year, month, day } = parseCalendarDate(dateStr);
  const utcGuess = Date.UTC(year, month - 1, day, 0, 0, 0);
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(new Date(utcGuess)).map((p) => [p.type, p.value]));
  const hour = Number(parts.hour) % 24;
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    hour,
    Number(parts.minute),
    Number(parts.second)
  );
  const offsetMs = asUtc - utcGuess;
  return new Date(utcGuess - offsetMs);
}

function round2(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function assertObjectId(id) {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new AppError("Invalid business ID", HTTP_STATUS.BAD_REQUEST, {
      code: "INVALID_ID",
    });
  }
}

export function resolveDateRange({ preset, from, to }, requestNow, timeZone) {
  const todayStr = formatDateInTimezone(requestNow, timeZone);

  let resolvedFrom;
  let resolvedTo;
  let resolvedPreset = preset || null;

  if (from && to) {
    if (!parseCalendarDate(from) || !parseCalendarDate(to)) {
      throw new AppError("Dates must be valid calendar dates in YYYY-MM-DD format", HTTP_STATUS.BAD_REQUEST, {
        code: "VALIDATION_ERROR",
      });
    }
    if (from > to) {
      throw new AppError("'from' date must be on or before 'to' date", HTTP_STATUS.BAD_REQUEST, {
        code: "VALIDATION_ERROR",
      });
    }
    if (to > todayStr || from > todayStr) {
      throw new AppError("Future calendar dates are not allowed", HTTP_STATUS.BAD_REQUEST, {
        code: "VALIDATION_ERROR",
      });
    }
    const dayCount = diffCalendarDaysInclusive(from, to);
    if (dayCount > ANALYTICS_MAX_RANGE_DAYS) {
      throw new AppError(
        `Date range cannot exceed ${ANALYTICS_MAX_RANGE_DAYS} calendar days`,
        HTTP_STATUS.BAD_REQUEST,
        { code: "VALIDATION_ERROR" }
      );
    }
    resolvedFrom = from;
    resolvedTo = to;
  } else {
    resolvedPreset = preset || ANALYTICS_PRESETS.LAST_7_DAYS;
    resolvedTo = todayStr;
    if (resolvedPreset === ANALYTICS_PRESETS.TODAY) {
      resolvedFrom = todayStr;
    } else if (resolvedPreset === ANALYTICS_PRESETS.LAST_30_DAYS) {
      resolvedFrom = addCalendarDays(todayStr, -29);
    } else {
      resolvedFrom = addCalendarDays(todayStr, -6);
    }
  }

  const startInclusiveUtc = getZonedDayStartUtc(resolvedFrom, timeZone);
  const nextDayStr = addCalendarDays(resolvedTo, 1);
  const endExclusiveUtc = getZonedDayStartUtc(nextDayStr, timeZone);
  const retentionCutoffUtc = new Date(
    requestNow.getTime() - QR_SCAN_EVENT_TTL_SECONDS * 1000
  );

  // Reject ranges wholly outside the 365-day logical retention window
  if (endExclusiveUtc.getTime() <= retentionCutoffUtc.getTime()) {
    throw new AppError(
      `Requested date range is outside the ${ANALYTICS_RETENTION_DAYS}-day retained history window`,
      HTTP_STATUS.BAD_REQUEST,
      { code: "RANGE_OUTSIDE_RETENTION" }
    );
  }

  const partiallyRetained = startInclusiveUtc.getTime() < retentionCutoffUtc.getTime();
  const effectiveStartUtc = partiallyRetained ? retentionCutoffUtc : startInclusiveUtc;
  const effectiveFrom = partiallyRetained
    ? formatDateInTimezone(retentionCutoffUtc, timeZone)
    : resolvedFrom;

  const todayStartUtc = getZonedDayStartUtc(todayStr, timeZone);
  const todayEndExclusiveUtc = getZonedDayStartUtc(addCalendarDays(todayStr, 1), timeZone);

  return {
    preset: resolvedPreset,
    from: resolvedFrom,
    to: resolvedTo,
    dayCount: diffCalendarDaysInclusive(resolvedFrom, resolvedTo),
    startInclusiveUtc,
    effectiveStartUtc,
    endExclusiveUtc,
    todayStr,
    todayStartUtc,
    todayEndExclusiveUtc,
    retention: {
      retentionDays: ANALYTICS_RETENTION_DAYS,
      partiallyRetained,
      earliestAvailableAt: retentionCutoffUtc.toISOString(),
      requestedFrom: resolvedFrom,
      effectiveFrom,
    },
  };
}

function applySelect(queryOrDoc, projection) {
  return typeof queryOrDoc?.select === "function" ? queryOrDoc.select(projection) : queryOrDoc;
}

/**
 * Phase 5.2 Business Owner QR Analytics & Scan History service (strictly read-only).
 *
 * Security & Privacy:
 * - Authorizes strictly against `Business.findOne({ _id: businessId, ownerUserId: userId })`.
 *   Never uses scan event fields as an authorization source.
 * - Matches existing owner read policy (`getMyBusinessById`, `getMyBusinessQr`): permits
 *   reading historical analytics for pending, rejected, approved, revoked, and archived
 *   businesses owned by the authenticated user. Cross-owner/missing returns generic 404.
 * - Every query strictly enforces `counted: true`, logical 365-day retention cutoff, and
 *   authoritative `occurredAt` timestamps.
 * - Never returns `dailyVisitorHash`, `dedupeKey`, `clientEventId`, visitor IDs, IPs,
 *   or raw QR tokens.
 */
export function createAnalyticsService({
  BusinessModel = Business,
  QrScanEventModel = QrScanEvent,
  analyticsTimezone = DEFAULT_ANALYTICS_TIMEZONE,
  nowProvider = () => new Date(),
} = {}) {
  const timeZone = analyticsTimezone || DEFAULT_ANALYTICS_TIMEZONE;

  async function assertBusinessOwnership(userId, businessId) {
    assertObjectId(businessId);
    const biz = await applySelect(
      BusinessModel.findOne({ _id: businessId, ownerUserId: userId }),
      "_id"
    );
    if (!biz?._id) {
      throw new AppError("Business not found", HTTP_STATUS.NOT_FOUND, {
        code: "BUSINESS_NOT_FOUND",
      });
    }
    return biz._id;
  }

  async function getBusinessAnalytics(userId, businessId, query = {}) {
    const bizId = await assertBusinessOwnership(userId, businessId);
    const requestNow = nowProvider();
    const range = resolveDateRange(query, requestNow, timeZone);
    const bizObjId =
      typeof bizId === "string" ? new mongoose.Types.ObjectId(bizId) : bizId;

    // Single memory-safe aggregation pipeline — NO unbounded `$addToSet` arrays,
    // NO N+1 queries, NO Business/User lookups per event.
    // Reuses existing index `{ businessId: 1, counted: 1, occurredAt: -1, dailyVisitorHash: 1 }`.
    const pipeline = [
      {
        $match: {
          businessId: bizObjId,
          counted: true,
          occurredAt: {
            $gte: range.effectiveStartUtc,
            $lt: range.endExclusiveUtc,
          },
        },
      },
      {
        $project: {
          day: {
            $dateToString: {
              format: "%Y-%m-%d",
              date: "$occurredAt",
              timezone: timeZone,
            },
          },
          dailyVisitorHash: 1,
          source: 1,
        },
      },
      {
        $facet: {
          dailyVisits: [{ $group: { _id: "$day", qualifiedVisits: { $sum: 1 } } }],
          dailyUniques: [
            { $group: { _id: { day: "$day", visitor: "$dailyVisitorHash" } } },
            { $group: { _id: "$_id.day", approximateUniqueVisitors: { $sum: 1 } } },
          ],
          sources: [{ $group: { _id: "$source", count: { $sum: 1 } } }],
        },
      },
    ];

    const [aggResult] = await QrScanEventModel.aggregate(pipeline);

    const visitByDay = new Map();
    for (const row of aggResult?.dailyVisits || []) {
      visitByDay.set(row._id, Number(row.qualifiedVisits || 0));
    }

    const uniqueByDay = new Map();
    for (const row of aggResult?.dailyUniques || []) {
      uniqueByDay.set(row._id, Number(row.approximateUniqueVisitors || 0));
    }

    const sourceBreakdown = {
      [QR_SCAN_SOURCES.MOBILE_APP]: 0,
      [QR_SCAN_SOURCES.WEB_FALLBACK]: 0,
      [QR_SCAN_SOURCES.UNKNOWN]: 0,
    };
    for (const row of aggResult?.sources || []) {
      if (row._id in sourceBreakdown) {
        sourceBreakdown[row._id] = Number(row.count || 0);
      }
    }

    // F8: Zero-fill RETAINED days only so expired unavailable dates are never shown as zero
    // and daily averages always use `retainedDayCount` as denominator (matching admin overview).
    const trendStart = range.retention.effectiveFrom;
    const retainedDayCount = diffCalendarDaysInclusive(trendStart, range.to);
    const dailyTrend = [];
    let totalQualifiedVisits = 0;
    let sumDailyApproxUniques = 0;
    let cursor = trendStart;
    for (let i = 0; i < retainedDayCount; i += 1) {
      const qualifiedVisits = visitByDay.get(cursor) || 0;
      const approximateUniqueVisitors = uniqueByDay.get(cursor) || 0;
      dailyTrend.push({
        date: cursor,
        qualifiedVisits,
        approximateUniqueVisitors,
      });
      totalQualifiedVisits += qualifiedVisits;
      sumDailyApproxUniques += approximateUniqueVisitors;
      cursor = addCalendarDays(cursor, 1);
    }

    // `todayQualifiedVisits` is ALWAYS the current IST day independent of selected range
    let todayQualifiedVisits;
    const rangeCoversToday =
      trendStart <= range.todayStr &&
      range.to >= range.todayStr &&
      range.effectiveStartUtc.getTime() <= range.todayStartUtc.getTime();
    if (rangeCoversToday) {
      todayQualifiedVisits = visitByDay.get(range.todayStr) || 0;
    } else {
      todayQualifiedVisits = Number(
        (await QrScanEventModel.countDocuments({
          businessId: bizObjId,
          counted: true,
          occurredAt: {
            $gte: range.todayStartUtc,
            $lt: range.todayEndExclusiveUtc,
          },
        })) || 0
      );
    }

    return {
      businessId: bizId.toString(),
      timezone: timeZone,
      range: {
        from: range.from,
        to: range.to,
      },
      summary: {
        qualifiedVisits: totalQualifiedVisits,
        todayQualifiedVisits,
        averageDailyQualifiedVisits: round2(totalQualifiedVisits / retainedDayCount),
        averageDailyApproximateUniqueVisitors: round2(
          sumDailyApproxUniques / retainedDayCount
        ),
      },
      dailyTrend,
      sourceBreakdown,
      retentionDays: ANALYTICS_RETENTION_DAYS,
      retention: {
        ...range.retention,
        retainedDayCount,
      },
    };
  }

  async function listBusinessScans(
    userId,
    businessId,
    { page = 1, limit = SCAN_HISTORY_DEFAULT_LIMIT, source, preset, from, to } = {}
  ) {
    const bizId = await assertBusinessOwnership(userId, businessId);
    const requestNow = nowProvider();
    const range = resolveDateRange({ preset, from, to }, requestNow, timeZone);
    const bizObjId =
      typeof bizId === "string" ? new mongoose.Types.ObjectId(bizId) : bizId;

    const filter = {
      businessId: bizObjId,
      counted: true,
      occurredAt: {
        $gte: range.effectiveStartUtc,
        $lt: range.endExclusiveUtc,
      },
    };
    if (source) {
      filter.source = source;
    }

    const skip = (page - 1) * limit;

    // Explicit allowlist projection — never relies solely on schema `select: false`
    const [docs, total] = await Promise.all([
      QrScanEventModel.find(filter)
        .select("occurredAt source")
        .sort({ occurredAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      QrScanEventModel.countDocuments(filter),
    ]);

    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

    return {
      businessId: bizId.toString(),
      timezone: timeZone,
      range: {
        from: range.from,
        to: range.to,
      },
      retentionDays: ANALYTICS_RETENTION_DAYS,
      retention: range.retention,
      scans: (docs || []).map((doc) => ({
        id: doc._id.toString(),
        occurredAt: doc.occurredAt,
        source: doc.source,
      })),
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasNextPage: page < totalPages,
        hasPrevPage: page > 1 && totalPages > 0,
      },
    };
  }

  return {
    getBusinessAnalytics,
    listBusinessScans,
  };
}
