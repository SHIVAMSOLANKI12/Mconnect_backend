import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { createApp } from "../app.js";
import { validateEnv } from "../config/env.js";
import {
  MEMBER_APPROVAL_STATUSES,
  USER_ROLES,
  USER_STATUSES,
} from "../constants/domain.js";
import { AuditLog } from "../models/AuditLog.js";
import { createAdminAuditService } from "../modules/admin/admin.audit.service.js";
import { AUDIT_ACTIONS } from "../modules/admin/admin.constants.js";

function createObjectId() {
  return crypto.randomBytes(12).toString("hex");
}

function getNested(obj, path) {
  return path.split(".").reduce((acc, part) => (acc == null ? undefined : acc[part]), obj);
}

function matchCond(doc, cond = {}) {
  for (const [key, expected] of Object.entries(cond)) {
    const actual = key === "_id" ? doc.id : getNested(doc, key);
    if (expected instanceof RegExp) {
      if (typeof actual !== "string" || !expected.test(actual)) return false;
      continue;
    }
    if (expected && typeof expected === "object" && !(expected instanceof Date)) {
      if ("$in" in expected) {
        if (!expected.$in.includes(actual)) return false;
        continue;
      }
      if ("$gte" in expected && !(actual >= expected.$gte)) return false;
      if ("$lte" in expected && !(actual <= expected.$lte)) return false;
      if ("$ne" in expected && actual === expected.$ne) return false;
      if (typeof expected.toString === "function" && actual?.toString?.() === expected.toString()) {
        continue;
      }
      if ("$gte" in expected || "$lte" in expected || "$ne" in expected) continue;
    }
    const expStr =
      expected && typeof expected === "object" && typeof expected.toString === "function" && !(expected instanceof Date)
        ? expected.toString()
        : expected;
    const actStr =
      actual && typeof actual === "object" && typeof actual.toString === "function" && !(actual instanceof Date)
        ? actual.toString()
        : actual;
    if (actStr !== expStr) return false;
  }
  return true;
}

function cloneDeep(value) {
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Date) return new Date(value.getTime());
  if (Array.isArray(value)) return value.map(cloneDeep);
  if (typeof value.toString === "function" && value.constructor?.name === "Object" && Object.keys(value).length === 1 && "_id" in value) {
    return value;
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = k === "_id" ? v : cloneDeep(v);
  }
  return out;
}

function applyUpdate(doc, update = {}) {
  if (update.$set) {
    for (const [path, val] of Object.entries(update.$set)) {
      if (path.includes(".")) {
        const [p, c] = path.split(".");
        doc[p] = { ...(doc[p] || {}), [c]: val };
      } else {
        doc[path] = val;
      }
    }
  }
  if (update.$unset) {
    for (const path of Object.keys(update.$unset)) delete doc[path];
  }
}

