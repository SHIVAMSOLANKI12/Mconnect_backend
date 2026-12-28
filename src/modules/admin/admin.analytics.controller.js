import { HTTP_STATUS } from "../../constants/domain.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { sendSuccess } from "../../utils/response.js";

/**
 * Thin HTTP controllers for Phase 5.4 strictly read-only Super Admin QR Analytics
 * & Notification Monitoring endpoints.
 */
export function createAdminAnalyticsController({ adminAnalyticsService }) {
  const getOverview = asyncHandler(async (req, res) => {
    const data = await adminAnalyticsService.getPlatformQrOverview(req.validatedQuery);
    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: "Platform QR analytics overview retrieved successfully",
      data,
    });
  });

  const listBusinesses = asyncHandler(async (req, res) => {
    const data = await adminAnalyticsService.listBusinessQrAnalytics(req.validatedQuery);
    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: "Business QR analytics retrieved successfully",
      data,
    });
  });

  const getNotifications = asyncHandler(async (req, res) => {
    const data = await adminAnalyticsService.getNotificationMonitoring(req.validatedQuery);
    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: "Notification monitoring summary retrieved successfully",
      data,
    });
  });

  return {
    getOverview,
    listBusinesses,
    getNotifications,
  };
}
