import { describe, expect, it, vi } from "vitest";
import {
  formatMemberCode,
  getIstYear,
  getMemberCodeCounterId,
  MEMBER_CODE_MAX_SEQUENCE,
} from "../utils/memberCode.js";
import {
  formatCoarseLocation,
  formatOwnerLocation,
  mergeLocation,
  stripPrivateLocationFields,
  validateMergedLocation,
  coarseLocationPatchSchema,
} from "../utils/location.js";
import {
  createMemberProfileSchema,
  listMembersQuerySchema,
  updateMemberProfileSchema,
} from "../validators/member.validator.js";
import {
  createBusinessSchema,
  listPublicBusinessesQuerySchema,
} from "../modules/business/business.validator.js";
import { adminUpdateMemberSchema } from "../modules/admin/admin.validator.js";
import { adminUpdateBusinessSchema } from "../modules/admin/admin.business.validator.js";
import { createMemberService } from "../services/member.service.js";
import { createBusinessService } from "../modules/business/business.service.js";
import { createAdminBusinessService } from "../modules/admin/admin.business.service.js";
import { createAdminService } from "../modules/admin/admin.service.js";
import { sanitizeMetadata } from "../modules/admin/admin.audit.service.js";
import { runMemberCodeBackfill } from "../scripts/backfill-member-code.js";
import { Member } from "../models/Member.js";
import { Business } from "../models/Business.js";

function makeOid(hex) {
  return {
    _hex: hex,
    toString() {
      return hex;
    },
  };
}

function createInMemoryCounter(initial = {}) {
  const store = new Map(Object.entries(initial).map(([k, v]) => [k, { _id: k, seq: v }]));

  const snapshot = () => new Map([...store.entries()].map(([k, v]) => [k, { ...v }]));
  const restore = (snap) => {
    store.clear();
    for (const [k, v] of snap.entries()) store.set(k, v);
  };

  return {
    store,
    snapshot,
    restore,
    findById(id) {
      const val = store.get(id) ? { ...store.get(id) } : null;
      const chain = {
        lean: async () => val,
        session: () => chain,
        then: (res, rej) => Promise.resolve(val).then(res, rej),
      };
      return chain;
    },
    async findOneAndUpdate(filter, update, options = {}) {
      const id = filter._id;
      let doc = store.get(id);
      if (!doc && options.upsert) {
        doc = { _id: id, seq: 0 };
        store.set(id, doc);
      }
      if (!doc) return null;
      if (update.$inc?.seq !== undefined) doc.seq += update.$inc.seq;
      if (update.$set?.seq !== undefined) doc.seq = update.$set.seq;
      return { ...doc };
    },
  };
}

