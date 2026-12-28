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
 * Thin HTTP controllers for isolated `/api/v1/admin` endpoints (Phase 3.4).
 */
export function createAdminController({ adminService, auditService }) {
  const getDashboardStats = asyncHandler(async (_req, res) => {
    const stats = await adminService.getDashboardStats();
    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: "Admin dashboard statistics retrieved successfully",
      data: { stats },
    });
  });

  const listMembers = asyncHandler(async (req, res) => {
    const data = await adminService.listMembers(req.validatedQuery);
    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: "Admin members list retrieved successfully",
      data,
    });
  });

  const getMember = asyncHandler(async (req, res) => {
    const member = await adminService.getMemberById(req.validatedParams.id);
    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: "Admin member details retrieved successfully",
      data: { member },
    });
  });

  const reviewApproval = asyncHandler(async (req, res) => {
    const member = await adminService.reviewMemberApproval({
      actor: req.user,
      memberId: req.validatedParams.id,
      decision: req.validatedBody.decision,
      reason: req.validatedBody.reason || "",
      reqMeta: extractReqMeta(req),
    });

    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message:
        member.approvalStatus === "approved"
          ? "Member profile approved successfully"
          : "Member profile rejected",
      data: { member },
    });
  });

  const updateAccountStatus = asyncHandler(async (req, res) => {
    const result = await adminService.updateMemberAccountStatus({
      actor: req.user,
      memberId: req.validatedParams.id,
      status: req.validatedBody.status,
      reason: req.validatedBody.reason || "",
      reqMeta: extractReqMeta(req),
    });

    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message:
        result.accountStatus === "blocked"
          ? "User account blocked and active sessions revoked"
          : "User account unblocked successfully",
      data: result,
    });
  });

  const updateMember = asyncHandler(async (req, res) => {
    const member = await adminService.updateMemberByAdmin({
      actor: req.user,
      memberId: req.validatedParams.id,
      input: req.validatedBody,
      reqMeta: extractReqMeta(req),
    });

    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: "Member profile updated by admin",
      data: { member },
    });
  });

  const listAuditLogs = asyncHandler(async (req, res) => {
    const data = await auditService.listAuditLogs(req.validatedQuery);
    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: "Audit logs retrieved successfully",
      data,
    });
  });

  return {
    getDashboardStats,
    listMembers,
    getMember,
    reviewApproval,
    updateAccountStatus,
    updateMember,
    listAuditLogs,
  };
}
