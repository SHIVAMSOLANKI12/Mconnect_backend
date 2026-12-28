import {
  BUSINESS_APPROVAL_STATUSES,
  COLLECTIONS,
  HTTP_STATUS,
  MEMBER_APPROVAL_STATUSES,
  USER_STATUSES,
} from "../../constants/domain.js";
import { Business } from "../../models/Business.js";
import {
  NOTIFICATION_JOB_STATUSES,
  NOTIFICATION_JOB_TERMINAL_TTL_SECONDS,
  NotificationJob,
} from "../../models/NotificationJob.js";
import { NotificationQuota } from "../../models/NotificationQuota.js";
import { QrScanEvent } from "../../models/QrScanEvent.js";
import { AppError } from "../../utils/AppError.js";
import { PUBLIC_ELIGIBILITY_LOOKUP_STAGES } from "../business/business.service.js";
import {
  addCalendarDays,
  diffCalendarDaysInclusive,
  getZonedDayStartUtc,
  parseCalendarDate,
  resolveDateRange,
} from "../scan/analytics.service.js";
import { getQuotaBuckets } from "../scan/notification.service.js";
import {
  ANALYTICS_MAX_RANGE_DAYS,
  ANALYTICS_PRESETS,
  DEFAULT_ANALYTICS_TIMEZONE,
  QR_SCAN_SOURCES,
} from "../scan/scan.constants.js";
import { formatDateInTimezone } from "../scan/scan.service.js";

const TERMINAL_JOB_RETENTION_DAYS = 90;
const TOP_BUSINESSES_LIMIT = 10;

