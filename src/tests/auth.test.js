import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { createApp } from "../app.js";
import { validateEnv } from "../config/env.js";
import { OTP_SESSION_STATUSES, USER_ROLES, USER_STATUSES } from "../constants/domain.js";
import { authorizeRoles } from "../middlewares/authorizeRoles.js";
import { REFRESH_COOKIE_NAME } from "../services/token.service.js";
import { AppError } from "../utils/AppError.js";
import { generateNumericOtp, hashOtp, verifyOtpHash } from "../utils/otp.js";

function createObjectId() {
  return crypto.randomBytes(12).toString("hex");
}

function matchesFilter(doc, filter = {}) {
  for (const [key, expected] of Object.entries(filter)) {
    const actual = key === "_id" ? doc.id : doc[key];

    if (
      expected &&
      typeof expected === "object" &&
      !(expected instanceof Date) &&
      ("$gt" in expected || "$lte" in expected || "$lt" in expected || "$ne" in expected)
    ) {
      if ("$gt" in expected && !(actual > expected.$gt)) return false;
      if ("$lt" in expected && !(actual < expected.$lt)) return false;
      if ("$lte" in expected && !(actual <= expected.$lte)) return false;
      if ("$ne" in expected && actual === expected.$ne) return false;
      continue;
    }

    const expectedVal =
      expected &&
      typeof expected === "object" &&
      typeof expected.toString === "function" &&
      !(expected instanceof Date)
        ? expected.toString()
        : expected;
    const actualVal =
      actual &&
      typeof actual === "object" &&
      typeof actual.toString === "function" &&
      !(actual instanceof Date)
        ? actual.toString()
        : actual;

    if (actualVal !== expectedVal) return false;
  }
  return true;
}

function applyUpdate(doc, update = {}) {
  if (update.$set) Object.assign(doc, update.$set);
  if (update.$inc) {
    for (const [k, delta] of Object.entries(update.$inc)) {
      doc[k] = (doc[k] || 0) + delta;
    }
  }
}

/**
 * Atomic in-memory Mongoose-like model mocks for isolated HTTP & concurrency tests.
 * Single-document `findOneAndUpdate` runs synchronously before yielding,
 * mirroring MongoDB's atomic single-document guarantee.
 */
