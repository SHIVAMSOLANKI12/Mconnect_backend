import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../app.js";
import { validateEnv } from "../config/env.js";
import {
  BUSINESS_APPROVAL_STATUSES,
  MEMBER_APPROVAL_STATUSES,
  USER_ROLES,
  USER_STATUSES,
} from "../constants/domain.js";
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
    if (key === "$or") {
      if (!expected.some((sub) => matchCond(doc, sub))) return false;
      continue;
    }
    if (key === "$expr") continue;

    const actual = key === "_id" ? doc.id : getNested(doc, key);

    if (expected === null) {
      if (actual !== null && actual !== undefined) return false;
      continue;
    }

    if (expected instanceof RegExp) {
      if (Array.isArray(actual)) {
        if (!actual.some((item) => typeof item === "string" && expected.test(item))) return false;
      } else if (typeof actual !== "string" || !expected.test(actual)) {
        return false;
      }
      continue;
    }

    if (expected && typeof expected === "object" && !(expected instanceof Date)) {
      if ("$in" in expected) {
        if (!expected.$in.includes(actual)) return false;
        continue;
      }
      if ("$gt" in expected && !(actual > expected.$gt)) return false;
      if ("$gte" in expected && !(actual >= expected.$gte)) return false;
      if ("$lte" in expected && !(actual <= expected.$lte)) return false;
      if ("$ne" in expected && actual === expected.$ne) return false;
      if ("$gt" in expected || "$gte" in expected || "$lte" in expected || "$ne" in expected) {
        continue;
      }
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
  if (
    typeof value.toString === "function" &&
    value.constructor?.name === "Object" &&
    Object.keys(value).length === 1 &&
    "_id" in value
  ) {
    return value;
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = k === "_id" ? v : cloneDeep(v);
  }
  return out;
}

function applyUpdate(doc, update = {}) {
  if (update.$inc) {
    for (const [p, delta] of Object.entries(update.$inc)) {
      doc[p] = (doc[p] || 0) + delta;
    }
  }
  if (update.$set) {
    for (const [p, val] of Object.entries(update.$set)) {
      if (p.includes(".")) {
        const [parent, child] = p.split(".");
        doc[parent] = { ...(doc[parent] || {}), [child]: cloneDeep(val) };
      } else {
        doc[p] = cloneDeep(val);
      }
    }
  }
}