function createTransactionalStores() {
  let users = [];
  let members = [];
  let refreshTokens = [];
  let auditLogs = [];

  const sessionCalls = [];
  let failAuditWrite = false;
  let lastSession = null;

  const wrapQuery = (result, modelName, op) => ({
    session(s) {
      sessionCalls.push({ model: modelName, op, session: s });
      return Promise.resolve(result);
    },
    then(resolve, reject) {
      return Promise.resolve(result).then(resolve, reject);
    },
  });

  async function runInTransaction(work) {
    const session = { id: `txn-${crypto.randomBytes(3).toString("hex")}` };
    lastSession = session;
    sessionCalls.length = 0;

    // Snapshot for genuine atomic rollback simulation
    const snapUsers = users.map(cloneDeep);
    const snapMembers = members.map(cloneDeep);
    const snapTokens = refreshTokens.map(cloneDeep);
    const snapLogs = auditLogs.map(cloneDeep);

    try {
      return await work(session);
    } catch (err) {
      users = snapUsers;
      members = snapMembers;
      refreshTokens = snapTokens;
      auditLogs = snapLogs;
      throw err;
    }
  }

  const UserModel = {
    addUser(overrides = {}) {
      const id = createObjectId();
      const doc = {
        id,
        _id: { toString: () => id },
        email: overrides.email || `${id}@example.com`,
        role: overrides.role || USER_ROLES.COMMUNITY_MEMBER,
        status: overrides.status || USER_STATUSES.ACTIVE,
        emailVerifiedAt:
          overrides.emailVerifiedAt === undefined ? new Date() : overrides.emailVerifiedAt,
        mobileVerifiedAt: overrides.mobileVerifiedAt ?? null,
        lastLoginAt: overrides.lastLoginAt ?? null,
      };
      users.push(doc);
      return doc;
    },
    findById(id) {
      const idStr = typeof id === "string" ? id : id?.toString?.();
      return wrapQuery(users.find((u) => u.id === idStr) || null, "User", "findById");
    },
    async findOneAndUpdate(query, update, opts = {}) {
      sessionCalls.push({ model: "User", op: "findOneAndUpdate", session: opts.session, query });
      const found = users.find((u) => matchCond(u, query));
      if (!found) return null;
      applyUpdate(found, update);
      return { ...found };
    },
    async countDocuments(filter = {}) {
      return users.filter((u) => matchCond(u, filter)).length;
    },
  };

  const MemberModel = {
    addMember(overrides = {}) {
      const id = createObjectId();
      const now = overrides.createdAt || new Date();
      const doc = {
        id,
        _id: { toString: () => id },
        userId: overrides.userId,
        fullName: overrides.fullName || "Test Member",
        gotra: overrides.gotra || "Kabra",
        kshetra: overrides.kshetra || "Annapurna",
        abmmId: overrides.abmmId,
        mobile: overrides.mobile || "+919826099111",
        homeAddress: overrides.homeAddress || "Secret Home 123",
        homeMapUrl: overrides.homeMapUrl || "https://maps.google.com/?q=secret",
        profilePhoto: overrides.profilePhoto || "",
        cardTheme: overrides.cardTheme || "royal-gold-navy",
        business: {
          name: "Test Firm",
          designation: "Owner",
          category: "Textiles & Garments",
          address: "Shop 1",
          mapUrl: "",
          website: "",
          products: ["Silk"],
          ...(overrides.business || {}),
        },
        visibility: {
          showMobile: false,
          showHomeAddress: false,
          showBusinessInfo: true,
          showProfilePhoto: true,
          ...(overrides.visibility || {}),
        },
        approvalStatus: overrides.approvalStatus || MEMBER_APPROVAL_STATUSES.PENDING,
        rejectionReason: overrides.rejectionReason || "",
        approvalReviewedAt: overrides.approvalReviewedAt || null,
        approvalReviewedBy: overrides.approvalReviewedBy || null,
        resubmittedAt: overrides.resubmittedAt || null,
        createdAt: now,
        updatedAt: now,
      };
      members.push(doc);
      return doc;
    },
    findById(id) {
      const idStr = typeof id === "string" ? id : id?.toString?.();
      return wrapQuery(members.find((m) => m.id === idStr) || null, "Member", "findById");
    },
    async findOneAndUpdate(query, update, opts = {}) {
      sessionCalls.push({ model: "Member", op: "findOneAndUpdate", session: opts.session });
      const found = members.find((m) => matchCond(m, query));
      if (!found) return null;
      applyUpdate(found, update);
      found.updatedAt = new Date();
      return { ...found };
    },
    async aggregate(pipeline) {
      // Dashboard stats $facet pipeline
      if (pipeline.length === 1 && pipeline[0].$facet?.total && pipeline[0].$facet?.pending) {
        return [
          {
            total: members.length ? [{ count: members.length }] : [],
            pending: [
              { count: members.filter((m) => m.approvalStatus === "pending").length },
            ].filter((x) => x.count > 0),
            approved: [
              { count: members.filter((m) => m.approvalStatus === "approved").length },
            ].filter((x) => x.count > 0),
            rejected: [
              { count: members.filter((m) => m.approvalStatus === "rejected").length },
            ].filter((x) => x.count > 0),
          },
        ];
      }

      let rows = members.map((m) => ({
        ...m,
        business: { ...m.business },
        visibility: { ...m.visibility },
      }));

      for (const stage of pipeline) {
        if (stage.$match) {
          rows = rows.filter((d) => matchCond(d, stage.$match));
        } else if (stage.$lookup) {
          rows = rows.map((d) => {
            const u = users.find((x) => x.id === d.userId);
            return {
              ...d,
              account: u
                ? [
                    {
                      _id: u._id,
                      email: u.email,
                      emailVerifiedAt: u.emailVerifiedAt,
                      mobileVerifiedAt: u.mobileVerifiedAt,
                      role: u.role,
                      status: u.status,
                      lastLoginAt: u.lastLoginAt,
                    },
                  ]
                : [],
            };
          });
        } else if (stage.$unwind) {
          rows = rows.flatMap((d) => d.account.map((acc) => ({ ...d, account: acc })));
        } else if (stage.$project) {
          rows = rows.map((d) => ({
            _id: d._id,
            id: d.id,
            fullName: d.fullName,
            gotra: d.gotra,
            kshetra: d.kshetra,
            abmmId: d.abmmId,
            profilePhoto: d.profilePhoto,
            cardTheme: d.cardTheme,
            business: d.business,
            visibility: d.visibility,
            approvalStatus: d.approvalStatus,
            rejectionReason: d.rejectionReason,
            approvalReviewedAt: d.approvalReviewedAt,
            resubmittedAt: d.resubmittedAt,
            createdAt: d.createdAt,
            updatedAt: d.updatedAt,
            account: d.account,
          }));
        } else if (stage.$limit !== undefined) {
          rows = rows.slice(0, stage.$limit);
        } else if (stage.$facet) {
          let data = [...rows];
          for (const sub of stage.$facet.data) {
            if (sub.$skip) data = data.slice(sub.$skip);
            if (sub.$limit !== undefined) data = data.slice(0, sub.$limit);
          }
          return [{ data, total: rows.length ? [{ count: rows.length }] : [] }];
        }
      }
      return rows;
    },
  };

  const RefreshTokenModel = {
    addToken(userId) {
      const id = createObjectId();
      const doc = {
        id,
        _id: { toString: () => id },
        userId,
        revokedAt: null,
        revokedReason: null,
      };
      refreshTokens.push(doc);
      return doc;
    },
    async updateMany(query, update, opts = {}) {
      sessionCalls.push({ model: "RefreshToken", op: "updateMany", session: opts.session });
      let modified = 0;
      for (const t of refreshTokens) {
        if (!matchCond(t, query)) continue;
        applyUpdate(t, update);
        modified += 1;
      }
      return { modifiedCount: modified };
    },
  };

  const AuditLogModel = {
    async create(docs, opts = {}) {
      sessionCalls.push({ model: "AuditLog", op: "create", session: opts.session });
      if (failAuditWrite) {
        throw new Error("Simulated AuditLog write failure");
      }
      const created = docs.map((d) => {
        const id = createObjectId();
        const entry = { ...d, id, _id: { toString: () => id }, createdAt: new Date() };
        auditLogs.push(entry);
        return entry;
      });
      return created;
    },
    find(filter = {}) {
      const matched = auditLogs.filter((l) => matchCond(l, filter));
      let rows = [...matched];
      const chain = {
        sort() {
          rows = [...rows].reverse();
          return chain;
        },
        skip(n) {
          rows = rows.slice(n);
          return chain;
        },
        limit(n) {
          rows = rows.slice(0, n);
          return chain;
        },
        lean: async () => rows,
      };
      return chain;
    },
    async countDocuments(filter = {}) {
      return auditLogs.filter((l) => matchCond(l, filter)).length;
    },
  };

  return {
    getUsers: () => users,
    getMembers: () => members,
    getTokens: () => refreshTokens,
    getLogs: () => auditLogs,
    getSessionCalls: () => sessionCalls,
    getLastSession: () => lastSession,
    setFailAuditWrite: (val) => {
      failAuditWrite = val;
    },
    UserModel,
    MemberModel,
    RefreshTokenModel,
    AuditLogModel,
    runInTransaction,
  };
}

