import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../app.js";
import { validateEnv } from "../config/env.js";
import { INDORE_KSHETRAS, USER_ROLES, USER_STATUSES } from "../constants/domain.js";
import { Member } from "../models/Member.js";
import { formatPublicMemberProfile } from "../services/member.service.js";

function createObjectId() {
  return crypto.randomBytes(12).toString("hex");
}

function applyDotUpdates(doc, updateOps) {
  if (updateOps.$set) {
    for (const [path, val] of Object.entries(updateOps.$set)) {
      if (path.includes(".")) {
        const [parent, child] = path.split(".");
        doc[parent] = { ...(doc[parent] || {}), [child]: val };
      } else {
        doc[path] = val;
      }
    }
  }
  if (updateOps.$unset) {
    for (const path of Object.keys(updateOps.$unset)) {
      delete doc[path];
    }
  }
  doc.updatedAt = new Date();
}

function getNested(obj, path) {
  return path.split(".").reduce((acc, part) => (acc == null ? undefined : acc[part]), obj);
}

function matchStage(doc, cond) {
  for (const [key, expected] of Object.entries(cond)) {
    const actual = key === "_id" ? doc.id : getNested(doc, key);
    if (expected instanceof RegExp) {
      if (typeof actual !== "string" || !expected.test(actual)) return false;
      continue;
    }
    if (expected && typeof expected === "object" && "$ne" in expected) {
      if (actual === expected.$ne) return false;
      continue;
    }
    const expectedStr =
      expected && typeof expected === "object" && typeof expected.toString === "function"
        ? expected.toString()
        : expected;
    const actualStr =
      actual && typeof actual === "object" && typeof actual.toString === "function"
        ? actual.toString()
        : actual;
    if (actualStr !== expectedStr) return false;
  }
  return true;
}

function applySort(arr, sortObj) {
  const entries = Object.entries(sortObj);
  return [...arr].sort((a, b) => {
    for (const [field, dir] of entries) {
      const av = field === "_id" ? a.id : a[field];
      const bv = field === "_id" ? b.id : b[field];
      if (av === bv) continue;
      if (av instanceof Date && bv instanceof Date) {
        return (av.getTime() - bv.getTime()) * dir;
      }
      return String(av ?? "").localeCompare(String(bv ?? "")) * dir;
    }
    return 0;
  });
}

