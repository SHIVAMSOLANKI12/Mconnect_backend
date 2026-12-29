import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../app.js";
import { validateEnv } from "../config/env.js";
import {
  BUSINESS_APPROVAL_STATUSES,
  USER_ROLES,
  USER_STATUSES,
} from "../constants/domain.js";
import { Business } from "../models/Business.js";
import { Member } from "../models/Member.js";

function createObjectId() {
  return crypto.randomBytes(12).toString("hex");
}

function getNested(obj, path) {
  return path.split(".").reduce((acc, part) => (acc == null ? undefined : acc[part]), obj);
}

function matchCond(doc, cond = {}) {
  for (const [key, expected] of Object.entries(cond)) {
    const actual = key === "_id" ? doc.id : getNested(doc, key);
    if (expected && typeof expected === "object" && !(expected instanceof Date)) {
      if ("$in" in expected) {
        if (!expected.$in.includes(actual)) return false;
        continue;
      }
      if ("$gt" in expected && !(actual > expected.$gt)) return false;
      if ("$lt" in expected && !(actual < expected.$lt)) return false;
      if ("$ne" in expected && actual === expected.$ne) return false;
      if ("$gt" in expected || "$lt" in expected || "$ne" in expected) continue;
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
    for (const [path, delta] of Object.entries(update.$inc)) {
      doc[path] = (doc[path] || 0) + delta;
    }
  }
  if (update.$set) {
    for (const [path, val] of Object.entries(update.$set)) {
      if (path.includes(".")) {
        const parts = path.split(".");
        let cursor = doc;
        for (let i = 0; i < parts.length - 1; i += 1) {
          const part = parts[i];
          if (!cursor[part] || typeof cursor[part] !== "object") cursor[part] = {};
          cursor = cursor[part];
        }
        cursor[parts[parts.length - 1]] = cloneDeep(val);
      } else {
        doc[path] = cloneDeep(val);
      }
    }
  }
  if (update.$unset) {
    for (const path of Object.keys(update.$unset)) {
      delete doc[path];
    }
  }
}

/**
 * Isolated in-memory stores with serialized transactions (mirrors MongoDB per-document
 * write-lock serialization inside `session.withTransaction` + atomic rollback).
 */
function createBusinessStores() {
  let users = [];
  let members = [];
  let businesses = [];

  let failNextBusinessCreate = false;
  let onBeforeMinorFallback = null;
  let txQueue = Promise.resolve();
  let memberUpdateCalls = [];
  let txOpLog = [];
  let lastTxSession = null;

  const stripHiddenMemberFields = (doc, includeActiveCount = false) => {
    if (!doc) return null;
    const copy = cloneDeep(doc);
    if (!includeActiveCount) {
      delete copy.activeBusinessCount;
    }
    return copy;
  };

  const wrapQuery = (result) => ({
    session() {
      return wrapQuery(result);
    },
    select() {
      return wrapQuery(result);
    },
    sort(sortSpec) {
      if (!Array.isArray(result)) return wrapQuery(result);
      const [[field, dir]] = Object.entries(sortSpec);
      const sorted = [...result].sort((a, b) => {
        const av = a[field] instanceof Date ? a[field].getTime() : a[field] ?? "";
        const bv = b[field] instanceof Date ? b[field].getTime() : b[field] ?? "";
        if (av < bv) return -1 * dir;
        if (av > bv) return 1 * dir;
        return a.id < b.id ? -1 * dir : 1 * dir;
      });
      return wrapQuery(sorted);
    },
    skip(n) {
      return wrapQuery(Array.isArray(result) ? result.slice(n) : result);
    },
    limit(n) {
      return wrapQuery(Array.isArray(result) ? result.slice(0, n) : result);
    },
    then(resolve, reject) {
      return Promise.resolve(result).then(resolve, reject);
    },
  });

  function runInTransaction(work) {
    // Serialize transactions just like MongoDB's per-member document write lock + retry
    const exec = txQueue.then(async () => {
      const session = { id: `txn-${crypto.randomBytes(3).toString("hex")}` };
      lastTxSession = session;
      txOpLog = [];
      const snapMembers = members.map(cloneDeep);
      const snapBusinesses = businesses.map(cloneDeep);
      try {
        return await work(session);
      } catch (err) {
        members = snapMembers;
        businesses = snapBusinesses;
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
        mobile: overrides.mobile || "+919826000000",
        role: overrides.role || USER_ROLES.COMMUNITY_MEMBER,
        status: overrides.status || USER_STATUSES.ACTIVE,
        emailVerifiedAt:
          overrides.emailVerifiedAt === undefined ? new Date() : overrides.emailVerifiedAt,
        mobileVerifiedAt: overrides.mobileVerifiedAt ?? null,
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
        fullName: overrides.fullName || "Owner Name",
        gotra: overrides.gotra || "Kabra",
        kshetra: overrides.kshetra || "Annapurna",
        mobile: overrides.mobile || "+919826099999",
        homeAddress: overrides.homeAddress || "Private Home Address",
        business: overrides.business || {
          name: "Legacy Embedded Firm",
          category: "Textiles & Garments",
        },
        approvalStatus: overrides.approvalStatus || "approved",
        activeBusinessCount: overrides.activeBusinessCount ?? 0,
      };
      members.push(doc);
      return doc;
    },
    findOne(query) {
      let currentSession = null;
      const chain = {
        session(s) {
          currentSession = s;
          return chain;
        },
        select() {
          return chain;
        },
        then(resolve, reject) {
          if (currentSession) {
            txOpLog.push({ op: "Member.findOne", session: currentSession });
          }
          const found = members.find((m) => matchCond(m, query)) || null;
          return Promise.resolve(stripHiddenMemberFields(found, false)).then(resolve, reject);
        },
      };
      return chain;
    },
    findOneAndUpdate(query, update, opts = {}) {
      let includeActiveCount = false;
      const chain = {
        select(proj) {
          if (typeof proj === "string" && proj.includes("+activeBusinessCount")) {
            includeActiveCount = true;
          }
          return chain;
        },
        then(resolve, reject) {
          memberUpdateCalls.push({ query, update, session: opts.session, includeActiveCount });
          if (opts.session) {
            txOpLog.push({ op: "Member.findOneAndUpdate", session: opts.session });
          }
          const found = members.find((m) => matchCond(m, query));
          if (!found) return Promise.resolve(null).then(resolve, reject);
          applyUpdate(found, update);
          // Accurately mirror Mongoose `select: false` unless explicitly selected
          return Promise.resolve(stripHiddenMemberFields(found, includeActiveCount)).then(
            resolve,
            reject
          );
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
        name: overrides.name || "Seed Business",
        designation: overrides.designation || "",
        category: overrides.category || "Textiles & Garments",
        kshetra: overrides.kshetra || "Annapurna",
        description: overrides.description || "",
        address: overrides.address || "",
        mapUrl: overrides.mapUrl || "",
        website: overrides.website || "",
        logoUrl: overrides.logoUrl || "",
        products: overrides.products || [],
        businessPhone: overrides.businessPhone,
        whatsappNumber: overrides.whatsappNumber,
        visibility: {
          showBusinessPhone: false,
          showWhatsappNumber: false,
          showAddress: true,
          ...(overrides.visibility || {}),
        },
        isPrimary: overrides.isPrimary ?? false,
        isActive: overrides.isActive ?? true,
        archivedAt: overrides.archivedAt ?? null,
        approvalStatus: overrides.approvalStatus || BUSINESS_APPROVAL_STATUSES.PENDING,
        approvalReviewedAt: overrides.approvalReviewedAt ?? null,
        approvalReviewedBy: overrides.approvalReviewedBy ?? null,
        rejectionReason: overrides.rejectionReason || "",
        resubmittedAt: overrides.resubmittedAt ?? null,
        qrCodeValue: overrides.qrCodeValue,
        migratedFromMemberId: overrides.migratedFromMemberId,
        createdAt: now,
        updatedAt: now,
      };
      businesses.push(doc);
      return doc;
    },
    async create(docs) {
      if (failNextBusinessCreate) {
        failNextBusinessCreate = false;
        throw new Error("Simulated Business insert failure");
      }
      const created = docs.map((payload) => this.addBusiness(payload));
      return created;
    },
    find(query = {}) {
      return wrapQuery(businesses.filter((b) => matchCond(b, query)).map(cloneDeep));
    },
    findOne(query = {}) {
      const found = businesses.find((b) => matchCond(b, query));
      return wrapQuery(found ? cloneDeep(found) : null);
    },
    countDocuments(query = {}) {
      return wrapQuery(businesses.filter((b) => matchCond(b, query)).length);
    },
    findOneAndUpdate(query, update, opts = {}) {
      // Optional hook to simulate a concurrent Admin approval between step 1 and step 2
      if (
        typeof onBeforeMinorFallback === "function" &&
        query.approvalStatus?.$in
      ) {
        const hook = onBeforeMinorFallback;
        onBeforeMinorFallback = null;
        hook(businesses);
      }
      if (opts.session) {
        txOpLog.push({ op: "Business.findOneAndUpdate", session: opts.session });
      }
      const found = businesses.find((b) => matchCond(b, query));
      if (!found) return wrapQuery(null);
      applyUpdate(found, update);
      found.updatedAt = new Date();
      return wrapQuery(cloneDeep(found));
    },
  };

  return {
    getUsers: () => users,
    getMembers: () => members,
    getBusinesses: () => businesses,
    getMemberUpdateCalls: () => memberUpdateCalls,
    clearMemberUpdateCalls: () => {
      memberUpdateCalls = [];
    },
    getTxOpLog: () => txOpLog,
    getLastTxSession: () => lastTxSession,
    setFailNextBusinessCreate: (val) => {
      failNextBusinessCreate = val;
    },
    setOnBeforeMinorFallback: (fn) => {
      onBeforeMinorFallback = fn;
    },
    UserModel,
    MemberModel,
    BusinessModel,
    runInTransaction,
  };
}

describe("Phase 4.2 – Business Model & Owner APIs", () => {
  const baseEnv = {
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    API_PREFIX: "/api/v1",
    JWT_ACCESS_SECRET: "test_access_secret_at_least_32_characters_long",
    JWT_REFRESH_SECRET: "test_refresh_secret_at_least_32_characters_long",
    JWT_ISSUER: "mconnect-api",
    JWT_AUDIENCE: "mconnect-client",
    RATE_LIMIT_MAX: "500",
    BUSINESS_OWNER_READ_RATE_LIMIT_MAX: "120",
    BUSINESS_WRITE_RATE_LIMIT_MAX: "50",
    MAX_ACTIVE_BUSINESSES_PER_MEMBER: "10",
    SWAGGER_ENABLED: "false",
  };

  let stores;
  let ownerUser;
  let ownerMember;
  let ownerToken;
  let app;

  function signToken(user) {
    return jwt.sign(
      { sub: user.id, role: user.role, typ: "access" },
      baseEnv.JWT_ACCESS_SECRET,
      { algorithm: "HS256", issuer: baseEnv.JWT_ISSUER, audience: baseEnv.JWT_AUDIENCE, expiresIn: "15m" }
    );
  }

  const validPayload = (overrides = {}) => ({
    name: "Laddha Silk Emporium",
    designation: "Founder & Partner",
    category: "Textiles & Garments",
    kshetra: "Annapurna",
    description: "Wholesale Chanderi & Maheshwari sarees",
    address: "Shop 24, M.T. Cloth Market, Indore",
    mapUrl: "https://maps.google.com/?q=Indore",
    website: "https://example.com",
    logoUrl: "https://example.com/logo.png",
    products: ["Silk Saree", "silk saree", "Handloom"],
    businessPhone: "98260 11122",
    whatsappNumber: "+91 98260-33344",
    ...overrides,
  });

  beforeEach(() => {
    stores = createBusinessStores();
    ownerUser = stores.UserModel.addUser({
      email: "owner@example.com",
      mobile: "+919826099999",
      role: USER_ROLES.COMMUNITY_MEMBER,
    });
    ownerMember = stores.MemberModel.addMember(ownerUser.id, {
      mobile: "+919826099999",
      homeAddress: "Secret Home 42",
    });
    ownerToken = signToken(ownerUser);

    app = createApp(validateEnv(baseEnv), {
      UserModel: stores.UserModel,
      MemberModel: stores.MemberModel,
      BusinessModel: stores.BusinessModel,
      runInTransaction: stores.runInTransaction,
    });
  });

  it("enforces authentication, verified email, and blocked account checks", async () => {
    expect((await request(app).post("/api/v1/businesses").send(validPayload())).status).toBe(401);

    const unverified = stores.UserModel.addUser({ emailVerifiedAt: null });
    const unvRes = await request(app)
      .post("/api/v1/businesses")
      .set("Authorization", `Bearer ${signToken(unverified)}`)
      .send(validPayload());
    expect(unvRes.status).toBe(403);
    expect(unvRes.body.code).toBe("EMAIL_VERIFICATION_REQUIRED");

    const blocked = stores.UserModel.addUser({ status: USER_STATUSES.BLOCKED });
    const blkRes = await request(app)
      .get("/api/v1/businesses/mine")
      .set("Authorization", `Bearer ${signToken(blocked)}`);
    expect(blkRes.status).toBe(403);
    expect(blkRes.body.code).toBe("ACCOUNT_BLOCKED");
  });

  it("lets community_member create a pending business without role upgrade and derives ownership from JWT/DB", async () => {
    const res = await request(app)
      .post("/api/v1/businesses")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send(validPayload());

    expect(res.status).toBe(201);
    const b = res.body.data.business;
    expect(b.name).toBe("Laddha Silk Emporium");
    expect(b.approvalStatus).toBe("pending");
    expect(b.isActive).toBe(true);
    expect(b.isPrimary).toBe(false);
    expect(b.products).toEqual(["Silk Saree", "Handloom"]); // case-insensitive dedupe
    expect(b.businessPhone).toBe("+919826011122");
    expect(b.whatsappNumber).toBe("+919826033344");
    expect(b.visibility).toEqual({
      showBusinessPhone: false,
      showWhatsappNumber: false,
      showAddress: true,
    });

    // Role stays unchanged (community_member)
    expect(stores.getUsers().find((u) => u.id === ownerUser.id).role).toBe(
      USER_ROLES.COMMUNITY_MEMBER
    );

    // DB stores server-derived ownership; response never leaks owner/internal/personal fields
    const saved = stores.getBusinesses()[0];
    expect(saved.ownerUserId).toBe(ownerUser.id);
    expect(saved.ownerMemberId.toString()).toBe(ownerMember.id);
    expect(b.ownerUserId).toBeUndefined();
    expect(b.ownerMemberId).toBeUndefined();
    expect(b.approvalReviewedBy).toBeUndefined();
    expect(b.migratedFromMemberId).toBeUndefined();
    expect(b.qrCodeValue).toBeUndefined();
    expect(b.email).toBeUndefined();
    expect(b.mobile).toBeUndefined();
    expect(b.homeAddress).toBeUndefined();

    // Existing Member.business legacy subdocument stays untouched
    expect(stores.getMembers()[0].business.name).toBe("Legacy Embedded Firm");
  });

  it("returns 404 MEMBER_PROFILE_REQUIRED when user has no Member profile yet", async () => {
    const noMemberUser = stores.UserModel.addUser();
    const res = await request(app)
      .post("/api/v1/businesses")
      .set("Authorization", `Bearer ${signToken(noMemberUser)}`)
      .send(validPayload());

    expect(res.status).toBe(404);
    expect(res.body.code).toBe("MEMBER_PROFILE_REQUIRED");
  });

  it("rejects mass-assignment fields, dangerous Mongo operators, and invalid inputs", async () => {
    const forbiddenPayloads = [
      { ...validPayload(), ownerUserId: createObjectId() },
      { ...validPayload(), ownerMemberId: createObjectId() },
      { ...validPayload(), userId: createObjectId() },
      { ...validPayload(), memberId: createObjectId() },
      { ...validPayload(), role: "directory_admin" },
      { ...validPayload(), approvalStatus: "approved" },
      { ...validPayload(), rejectionReason: "bypass" },
      { ...validPayload(), approvalReviewedBy: createObjectId() },
      { ...validPayload(), approvalReviewedAt: "2026-01-01T00:00:00.000Z" },
      { ...validPayload(), isActive: false },
      { ...validPayload(), isPrimary: true },
      { ...validPayload(), qrCodeValue: "MCONNECT:SHOP:FAKE" },
      { ...validPayload(), migratedFromMemberId: createObjectId() },
      { ...validPayload(), category: "Unknown Category" },
      { ...validPayload(), kshetra: "Unknown Kshetra" },
      { ...validPayload(), website: "javascript:alert(1)" },
      { ...validPayload(), website: "https://user:pass@example.com" },
      { ...validPayload(), logoUrl: "ftp://example.com/logo.png" },
      { ...validPayload(), mapUrl: "https://admin:secret@maps.google.com" },
      { ...validPayload(), businessPhone: "12345" },
      { ...validPayload(), whatsappNumber: "invalid" },
      {
        ...validPayload(),
        products: Array.from({ length: 31 }, (_, i) => `Product ${i + 1}`),
      },
    ];

    for (const payload of forbiddenPayloads) {
      const res = await request(app)
        .post("/api/v1/businesses")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send(payload);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("VALIDATION_ERROR");
    }

    const injectionRes = await request(app)
      .post("/api/v1/businesses")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ ...validPayload(), $ne: "hack" });
    expect(injectionRes.status).toBe(400);
    expect(injectionRes.body.code).toBe("INVALID_INPUT_KEY");

    // Unknown query parameter rejected on /mine
    const badQuery = await request(app)
      .get("/api/v1/businesses/mine?ownerUserId=" + createObjectId())
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(badQuery.status).toBe(400);
    expect(badQuery.body.code).toBe("VALIDATION_ERROR");
  });

  it("enforces strict ownership isolation (cross-owner attempts return 404)", async () => {
    const otherUser = stores.UserModel.addUser();
    const otherMember = stores.MemberModel.addMember(otherUser.id);
    const otherBiz = stores.BusinessModel.addBusiness({
      ownerUserId: otherUser.id,
      ownerMemberId: otherMember.id,
      name: "Other User Business",
      approvalStatus: "rejected",
      rejectionReason: "Secret reason",
    });

    const listRes = await request(app)
      .get("/api/v1/businesses/mine")
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.data.businesses).toHaveLength(0);

    expect(
      (
        await request(app)
          .get(`/api/v1/businesses/mine/${otherBiz.id}`)
          .set("Authorization", `Bearer ${ownerToken}`)
      ).status
    ).toBe(404);
    expect(
      (
        await request(app)
          .patch(`/api/v1/businesses/mine/${otherBiz.id}`)
          .set("Authorization", `Bearer ${ownerToken}`)
          .send({ description: "hijack" })
      ).status
    ).toBe(404);
    expect(
      (
        await request(app)
          .post(`/api/v1/businesses/mine/${otherBiz.id}/resubmit`)
          .set("Authorization", `Bearer ${ownerToken}`)
      ).status
    ).toBe(404);
    expect(
      (
        await request(app)
          .delete(`/api/v1/businesses/mine/${otherBiz.id}`)
          .set("Authorization", `Bearer ${ownerToken}`)
      ).status
    ).toBe(404);
  });

  it("handles partial updates, major-field re-moderation, minor-field preservation, and concurrent approval race", async () => {
    const biz = stores.BusinessModel.addBusiness({
      ownerUserId: ownerUser.id,
      ownerMemberId: ownerMember.id,
      name: "Approved Firm",
      designation: "Owner",
      description: "Initial desc",
      address: "Old Address",
      businessPhone: "+919826011122",
      whatsappNumber: "+919826033344",
      approvalStatus: "approved",
      approvalReviewedAt: new Date(),
      approvalReviewedBy: createObjectId(),
      visibility: { showBusinessPhone: false, showWhatsappNumber: true, showAddress: true },
    });

    // Minor edit preserves approved status and sibling fields
    const minorRes = await request(app)
      .patch(`/api/v1/businesses/mine/${biz.id}`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        description: "Updated desc",
        designation: "Managing Partner",
        logoUrl: "https://example.com/new-logo.png",
        visibility: { showBusinessPhone: true },
      });
    expect(minorRes.status).toBe(200);
    expect(minorRes.body.data.business.approvalStatus).toBe("approved");
    expect(minorRes.body.data.business.description).toBe("Updated desc");
    expect(minorRes.body.data.business.visibility).toEqual({
      showBusinessPhone: true,
      showWhatsappNumber: true,
      showAddress: true,
    });

    // Clearing businessPhone with null unsets it cleanly without touching whatsappNumber
    const clearPhone = await request(app)
      .patch(`/api/v1/businesses/mine/${biz.id}`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ businessPhone: null });
    expect(clearPhone.status).toBe(200);
    expect(clearPhone.body.data.business.businessPhone).toBeNull();
    expect(clearPhone.body.data.business.whatsappNumber).toBe("+919826033344");
    expect(clearPhone.body.data.business.approvalStatus).toBe("approved");

    // Major edit on approved business resets status -> pending & clears review metadata
    const majorRes = await request(app)
      .patch(`/api/v1/businesses/mine/${biz.id}`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ name: "Renamed Firm" });
    expect(majorRes.status).toBe(200);
    expect(majorRes.body.data.business.approvalStatus).toBe("pending");
    expect(majorRes.body.data.business.approvalReviewedAt).toBeNull();
    expect(majorRes.body.data.business.resubmittedAt).toBeTruthy();

    // Test every major field triggers reset when approved
    for (const majorPatch of [
      { category: "Electronics & IT" },
      { address: "New Market Address" },
      { products: ["Laptops"] },
      { website: "https://newsite.example.com" },
      { mapUrl: "https://maps.google.com/?q=new" },
    ]) {
      const target = stores.getBusinesses().find((x) => x.id === biz.id);
      target.approvalStatus = "approved";
      const res = await request(app)
        .patch(`/api/v1/businesses/mine/${biz.id}`)
        .set("Authorization", `Bearer ${ownerToken}`)
        .send(majorPatch);
      expect(res.status).toBe(200);
      expect(res.body.data.business.approvalStatus).toBe("pending");
    }

    // Concurrent approval race: pending becomes approved between conditional step 1 & step 2 -> 409
    stores.setOnBeforeMinorFallback((all) => {
      const target = all.find((x) => x.id === biz.id);
      if (target) target.approvalStatus = "approved";
    });
    const raceRes = await request(app)
      .patch(`/api/v1/businesses/mine/${biz.id}`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ name: "Race Edit" });
    expect(raceRes.status).toBe(409);
    expect(raceRes.body.code).toBe("CONCURRENT_MODIFICATION");
    expect(stores.getBusinesses().find((x) => x.id === biz.id).name).not.toBe("Race Edit");
  });

  it("handles resubmission, soft archive, includeArchived filtering, and idempotency", async () => {
    const biz = stores.BusinessModel.addBusiness({
      ownerUserId: ownerUser.id,
      ownerMemberId: ownerMember.id,
      approvalStatus: "rejected",
      rejectionReason: "Incomplete address",
      approvalReviewedAt: new Date(),
      approvalReviewedBy: createObjectId(),
    });
    ownerMember.activeBusinessCount = 1;

    // Rejected -> pending succeeds
    const resubOk = await request(app)
      .post(`/api/v1/businesses/mine/${biz.id}/resubmit`)
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(resubOk.status).toBe(200);
    expect(resubOk.body.data.business.approvalStatus).toBe("pending");
    expect(resubOk.body.data.business.rejectionReason).toBe("");
    expect(resubOk.body.data.business.approvalReviewedAt).toBeNull();
    expect(resubOk.body.data.business.resubmittedAt).toBeTruthy();

    // Pending cannot resubmit -> 409
    const resubPending = await request(app)
      .post(`/api/v1/businesses/mine/${biz.id}/resubmit`)
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(resubPending.status).toBe(409);
    expect(resubPending.body.code).toBe("INVALID_APPROVAL_TRANSITION");

    // Soft archive sets isActive=false without deleting document
    const arch1 = await request(app)
      .delete(`/api/v1/businesses/mine/${biz.id}`)
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(arch1.status).toBe(200);
    expect(arch1.body.data.business.isActive).toBe(false);
    expect(arch1.body.data.business.archivedAt).toBeTruthy();
    expect(stores.getBusinesses()).toHaveLength(1);
    expect(stores.getMembers()[0].activeBusinessCount).toBe(0);

    // Repeated archive is safe & does not double-decrement
    const arch2 = await request(app)
      .delete(`/api/v1/businesses/mine/${biz.id}`)
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(arch2.status).toBe(200);
    expect(arch2.body.message).toMatch(/already archived/i);
    expect(stores.getMembers()[0].activeBusinessCount).toBe(0);

    // Excluded by default, included with includeArchived=true
    const listDefault = await request(app)
      .get("/api/v1/businesses/mine")
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(listDefault.body.data.businesses).toHaveLength(0);

    const listAll = await request(app)
      .get("/api/v1/businesses/mine?includeArchived=true")
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(listAll.body.data.businesses).toHaveLength(1);
    expect(listAll.body.data.businesses[0].isActive).toBe(false);
  });

  it("enforces max 10 active businesses strictly under sequential, archived-slot reuse, concurrent creates, and failed insert rollback", async () => {
    // Seed 8 active businesses
    for (let i = 1; i <= 8; i++) {
      await request(app)
        .post("/api/v1/businesses")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send(validPayload({ name: `Business ${i}` }));
    }
    expect(stores.getMembers()[0].activeBusinessCount).toBe(8);

    // Fire 5 CONCURRENT creates when 8 exist -> exactly 2 succeed (total 10), 3 fail with 409
    const concurrentResults = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        request(app)
          .post("/api/v1/businesses")
          .set("Authorization", `Bearer ${ownerToken}`)
          .send(validPayload({ name: `Concurrent ${i + 1}` }))
      )
    );
    const statuses = concurrentResults.map((r) => r.status).sort();
    expect(statuses).toEqual([201, 201, 409, 409, 409]);
    for (const r of concurrentResults.filter((x) => x.status === 409)) {
      expect(r.body.code).toBe("BUSINESS_LIMIT_REACHED");
    }
    expect(stores.getBusinesses().filter((b) => b.isActive)).toHaveLength(10);
    expect(stores.getMembers()[0].activeBusinessCount).toBe(10);

    // Archive 1 -> slot becomes available
    const firstId = stores.getBusinesses()[0].id;
    const archRes = await request(app)
      .delete(`/api/v1/businesses/mine/${firstId}`)
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(archRes.status).toBe(200);
    expect(stores.getMembers()[0].activeBusinessCount).toBe(9);

    // Simulate insert failure -> activeBusinessCount reservation MUST roll back to 9
    stores.setFailNextBusinessCreate(true);
    const failedCreate = await request(app)
      .post("/api/v1/businesses")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send(validPayload({ name: "Should Rollback" }));
    expect(failedCreate.status).toBe(500);
    expect(stores.getMembers()[0].activeBusinessCount).toBe(9);

    // Reuse freed slot -> succeeds and brings active back to 10
    const reused = await request(app)
      .post("/api/v1/businesses")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send(validPayload({ name: "Reused Slot Firm" }));
    expect(reused.status).toBe(201);
    expect(stores.getBusinesses().filter((b) => b.isActive)).toHaveLength(10);
    expect(stores.getMembers()[0].activeBusinessCount).toBe(10);
  });

  it("enforces Mongoose model toJSON privacy stripping and safe URL validation", () => {
    const doc = new Business({
      ownerUserId: createObjectId(),
      ownerMemberId: createObjectId(),
      name: "Schema Test Firm",
      category: "Textiles & Garments",
      kshetra: "Annapurna",
      businessPhone: "+919826011122",
      whatsappNumber: "+919826033344",
      approvalReviewedBy: createObjectId(),
      migratedFromMemberId: createObjectId(),
      qrCodeValue: "MCONNECT:SHOP:123",
    });
    expect(doc.validateSync()).toBeUndefined();

    const json = doc.toJSON();
    expect(json.id).toBeTruthy();
    expect(json._id).toBeUndefined();
    expect(json.ownerUserId).toBeUndefined();
    expect(json.ownerMemberId).toBeUndefined();
    expect(json.businessPhone).toBeUndefined();
    expect(json.whatsappNumber).toBeUndefined();
    expect(json.approvalReviewedBy).toBeUndefined();
    expect(json.migratedFromMemberId).toBeUndefined();
    expect(json.qrCodeValue).toBeUndefined();

    // Mongoose-level URL validator rejects embedded credentials and non-HTTP schemes
    const badCreds = new Business({
      ownerUserId: createObjectId(),
      ownerMemberId: createObjectId(),
      name: "Bad URL Firm",
      category: "Textiles & Garments",
      kshetra: "Annapurna",
      website: "https://user:pass@example.com",
      logoUrl: "javascript:alert(1)",
    });
    const validationErr = badCreds.validateSync();
    expect(validationErr?.errors?.website).toBeDefined();
    expect(validationErr?.errors?.logoUrl).toBeDefined();
  });

  it("M1: selects +activeBusinessCount and performs NO unnecessary extra reconciliation write", async () => {
    stores.clearMemberUpdateCalls();
    const res = await request(app)
      .post("/api/v1/businesses")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send(validPayload({ name: "Single Write Firm" }));

    expect(res.status).toBe(201);
    const calls = stores.getMemberUpdateCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0].includeActiveCount).toBe(true);
    expect(calls[0].update).toEqual({ $inc: { activeBusinessCount: 1 } });
    expect(stores.getMembers()[0].activeBusinessCount).toBe(1);
  });

  it("M2: archiveMyBusiness locks Member -> Business in same transaction session and reconciles drift", async () => {
    const biz = stores.BusinessModel.addBusiness({
      ownerUserId: ownerUser.id,
      ownerMemberId: ownerMember.id,
      name: "Lock Order Firm",
    });
    ownerMember.activeBusinessCount = 1;

    const archRes = await request(app)
      .delete(`/api/v1/businesses/mine/${biz.id}`)
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(archRes.status).toBe(200);
    expect(stores.getMembers()[0].activeBusinessCount).toBe(0);

    const txOps = stores.getTxOpLog();
    const txSession = stores.getLastTxSession();
    expect(txOps.map((x) => x.op)).toEqual([
      "Member.findOne",
      "Member.findOneAndUpdate",
      "Business.findOneAndUpdate",
    ]);
    for (const op of txOps) {
      expect(op.session).toBe(txSession);
    }

    // Drift case: activeBusinessCount stuck at 0 while 2 active businesses exist -> reconciles to 1
    const b2 = stores.BusinessModel.addBusiness({
      ownerUserId: ownerUser.id,
      ownerMemberId: ownerMember.id,
      name: "Drift Biz 1",
    });
    stores.BusinessModel.addBusiness({
      ownerUserId: ownerUser.id,
      ownerMemberId: ownerMember.id,
      name: "Drift Biz 2",
    });
    ownerMember.activeBusinessCount = 0;

    const driftArch = await request(app)
      .delete(`/api/v1/businesses/mine/${b2.id}`)
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(driftArch.status).toBe(200);
    expect(stores.getMembers()[0].activeBusinessCount).toBe(1);

    // Non-existent ID rolls back speculative decrement cleanly
    const missingArch = await request(app)
      .delete(`/api/v1/businesses/mine/${createObjectId()}`)
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(missingArch.status).toBe(404);
    expect(stores.getMembers()[0].activeBusinessCount).toBe(1);
  });

  it("M3: resets approved -> pending ONLY on actual semantic major-field changes", async () => {
    const biz = stores.BusinessModel.addBusiness({
      ownerUserId: ownerUser.id,
      ownerMemberId: ownerMember.id,
      name: "Laddha Silk Emporium",
      designation: "Owner",
      category: "Textiles & Garments",
      kshetra: "Annapurna",
      description: "Initial desc",
      address: "Shop 24, Indore",
      mapUrl: "https://maps.google.com/?q=Indore",
      website: "https://example.com",
      logoUrl: "https://example.com/logo.png",
      products: ["Silk Saree", "Handloom"],
      approvalStatus: "approved",
      approvalReviewedAt: new Date(),
    });

    // 1. Full-form PATCH with unchanged major fields -> MUST stay approved
    const fullFormSame = await request(app)
      .patch(`/api/v1/businesses/mine/${biz.id}`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        name: "Laddha Silk Emporium",
        category: "Textiles & Garments",
        address: "Shop 24, Indore",
        mapUrl: "https://maps.google.com/?q=Indore",
        website: "https://example.com",
        // Case-insensitive + reordered products => semantically unchanged
        products: ["handloom", "SILK SAREE"],
        description: "Updated via full form",
      });
    expect(fullFormSame.status).toBe(200);
    expect(fullFormSame.body.data.business.approvalStatus).toBe("approved");
    expect(fullFormSame.body.data.business.description).toBe("Updated via full form");
    expect(fullFormSame.body.data.business.resubmittedAt).toBeNull();

    // 2. Description-only PATCH -> MUST stay approved
    const descOnly = await request(app)
      .patch(`/api/v1/businesses/mine/${biz.id}`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ description: "Minor description tweak" });
    expect(descOnly.status).toBe(200);
    expect(descOnly.body.data.business.approvalStatus).toBe("approved");

    // 3. Actual name change -> resets to pending
    const nameChange = await request(app)
      .patch(`/api/v1/businesses/mine/${biz.id}`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ name: "Laddha Grand Emporium" });
    expect(nameChange.status).toBe(200);
    expect(nameChange.body.data.business.approvalStatus).toBe("pending");

    // 4. Actual category change -> resets to pending
    stores.getBusinesses().find((x) => x.id === biz.id).approvalStatus = "approved";
    const catChange = await request(app)
      .patch(`/api/v1/businesses/mine/${biz.id}`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ category: "Jewellery & Gems" });
    expect(catChange.status).toBe(200);
    expect(catChange.body.data.business.approvalStatus).toBe("pending");

    // 5. Actual products change -> resets to pending
    stores.getBusinesses().find((x) => x.id === biz.id).approvalStatus = "approved";
    const prodChange = await request(app)
      .patch(`/api/v1/businesses/mine/${biz.id}`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ products: ["Silk Saree", "Handloom", "Cotton Kurtis"] });
    expect(prodChange.status).toBe(200);
    expect(prodChange.body.data.business.approvalStatus).toBe("pending");

    // 6. Concurrent approval/update conflict -> 409 CONCURRENT_MODIFICATION
    stores.setOnBeforeMinorFallback((all) => {
      const target = all.find((x) => x.id === biz.id);
      if (target) target.approvalStatus = "approved";
    });
    const conflictRes = await request(app)
      .patch(`/api/v1/businesses/mine/${biz.id}`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ name: "Concurrent Name Edit" });
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body.code).toBe("CONCURRENT_MODIFICATION");
  });

  it("M4: enforces trimmed, non-empty, length-limited, max-30, case-insensitively deduped products at Mongoose level", () => {
    const base = {
      ownerUserId: createObjectId(),
      ownerMemberId: createObjectId(),
      name: "Model Validation Firm",
      category: "Textiles & Garments",
      kshetra: "Annapurna",
    };

    // Trims & deduplicates case-insensitively
    const dedupedDoc = new Business({
      ...base,
      products: ["  Silk Saree  ", "silk saree", "Handloom"],
    });
    expect(dedupedDoc.validateSync()).toBeUndefined();
    expect(dedupedDoc.products).toEqual(["Silk Saree", "Handloom"]);

    // Rejects empty string & whitespace-only entries
    expect(new Business({ ...base, products: [""] }).validateSync()?.errors?.products).toBeDefined();
    expect(new Business({ ...base, products: ["   "] }).validateSync()?.errors?.products).toBeDefined();

    // Rejects product longer than 80 chars
    expect(
      new Business({ ...base, products: ["x".repeat(81)] }).validateSync()?.errors?.products
    ).toBeDefined();

    // Rejects > 30 products even when duplicates exist (matches Zod .max(30) before transform)
    const oversized = Array.from({ length: 31 }, (_, i) => (i === 30 ? "Product 1" : `Product ${i + 1}`));
    expect(new Business({ ...base, products: oversized }).validateSync()?.errors?.products).toBeDefined();
  });

  it("enforces separate business owner read and write rate limits", async () => {
    const limitedApp = createApp(
      validateEnv({
        ...baseEnv,
        BUSINESS_OWNER_READ_RATE_LIMIT_MAX: "2",
        BUSINESS_WRITE_RATE_LIMIT_MAX: "1",
      }),
      {
        UserModel: stores.UserModel,
        MemberModel: stores.MemberModel,
        BusinessModel: stores.BusinessModel,
        runInTransaction: stores.runInTransaction,
      }
    );

    expect(
      (
        await request(limitedApp)
          .get("/api/v1/businesses/mine")
          .set("Authorization", `Bearer ${ownerToken}`)
      ).status
    ).toBe(200);
    expect(
      (
        await request(limitedApp)
          .get("/api/v1/businesses/mine")
          .set("Authorization", `Bearer ${ownerToken}`)
      ).status
    ).toBe(200);
    const readBlocked = await request(limitedApp)
      .get("/api/v1/businesses/mine")
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(readBlocked.status).toBe(429);
    expect(readBlocked.body.code).toBe("RATE_LIMIT_EXCEEDED");

    expect(
      (
        await request(limitedApp)
          .post("/api/v1/businesses")
          .set("Authorization", `Bearer ${ownerToken}`)
          .send(validPayload({ name: "First Allowed" }))
      ).status
    ).toBe(201);
    const writeBlocked = await request(limitedApp)
      .post("/api/v1/businesses")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send(validPayload({ name: "Second Blocked" }));
    expect(writeBlocked.status).toBe(429);
    expect(writeBlocked.body.code).toBe("RATE_LIMIT_EXCEEDED");
  });

  it("supports businessHours (overnight, closed days, partial day merge, validation, null default) as minor edits", async () => {
    // Missing hours stay null (never treated as closed)
    const created = await request(app)
      .post("/api/v1/businesses")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send(validPayload({ name: "Hours Test Biz" }));
    expect(created.status).toBe(201);
    const bizId = created.body.data.business.id;
    expect(created.body.data.business.businessHours).toBeNull();
    expect(created.body.data.business.communityOffer).toEqual({
      enabled: false,
      title: "",
      description: "",
      discountPercent: null,
      couponCode: "",
    });

    // Rejects invalid time format, identical open/close, closed day with times, unknown day, wrong timezone
    expect(
      (
        await request(app)
          .patch(`/api/v1/businesses/mine/${bizId}`)
          .set("Authorization", `Bearer ${ownerToken}`)
          .send({
            businessHours: {
              days: { monday: { isClosed: false, openTime: "25:00", closeTime: "20:00" } },
            },
          })
      ).status
    ).toBe(400);

    expect(
      (
        await request(app)
          .patch(`/api/v1/businesses/mine/${bizId}`)
          .set("Authorization", `Bearer ${ownerToken}`)
          .send({
            businessHours: {
              days: { monday: { isClosed: false, openTime: "10:00", closeTime: "10:00" } },
            },
          })
      ).status
    ).toBe(400);

    expect(
      (
        await request(app)
          .patch(`/api/v1/businesses/mine/${bizId}`)
          .set("Authorization", `Bearer ${ownerToken}`)
          .send({
            businessHours: {
              days: { monday: { isClosed: true, openTime: "10:00", closeTime: "18:00" } },
            },
          })
      ).status
    ).toBe(400);

    expect(
      (
        await request(app)
          .patch(`/api/v1/businesses/mine/${bizId}`)
          .set("Authorization", `Bearer ${ownerToken}`)
          .send({
            businessHours: {
              days: { funday: { isClosed: true } },
            },
          })
      ).status
    ).toBe(400);

    expect(
      (
        await request(app)
          .patch(`/api/v1/businesses/mine/${bizId}`)
          .set("Authorization", `Bearer ${ownerToken}`)
          .send({
            businessHours: {
              timezone: "UTC",
              days: { monday: { isClosed: true } },
            },
          })
      ).status
    ).toBe(400);

    // Approve business first to confirm timing updates preserve approval (minor edit)
    stores.getBusinesses().find((b) => b.id === bizId).approvalStatus = "approved";

    const firstHours = await request(app)
      .patch(`/api/v1/businesses/mine/${bizId}`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        businessHours: {
          days: {
            monday: { isClosed: false, openTime: "09:30", closeTime: "20:00" },
            friday: { isClosed: false, openTime: "18:00", closeTime: "02:00" }, // overnight allowed
          },
        },
      });
    expect(firstHours.status).toBe(200);
    expect(firstHours.body.data.business.approvalStatus).toBe("approved");
    expect(firstHours.body.data.business.businessHours.timezone).toBe("Asia/Kolkata");
    expect(firstHours.body.data.business.businessHours.days.monday).toEqual({
      isClosed: false,
      openTime: "09:30",
      closeTime: "20:00",
    });
    expect(firstHours.body.data.business.businessHours.days.friday).toEqual({
      isClosed: false,
      openTime: "18:00",
      closeTime: "02:00",
    });
    expect(firstHours.body.data.business.businessHours.days.sunday).toEqual({
      isClosed: true,
      openTime: null,
      closeTime: null,
    });

    // Partial update of Tuesday preserves Monday & Friday
    const partialHours = await request(app)
      .patch(`/api/v1/businesses/mine/${bizId}`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        businessHours: {
          days: {
            tuesday: { isClosed: false, openTime: "10:00", closeTime: "19:00" },
          },
        },
      });
    expect(partialHours.status).toBe(200);
    expect(partialHours.body.data.business.approvalStatus).toBe("approved");
    expect(partialHours.body.data.business.businessHours.days.monday.openTime).toBe("09:30");
    expect(partialHours.body.data.business.businessHours.days.friday.closeTime).toBe("02:00");
    expect(partialHours.body.data.business.businessHours.days.tuesday.openTime).toBe("10:00");

    // Partial invalid merged update (changing monday.openTime to match closeTime 20:00) rejected
    const mergedInvalid = await request(app)
      .patch(`/api/v1/businesses/mine/${bizId}`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        businessHours: {
          days: {
            monday: { openTime: "20:00" },
          },
        },
      });
    expect(mergedInvalid.status).toBe(400);
  });

  it("supports text-only & percentage communityOffer with merged validation and preserves approval", async () => {
    const created = await request(app)
      .post("/api/v1/businesses")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send(validPayload({ name: "Offers Test Biz" }));
    expect(created.status).toBe(201);
    const bizId = created.body.data.business.id;
    stores.getBusinesses().find((b) => b.id === bizId).approvalStatus = "approved";

    // Rejects enabling without a title
    expect(
      (
        await request(app)
          .patch(`/api/v1/businesses/mine/${bizId}`)
          .set("Authorization", `Bearer ${ownerToken}`)
          .send({ communityOffer: { enabled: true } })
      ).status
    ).toBe(400);

    // Rejects invalid discountPercent & couponCode
    expect(
      (
        await request(app)
          .patch(`/api/v1/businesses/mine/${bizId}`)
          .set("Authorization", `Bearer ${ownerToken}`)
          .send({ communityOffer: { discountPercent: 101 } })
      ).status
    ).toBe(400);
    expect(
      (
        await request(app)
          .patch(`/api/v1/businesses/mine/${bizId}`)
          .set("Authorization", `Bearer ${ownerToken}`)
          .send({ communityOffer: { discountPercent: 12.5 } })
      ).status
    ).toBe(400);
    expect(
      (
        await request(app)
          .patch(`/api/v1/businesses/mine/${bizId}`)
          .set("Authorization", `Bearer ${ownerToken}`)
          .send({ communityOffer: { couponCode: "bad code!" } })
      ).status
    ).toBe(400);

    // Text-only enabled offer (no discountPercent)
    const textOffer = await request(app)
      .patch(`/api/v1/businesses/mine/${bizId}`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        communityOffer: {
          enabled: true,
          title: "Free Consultation",
          description: "Valid on walk-in inquiries",
        },
      });
    expect(textOffer.status).toBe(200);
    expect(textOffer.body.data.business.approvalStatus).toBe("approved");
    expect(textOffer.body.data.business.communityOffer).toEqual({
      enabled: true,
      title: "Free Consultation",
      description: "Valid on walk-in inquiries",
      discountPercent: null,
      couponCode: "",
    });

    // Partial update adds discountPercent + lowercased couponCode -> uppercased, keeps title/description
    const pctOffer = await request(app)
      .patch(`/api/v1/businesses/mine/${bizId}`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        communityOffer: {
          discountPercent: 15,
          couponCode: "abmm_15",
        },
      });
    expect(pctOffer.status).toBe(200);
    expect(pctOffer.body.data.business.approvalStatus).toBe("approved");
    expect(pctOffer.body.data.business.communityOffer).toEqual({
      enabled: true,
      title: "Free Consultation",
      description: "Valid on walk-in inquiries",
      discountPercent: 15,
      couponCode: "ABMM_15",
    });

    // Disabling keeps owner draft visible to owner
    const disabled = await request(app)
      .patch(`/api/v1/businesses/mine/${bizId}`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ communityOffer: { enabled: false } });
    expect(disabled.status).toBe(200);
    expect(disabled.body.data.business.communityOffer.enabled).toBe(false);
    expect(disabled.body.data.business.communityOffer.title).toBe("Free Consultation");
    expect(disabled.body.data.business.communityOffer.couponCode).toBe("ABMM_15");

    // Partial update clearing title while enabled fails merged validation
    await request(app)
      .patch(`/api/v1/businesses/mine/${bizId}`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ communityOffer: { enabled: true } });
    const badClear = await request(app)
      .patch(`/api/v1/businesses/mine/${bizId}`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ communityOffer: { title: "" } });
    expect(badClear.status).toBe(400);
  });
});
