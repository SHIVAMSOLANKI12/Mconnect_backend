import { HTTP_STATUS } from "../../constants/domain.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { sendSuccess } from "../../utils/response.js";

/**
 * Thin HTTP controllers for Phase 5.1 explicit QR scan tracking endpoint.
 */
export function createScanController({
  scanService,
  analyticsService,
  notificationService,
}) {
  const resolveBusinessForRateLimit = asyncHandler(async (req, _res, next) => {
    const businessId = await scanService.resolveEligibleBusinessByToken(req.params.token);
    req.resolvedScanBusinessId = businessId.toString();
    return next();
  });

  const recordQrScan = asyncHandler(async (req, res) => {
    const result = await scanService.recordQrScan({
      token: req.params.token,
      clientEventId: req.validatedBody.clientEventId,
      source: req.validatedBody.source,
      anonVisitorKey: req.validatedBody.anonVisitorKey || null,
      visitorUserId: req.user?.id || null,
      clientIp: req.ip || null,
    });

    const statusCode = result.counted ? HTTP_STATUS.ACCEPTED : HTTP_STATUS.OK;
    return sendSuccess(res, {
      statusCode,
      message: result.counted
        ? "QR visit recorded"
        : "QR visit acknowledged",
      data: {
        accepted: result.accepted,
        counted: result.counted,
      },
    });
  });

  const getBusinessAnalytics = asyncHandler(async (req, res) => {
    const data = await analyticsService.getBusinessAnalytics(
      req.user.id,
      req.validatedParams.id,
      req.validatedQuery
    );
    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: "Business QR analytics retrieved successfully",
      data,
    });
  });

  const listBusinessScans = asyncHandler(async (req, res) => {
    const data = await analyticsService.listBusinessScans(
      req.user.id,
      req.validatedParams.id,
      req.validatedQuery
    );
    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: "Business QR scan history retrieved successfully",
      data,
    });
  });

  const getBusinessNotifications = asyncHandler(async (req, res) => {
    const data = await notificationService.getBusinessNotifications(
      req.user.id,
      req.validatedParams.id
    );
    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: "Notification preferences retrieved successfully",
      data,
    });
  });

  const updateBusinessNotifications = asyncHandler(async (req, res) => {
    const data = await notificationService.updateBusinessNotifications(
      req.user.id,
      req.validatedParams.id,
      req.validatedBody
    );
    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: "Notification preferences updated successfully",
      data,
    });
  });

  return {
    resolveBusinessForRateLimit,
    recordQrScan,
    getBusinessAnalytics,
    listBusinessScans,
    getBusinessNotifications,
    updateBusinessNotifications,
  };
}
