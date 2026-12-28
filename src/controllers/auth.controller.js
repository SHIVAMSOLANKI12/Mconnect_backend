import { HTTP_STATUS } from "../constants/domain.js";
import { REFRESH_COOKIE_NAME } from "../services/token.service.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess } from "../utils/response.js";

/**
 * Creates controllers for `/api/v1/auth` endpoints.
 */
export function createAuthController({ authService, tokenService }) {
  const sendOtp = asyncHandler(async (req, res) => {
    const data = await authService.sendOtp(req.validatedBody);

    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: "If the email address is valid, a verification code has been sent.",
      data,
    });
  });

  const verifyOtp = asyncHandler(async (req, res) => {
    const result = await authService.verifyOtp(req.validatedBody);

    res.cookie(REFRESH_COOKIE_NAME, result.refreshToken, tokenService.getRefreshCookieOptions());

    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: result.isNewUser ? "Registration successful" : "Login successful",
      data: {
        accessToken: result.accessToken,
        expiresIn: result.expiresIn,
        expiresInSeconds: result.expiresInSeconds,
        isNewUser: result.isNewUser,
        user: result.user,
      },
    });
  });

  const refresh = asyncHandler(async (req, res) => {
    const rawRefreshToken = req.cookies?.[REFRESH_COOKIE_NAME];
    try {
      const result = await authService.refreshSession(rawRefreshToken);

      res.cookie(REFRESH_COOKIE_NAME, result.refreshToken, tokenService.getRefreshCookieOptions());

      return sendSuccess(res, {
        statusCode: HTTP_STATUS.OK,
        message: "Token refreshed successfully",
        data: {
          accessToken: result.accessToken,
          expiresIn: result.expiresIn,
          expiresInSeconds: result.expiresInSeconds,
          user: result.user,
        },
      });
    } catch (err) {
      const clearCookieCodes = new Set([
        "MISSING_REFRESH_TOKEN",
        "INVALID_REFRESH_TOKEN",
        "REFRESH_TOKEN_EXPIRED",
        "REFRESH_TOKEN_REUSED",
        "ACCOUNT_BLOCKED",
        "INVALID_SESSION",
      ]);
      if (clearCookieCodes.has(err?.code)) {
        res.clearCookie(REFRESH_COOKIE_NAME, tokenService.getClearRefreshCookieOptions());
      }
      throw err;
    }
  });

  const me = asyncHandler(async (req, res) => {
    const user = await authService.getCurrentUser(req.user.id);

    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: "Authenticated user profile retrieved",
      data: { user },
    });
  });

  const logout = asyncHandler(async (req, res) => {
    const rawRefreshToken = req.cookies?.[REFRESH_COOKIE_NAME];
    await authService.logoutSession(rawRefreshToken);

    res.clearCookie(REFRESH_COOKIE_NAME, tokenService.getClearRefreshCookieOptions());

    return sendSuccess(res, {
      statusCode: HTTP_STATUS.OK,
      message: "Logged out successfully",
      data: {},
    });
  });

  return {
    sendOtp,
    verifyOtp,
    refresh,
    me,
    logout,
  };
}