function createInMemoryMemberStores() {
  const users = [];
  const members = [];
  const businesses = [];

  const BusinessStore = {
    addBusiness(overrides = {}) {
      const id = createObjectId();
      const doc = {
        id,
        _id: { toString: () => id },
        ownerUserId: overrides.ownerUserId,
        ownerMemberId: overrides.ownerMemberId,
        name: overrides.name || "Registered Test Biz",
        designation: overrides.designation || "",
        category: overrides.category || "Textiles & Garments",
        kshetra: overrides.kshetra || "Annapurna",
        logoUrl: overrides.logoUrl || "",
        website: overrides.website || "",
        address: overrides.address || "Secret Biz Address",
        mapUrl: overrides.mapUrl || "https://maps.google.com/?q=biz",
        businessPhone: overrides.businessPhone || "+919826011122",
        whatsappNumber: overrides.whatsappNumber || "+919826033344",
        qrCodeValue: overrides.qrCodeValue || "SHOULD_NEVER_APPEAR_RAW_TOKEN_32",
        visibility: {
          showAddress: true,
          showBusinessPhone: false,
          showWhatsappNumber: false,
          ...(overrides.visibility || {}),
        },
        businessHours: overrides.businessHours ?? null,
        communityOffer: overrides.communityOffer ?? undefined,
        isPrimary: Boolean(overrides.isPrimary),
        isActive: overrides.isActive ?? true,
        archivedAt: overrides.archivedAt ?? null,
        approvalStatus: overrides.approvalStatus ?? "approved",
        createdAt: overrides.createdAt || new Date(),
      };
      businesses.push(doc);
      return doc;
    },
  };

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
        mobile: overrides.mobile || undefined,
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
      if (members.some((m) => m.userId === payload.userId)) {
        const err = new Error("Duplicate userId");
        err.code = 11000;
        err.keyPattern = { userId: 1 };
        throw err;
      }
      if (payload.abmmId && members.some((m) => m.abmmId === payload.abmmId)) {
        const err = new Error("Duplicate abmmId");
        err.code = 11000;
        err.keyPattern = { abmmId: 1 };
        throw err;
      }

      const id = createObjectId();
      const now = payload.createdAt || new Date();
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
        approvalStatus: payload.approvalStatus ?? "pending",
        rejectionReason: payload.rejectionReason ?? "",
        approvalReviewedAt: payload.approvalReviewedAt ?? null,
        approvalReviewedBy: payload.approvalReviewedBy ?? null,
        resubmittedAt: payload.resubmittedAt ?? null,
        createdAt: now,
        updatedAt: now,
      };
      members.push(doc);
      return isBatch ? [doc] : doc;
    },
    findOneAndUpdate(query, updateOps) {
      const found = members.find((m) => matchStage(m, query));
      if (!found) return withSelect(null);

      const nextAbmmId = updateOps.$set?.abmmId;
      if (nextAbmmId && members.some((m) => m.id !== found.id && m.abmmId === nextAbmmId)) {
        const err = new Error("Duplicate abmmId");
        err.code = 11000;
        err.keyPattern = { abmmId: 1 };
        return Promise.reject(err);
      }

      applyDotUpdates(found, updateOps);
      return withSelect({
        ...found,
        business: { ...found.business },
        visibility: { ...found.visibility },
      });
    },
    async aggregate(pipeline) {
      let rows = members.map((m) => ({
        ...m,
        business: { ...m.business },
        visibility: { ...m.visibility },
      }));

      const runLookup = (doc, lookupSpec) => {
        if (lookupSpec.from === "businesses") {
          const matched = businesses
            .filter(
              (b) =>
                b.ownerMemberId === doc.id &&
                b.ownerUserId === doc.userId &&
                b.approvalStatus === "approved" &&
                b.isActive === true &&
                (b.archivedAt === null || b.archivedAt === undefined)
            )
            .sort((a, b) => {
              if (Boolean(b.isPrimary) !== Boolean(a.isPrimary)) {
                return Number(Boolean(b.isPrimary)) - Number(Boolean(a.isPrimary));
              }
              return b.createdAt.getTime() - a.createdAt.getTime();
            })
            .slice(0, 10)
            .map((b) => ({
              _id: b._id,
              id: b.id,
              name: b.name,
              designation: b.designation,
              category: b.category,
              kshetra: b.kshetra,
              logoUrl: b.logoUrl,
              website: b.website,
              ...(b.visibility?.showAddress === true ? { mapUrl: b.mapUrl } : {}),
              visibility: { showAddress: b.visibility?.showAddress },
              isPrimary: b.isPrimary,
              businessHours: b.businessHours,
              ...(b.communityOffer?.enabled === true
                ? {
                    communityOffer: {
                      enabled: true,
                      title: b.communityOffer.title,
                      description: b.communityOffer.description,
                      discountPercent: b.communityOffer.discountPercent,
                      couponCode: b.communityOffer.couponCode,
                    },
                  }
                : {}),
            }));
          return { ...doc, [lookupSpec.as]: matched };
        }
        const matchedUser = users.find((u) => u.id === doc.userId);
        return {
          ...doc,
          [lookupSpec.as]: matchedUser
            ? [
                {
                  status: matchedUser.status,
                  emailVerifiedAt: matchedUser.emailVerifiedAt,
                  mobileVerifiedAt: matchedUser.mobileVerifiedAt,
                },
              ]
            : [],
        };
      };

      const matchAdvanced = (doc, cond) => {
        if (cond.$or) {
          return cond.$or.some((sub) => matchAdvanced(doc, sub));
        }
        if (cond.$and) {
          return cond.$and.every((sub) => matchAdvanced(doc, sub));
        }
        if (cond.$expr?.$eq && Array.isArray(cond.$expr.$eq)) {
          const [lhs, rhs] = cond.$expr.$eq;
          if (lhs?.$size === "$linkedBusinesses") {
            return (doc.linkedBusinesses?.length || 0) === rhs;
          }
        }
        for (const [key, expected] of Object.entries(cond)) {
          if (key === "linkedBusinesses.category") {
            if (!(doc.linkedBusinesses || []).some((b) => b.category === expected)) return false;
            continue;
          }
          if (!matchStage(doc, { [key]: expected })) return false;
        }
        return true;
      };

      for (const stage of pipeline) {
        if (stage.$match) {
          rows = rows.filter((doc) => matchAdvanced(doc, stage.$match));
        } else if (stage.$lookup) {
          rows = rows.map((doc) => runLookup(doc, stage.$lookup));
        } else if (stage.$unwind) {
          const field = stage.$unwind.slice(1);
          rows = rows.flatMap((doc) =>
            (doc[field] || []).map((val) => ({ ...doc, [field]: val }))
          );
        } else if (stage.$project) {
          rows = rows.map((doc) => {
            if (stage.$project.userId === 0) {
              const copy = { ...doc };
              delete copy.userId;
              return copy;
            }
            return {
              _id: doc._id,
              id: doc.id,
              ...(stage.$project.userId ? { userId: doc.userId } : {}),
              fullName: doc.fullName,
              gotra: doc.gotra,
              kshetra: doc.kshetra,
              abmmId: doc.abmmId,
              profilePhoto: doc.profilePhoto,
              cardTheme: doc.cardTheme,
              business: doc.business,
              ...(stage.$project.linkedBusinesses ? { linkedBusinesses: doc.linkedBusinesses } : {}),
              visibility: doc.visibility,
              mobile: doc.mobile,
              createdAt: doc.createdAt,
              isMobileVerified: Boolean(doc.account?.mobileVerifiedAt),
            };
          });
        } else if (stage.$limit !== undefined) {
          rows = rows.slice(0, stage.$limit);
        } else if (stage.$facet) {
          let dataRows = [...rows];
          for (const sub of stage.$facet.data) {
            if (sub.$sort) dataRows = applySort(dataRows, sub.$sort);
            if (sub.$skip) dataRows = dataRows.slice(sub.$skip);
            if (sub.$limit !== undefined) dataRows = dataRows.slice(0, sub.$limit);
            if (sub.$lookup) dataRows = dataRows.map((doc) => runLookup(doc, sub.$lookup));
            if (sub.$project?.userId === 0) {
              dataRows = dataRows.map((doc) => {
                const copy = { ...doc };
                delete copy.userId;
                return copy;
              });
            }
          }
          return [
            {
              data: dataRows,
              total: rows.length > 0 ? [{ count: rows.length }] : [],
            },
          ];
        }
      }

      return rows;
    },
  };

  return { users, members, businesses, UserModel, MemberModel, BusinessStore };
}

