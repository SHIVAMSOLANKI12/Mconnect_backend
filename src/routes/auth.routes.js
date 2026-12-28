import { Router } from "express";
import { HTTP_STATUS } from "../constants/domain.js";
import { createAuthController } from "../controllers/auth.controller.js";
import {
  createAuthSessionRateLimiter,
  createOtpEmailRateLimiter,
  createOtpIpRateLimiter,
} from "../middlewares/rateLimiter.js";
import { AppError } from "../utils/AppError.js";
import {
  sendOtpSchema,
  validateBody,
  verifyOtpSchema,
} from "../validators/auth.validator.js";

/**
 * F10 CSRF defense-in-depth for cookie-authenticated routes (/refresh, /logout).
 * - Rejects any request carrying an untrusted `Origin` header (never allows cross-site cookie CSRF).
 * - Permits requests without an `Origin` header (e.g., native React Native / server-to-server clients).
 *   Note: absence of `Origin` does not prove a trusted client; stronger CSRF protection for browsers
 *   with `SameSite=None` would require a custom header or double-submit token contract.
 */
function createTrustedOriginMiddleware(corsConfig) {
  const allowedOrigins = new Set(corsConfig?.origins || []);
  const allowWildcard = !corsConfig?.credentials && allowedOrigins.has("*");

  return (req, _res, next) => {
    const origin = req.headers.origin;
    if (!origin) return next();
    if (allowWildcard || allowedOrigins.has(origin)) return next();
    return next(
      new AppError("Untrusted request origin", HTTP_STATUS.FORBIDDEN, {
        code: "CSRF_ORIGIN_DENIED",
      })
    );
  };
}

/**
 * @openapi
 * tags:
 *   - name: Auth
 *     description: Email OTP authentication (Gmail SMTP via Nodemailer with STARTTLS), JWT access tokens, and atomically rotating HttpOnly refresh cookies.
 *
 * /api/v1/auth/send-otp:
 *   post:
 *     summary: Send 6-digit Email OTP via Gmail SMTP (STARTTLS)
 *     description: Validates and normalizes an email address, enforces IP/email rate limits and resend cooldown, generates a CSPRNG 6-digit OTP, delivers it via SMTP (port 587 STARTTLS), and stores only an HMAC-SHA256 hash in MongoDB. Returns a generic message to avoid account enumeration.
 *     tags: [Auth]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/SendOtpRequest'
 *     responses:
 *       200:
 *         description: OTP dispatch requested
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 message: { type: string, example: "If the email address is valid, a verification code has been sent." }
 *                 data:
 *                   type: object
 *                   properties:
 *                     purpose: { type: string, enum: [login, registration] }
 *                     expiresInSeconds: { type: integer, example: 300 }
 *                     resendCooldownSeconds: { type: integer, example: 60 }
 *       400:
 *         description: Validation error or invalid email address
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       429:
 *         description: Rate limit exceeded (IP, email) or resend cooldown active
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       502:
 *         description: SMTP provider rejected authentication or delivery
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       503:
 *         description: SMTP provider unavailable, timed out, unconfigured, or auth secrets missing
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *
 * /api/v1/auth/verify-otp:
 *   post:
 *     summary: Verify 6-digit Email OTP and authenticate user
 *     description: "Verifies the 6-digit OTP using constant-time HMAC-SHA256 comparison against an active hashed session with expiry, purpose binding, atomic attempt counting, and atomic replay protection. For `registration`, creates a new `users` record ONLY after verification with default role `community_member` (any client-supplied role is ignored). Optional `mobile` is stored unverified (`mobileVerifiedAt: null`). For `login`, authenticates an existing active user. Sets an HttpOnly refresh token cookie and returns a short-lived JWT access token."
 *     tags: [Auth]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/VerifyOtpRequest'
 *     responses:
 *       200:
 *         description: Authenticated successfully; sets `mconnect_refresh_token` HttpOnly cookie
 *         headers:
 *           Set-Cookie:
 *             description: HttpOnly rotating refresh token cookie scoped to `/api/v1/auth`
 *             schema: { type: string }
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AuthTokenResponse'
 *       400:
 *         description: Invalid OTP, missing OTP session, expired OTP, already used session, or validation error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       401:
 *         description: Account not registered for login
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       403:
 *         description: Account is blocked
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       409:
 *         description: Account already exists during registration
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       429:
 *         description: Maximum OTP verification attempts exceeded or rate limit reached
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *
 * /api/v1/auth/refresh:
 *   post:
 *     summary: Rotate refresh token and issue a new access token
 *     description: "Reads `mconnect_refresh_token` from HttpOnly cookies, rotates it atomically, and issues a new short-lived access token. Reusing a previously rotated or revoked token revokes the entire token family and returns 401. Frontend cross-origin requests must use `credentials: 'include'`."
 *     tags: [Auth]
 *     security:
 *       - refreshCookie: []
 *     responses:
 *       200:
 *         description: Access token refreshed and refresh cookie rotated
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AuthTokenResponse'
 *       401:
 *         description: Missing, invalid, expired, or reused refresh token
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       403:
 *         description: Account is blocked (token family revoked)
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *
 * /api/v1/auth/me:
 *   get:
 *     summary: Get current authenticated user profile
 *     description: Validates the Bearer access JWT and returns safe profile fields from the database.
 *     tags: [Auth]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Authenticated user profile
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 message: { type: string }
 *                 data:
 *                   type: object
 *                   properties:
 *                     user:
 *                       $ref: '#/components/schemas/SafeUser'
 *       401:
 *         description: Missing, invalid, or expired access token
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       403:
 *         description: Account is blocked
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *
 * /api/v1/auth/logout:
 *   post:
 *     summary: Logout and revoke current refresh token
 *     description: Revokes the refresh token stored in the HttpOnly cookie (if present) and clears the cookie.
 *     tags: [Auth]
 *     security:
 *       - refreshCookie: []
 *     responses:
 *       200:
 *         description: Logged out successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 message: { type: string, example: "Logged out successfully" }
 *                 data: { type: object }
 */
export function createAuthRouter({ env, authService, tokenService, authenticate }) {
  const router = Router();
  const controller = createAuthController({ authService, tokenService });

  const otpIpLimiter = createOtpIpRateLimiter(env.rateLimit);
  const otpEmailLimiter = createOtpEmailRateLimiter(env.rateLimit);
  const authSessionLimiter = createAuthSessionRateLimiter(env.rateLimit);
  const verifyTrustedOrigin = createTrustedOriginMiddleware(env.cors);

  router.post(
    "/send-otp",
    otpIpLimiter,
    otpEmailLimiter,
    validateBody(sendOtpSchema),
    controller.sendOtp
  );

  router.post(
    "/verify-otp",
    otpIpLimiter,
    otpEmailLimiter,
    validateBody(verifyOtpSchema),
    controller.verifyOtp
  );

  router.post("/refresh", authSessionLimiter, verifyTrustedOrigin, controller.refresh);

  router.get("/me", authenticate, controller.me);

  router.post("/logout", authSessionLimiter, verifyTrustedOrigin, controller.logout);

  return router;
}