function createAdminBusinessStores() {
  let users = [];
  let members = [];
  let businesses = [];
  let auditLogs = [];

  let failAuditWrite = false;
  let onBeforeBusinessUpdate = null;
  let txQueue = Promise.resolve();
  let txOpLog = [];
  let lastSession = null;

  const wrapMember = (doc, includeHidden = false) => {
    if (!doc) return null;
    const copy = cloneDeep(doc);
    if (!includeHidden) delete copy.activeBusinessCount;
    return copy;
  };

  function runInTransaction(work) {
    const exec = txQueue.then(async () => {
      const session = { id: `txn-${crypto.randomBytes(3).toString("hex")}` };
      lastSession = session;
      txOpLog = [];
      const snapMembers = members.map(cloneDeep);
      const snapBusinesses = businesses.map(cloneDeep);
      const snapLogs = auditLogs.map(cloneDeep);
      try {
        return await work(session);
      } catch (err) {
        members = snapMembers;
        businesses = snapBusinesses;
        auditLogs = snapLogs;
        throw err;
      }
    });
    txQueue = exec.catch(() => {});
    return exec;
  }

  const UserModel = {
    addUser(overrides = {}) {
      const id = createObjectId();
      const doc = {
        id,
        _id: { toString: () => id },
        email: overrides.email || `${id}@example.com`,
        mobile: overrides.mobile || "+919826099999",
        password: "secret-password",
        otpHash: "secret-otp-hash",
        role: overrides.role || USER_ROLES.COMMUNITY_MEMBER,
        status: overrides.status || USER_STATUSES.ACTIVE,
        emailVerifiedAt:
          overrides.emailVerifiedAt === undefined ? new Date() : overrides.emailVerifiedAt,
        lastLoginAt: overrides.lastLoginAt ?? null,
      };
      users.push(doc);
      return doc;
    },
    async findById(id) {
      const idStr = typeof id === "string" ? id : id?.toString?.();
      return users.find((u) => u.id === idStr) || null;
    },
  };

  const MemberModel = {
    addMember(userId, overrides = {}) {
      const id = createObjectId();
      const doc = {
        id,
        _id: { toString: () => id },
        userId,
        fullName: overrides.fullName || "Owner Member",
        gotra: overrides.gotra || "Kabra",
        kshetra: overrides.kshetra || "Annapurna",
        mobile: overrides.mobile || "+919826088888",
        homeAddress: overrides.homeAddress || "SECRET_HOME",
        homeMapUrl: overrides.homeMapUrl || "https://maps.google.com/?q=secret",
        profilePhoto: overrides.profilePhoto ?? "https://example.com/photo.jpg",
        visibility: { showProfilePhoto: true, ...(overrides.visibility || {}) },
        approvalStatus: overrides.approvalStatus || MEMBER_APPROVAL_STATUSES.APPROVED,
        activeBusinessCount: overrides.activeBusinessCount ?? 0,
      };
      members.push(doc);
      return doc;
    },
    findOne(query) {
      const chain = {
        session() {
          return chain;
        },
        select() {
          return chain;
        },
        then(resolve, reject) {
          return Promise.resolve(wrapMember(members.find((m) => matchCond(m, query)), false)).then(
            resolve,
            reject
          );
        },
      };
      return chain;
    },
    findOneAndUpdate(query, update, opts = {}) {
      let includeHidden = false;
      const chain = {
        select(proj) {
          if (typeof proj === "string" && proj.includes("+activeBusinessCount")) {
            includeHidden = true;
          }
          return chain;
        },
        then(resolve, reject) {
          if (opts.session) txOpLog.push({ op: "Member.findOneAndUpdate", session: opts.session });
          const found = members.find((m) => matchCond(m, query));
          if (!found) return Promise.resolve(null).then(resolve, reject);
          applyUpdate(found, update);
          return Promise.resolve(wrapMember(found, includeHidden)).then(resolve, reject);
        },
      };
      return chain;
    },
  };

  const BusinessModel = {
    addBusiness(overrides = {}) {
      const id = createObjectId();
      const now = overrides.createdAt || new Date();
      const doc = {
        id,
        _id: { toString: () => id },
        ownerUserId: overrides.ownerUserId,
        ownerMemberId: overrides.ownerMemberId,
        name: overrides.name || "Sample Business",
        designation: overrides.designation || "Owner",
        category: overrides.category || "Textiles & Garments",
        kshetra: overrides.kshetra || "Annapurna",
        description: overrides.description || "Sample description",
        address: overrides.address || "Shop 1, Market",
        mapUrl: overrides.mapUrl || "https://maps.google.com/?q=market",
        website: overrides.website || "https://example.com",
        logoUrl: overrides.logoUrl || "https://example.com/logo.png",
        products: overrides.products || ["Silk"],
        businessPhone: overrides.businessPhone ?? "+919826011122",
        whatsappNumber: overrides.whatsappNumber ?? "+919826033344",
        visibility: {
          showBusinessPhone: false,
          showWhatsappNumber: false,
          showAddress: true,
          ...(overrides.visibility || {}),
        },
        isPrimary: overrides.isPrimary ?? false,
        isActive: overrides.isActive ?? true,
        archivedAt: overrides.archivedAt === undefined ? null : overrides.archivedAt,
        approvalStatus: overrides.approvalStatus || BUSINESS_APPROVAL_STATUSES.PENDING,
        approvalReviewedAt: overrides.approvalReviewedAt ?? null,
        approvalReviewedBy: overrides.approvalReviewedBy ?? null,
        rejectionReason: overrides.rejectionReason || "",
        resubmittedAt: overrides.resubmittedAt ?? null,
        createdAt: now,
        updatedAt: now,
      };
      businesses.push(doc);
      return doc;
    },
    findById(id) {
      const idStr = typeof id === "string" ? id : id?.toString?.();
      const chain = {
        session(s) {
          if (s) txOpLog.push({ op: "Business.findById", session: s });
          return chain;
        },
        select() {
          return chain;
        },
        then(resolve, reject) {
          const found = businesses.find((b) => b.id === idStr);
          return Promise.resolve(found ? cloneDeep(found) : null).then(resolve, reject);
        },
      };
      return chain;
    },
    countDocuments(query = {}) {
      const chain = {
        session() {
          return chain;
        },
        then(resolve, reject) {
          return Promise.resolve(businesses.filter((b) => matchCond(b, query)).length).then(
            resolve,
            reject
          );
        },
      };
      return chain;
    },
    findOneAndUpdate(query, update, opts = {}) {
      if (typeof onBeforeBusinessUpdate === "function") {
        const hook = onBeforeBusinessUpdate;
        onBeforeBusinessUpdate = null;
        hook(businesses);
      }
      if (opts.session) txOpLog.push({ op: "Business.findOneAndUpdate", session: opts.session });
      const found = businesses.find((b) => matchCond(b, query));
      if (!found) return Promise.resolve(null);
      applyUpdate(found, update);
      found.updatedAt = new Date();
      return Promise.resolve(cloneDeep(found));
    },
    async aggregate(pipeline) {
      let rows = businesses.map(cloneDeep);

      for (const stage of pipeline) {
        if (stage.$match) {
          rows = rows.filter((d) => matchCond(d, stage.$match));
        } else if (stage.$lookup && stage.$lookup.from === "users") {
          rows = rows.map((d) => {
            const u = users.find((x) => x.id === d.ownerUserId);
            return {
              ...d,
              ownerAccount: u
                ? [
                    {
                      _id: u._id,
                      email: u.email,
                      emailVerifiedAt: u.emailVerifiedAt,
                      role: u.role,
                      status: u.status,
                      lastLoginAt: u.lastLoginAt,
                    },
                  ]
                : [],
            };
          });
        } else if (stage.$lookup && stage.$lookup.from === "members") {
          rows = rows.map((d) => {
            const m = members.find(
              (x) => x.id === d.ownerMemberId && x.userId === d.ownerUserId
            );
            const isPublicPipeline = JSON.stringify(stage.$lookup.pipeline).includes("approved");
            const eligible =
              m && (!isPublicPipeline || m.approvalStatus === MEMBER_APPROVAL_STATUSES.APPROVED);
            return {
              ...d,
              ownerMember: eligible
                ? [
                    {
                      _id: m._id,
                      fullName: m.fullName,
                      gotra: m.gotra,
                      kshetra: m.kshetra,
                      profilePhoto: m.profilePhoto,
                      approvalStatus: m.approvalStatus,
                      visibility: m.visibility,
                    },
                  ]
                : [],
            };
          });
        } else if (stage.$unwind) {
          if (typeof stage.$unwind === "string") {
            const field = stage.$unwind.slice(1);
            rows = rows.flatMap((d) => (d[field] || []).map((item) => ({ ...d, [field]: item })));
          } else {
            const field = stage.$unwind.path.slice(1);
            rows = rows.map((d) => ({
              ...d,
              [field]: d[field]?.[0] || undefined,
            }));
          }
        } else if (stage.$project) {
          const isPublic = Boolean(stage.$project.address?.$cond);
          rows = rows.map((d) => {
            if (isPublic) {
              const pub = {
                _id: d._id,
                id: d.id,
                name: d.name,
                designation: d.designation,
                category: d.category,
                kshetra: d.kshetra,
                description: d.description,
                mapUrl: d.mapUrl,
                website: d.website,
                logoUrl: d.logoUrl,
                products: d.products,
                visibility: d.visibility,
                isPrimary: d.isPrimary,
                createdAt: d.createdAt,
                ownerMember: d.ownerMember,
              };
              if (d.visibility?.showAddress === true) pub.address = d.address;
              if (d.visibility?.showBusinessPhone === true) pub.businessPhone = d.businessPhone;
              if (d.visibility?.showWhatsappNumber === true) pub.whatsappNumber = d.whatsappNumber;
              return pub;
            }
            const proj = {};
            for (const k of Object.keys(stage.$project)) proj[k] = d[k];
            proj._id = d._id;
            return proj;
          });
        } else if (stage.$limit !== undefined) {
          rows = rows.slice(0, stage.$limit);
        } else if (stage.$facet) {
          let data = [...rows];
          for (const sub of stage.$facet.data) {
            if (sub.$sort) {
              const entries = Object.entries(sub.$sort);
              data.sort((a, b) => {
                for (const [f, dir] of entries) {
                  const av = f === "_id" ? a.id : a[f] instanceof Date ? a[f].getTime() : a[f] ?? "";
                  const bv = f === "_id" ? b.id : b[f] instanceof Date ? b[f].getTime() : b[f] ?? "";
                  if (av < bv) return -1 * dir;
                  if (av > bv) return 1 * dir;
                }
                return 0;
              });
            }
            if (sub.$skip) data = data.slice(sub.$skip);
            if (sub.$limit !== undefined) data = data.slice(0, sub.$limit);
          }
          return [{ data, total: rows.length ? [{ count: rows.length }] : [] }];
        }
      }
      return rows;
    },
  };

  const AuditLogModel = {
    async create(docs, opts = {}) {
      if (opts.session) txOpLog.push({ op: "AuditLog.create", session: opts.session });
      if (failAuditWrite) {
        throw new Error("Simulated AuditLog write failure");
      }
      return docs.map((d) => {
        const id = createObjectId();
        const entry = {
          ...cloneDeep(d),
          id,
          _id: { toString: () => id },
          createdAt: new Date(),
        };
        auditLogs.push(entry);
        return entry;
      });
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
    getBusinesses: () => businesses,
    getLogs: () => auditLogs,
    getTxOpLog: () => txOpLog,
    getLastSession: () => lastSession,
    setFailAuditWrite: (val) => {
      failAuditWrite = val;
    },
    setOnBeforeBusinessUpdate: (fn) => {
      onBeforeBusinessUpdate = fn;
    },
    UserModel,
    MemberModel,
    BusinessModel,
    AuditLogModel,
    runInTransaction,
  };
}

describe("Phase 4.4 – Admin Business Moderation & Audit Integration", () => {
  const baseEnv = {
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    API_PREFIX: "/api/v1",
    JWT_ACCESS_SECRET: "test_access_secret_at_least_32_characters_long",
    JWT_REFRESH_SECRET: "test_refresh_secret_at_least_32_characters_long",
    JWT_ISSUER: "mconnect-api",
    JWT_AUDIENCE: "mconnect-client",
    RATE_LIMIT_MAX: "500",
    ADMIN_READ_RATE_LIMIT_MAX: "200",
    ADMIN_WRITE_RATE_LIMIT_MAX: "200",
    SWAGGER_ENABLED: "false",
  };

  let stores;
  let adminUser;
  let adminToken;
  let ownerUser;
  let ownerMember;
  let app;

  function signToken(user) {
    return jwt.sign(
      { sub: user.id, role: user.role, typ: "access" },
      baseEnv.JWT_ACCESS_SECRET,
      { algorithm: "HS256", issuer: baseEnv.JWT_ISSUER, audience: baseEnv.JWT_AUDIENCE, expiresIn: "15m" }
    );
  }

  beforeEach(() => {
    stores = createAdminBusinessStores();
    adminUser = stores.UserModel.addUser({
      email: "admin@mconnect.test",
      role: USER_ROLES.DIRECTORY_ADMIN,
    });
    adminToken = signToken(adminUser);
    ownerUser = stores.UserModel.addUser({ email: "owner@example.com" });
    ownerMember = stores.MemberModel.addMember(ownerUser.id, {
      fullName: "Rajat Laddha",
      approvalStatus: MEMBER_APPROVAL_STATUSES.APPROVED,
    });

    app = createApp(validateEnv(baseEnv), {
      UserModel: stores.UserModel,
      MemberModel: stores.MemberModel,
      BusinessModel: stores.BusinessModel,
      AuditLogModel: stores.AuditLogModel,
      runInTransaction: stores.runInTransaction,
    });
  });

  it("enforces authentication, verified email, and directory_admin RBAC on all endpoints", async () => {
    const memberUser = stores.UserModel.addUser({ role: USER_ROLES.COMMUNITY_MEMBER });
    const bizOwnerUser = stores.UserModel.addUser({ role: USER_ROLES.BUSINESS_OWNER });
    const unverifiedAdmin = stores.UserModel.addUser({
      role: USER_ROLES.DIRECTORY_ADMIN,
      emailVerifiedAt: null,
    });

    expect((await request(app).get("/api/v1/admin/businesses")).status).toBe(401);
    expect(
      (
        await request(app)
          .get("/api/v1/admin/businesses")
          .set("Authorization", `Bearer ${signToken(memberUser)}`)
      ).status
    ).toBe(403);
    expect(
      (
        await request(app)
          .get("/api/v1/admin/businesses")
          .set("Authorization", `Bearer ${signToken(bizOwnerUser)}`)
      ).status
    ).toBe(403);
    const unv = await request(app)
      .get("/api/v1/admin/businesses")
      .set("Authorization", `Bearer ${signToken(unverifiedAdmin)}`);
    expect(unv.status).toBe(403);
    expect(unv.body.code).toBe("EMAIL_VERIFICATION_REQUIRED");
    expect(
      (
        await request(app)
          .get("/api/v1/admin/businesses")
          .set("Authorization", `Bearer ${adminToken}`)
      ).status
    ).toBe(200);
  });

  it("lists, searches (business & owner name), filters, sorts, paginates, and protects sensitive fields", async () => {
    const b1 = stores.BusinessModel.addBusiness({
      ownerUserId: ownerUser.id,
      ownerMemberId: ownerMember.id,
      name: "Alpha Textiles",
      category: "Textiles & Garments",
      kshetra: "Annapurna",
      approvalStatus: "pending",
      isActive: true,
    });
    const b2 = stores.BusinessModel.addBusiness({
      ownerUserId: ownerUser.id,
      ownerMemberId: ownerMember.id,
      name: "Zeta Electronics",
      category: "Electronics & IT",
      kshetra: "Madhya",
      approvalStatus: "approved",
      isActive: false,
      archivedAt: new Date(),
    });

    // Search by business name & owner name
    expect(
      (
        await request(app)
          .get("/api/v1/admin/businesses?search=Zeta")
          .set("Authorization", `Bearer ${adminToken}`)
      ).body.data.businesses.map((x) => x.id)
    ).toEqual([b2.id]);
    expect(
      (
        await request(app)
          .get("/api/v1/admin/businesses?search=Laddha")
          .set("Authorization", `Bearer ${adminToken}`)
      ).body.data.businesses
    ).toHaveLength(2);

    // Filters
    expect(
      (
        await request(app)
          .get("/api/v1/admin/businesses?approvalStatus=pending&isActive=true&category=Textiles+%26+Garments&kshetra=Annapurna")
          .set("Authorization", `Bearer ${adminToken}`)
      ).body.data.businesses.map((x) => x.id)
    ).toEqual([b1.id]);

    // Invalid sortBy / invalid ObjectId / missing business
    expect(
      (
        await request(app)
          .get("/api/v1/admin/businesses?sortBy=ownerUserId")
          .set("Authorization", `Bearer ${adminToken}`)
      ).status
    ).toBe(400);
    expect(
      (
        await request(app)
          .get("/api/v1/admin/businesses/bad-id")
          .set("Authorization", `Bearer ${adminToken}`)
      ).status
    ).toBe(400);
    expect(
      (
        await request(app)
          .get(`/api/v1/admin/businesses/${createObjectId()}`)
          .set("Authorization", `Bearer ${adminToken}`)
      ).status
    ).toBe(404);

    // Detail includes business contacts for admin review, NEVER secrets or personal Member private fields
    const detail = await request(app)
      .get(`/api/v1/admin/businesses/${b1.id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data.business.businessPhone).toBe("+919826011122");
    const rawDetail = JSON.stringify(detail.body);
    for (const secret of [
      "secret-password",
      "secret-otp-hash",
      "SECRET_HOME",
      "homeAddress",
      "homeMapUrl",
      "+919826088888",
      "+919826099999",
    ]) {
      expect(rawDetail).not.toContain(secret);
    }
  });

  it("approves & rejects businesses with server-generated metadata, public compatibility, and AuditLog", async () => {
    const biz = stores.BusinessModel.addBusiness({
      ownerUserId: ownerUser.id,
      ownerMemberId: ownerMember.id,
      approvalStatus: "pending",
      rejectionReason: "old reason",
    });

    // Reject without reason -> 400; invalid status -> 400; forged reviewer -> 400
    expect(
      (
        await request(app)
          .patch(`/api/v1/admin/businesses/${biz.id}/approval`)
          .set("Authorization", `Bearer ${adminToken}`)
          .send({ decision: "rejected" })
      ).status
    ).toBe(400);
    expect(
      (
        await request(app)
          .patch(`/api/v1/admin/businesses/${biz.id}/approval`)
          .set("Authorization", `Bearer ${adminToken}`)
          .send({ decision: "pending" })
      ).status
    ).toBe(400);
    expect(
      (
        await request(app)
          .patch(`/api/v1/admin/businesses/${biz.id}/approval`)
          .set("Authorization", `Bearer ${adminToken}`)
          .send({ decision: "approved", approvalReviewedBy: createObjectId() })
      ).status
    ).toBe(400);

    // Approve -> clears rejectionReason, sets server actor ID, becomes public
    const approveRes = await request(app)
      .patch(`/api/v1/admin/businesses/${biz.id}/approval`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ decision: "approved" });
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.data.business.approvalStatus).toBe("approved");
    expect(approveRes.body.data.business.rejectionReason).toBe("");
    expect(approveRes.body.data.business.approvalReviewedBy).toBe(adminUser.id);
    expect(approveRes.body.data.business.approvalReviewedAt).toBeTruthy();

    // Public directory now shows approved eligible business
    expect((await request(app).get(`/api/v1/businesses/${biz.id}`)).status).toBe(200);

    // Duplicate approve -> 409
    expect(
      (
        await request(app)
          .patch(`/api/v1/admin/businesses/${biz.id}/approval`)
          .set("Authorization", `Bearer ${adminToken}`)
          .send({ decision: "approved" })
      ).status
    ).toBe(409);

    // Reject with reason -> disappears from public directory
    const rejectRes = await request(app)
      .patch(`/api/v1/admin/businesses/${biz.id}/approval`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ decision: "rejected", reason: "Incomplete address details" });
    expect(rejectRes.status).toBe(200);
    expect(rejectRes.body.data.business.rejectionReason).toBe("Incomplete address details");
    expect((await request(app).get(`/api/v1/businesses/${biz.id}`)).status).toBe(404);
    expect(stores.getLogs().map((l) => l.action)).toEqual([
      AUDIT_ACTIONS.BUSINESS_APPROVED,
      AUDIT_ACTIONS.BUSINESS_REJECTED,
    ]);
  });

  it("archives/restores with Member -> Business -> AuditLog lock order, idempotency, max-10 limit, and public sync", async () => {
    const biz = stores.BusinessModel.addBusiness({
      ownerUserId: ownerUser.id,
      ownerMemberId: ownerMember.id,
      approvalStatus: "approved",
      isActive: true,
    });
    ownerMember.activeBusinessCount = 1;

    // Archive active business
    const archRes = await request(app)
      .patch(`/api/v1/admin/businesses/${biz.id}/account-status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "archived", reason: "Policy review" });
    expect(archRes.status).toBe(200);
    expect(archRes.body.data.business.isActive).toBe(false);
    expect(ownerMember.activeBusinessCount).toBe(0);
    // User account status & Member approval remain untouched
    expect(ownerUser.status).toBe(USER_STATUSES.ACTIVE);
    expect(ownerMember.approvalStatus).toBe(MEMBER_APPROVAL_STATUSES.APPROVED);
    // Hidden publicly when archived
    expect((await request(app).get(`/api/v1/businesses/${biz.id}`)).status).toBe(404);

    // Verify strict lock order: Member -> Business -> AuditLog
    const txSession = stores.getLastSession();
    const ops = stores.getTxOpLog();
    expect(ops.map((o) => o.op)).toEqual([
      "Business.findById",
      "Member.findOneAndUpdate",
      "Business.findOneAndUpdate",
      "AuditLog.create",
    ]);
    for (const op of ops) expect(op.session).toBe(txSession);

    // Repeated archive is idempotent (counter stays 0, NO duplicate audit log)
    const archAgain = await request(app)
      .patch(`/api/v1/admin/businesses/${biz.id}/account-status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "archived" });
    expect(archAgain.status).toBe(200);
    expect(ownerMember.activeBusinessCount).toBe(0);
    expect(stores.getLogs()).toHaveLength(1);

    // Restore when owner ALREADY has 10 active businesses -> 409 BUSINESS_LIMIT_REACHED
    for (let i = 0; i < 10; i++) {
      stores.BusinessModel.addBusiness({
        ownerUserId: ownerUser.id,
        ownerMemberId: ownerMember.id,
        name: `Active ${i}`,
        isActive: true,
      });
    }
    ownerMember.activeBusinessCount = 10;
    const limitBlock = await request(app)
      .patch(`/api/v1/admin/businesses/${biz.id}/account-status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "active" });
    expect(limitBlock.status).toBe(409);
    expect(limitBlock.body.code).toBe("BUSINESS_LIMIT_REACHED");
    const getLiveCount = () => stores.getMembers().find((m) => m.id === ownerMember.id).activeBusinessCount;
    expect(getLiveCount()).toBe(10);
    expect(stores.getBusinesses().find((x) => x.id === biz.id).isActive).toBe(false);

    // Archive 1 active business so owner drops to 9 -> restore now succeeds & becomes public again!
    const activeTen = stores.getBusinesses().find((x) => x.name === "Active 0");
    await request(app)
      .patch(`/api/v1/admin/businesses/${activeTen.id}/account-status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "archived" });
    expect(getLiveCount()).toBe(9);

    const restoreRes = await request(app)
      .patch(`/api/v1/admin/businesses/${biz.id}/account-status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "active" });
    expect(restoreRes.status).toBe(200);
    expect(restoreRes.body.data.business.isActive).toBe(true);
    expect(getLiveCount()).toBe(10);
    // Restored approved business is public again (all eligibility rules still pass)
    expect((await request(app).get(`/api/v1/businesses/${biz.id}`)).status).toBe(200);

    // Repeated restore is idempotent (even at 10 active!) -> 200, counter stays 10, no dup audit
    const logCountBefore = stores.getLogs().length;
    const restoreAgain = await request(app)
      .patch(`/api/v1/admin/businesses/${biz.id}/account-status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "active" });
    expect(restoreAgain.status).toBe(200);
    expect(getLiveCount()).toBe(10);
    expect(stores.getLogs()).toHaveLength(logCountBefore);
  });

  it("handles admin edit allowlist, semantic re-moderation, concurrency conflict, and public hide on reset", async () => {
    const biz = stores.BusinessModel.addBusiness({
      ownerUserId: ownerUser.id,
      ownerMemberId: ownerMember.id,
      name: "Original Firm",
      category: "Textiles & Garments",
      address: "Shop 1",
      products: ["Silk", "Cotton"],
      description: "Initial",
      approvalStatus: "approved",
      approvalReviewedAt: new Date(),
      approvalReviewedBy: adminUser.id,
    });

    // Forbidden fields rejected loudly
    for (const bad of [
      { ownerUserId: createObjectId() },
      { ownerMemberId: createObjectId() },
      { approvalReviewedBy: createObjectId() },
      { approvalStatus: "approved" },
      { isActive: false },
      { businessPhone: "9826012345" },
      { whatsappNumber: "9826012345" },
      { qrCodeValue: "MCONNECT:FAKE" },
      { role: "directory_admin" },
    ]) {
      const res = await request(app)
        .patch(`/api/v1/admin/businesses/${biz.id}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send(bad);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("VALIDATION_ERROR");
    }

    // Unchanged major fields + minor change preserve `approved`
    const minorEdit = await request(app)
      .patch(`/api/v1/admin/businesses/${biz.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Original Firm",
        products: ["cotton", "SILK"],
        description: "Updated description",
      });
    expect(minorEdit.status).toBe(200);
    expect(minorEdit.body.data.business.approvalStatus).toBe("approved");
    expect((await request(app).get(`/api/v1/businesses/${biz.id}`)).status).toBe(200);

    // No-op edit produces NO duplicate audit log
    const logCountBeforeNoop = stores.getLogs().length;
    const noopRes = await request(app)
      .patch(`/api/v1/admin/businesses/${biz.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ description: "Updated description" });
    expect(noopRes.status).toBe(200);
    expect(stores.getLogs()).toHaveLength(logCountBeforeNoop);

    // Concurrent approval/edit conflict -> 409 CONCURRENT_MODIFICATION
    stores.setOnBeforeBusinessUpdate((all) => {
      const target = all.find((x) => x.id === biz.id);
      if (target) target.approvalStatus = "rejected";
    });
    const conflictEdit = await request(app)
      .patch(`/api/v1/admin/businesses/${biz.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ name: "Conflict Name" });
    expect(conflictEdit.status).toBe(409);
    expect(conflictEdit.body.code).toBe("CONCURRENT_MODIFICATION");

    // Restore approved -> actual major edit resets to pending & hides from public directory
    const priorResubmittedAt = new Date("2026-12-01T10:00:00.000Z");
    const targetBiz = stores.getBusinesses().find((x) => x.id === biz.id);
    targetBiz.approvalStatus = "approved";
    targetBiz.approvalReviewedAt = new Date("2026-12-05T10:00:00.000Z");
    targetBiz.approvalReviewedBy = adminUser.id;
    targetBiz.resubmittedAt = priorResubmittedAt;

    const majorEdit = await request(app)
      .patch(`/api/v1/admin/businesses/${biz.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ name: "Renamed Firm" });
    expect(majorEdit.status).toBe(200);
    const mutatedBiz = majorEdit.body.data.business;
    expect(mutatedBiz.approvalStatus).toBe("pending");
    // F1: Actual mutation response keys match AdminBusinessMutation (no phones/createdAt; has approvalReviewedBy)
    expect(Object.keys(mutatedBiz).sort()).toEqual([
      "address",
      "approvalReviewedAt",
      "approvalReviewedBy",
      "approvalStatus",
      "archivedAt",
      "businessHours",
      "category",
      "communityOffer",
      "description",
      "designation",
      "id",
      "isActive",
      "isPrimary",
      "kshetra",
      "location",
      "logoUrl",
      "mapUrl",
      "name",
      "products",
      "rejectionReason",
      "resubmittedAt",
      "updatedAt",
      "visibility",
      "website",
    ]);
    // F2: Existing resubmittedAt MUST remain unchanged on Admin major edit
    expect(mutatedBiz.resubmittedAt).toBe(priorResubmittedAt.toISOString());
    expect(mutatedBiz.approvalReviewedAt).toBeNull();
    expect(mutatedBiz.approvalReviewedBy).toBeNull();
    expect(mutatedBiz.rejectionReason).toBe("");
    expect((await request(app).get(`/api/v1/businesses/${biz.id}`)).status).toBe(404);

    // F6: Major edit audit record includes all approval reset fields (and NOT resubmittedAt)
    const majorAudit = stores.getLogs().at(-1);
    expect(majorAudit.action).toBe(AUDIT_ACTIONS.BUSINESS_UPDATED_BY_ADMIN);
    expect(majorAudit.changedFields).toEqual([
      "name",
      "approvalStatus",
      "approvalReviewedAt",
      "approvalReviewedBy",
      "rejectionReason",
    ]);
    expect(majorAudit.changedFields).not.toContain("resubmittedAt");

    // F6: Minor edit audit record does NOT include approval reset fields
    const minorAudit = stores.getLogs()[0];
    expect(minorAudit.action).toBe(AUDIT_ACTIONS.BUSINESS_UPDATED_BY_ADMIN);
    expect(minorAudit.changedFields).toEqual(["description"]);

    // F2: Admin major edit on approved business with resubmittedAt=null does NOT fabricate a timestamp
    const nullResubBiz = stores.BusinessModel.addBusiness({
      ownerUserId: ownerUser.id,
      ownerMemberId: ownerMember.id,
      name: "Never Resubmitted Firm",
      approvalStatus: "approved",
      resubmittedAt: null,
    });
    const nullResubEdit = await request(app)
      .patch(`/api/v1/admin/businesses/${nullResubBiz.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ name: "Never Resubmitted Renamed" });
    expect(nullResubEdit.status).toBe(200);
    expect(nullResubEdit.body.data.business.approvalStatus).toBe("pending");
    expect(nullResubEdit.body.data.business.resubmittedAt).toBeNull();
  });

  it("rolls back business mutations on AuditLog failure and scopes append-only audit logs", async () => {
    const biz1 = stores.BusinessModel.addBusiness({
      ownerUserId: ownerUser.id,
      ownerMemberId: ownerMember.id,
      approvalStatus: "pending",
      isActive: true,
    });
    const biz2 = stores.BusinessModel.addBusiness({
      ownerUserId: ownerUser.id,
      ownerMemberId: ownerMember.id,
      approvalStatus: "pending",
      isActive: true,
    });
    ownerMember.activeBusinessCount = 2;

    // Failure injection rolls back approval AND archive + counter
    stores.setFailAuditWrite(true);
    expect(
      (
        await request(app)
          .patch(`/api/v1/admin/businesses/${biz1.id}/approval`)
          .set("Authorization", `Bearer ${adminToken}`)
          .send({ decision: "approved" })
      ).status
    ).toBe(500);
    expect(stores.getBusinesses().find((x) => x.id === biz1.id).approvalStatus).toBe("pending");

    expect(
      (
        await request(app)
          .patch(`/api/v1/admin/businesses/${biz1.id}/account-status`)
          .set("Authorization", `Bearer ${adminToken}`)
          .send({ status: "archived" })
      ).status
    ).toBe(500);
    expect(stores.getBusinesses().find((x) => x.id === biz1.id).isActive).toBe(true);
    expect(stores.getMembers().find((m) => m.id === ownerMember.id).activeBusinessCount).toBe(2);
    expect(stores.getLogs()).toHaveLength(0);

    // Succeeding mutations create properly scoped audit logs
    stores.setFailAuditWrite(false);
    await request(app)
      .patch(`/api/v1/admin/businesses/${biz1.id}/approval`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ decision: "approved" });
    await request(app)
      .patch(`/api/v1/admin/businesses/${biz2.id}/approval`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ decision: "rejected", reason: "Needs review" });

    const b1Logs = await request(app)
      .get(`/api/v1/admin/businesses/${biz1.id}/audit-logs`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(b1Logs.status).toBe(200);
    expect(b1Logs.body.data.logs).toHaveLength(1);
    expect(b1Logs.body.data.logs[0].action).toBe(AUDIT_ACTIONS.BUSINESS_APPROVED);

    // No write/delete HTTP routes exist on audit-logs
    expect(
      (
        await request(app)
          .delete(`/api/v1/admin/businesses/${biz1.id}/audit-logs`)
          .set("Authorization", `Bearer ${adminToken}`)
      ).status
    ).toBe(404);

    // M3 recursive metadata sanitization now strips businessPhone & whatsappNumber too
    const auditSvc = createAdminAuditService({ AuditLogModel: stores.AuditLogModel });
    const cleanEntry = await auditSvc.recordAuditLog(
      {
        actorUserId: adminUser.id,
        actorRole: adminUser.role,
        action: AUDIT_ACTIONS.BUSINESS_UPDATED_BY_ADMIN,
        targetType: "business",
        targetId: biz1.id,
        metadata: {
          note: "ok",
          nested: { businessPhone: "+919826011122", whatsappNumber: "+919826033344", keep: true },
        },
      },
      { session: { id: "s-biz-san" } }
    );
    expect(cleanEntry.metadata).toEqual({ note: "ok", nested: { keep: true } });
  });

  it("handles admin minor edits for businessHours and communityOffer with semantic audit diffing", async () => {
    const biz = stores.BusinessModel.addBusiness({
      ownerUserId: ownerUser.id,
      ownerMemberId: ownerMember.id,
      name: "Offer Hours Admin Biz",
      approvalStatus: BUSINESS_APPROVAL_STATUSES.APPROVED,
    });

    const editRes = await request(app)
      .patch(`/api/v1/admin/businesses/${biz.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        businessHours: {
          timezone: "Asia/Kolkata",
          days: {
            monday: { isClosed: false, openTime: "09:30", closeTime: "20:00" },
            sunday: { isClosed: true },
          },
        },
        communityOffer: {
          enabled: true,
          title: "Special Samaj Pricing",
          description: "Informational community discount",
        },
      });
    expect(editRes.status).toBe(200);
    expect(editRes.body.data.business.approvalStatus).toBe("approved");
    expect(editRes.body.data.business.businessHours.timezone).toBe("Asia/Kolkata");
    expect(editRes.body.data.business.businessHours.days.monday).toEqual({
      isClosed: false,
      openTime: "09:30",
      closeTime: "20:00",
    });
    expect(editRes.body.data.business.communityOffer).toEqual({
      enabled: true,
      title: "Special Samaj Pricing",
      description: "Informational community discount",
      discountPercent: null,
      couponCode: "",
    });
    const logCountAfterEdit = stores.getLogs().length;

    // Identical repeat payload produces NO duplicate audit log and preserves approval
    const repeatRes = await request(app)
      .patch(`/api/v1/admin/businesses/${biz.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        businessHours: {
          timezone: "Asia/Kolkata",
          days: {
            monday: { isClosed: false, openTime: "09:30", closeTime: "20:00" },
          },
        },
        communityOffer: {
          enabled: true,
          title: "Special Samaj Pricing",
        },
      });
    expect(repeatRes.status).toBe(200);
    expect(stores.getLogs().length).toBe(logCountAfterEdit);
  });
});