describe("Phase 3.4 – Admin Member Management & Append-Only Audit Logs", () => {
  const baseEnv = {
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    API_PREFIX: "/api/v1",
    JWT_ACCESS_SECRET: "test_access_secret_at_least_32_characters_long",
    JWT_REFRESH_SECRET: "test_refresh_secret_at_least_32_characters_long",
    JWT_ISSUER: "mconnect-api",
    JWT_AUDIENCE: "mconnect-client",
    RATE_LIMIT_MAX: "500",
    ADMIN_READ_RATE_LIMIT_MAX: "100",
    ADMIN_WRITE_RATE_LIMIT_MAX: "100",
    SWAGGER_ENABLED: "false",
  };

  let stores;
  let adminUser;
  let adminToken;
  let app;

  function signToken(user) {
    return jwt.sign(
      { sub: user.id, role: user.role, typ: "access" },
      baseEnv.JWT_ACCESS_SECRET,
      { algorithm: "HS256", issuer: baseEnv.JWT_ISSUER, audience: baseEnv.JWT_AUDIENCE, expiresIn: "15m" }
    );
  }

  beforeEach(() => {
    stores = createTransactionalStores();
    adminUser = stores.UserModel.addUser({
      email: "admin@mconnect.test",
      role: USER_ROLES.DIRECTORY_ADMIN,
      status: USER_STATUSES.ACTIVE,
    });
    adminToken = signToken(adminUser);

    app = createApp(validateEnv(baseEnv), {
      UserModel: stores.UserModel,
      MemberModel: stores.MemberModel,
      RefreshTokenModel: stores.RefreshTokenModel,
      AuditLogModel: stores.AuditLogModel,
      runInTransaction: stores.runInTransaction,
    });
  });

  it("enforces authentication, verified email, and directory_admin RBAC on all admin routes", async () => {
    const memberUser = stores.UserModel.addUser({ role: USER_ROLES.COMMUNITY_MEMBER });
    const ownerUser = stores.UserModel.addUser({ role: USER_ROLES.BUSINESS_OWNER });
    const unverifiedAdmin = stores.UserModel.addUser({
      role: USER_ROLES.DIRECTORY_ADMIN,
      emailVerifiedAt: null,
    });

    expect((await request(app).get("/api/v1/admin/dashboard/stats")).status).toBe(401);
    expect(
      (
        await request(app)
          .get("/api/v1/admin/members")
          .set("Authorization", `Bearer ${signToken(memberUser)}`)
      ).status
    ).toBe(403);
    expect(
      (
        await request(app)
          .get("/api/v1/admin/dashboard/stats")
          .set("Authorization", `Bearer ${signToken(ownerUser)}`)
      ).status
    ).toBe(403);
    const unvRes = await request(app)
      .get("/api/v1/admin/audit-logs")
      .set("Authorization", `Bearer ${signToken(unverifiedAdmin)}`);
    expect(unvRes.status).toBe(403);
    expect(unvRes.body.code).toBe("EMAIL_VERIFICATION_REQUIRED");
  });

  it("computes dashboard stats accurately and EXCLUDES blocked directory_admin from blockedAccounts", async () => {
    const u1 = stores.UserModel.addUser({ role: USER_ROLES.COMMUNITY_MEMBER, status: USER_STATUSES.ACTIVE });
    const u2 = stores.UserModel.addUser({ role: USER_ROLES.COMMUNITY_MEMBER, status: USER_STATUSES.BLOCKED });
    const u3 = stores.UserModel.addUser({ role: USER_ROLES.BUSINESS_OWNER, status: USER_STATUSES.BLOCKED });
    stores.UserModel.addUser({ role: USER_ROLES.DIRECTORY_ADMIN, status: USER_STATUSES.BLOCKED });

    stores.MemberModel.addMember({ userId: u1.id, approvalStatus: "approved" });
    stores.MemberModel.addMember({ userId: u2.id, approvalStatus: "pending" });
    stores.MemberModel.addMember({ userId: u3.id, approvalStatus: "rejected", rejectionReason: "bad" });

    const res = await request(app)
      .get("/api/v1/admin/dashboard/stats")
      .set("Authorization", `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.data.stats).toEqual({
      totalMembers: 3,
      pendingMembers: 1,
      approvedMembers: 1,
      rejectedMembers: 1,
      blockedAccounts: 2, // ONLY community_member + business_owner; blocked admin excluded
    });
  });

  it("never exposes homeAddress, homeMapUrl, or mobile in admin listing or detail views", async () => {
    const u = stores.UserModel.addUser({ email: "user1@example.com" });
    const m = stores.MemberModel.addMember({
      userId: u.id,
      homeAddress: "Ultra Secret Home",
      homeMapUrl: "https://maps.google.com/?q=ultra-secret",
      mobile: "+919826099111",
    });

    const listRes = await request(app)
      .get("/api/v1/admin/members")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(listRes.status).toBe(200);
    const listed = listRes.body.data.members[0];
    expect(listed.homeAddress).toBeUndefined();
    expect(listed.homeMapUrl).toBeUndefined();
    expect(listed.mobile).toBeUndefined();
    expect(listed.account.email).toBe("user1@example.com");

    const detailRes = await request(app)
      .get(`/api/v1/admin/members/${m.id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(detailRes.status).toBe(200);
    const detailed = detailRes.body.data.member;
    expect(detailed.homeAddress).toBeUndefined();
    expect(detailed.homeMapUrl).toBeUndefined();
    expect(detailed.mobile).toBeUndefined();
    expect(detailed.account.otpHash).toBeUndefined();
  });

  it("approves/rejects with shared transaction session, keeps User.status separate, and writes audit log", async () => {
    const blockedUser = stores.UserModel.addUser({ status: USER_STATUSES.BLOCKED });
    const m = stores.MemberModel.addMember({
      userId: blockedUser.id,
      approvalStatus: "pending",
    });

    // Missing reason on reject -> 400
    const badReject = await request(app)
      .patch(`/api/v1/admin/members/${m.id}/approval`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ decision: "rejected" });
    expect(badReject.status).toBe(400);

    // Approve blocked member -> approval becomes approved, User.status MUST stay blocked!
    const approveRes = await request(app)
      .patch(`/api/v1/admin/members/${m.id}/approval`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ decision: "approved" });

    expect(approveRes.status).toBe(200);
    expect(approveRes.body.data.member.approvalStatus).toBe("approved");
    expect(stores.getUsers().find((u) => u.id === blockedUser.id).status).toBe(
      USER_STATUSES.BLOCKED
    );

    // Same transaction session forwarded to Member read/update AND AuditLog create
    const session = stores.getLastSession();
    expect(session).toBeTruthy();
    for (const call of stores.getSessionCalls()) {
      expect(call.session).toBe(session);
    }
    expect(stores.getLogs()).toHaveLength(1);
    expect(stores.getLogs()[0].action).toBe(AUDIT_ACTIONS.MEMBER_APPROVED);

    // Redundant same-state transition -> 409
    const redundant = await request(app)
      .patch(`/api/v1/admin/members/${m.id}/approval`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ decision: "approved" });
    expect(redundant.status).toBe(409);

    // Reject with reason
    const rejectRes = await request(app)
      .patch(`/api/v1/admin/members/${m.id}/approval`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ decision: "rejected", reason: "Missing valid Gotra" });
    expect(rejectRes.status).toBe(200);
    expect(rejectRes.body.data.member.rejectionReason).toBe("Missing valid Gotra");
  });

  it("blocks/unblocks with self/admin protection, revokes refresh tokens, and keeps approvalStatus separate", async () => {
    const selfMember = stores.MemberModel.addMember({ userId: adminUser.id });
    const otherAdmin = stores.UserModel.addUser({ role: USER_ROLES.DIRECTORY_ADMIN });
    const otherAdminMember = stores.MemberModel.addMember({ userId: otherAdmin.id });
    const regularUser = stores.UserModel.addUser({ role: USER_ROLES.COMMUNITY_MEMBER });
    const regularMember = stores.MemberModel.addMember({
      userId: regularUser.id,
      approvalStatus: "rejected",
    });
    stores.RefreshTokenModel.addToken(regularUser.id);
    stores.RefreshTokenModel.addToken(regularUser.id);

    // Self-block forbidden
    const selfRes = await request(app)
      .patch(`/api/v1/admin/members/${selfMember.id}/account-status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "blocked" });
    expect(selfRes.status).toBe(400);
    expect(selfRes.body.code).toBe("CANNOT_BLOCK_SELF");

    // Blocking another admin forbidden
    const otherAdminRes = await request(app)
      .patch(`/api/v1/admin/members/${otherAdminMember.id}/account-status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "blocked" });
    expect(otherAdminRes.status).toBe(403);
    expect(otherAdminRes.body.code).toBe("CANNOT_BLOCK_ADMIN");

    // Block regular user -> revokes refresh tokens with EXACT SAME transaction session
    const blockRes = await request(app)
      .patch(`/api/v1/admin/members/${regularMember.id}/account-status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "blocked", reason: "Policy violation" });
    expect(blockRes.status).toBe(200);
    expect(blockRes.body.data.revokedTokensCount).toBe(2);
    expect(blockRes.body.data.memberApprovalStatus).toBe("rejected"); // unchanged
    expect(stores.getTokens().every((t) => t.revokedReason === "account_blocked")).toBe(true);

    const session = stores.getLastSession();
    const callModels = stores.getSessionCalls().map((c) => c.model);
    expect(callModels).toEqual(
      expect.arrayContaining(["Member", "User", "RefreshToken", "AuditLog"])
    );
    for (const call of stores.getSessionCalls()) {
      expect(call.session).toBe(session);
    }

    // Unblock -> does NOT auto-approve member!
    const unblockRes = await request(app)
      .patch(`/api/v1/admin/members/${regularMember.id}/account-status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "active" });
    expect(unblockRes.status).toBe(200);
    expect(unblockRes.body.data.accountStatus).toBe("active");
    expect(unblockRes.body.data.memberApprovalStatus).toBe("rejected");
  });

  it("rolls back mutation completely if AuditLog creation fails (fail-closed)", async () => {
    const u = stores.UserModel.addUser({ role: USER_ROLES.COMMUNITY_MEMBER });
    const m = stores.MemberModel.addMember({ userId: u.id, approvalStatus: "pending" });
    stores.RefreshTokenModel.addToken(u.id);

    stores.setFailAuditWrite(true);

    const approvalFail = await request(app)
      .patch(`/api/v1/admin/members/${m.id}/approval`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ decision: "approved" });
    expect(approvalFail.status).toBe(500);
    // Member approval MUST have rolled back to pending
    expect(stores.getMembers().find((x) => x.id === m.id).approvalStatus).toBe("pending");
    expect(stores.getLogs()).toHaveLength(0);

    const blockFail = await request(app)
      .patch(`/api/v1/admin/members/${m.id}/account-status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "blocked" });
    expect(blockFail.status).toBe(500);
    // User status AND RefreshToken revocation MUST have rolled back
    expect(stores.getUsers().find((x) => x.id === u.id).status).toBe("active");
    expect(stores.getTokens()[0].revokedAt).toBeNull();
    expect(stores.getLogs()).toHaveLength(0);
  });

  it("forbids modifying mobile, role, status, userId, homeAddress, homeMapUrl, and moderation fields via PATCH /admin/members/:id", async () => {
    const u = stores.UserModel.addUser();
    const m = stores.MemberModel.addMember({ userId: u.id });

    for (const badPayload of [
      { mobile: "9826012345" },
      { role: "directory_admin" },
      { status: "blocked" },
      { userId: createObjectId() },
      { email: "new@example.com" },
      { emailVerifiedAt: "2026-01-01T00:00:00.000Z" },
      { mobileVerifiedAt: "2026-01-01T00:00:00.000Z" },
      { homeAddress: "Edited Home" },
      { homeMapUrl: "https://maps.google.com/?q=edit" },
      { approvalStatus: "approved" },
      { rejectionReason: "hacked" },
      { visibility: { showHomeAddress: true } },
    ]) {
      const res = await request(app)
        .patch(`/api/v1/admin/members/${m.id}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send(badPayload);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("VALIDATION_ERROR");
    }

    const okRes = await request(app)
      .patch(`/api/v1/admin/members/${m.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ fullName: "Admin Edited Name", business: { designation: "Director" } });
    expect(okRes.status).toBe(200);
    expect(okRes.body.data.member.fullName).toBe("Admin Edited Name");
    expect(stores.getLogs()[0].action).toBe(AUDIT_ACTIONS.MEMBER_UPDATED_BY_ADMIN);
    expect(stores.getLogs()[0].changedFields).toEqual(["fullName", "business.designation"]);
  });

  it("enforces strictly append-only audit logs (no POST/PUT/PATCH/DELETE API or service methods)", async () => {
    const auditSvc = createAdminAuditService({ AuditLogModel: stores.AuditLogModel });
    expect(Object.keys(auditSvc).sort()).toEqual(["listAuditLogs", "recordAuditLog"]);

    const fakeLogId = createObjectId();
    expect(
      (
        await request(app)
          .post("/api/v1/admin/audit-logs")
          .set("Authorization", `Bearer ${adminToken}`)
          .send({})
      ).status
    ).toBe(404);
    expect(
      (
        await request(app)
          .put(`/api/v1/admin/audit-logs/${fakeLogId}`)
          .set("Authorization", `Bearer ${adminToken}`)
          .send({})
      ).status
    ).toBe(404);
    expect(
      (
        await request(app)
          .patch(`/api/v1/admin/audit-logs/${fakeLogId}`)
          .set("Authorization", `Bearer ${adminToken}`)
          .send({})
      ).status
    ).toBe(404);
    expect(
      (
        await request(app)
          .delete(`/api/v1/admin/audit-logs/${fakeLogId}`)
          .set("Authorization", `Bearer ${adminToken}`)
      ).status
    ).toBe(404);

    // Strips sensitive keys from metadata even if accidentally passed
    const session = { id: "s1" };
    await auditSvc.recordAuditLog(
      {
        actorUserId: adminUser.id,
        actorRole: adminUser.role,
        action: AUDIT_ACTIONS.MEMBER_APPROVED,
        targetType: "member",
        targetId: createObjectId(),
        metadata: {
          toStatus: "approved",
          password: "secret",
          email: "hidden@example.com",
          mobile: "+919999999999",
          homeAddress: "secret",
        },
      },
      { session }
    );
    const listRes = await request(app)
      .get("/api/v1/admin/audit-logs")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.data.logs[0].metadata).toEqual({ toStatus: "approved" });
  });

  it("enforces dedicated admin read/write rate limits", async () => {
    const limitedApp = createApp(
      validateEnv({
        ...baseEnv,
        ADMIN_READ_RATE_LIMIT_MAX: "2",
        ADMIN_WRITE_RATE_LIMIT_MAX: "1",
      }),
      {
        UserModel: stores.UserModel,
        MemberModel: stores.MemberModel,
        RefreshTokenModel: stores.RefreshTokenModel,
        AuditLogModel: stores.AuditLogModel,
        runInTransaction: stores.runInTransaction,
      }
    );

    expect(
      (
        await request(limitedApp)
          .get("/api/v1/admin/dashboard/stats")
          .set("Authorization", `Bearer ${adminToken}`)
      ).status
    ).toBe(200);
    expect(
      (
        await request(limitedApp)
          .get("/api/v1/admin/dashboard/stats")
          .set("Authorization", `Bearer ${adminToken}`)
      ).status
    ).toBe(200);
    const readBlocked = await request(limitedApp)
      .get("/api/v1/admin/dashboard/stats")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(readBlocked.status).toBe(429);
    expect(readBlocked.body.code).toBe("RATE_LIMIT_EXCEEDED");

    const u = stores.UserModel.addUser();
    const m = stores.MemberModel.addMember({ userId: u.id, approvalStatus: "pending" });
    expect(
      (
        await request(limitedApp)
          .patch(`/api/v1/admin/members/${m.id}/approval`)
          .set("Authorization", `Bearer ${adminToken}`)
          .send({ decision: "approved" })
      ).status
    ).toBe(200);
    const writeBlocked = await request(limitedApp)
      .patch(`/api/v1/admin/members/${m.id}/approval`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ decision: "rejected", reason: "Second attempt" });
    expect(writeBlocked.status).toBe(429);
    expect(writeBlocked.body.code).toBe("RATE_LIMIT_EXCEEDED");
  });

  it("includes atomic role guard when blocking a user account (M2)", async () => {
    const regularUser = stores.UserModel.addUser({ role: USER_ROLES.COMMUNITY_MEMBER });
    const regularMember = stores.MemberModel.addMember({ userId: regularUser.id });

    const blockRes = await request(app)
      .patch(`/api/v1/admin/members/${regularMember.id}/account-status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "blocked", reason: "Atomic guard check" });

    expect(blockRes.status).toBe(200);
    const userUpdateCall = stores
      .getSessionCalls()
      .find((c) => c.model === "User" && c.op === "findOneAndUpdate");
    expect(userUpdateCall?.query).toMatchObject({
      role: { $ne: USER_ROLES.DIRECTORY_ADMIN },
      status: USER_STATUSES.ACTIVE,
    });
  });

  it("recursively sanitizes nested objects, arrays, and circular refs in AuditLog metadata (M3)", async () => {
    const auditSvc = createAdminAuditService({ AuditLogModel: stores.AuditLogModel });
    const circular = { safe: "ok" };
    circular.self = circular;

    const created = await auditSvc.recordAuditLog(
      {
        actorUserId: adminUser.id,
        actorRole: adminUser.role,
        action: AUDIT_ACTIONS.MEMBER_UPDATED_BY_ADMIN,
        targetType: "member",
        targetId: createObjectId(),
        metadata: {
          toStatus: "approved",
          Password: "top-level-secret",
          nested: {
            keep: "visible",
            email: "nested@example.com",
            deep: {
              ok: true,
              otpHash: "hash",
              homeAddress: "secret",
              homeMapUrl: "https://maps.google.com/?q=secret",
            },
          },
          items: [
            { label: "a", token: "t1", apiKey: "k1" },
            { label: "b", nestedArr: [{ mobile: "+919999999999", keepNum: 42 }] },
          ],
          circular,
        },
      },
      { session: { id: "s-m3" } }
    );

    expect(created.metadata).toEqual({
      toStatus: "approved",
      nested: {
        keep: "visible",
        deep: { ok: true },
      },
      items: [
        { label: "a" },
        { label: "b", nestedArr: [{ keepNum: 42 }] },
      ],
      circular: { safe: "ok", self: "[Circular]" },
    });
  });

  it("blocks update, replace, and delete operations on the AuditLog Mongoose model (M4)", async () => {
    const id = createObjectId();
    const expectedErr = /append-only/i;

    await expect(AuditLog.updateOne({ _id: id }, { $set: { reason: "tamper" } })).rejects.toThrow(
      expectedErr
    );
    await expect(AuditLog.updateMany({}, { $set: { reason: "tamper" } })).rejects.toThrow(
      expectedErr
    );
    await expect(
      AuditLog.findOneAndUpdate({ _id: id }, { $set: { reason: "tamper" } })
    ).rejects.toThrow(expectedErr);
    await expect(AuditLog.replaceOne({ _id: id }, { reason: "tamper" })).rejects.toThrow(
      expectedErr
    );
    await expect(AuditLog.deleteOne({ _id: id })).rejects.toThrow(expectedErr);
    await expect(AuditLog.deleteMany({})).rejects.toThrow(expectedErr);
    await expect(AuditLog.findOneAndDelete({ _id: id })).rejects.toThrow(expectedErr);

    // Document-level updateOne and deleteOne are also blocked
    const doc = new AuditLog({
      actorUserId: adminUser.id,
      actorRole: adminUser.role,
      action: AUDIT_ACTIONS.MEMBER_APPROVED,
      targetType: "member",
      targetId: createObjectId(),
      reason: "",
      changedFields: ["approvalStatus"],
      metadata: { toStatus: "approved" },
    });
    expect(doc.validateSync()).toBeUndefined();
    await expect(doc.updateOne({ $set: { reason: "tamper" } })).rejects.toThrow(expectedErr);
    await expect(doc.deleteOne()).rejects.toThrow(expectedErr);
  });
});
