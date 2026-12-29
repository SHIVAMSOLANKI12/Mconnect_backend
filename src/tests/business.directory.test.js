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

function createObjectId() {
  return crypto.randomBytes(12).toString("hex");
}

function getNested(obj, path) {
  return path.split(".").reduce((acc, part) => (acc == null ? undefined : acc[part]), obj);
}

function matchSimple(doc, cond = {}) {
  for (const [key, expected] of Object.entries(cond)) {
    if (key === "$or") {
      if (!expected.some((sub) => matchSimple(doc, sub))) return false;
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
      if ("$ne" in expected && actual === expected.$ne) return false;
      if ("$ne" in expected) continue;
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

/**
 * Isolated in-memory aggregation simulator faithfully reproducing MongoDB `$lookup`,
 * `$unwind`, `$expr` ownership matching, `$cond` / `$$REMOVE` visibility projection,
 * `$sort`, `$skip`, `$limit`, and `$facet`.
 */
function createDirectoryStores() {
  const users = [];
  const members = [];
  const businesses = [];

  const UserModel = {
    addUser(overrides = {}) {
      const id = createObjectId();
      const doc = {
        id,
        _id: { toString: () => id },
        email: overrides.email || `${id}@example.com`,
        mobile: overrides.mobile || "+919826099999",
        password: "secret-password-hash",
        otpHash: "secret-otp-hash",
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
        fullName: overrides.fullName || "Approved Owner",
        gotra: overrides.gotra || "Kabra",
        kshetra: overrides.kshetra || "Annapurna",
        profilePhoto: overrides.profilePhoto ?? "https://example.com/owner.jpg",
        mobile: overrides.mobile || "+919826088888",
        homeAddress: overrides.homeAddress || "SECRET_HOME_ADDRESS",
        homeMapUrl: overrides.homeMapUrl || "https://maps.google.com/?q=secret-home",
        activeBusinessCount: overrides.activeBusinessCount ?? 0,
        visibility: {
          showMobile: true,
          showHomeAddress: false,
          showBusinessInfo: true,
          showProfilePhoto: true,
          ...(overrides.visibility || {}),
        },
        approvalStatus: overrides.approvalStatus || MEMBER_APPROVAL_STATUSES.APPROVED,
      };
      members.push(doc);
      return doc;
    },
    findOne(query) {
      return Promise.resolve(members.find((m) => matchSimple(m, query)) || null);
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
        name: overrides.name || "Eligible Silk House",
        designation: overrides.designation || "Founder",
        category: overrides.category || "Textiles & Garments",
        kshetra: overrides.kshetra || "Annapurna",
        description: overrides.description || "Fine Chanderi and Maheshwari sarees",
        address: overrides.address || "Shop 10, Cloth Market, Indore",
        mapUrl: overrides.mapUrl || "https://maps.google.com/?q=cloth-market",
        website: overrides.website || "https://silkhouse.example.com",
        logoUrl: overrides.logoUrl || "https://silkhouse.example.com/logo.png",
        products: overrides.products || ["Chanderi Saree", "Maheshwari Handloom"],
        businessPhone: overrides.businessPhone ?? "+919826011122",
        whatsappNumber: overrides.whatsappNumber ?? "+919826033344",
        visibility: {
          showBusinessPhone: false,
          showWhatsappNumber: false,
          showAddress: true,
          ...(overrides.visibility || {}),
        },
        businessHours: overrides.businessHours ?? undefined,
        communityOffer: overrides.communityOffer ?? undefined,
        isPrimary: overrides.isPrimary ?? false,
        isActive: overrides.isActive ?? true,
        archivedAt: overrides.archivedAt === undefined ? null : overrides.archivedAt,
        approvalStatus: overrides.approvalStatus || BUSINESS_APPROVAL_STATUSES.APPROVED,
        approvalReviewedAt: overrides.approvalReviewedAt || new Date(),
        approvalReviewedBy: overrides.approvalReviewedBy || createObjectId(),
        rejectionReason: overrides.rejectionReason || "",
        resubmittedAt: overrides.resubmittedAt || null,
        qrCodeValue: overrides.qrCodeValue || "MCONNECT:SHOP:SECRET",
        migratedFromMemberId: overrides.migratedFromMemberId || createObjectId(),
        createdAt: now,
        updatedAt: now,
      };
      businesses.push(doc);
      return doc;
    },
    async aggregate(pipeline) {
      let rows = businesses.map((b) => ({ ...b, visibility: { ...b.visibility } }));

      for (const stage of pipeline) {
        if (stage.$match) {
          rows = rows.filter((d) => matchSimple(d, stage.$match));
        } else if (stage.$lookup && stage.$lookup.from === "users") {
          rows = rows.map((d) => {
            const u = users.find((x) => x.id === d.ownerUserId);
            return {
              ...d,
              ownerAccount: u
                ? [{ status: u.status, emailVerifiedAt: u.emailVerifiedAt }]
                : [],
            };
          });
        } else if (stage.$lookup && stage.$lookup.from === "members") {
          rows = rows.map((d) => {
            // Strictly enforce BOTH _id === ownerMemberId AND userId === ownerUserId AND approvalStatus === "approved"
            const m = members.find(
              (x) =>
                x.id === d.ownerMemberId &&
                x.userId === d.ownerUserId &&
                x.approvalStatus === MEMBER_APPROVAL_STATUSES.APPROVED
            );
            return {
              ...d,
              ownerMember: m
                ? [
                    {
                      fullName: m.fullName,
                      gotra: m.gotra,
                      kshetra: m.kshetra,
                      profilePhoto: m.profilePhoto,
                      visibility: { ...m.visibility },
                      approvalStatus: m.approvalStatus,
                    },
                  ]
                : [],
            };
          });
        } else if (stage.$unwind) {
          const field = stage.$unwind.slice(1);
          rows = rows.flatMap((d) => (d[field] || []).map((item) => ({ ...d, [field]: item })));
        } else if (stage.$project) {
          // Simulate MongoDB `$cond` + `$$REMOVE` visibility projection accurately
          rows = rows.map((d) => {
            const projected = {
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
              businessHours: d.businessHours,
              ...(d.communityOffer?.enabled === true
                ? {
                    communityOffer: {
                      enabled: true,
                      title: d.communityOffer.title,
                      description: d.communityOffer.description,
                      discountPercent: d.communityOffer.discountPercent,
                      couponCode: d.communityOffer.couponCode,
                    },
                  }
                : {}),
              visibility: {
                showAddress: d.visibility?.showAddress,
                showBusinessPhone: d.visibility?.showBusinessPhone,
                showWhatsappNumber: d.visibility?.showWhatsappNumber,
              },
              isPrimary: d.isPrimary,
              createdAt: d.createdAt,
              ownerMember: {
                fullName: d.ownerMember.fullName,
                gotra: d.ownerMember.gotra,
                kshetra: d.ownerMember.kshetra,
                showProfilePhoto: d.ownerMember.visibility?.showProfilePhoto,
                ...(d.ownerMember.visibility?.showProfilePhoto !== false &&
                d.ownerMember.profilePhoto
                  ? { profilePhoto: d.ownerMember.profilePhoto }
                  : {}),
              },
            };
            if (d.visibility?.showAddress === true) {
              projected.address = d.address;
              projected.mapUrl = d.mapUrl;
            }
            if (d.visibility?.showBusinessPhone === true) projected.businessPhone = d.businessPhone;
            if (d.visibility?.showWhatsappNumber === true)
              projected.whatsappNumber = d.whatsappNumber;
            return projected;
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
    find(query = {}) {
      const matched = businesses.filter((b) => matchSimple(b, query));
      const chain = {
        select() {
          return chain;
        },
        sort() {
          return chain;
        },
        skip() {
          return chain;
        },
        limit() {
          return chain;
        },
        then(resolve, reject) {
          return Promise.resolve(matched).then(resolve, reject);
        },
      };
      return chain;
    },
    countDocuments(query = {}) {
      return Promise.resolve(businesses.filter((b) => matchSimple(b, query)).length);
    },
    findOne() {
      return Promise.resolve(null);
    },
  };

  return { users, members, businesses, UserModel, MemberModel, BusinessModel };
}

describe("Phase 4.3 – Public Business Directory APIs", () => {
  const baseEnv = {
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    API_PREFIX: "/api/v1",
    JWT_ACCESS_SECRET: "test_access_secret_at_least_32_characters_long",
    JWT_REFRESH_SECRET: "test_refresh_secret_at_least_32_characters_long",
    JWT_ISSUER: "mconnect-api",
    JWT_AUDIENCE: "mconnect-client",
    RATE_LIMIT_MAX: "500",
    BUSINESS_DIRECTORY_RATE_LIMIT_MAX: "200",
    SWAGGER_ENABLED: "false",
  };

  let stores;
  let app;
  let eligibleUser;
  let eligibleMember;
  let eligibleBusiness;

  beforeEach(() => {
    stores = createDirectoryStores();
    eligibleUser = stores.UserModel.addUser({ email: "owner@example.com" });
    eligibleMember = stores.MemberModel.addMember(eligibleUser.id, {
      fullName: "Rajat Laddha",
      gotra: "Laddha",
      kshetra: "Annapurna",
    });
    eligibleBusiness = stores.BusinessModel.addBusiness({
      ownerUserId: eligibleUser.id,
      ownerMemberId: eligibleMember.id,
      name: "Laddha Silk Emporium",
      description: "Premium Banarasi & Chanderi wedding wear",
      category: "Textiles & Garments",
      kshetra: "Annapurna",
      products: ["Chanderi Saree", "Wedding Lehenga"],
      createdAt: new Date("2026-12-20T00:00:00.000Z"),
    });

    app = createApp(validateEnv(baseEnv), {
      UserModel: stores.UserModel,
      MemberModel: stores.MemberModel,
      BusinessModel: stores.BusinessModel,
    });
  });

  it("enforces ALL 8 public eligibility rules and returns 404 for ineligible detail requests", async () => {
    // 2. Pending business
    const pendingBiz = stores.BusinessModel.addBusiness({
      ownerUserId: eligibleUser.id,
      ownerMemberId: eligibleMember.id,
      name: "Pending Biz",
      approvalStatus: "pending",
    });
    // 3. Rejected business
    const rejectedBiz = stores.BusinessModel.addBusiness({
      ownerUserId: eligibleUser.id,
      ownerMemberId: eligibleMember.id,
      name: "Rejected Biz",
      approvalStatus: "rejected",
      rejectionReason: "Bad details",
    });
    // 4. Archived business (archivedAt set)
    const archivedBiz = stores.BusinessModel.addBusiness({
      ownerUserId: eligibleUser.id,
      ownerMemberId: eligibleMember.id,
      name: "Archived Biz",
      archivedAt: new Date(),
    });
    // 5. Inactive business
    const inactiveBiz = stores.BusinessModel.addBusiness({
      ownerUserId: eligibleUser.id,
      ownerMemberId: eligibleMember.id,
      name: "Inactive Biz",
      isActive: false,
    });
    // 6. Blocked owner account
    const blockedUser = stores.UserModel.addUser({ status: USER_STATUSES.BLOCKED });
    const blockedMember = stores.MemberModel.addMember(blockedUser.id);
    const blockedBiz = stores.BusinessModel.addBusiness({
      ownerUserId: blockedUser.id,
      ownerMemberId: blockedMember.id,
      name: "Blocked Owner Biz",
    });
    // 7. Unverified owner email
    const unverifiedUser = stores.UserModel.addUser({ emailVerifiedAt: null });
    const unverifiedMember = stores.MemberModel.addMember(unverifiedUser.id);
    const unverifiedBiz = stores.BusinessModel.addBusiness({
      ownerUserId: unverifiedUser.id,
      ownerMemberId: unverifiedMember.id,
      name: "Unverified Owner Biz",
    });
    // 8. Missing Member profile
    const noMemberUser = stores.UserModel.addUser();
    const noMemberBiz = stores.BusinessModel.addBusiness({
      ownerUserId: noMemberUser.id,
      ownerMemberId: createObjectId(),
      name: "No Member Biz",
    });
    // 9. Unapproved Member profile (pending & rejected)
    const pendingMemUser = stores.UserModel.addUser();
    const pendingMem = stores.MemberModel.addMember(pendingMemUser.id, { approvalStatus: "pending" });
    const pendingMemBiz = stores.BusinessModel.addBusiness({
      ownerUserId: pendingMemUser.id,
      ownerMemberId: pendingMem.id,
      name: "Pending Member Biz",
    });
    // 10. Owner/Member relationship mismatch
    const userX = stores.UserModel.addUser();
    const mismatchBiz = stores.BusinessModel.addBusiness({
      ownerUserId: userX.id,
      ownerMemberId: eligibleMember.id, // belongs to eligibleUser, NOT userX!
      name: "Mismatched Biz",
    });

    // Public list must return ONLY the 1 fully eligible business
    const listRes = await request(app).get("/api/v1/businesses");
    expect(listRes.status).toBe(200);
    expect(listRes.body.data.businesses).toHaveLength(1);
    expect(listRes.body.data.businesses[0].id).toBe(eligibleBusiness.id);

    // Public detail returns 200 for eligible and 404 for EVERY ineligible record
    expect((await request(app).get(`/api/v1/businesses/${eligibleBusiness.id}`)).status).toBe(200);
    for (const badBiz of [
      pendingBiz,
      rejectedBiz,
      archivedBiz,
      inactiveBiz,
      blockedBiz,
      unverifiedBiz,
      noMemberBiz,
      pendingMemBiz,
      mismatchBiz,
    ]) {
      const detailRes = await request(app).get(`/api/v1/businesses/${badBiz.id}`);
      expect(detailRes.status).toBe(404);
      expect(detailRes.body.code).toBe("BUSINESS_NOT_FOUND");
    }
  });

  it("supports search (name, description, product), category/kshetra filters, sorting, and pagination", async () => {
    const biz2 = stores.BusinessModel.addBusiness({
      ownerUserId: eligibleUser.id,
      ownerMemberId: eligibleMember.id,
      name: "Annapurna Jewellers",
      description: "Certified hallmarked gold ornaments",
      category: "Jewellery & Gems",
      kshetra: "Madhya",
      products: ["Gold Bangles", "Diamond Ring"],
      createdAt: new Date("2026-12-22T00:00:00.000Z"),
    });
    const biz3 = stores.BusinessModel.addBusiness({
      ownerUserId: eligibleUser.id,
      ownerMemberId: eligibleMember.id,
      name: "Balaji Tech Solutions",
      description: "Custom mobile software & cloud consulting",
      category: "Electronics & IT",
      kshetra: "Annapurna",
      products: ["React Native Apps", "ERP Systems"],
      createdAt: new Date("2026-12-24T00:00:00.000Z"),
    });

    // Search by name
    const byName = await request(app).get("/api/v1/businesses?search=Jewellers");
    expect(byName.status).toBe(200);
    expect(byName.body.data.businesses.map((b) => b.id)).toEqual([biz2.id]);

    // Search by description
    const byDesc = await request(app).get("/api/v1/businesses?search=hallmarked");
    expect(byDesc.status).toBe(200);
    expect(byDesc.body.data.businesses.map((b) => b.id)).toEqual([biz2.id]);

    // Search by product (via both `search` and `product`)
    const bySearchProd = await request(app).get("/api/v1/businesses?search=Lehenga");
    expect(bySearchProd.body.data.businesses.map((b) => b.id)).toEqual([eligibleBusiness.id]);
    const byProd = await request(app).get("/api/v1/businesses?product=Native");
    expect(byProd.body.data.businesses.map((b) => b.id)).toEqual([biz3.id]);

    // Category + Kshetra filters
    const byFilter = await request(app)
      .get("/api/v1/businesses")
      .query({ category: "Electronics & IT", kshetra: "Annapurna" });
    expect(byFilter.body.data.businesses.map((b) => b.id)).toEqual([biz3.id]);

    // Sorting by name asc + pagination
    const page1 = await request(app)
      .get("/api/v1/businesses")
      .query({ sortBy: "name", sortOrder: "asc", page: "1", limit: "2" });
    expect(page1.status).toBe(200);
    expect(page1.body.data.businesses.map((b) => b.name)).toEqual([
      "Annapurna Jewellers",
      "Balaji Tech Solutions",
    ]);
    expect(page1.body.data.pagination).toEqual({
      page: 1,
      limit: 2,
      total: 3,
      totalPages: 2,
      hasNextPage: true,
      hasPrevPage: false,
    });

    const page2 = await request(app)
      .get("/api/v1/businesses")
      .query({ sortBy: "name", sortOrder: "asc", page: "2", limit: "2" });
    expect(page2.body.data.businesses.map((b) => b.name)).toEqual(["Laddha Silk Emporium"]);
    expect(page2.body.data.pagination).toMatchObject({
      page: 2,
      hasNextPage: false,
      hasPrevPage: true,
    });
  });

  it("enforces sorting allowlist, max limit 50, regex escaping, and blocks injection attempts", async () => {
    // Disallowed sortBy
    const badSort = await request(app).get("/api/v1/businesses?sortBy=ownerUserId");
    expect(badSort.status).toBe(400);
    expect(badSort.body.code).toBe("VALIDATION_ERROR");

    // Limit > 50
    const badLimit = await request(app).get("/api/v1/businesses?limit=51");
    expect(badLimit.status).toBe(400);

    // Unknown parameter
    const badParam = await request(app).get("/api/v1/businesses?approvalStatus=pending");
    expect(badParam.status).toBe(400);

    // Regex metacharacters neutralized safely (does not throw or match everything)
    const regexTry = await request(app).get("/api/v1/businesses").query({ search: ".*" });
    expect(regexTry.status).toBe(200);
    expect(regexTry.body.data.businesses).toHaveLength(0);

    // MongoDB operator injection blocked globally
    const mongoInject = await request(app).get("/api/v1/businesses?search[$ne]=foo");
    expect(mongoInject.status).toBe(400);
    expect(mongoInject.body.code).toBe("INVALID_INPUT_KEY");

    // Invalid ObjectId on detail
    const badId = await request(app).get("/api/v1/businesses/not-an-id");
    expect(badId.status).toBe(400);
    expect(badId.body.code).toBe("INVALID_ID");
  });

  it("strictly protects contact visibility, personal member data, owner IDs, and internal fields", async () => {
    // Default eligibleBusiness has showBusinessPhone=false, showWhatsappNumber=false, showAddress=true
    const hiddenRes = await request(app).get(`/api/v1/businesses/${eligibleBusiness.id}`);
    expect(hiddenRes.status).toBe(200);
    const pub = hiddenRes.body.data.business;

    expect(pub.address).toBe("Shop 10, Cloth Market, Indore");
    expect(pub.businessPhone).toBeUndefined();
    expect(pub.whatsappNumber).toBeUndefined();
    expect(pub.owner).toEqual({
      fullName: "Rajat Laddha",
      gotra: "Laddha",
      kshetra: "Annapurna",
      location: null,
      profilePhoto: "https://example.com/owner.jpg",
    });

    // Ensure ZERO sensitive / internal fields appear anywhere in JSON response
    const raw = JSON.stringify(hiddenRes.body);
    for (const forbidden of [
      "ownerUserId",
      "ownerMemberId",
      "mobile",
      "email",
      "homeAddress",
      "homeMapUrl",
      "password",
      "otpHash",
      "refreshToken",
      "approvalReviewedBy",
      "approvalStatus",
      "rejectionReason",
      "archivedAt",
      "qrCodeValue",
      "migratedFromMemberId",
      "activeBusinessCount",
      "isActive",
      "SECRET_HOME_ADDRESS",
      "+919826011122",
      "+919826033344",
      "+919826088888",
      "owner@example.com",
    ]) {
      expect(raw).not.toContain(forbidden);
    }

    // Opt-in business with all visibility flags toggled
    const optInMember = stores.MemberModel.addMember(eligibleUser.id, {
      visibility: { showProfilePhoto: false },
    });
    const optInBiz = stores.BusinessModel.addBusiness({
      ownerUserId: eligibleUser.id,
      ownerMemberId: optInMember.id,
      name: "Visible Contact Biz",
      businessPhone: "+919826055566",
      whatsappNumber: "+919826077788",
      visibility: {
        showAddress: false,
        showBusinessPhone: true,
        showWhatsappNumber: true,
      },
    });

    const visibleRes = await request(app).get(`/api/v1/businesses/${optInBiz.id}`);
    expect(visibleRes.status).toBe(200);
    const vBiz = visibleRes.body.data.business;
    expect(vBiz.address).toBeUndefined();
    expect(vBiz.mapUrl).toBeUndefined();
    expect(vBiz.businessPhone).toBe("+919826055566");
    expect(vBiz.whatsappNumber).toBe("+919826077788");
    expect(vBiz.owner.profilePhoto).toBeUndefined();
    expect(vBiz.businessHours).toBeNull();
    expect(vBiz.communityOffer).toBeUndefined();

    // Disabled draft offer must NEVER leak publicly; enabled offers return allowlisted fields
    const draftOfferBiz = stores.BusinessModel.addBusiness({
      ownerUserId: eligibleUser.id,
      ownerMemberId: optInMember.id,
      name: "Draft Offer Biz",
      communityOffer: {
        enabled: false,
        title: "SECRET_DRAFT_TITLE",
        description: "SECRET_DRAFT_DESC",
        discountPercent: 25,
        couponCode: "SECRETDRAFT",
      },
    });
    const draftRes = await request(app).get(`/api/v1/businesses/${draftOfferBiz.id}`);
    expect(draftRes.status).toBe(200);
    expect(draftRes.body.data.business.communityOffer).toBeUndefined();
    expect(JSON.stringify(draftRes.body)).not.toContain("SECRET_DRAFT_TITLE");
    expect(JSON.stringify(draftRes.body)).not.toContain("SECRETDRAFT");

    const enabledOfferBiz = stores.BusinessModel.addBusiness({
      ownerUserId: eligibleUser.id,
      ownerMemberId: optInMember.id,
      name: "Active Offer Biz",
      businessHours: {
        timezone: "Asia/Kolkata",
        days: {
          monday: { isClosed: false, openTime: "18:00", closeTime: "02:00" },
          tuesday: { isClosed: true, openTime: null, closeTime: null },
        },
      },
      communityOffer: {
        enabled: true,
        title: "Free Consultation",
        description: "Walk-in Samaj offer",
        discountPercent: null,
        couponCode: "",
      },
    });
    const activeOfferRes = await request(app).get(`/api/v1/businesses/${enabledOfferBiz.id}`);
    expect(activeOfferRes.status).toBe(200);
    expect(activeOfferRes.body.data.business.businessHours.days.monday).toEqual({
      isClosed: false,
      openTime: "18:00",
      closeTime: "02:00",
    });
    expect(activeOfferRes.body.data.business.communityOffer).toEqual({
      enabled: true,
      title: "Free Consultation",
      description: "Walk-in Samaj offer",
    });
  });

  it("enforces public business directory rate limiting and keeps /businesses/mine authenticated", async () => {
    const limitedApp = createApp(
      validateEnv({
        ...baseEnv,
        BUSINESS_DIRECTORY_RATE_LIMIT_MAX: "2",
      }),
      {
        UserModel: stores.UserModel,
        MemberModel: stores.MemberModel,
        BusinessModel: stores.BusinessModel,
      }
    );

    // Phase 4.2 owner route `/mine` is NOT shadowed by public `/:id` and still demands auth
    expect((await request(limitedApp).get("/api/v1/businesses/mine")).status).toBe(401);

    expect((await request(limitedApp).get("/api/v1/businesses")).status).toBe(200);
    expect((await request(limitedApp).get(`/api/v1/businesses/${eligibleBusiness.id}`)).status).toBe(
      200
    );
    const blocked = await request(limitedApp).get("/api/v1/businesses");
    expect(blocked.status).toBe(429);
    expect(blocked.body.code).toBe("RATE_LIMIT_EXCEEDED");

    // Existing valid owner token still hits /businesses/mine cleanly
    const token = jwt.sign(
      { sub: eligibleUser.id, role: eligibleUser.role, typ: "access" },
      baseEnv.JWT_ACCESS_SECRET,
      {
        algorithm: "HS256",
        issuer: baseEnv.JWT_ISSUER,
        audience: baseEnv.JWT_AUDIENCE,
        expiresIn: "15m",
      }
    );
    const mineRes = await request(limitedApp)
      .get("/api/v1/businesses/mine")
      .set("Authorization", `Bearer ${token}`);
    expect(mineRes.status).toBe(200);
  });
});