function applyDotSet(target, $set = {}, $unset = {}) {
  for (const [path, value] of Object.entries($set)) {
    const parts = path.split(".");
    let cur = target;
    for (let i = 0; i < parts.length - 1; i += 1) {
      if (!cur[parts[i]] || typeof cur[parts[i]] !== "object") cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = value;
  }
  for (const path of Object.keys($unset)) {
    const parts = path.split(".");
    let cur = target;
    for (let i = 0; i < parts.length - 1; i += 1) {
      cur = cur?.[parts[i]];
    }
    if (cur && typeof cur === "object") delete cur[parts[parts.length - 1]];
  }
}

function matchSimple(doc, filter = {}) {
  for (const [key, cond] of Object.entries(filter)) {
    if (key === "$or") {
      if (!cond.some((sub) => matchSimple(doc, sub))) return false;
      continue;
    }
    const parts = key.split(".");
    const val = parts.reduce((acc, p) => (acc == null ? undefined : acc[p]), doc);
    if (cond instanceof RegExp) {
      if (typeof val !== "string" || !cond.test(val)) return false;
    } else if (cond && typeof cond === "object" && !Array.isArray(cond)) {
      if ("$ne" in cond && val === cond.$ne) return false;
      if ("$in" in cond && !cond.$in.includes(val)) return false;
      if ("$exists" in cond) {
        const exists = val !== undefined;
        if (exists !== cond.$exists) return false;
      }
    } else if (val !== cond) {
      if (val?.toString?.() === cond?.toString?.()) continue;
      return false;
    }
  }
  return true;
}

describe("Phase 5B — Member ID utilities & IST year boundaries", () => {
  it("computes IST year boundaries accurately around UTC rollover", () => {
    expect(getIstYear("2026-12-31T18:29:59.999Z")).toBe(2026);
    expect(getIstYear("2026-12-31T18:30:00.000Z")).toBe(2027);
    expect(getMemberCodeCounterId(2027)).toBe("member_code_2027");
  });

  it("formats MC-YYYY-XXXXXX and fails loudly on sequence overflow", () => {
    expect(formatMemberCode(2026, 1)).toBe("MC-2026-000001");
    expect(formatMemberCode(2026, 42)).toBe("MC-2026-000042");
    expect(formatMemberCode(2026, MEMBER_CODE_MAX_SEQUENCE)).toBe("MC-2026-999999");
    expect(() => formatMemberCode(2026, MEMBER_CODE_MAX_SEQUENCE + 1)).toThrow(
      /capacity exceeded/i
    );
  });
});

describe("Phase 5B — Transactional memberCode generation & rollback safety", () => {
  function setupMemberEnv({ failOnCreate, nowIso = "2026-12-31T19:00:00.000Z" } = {}) {
    const members = [];
    const counter = createInMemoryCounter();
    let seqId = 1;
    let queue = Promise.resolve();

    const runInTransaction = (work) => {
      const next = queue.then(async () => {
        const mSnap = structuredClone(members);
        const cSnap = counter.snapshot();
        try {
          return await work({ id: "mock-tx" });
        } catch (err) {
          members.length = 0;
          members.push(...mSnap);
          counter.restore(cSnap);
          throw err;
        }
      });
      queue = next.catch(() => {});
      return next;
    };

    const withChain = (doc) => ({
      select: () => withChain(doc),
      session: () => withChain(doc),
      then: (res, rej) => Promise.resolve(doc).then(res, rej),
    });

    const MemberModel = {
      findOne: (q) => withChain(members.find((m) => matchSimple(m, q)) || null),
      findById: (id) =>
        withChain(members.find((m) => m._id.toString() === id.toString()) || null),
      async create(docs) {
        const payload = Array.isArray(docs) ? docs[0] : docs;
        if (failOnCreate) await failOnCreate(payload, members);
        if (members.some((m) => m.userId === payload.userId)) {
          const e = new Error("dup userId");
          e.code = 11000;
          e.keyPattern = { userId: 1 };
          throw e;
        }
        if (payload.memberCode && members.some((m) => m.memberCode === payload.memberCode)) {
          const e = new Error("dup memberCode");
          e.code = 11000;
          e.keyPattern = { memberCode: 1 };
          throw e;
        }
        const idHex = String(seqId++).padStart(24, "0");
        const doc = {
          ...structuredClone(payload),
          _id: idHex,
          approvalStatus: payload.approvalStatus || "pending",
          createdAt: new Date(nowIso),
          updatedAt: new Date(nowIso),
        };
        members.push(doc);
        return Array.isArray(docs) ? [structuredClone(doc)] : structuredClone(doc);
      },
      findOneAndUpdate(filter, update) {
        const found = members.find((m) => matchSimple(m, filter));
        if (!found) return withChain(null);
        applyDotSet(found, update.$set, update.$unset);
        return withChain(structuredClone(found));
      },
      async aggregate(pipeline) {
        let rows = members.map((m) => ({
          ...structuredClone(m),
          account: { status: "active", emailVerifiedAt: new Date(), mobileVerifiedAt: null },
        }));
        const firstMatch = pipeline.find((s) => s.$match)?.$match;
        if (firstMatch) rows = rows.filter((r) => matchSimple(r, firstMatch));
        // Emulate explicit coarse-only projection
        const data = rows.map((r) => ({
          _id: r._id,
          memberCode: r.memberCode,
          fullName: r.fullName,
          gotra: r.gotra,
          kshetra: r.kshetra,
          abmmId: r.abmmId,
          cardTheme: r.cardTheme,
          location: formatCoarseLocation(r.location),
          visibility: r.visibility,
          business: r.business,
          linkedBusinesses: [],
        }));
        return [{ data, total: [{ count: data.length }] }];
      },
    };

    const service = createMemberService({
      MemberModel,
      CounterModel: counter,
      runInTransaction,
      nowFn: () => new Date(nowIso),
    });

    return { members, counter, MemberModel, service };
  }

  it("generates sequential IST-year memberCodes under concurrent registrations (mocked tx)", async () => {
    const { service, counter } = setupMemberEnv({ nowIso: "2026-12-31T18:30:00.000Z" });
    const [a, b, c] = await Promise.all([
      service.createOwnProfile("u1", {
        fullName: "Asha Maheshwari",
        gotra: "Laddha",
        location: { country: "India", state: "MP", city: "Indore", area: "Annapurna" },
      }),
      service.createOwnProfile("u2", {
        fullName: "Bharat Somani",
        gotra: "Somani",
        location: { country: "India", state: "MP", city: "Ujjain" },
      }),
      service.createOwnProfile("u3", {
        fullName: "Chetan Kabra",
        gotra: "Kabra",
        kshetra: "Madhya",
      }),
    ]);

    expect([a.memberCode, b.memberCode, c.memberCode]).toEqual([
      "MC-2027-000001",
      "MC-2027-000002",
      "MC-2027-000003",
    ]);
    expect(counter.store.get("member_code_2027").seq).toBe(3);
  });

  it("rolls back counter increment on failed transaction and duplicate registration", async () => {
    const { service, counter } = setupMemberEnv({
      failOnCreate: async (payload) => {
        if (payload.userId === "u_fail") throw new Error("Simulated write failure");
      },
    });

    await expect(
      service.createOwnProfile("u_fail", {
        fullName: "Fail User",
        gotra: "Laddha",
        kshetra: "Annapurna",
      })
    ).rejects.toThrow("Simulated write failure");

    // Failed tx rolled back counter completely — next member gets 000001
    expect(counter.store.size).toBe(0);
    const created = await service.createOwnProfile("u_ok", {
      fullName: "Ok User",
      gotra: "Laddha",
      kshetra: "Annapurna",
    });
    expect(created.memberCode).toBe("MC-2027-000001");

    // Duplicate registration rejects BEFORE consuming another sequence number
    await expect(
      service.createOwnProfile("u_ok", {
        fullName: "Dup User",
        gotra: "Laddha",
        kshetra: "Annapurna",
      })
    ).rejects.toMatchObject({ statusCode: 409, code: "MEMBER_PROFILE_EXISTS" });
    expect(counter.store.get("member_code_2027").seq).toBe(1);
  });

  it("fails loudly on stale counter duplicate memberCode without blind retry", async () => {
    let calls = 0;
    const { service } = setupMemberEnv({
      failOnCreate: async () => {
        calls += 1;
        const e = new Error("E11000 duplicate memberCode");
        e.code = 11000;
        e.keyPattern = { memberCode: 1 };
        throw e;
      },
    });

    await expect(
      service.createOwnProfile("u_stale", {
        fullName: "Stale Counter",
        gotra: "Laddha",
        kshetra: "Annapurna",
      })
    ).rejects.toMatchObject({ statusCode: 409, code: "MEMBER_CODE_COUNTER_CONFLICT" });
    expect(calls).toBe(1);
  });

  it("retries bounded transient WriteConflict (code 112) cleanly", async () => {
    let attempts = 0;
    const { service } = setupMemberEnv({
      failOnCreate: async () => {
        attempts += 1;
        if (attempts < 2) {
          const e = new Error("WriteConflict");
          e.code = 112;
          throw e;
        }
      },
    });

    const created = await service.createOwnProfile("u_retry", {
      fullName: "Retry User",
      gotra: "Laddha",
      kshetra: "Annapurna",
    });
    expect(attempts).toBe(2);
    expect(created.memberCode).toBe("MC-2027-000001");
  });

  it("preserves legacy abmmId read-only and hides private location fields publicly", async () => {
    const { service, members } = setupMemberEnv();
    const created = await service.createOwnProfile("u_priv", {
      fullName: "Privacy Member",
      gotra: "Laddha",
      location: {
        country: "India",
        state: "Madhya Pradesh",
        city: "Indore",
        area: "Annapurna",
        postalCode: "452009",
        latitude: 22.6951,
        longitude: 75.8398,
        source: "gps",
      },
    });

    // Simulate legacy official abmmId + approved status on persisted doc
    members[0].abmmId = "ABMM-MP-2024-1111";
    members[0].approvalStatus = "approved";

    // Owner gets private location
    expect(created.location).toMatchObject({
      country: "India",
      state: "Madhya Pradesh",
      city: "Indore",
      area: "Annapurna",
      postalCode: "452009",
      latitude: 22.6951,
      longitude: 75.8398,
      source: "gps",
    });

    // Public list omits postalCode, latitude, longitude, source while keeping memberCode & abmmId
    const pub = await service.listPublicMembers({ city: "indore", area: "annapurna" });
    expect(pub.pagination.total).toBe(1);
    const publicMember = pub.members[0];
    expect(publicMember.memberCode).toBe(created.memberCode);
    expect(publicMember.abmmId).toBe("ABMM-MP-2024-1111");
    expect(publicMember.location).toEqual({
      country: "India",
      state: "Madhya Pradesh",
      city: "Indore",
      area: "Annapurna",
    });
    expect(publicMember.location.postalCode).toBeUndefined();
    expect(publicMember.location.latitude).toBeUndefined();
    expect(publicMember.location.longitude).toBeUndefined();
    expect(publicMember.location.source).toBeUndefined();

    // Partial owner update preserves coordinates & postalCode and never resets approval
    const updated = await service.updateOwnProfile("u_priv", { location: { area: "Sudama Nagar" } });
    expect(updated.approvalStatus).toBe("approved");
    expect(updated.location).toMatchObject({
      country: "India",
      state: "Madhya Pradesh",
      city: "Indore",
      area: "Sudama Nagar",
      postalCode: "452009",
      latitude: 22.6951,
      longitude: 75.8398,
    });
  });
});

describe("Phase 5B — Validators, privacy guards & schema immutability", () => {
  it("rejects client-supplied memberCode and manual abmmId on owner endpoints", () => {
    expect(
      createMemberProfileSchema.safeParse({
        fullName: "Test User",
        gotra: "Laddha",
        kshetra: "Annapurna",
        memberCode: "MC-2026-999999",
      }).success
    ).toBe(false);

    expect(
      createMemberProfileSchema.safeParse({
        fullName: "Test User",
        gotra: "Laddha",
        kshetra: "Annapurna",
        abmmId: "ABMM-123",
      }).success
    ).toBe(false);

    expect(
      updateMemberProfileSchema.safeParse({ memberCode: "MC-2026-000001" }).success
    ).toBe(false);

    expect(
      updateMemberProfileSchema.safeParse({ abmmId: "ABMM-123" }).success
    ).toBe(false);

    expect(
      adminUpdateMemberSchema.safeParse({ memberCode: "MC-2026-000001" }).success
    ).toBe(false);
  });

  it("enforces location OR legacy kshetra on create and paired finite coords", () => {
    expect(
      createMemberProfileSchema.safeParse({ fullName: "No Loc", gotra: "Laddha" }).success
    ).toBe(false);

    expect(
      createBusinessSchema.safeParse({ name: "My Shop", category: "Electronics & IT" }).success
    ).toBe(false);

    // Partial coordinates rejected
    expect(
      validateMergedLocation({
        country: "India",
        state: "MP",
        city: "Indore",
        latitude: 22.7,
      }).length
    ).toBeGreaterThan(0);

    // Out-of-range / NaN rejected
    expect(
      validateMergedLocation({
        country: "India",
        state: "MP",
        city: "Indore",
        latitude: 95,
        longitude: 75.8,
      }).length
    ).toBeGreaterThan(0);

    expect(
      validateMergedLocation({
        country: "India",
        state: "MP",
        city: "Indore",
        latitude: Number.NaN,
        longitude: 75.8,
      }).length
    ).toBeGreaterThan(0);

    // Admin coarse-only schema forbids private location fields
    expect(coarseLocationPatchSchema.safeParse({ latitude: 22.7 }).success).toBe(false);
    expect(coarseLocationPatchSchema.safeParse({ postalCode: "452001" }).success).toBe(false);
    expect(adminUpdateBusinessSchema.safeParse({ location: { longitude: 75.8 } }).success).toBe(
      false
    );
  });

  it("sanitizes private location keys from AuditLog metadata and Mongoose toJSON()", () => {
    const clean = sanitizeMetadata({
      changedFields: ["location.area"],
      nested: { latitude: 22.7, longitude: 75.8, postalCode: "452001", city: "Indore" },
      arr: [{ lat: 22.7, lng: 75.8, coordinates: [75.8, 22.7], ok: true }],
    });
    expect(clean.nested).toEqual({ city: "Indore" });
    expect(clean.arr).toEqual([{ ok: true }]);

    const ret = {
      location: {
        country: "India",
        state: "MP",
        city: "Indore",
        area: "Annapurna",
        postalCode: "452009",
        latitude: 22.7,
        longitude: 75.8,
        source: "gps",
      },
    };
    stripPrivateLocationFields(ret);
    expect(ret.location).toEqual({
      country: "India",
      state: "MP",
      city: "Indore",
      area: "Annapurna",
    });

    expect(Member.schema.path("memberCode").options.immutable).toBe(true);
    expect(listMembersQuerySchema.parse({ city: "Indore", state: "MP", area: "Annapurna" })).toMatchObject({
      city: "Indore",
      state: "MP",
      area: "Annapurna",
    });
    expect(listPublicBusinessesQuerySchema.parse({ city: "Indore" })).toMatchObject({
      city: "Indore",
    });
    expect(
      Business.schema.indexes().some(([keys]) => keys["location.city"] === 1 && keys["location.state"] === 1)
    ).toBe(true);
    expect(
      Member.schema.indexes().some(([keys, opts]) => keys.memberCode === 1 && opts.unique && opts.sparse)
    ).toBe(true);
  });

  it("merges partial locations safely without dropping existing fields", () => {
    const merged = mergeLocation(
      {
        country: "India",
        state: "MP",
        city: "Indore",
        area: "Annapurna",
        postalCode: "452009",
        latitude: 22.6951,
        longitude: 75.8398,
        source: "gps",
      },
      { area: "Vijay Nagar" }
    );
    expect(merged).toMatchObject({
      country: "India",
      state: "MP",
      city: "Indore",
      area: "Vijay Nagar",
      postalCode: "452009",
      latitude: 22.6951,
      longitude: 75.8398,
      source: "gps",
    });
    expect(formatOwnerLocation(merged).latitude).toBe(22.6951);
    expect(formatCoarseLocation(merged).latitude).toBeUndefined();
  });
});

describe("Phase 5B — Business location moderation & Admin coarse edits", () => {
  it("resets approved business on coarse location edit, preserves approval on coord-only edit", async () => {
    const biz = {
      _id: "bbbbbbbbbbbbbbbbbbbbbbbb",
      ownerUserId: "u1",
      ownerMemberId: "m1",
      name: "Test Shop",
      category: "Electronics & IT",
      kshetra: "Annapurna",
      location: {
        country: "India",
        state: "MP",
        city: "Indore",
        area: "Annapurna",
        postalCode: "452009",
        latitude: 22.6951,
        longitude: 75.8398,
        source: "gps",
      },
      address: "Shop 1",
      mapUrl: "",
      approvalStatus: "approved",
      isActive: true,
      archivedAt: null,
      visibility: { showAddress: true, showBusinessPhone: false, showWhatsappNumber: false },
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const withChain = (doc) => ({
      select: () => withChain(doc),
      session: () => withChain(doc),
      then: (res, rej) => Promise.resolve(doc).then(res, rej),
    });

    const BusinessModel = {
      findOne: (q) => withChain(matchSimple(biz, q) ? structuredClone(biz) : null),
      findById: () => withChain(structuredClone(biz)),
      findOneAndUpdate(filter, update) {
        if (!matchSimple(biz, filter)) return withChain(null);
        applyDotSet(biz, update.$set, update.$unset);
        return withChain(structuredClone(biz));
      },
      async aggregate() {
        // Only approved businesses are returned publicly
        if (biz.approvalStatus !== "approved") return [];
        return [{ ...structuredClone(biz), ownerMember: { fullName: "Owner", gotra: "Laddha" } }];
      },
    };

    const service = createBusinessService({ BusinessModel, MemberModel: {}, UserModel: {} });

    // 1. Coordinate-only correction keeps approvalStatus === "approved"
    const coordRes = await service.updateMyBusiness("u1", biz._id.toString(), {
      location: { latitude: 22.696, longitude: 75.84 },
    });
    expect(coordRes.resetToPending).toBe(false);
    expect(coordRes.business.approvalStatus).toBe("approved");
    expect(coordRes.business.location.latitude).toBe(22.696);

    // 2. Coarse location change (area) resets approvalStatus -> "pending"
    const areaRes = await service.updateMyBusiness("u1", biz._id.toString(), {
      location: { area: "Vijay Nagar" },
    });
    expect(areaRes.resetToPending).toBe(true);
    expect(areaRes.business.approvalStatus).toBe("pending");

    // 3. Re-approve and verify Admin coarse location edit also resets to pending
    biz.approvalStatus = "approved";
    const auditLogs = [];
    const adminBiz = createAdminBusinessService({
      BusinessModel,
      MemberModel: {},
      auditService: {
        recordAuditLog: vi.fn(async (entry) => {
          auditLogs.push(entry);
        }),
      },
      runInTransaction: async (work) => work({}),
    });

    const adminRes = await adminBiz.updateBusinessByAdmin({
      actor: { id: "admin1", role: "directory_admin" },
      businessId: biz._id.toString(),
      input: { location: { city: "Bhopal" } },
    });
    expect(adminRes.resetToPending).toBe(true);
    expect(adminRes.business.approvalStatus).toBe("pending");
    expect(adminRes.business.location).toEqual({
      country: "India",
      state: "MP",
      city: "Bhopal",
      area: "Vijay Nagar",
    });
    expect(auditLogs[0].changedFields).toContain("location.city");
    expect(auditLogs[0].changedFields).toContain("approvalStatus");

    // Verify Admin member update returns coarse location only (no coords/postalCode)
    const memberDoc = {
      _id: makeOid("cccccccccccccccccccccccc"),
      fullName: "Admin Mem",
      gotra: "Laddha",
      kshetra: "Annapurna",
      memberCode: "MC-2026-000005",
      abmmId: "ABMM-OLD",
      location: {
        country: "India",
        state: "MP",
        city: "Indore",
        area: "Annapurna",
        postalCode: "452009",
        latitude: 22.7,
        longitude: 75.8,
        source: "gps",
      },
      approvalStatus: "approved",
    };
    const adminMem = createAdminService({
      MemberModel: {
        findById: () => withChain(memberDoc),
        findOneAndUpdate: (_f, u) => {
          applyDotSet(memberDoc, u.$set, u.$unset);
          return withChain(memberDoc);
        },
      },
      auditService: { recordAuditLog: vi.fn(async () => {}) },
      runInTransaction: async (work) => work({}),
    });
    const updMem = await adminMem.updateMemberByAdmin({
      actor: { id: "admin1", role: "directory_admin" },
      memberId: memberDoc._id.toString(),
      input: { location: { area: "Palasia" } },
    });
    expect(updMem.memberCode).toBe("MC-2026-000005");
    expect(updMem.abmmId).toBe("ABMM-OLD");
    expect(updMem.location).toEqual({
      country: "India",
      state: "MP",
      city: "Indore",
      area: "Palasia",
    });
    expect(updMem.approvalStatus).toBe("approved");
  });
});

describe("Phase 5B/5F.1 — memberCode backfill script & immutable field regression", () => {
  function setupBackfillFixtures({ forceStripImmutable = false } = {}) {
    const members = [
      {
        _id: "000000000000000000000001",
        createdAt: new Date("2026-02-01T10:00:00Z"),
        memberCode: "MC-2026-000004",
        abmmId: "ABMM-LEGACY-1",
      },
      {
        _id: "000000000000000000000002",
        createdAt: new Date("2026-03-01T10:00:00Z"),
        abmmId: "ABMM-LEGACY-2",
      },
      {
        _id: "000000000000000000000003",
        createdAt: new Date("2026-12-31T18:35:00Z"), // 2027 in IST!
      },
    ];
    const counter = createInMemoryCounter({ member_code_2026: 2 }); // stale counter (< max existing 4)
    const updateCalls = [];

    const runWithRollback = async (work) => {
      const mSnap = structuredClone(members);
      const cSnap = counter.snapshot();
      try {
        return await work({ id: "mock-tx" });
      } catch (err) {
        members.length = 0;
        members.push(...mSnap);
        counter.restore(cSnap);
        throw err;
      }
    };

    const MemberModel = {
      find(filter) {
        let rows = members.filter((m) => matchSimple(m, filter));
        const chain = {
          select: () => chain,
          sort: () => {
            rows = [...rows].sort(
              (a, b) => a.createdAt - b.createdAt || a._id.localeCompare(b._id)
            );
            return chain;
          },
          lean: async () => rows.map((r) => ({ ...r })),
        };
        return chain;
      },
      findOne(filter) {
        const found = members.find((m) => matchSimple(m, filter)) || null;
        const chain = {
          select: () => chain,
          session: async () => (found ? { ...found } : null),
        };
        return chain;
      },
      async findOneAndUpdate(filter, update, options = {}) {
        updateCalls.push({ filter, update, options });
        const found = members.find((m) => matchSimple(m, filter));
        if (!found) return null;

        // Simulate real Mongoose `immutable: true` stripping unless `overwriteImmutable: true`.
        const safeSet = { ...(update.$set || {}) };
        if (forceStripImmutable || !options.overwriteImmutable) {
          delete safeSet.memberCode;
        }
        applyDotSet(found, safeSet, update.$unset);
        return { ...found };
      },
    };

    return { members, counter, MemberModel, updateCalls, runWithRollback };
  }

  it("performs dry-run without writing and applies idempotently with immutable override & counter reconciliation", async () => {
    const { members, counter, MemberModel, updateCalls, runWithRollback } = setupBackfillFixtures();

    const dry = await runMemberCodeBackfill({
      MemberModel,
      CounterModel: counter,
      apply: false,
      runInTransaction: runWithRollback,
    });
    expect(dry.mode).toBe("dry-run");
    expect(dry.existingWithCode).toBe(1);
    expect(dry.eligible).toBe(2);
    expect(dry.assigned).toBe(0);
    expect(updateCalls).toHaveLength(0);
    expect(members[1].memberCode).toBeUndefined();
    expect(dry.plannedByYear).toEqual({ 2026: 1, 2027: 1 });

    const applied = await runMemberCodeBackfill({
      MemberModel,
      CounterModel: counter,
      apply: true,
      runInTransaction: runWithRollback,
    });
    expect(applied.assigned).toBe(2);
    expect(applied.failed).toBe(0);
    expect(updateCalls.every((c) => c.options.overwriteImmutable === true)).toBe(true);
    expect(updateCalls.every((c) => c.options.returnDocument === "after")).toBe(true);
    expect(updateCalls.every((c) => !("new" in c.options))).toBe(true);
    expect(members[0].memberCode).toBe("MC-2026-000004"); // unchanged
    expect(members[0].abmmId).toBe("ABMM-LEGACY-1"); // preserved
    expect(members[1].memberCode).toBe("MC-2026-000005"); // reconciled past max=4
    expect(members[1].abmmId).toBe("ABMM-LEGACY-2"); // preserved
    expect(members[2].memberCode).toBe("MC-2027-000001"); // IST year 2027!
    expect(counter.store.get("member_code_2026").seq).toBe(5);
    expect(counter.store.get("member_code_2027").seq).toBe(1);

    // Second run is a clean idempotent no-op
    const rerun = await runMemberCodeBackfill({
      MemberModel,
      CounterModel: counter,
      apply: true,
      runInTransaction: runWithRollback,
    });
    expect(rerun.eligible).toBe(0);
    expect(rerun.assigned).toBe(0);
    expect(rerun.failed).toBe(0);
  });

  it("aborts transaction and rolls back counter when memberCode is not persisted (mocked tx)", async () => {
    const { members, counter, MemberModel, runWithRollback } = setupBackfillFixtures({
      forceStripImmutable: true,
    });

    const summary = await runMemberCodeBackfill({
      MemberModel,
      CounterModel: counter,
      apply: true,
      runInTransaction: runWithRollback,
    });

    expect(summary.assigned).toBe(0);
    expect(summary.failed).toBe(2);
    expect(summary.failures).toHaveLength(2);
    expect(summary.failures[0].reason).toMatch(/memberCode/i);
    // Counter rolled back completely on both failed transactions
    expect(counter.store.get("member_code_2026").seq).toBe(2);
    expect(counter.store.has("member_code_2027")).toBe(false);
    expect(members[0].memberCode).toBe("MC-2026-000004");
    expect(members[1].memberCode).toBeUndefined();
    expect(members[2].memberCode).toBeUndefined();
  });

  it("does not inflate assigned count or plannedByYear when transaction retries once (mocked tx)", async () => {
    const { members, counter, MemberModel, runWithRollback } = setupBackfillFixtures();
    let txCalls = 0;
    const retryingTx = async (work) => {
      txCalls += 1;
      if (txCalls === 1) {
        // First attempt runs work then throws transient failure after writing inside tx
        const mSnap = structuredClone(members);
        const cSnap = counter.snapshot();
        await work({ id: "attempt-1" });
        members.length = 0;
        members.push(...mSnap);
        counter.restore(cSnap);
        return runWithRollback(work);
      }
      return runWithRollback(work);
    };

    const summary = await runMemberCodeBackfill({
      MemberModel,
      CounterModel: counter,
      apply: true,
      runInTransaction: retryingTx,
    });

    expect(summary.assigned).toBe(2);
    expect(summary.failed).toBe(0);
    expect(summary.plannedByYear).toEqual({ 2026: 1, 2027: 1 });
    expect(counter.store.get("member_code_2026").seq).toBe(5);
    expect(counter.store.get("member_code_2027").seq).toBe(1);
    expect(members[1].memberCode).toBe("MC-2026-000005");
  });
});
