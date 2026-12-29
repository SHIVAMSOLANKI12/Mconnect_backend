import mongoose from "mongoose";
import {
  BUSINESS_APPROVAL_STATUSES,
  COLLECTIONS,
  HTTP_STATUS,
  MEMBER_APPROVAL_STATUSES,
  USER_STATUSES,
} from "../constants/domain.js";
import { Counter } from "../models/Counter.js";
import { Member, OWNER_MEMBER_PROJECTION, PUBLIC_MEMBER_PROJECTION } from "../models/Member.js";
import {
  DEFAULT_MAX_ACTIVE_BUSINESSES,
  formatBusinessHours,
  formatPublicCommunityOffer,
} from "../modules/business/business.constants.js";
import { AppError } from "../utils/AppError.js";
import {
  applyLocationQueryFilters,
  buildPublicLocationProjection,
  formatCoarseLocation,
  formatOwnerLocation,
  LOCATION_ALL_FIELDS,
  mergeLocation,
  validateMergedLocation,
} from "../utils/location.js";
import {
  formatMemberCode,
  getIstYear,
  getMemberCodeCounterId,
  isMemberCodeDuplicateKeyError,
  isTransientTransactionError,
  isUserIdDuplicateKeyError,
} from "../utils/memberCode.js";

const MAX_MEMBER_CREATE_TX_RETRIES = 3;

