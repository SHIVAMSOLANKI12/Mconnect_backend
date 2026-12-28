import { HTTP_STATUS } from "../constants/domain.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess } from "../utils/response.js";

/**
 * Creates controllers for `/api/v1/members` endpoints (Phase 3.1 + Phase 3.2).
 */
export function createMemberController({ memberService }) {
  const getMe = asyncHandler(async (req, res) => {
    const profile = await memberService.getOwnProfile(req.user.id);

    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: "Member profile retrieved successfully",
      data: { profile },
    });
  });

  const createProfile = asyncHandler(async (req, res) => {
    const profile = await memberService.createOwnProfile(req.user.id, req.validatedBody);

    return sendSuccess(res, {
      statusCode: HTTP_STATUS.CREATED,
      message: "Member profile created successfully",
      data: { profile },
    });
  });

  const updateProfile = asyncHandler(async (req, res) => {
    const profile = await memberService.updateOwnProfile(req.user.id, req.validatedBody);

    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: "Member profile updated successfully",
      data: { profile },
    });
  });

  const listMembers = asyncHandler(async (req, res) => {
    const data = await memberService.listPublicMembers(req.validatedQuery);

    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: "Members directory retrieved successfully",
      data,
    });
  });

  const getPublicMember = asyncHandler(async (req, res) => {
    const member = await memberService.getPublicMemberById(req.validatedParams.id);

    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: "Member details retrieved successfully",
      data: { member },
    });
  });

  const resubmitProfile = asyncHandler(async (req, res) => {
    const profile = await memberService.resubmitOwnProfile(req.user.id);

    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: "Member profile resubmitted for review",
      data: { profile },
    });
  });

  return {
    getMe,
    createProfile,
    updateProfile,
    resubmitProfile,
    listMembers,
    getPublicMember,
  };
}