function escapeRegex(input) {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function round2(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function resolveNotificationDateRange({ preset, from, to }, requestNow, timeZone) {
  const todayStr = formatDateInTimezone(requestNow, timeZone);

  let resolvedFrom;
  let resolvedTo;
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
    if (diffCalendarDaysInclusive(from, to) > ANALYTICS_MAX_RANGE_DAYS) {
      throw new AppError(
        `Date range cannot exceed ${ANALYTICS_MAX_RANGE_DAYS} calendar days`,
        HTTP_STATUS.BAD_REQUEST,
        { code: "VALIDATION_ERROR" }
      );
    }
    resolvedFrom = from;
    resolvedTo = to;
  } else {
    const p = preset || ANALYTICS_PRESETS.LAST_7_DAYS;
    resolvedTo = todayStr;
    resolvedFrom =
      p === ANALYTICS_PRESETS.TODAY
        ? todayStr
        : p === ANALYTICS_PRESETS.LAST_30_DAYS
          ? addCalendarDays(todayStr, -29)
          : addCalendarDays(todayStr, -6);
  }

  const startInclusiveUtc = getZonedDayStartUtc(resolvedFrom, timeZone);
  const endExclusiveUtc = getZonedDayStartUtc(addCalendarDays(resolvedTo, 1), timeZone);
  const retentionCutoffUtc = new Date(
    requestNow.getTime() - NOTIFICATION_JOB_TERMINAL_TTL_SECONDS * 1000
  );

  if (endExclusiveUtc.getTime() <= retentionCutoffUtc.getTime()) {
    throw new AppError(
      `Requested date range is outside the ${TERMINAL_JOB_RETENTION_DAYS}-day retained notification job window`,
      HTTP_STATUS.BAD_REQUEST,
      { code: "RANGE_OUTSIDE_RETENTION" }
    );
  }

  const partiallyRetained = startInclusiveUtc.getTime() < retentionCutoffUtc.getTime();
  const effectiveStartUtc = partiallyRetained ? retentionCutoffUtc : startInclusiveUtc;
  const effectiveFrom = partiallyRetained
    ? formatDateInTimezone(retentionCutoffUtc, timeZone)
    : resolvedFrom;

  return {
    from: resolvedFrom,
    to: resolvedTo,
    effectiveStartUtc,
    endExclusiveUtc,
    retention: {
      retentionDays: TERMINAL_JOB_RETENTION_DAYS,
      partiallyRetained,
      earliestAvailableAt: retentionCutoffUtc.toISOString(),
      requestedFrom: resolvedFrom,
      effectiveFrom,
    },
  };
}

/**
 * Strictly read-only Super Admin QR Analytics & Notification Monitoring service (Phase 5.4).
 *
 * Guarantees:
 * - Zero mutations to any collection (never creates missing quota buckets on GET).
 * - Never exposes raw QR tokens, payload URLs, owner emails/mobiles, visitor IDs/hashes,
 *   claim tokens, lock identities, dedupe keys, or email content.
 * - Does NOT expose a misleading platform-wide unique visitor count.
 * - Reuses Phase 5.2 IST date-range/retention helpers and Phase 4.3/4.6 9-rule eligibility.
 */
export function createAdminAnalyticsService({
  BusinessModel = Business,
  QrScanEventModel = QrScanEvent,
  NotificationJobModel = NotificationJob,
  NotificationQuotaModel = NotificationQuota,
  notificationConfig = {
    enabled: false,
    maxEmailsPerHour: 20,
    maxEmailsPerDay: 100,
    analyticsTimezone: DEFAULT_ANALYTICS_TIMEZONE,
  },
  nowProvider = () => new Date(),
} = {}) {
  const timeZone = notificationConfig.analyticsTimezone || DEFAULT_ANALYTICS_TIMEZONE;

  /**
   * API A — GET /api/v1/admin/analytics/qr/overview
   */
  async function getPlatformQrOverview(query = {}) {
    const requestNow = nowProvider();
    const range = resolveDateRange(query, requestNow, timeZone);

    // 1. Current-state business & QR metrics (strictly distinguished from selected-range history)
    const [
      totalBusinesses,
      approvedBusinesses,
      businessesWithQr,
      scannableAgg,
    ] = await Promise.all([
      BusinessModel.countDocuments({}),
      BusinessModel.countDocuments({ approvalStatus: BUSINESS_APPROVAL_STATUSES.APPROVED }),
      BusinessModel.countDocuments({ qrCodeValue: { $exists: true, $ne: null } }),
      BusinessModel.aggregate([
        {
          $match: {
            qrCodeValue: { $exists: true, $ne: null },
            approvalStatus: BUSINESS_APPROVAL_STATUSES.APPROVED,
            isActive: true,
            archivedAt: null,
          },
        },
        ...PUBLIC_ELIGIBILITY_LOOKUP_STAGES,
        { $count: "count" },
      ]),
    ]);
    const scannableBusinesses = Number(scannableAgg?.[0]?.count || 0);

    // 2. Historical selected-range qualified visits (counted: true ONLY; never filtered by current status!)
    const overviewPipeline = [
      {
        $match: {
          counted: true,
          occurredAt: {
            $gte: range.effectiveStartUtc,
            $lt: range.endExclusiveUtc,
          },
        },
      },
      {
        $project: {
          businessId: 1,
          source: 1,
          day: {
            $dateToString: {
              format: "%Y-%m-%d",
              date: "$occurredAt",
              timezone: timeZone,
            },
          },
        },
      },
      {
        $facet: {
          totals: [{ $group: { _id: null, qualifiedVisits: { $sum: 1 } } }],
          distinctBusinesses: [
            { $group: { _id: "$businessId" } },
            { $count: "count" },
          ],
          dailyVisits: [{ $group: { _id: "$day", qualifiedVisits: { $sum: 1 } } }],
          sources: [{ $group: { _id: "$source", count: { $sum: 1 } } }],
          topBusinesses: [
            { $group: { _id: "$businessId", qualifiedVisits: { $sum: 1 } } },
            { $sort: { qualifiedVisits: -1, _id: 1 } },
            { $limit: TOP_BUSINESSES_LIMIT },
            {
              $lookup: {
                from: COLLECTIONS.BUSINESSES,
                localField: "_id",
                foreignField: "_id",
                pipeline: [
                  {
                    $project: {
                      name: 1,
                      approvalStatus: 1,
                      isActive: 1,
                      archivedAt: 1,
                    },
                  },
                ],
                as: "business",
              },
            },
            {
              $unwind: {
                path: "$business",
                preserveNullAndEmptyArrays: true,
              },
            },
          ],
        },
      },
    ];

    const [agg] = await QrScanEventModel.aggregate(overviewPipeline);
    const qualifiedVisits = Number(agg?.totals?.[0]?.qualifiedVisits || 0);
    const businessesWithQualifiedVisits = Number(agg?.distinctBusinesses?.[0]?.count || 0);

    const visitByDay = new Map();
    for (const row of agg?.dailyVisits || []) {
      visitByDay.set(row._id, Number(row.qualifiedVisits || 0));
    }

    const sourceBreakdown = {
      [QR_SCAN_SOURCES.MOBILE_APP]: 0,
      [QR_SCAN_SOURCES.WEB_FALLBACK]: 0,
      [QR_SCAN_SOURCES.UNKNOWN]: 0,
    };
    for (const row of agg?.sources || []) {
      if (row._id in sourceBreakdown) {
        sourceBreakdown[row._id] = Number(row.count || 0);
      }
    }

    // Zero-fill RETAINED days only (never misrepresent unavailable expired days as zero!)
    const trendStart = range.retention.effectiveFrom;
    const retainedDayCount = diffCalendarDaysInclusive(trendStart, range.to);
    const dailyTrend = [];
    let cursor = trendStart;
    for (let i = 0; i < retainedDayCount; i += 1) {
      dailyTrend.push({
        date: cursor,
        qualifiedVisits: visitByDay.get(cursor) || 0,
      });
      cursor = addCalendarDays(cursor, 1);
    }

    // Today qualified visits independent of selected range
    let todayQualifiedVisits;
    const coversToday =
      range.retention.effectiveFrom <= range.todayStr &&
      range.to >= range.todayStr &&
      range.effectiveStartUtc.getTime() <= range.todayStartUtc.getTime();
    if (coversToday) {
      todayQualifiedVisits = visitByDay.get(range.todayStr) || 0;
    } else {
      todayQualifiedVisits = Number(
        (await QrScanEventModel.countDocuments({
          counted: true,
          occurredAt: {
            $gte: range.todayStartUtc,
            $lt: range.todayEndExclusiveUtc,
          },
        })) || 0
      );
    }

    const topBusinesses = (agg?.topBusinesses || []).map((row) => {
      const b = row.business || null;
      return {
        businessId: row._id.toString(),
        businessName: b?.name ?? null,
        approvalStatus: b?.approvalStatus ?? null,
        isArchived: b ? b.isActive !== true || Boolean(b.archivedAt) : null,
        isMissing: !b,
        qualifiedVisits: Number(row.qualifiedVisits || 0),
      };
    });

    return {
      timezone: timeZone,
      range: {
        from: range.from,
        to: range.to,
      },
      retention: {
        ...range.retention,
        retainedDayCount,
      },
      summary: {
        // Current-state counts (archived businesses included in totalBusinesses)
        totalBusinesses: Number(totalBusinesses || 0),
        approvedBusinesses: Number(approvedBusinesses || 0),
        businessesWithQr: Number(businessesWithQr || 0),
        scannableBusinesses,
        // Selected-range historical metrics (`counted: true` only)
        businessesWithQualifiedVisits,
        qualifiedVisits,
        todayQualifiedVisits,
        averageDailyQualifiedVisits: round2(qualifiedVisits / retainedDayCount),
      },
      dailyTrend,
      sourceBreakdown,
      topBusinesses,
    };
  }

  /**
   * API B — GET /api/v1/admin/analytics/qr/businesses
   */
  async function listBusinessQrAnalytics({
    preset,
    from,
    to,
    page = 1,
    limit = 20,
    search,
    status,
    qrState = "all",
    sortBy = "qualifiedVisits",
    sortOrder = "desc",
  } = {}) {
    const requestNow = nowProvider();
    const range = resolveDateRange({ preset, from, to }, requestNow, timeZone);

    const bizMatch = {};
    if (status) {
      bizMatch.approvalStatus = status;
    }
    if (search && search.length > 0) {
      bizMatch.name = new RegExp(escapeRegex(search), "i");
    }

    const qrStateMatch =
      qrState === "no_qr"
        ? { hasQr: false }
        : qrState === "scannable"
          ? { isScannable: true }
          : qrState === "not_scannable"
            ? { hasQr: true, isScannable: false }
            : null;

    const dir = sortOrder === "asc" ? 1 : -1;
    const sortKey =
      sortBy === "businessName"
        ? "name"
        : sortBy === "lastVisitAt"
          ? "lastVisitAt"
          : "qualifiedVisits";
    const skip = (page - 1) * limit;

    const pipeline = [
      ...(Object.keys(bizMatch).length > 0 ? [{ $match: bizMatch }] : []),
      {
        $lookup: {
          from: COLLECTIONS.USERS,
          localField: "ownerUserId",
          foreignField: "_id",
          pipeline: [{ $project: { status: 1, emailVerifiedAt: 1 } }],
          as: "ownerAccount",
        },
      },
      {
        $lookup: {
          from: COLLECTIONS.MEMBERS,
          let: { memberId: "$ownerMemberId", ownerUserId: "$ownerUserId" },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $eq: ["$_id", "$$memberId"] },
                    { $eq: ["$userId", "$$ownerUserId"] },
                  ],
                },
                approvalStatus: MEMBER_APPROVAL_STATUSES.APPROVED,
              },
            },
            { $project: { _id: 1 } },
          ],
          as: "ownerMember",
        },
      },
      {
        $addFields: {
          hasQr: {
            $and: [
              { $ne: ["$qrCodeValue", null] },
              { $eq: [{ $type: "$qrCodeValue" }, "string"] },
            ],
          },
          _ownerActive: {
            $let: {
              vars: { u: { $arrayElemAt: ["$ownerAccount", 0] } },
              in: {
                $and: [
                  { $eq: ["$$u.status", USER_STATUSES.ACTIVE] },
                  { $ne: ["$$u.emailVerifiedAt", null] },
                ],
              },
            },
          },
          _memberApproved: { $gt: [{ $size: "$ownerMember" }, 0] },
        },
      },
      {
        $addFields: {
          isScannable: {
            $and: [
              "$hasQr",
              { $eq: ["$approvalStatus", BUSINESS_APPROVAL_STATUSES.APPROVED] },
              { $eq: ["$isActive", true] },
              { $eq: [{ $ifNull: ["$archivedAt", null] }, null] },
              "$_ownerActive",
              "$_memberApproved",
            ],
          },
          isArchived: {
            $or: [
              { $ne: ["$isActive", true] },
              { $ne: [{ $ifNull: ["$archivedAt", null] }, null] },
            ],
          },
        },
      },
      ...(qrStateMatch ? [{ $match: qrStateMatch }] : []),
      {
        $lookup: {
          from: COLLECTIONS.QR_SCAN_EVENTS,
          let: { bizId: "$_id" },
          pipeline: [
            {
              $match: {
                $expr: { $eq: ["$businessId", "$$bizId"] },
                counted: true,
                occurredAt: {
                  $gte: range.effectiveStartUtc,
                  $lt: range.endExclusiveUtc,
                },
              },
            },
            {
              $group: {
                _id: null,
                qualifiedVisits: { $sum: 1 },
                lastVisitAt: { $max: "$occurredAt" },
                mobile_app: {
                  $sum: { $cond: [{ $eq: ["$source", QR_SCAN_SOURCES.MOBILE_APP] }, 1, 0] },
                },
                web_fallback: {
                  $sum: { $cond: [{ $eq: ["$source", QR_SCAN_SOURCES.WEB_FALLBACK] }, 1, 0] },
                },
                unknown: {
                  $sum: { $cond: [{ $eq: ["$source", QR_SCAN_SOURCES.UNKNOWN] }, 1, 0] },
                },
              },
            },
          ],
          as: "scanStats",
        },
      },
      {
        $addFields: {
          _stats: { $arrayElemAt: ["$scanStats", 0] },
        },
      },
      {
        $project: {
          name: 1,
          approvalStatus: 1,
          isActive: 1,
          isArchived: 1,
          hasQr: 1,
          isScannable: 1,
          qualifiedVisits: { $ifNull: ["$_stats.qualifiedVisits", 0] },
          lastVisitAt: { $ifNull: ["$_stats.lastVisitAt", null] },
          sourceBreakdown: {
            mobile_app: { $ifNull: ["$_stats.mobile_app", 0] },
            web_fallback: { $ifNull: ["$_stats.web_fallback", 0] },
            unknown: { $ifNull: ["$_stats.unknown", 0] },
          },
          notificationsEnabled: {
            $eq: ["$notificationPreferences.qrScanAlertsEnabled", true],
          },
        },
      },
      {
        $facet: {
          data: [
            { $sort: { [sortKey]: dir, _id: 1 } },
            { $skip: skip },
            { $limit: limit },
          ],
          total: [{ $count: "count" }],
        },
      },
    ];

    const [result] = await BusinessModel.aggregate(pipeline);
    const docs = result?.data || [];
    const total = Number(result?.total?.[0]?.count || 0);
    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

    return {
      timezone: timeZone,
      range: {
        from: range.from,
        to: range.to,
      },
      retention: range.retention,
      businesses: docs.map((d) => ({
        businessId: d._id.toString(),
        businessName: d.name,
        approvalStatus: d.approvalStatus,
        isActive: Boolean(d.isActive),
        isArchived: Boolean(d.isArchived),
        hasQr: Boolean(d.hasQr),
        isScannable: Boolean(d.isScannable),
        qualifiedVisits: Number(d.qualifiedVisits || 0),
        lastVisitAt: d.lastVisitAt || null,
        sourceBreakdown: {
          mobile_app: Number(d.sourceBreakdown?.mobile_app || 0),
          web_fallback: Number(d.sourceBreakdown?.web_fallback || 0),
          unknown: Number(d.sourceBreakdown?.unknown || 0),
        },
        notificationsEnabled: Boolean(d.notificationsEnabled),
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

  /**
   * API C — GET /api/v1/admin/analytics/qr/notifications (strictly read-only)
   */
  async function getNotificationMonitoring(query = {}) {
    const requestNow = nowProvider();
    const range = resolveNotificationDateRange(query, requestNow, timeZone);
    const buckets = getQuotaBuckets(requestNow, timeZone);
    const maxHour = Number(notificationConfig.maxEmailsPerHour ?? 20);
    const maxDay = Number(notificationConfig.maxEmailsPerDay ?? 100);

    const [
      assembling,
      pending,
      processing,
      overduePending,
      expiredProcessingLeases,
      unfinishedFinalizations,
      terminalAgg,
      enabledPrefsCount,
      cooldownModeCount,
      dailyDigestModeCount,
      hourBucket,
      dayBucket,
    ] = await Promise.all([
      NotificationJobModel.countDocuments({ status: NOTIFICATION_JOB_STATUSES.ASSEMBLING }),
      NotificationJobModel.countDocuments({ status: NOTIFICATION_JOB_STATUSES.PENDING }),
      NotificationJobModel.countDocuments({ status: NOTIFICATION_JOB_STATUSES.PROCESSING }),
      NotificationJobModel.countDocuments({
        status: NOTIFICATION_JOB_STATUSES.PENDING,
        runAfter: { $lt: requestNow },
      }),
      NotificationJobModel.countDocuments({
        status: NOTIFICATION_JOB_STATUSES.PROCESSING,
        leaseExpiresAt: { $lte: requestNow },
      }),
      NotificationJobModel.countDocuments({ eventsFinalized: false }),
      NotificationJobModel.aggregate([
        {
          $match: {
            status: {
              $in: [
                NOTIFICATION_JOB_STATUSES.SENT,
                NOTIFICATION_JOB_STATUSES.SKIPPED,
                NOTIFICATION_JOB_STATUSES.DEAD,
              ],
            },
            completedAt: {
              $gte: range.effectiveStartUtc,
              $lt: range.endExclusiveUtc,
            },
          },
        },
        {
          $group: {
            _id: "$status",
            count: { $sum: 1 },
          },
        },
      ]),
      BusinessModel.countDocuments({ "notificationPreferences.qrScanAlertsEnabled": true }),
      BusinessModel.countDocuments({
        "notificationPreferences.qrScanAlertsEnabled": true,
        "notificationPreferences.qrScanAlertFrequency": "cooldown",
      }),
      BusinessModel.countDocuments({
        "notificationPreferences.qrScanAlertsEnabled": true,
        "notificationPreferences.qrScanAlertFrequency": "daily_digest",
      }),
      // Strictly read-only: NEVER creates missing quota bucket docs!
      NotificationQuotaModel.findOne({ bucketKey: buckets.hourKey }),
      NotificationQuotaModel.findOne({ bucketKey: buckets.dayKey }),
    ]);

    const recentTerminalOutcomes = {
      sent: 0,
      skipped: 0,
      dead: 0,
    };
    for (const row of terminalAgg || []) {
      if (row._id in recentTerminalOutcomes) {
        recentTerminalOutcomes[row._id] = Number(row.count || 0);
      }
    }

    const hourlyUsed = Number(hourBucket?.count || 0);
    const dailyUsed = Number(dayBucket?.count || 0);

    return {
      timezone: timeZone,
      range: {
        from: range.from,
        to: range.to,
      },
      retention: range.retention,
      queue: {
        assembling: Number(assembling || 0),
        pending: Number(pending || 0),
        processing: Number(processing || 0),
        overduePending: Number(overduePending || 0),
        expiredProcessingLeases: Number(expiredProcessingLeases || 0),
        unfinishedFinalizations: Number(unfinishedFinalizations || 0),
      },
      // `sent` represents SMTP acceptance recorded by the app, NOT confirmed inbox delivery
      recentTerminalOutcomes,
      preferencesSummary: {
        businessesWithAlertsEnabled: Number(enabledPrefsCount || 0),
        cooldownModeCount: Number(cooldownModeCount || 0),
        dailyDigestModeCount: Number(dailyDigestModeCount || 0),
      },
      quota: {
        hourly: {
          used: hourlyUsed,
          limit: maxHour,
          remaining: Math.max(0, maxHour - hourlyUsed),
          resetAt: buckets.nextUtcHour.toISOString(),
          timezone: "UTC",
        },
        daily: {
          used: dailyUsed,
          limit: maxDay,
          remaining: Math.max(0, maxDay - dailyUsed),
          resetAt: buckets.nextIstMidnight.toISOString(),
          timezone: timeZone,
        },
      },
      // Runtime health is NOT inferred from env configuration alone
      worker: {
        configuredEnabled: Boolean(notificationConfig.enabled),
        runtimeHealth: "unknown",
      },
    };
  }

  return {
    getPlatformQrOverview,
    listBusinessQrAnalytics,
    getNotificationMonitoring,
  };
}
