import { HTTP_STATUS } from "../../constants/domain.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { sendSuccess } from "../../utils/response.js";

function extractReqMeta(req) {
  return {
    requestId: req.id || null,
    ip: req.ip || null,
  };
}

/**
 * Thin HTTP controllers for isolated `/api/v1/admin/businesses` endpoints (Phase 4.4).
 */
export function createAdminBusinessController({ adminBusinessService }) {
  const listBusinesses = asyncHandler(async (req, res) => {
    const data = await adminBusinessService.listBusinesses(req.validatedQuery);
    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: "Admin businesses list retrieved successfully",
      data,
    });
  });

  const getBusiness = asyncHandler(async (req, res) => {
    const business = await adminBusinessService.getBusinessById(req.validatedParams.id);
    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: "Admin business details retrieved successfully",
      data: { business },
    });
  });

  const reviewApproval = asyncHandler(async (req, res) => {
    const business = await adminBusinessService.reviewBusinessApproval({
      actor: req.user,
      businessId: req.validatedParams.id,
      decision: req.validatedBody.decision,
      reason: req.validatedBody.reason || "",
      reqMeta: extractReqMeta(req),
    });

    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message:
        business.approvalStatus === "approved"
          ? "Business approved successfully"
          : "Business rejected",
      data: { business },
    });
  });

  const updateAccountStatus = asyncHandler(async (req, res) => {
    const { business, alreadyArchived, alreadyActive } =
      await adminBusinessService.updateBusinessAccountStatus({
        actor: req.user,
        businessId: req.validatedParams.id,
        status: req.validatedBody.status,
        reason: req.validatedBody.reason || "",
        reqMeta: extractReqMeta(req),
      });

    let message = "Business archived successfully";
    if (req.validatedBody.status === "active") {
      message = alreadyActive
        ? "Business is already active"
        : "Business restored successfully";
    } else if (alreadyArchived) {
      message = "Business is already archived";
    }

    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message,
      data: { business },
    });
  });

  const updateBusiness = asyncHandler(async (req, res) => {
    const { business, resetToPending, changed } =
      await adminBusinessService.updateBusinessByAdmin({
        actor: req.user,
        businessId: req.validatedParams.id,
        input: req.validatedBody,
        reqMeta: extractReqMeta(req),
      });

    let message = "Business updated by admin";
    if (!changed) {
      message = "No changes detected";
    } else if (resetToPending) {
      message = "Business updated and reset to pending for re-approval";
    }

    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message,
      data: { business },
    });
  });

  const listAuditLogs = asyncHandler(async (req, res) => {
    const data = await adminBusinessService.listBusinessAuditLogs(
      req.validatedParams.id,
      req.validatedQuery
    );
    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: "Business audit logs retrieved successfully",
      data,
    });
  });

  const revokeBusinessQr = asyncHandler(async (req, res) => {
    const result = await adminBusinessService.revokeBusinessQr({
      actor: req.user,
      businessId: req.validatedParams.id,
      reason: req.validatedBody?.reason || "",
      reqMeta: extractReqMeta(req),
    });

    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: result.revoked
        ? "Business QR code revoked successfully"
        : "Business has no active QR code to revoke",
      data: result,
    });
  });

  return {
    listBusinesses,
    getBusiness,
    reviewApproval,
    updateAccountStatus,
    updateBusiness,
    listAuditLogs,
    revokeBusinessQr,
  };
}