function escapeRegex(input) {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function applySession(query, session) {
  if (session && typeof query?.session === "function") {
    return query.session(session);
  }
  return query;
}

function applySelect(query, projection) {
  if (typeof query?.select === "function") {
    return query.select(projection);
  }
  return query;
}

function defaultRunInTransaction(work) {
  return (async () => {
    const session = await mongoose.startSession();
    try {
      let result;
      await session.withTransaction(async () => {
        result = await work(session);
      });
      return result;
    } finally {
      await session.endSession();
    }
  })();
}

const PUBLIC_PROJECTION_STAGE = {
  fullName: 1,
  gotra: 1,
  kshetra: 1,
  location: buildPublicLocationProjection("$location"),
  memberCode: 1,
  abmmId: 1,
  profilePhoto: 1,
  cardTheme: 1,
  business: 1,
  visibility: 1,
  mobile: 1,
  createdAt: 1,
  isMobileVerified: {
    $ne: [{ $ifNull: ["$account.mobileVerifiedAt", null] }, null],
  },
};

/**
 * Safe read-only `$lookup` linking public approved Member profiles to their
 * publicly eligible registered Businesses via BOTH `ownerMemberId` and `ownerUserId`.
 * Never projects private contacts, addresses, owner IDs, QR tokens, notification
 * preferences, moderation metadata, or disabled community offers.
 */
export const PUBLIC_LINKED_BUSINESSES_LOOKUP_STAGE = {
  $lookup: {
    from: COLLECTIONS.BUSINESSES,
    let: {
      memberId: "$_id",
      ownerUserId: "$userId",
    },
    pipeline: [
      {
        $match: {
          $expr: {
            $and: [
              { $eq: ["$ownerMemberId", "$$memberId"] },
              { $eq: ["$ownerUserId", "$$ownerUserId"] },
            ],
          },
          approvalStatus: BUSINESS_APPROVAL_STATUSES.APPROVED,
          isActive: true,
          archivedAt: null,
        },
      },
      { $sort: { isPrimary: -1, createdAt: -1, _id: -1 } },
      { $limit: DEFAULT_MAX_ACTIVE_BUSINESSES },
      {
        $project: {
          name: 1,
          designation: 1,
          category: 1,
          kshetra: 1,
          location: buildPublicLocationProjection("$location"),
          logoUrl: 1,
          website: 1,
          mapUrl: {
            $cond: [{ $eq: ["$visibility.showAddress", true] }, "$mapUrl", "$$REMOVE"],
          },
          visibility: {
            showAddress: "$visibility.showAddress",
          },
          isPrimary: 1,
          businessHours: 1,
          communityOffer: {
            $cond: [
              { $eq: ["$communityOffer.enabled", true] },
              {
                enabled: true,
                title: "$communityOffer.title",
                description: "$communityOffer.description",
                discountPercent: "$communityOffer.discountPercent",
                couponCode: "$communityOffer.couponCode",
              },
              "$$REMOVE",
            ],
          },
        },
      },
    ],
    as: "linkedBusinesses",
  },
};

/**
 * Explicit allowlist formatter for read-only linked business summaries inside
 * public member responses. Double-guards `showAddress` for `mapUrl` and strips
 * disabled offers and all internal/private fields.
 */
export function formatPublicLinkedBusiness(biz) {
  const showAddress = biz.visibility?.showAddress === true;
  const publicOffer = formatPublicCommunityOffer(biz.communityOffer);

  return {
    id: biz._id.toString(),
    name: biz.name,
    designation: biz.designation || "",
    category: biz.category,
    kshetra: biz.kshetra || null,
    location: formatCoarseLocation(biz.location),
    logoUrl: biz.logoUrl || "",
    website: biz.website || "",
    ...(showAddress ? { mapUrl: biz.mapUrl || "" } : {}),
    isPrimary: Boolean(biz.isPrimary),
    businessHours: formatBusinessHours(biz.businessHours),
    ...(publicOffer ? { communityOffer: publicOffer } : {}),
  };
}

const ACTIVE_VERIFIED_ACCOUNT_STAGES = [
  {
    $lookup: {
      from: COLLECTIONS.USERS,
      localField: "userId",
      foreignField: "_id",
      pipeline: [
        {
          $project: {
            status: 1,
            emailVerifiedAt: 1,
            mobileVerifiedAt: 1,
          },
        },
      ],
      as: "account",
    },
  },
  { $unwind: "$account" },
  {
    $match: {
      "account.status": USER_STATUSES.ACTIVE,
      "account.emailVerifiedAt": { $ne: null },
    },
  },
];

/**
 * Formats a Member document for its authenticated OWNER (`GET /me`, `POST /profile`, `PATCH /profile`).
 * Includes owner's private fields (mobile, homeAddress, homeMapUrl) and visibility preferences.
 * Never exposes authentication credentials, tokens, OTP hashes, or internal Mongoose metadata.
 */
export function formatOwnMemberProfile(member) {
  return {
    id: member._id.toString(),
    memberCode: member.memberCode || null,
    fullName: member.fullName,
    gotra: member.gotra,
    kshetra: member.kshetra || null,
    location: formatOwnerLocation(member.location),
    abmmId: member.abmmId || null,
    mobile: member.mobile || null,
    homeAddress: member.homeAddress || "",
    homeMapUrl: member.homeMapUrl || "",
    profilePhoto: member.profilePhoto || "",
    cardTheme: member.cardTheme,
    business: {
      name: member.business?.name || "",
      designation: member.business?.designation || "",
      category: member.business?.category || "",
      address: member.business?.address || "",
      mapUrl: member.business?.mapUrl || "",
      website: member.business?.website || "",
      products: Array.isArray(member.business?.products) ? member.business.products : [],
    },
    visibility: {
      showMobile: Boolean(member.visibility?.showMobile),
      showHomeAddress: Boolean(member.visibility?.showHomeAddress),
      showBusinessInfo: member.visibility?.showBusinessInfo ?? true,
      showProfilePhoto: member.visibility?.showProfilePhoto ?? true,
    },
    approvalStatus: member.approvalStatus || MEMBER_APPROVAL_STATUSES.PENDING,
    rejectionReason: member.rejectionReason || "",
    approvalReviewedAt: member.approvalReviewedAt || null,
    resubmittedAt: member.resubmittedAt || null,
    createdAt: member.createdAt || null,
    updatedAt: member.updatedAt || null,
  };
}

/**
 * Privacy-first projection helper for public community directory endpoints (Phase 3.2+).
 * - NEVER exposes email, userId, homeAddress, homeMapUrl, or internal account/DB fields.
 * - Exposes mobile ONLY when BOTH `visibility.showMobile === true` AND `isMobileVerified === true`.
 * - Respects `showBusinessInfo` and `showProfilePhoto` visibility preferences.
 * - Includes read-only `businesses` array of eligible registered businesses alongside legacy
 *   `business` subdocument when `showBusinessInfo` is not `false`.
 */
export function formatPublicMemberProfile(member, { isMobileVerified = false } = {}) {
  const showMobile = Boolean(member.visibility?.showMobile);
  const showBusinessInfo = member.visibility?.showBusinessInfo ?? true;
  const showProfilePhoto = member.visibility?.showProfilePhoto ?? true;
  const verifiedMobileFlag = Boolean(isMobileVerified || member.isMobileVerified);

  const linkedBusinesses = Array.isArray(member.linkedBusinesses)
    ? member.linkedBusinesses.map(formatPublicLinkedBusiness)
    : [];

  return {
    id: member._id.toString(),
    memberCode: member.memberCode || null,
    fullName: member.fullName,
    gotra: member.gotra,
    kshetra: member.kshetra || null,
    location: formatCoarseLocation(member.location),
    abmmId: member.abmmId || null,
    cardTheme: member.cardTheme,
    ...(showProfilePhoto && member.profilePhoto ? { profilePhoto: member.profilePhoto } : {}),
    ...(showMobile && verifiedMobileFlag && member.mobile ? { mobile: member.mobile } : {}),
    ...(showBusinessInfo
      ? {
          business: {
            name: member.business?.name || "",
            designation: member.business?.designation || "",
            category: member.business?.category || "",
            address: member.business?.address || "",
            mapUrl: member.business?.mapUrl || "",
            website: member.business?.website || "",
            products: Array.isArray(member.business?.products) ? member.business.products : [],
          },
          businesses: linkedBusinesses,
        }
      : {}),
  };
}

function mapDuplicateKeyError(err) {
  if (isMemberCodeDuplicateKeyError(err)) {
    return new AppError(
      "Member ID sequence is out of sync. Please contact support to reconcile counters.",
      HTTP_STATUS.CONFLICT,
      { code: "MEMBER_CODE_COUNTER_CONFLICT" }
    );
  }
  if (isUserIdDuplicateKeyError(err)) {
    return new AppError(
      "Member profile already exists for this account",
      HTTP_STATUS.CONFLICT,
      { code: "MEMBER_PROFILE_EXISTS" }
    );
  }
  const fields = Object.keys(err?.keyPattern || err?.keyValue || {});
  if (fields.includes("abmmId")) {
    return new AppError(
      "A member profile with this ABMM ID already exists",
      HTTP_STATUS.CONFLICT,
      { code: "ABMM_ID_ALREADY_EXISTS" }
    );
  }
  return new AppError(
    "A member profile with conflicting unique fields already exists",
    HTTP_STATUS.CONFLICT,
    { code: "DUPLICATE_KEY" }
  );
}

/**
 * Builds an explicit allow-listed creation payload (defense in depth alongside Zod `.strict()`).
 * - Always assigns backend-generated immutable `memberCode`.
 * - Never accepts client-supplied `memberCode` or manual `abmmId`.
 */
function buildCreatePayload(userId, input, memberCode) {
  const payload = {
    userId,
    memberCode,
    fullName: input.fullName,
    gotra: input.gotra,
  };

  if (input.kshetra !== undefined) payload.kshetra = input.kshetra;
  if (input.location !== undefined) {
    const mergedLocation = mergeLocation(null, input.location);
    const locationIssues = validateMergedLocation(mergedLocation, { requireCoarse: true });
    if (locationIssues.length > 0) {
      throw new AppError("Validation failed", HTTP_STATUS.BAD_REQUEST, {
        code: "VALIDATION_ERROR",
        details: locationIssues,
      });
    }
    payload.location = mergedLocation;
  }
  if (input.mobile) payload.mobile = input.mobile;
  if (input.homeAddress !== undefined) payload.homeAddress = input.homeAddress;
  if (input.homeMapUrl !== undefined) payload.homeMapUrl = input.homeMapUrl;
  if (input.profilePhoto !== undefined) payload.profilePhoto = input.profilePhoto;
  if (input.cardTheme !== undefined) payload.cardTheme = input.cardTheme;

  if (input.business) {
    payload.business = {};
    for (const key of ["name", "designation", "category", "address", "mapUrl", "website", "products"]) {
      if (input.business[key] !== undefined) {
        payload.business[key] = input.business[key];
      }
    }
  }

  if (input.visibility) {
    payload.visibility = {};
    for (const key of ["showMobile", "showHomeAddress", "showBusinessInfo", "showProfilePhoto"]) {
      if (input.visibility[key] !== undefined) {
        payload.visibility[key] = input.visibility[key];
      }
    }
  }

  return payload;
}

/**
 * Builds safe `$set` / `$unset` update operators using dot-notation for nested subdocuments
 * so partial updates never wipe untouched sibling properties.
 */
function buildUpdateOperations(input) {
  const $set = {};
  const $unset = {};

  for (const key of ["fullName", "gotra", "kshetra", "homeAddress", "homeMapUrl", "profilePhoto", "cardTheme"]) {
    if (input[key] !== undefined) {
      $set[key] = input[key];
    }
  }

  // Sparse unique/optional personal mobile: unset when cleared to null
  // Note: `memberCode` (immutable) and legacy `abmmId` are NEVER editable by the owner.
  if (input.mobile === null) {
    $unset.mobile = "";
  } else if (input.mobile !== undefined) {
    $set.mobile = input.mobile;
  }

  if (input.business) {
    for (const key of ["name", "designation", "category", "address", "mapUrl", "website", "products"]) {
      if (input.business[key] !== undefined) {
        $set[`business.${key}`] = input.business[key];
      }
    }
  }

  if (input.visibility) {
    for (const key of ["showMobile", "showHomeAddress", "showBusinessInfo", "showProfilePhoto"]) {
      if (input.visibility[key] !== undefined) {
        $set[`visibility.${key}`] = input.visibility[key];
      }
    }
  }

  const update = {};
  if (Object.keys($set).length > 0) update.$set = $set;
  if (Object.keys($unset).length > 0) update.$unset = $unset;
  return update;
}

/**
 * Creates authenticated Member Profile service (Phase 3.1).
 * Directory listing, search, and public card endpoints belong to Phase 3.2+.
 */
export function createMemberService({
  MemberModel = Member,
  CounterModel = Counter,
  runInTransaction = defaultRunInTransaction,
  nowFn = () => new Date(),
} = {}) {
  async function getOwnProfile(userId) {
    const member = await applySelect(MemberModel.findOne({ userId }), OWNER_MEMBER_PROJECTION);

    if (!member) {
      throw new AppError(
        "Member profile has not been created yet",
        HTTP_STATUS.NOT_FOUND,
        { code: "MEMBER_PROFILE_NOT_FOUND" }
      );
    }

    return formatOwnMemberProfile(member);
  }

  async function createOwnProfile(userId, input) {
    for (let attempt = 1; attempt <= MAX_MEMBER_CREATE_TX_RETRIES; attempt += 1) {
      try {
        return await runInTransaction(async (session) => {
          const existing = await applySession(MemberModel.findOne({ userId }), session);
          if (existing) {
            throw new AppError(
              "Member profile already exists for this account",
              HTTP_STATUS.CONFLICT,
              { code: "MEMBER_PROFILE_EXISTS" }
            );
          }

          const istYear = getIstYear(nowFn());
          const counterId = getMemberCodeCounterId(istYear);
          const counterDoc = await CounterModel.findOneAndUpdate(
            { _id: counterId },
            { $inc: { seq: 1 } },
            { new: true, upsert: true, session }
          );

          const memberCode = formatMemberCode(istYear, counterDoc?.seq);
          const payload = buildCreatePayload(userId, input, memberCode);
          const [created] = await MemberModel.create([payload], { session });

          return formatOwnMemberProfile(created);
        });
      } catch (err) {
        if (err instanceof AppError) throw err;
        // NEVER retry duplicate `memberCode` blindly against a stale counter.
        if (isMemberCodeDuplicateKeyError(err) || isUserIdDuplicateKeyError(err)) {
          throw mapDuplicateKeyError(err);
        }
        if (err?.code === 11000) {
          throw mapDuplicateKeyError(err);
        }
        if (isTransientTransactionError(err) && attempt < MAX_MEMBER_CREATE_TX_RETRIES) {
          continue;
        }
        throw err;
      }
    }

    throw new AppError(
      "Unable to complete member registration right now due to concurrent activity. Please retry.",
      HTTP_STATUS.CONFLICT,
      { code: "CONCURRENT_MODIFICATION" }
    );
  }

  async function updateOwnProfile(userId, input) {
    const updateOps = buildUpdateOperations(input);
    const hasLocationPatch = input.location !== undefined;

    if (Object.keys(updateOps).length === 0 && !hasLocationPatch) {
      throw new AppError(
        "Provide at least one profile field to update",
        HTTP_STATUS.BAD_REQUEST,
        { code: "VALIDATION_ERROR" }
      );
    }

    try {
      if (hasLocationPatch) {
        const current = await applySelect(
          MemberModel.findOne({ userId }),
          OWNER_MEMBER_PROJECTION
        );
        if (!current) {
          throw new AppError(
            "Member profile has not been created yet",
            HTTP_STATUS.NOT_FOUND,
            { code: "MEMBER_PROFILE_NOT_FOUND" }
          );
        }

        const mergedLocation = mergeLocation(current.location, input.location);
        const locationIssues = validateMergedLocation(mergedLocation, { requireCoarse: true });
        if (locationIssues.length > 0) {
          throw new AppError("Validation failed", HTTP_STATUS.BAD_REQUEST, {
            code: "VALIDATION_ERROR",
            details: locationIssues,
          });
        }

        updateOps.$set = updateOps.$set || {};
        if (!current.location) {
          updateOps.$set.location = mergedLocation;
        } else {
          for (const key of LOCATION_ALL_FIELDS) {
            if (input.location[key] !== undefined) {
              updateOps.$set[`location.${key}`] = mergedLocation[key];
            }
          }
        }
      }

      const updated = await applySelect(
        MemberModel.findOneAndUpdate({ userId }, updateOps, {
          new: true,
          runValidators: true,
        }),
        OWNER_MEMBER_PROJECTION
      );

      if (!updated) {
        throw new AppError(
          "Member profile has not been created yet",
          HTTP_STATUS.NOT_FOUND,
          { code: "MEMBER_PROFILE_NOT_FOUND" }
        );
      }

      return formatOwnMemberProfile(updated);
    } catch (err) {
      if (err instanceof AppError) throw err;
      if (err?.code === 11000) {
        throw mapDuplicateKeyError(err);
      }
      throw err;
    }
  }

  async function listPublicMembers({
    search,
    gotra,
    kshetra,
    city,
    state,
    area,
    businessCategory,
    page = 1,
    limit = 20,
    sortBy = "createdAt",
    sortOrder = "desc",
  } = {}) {
    // Public directory strictly requires directory approval (separate from User.status)
    const match = {
      approvalStatus: MEMBER_APPROVAL_STATUSES.APPROVED,
    };

    if (kshetra) {
      match.kshetra = kshetra;
    }

    applyLocationQueryFilters(match, { city, state, area });

    if (businessCategory) {
      // Hidden business information must never be inferable via category filtering
      match["visibility.showBusinessInfo"] = { $ne: false };
    }

    if (gotra && gotra.length > 0) {
      match.gotra = new RegExp(`^${escapeRegex(gotra)}$`, "i");
    }

    if (search && search.length > 0) {
      const rx = new RegExp(escapeRegex(search), "i");
      match.$or = [{ fullName: rx }, { memberCode: rx }];
    }

    const direction = sortOrder === "asc" ? 1 : -1;
    const sortStage = { [sortBy]: direction, _id: direction };
    const skip = (page - 1) * limit;

    let pipeline;
    if (businessCategory) {
      // Filter using eligible linked businesses BEFORE pagination/total count.
      // Legacy Member.business.category fallback applies ONLY when NO eligible linked business exists.
      pipeline = [
        { $match: match },
        ...ACTIVE_VERIFIED_ACCOUNT_STAGES,
        PUBLIC_LINKED_BUSINESSES_LOOKUP_STAGE,
        {
          $match: {
            $or: [
              { "linkedBusinesses.category": businessCategory },
              {
                $and: [
                  { $expr: { $eq: [{ $size: "$linkedBusinesses" }, 0] } },
                  { "business.category": businessCategory },
                ],
              },
            ],
          },
        },
        {
          $project: {
            ...PUBLIC_PROJECTION_STAGE,
            linkedBusinesses: 1,
          },
        },
        {
          $facet: {
            data: [{ $sort: sortStage }, { $skip: skip }, { $limit: limit }],
            total: [{ $count: "count" }],
          },
        },
      ];
    } else {
      // Avoid unnecessary lookups: enrich only the paginated page (max 50 members)
      pipeline = [
        { $match: match },
        ...ACTIVE_VERIFIED_ACCOUNT_STAGES,
        {
          $project: {
            ...PUBLIC_PROJECTION_STAGE,
            userId: 1,
          },
        },
        {
          $facet: {
            data: [
              { $sort: sortStage },
              { $skip: skip },
              { $limit: limit },
              PUBLIC_LINKED_BUSINESSES_LOOKUP_STAGE,
              { $project: { userId: 0 } },
            ],
            total: [{ $count: "count" }],
          },
        },
      ];
    }

    const [result] = await MemberModel.aggregate(pipeline);
    const docs = result?.data || [];
    const total = result?.total?.[0]?.count || 0;
    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

    return {
      members: docs.map((doc) =>
        formatPublicMemberProfile(doc, { isMobileVerified: Boolean(doc.isMobileVerified) })
      ),
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasNextPage: page < totalPages,
        hasPrevPage: page > 1 && totalPages > 0,
      },
    };
  }

  async function getPublicMemberById(memberId) {
    if (!mongoose.Types.ObjectId.isValid(memberId)) {
      throw new AppError("Invalid member ID", HTTP_STATUS.BAD_REQUEST, {
        code: "INVALID_ID",
      });
    }

    const pipeline = [
      {
        $match: {
          _id: new mongoose.Types.ObjectId(memberId),
          approvalStatus: MEMBER_APPROVAL_STATUSES.APPROVED,
        },
      },
      ...ACTIVE_VERIFIED_ACCOUNT_STAGES,
      PUBLIC_LINKED_BUSINESSES_LOOKUP_STAGE,
      {
        $project: {
          ...PUBLIC_PROJECTION_STAGE,
          linkedBusinesses: 1,
        },
      },
      { $limit: 1 },
    ];

    const [doc] = await MemberModel.aggregate(pipeline);

    if (!doc) {
      throw new AppError("Member profile not found", HTTP_STATUS.NOT_FOUND, {
        code: "MEMBER_NOT_FOUND",
      });
    }

    return formatPublicMemberProfile(doc, {
      isMobileVerified: Boolean(doc.isMobileVerified),
    });
  }

  /**
   * Lets a rejected member resubmit their profile for Admin review (`rejected -> pending`).
   * Clears previous rejectionReason and reviewer metadata atomically.
   */
  async function resubmitOwnProfile(userId) {
    const existing = await MemberModel.findOne({ userId });
    if (!existing) {
      throw new AppError(
        "Member profile has not been created yet",
        HTTP_STATUS.NOT_FOUND,
        { code: "MEMBER_PROFILE_NOT_FOUND" }
      );
    }

    if (existing.approvalStatus !== MEMBER_APPROVAL_STATUSES.REJECTED) {
      throw new AppError(
        "Only rejected profiles can be resubmitted for review",
        HTTP_STATUS.CONFLICT,
        { code: "INVALID_APPROVAL_TRANSITION" }
      );
    }

    const query = MemberModel.findOneAndUpdate(
      { userId, approvalStatus: MEMBER_APPROVAL_STATUSES.REJECTED },
      {
        $set: {
          approvalStatus: MEMBER_APPROVAL_STATUSES.PENDING,
          rejectionReason: "",
          approvalReviewedAt: null,
          approvalReviewedBy: null,
          resubmittedAt: new Date(),
        },
      },
      { new: true, runValidators: true }
    );

    const updated =
      typeof query?.select === "function"
        ? await query.select(OWNER_MEMBER_PROJECTION)
        : await query;

    if (!updated) {
      throw new AppError(
        "Only rejected profiles can be resubmitted for review",
        HTTP_STATUS.CONFLICT,
        { code: "INVALID_APPROVAL_TRANSITION" }
      );
    }

    return formatOwnMemberProfile(updated);
  }

  return {
    getOwnProfile,
    createOwnProfile,
    updateOwnProfile,
    resubmitOwnProfile,
    listPublicMembers,
    getPublicMemberById,
    publicProjection: PUBLIC_MEMBER_PROJECTION,
  };
}