function createInMemoryStores({ onBeforeRefreshCreate } = {}) {
  const users = [];
  const otpSessions = [];
  const refreshTokens = [];

  const wrapUser = (data) => {
    const doc = {
      ...data,
      _id: { toString: () => data.id },
      async save() {
        const idx = users.findIndex((u) => u.id === data.id);
        if (idx >= 0) users[idx] = this;
        return this;
      },
    };
    return doc;
  };

  const UserModel = {
    async findOne(query) {
      return users.find((u) => matchesFilter(u, query)) || null;
    },
    async findById(id) {
      const idStr = typeof id === "string" ? id : id?.toString?.();
      if (idStr === "not-an-object-id") {
        const err = new Error("Cast to ObjectId failed");
        err.name = "CastError";
        throw err;
      }
      return users.find((u) => u.id === idStr) || null;
    },
    async create(payload) {
      if (users.some((u) => u.email === payload.email)) {
        const err = new Error("Duplicate email");
        err.code = 11000;
        throw err;
      }
      if (payload.mobile && users.some((u) => u.mobile === payload.mobile)) {
        const err = new Error("Duplicate mobile");
        err.code = 11000;
        throw err;
      }
      const id = createObjectId();
      const doc = wrapUser({
        id,
        email: payload.email,
        mobile: payload.mobile || undefined,
        role: payload.role || USER_ROLES.COMMUNITY_MEMBER,
        status: payload.status || USER_STATUSES.ACTIVE,
        emailVerifiedAt: payload.emailVerifiedAt || null,
        mobileVerifiedAt: payload.mobileVerifiedAt || null,
        lastLoginAt: payload.lastLoginAt || null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      users.push(doc);
      return doc;
    },
  };

  const OtpSessionModel = {
    async create(payload) {
      if (
        payload.status === OTP_SESSION_STATUSES.RESERVING &&
        otpSessions.some(
          (s) => s.email === payload.email && s.status === OTP_SESSION_STATUSES.RESERVING
        )
      ) {
        const err = new Error("Duplicate reserving session");
        err.code = 11000;
        throw err;
      }
      const id = payload._id ? payload._id.toString() : createObjectId();
      const doc = {
        ...payload,
        id,
        _id: { toString: () => id },
        createdAt: payload.createdAt || new Date(),
        async save() {
          return this;
        },
      };
      otpSessions.push(doc);
      return doc;
    },
    async deleteOne(query) {
      const idx = otpSessions.findIndex((s) => matchesFilter(s, query));
      if (idx < 0) return { deletedCount: 0 };
      otpSessions.splice(idx, 1);
      return { deletedCount: 1 };
    },
    findOne(query) {
      return {
        sort() {
          const matches = otpSessions
            .filter((s) => matchesFilter(s, query))
            .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
          return Promise.resolve(matches.at(-1) || null);
        },
      };
    },
    async findById(id) {
      const idStr = typeof id === "string" ? id : id?.toString?.();
      return otpSessions.find((s) => s.id === idStr) || null;
    },
    async findOneAndUpdate(query, update) {
      const found = otpSessions.find((s) => matchesFilter(s, query));
      if (!found) return null;
      applyUpdate(found, update);
      return { ...found };
    },
    async updateMany(query, update) {
      let modified = 0;
      for (const session of otpSessions) {
        if (!matchesFilter(session, query)) continue;
        applyUpdate(session, update);
        modified += 1;
      }
      return { modifiedCount: modified };
    },
  };

  const RefreshTokenModel = {
    async create(payload) {
      if (typeof onBeforeRefreshCreate === "function") {
        await onBeforeRefreshCreate(payload);
      }
      const id = payload._id ? payload._id.toString() : createObjectId();
      const doc = {
        ...payload,
        id,
        _id: { toString: () => id },
        createdAt: new Date(),
        async save() {
          return this;
        },
      };
      refreshTokens.push(doc);
      return doc;
    },
    async findOne(query) {
      return refreshTokens.find((t) => matchesFilter(t, query)) || null;
    },
    async findById(id) {
      const idStr = typeof id === "string" ? id : id?.toString?.();
      return refreshTokens.find((t) => t.id === idStr) || null;
    },
    async findOneAndUpdate(query, update) {
      const found = refreshTokens.find((t) => matchesFilter(t, query));
      if (!found) return null;
      applyUpdate(found, update);
      return { ...found };
    },
    async updateMany(query, update) {
      let modified = 0;
      for (const token of refreshTokens) {
        if (!matchesFilter(token, query)) continue;
        applyUpdate(token, update);
        modified += 1;
      }
      return { modifiedCount: modified };
    },
  };

  return { users, otpSessions, refreshTokens, UserModel, OtpSessionModel, RefreshTokenModel };
}

function extractRefreshCookie(res) {
  const cookies = res.headers["set-cookie"] || [];
  const raw = cookies.find((c) => c.startsWith(`${REFRESH_COOKIE_NAME}=`));
  if (!raw) return null;
  const pair = raw.split(";")[0];
  return { raw, pair, value: pair.slice(REFRESH_COOKIE_NAME.length + 1) };
}

describe("OTP Crypto Helpers", () => {
  it("generates CSPRNG 6-digit zero-padded numeric OTPs", () => {
    const samples = Array.from({ length: 50 }, () => generateNumericOtp(6));
    for (const otp of samples) {
      expect(otp).toMatch(/^\d{6}$/);
    }
    expect(new Set(samples).size).toBeGreaterThan(10);
  });

  it("hashes OTPs with HMAC-SHA256 bound to email and purpose and verifies in constant time", () => {
    const secret = "super_secret_otp_test_key_at_least_32_chars";
    const hash = hashOtp({
      email: "user@example.com",
      purpose: "registration",
      code: "042198",
      secret,
    });

    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(hash).not.toContain("042198");
    expect(
      verifyOtpHash({
        email: "user@example.com",
        purpose: "registration",
        code: "042198",
        expectedHash: hash,
        secret,
      })
    ).toBe(true);
    expect(
      verifyOtpHash({
        email: "user@example.com",
        purpose: "login",
        code: "042198",
        expectedHash: hash,
        secret,
      })
    ).toBe(false);
    expect(
      verifyOtpHash({
        email: "other@example.com",
        purpose: "registration",
        code: "042198",
        expectedHash: hash,
        secret,
      })
    ).toBe(false);
    expect(
      verifyOtpHash({
        email: "user@example.com",
        purpose: "registration",
        code: "999999",
        expectedHash: hash,
        secret,
      })
    ).toBe(false);
  });
});

describe("Email OTP Auth API (/api/v1/auth)", () => {
  const TEST_OTP = "482910";
  const env = validateEnv({
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    API_PREFIX: "/api/v1",
    JWT_ACCESS_SECRET: "test_access_secret_at_least_32_characters_long",
    JWT_REFRESH_SECRET: "test_refresh_secret_at_least_32_characters_long",
    JWT_ACCESS_EXPIRES_IN: "15m",
    JWT_REFRESH_EXPIRES_IN: "30d",
    JWT_ISSUER: "mconnect-api",
    JWT_AUDIENCE: "mconnect-client",
    COOKIE_SECURE: "false",
    COOKIE_SAME_SITE: "lax",
    OTP_SESSION_TTL_SECONDS: "300",
    OTP_MAX_ATTEMPTS: "3",
    OTP_RESEND_COOLDOWN_SECONDS: "60",
    OTP_RATE_LIMIT_MAX_IP: "100",
    OTP_RATE_LIMIT_MAX_EMAIL: "100",
    RATE_LIMIT_MAX: "300",
    SWAGGER_ENABLED: "false",
  });

  let stores;
  let emailService;
  let otpGenerator;
  let app;

  beforeEach(() => {
    stores = createInMemoryStores();
    emailService = {
      isConfigured: () => true,
      sendEmail: vi.fn().mockResolvedValue({ sent: true, messageId: "<smtp-msg-01@gmail.com>" }),
    };
    otpGenerator = vi.fn(() => TEST_OTP);

    app = createApp(env, {
      emailService,
      otpGenerator,
      UserModel: stores.UserModel,
      OtpSessionModel: stores.OtpSessionModel,
      RefreshTokenModel: stores.RefreshTokenModel,
    });
  });

  it("rejects invalid email addresses, invalid purposes, and non-6-digit OTPs", async () => {
    const badEmail = await request(app)
      .post("/api/v1/auth/send-otp")
      .send({ email: "not-an-email", purpose: "login" });
    expect(badEmail.status).toBe(400);
    expect(badEmail.body.code).toBe("VALIDATION_ERROR");

    const badPurpose = await request(app)
      .post("/api/v1/auth/send-otp")
      .send({ email: "user@example.com", purpose: "admin_bypass" });
    expect(badPurpose.status).toBe(400);
    expect(badPurpose.body.code).toBe("VALIDATION_ERROR");

    const badCode = await request(app)
      .post("/api/v1/auth/verify-otp")
      .send({ email: "user@example.com", code: "1234", purpose: "login" });
    expect(badCode.status).toBe(400);
    expect(badCode.body.code).toBe("VALIDATION_ERROR");
    expect(emailService.sendEmail).not.toHaveBeenCalled();
  });

  it("sends 6-digit Email OTP via SMTP and stores ONLY its hash (never plaintext)", async () => {
    const res = await request(app)
      .post("/api/v1/auth/send-otp")
      .send({ email: "  User@Example.COM ", purpose: "registration" });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toEqual({
      purpose: "registration",
      expiresInSeconds: 300,
      resendCooldownSeconds: 60,
    });

    expect(emailService.sendEmail).toHaveBeenCalledTimes(1);
    const emailArg = emailService.sendEmail.mock.calls[0][0];
    expect(emailArg.to).toBe("user@example.com");
    expect(emailArg.text).toContain(TEST_OTP);
    expect(emailArg.html).toContain(TEST_OTP);

    // Ensure response & DB never expose plaintext OTP or provider messageId
    expect(JSON.stringify(res.body)).not.toContain(TEST_OTP);
    expect(JSON.stringify(res.body)).not.toContain("smtp-msg-01");
    expect(stores.otpSessions).toHaveLength(1);
    expect(stores.otpSessions[0].email).toBe("user@example.com");
    expect(stores.otpSessions[0].provider).toBe("smtp");
    expect(stores.otpSessions[0].otpHash).toMatch(/^[a-f0-9]{64}$/);
    expect(stores.otpSessions[0].otpHash).not.toBe(TEST_OTP);
    expect(stores.otpSessions[0].code).toBeUndefined();
    expect(stores.otpSessions[0].otp).toBeUndefined();
  });

  it("enforces resend cooldown across purposes and supersedes old session once cooldown passes", async () => {
    const first = await request(app)
      .post("/api/v1/auth/send-otp")
      .send({ email: "cool@example.com", purpose: "registration" });
    expect(first.status).toBe(200);

    // Immediate resend (even with different purpose) must be blocked by cooldown
    const tooSoon = await request(app)
      .post("/api/v1/auth/send-otp")
      .send({ email: "cool@example.com", purpose: "login" });
    expect(tooSoon.status).toBe(429);
    expect(tooSoon.body.code).toBe("OTP_RESEND_COOLDOWN");
    expect(tooSoon.body.details.retryAfterSeconds).toBeGreaterThan(0);
    expect(emailService.sendEmail).toHaveBeenCalledTimes(1);

    // Move first session past cooldown window -> resend succeeds and supersedes old session
    stores.otpSessions[0].createdAt = new Date(Date.now() - 61 * 1000);
    const afterCooldown = await request(app)
      .post("/api/v1/auth/send-otp")
      .send({ email: "cool@example.com", purpose: "registration" });
    expect(afterCooldown.status).toBe(200);
    expect(stores.otpSessions[0].status).toBe(OTP_SESSION_STATUSES.EXPIRED);
    expect(stores.otpSessions[1].status).toBe(OTP_SESSION_STATUSES.PENDING);
  });

  it("handles SMTP delivery failure safely without leaking OTP or breaking previous session", async () => {
    await request(app)
      .post("/api/v1/auth/send-otp")
      .send({ email: "fail@example.com", purpose: "registration" });
    stores.otpSessions[0].createdAt = new Date(Date.now() - 61 * 1000);

    emailService.sendEmail.mockRejectedValueOnce(
      new AppError("Unable to send email notification right now", 502, {
        code: "EMAIL_PROVIDER_ERROR",
      })
    );

    const failed = await request(app)
      .post("/api/v1/auth/send-otp")
      .send({ email: "fail@example.com", purpose: "registration" });

    expect(failed.status).toBe(502);
    expect(failed.body.code).toBe("EMAIL_PROVIDER_ERROR");
    expect(JSON.stringify(failed.body)).not.toContain(TEST_OTP);
    // Original pending session remains untouched
    expect(stores.otpSessions).toHaveLength(1);
    expect(stores.otpSessions[0].status).toBe(OTP_SESSION_STATUSES.PENDING);
  });

  it("enforces email rate limits on /send-otp", async () => {
    const strictEnv = validateEnv({
      NODE_ENV: "test",
      LOG_LEVEL: "silent",
      API_PREFIX: "/api/v1",
      JWT_ACCESS_SECRET: "test_access_secret_at_least_32_characters_long",
      JWT_REFRESH_SECRET: "test_refresh_secret_at_least_32_characters_long",
      OTP_RESEND_COOLDOWN_SECONDS: "10",
      OTP_RATE_LIMIT_MAX_IP: "50",
      OTP_RATE_LIMIT_MAX_EMAIL: "2",
      RATE_LIMIT_MAX: "200",
      SWAGGER_ENABLED: "false",
    });
    const strictApp = createApp(strictEnv, {
      emailService,
      otpGenerator,
      UserModel: stores.UserModel,
      OtpSessionModel: stores.OtpSessionModel,
      RefreshTokenModel: stores.RefreshTokenModel,
    });

    await request(strictApp)
      .post("/api/v1/auth/send-otp")
      .send({ email: "limit@example.com", purpose: "login" });
    stores.otpSessions[0].createdAt = new Date(Date.now() - 15 * 1000);
    await request(strictApp)
      .post("/api/v1/auth/send-otp")
      .send({ email: "limit@example.com", purpose: "login" });

    const blocked = await request(strictApp)
      .post("/api/v1/auth/send-otp")
      .send({ email: "limit@example.com", purpose: "login" });
    expect(blocked.status).toBe(429);
    expect(blocked.body.code).toBe("OTP_RATE_LIMITED");
  });

  it("rejects wrong OTP, enforces max verification attempts, and marks session failed", async () => {
    await request(app)
      .post("/api/v1/auth/send-otp")
      .send({ email: "attempts@example.com", purpose: "registration" });

    const wrong1 = await request(app)
      .post("/api/v1/auth/verify-otp")
      .send({ email: "attempts@example.com", code: "111111", purpose: "registration" });
    expect(wrong1.status).toBe(400);
    expect(wrong1.body.code).toBe("INVALID_OTP");
    expect(stores.otpSessions[0].attempts).toBe(1);

    const wrong2 = await request(app)
      .post("/api/v1/auth/verify-otp")
      .send({ email: "attempts@example.com", code: "222222", purpose: "registration" });
    expect(wrong2.status).toBe(400);
    expect(wrong2.body.code).toBe("INVALID_OTP");

    // 3rd wrong attempt hits OTP_MAX_ATTEMPTS=3
    const wrong3 = await request(app)
      .post("/api/v1/auth/verify-otp")
      .send({ email: "attempts@example.com", code: "333333", purpose: "registration" });
    expect(wrong3.status).toBe(429);
    expect(wrong3.body.code).toBe("OTP_MAX_ATTEMPTS_EXCEEDED");
    expect(stores.otpSessions[0].status).toBe(OTP_SESSION_STATUSES.FAILED);
    expect(stores.users).toHaveLength(0);

    // Even the correct OTP fails after session is locked
    const afterLock = await request(app)
      .post("/api/v1/auth/verify-otp")
      .send({ email: "attempts@example.com", code: TEST_OTP, purpose: "registration" });
    expect(afterLock.status).toBe(400);
    expect(afterLock.body.code).toBe("OTP_SESSION_NOT_FOUND");
  });

  it("rejects cross-purpose replay and expired OTP sessions", async () => {
    await request(app)
      .post("/api/v1/auth/send-otp")
      .send({ email: "exp@example.com", purpose: "registration" });

    const crossPurpose = await request(app)
      .post("/api/v1/auth/verify-otp")
      .send({ email: "exp@example.com", code: TEST_OTP, purpose: "login" });
    expect(crossPurpose.status).toBe(400);
    expect(crossPurpose.body.code).toBe("OTP_SESSION_NOT_FOUND");

    stores.otpSessions[0].expiresAt = new Date(Date.now() - 1000);
    const expired = await request(app)
      .post("/api/v1/auth/verify-otp")
      .send({ email: "exp@example.com", code: TEST_OTP, purpose: "registration" });
    expect(expired.status).toBe(400);
    expect(expired.body.code).toBe("OTP_EXPIRED");
    expect(stores.otpSessions[0].status).toBe(OTP_SESSION_STATUSES.EXPIRED);
  });

  it("prevents sequential and concurrent OTP replay against the same session", async () => {
    await request(app)
      .post("/api/v1/auth/send-otp")
      .send({ email: "replay@example.com", purpose: "registration" });

    const [r1, r2] = await Promise.all([
      request(app)
        .post("/api/v1/auth/verify-otp")
        .send({ email: "replay@example.com", code: TEST_OTP, purpose: "registration" }),
      request(app)
        .post("/api/v1/auth/verify-otp")
        .send({ email: "replay@example.com", code: TEST_OTP, purpose: "registration" }),
    ]);

    expect([r1.status, r2.status].sort()).toEqual([200, 400]);
    expect(stores.users).toHaveLength(1);

    // Sequential replay after approval must fail
    const replay = await request(app)
      .post("/api/v1/auth/verify-otp")
      .send({ email: "replay@example.com", code: TEST_OTP, purpose: "registration" });
    expect(replay.status).toBe(400);
    expect(replay.body.code).toBe("OTP_SESSION_NOT_FOUND");
  });

  it("registers user with verified email, stores optional mobile as UNVERIFIED, ignores client role, and hides secrets", async () => {
    await request(app)
      .post("/api/v1/auth/send-otp")
      .send({ email: "member@example.com", purpose: "registration" });

    const res = await request(app)
      .post("/api/v1/auth/verify-otp")
      .send({
        email: "member@example.com",
        code: TEST_OTP,
        purpose: "registration",
        mobile: "98260 99881",
        role: "directory_admin",
        status: "active",
        mobileVerifiedAt: "2026-01-01T00:00:00.000Z",
      });

    expect(res.status).toBe(200);
    expect(res.body.data.isNewUser).toBe(true);
    expect(res.body.data.user.email).toBe("member@example.com");
    expect(res.body.data.user.emailVerifiedAt).toBeTruthy();
    expect(res.body.data.user.mobile).toBe("+919826099881");
    expect(res.body.data.user.mobileVerifiedAt).toBeNull();
    expect(res.body.data.user.role).toBe(USER_ROLES.COMMUNITY_MEMBER);
    expect(res.body.data.refreshToken).toBeUndefined();

    const cookie = extractRefreshCookie(res);
    expect(cookie).not.toBeNull();
    expect(cookie.raw).toMatch(/HttpOnly/i);
    expect(cookie.raw).toMatch(/SameSite=Lax/i);
    expect(cookie.raw).toMatch(/Path=\/api\/v1\/auth/i);
    expect(JSON.stringify(res.body)).not.toContain(cookie.value);
    expect(JSON.stringify(res.body)).not.toContain(TEST_OTP);
    expect(stores.refreshTokens[0].tokenHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("login authenticates existing user without creating duplicates", async () => {
    await stores.UserModel.create({
      email: "existing@example.com",
      role: USER_ROLES.COMMUNITY_MEMBER,
      status: USER_STATUSES.ACTIVE,
    });

    await request(app)
      .post("/api/v1/auth/send-otp")
      .send({ email: "existing@example.com", purpose: "login" });

    const res = await request(app)
      .post("/api/v1/auth/verify-otp")
      .send({ email: "existing@example.com", code: TEST_OTP, purpose: "login" });

    expect(res.status).toBe(200);
    expect(res.body.data.isNewUser).toBe(false);
    expect(stores.users).toHaveLength(1);
    expect(stores.users[0].emailVerifiedAt).toBeInstanceOf(Date);
    expect(stores.users[0].mobileVerifiedAt).toBeNull();
    expect(stores.users[0].lastLoginAt).toBeInstanceOf(Date);
  });

  it("blocks blocked users from login, /me, and /refresh (revokes family & clears cookie)", async () => {
    const user = await stores.UserModel.create({
      email: "blocked@example.com",
      role: USER_ROLES.COMMUNITY_MEMBER,
      status: USER_STATUSES.ACTIVE,
    });

    await request(app)
      .post("/api/v1/auth/send-otp")
      .send({ email: "blocked@example.com", purpose: "login" });
    const loginOk = await request(app)
      .post("/api/v1/auth/verify-otp")
      .send({ email: "blocked@example.com", code: TEST_OTP, purpose: "login" });
    const cookie = extractRefreshCookie(loginOk);

    user.status = USER_STATUSES.BLOCKED;

    const refreshRes = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", [cookie.pair]);
    expect(refreshRes.status).toBe(403);
    expect(refreshRes.body.code).toBe("ACCOUNT_BLOCKED");
    expect(extractRefreshCookie(refreshRes)?.value).toBe("");
    expect(stores.refreshTokens.every((t) => t.revokedAt instanceof Date)).toBe(true);

    stores.otpSessions[0].createdAt = new Date(Date.now() - 61 * 1000);
    await request(app)
      .post("/api/v1/auth/send-otp")
      .send({ email: "blocked@example.com", purpose: "login" });
    const blockedLogin = await request(app)
      .post("/api/v1/auth/verify-otp")
      .send({ email: "blocked@example.com", code: TEST_OTP, purpose: "login" });
    expect(blockedLogin.status).toBe(403);
    expect(blockedLogin.body.code).toBe("ACCOUNT_BLOCKED");

    const token = jwt.sign(
      { sub: user.id, role: user.role, typ: "access" },
      env.jwt.accessSecret,
      { algorithm: "HS256", issuer: env.jwt.issuer, audience: env.jwt.audience, expiresIn: "15m" }
    );
    const meRes = await request(app)
      .get("/api/v1/auth/me")
      .set("Authorization", `Bearer ${token}`);
    expect(meRes.status).toBe(403);
    expect(meRes.body.code).toBe("ACCOUNT_BLOCKED");
  });

  it("rejects missing/invalid/wrong-iss/wrong-aud/no-exp/cast-error JWTs and returns safe /me profile", async () => {
    expect((await request(app).get("/api/v1/auth/me")).status).toBe(401);

    const wrongIssuer = jwt.sign(
      { sub: "123", role: "community_member", typ: "access" },
      env.jwt.accessSecret,
      { algorithm: "HS256", issuer: "bad-iss", audience: env.jwt.audience, expiresIn: "15m" }
    );
    expect(
      (await request(app).get("/api/v1/auth/me").set("Authorization", `Bearer ${wrongIssuer}`))
        .status
    ).toBe(401);

    const noExp = jwt.sign(
      { sub: "123", role: "community_member", typ: "access" },
      env.jwt.accessSecret,
      { algorithm: "HS256", issuer: env.jwt.issuer, audience: env.jwt.audience }
    );
    expect(
      (await request(app).get("/api/v1/auth/me").set("Authorization", `Bearer ${noExp}`)).status
    ).toBe(401);

    const castToken = jwt.sign(
      { sub: "not-an-object-id", role: "community_member", typ: "access" },
      env.jwt.accessSecret,
      { algorithm: "HS256", issuer: env.jwt.issuer, audience: env.jwt.audience, expiresIn: "15m" }
    );
    const castRes = await request(app)
      .get("/api/v1/auth/me")
      .set("Authorization", `Bearer ${castToken}`);
    expect(castRes.status).toBe(401);
    expect(castRes.body.code).toBe("INVALID_ACCESS_TOKEN");

    await request(app)
      .post("/api/v1/auth/send-otp")
      .send({ email: "me@example.com", purpose: "registration" });
    const reg = await request(app)
      .post("/api/v1/auth/verify-otp")
      .send({ email: "me@example.com", code: TEST_OTP, purpose: "registration" });

    const me = await request(app)
      .get("/api/v1/auth/me")
      .set("Authorization", `Bearer ${reg.body.data.accessToken}`);
    expect(me.status).toBe(200);
    expect(Object.keys(me.body.data.user).sort()).toEqual([
      "email",
      "emailVerifiedAt",
      "id",
      "mobile",
      "mobileVerifiedAt",
      "role",
      "status",
    ]);
  });

  it("rotates refresh tokens sequentially and revokes entire family on reuse detection", async () => {
    await request(app)
      .post("/api/v1/auth/send-otp")
      .send({ email: "rot@example.com", purpose: "registration" });
    const reg = await request(app)
      .post("/api/v1/auth/verify-otp")
      .send({ email: "rot@example.com", code: TEST_OTP, purpose: "registration" });

    const cookie1 = extractRefreshCookie(reg);
    const refresh1 = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", [cookie1.pair]);
    expect(refresh1.status).toBe(200);
    const cookie2 = extractRefreshCookie(refresh1);
    expect(cookie2.value).not.toBe(cookie1.value);

    const reuse = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", [cookie1.pair]);
    expect(reuse.status).toBe(401);
    expect(reuse.body.code).toBe("REFRESH_TOKEN_REUSED");
    expect(extractRefreshCookie(reuse)?.value).toBe("");

    const afterRevoke = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", [cookie2.pair]);
    expect(afterRevoke.status).toBe(401);
    expect(afterRevoke.body.code).toBe("REFRESH_TOKEN_REUSED");
  });

  it("concurrent refresh requests revoke the entire compromised token family", async () => {
    let delayedOnce = false;
    const raceStores = createInMemoryStores({
      async onBeforeRefreshCreate(payload) {
        if (payload._id && !delayedOnce) {
          delayedOnce = true;
          await new Promise((resolve) => setTimeout(resolve, 40));
        }
      },
    });
    const raceApp = createApp(env, {
      emailService,
      otpGenerator,
      UserModel: raceStores.UserModel,
      OtpSessionModel: raceStores.OtpSessionModel,
      RefreshTokenModel: raceStores.RefreshTokenModel,
    });

    await request(raceApp)
      .post("/api/v1/auth/send-otp")
      .send({ email: "race@example.com", purpose: "registration" });
    const reg = await request(raceApp)
      .post("/api/v1/auth/verify-otp")
      .send({ email: "race@example.com", code: TEST_OTP, purpose: "registration" });
    const sharedCookie = extractRefreshCookie(reg);

    const [r1, r2] = await Promise.all([
      request(raceApp).post("/api/v1/auth/refresh").set("Cookie", [sharedCookie.pair]),
      request(raceApp).post("/api/v1/auth/refresh").set("Cookie", [sharedCookie.pair]),
    ]);

    expect(r1.status).toBe(401);
    expect(r2.status).toBe(401);
    expect(r1.body.code).toBe("REFRESH_TOKEN_REUSED");
    expect(r2.body.code).toBe("REFRESH_TOKEN_REUSED");
    expect(raceStores.refreshTokens).toHaveLength(2);
    expect(
      raceStores.refreshTokens.map((t) => ({
        hasRevokedAt: Boolean(t.revokedAt),
        revokedReason: t.revokedReason,
      }))
    ).toEqual([
      { hasRevokedAt: true, revokedReason: "reuse_detected" },
      { hasRevokedAt: true, revokedReason: "reuse_detected" },
    ]);
  });

  it("preserves revokedReason='account_blocked' and returns 403 ACCOUNT_BLOCKED on refresh (M1)", async () => {
    const user = await stores.UserModel.create({
      email: "preblocked@example.com",
      role: USER_ROLES.COMMUNITY_MEMBER,
      status: USER_STATUSES.ACTIVE,
    });

    await request(app)
      .post("/api/v1/auth/send-otp")
      .send({ email: "preblocked@example.com", purpose: "login" });
    const loginOk = await request(app)
      .post("/api/v1/auth/verify-otp")
      .send({ email: "preblocked@example.com", code: TEST_OTP, purpose: "login" });
    const cookie1 = extractRefreshCookie(loginOk);

    // Rotate once so there is a rotated sibling token in the same family
    const rotated = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", [cookie1.pair]);
    expect(rotated.status).toBe(200);
    const cookie2 = extractRefreshCookie(rotated);

    // Simulate admin blocking account: marks active token as account_blocked
    user.status = USER_STATUSES.BLOCKED;
    stores.refreshTokens[1].revokedAt = new Date();
    stores.refreshTokens[1].revokedReason = "account_blocked";

    // Blocked user retrying their revoked active token -> 403 ACCOUNT_BLOCKED, reason preserved
    const blockedRefresh = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", [cookie2.pair]);
    expect(blockedRefresh.status).toBe(403);
    expect(blockedRefresh.body.code).toBe("ACCOUNT_BLOCKED");
    expect(extractRefreshCookie(blockedRefresh)?.value).toBe("");
    expect(stores.refreshTokens[1].revokedReason).toBe("account_blocked");
    expect(stores.refreshTokens[1].reuseDetectedAt).toBeNull();

    // Even if the older rotated sibling is replayed (triggers reuse_detected on family),
    // the token revoked due to account_blocked must NOT be overwritten
    const oldReplay = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", [cookie1.pair]);
    expect(oldReplay.status).toBe(401);
    expect(oldReplay.body.code).toBe("REFRESH_TOKEN_REUSED");
    expect(stores.refreshTokens[0].revokedReason).toBe("reuse_detected");
    expect(stores.refreshTokens[1].revokedReason).toBe("account_blocked");
    expect(stores.refreshTokens[1].reuseDetectedAt).toBeNull();
  });

  it("logout revokes refresh token and clears cookie", async () => {
    await request(app)
      .post("/api/v1/auth/send-otp")
      .send({ email: "logout@example.com", purpose: "registration" });
    const reg = await request(app)
      .post("/api/v1/auth/verify-otp")
      .send({ email: "logout@example.com", code: TEST_OTP, purpose: "registration" });
    const cookie = extractRefreshCookie(reg);

    const logoutRes = await request(app)
      .post("/api/v1/auth/logout")
      .set("Cookie", [cookie.pair]);
    expect(logoutRes.status).toBe(200);
    expect(stores.refreshTokens[0].revokedReason).toBe("logout");
    expect(extractRefreshCookie(logoutRes)?.value).toBe("");
  });

  it("authorizeRoles enforces RBAC strictly", () => {
    const adminGuard = authorizeRoles(USER_ROLES.DIRECTORY_ADMIN);
    const nextDenied = vi.fn();
    adminGuard({ user: { role: USER_ROLES.COMMUNITY_MEMBER } }, {}, nextDenied);
    expect(nextDenied.mock.calls[0][0]).toMatchObject({ statusCode: 403, code: "FORBIDDEN" });

    const nextAllowed = vi.fn();
    adminGuard({ user: { role: USER_ROLES.DIRECTORY_ADMIN } }, {}, nextAllowed);
    expect(nextAllowed).toHaveBeenCalledWith();
  });
});
