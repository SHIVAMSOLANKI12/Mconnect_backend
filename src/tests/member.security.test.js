import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../app.js";
import { validateEnv } from "../config/env.js";
import { USER_ROLES, USER_STATUSES } from "../constants/domain.js";
import { Member } from "../models/Member.js";
import { formatPublicMemberProfile } from "../services/member.service.js";

function createObjectId() {
  return crypto.randomBytes(12).toString("hex");
}

function createIsolatedStores() {
  const users = [];
  const members = [];

  const UserModel = {
    addUser(overrides = {}) {
      const id = createObjectId();
      const user = {
        id,
        _id: { toString: () => id },
        email: overrides.email || `${id}@example.com`,
        role: overrides.role || USER_ROLES.COMMUNITY_MEMBER,
        status: overrides.status || USER_STATUSES.ACTIVE,
        emailVerifiedAt:
          overrides.emailVerifiedAt === undefined ? new Date() : overrides.emailVerifiedAt,
        mobileVerifiedAt:
          overrides.mobileVerifiedAt === undefined ? null : overrides.mobileVerifiedAt,
      };
      users.push(user);
      return user;
    },
    async findById(id) {
      const idStr = typeof id === "string" ? id : id?.toString?.();
      return users.find((u) => u.id === idStr) || null;
    },
  };

  const withSelect = (doc) => ({
    select: async () => doc,
    then(resolve, reject) {
      return Promise.resolve(doc).then(resolve, reject);
    },
  });

  const MemberModel = {
    findOne(query) {
      const found = members.find((m) => m.userId === query.userId) || null;
      return withSelect(
        found
          ? { ...found, business: { ...found.business }, visibility: { ...found.visibility } }
          : null
      );
    },
    async create(input) {
      const isBatch = Array.isArray(input);
      const payload = isBatch ? input[0] : input;
      const id = createObjectId();
      const now = new Date();
      const doc = {
        id,
        _id: { toString: () => id },
        userId: payload.userId,
        fullName: payload.fullName,
        gotra: payload.gotra,
        kshetra: payload.kshetra,
        ...(payload.memberCode ? { memberCode: payload.memberCode } : {}),
        ...(payload.abmmId ? { abmmId: payload.abmmId } : {}),
        ...(payload.location ? { location: payload.location } : {}),
        ...(payload.mobile ? { mobile: payload.mobile } : {}),
        homeAddress: payload.homeAddress ?? "",
        homeMapUrl: payload.homeMapUrl ?? "",
        profilePhoto: payload.profilePhoto ?? "",
        cardTheme: payload.cardTheme ?? "royal-gold-navy",
        business: {
          name: "",
          designation: "",
          category: "",
          address: "",
          mapUrl: "",
          website: "",
          products: [],
          ...(payload.business || {}),
        },
        visibility: {
          showMobile: false,
          showHomeAddress: false,
          showBusinessInfo: true,
          showProfilePhoto: true,
          ...(payload.visibility || {}),
        },
        createdAt: now,
        updatedAt: now,
      };
      members.push(doc);
      return isBatch ? [doc] : doc;
    },
    findOneAndUpdate(query, updateOps) {
      const found = members.find((m) => m.userId === query.userId);
      if (!found) return withSelect(null);
      if (updateOps.$set) {
        for (const [key, val] of Object.entries(updateOps.$set)) {
          if (key.includes(".")) {
            const [parent, child] = key.split(".");
            found[parent] = { ...(found[parent] || {}), [child]: val };
          } else {
            found[key] = val;
          }
        }
      }
      if (updateOps.$unset) {
        for (const key of Object.keys(updateOps.$unset)) delete found[key];
      }
      found.updatedAt = new Date();
      return withSelect({
        ...found,
        business: { ...found.business },
        visibility: { ...found.visibility },
      });
    },
    async aggregate() {
      const activeIds = new Set(
        users
          .filter((u) => u.status === USER_STATUSES.ACTIVE && u.emailVerifiedAt)
          .map((u) => u.id)
      );
      const visible = members.filter((m) => activeIds.has(m.userId));
      return [{ data: visible, total: visible.length ? [{ count: visible.length }] : [] }];
    },
  };

  return { users, members, UserModel, MemberModel };
}