describe("Member Profile APIs (Phase 3.1) & Community Directory APIs (Phase 3.2)", () => {
  const env = validateEnv({
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    API_PREFIX: "/api/v1",
    JWT_ACCESS_SECRET: "test_access_secret_at_least_32_characters_long",
    JWT_REFRESH_SECRET: "test_refresh_secret_at_least_32_characters_long",
    JWT_ISSUER: "mconnect-api",
    JWT_AUDIENCE: "mconnect-client",
    RATE_LIMIT_MAX: "500",
    SWAGGER_ENABLED: "false",
  });

  let stores;
  let app;

  function signTokenFor(user) {
    return jwt.sign(
      { sub: user.id, role: user.role, typ: "access" },
      env.jwt.accessSecret,
      {
        algorithm: "HS256",
        issuer: env.jwt.issuer,
        audience: env.jwt.audience,
        expiresIn: "15m",
      }
    );
  }

  beforeEach(() => {
    stores = createInMemoryMemberStores();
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
    app = createApp(env, {
      UserModel: stores.UserModel,
      MemberModel: stores.MemberModel,
      CounterModel,
      runInTransaction: async (work) => work({}),
    });
  });

  // ------------------------- Phase 3.1 Regression Tests -------------------------

  it("rejects unauthenticated requests on own profile endpoints", async () => {
    expect((await request(app).get("/api/v1/members/me")).status).toBe(401);
    expect(
      (
        await request(app).post("/api/v1/members/profile").send({
          fullName: "Rajat Laddha",
          gotra: "Laddha",
          kshetra: "Annapurna",
        })
      ).status
    ).toBe(401);
    expect(
      (await request(app).patch("/api/v1/members/profile").send({ fullName: "New Name" })).status
    ).toBe(401);
  });

  it("enforces email verification requirement on all own profile endpoints", async () => {
    const unverifiedUser = stores.UserModel.addUser({ emailVerifiedAt: null });
    const token = signTokenFor(unverifiedUser);

    expect(
      (await request(app).get("/api/v1/members/me").set("Authorization", `Bearer ${token}`))
        .body.code
    ).toBe("EMAIL_VERIFICATION_REQUIRED");
    expect(
      (
        await request(app)
          .post("/api/v1/members/profile")
          .set("Authorization", `Bearer ${token}`)
          .send({ fullName: "Test User", gotra: "Kabra", kshetra: "Annapurna" })
      ).body.code
    ).toBe("EMAIL_VERIFICATION_REQUIRED");
    expect(
      (
        await request(app)
          .patch("/api/v1/members/profile")
          .set("Authorization", `Bearer ${token}`)
          .send({ fullName: "Updated" })
      ).body.code
    ).toBe("EMAIL_VERIFICATION_REQUIRED");
  });

  it("creates, retrieves, updates own profile, prevents duplicates, and blocks forbidden fields", async () => {
    const user = stores.UserModel.addUser({ email: "rajat@example.com" });
    const token = signTokenFor(user);

    const missingRes = await request(app)
      .get("/api/v1/members/me")
      .set("Authorization", `Bearer ${token}`);
    expect(missingRes.status).toBe(404);
    expect(missingRes.body.code).toBe("MEMBER_PROFILE_NOT_FOUND");

    const createRes = await request(app)
      .post("/api/v1/members/profile")
      .set("Authorization", `Bearer ${token}`)
      .send({
        fullName: "Rajat Laddha",
        gotra: "Laddha",
        kshetra: "Annapurna",
        mobile: "9826099881",
        homeAddress: "42 Usha Nagar, Indore",
        business: {
          name: "Laddha Textiles",
          designation: "Founder",
          category: "Textiles & Garments",
          products: ["Chanderi Sarees"],
        },
      });
    expect(createRes.status).toBe(201);
    expect(createRes.body.data.profile.memberCode).toMatch(/^MC-\d{4}-\d{6}$/);
    expect(createRes.body.data.profile.homeAddress).toBe("42 Usha Nagar, Indore");

    const dupRes = await request(app)
      .post("/api/v1/members/profile")
      .set("Authorization", `Bearer ${token}`)
      .send({ fullName: "Dup", gotra: "Laddha", kshetra: "Balaji" });
    expect(dupRes.status).toBe(409);
    expect(dupRes.body.code).toBe("MEMBER_PROFILE_EXISTS");

    const patchRes = await request(app)
      .patch("/api/v1/members/profile")
      .set("Authorization", `Bearer ${token}`)
      .send({
        cardTheme: "heritage-maroon",
        business: { designation: "Managing Director" },
      });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.data.profile.business.name).toBe("Laddha Textiles");
    expect(patchRes.body.data.profile.business.designation).toBe("Managing Director");

    const forbiddenRes = await request(app)
      .patch("/api/v1/members/profile")
      .set("Authorization", `Bearer ${token}`)
      .send({ role: "directory_admin" });
    expect(forbiddenRes.status).toBe(400);
    expect(forbiddenRes.body.code).toBe("VALIDATION_ERROR");
  });

  // ------------------------- Phase 3.2 Directory Tests -------------------------

  it("lists public active & email-verified members without auth and excludes blocked/unverified users", async () => {
    const active1 = stores.UserModel.addUser({ email: "a1@example.com" });
    const active2 = stores.UserModel.addUser({ email: "a2@example.com" });
    const blocked = stores.UserModel.addUser({
      email: "blk@example.com",
      status: USER_STATUSES.BLOCKED,
    });
    const unverified = stores.UserModel.addUser({
      email: "unv@example.com",
      emailVerifiedAt: null,
    });

    await stores.MemberModel.create({
      userId: active1.id,
      fullName: "Aarav Laddha",
      gotra: "Laddha",
      kshetra: "Annapurna",
      approvalStatus: "approved",
      mobile: "+919826011111",
      homeAddress: "Private Address 1",
      homeMapUrl: "https://maps.google.com/?q=private1",
      visibility: { showMobile: true, showHomeAddress: true, showBusinessInfo: true, showProfilePhoto: true },
      createdAt: new Date("2026-12-20T10:00:00Z"),
    });
    await stores.MemberModel.create({
      userId: active2.id,
      fullName: "Bhavna Somani",
      gotra: "Somani",
      kshetra: "Balaji",
      approvalStatus: "approved",
      createdAt: new Date("2026-12-21T10:00:00Z"),
    });
    const pendingUser = stores.UserModel.addUser({ email: "pend@example.com" });
    const pendingMember = await stores.MemberModel.create({
      userId: pendingUser.id,
      fullName: "Pending Member",
      gotra: "Kabra",
      kshetra: "Madhya",
      approvalStatus: "pending",
    });
    const rejectedUser = stores.UserModel.addUser({ email: "rej@example.com" });
    const rejectedMember = await stores.MemberModel.create({
      userId: rejectedUser.id,
      fullName: "Rejected Member",
      gotra: "Somani",
      kshetra: "Hiway",
      approvalStatus: "rejected",
      rejectionReason: "Incomplete gotra",
    });
    const blockedMember = await stores.MemberModel.create({
      userId: blocked.id,
      fullName: "Blocked Member",
      gotra: "Kabra",
      kshetra: "Madhya",
      approvalStatus: "approved",
    });
    const unverifiedMember = await stores.MemberModel.create({
      userId: unverified.id,
      fullName: "Unverified Member",
      gotra: "Biyani",
      kshetra: "Hiway",
      approvalStatus: "approved",
    });

    const listRes = await request(app).get("/api/v1/members");
    expect(listRes.status).toBe(200);
    expect(listRes.body.success).toBe(true);
    expect(listRes.body.data.members).toHaveLength(2);
    expect(listRes.body.data.pagination).toEqual({
      page: 1,
      limit: 20,
      total: 2,
      totalPages: 1,
      hasNextPage: false,
      hasPrevPage: false,
    });

    const names = listRes.body.data.members.map((m) => m.fullName);
    expect(names).toEqual(["Bhavna Somani", "Aarav Laddha"]);
    expect(names).not.toContain("Blocked Member");
    expect(names).not.toContain("Unverified Member");

    // Ensure private & unverified mobile fields NEVER leak in public list
    const aarav = listRes.body.data.members.find((m) => m.fullName === "Aarav Laddha");
    expect(aarav.email).toBeUndefined();
    expect(aarav.userId).toBeUndefined();
    expect(aarav.homeAddress).toBeUndefined();
    expect(aarav.homeMapUrl).toBeUndefined();
    expect(aarav.mobile).toBeUndefined(); // unverified mobile stays hidden even if showMobile: true

    // Blocked, unverified, pending & rejected return 404 on detail endpoint (no state leakage)
    expect((await request(app).get(`/api/v1/members/${blockedMember.id}`)).status).toBe(404);
    expect((await request(app).get(`/api/v1/members/${unverifiedMember.id}`)).status).toBe(404);
    expect((await request(app).get(`/api/v1/members/${pendingMember.id}`)).status).toBe(404);
    expect((await request(app).get(`/api/v1/members/${rejectedMember.id}`)).status).toBe(404);

    // Rejected owner CAN still view rejectionReason via /me and resubmit -> pending
    const rejMe = await request(app)
      .get("/api/v1/members/me")
      .set("Authorization", `Bearer ${signTokenFor(rejectedUser)}`);
    expect(rejMe.status).toBe(200);
    expect(rejMe.body.data.profile.approvalStatus).toBe("rejected");
    expect(rejMe.body.data.profile.rejectionReason).toBe("Incomplete gotra");

    const resub = await request(app)
      .post("/api/v1/members/profile/resubmit")
      .set("Authorization", `Bearer ${signTokenFor(rejectedUser)}`);
    expect(resub.status).toBe(200);
    expect(resub.body.data.profile.approvalStatus).toBe("pending");
    expect(resub.body.data.profile.rejectionReason).toBe("");
    expect(resub.body.data.profile.resubmittedAt).toBeTruthy();

    // Resubmitting again while pending -> 409
    const resubAgain = await request(app)
      .post("/api/v1/members/profile/resubmit")
      .set("Authorization", `Bearer ${signTokenFor(rejectedUser)}`);
    expect(resubAgain.status).toBe(409);
    expect(resubAgain.body.code).toBe("INVALID_APPROVAL_TRANSITION");
  });

  it("supports safe name search (regex-escaped), exact gotra filter, businessCategory filter, and all 9 Kshetras", async () => {
    for (const [idx, kshetra] of INDORE_KSHETRAS.entries()) {
      const u = stores.UserModel.addUser();
      await stores.MemberModel.create({
        userId: u.id,
        fullName: idx === 0 ? "Dr. Ankita (Somani)" : `Member ${kshetra}`,
        gotra: idx === 0 ? "Somani" : idx === 1 ? "Somani-Sub" : "Kabra",
        kshetra,
        approvalStatus: "approved",
        business: {
          name: `Biz ${idx}`,
          category: idx === 0 ? "Healthcare & Pharma" : "Textiles & Garments",
        },
      });
    }

    // Regex metacharacter search must not throw or match wildly
    const regexSearch = await request(app)
      .get("/api/v1/members")
      .query({ search: "(Somani)" });
    expect(regexSearch.status).toBe(200);
    expect(regexSearch.body.data.members).toHaveLength(1);
    expect(regexSearch.body.data.members[0].fullName).toBe("Dr. Ankita (Somani)");

    // Exact gotra filter must NOT match "Somani-Sub"
    const gotraRes = await request(app).get("/api/v1/members").query({ gotra: "somani" });
    expect(gotraRes.status).toBe(200);
    expect(gotraRes.body.data.members).toHaveLength(1);
    expect(gotraRes.body.data.members[0].gotra).toBe("Somani");

    // Business category filter
    const catRes = await request(app)
      .get("/api/v1/members")
      .query({ businessCategory: "Healthcare & Pharma" });
    expect(catRes.status).toBe(200);
    expect(catRes.body.data.members).toHaveLength(1);

    // Every single one of the 9 exact Kshetras filters accurately
    for (const kshetra of INDORE_KSHETRAS) {
      const kRes = await request(app).get("/api/v1/members").query({ kshetra });
      expect(kRes.status).toBe(200);
      expect(kRes.body.data.members).toHaveLength(1);
      expect(kRes.body.data.members[0].kshetra).toBe(kshetra);
    }
  });

  it("supports pagination, sorting, and rejects invalid query params or limit > 50", async () => {
    const names = ["Zoya", "Aman", "Meera", "Kiran", "Dev"];
    for (const name of names) {
      const u = stores.UserModel.addUser();
      await stores.MemberModel.create({
        userId: u.id,
        fullName: name,
        gotra: "Maheshwari",
        kshetra: "Annapurna",
        approvalStatus: "approved",
      });
    }

    const page1 = await request(app)
      .get("/api/v1/members")
      .query({ sortBy: "fullName", sortOrder: "asc", page: "1", limit: "2" });
    expect(page1.status).toBe(200);
    expect(page1.body.data.members.map((m) => m.fullName)).toEqual(["Aman", "Dev"]);
    expect(page1.body.data.pagination).toEqual({
      page: 1,
      limit: 2,
      total: 5,
      totalPages: 3,
      hasNextPage: true,
      hasPrevPage: false,
    });

    const page3 = await request(app)
      .get("/api/v1/members")
      .query({ sortBy: "fullName", sortOrder: "asc", page: "3", limit: "2" });
    expect(page3.status).toBe(200);
    expect(page3.body.data.members.map((m) => m.fullName)).toEqual(["Zoya"]);
    expect(page3.body.data.pagination.hasNextPage).toBe(false);
    expect(page3.body.data.pagination.hasPrevPage).toBe(true);

    // Invalid query params rejected
    expect((await request(app).get("/api/v1/members?limit=51")).status).toBe(400);
    expect((await request(app).get("/api/v1/members?limit=0")).status).toBe(400);
    expect((await request(app).get("/api/v1/members?page=0")).status).toBe(400);
    expect((await request(app).get("/api/v1/members?sortBy=userId")).status).toBe(400);
    expect((await request(app).get("/api/v1/members?sortOrder=random")).status).toBe(400);
    expect((await request(app).get("/api/v1/members?kshetra=Unknown")).status).toBe(400);
    expect((await request(app).get("/api/v1/members?unknownParam=1")).status).toBe(400);
    expect((await request(app).get(`/api/v1/members?search=${"a".repeat(81)}`)).status).toBe(400);
  });

  it("handles GET /api/v1/members/:id validation, missing ID, and strict visibility settings", async () => {
    const invalidId = await request(app).get("/api/v1/members/not-an-object-id");
    expect(invalidId.status).toBe(400);
    expect(invalidId.body.code).toBe("INVALID_ID");

    const missingId = await request(app).get(`/api/v1/members/${createObjectId()}`);
    expect(missingId.status).toBe(404);
    expect(missingId.body.code).toBe("MEMBER_NOT_FOUND");

    // Verified mobile + showMobile: true -> allowed; homeAddress STILL NEVER exposed
    const verifiedMobileUser = stores.UserModel.addUser({ mobileVerifiedAt: new Date() });
    const member = await stores.MemberModel.create({
      userId: verifiedMobileUser.id,
      fullName: "Public Verified Member",
      gotra: "Biyani",
      kshetra: "Meghdoot",
      approvalStatus: "approved",
      mobile: "+919826055555",
      homeAddress: "Top Secret Residence",
      homeMapUrl: "https://maps.google.com/?q=secret",
      profilePhoto: "https://example.com/pic.jpg",
      business: { name: "Biyani Enterprises", category: "Electronics & IT" },
      visibility: {
        showMobile: true,
        showHomeAddress: true,
        showBusinessInfo: false,
        showProfilePhoto: false,
      },
    });

    const detail = await request(app).get(`/api/v1/members/${member.id}`);
    expect(detail.status).toBe(200);
    const data = detail.body.data.member;
    expect(data.fullName).toBe("Public Verified Member");
    expect(data.mobile).toBe("+919826055555");
    expect(data.homeAddress).toBeUndefined();
    expect(data.homeMapUrl).toBeUndefined();
    expect(data.email).toBeUndefined();
    expect(data.userId).toBeUndefined();
    expect(data.business).toBeUndefined();
    expect(data.profilePhoto).toBeUndefined();
  });

  it("enforces schema select: false and formatPublicMemberProfile privacy rules", () => {
    expect(Member.schema.path("mobile").options.select).toBe(false);
    expect(Member.schema.path("homeAddress").options.select).toBe(false);
    expect(Member.schema.path("homeMapUrl").options.select).toBe(false);

    const doc = {
      _id: { toString: () => "mem-01" },
      userId: "user-secret-id",
      email: "private@example.com",
      fullName: "Ankita Somani",
      gotra: "Somani",
      kshetra: "Poorvi",
      mobile: "+919826099999",
      homeAddress: "Secret Home Address",
      homeMapUrl: "https://maps.google.com/?q=home",
      profilePhoto: "https://example.com/photo.png",
      cardTheme: "emerald-green",
      business: { name: "Somani Clinic", products: ["Consultation"] },
      visibility: {
        showMobile: true,
        showHomeAddress: true,
        showBusinessInfo: true,
        showProfilePhoto: true,
      },
    };

    // Without verified mobile, mobile stays hidden; homeAddress is NEVER exposed
    const unverified = formatPublicMemberProfile(doc, { isMobileVerified: false });
    expect(unverified.mobile).toBeUndefined();
    expect(unverified.homeAddress).toBeUndefined();
    expect(unverified.homeMapUrl).toBeUndefined();
    expect(unverified.email).toBeUndefined();
    expect(unverified.userId).toBeUndefined();

    // With verified mobile + showMobile: true, mobile IS exposed; homeAddress STILL NEVER exposed
    const verified = formatPublicMemberProfile(doc, { isMobileVerified: true });
    expect(verified.mobile).toBe("+919826099999");
    expect(verified.homeAddress).toBeUndefined();
    expect(verified.homeMapUrl).toBeUndefined();
  });

  it("links only eligible registered businesses, enforces privacy, and updates category filtering cleanly", async () => {
    const u1 = stores.UserModel.addUser();
    const m1 = await stores.MemberModel.create({
      userId: u1.id,
      fullName: "Linked Member One",
      gotra: "Somani",
      kshetra: "Annapurna",
      approvalStatus: "approved",
      homeAddress: "SECRET_HOME_1",
      homeMapUrl: "https://maps.google.com/?q=home1",
      business: { name: "Legacy Old Name", category: "Hardware & Building" },
      visibility: { showBusinessInfo: true },
    });

    // Eligible registered business (hidden mapUrl via showAddress: false + enabled text-only offer)
    const eligibleBiz = stores.BusinessStore.addBusiness({
      ownerUserId: u1.id,
      ownerMemberId: m1.id,
      name: "Verified Textiles Hub",
      category: "Textiles & Garments",
      visibility: { showAddress: false, showBusinessPhone: true, showWhatsappNumber: true },
      communityOffer: { enabled: true, title: "Special Samaj Pricing", discountPercent: null },
      businessHours: {
        timezone: "Asia/Kolkata",
        days: { monday: { isClosed: false, openTime: "10:00", closeTime: "20:00" } },
      },
    });
    // Ineligible businesses (pending, archived, mismatched ownerUserId) must NOT link
    stores.BusinessStore.addBusiness({
      ownerUserId: u1.id,
      ownerMemberId: m1.id,
      name: "Pending Biz",
      category: "Jewellery & Gems",
      approvalStatus: "pending",
    });
    stores.BusinessStore.addBusiness({
      ownerUserId: u1.id,
      ownerMemberId: m1.id,
      name: "Archived Biz",
      category: "Jewellery & Gems",
      archivedAt: new Date(),
    });
    stores.BusinessStore.addBusiness({
      ownerUserId: createObjectId(),
      ownerMemberId: m1.id,
      name: "Mismatched User Biz",
      category: "Jewellery & Gems",
    });

    // Legacy-only member (no eligible registered business) — fallback category still matches
    const u2 = stores.UserModel.addUser();
    const m2 = await stores.MemberModel.create({
      userId: u2.id,
      fullName: "Legacy Only Member",
      gotra: "Laddha",
      kshetra: "Madhya",
      approvalStatus: "approved",
      business: { name: "Old Hardware Shop", category: "Hardware & Building" },
      visibility: { showBusinessInfo: true },
    });

    // Hidden business member — must NOT be inferable via businessCategory filter
    const u3 = stores.UserModel.addUser();
    const m3 = await stores.MemberModel.create({
      userId: u3.id,
      fullName: "Hidden Biz Member",
      gotra: "Rathi",
      kshetra: "Balaji",
      approvalStatus: "approved",
      business: { name: "Hidden Shop", category: "Textiles & Garments" },
      visibility: { showBusinessInfo: false },
    });
    stores.BusinessStore.addBusiness({
      ownerUserId: u3.id,
      ownerMemberId: m3.id,
      name: "Hidden Registered Textiles",
      category: "Textiles & Garments",
    });

    // Detail response includes ONLY eligible linked business + keeps legacy `business`
    const detail = await request(app).get(`/api/v1/members/${m1.id}`);
    expect(detail.status).toBe(200);
    const member = detail.body.data.member;
    expect(member.business.name).toBe("Legacy Old Name"); // backward compatibility preserved
    expect(member.businesses).toHaveLength(1);
    expect(member.businesses[0].id).toBe(eligibleBiz.id);
    expect(member.businesses[0].name).toBe("Verified Textiles Hub");
    expect(member.businesses[0].mapUrl).toBeUndefined(); // hidden because showAddress: false
    expect(member.businesses[0].address).toBeUndefined();
    expect(member.businesses[0].businessPhone).toBeUndefined();
    expect(member.businesses[0].whatsappNumber).toBeUndefined();
    expect(member.businesses[0].ownerUserId).toBeUndefined();
    expect(member.businesses[0].ownerMemberId).toBeUndefined();
    expect(member.businesses[0].qrCodeValue).toBeUndefined();
    expect(member.businesses[0].communityOffer).toEqual({
      enabled: true,
      title: "Special Samaj Pricing",
    });
    expect(JSON.stringify(detail.body)).not.toContain("SHOULD_NEVER_APPEAR_RAW_TOKEN_32");
    expect(JSON.stringify(detail.body)).not.toContain("SECRET_HOME_1");

    // Public list with no category filter enriches `businesses[]`
    const allList = await request(app).get("/api/v1/members");
    expect(allList.status).toBe(200);
    const hiddenRow = allList.body.data.members.find((x) => x.id === m3.id);
    expect(hiddenRow.business).toBeUndefined();
    expect(hiddenRow.businesses).toBeUndefined();

    // Category filter: Textiles & Garments matches m1 (linked), excludes m3 (showBusinessInfo: false)
    const texRes = await request(app)
      .get("/api/v1/members")
      .query({ businessCategory: "Textiles & Garments" });
    expect(texRes.status).toBe(200);
    expect(texRes.body.data.members.map((x) => x.id)).toEqual([m1.id]);
    expect(texRes.body.data.pagination.total).toBe(1);

    // Category filter: Hardware & Building matches m2 (legacy fallback), excludes m1 (because m1 HAS an eligible linked business)
    const hwRes = await request(app)
      .get("/api/v1/members")
      .query({ businessCategory: "Hardware & Building" });
    expect(hwRes.status).toBe(200);
    expect(hwRes.body.data.members.map((x) => x.id)).toEqual([m2.id]);
    expect(hwRes.body.data.pagination.total).toBe(1);

    // Category filter: Jewellery & Gems matches 0 (pending/archived/mismatched excluded)
    const jwRes = await request(app)
      .get("/api/v1/members")
      .query({ businessCategory: "Jewellery & Gems" });
    expect(jwRes.status).toBe(200);
    expect(jwRes.body.data.members).toHaveLength(0);
    expect(jwRes.body.data.pagination.total).toBe(0);
  });
});
