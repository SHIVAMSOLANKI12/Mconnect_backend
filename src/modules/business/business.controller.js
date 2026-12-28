import { HTTP_STATUS } from "../../constants/domain.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { sendSuccess } from "../../utils/response.js";

/**
 * Thin HTTP controllers for Phase 4.2 owner `/api/v1/businesses` endpoints.
 */
export function createBusinessController({ businessService }) {
  const createBusiness = asyncHandler(async (req, res) => {
    const business = await businessService.createBusiness(req.user.id, req.validatedBody);

    return sendSuccess(res, {
      statusCode: HTTP_STATUS.CREATED,
      message: "Business submitted for directory review",
      data: { business },
    });
  });

  const listMyBusinesses = asyncHandler(async (req, res) => {
    const data = await businessService.listMyBusinesses(req.user.id, req.validatedQuery);

    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: "Your businesses retrieved successfully",
      data,
    });
  });

  const getMyBusiness = asyncHandler(async (req, res) => {
    const business = await businessService.getMyBusinessById(req.user.id, req.validatedParams.id);

    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: "Business details retrieved successfully",
      data: { business },
    });
  });

  const updateMyBusiness = asyncHandler(async (req, res) => {
    const { business, resetToPending } = await businessService.updateMyBusiness(
      req.user.id,
      req.validatedParams.id,
      req.validatedBody
    );

    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: resetToPending
        ? "Business updated and reset to pending for re-approval"
        : "Business updated successfully",
      data: { business },
    });
  });

  const resubmitMyBusiness = asyncHandler(async (req, res) => {
    const business = await businessService.resubmitMyBusiness(
      req.user.id,
      req.validatedParams.id
    );

    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: "Business resubmitted for directory review",
      data: { business },
    });
  });

  const archiveMyBusiness = asyncHandler(async (req, res) => {
    const { business, alreadyArchived } = await businessService.archiveMyBusiness(
      req.user.id,
      req.validatedParams.id
    );

    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: alreadyArchived
        ? "Business is already archived"
        : "Business archived successfully",
      data: { business },
    });
  });

  const listPublicBusinesses = asyncHandler(async (req, res) => {
    const data = await businessService.listPublicBusinesses(req.validatedQuery);

    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: "Businesses directory retrieved successfully",
      data,
    });
  });

  const getPublicBusiness = asyncHandler(async (req, res) => {
    const business = await businessService.getPublicBusinessById(req.validatedParams.id);

    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: "Business details retrieved successfully",
      data: { business },
    });
  });

  const getMyBusinessQr = asyncHandler(async (req, res) => {
    const qr = await businessService.getMyBusinessQr(req.user.id, req.validatedParams.id);

    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: "Business QR status retrieved successfully",
      data: qr,
    });
  });

  const generateMyBusinessQr = asyncHandler(async (req, res) => {
    const { qr, isNew } = await businessService.generateMyBusinessQr(
      req.user.id,
      req.validatedParams.id
    );

    return sendSuccess(res, {
      statusCode: isNew ? HTTP_STATUS.CREATED : HTTP_STATUS.OK,
      message: isNew
        ? "Business QR code generated successfully"
        : "Existing business QR code retrieved",
      data: qr,
    });
  });

  const regenerateMyBusinessQr = asyncHandler(async (req, res) => {
    const qr = await businessService.regenerateMyBusinessQr(
      req.user.id,
      req.validatedParams.id
    );

    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: "Business QR code regenerated successfully",
      data: qr,
    });
  });

  const resolveBusinessByQr = asyncHandler(async (req, res) => {
    const business = await businessService.resolvePublicBusinessByQr(req.params.token);

    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: "Business details retrieved successfully",
      data: { business },
    });
  });

  return {
    createBusiness,
    listMyBusinesses,
    getMyBusiness,
    updateMyBusiness,
    resubmitMyBusiness,
    archiveMyBusiness,
    listPublicBusinesses,
    getPublicBusiness,
    getMyBusinessQr,
    generateMyBusinessQr,
    regenerateMyBusinessQr,
    resolveBusinessByQr,
  };
}