describe("Phase 3.3 – Member Privacy & Security Hardening", () => {
  const baseEnv = {
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    API_PREFIX: "/api/v1",
    JWT_ACCESS_SECRET: "test_access_secret_at_least_32_characters_long",
    JWT_REFRESH_SECRET: "test_refresh_secret_at_least_32_characters_long",
    JWT_ISSUER: "mconnect-api",
    JWT_AUDIENCE: "mconnect-client",
    RATE_LIMIT_MAX: "300",
    DIRECTORY_RATE_LIMIT_MAX: "100",
    PROFILE_WRITE_RATE_LIMIT_MAX: "100",
    SWAGGER_ENABLED: "false",
  };

  let stores;
  let app;

  function signToken(user) {
    return jwt.sign(
      { sub: user.id, role: user.role, typ: "access" },
      baseEnv.JWT_ACCESS_SECRET,
      { algorithm: "HS256", issuer: baseEnv.JWT_ISSUER, audience: baseEnv.JWT_AUDIENCE, expiresIn: "15m" }
    );
  }

  beforeEach(() => {
    stores = createIsolatedStores();
    const counters = new Map();
    const CounterModel = {
      async findOneAndUpdate(filter, update, opts = {}) {
        let doc = counters.get(filter._id);
        if (!doc && opts.upsert) {
          doc = { _id: filter._id, seq: 0 };
          counters.set(filter._id, doc);
        }
        if (doc && update.$inc?.seq) doc.seq += update.$inc.seq;
        return doc ? { ...doc } : null;
      },
    };
    app = createApp(validateEnv(baseEnv), {
      UserModel: stores.UserModel,
      MemberModel: stores.MemberModel,
      CounterModel,
      runInTransaction: async (work) => work({}),
    });
  });

  it("blocks unauthenticated, unverified-email, and blocked-user access on protected routes", async () => {
    const unverified = stores.UserModel.addUser({ emailVerifiedAt: null });
    const blocked = stores.UserModel.addUser({ status: USER_STATUSES.BLOCKED });

    expect((await request(app).get("/api/v1/members/me")).status).toBe(401);
    expect(
      (
        await request(app)
          .patch("/api/v1/members/profile")
          .set("Authorization", `Bearer ${signToken(unverified)}`)
          .send({ fullName: "Nope" })
      ).body.code
    ).toBe("EMAIL_VERIFICATION_REQUIRED");
    expect(
      (
        await request(app)
          .get("/api/v1/members/me")
          .set("Authorization", `Bearer ${signToken(blocked)}`)
      ).body.code
    ).toBe("ACCOUNT_BLOCKED");
  });

  it("prevents cross-user profile modification and ignores forged ?userId query params", async () => {
    const userA = stores.UserModel.addUser();
    const userB = stores.UserModel.addUser();

    await request(app)
      .post("/api/v1/members/profile")
      .set("Authorization", `Bearer ${signToken(userA)}`)
      .send({ fullName: "Alice Maheshwari", gotra: "Laddha", kshetra: "Annapurna" });

    await request(app)
      .post("/api/v1/members/profile")
      .set("Authorization", `Bearer ${signToken(userB)}`)
      .send({ fullName: "Bob Maheshwari", gotra: "Kabra", kshetra: "Balaji" });

    // Attempt to overwrite userA using forged query param as userB
    const crossPatch = await request(app)
      .patch(`/api/v1/members/profile?userId=${userA.id}`)
      .set("Authorization", `Bearer ${signToken(userB)}`)
      .send({ fullName: "Bob Updated" });

    expect(crossPatch.status).toBe(200);
    expect(crossPatch.body.data.profile.fullName).toBe("Bob Updated");

    // Verify Alice's profile was completely untouched
    const aliceMe = await request(app)
      .get(`/api/v1/members/me?userId=${userB.id}`)
      .set("Authorization", `Bearer ${signToken(userA)}`);
    expect(aliceMe.body.data.profile.fullName).toBe("Alice Maheshwari");
  });

  it("rejects forged userId and all mass-assignment / internal fields on POST and PATCH", async () => {
    const user = stores.UserModel.addUser();
    const token = signToken(user);

    const forbiddenPayloads = [
      { userId: createObjectId() },
      { status: "active" },
      { role: "directory_admin" },
      { email: "attacker@example.com" },
      { emailVerifiedAt: "2026-01-01T00:00:00.000Z" },
      { mobileVerifiedAt: "2026-01-01T00:00:00.000Z" },
      { createdAt: "2020-01-01T00:00:00.000Z" },
      { updatedAt: "2020-01-01T00:00:00.000Z" },
      { _id: createObjectId() },
      { id: createObjectId() },
      { password: "hacked" },
      { otpHash: "deadbeef" },
      { tokenHash: "deadbeef" },
      { approvalStatus: "approved" },
      { approvalReviewedAt: "2026-01-01T00:00:00.000Z" },
      { approvalReviewedBy: createObjectId() },
      { rejectionReason: "self-cleared" },
      { resubmittedAt: "2026-01-01T00:00:00.000Z" },
    ];

    for (const payload of forbiddenPayloads) {
      const postAttempt = await request(app)
        .post("/api/v1/members/profile")
        .set("Authorization", `Bearer ${token}`)
        .send({ fullName: "Valid Name", gotra: "Somani", kshetra: "Hiway", ...payload });
      expect(postAttempt.status).toBe(400);
      expect(postAttempt.body.code).toBe("VALIDATION_ERROR");
    }

    await request(app)
      .post("/api/v1/members/profile")
      .set("Authorization", `Bearer ${token}`)
      .send({ fullName: "Legit Name", gotra: "Somani", kshetra: "Hiway" });

    for (const payload of forbiddenPayloads) {
      const patchAttempt = await request(app)
        .patch("/api/v1/members/profile")
        .set("Authorization", `Bearer ${token}`)
        .send(payload);
      expect(patchAttempt.status).toBe(400);
      expect(patchAttempt.body.code).toBe("VALIDATION_ERROR");
    }
  });

  it("rejects unauthorized visibility changes (showHomeAddress: true and unknown flags)", async () => {
    const user = stores.UserModel.addUser();
    const token = signToken(user);

    const badVisibility = await request(app)
      .post("/api/v1/members/profile")
      .set("Authorization", `Bearer ${token}`)
      .send({
        fullName: "Privacy User",
        gotra: "Kabra",
        kshetra: "Madhya",
        visibility: { showHomeAddress: true },
      });
    expect(badVisibility.status).toBe(400);
    expect(badVisibility.body.code).toBe("VALIDATION_ERROR");

    const unknownVisibility = await request(app)
      .post("/api/v1/members/profile")
      .set("Authorization", `Bearer ${token}`)
      .send({
        fullName: "Privacy User",
        gotra: "Kabra",
        kshetra: "Madhya",
        visibility: { showEmail: true },
      });
    expect(unknownVisibility.status).toBe(400);
    expect(unknownVisibility.body.code).toBe("VALIDATION_ERROR");
  });

  it("blocks MongoDB operator injection ($..., dot-keys) and prototype pollution keys", async () => {
    const user = stores.UserModel.addUser();
    const token = signToken(user);

    // Operator in query string
    const queryOp = await request(app).get("/api/v1/members?search[$ne]=a");
    expect(queryOp.status).toBe(400);
    expect(queryOp.body.code).toBe("INVALID_INPUT_KEY");

    // Operator in body
    const bodyOp = await request(app)
      .post("/api/v1/members/profile")
      .set("Authorization", `Bearer ${token}`)
      .send({ fullName: { $ne: "" }, gotra: "Kabra", kshetra: "Dakshin" });
    expect(bodyOp.status).toBe(400);
    expect(bodyOp.body.code).toBe("INVALID_INPUT_KEY");

    // Dot-path key in body
    const dotKey = await request(app)
      .patch("/api/v1/members/profile")
      .set("Authorization", `Bearer ${token}`)
      .send({ "business.name": "Injected" });
    expect(dotKey.status).toBe(400);
    expect(dotKey.body.code).toBe("INVALID_INPUT_KEY");

    // Raw JSON prototype pollution key
    const protoKey = await request(app)
      .post("/api/v1/members/profile")
      .set("Authorization", `Bearer ${token}`)
      .set("Content-Type", "application/json")
      .send('{"__proto__":{"polluted":true},"fullName":"Proto Test","gotra":"Kabra","kshetra":"Dakshin"}');
    expect(protoKey.status).toBe(400);
    expect(protoKey.body.code).toBe("INVALID_INPUT_KEY");
    expect({}.polluted).toBeUndefined();
  });

  it("rejects invalid nested business data, embedded-credential URLs, and deduplicates products", async () => {
    const user = stores.UserModel.addUser();
    const token = signToken(user);

    // Unknown nested business field
    expect(
      (
        await request(app)
          .post("/api/v1/members/profile")
          .set("Authorization", `Bearer ${token}`)
          .send({
            fullName: "Biz Test",
            gotra: "Biyani",
            kshetra: "Poorvi",
            business: { name: "Firm", verified: true },
          })
      ).status
    ).toBe(400);

    // Embedded credentials in URL
    expect(
      (
        await request(app)
          .post("/api/v1/members/profile")
          .set("Authorization", `Bearer ${token}`)
          .send({
            fullName: "Biz Test",
            gotra: "Biyani",
            kshetra: "Poorvi",
            business: { website: "https://user:pass@evil.example.com" },
          })
      ).status
    ).toBe(400);

    // Products > 30 items rejected
    expect(
      (
        await request(app)
          .post("/api/v1/members/profile")
          .set("Authorization", `Bearer ${token}`)
          .send({
            fullName: "Biz Test",
            gotra: "Biyani",
            kshetra: "Poorvi",
            business: { products: Array.from({ length: 31 }, (_, i) => `Item ${i}`) },
          })
      ).status
    ).toBe(400);

    // Deduplicates products case-insensitively on valid create
    const ok = await request(app)
      .post("/api/v1/members/profile")
      .set("Authorization", `Bearer ${token}`)
      .send({
        fullName: "Biz Test",
        gotra: "Biyani",
        kshetra: "Poorvi",
        business: { products: ["Sarees", "sarees", "Handloom", "  HANDLOOM  "] },
      });
    expect(ok.status).toBe(201);
    expect(ok.body.data.profile.business.products).toEqual(["Sarees", "Handloom"]);
  });

  it("strips private fields in Mongoose toJSON transform and public formatter", () => {
    const memberDoc = new Member({
      userId: createObjectId(),
      fullName: "Serialization Check",
      gotra: "Laddha",
      kshetra: "Annapurna",
      mobile: "+919826099999",
      homeAddress: "Private Home",
      homeMapUrl: "https://maps.google.com/?q=private",
    });

    const json = memberDoc.toJSON();
    expect(json.id).toBeTruthy();
    expect(json._id).toBeUndefined();
    expect(json.userId).toBeUndefined();
    expect(json.mobile).toBeUndefined();
    expect(json.homeAddress).toBeUndefined();
    expect(json.homeMapUrl).toBeUndefined();

    const pub = formatPublicMemberProfile(
      {
        _id: memberDoc._id,
        fullName: memberDoc.fullName,
        gotra: memberDoc.gotra,
        kshetra: memberDoc.kshetra,
        mobile: memberDoc.mobile,
        homeAddress: memberDoc.homeAddress,
        homeMapUrl: memberDoc.homeMapUrl,
        visibility: { showMobile: true, showHomeAddress: true },
      },
      { isMobileVerified: false }
    );
    expect(pub.mobile).toBeUndefined();
    expect(pub.homeAddress).toBeUndefined();
    expect(pub.homeMapUrl).toBeUndefined();
  });

  it("enforces rate limits on public directory listing and authenticated profile writes", async () => {
    const counters = new Map();
    const CounterModel = {
      async findOneAndUpdate(filter, update, opts = {}) {
        let doc = counters.get(filter._id);
        if (!doc && opts.upsert) {
          doc = { _id: filter._id, seq: 0 };
          counters.set(filter._id, doc);
        }
        if (doc && update.$inc?.seq) doc.seq += update.$inc.seq;
        return doc ? { ...doc } : null;
      },
    };
    const limitedApp = createApp(
      validateEnv({
        ...baseEnv,
        DIRECTORY_RATE_LIMIT_MAX: "2",
        PROFILE_WRITE_RATE_LIMIT_MAX: "2",
      }),
      {
        UserModel: stores.UserModel,
        MemberModel: stores.MemberModel,
        CounterModel,
        runInTransaction: async (work) => work({}),
      }
    );

    expect((await request(limitedApp).get("/api/v1/members")).status).toBe(200);
    expect((await request(limitedApp).get("/api/v1/members")).status).toBe(200);
    const dirLimited = await request(limitedApp).get("/api/v1/members");
    expect(dirLimited.status).toBe(429);
    expect(dirLimited.body.code).toBe("RATE_LIMIT_EXCEEDED");

    const user = stores.UserModel.addUser();
    const token = signToken(user);
    expect(
      (
        await request(limitedApp)
          .post("/api/v1/members/profile")
          .set("Authorization", `Bearer ${token}`)
          .send({ fullName: "Rate Test", gotra: "Kabra", kshetra: "Bijasan" })
      ).status
    ).toBe(201);
    expect(
      (
        await request(limitedApp)
          .patch("/api/v1/members/profile")
          .set("Authorization", `Bearer ${token}`)
          .send({ gotra: "Somani" })
      ).status
    ).toBe(200);
    const writeLimited = await request(limitedApp)
      .patch("/api/v1/members/profile")
      .set("Authorization", `Bearer ${token}`)
      .send({ gotra: "Laddha" });
    expect(writeLimited.status).toBe(429);
    expect(writeLimited.body.code).toBe("RATE_LIMIT_EXCEEDED");
  });
});
