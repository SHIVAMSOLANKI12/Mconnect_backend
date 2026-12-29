import mongoose from "mongoose";
import {
  BUSINESS_APPROVAL_STATUSES,
  COLLECTIONS,
  HTTP_STATUS,
  MEMBER_APPROVAL_STATUSES,
  USER_STATUSES,
} from "../../constants/domain.js";
import { Business, OWNER_BUSINESS_PROJECTION } from "../../models/Business.js";
import { Member } from "../../models/Member.js";
import { User } from "../../models/User.js";
import { AppError } from "../../utils/AppError.js";
import {
  applyLocationQueryFilters,
  buildPublicLocationProjection,
  formatCoarseLocation,
  formatOwnerLocation,
  hasCoarseLocationChanged,
  LOCATION_ALL_FIELDS,
  mergeLocation,
  validateMergedLocation,
} from "../../utils/location.js";
import {
  buildQrPayload,
  generateQrToken,
  isQrDuplicateKeyError,
  isValidQrToken,
} from "../../utils/qr.js";
import {
  BUSINESS_DAYS,
  BUSINESS_HOURS_TIMEZONE,
  BUSINESS_MAJOR_FIELD_SET,
  BUSINESS_MINOR_FIELDS,
  BUSINESS_PHONE_FIELDS,
  BUSINESS_VISIBILITY_FIELDS,
  DEFAULT_MAX_ACTIVE_BUSINESSES,
  formatBusinessHours,
  formatOwnerCommunityOffer,
  formatPublicCommunityOffer,
  mergeBusinessHours,
  mergeCommunityOffer,
  validateMergedBusinessHours,
  validateMergedCommunityOffer,
} from "./business.constants.js";

const MAX_QR_COLLISION_RETRIES = 3;
const OWNER_QR_PROJECTION = "+qrCodeValue";

function escapeRegex(input) {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function assertObjectId(id) {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new AppError("Invalid business ID", HTTP_STATUS.BAD_REQUEST, {
      code: "INVALID_ID",
    });
  }
}

/**
 * Aggregation stages enforcing ALL public eligibility requirements server-side:
 * - Linked User exists, status === "active", emailVerifiedAt !== null
 * - Linked Member exists, belongs to the same ownerUserId, approvalStatus === "approved"
 * Projects strictly minimal fields from `users` and `members` (never emails, mobiles, addresses, or secrets).
 */
export const PUBLIC_ELIGIBILITY_LOOKUP_STAGES = [
  {
    $lookup: {
      from: COLLECTIONS.USERS,
      localField: "ownerUserId",
      foreignField: "_id",
      pipeline: [
        {
          $project: {
            status: 1,
            emailVerifiedAt: 1,
          },
        },
      ],
      as: "ownerAccount",
    },
  },
  { $unwind: "$ownerAccount" },
  {
    $match: {
      "ownerAccount.status": USER_STATUSES.ACTIVE,
      "ownerAccount.emailVerifiedAt": { $ne: null },
    },
  },
  {
    $lookup: {
      from: COLLECTIONS.MEMBERS,
      let: {
        memberId: "$ownerMemberId",
        ownerUserId: "$ownerUserId",
      },
      pipeline: [
        {
          $match: {
            $expr: {
              $and: [
                { $eq: ["$_id", "$$memberId"] },
                { $eq: ["$userId", "$$ownerUserId"] },
              ],
            },
            approvalStatus: MEMBER_APPROVAL_STATUSES.APPROVED,
          },
        },
        {
          $project: {
            fullName: 1,
            gotra: 1,
            kshetra: 1,
            location: buildPublicLocationProjection("$location"),
            profilePhoto: 1,
            visibility: 1,
            approvalStatus: 1,
          },
        },
      ],
      as: "ownerMember",
    },
  },
  { $unwind: "$ownerMember" },
];

/**
 * Explicit public `$project` stage. Conditionally omits `address`, `mapUrl`, `businessPhone`,
 * and `whatsappNumber` inside MongoDB itself when their visibility flag is not `true`.
 * Strips disabled/unset `communityOffer` so draft titles/descriptions/codes never leak.
 * Never projects owner IDs, internal counters, moderation metadata, QR, or migration fields.
 */
const PUBLIC_BUSINESS_PROJECTION_STAGE = {
  name: 1,
  designation: 1,
  category: 1,
  kshetra: 1,
  location: buildPublicLocationProjection("$location"),
  description: 1,
  address: {
    $cond: [{ $eq: ["$visibility.showAddress", true] }, "$address", "$$REMOVE"],
  },
  mapUrl: {
    $cond: [{ $eq: ["$visibility.showAddress", true] }, "$mapUrl", "$$REMOVE"],
  },
  website: 1,
  logoUrl: 1,
  products: 1,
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
  businessPhone: {
    $cond: [
      { $eq: ["$visibility.showBusinessPhone", true] },
      "$businessPhone",
      "$$REMOVE",
    ],
  },
  whatsappNumber: {
    $cond: [
      { $eq: ["$visibility.showWhatsappNumber", true] },
      "$whatsappNumber",
      "$$REMOVE",
    ],
  },
  visibility: {
    showAddress: "$visibility.showAddress",
    showBusinessPhone: "$visibility.showBusinessPhone",
    showWhatsappNumber: "$visibility.showWhatsappNumber",
  },
  isPrimary: 1,
  createdAt: 1,
  ownerMember: {
    fullName: "$ownerMember.fullName",
    gotra: "$ownerMember.gotra",
    kshetra: "$ownerMember.kshetra",
    location: buildPublicLocationProjection("$ownerMember.location"),
    profilePhoto: {
      $cond: [
        { $ne: ["$ownerMember.visibility.showProfilePhoto", false] },
        "$ownerMember.profilePhoto",
        "$$REMOVE",
      ],
    },
    showProfilePhoto: "$ownerMember.visibility.showProfilePhoto",
  },
};

/**
 * Explicit public response formatter for aggregation results (never relies on Mongoose `toJSON()`).
 * Double-guards address/mapUrl/contact visibility flags, strips disabled offers, and removes
 * all owner IDs, personal data, and internal fields.
 */
export function formatPublicBusiness(doc) {
  const showAddress = doc.visibility?.showAddress === true;
  const showBusinessPhone = doc.visibility?.showBusinessPhone === true;
  const showWhatsappNumber = doc.visibility?.showWhatsappNumber === true;
  const showOwnerPhoto = doc.ownerMember?.showProfilePhoto !== false;
  const publicOffer = formatPublicCommunityOffer(doc.communityOffer);

  const owner = doc.ownerMember
    ? {
        fullName: doc.ownerMember.fullName,
        gotra: doc.ownerMember.gotra,
        kshetra: doc.ownerMember.kshetra || null,
        location: formatCoarseLocation(doc.ownerMember.location),
        ...(showOwnerPhoto && doc.ownerMember.profilePhoto
          ? { profilePhoto: doc.ownerMember.profilePhoto }
          : {}),
      }
    : null;

  return {
    id: doc._id.toString(),
    name: doc.name,
    designation: doc.designation || "",
    category: doc.category,
    kshetra: doc.kshetra || null,
    location: formatCoarseLocation(doc.location),
    description: doc.description || "",
    ...(showAddress ? { address: doc.address || "", mapUrl: doc.mapUrl || "" } : {}),
    website: doc.website || "",
    logoUrl: doc.logoUrl || "",
    products: Array.isArray(doc.products) ? doc.products : [],
    businessHours: formatBusinessHours(doc.businessHours),
    ...(publicOffer ? { communityOffer: publicOffer } : {}),
    ...(showBusinessPhone && doc.businessPhone ? { businessPhone: doc.businessPhone } : {}),
    ...(showWhatsappNumber && doc.whatsappNumber ? { whatsappNumber: doc.whatsappNumber } : {}),
    isPrimary: Boolean(doc.isPrimary),
    ...(owner ? { owner } : {}),
    createdAt: doc.createdAt || null,
  };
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

/**
 * Controlled formatter for authenticated OWNER business endpoints (`/businesses/mine*`, `POST /businesses`).
 * Explicitly includes business contact fields & moderation details.
 * Never exposes `ownerUserId`, `ownerMemberId`, `approvalReviewedBy`, `migratedFromMemberId`,
 * `qrCodeValue`, user email, or personal Member mobile/homeAddress.
 */
export function formatOwnerBusiness(doc) {
  return {
    id: doc._id.toString(),
    name: doc.name,
    designation: doc.designation || "",
    category: doc.category,
    kshetra: doc.kshetra || null,
    location: formatOwnerLocation(doc.location),
    description: doc.description || "",
    address: doc.address || "",
    mapUrl: doc.mapUrl || "",
    website: doc.website || "",
    logoUrl: doc.logoUrl || "",
    products: Array.isArray(doc.products) ? doc.products : [],
    businessPhone: doc.businessPhone || null,
    whatsappNumber: doc.whatsappNumber || null,
    visibility: {
      showBusinessPhone: Boolean(doc.visibility?.showBusinessPhone),
      showWhatsappNumber: Boolean(doc.visibility?.showWhatsappNumber),
      showAddress: doc.visibility?.showAddress ?? true,
    },
    businessHours: formatBusinessHours(doc.businessHours),
    communityOffer: formatOwnerCommunityOffer(doc.communityOffer),
    isPrimary: Boolean(doc.isPrimary),
    isActive: doc.isActive ?? true,
    archivedAt: doc.archivedAt || null,
    approvalStatus: doc.approvalStatus || BUSINESS_APPROVAL_STATUSES.PENDING,
    rejectionReason: doc.rejectionReason || "",
    approvalReviewedAt: doc.approvalReviewedAt || null,
    resubmittedAt: doc.resubmittedAt || null,
    createdAt: doc.createdAt || null,
    updatedAt: doc.updatedAt || null,
  };
}

/**
 * Builds explicit allowlisted creation payload (defense in depth alongside Zod `.strict()`).
 * Always forces `approvalStatus: "pending"`, `isActive: true`, and `isPrimary: false`.
 */
function buildCreatePayload({ ownerUserId, ownerMemberId, input }) {
  const payload = {
    ownerUserId,
    ownerMemberId,
    name: input.name,
    category: input.category,
    isPrimary: false,
    isActive: true,
    archivedAt: null,
    approvalStatus: BUSINESS_APPROVAL_STATUSES.PENDING,
    approvalReviewedAt: null,
    approvalReviewedBy: null,
    rejectionReason: "",
    resubmittedAt: null,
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
  if (input.designation !== undefined) payload.designation = input.designation;
  if (input.description !== undefined) payload.description = input.description;
  if (input.address !== undefined) payload.address = input.address;
  if (input.mapUrl !== undefined) payload.mapUrl = input.mapUrl;
  if (input.website !== undefined) payload.website = input.website;
  if (input.logoUrl !== undefined) payload.logoUrl = input.logoUrl;
  if (input.products !== undefined) payload.products = input.products;
  if (input.businessPhone) payload.businessPhone = input.businessPhone;
  if (input.whatsappNumber) payload.whatsappNumber = input.whatsappNumber;

  if (input.visibility) {
    payload.visibility = {};
    for (const key of BUSINESS_VISIBILITY_FIELDS) {
      if (input.visibility[key] !== undefined) {
        payload.visibility[key] = input.visibility[key];
      }
    }
  }

  if (input.businessHours !== undefined) {
    const mergedHours = mergeBusinessHours(null, input.businessHours);
    const hoursIssues = validateMergedBusinessHours(mergedHours);
    if (hoursIssues.length > 0) {
      throw new AppError("Validation failed", HTTP_STATUS.BAD_REQUEST, {
        code: "VALIDATION_ERROR",
        details: hoursIssues,
      });
    }
    payload.businessHours = mergedHours;
  }

  if (input.communityOffer !== undefined) {
    const mergedOffer = mergeCommunityOffer(null, input.communityOffer);
    const offerIssues = validateMergedCommunityOffer(mergedOffer);
    if (offerIssues.length > 0) {
      throw new AppError("Validation failed", HTTP_STATUS.BAD_REQUEST, {
        code: "VALIDATION_ERROR",
        details: offerIssues,
      });
    }
    payload.communityOffer = mergedOffer;
  }

  return payload;
}

function normalizeProductsForComparison(arr) {
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  for (const item of arr) {
    if (typeof item !== "string") continue;
    const key = item.trim().toLowerCase();
    if (key.length > 0) seen.add(key);
  }
  return Array.from(seen).sort();
}

function isMajorFieldValueChanged(field, incomingValue, currentDoc) {
  if (field === "products") {
    const nextArr = normalizeProductsForComparison(incomingValue);
    const currArr = normalizeProductsForComparison(currentDoc?.products);
    if (nextArr.length !== currArr.length) return true;
    return nextArr.some((val, idx) => val !== currArr[idx]);
  }
  const nextStr = incomingValue ?? "";
  const currStr = currentDoc?.[field] ?? "";
  return nextStr !== currStr;
}

/**
 * Builds dot-notation `$set` / `$unset` update operators so partial updates preserve sibling fields.
 * Reports whether any moderation-sensitive major field was supplied.
 */
function buildUpdateOperations(input) {
  const $set = {};
  const $unset = {};
  const suppliedMajorFields = [];

  for (const key of BUSINESS_MAJOR_FIELD_SET) {
    if (input[key] !== undefined) {
      $set[key] = input[key];
      suppliedMajorFields.push(key);
    }
  }

  for (const key of BUSINESS_MINOR_FIELDS) {
    if (input[key] !== undefined) {
      $set[key] = input[key];
    }
  }

  for (const key of BUSINESS_PHONE_FIELDS) {
    if (input[key] === null) {
      $unset[key] = "";
    } else if (input[key] !== undefined) {
      $set[key] = input[key];
    }
  }

  if (input.visibility) {
    for (const key of BUSINESS_VISIBILITY_FIELDS) {
      if (input.visibility[key] !== undefined) {
        $set[`visibility.${key}`] = input.visibility[key];
      }
    }
  }

  const update = {};
  if (Object.keys($set).length > 0) update.$set = $set;
  if (Object.keys($unset).length > 0) update.$unset = $unset;
  return { update, suppliedMajorFields };
}

function applySelect(queryOrDoc, projection) {
  return typeof queryOrDoc?.select === "function"
    ? queryOrDoc.select(projection)
    : queryOrDoc;
}

function applySession(query, session) {
  return typeof query?.session === "function" ? query.session(session) : query;
}

/**
 * Phase 4.2 Business Owner service.
 * Public directory (Phase 4.3) and Admin moderation (Phase 4.4) are intentionally NOT included here.
 *
 * Concurrency-Safe Max-Active-Businesses Enforcement:
 * - Inside a single MongoDB transaction (`session.withTransaction`), `createBusiness` acquires
 *   an exclusive write lock on the owning `Member` document via `findOneAndUpdate($inc: { activeBusinessCount: 1 })`.
 * - This eliminates snapshot-isolation write skew under concurrent `POST /businesses` requests.
 * - Authoritative active count is then checked via `countDocuments({ ownerMemberId, isActive: true }).session(session)`.
 * - If at/above `maxActiveBusinesses`, `409 BUSINESS_LIMIT_REACHED` is thrown and the transaction aborts,
 *   rolling back the `$inc` reservation cleanly.
 * - If `Business.create` fails for any reason, the transaction rolls back the `$inc` reservation cleanly.
 * - On `archiveMyBusiness`, flipping `isActive: true -> false` decrements `Member.activeBusinessCount`
 *   atomically in the same transaction; repeated archive calls do not double-decrement.
 */
export function createBusinessService({
  BusinessModel = Business,
  MemberModel = Member,
  UserModel = User,
  qrConfig = { publicBaseUrl: null, isConfigured: false },
  qrTokenGenerator = generateQrToken,
  maxActiveBusinesses = DEFAULT_MAX_ACTIVE_BUSINESSES,
  runInTransaction = defaultRunInTransaction,
} = {}) {
  function assertQrConfigured() {
    if (!qrConfig?.isConfigured || !qrConfig?.publicBaseUrl) {
      throw new AppError(
        "QR public base URL is not configured",
        HTTP_STATUS.SERVICE_UNAVAILABLE,
        { code: "QR_NOT_CONFIGURED" }
      );
    }
    return qrConfig.publicBaseUrl;
  }

  /**
   * Evaluates ALL 9 public eligibility rules inside the caller's optional transaction session.
   * Mirrors `PUBLIC_ELIGIBILITY_LOOKUP_STAGES` verbatim so QR scannability never drifts.
   */
  async function checkBusinessPublicEligibility(businessDoc, session = null) {
    if (
      !businessDoc ||
      businessDoc.approvalStatus !== BUSINESS_APPROVAL_STATUSES.APPROVED ||
      businessDoc.isActive !== true ||
      (businessDoc.archivedAt !== null && businessDoc.archivedAt !== undefined)
    ) {
      return false;
    }

    const ownerUser = await applySession(UserModel.findById(businessDoc.ownerUserId), session);
    if (!ownerUser || ownerUser.status !== USER_STATUSES.ACTIVE || !ownerUser.emailVerifiedAt) {
      return false;
    }

    const ownerMember = await applySession(
      MemberModel.findOne({ _id: businessDoc.ownerMemberId }),
      session
    );
    if (
      !ownerMember ||
      ownerMember.userId?.toString?.() !== businessDoc.ownerUserId?.toString?.() ||
      ownerMember.approvalStatus !== MEMBER_APPROVAL_STATUSES.APPROVED
    ) {
      return false;
    }

    return true;
  }

  function formatOwnerQrState({ businessDoc, hasQr, isScannable }) {
    if (!hasQr) {
      return {
        businessId: businessDoc._id.toString(),
        hasQr: false,
        qrPayload: null,
        isScannable: false,
      };
    }

    const baseUrl = assertQrConfigured();
    return {
      businessId: businessDoc._id.toString(),
      hasQr: true,
      qrPayload: buildQrPayload(baseUrl, businessDoc.qrCodeValue),
      isScannable: Boolean(isScannable),
    };
  }
  async function createBusiness(userId, input) {
    return runInTransaction(async (session) => {
      const member = await applySession(MemberModel.findOne({ userId }), session);
      if (!member) {
        throw new AppError(
          "Please create your member profile before adding a business",
          HTTP_STATUS.NOT_FOUND,
          { code: "MEMBER_PROFILE_REQUIRED" }
        );
      }

      // M1: Explicitly select `+activeBusinessCount` (`select: false` on Member schema)
      // so Mongoose returns the updated counter instead of `undefined` (prevents extra write).
      const reservedMember = await applySelect(
        MemberModel.findOneAndUpdate(
          { _id: member._id },
          { $inc: { activeBusinessCount: 1 } },
          { new: true, session }
        ),
        "+activeBusinessCount"
      );

      if (!reservedMember) {
        throw new AppError(
          "Please create your member profile before adding a business",
          HTTP_STATUS.NOT_FOUND,
          { code: "MEMBER_PROFILE_REQUIRED" }
        );
      }

      const activeCount = await applySession(
        BusinessModel.countDocuments({
          ownerMemberId: member._id,
          isActive: true,
        }),
        session
      );

      if (activeCount >= maxActiveBusinesses) {
        throw new AppError(
          `Maximum of ${maxActiveBusinesses} active businesses allowed per member`,
          HTTP_STATUS.CONFLICT,
          { code: "BUSINESS_LIMIT_REACHED" }
        );
      }

      const payload = buildCreatePayload({
        ownerUserId: userId,
        ownerMemberId: member._id,
        input,
      });

      const [created] = await BusinessModel.create([payload], { session });

      // Keep internal reservation counter reconciled if any manual DB drift existed
      const expectedCount = activeCount + 1;
      if (reservedMember.activeBusinessCount !== expectedCount) {
        await MemberModel.findOneAndUpdate(
          { _id: member._id },
          { $set: { activeBusinessCount: expectedCount } },
          { session }
        );
      }

      return formatOwnerBusiness(created);
    });
  }

  async function listMyBusinesses(
    userId,
    {
      includeArchived = false,
      page = 1,
      limit = 20,
      sortBy = "createdAt",
      sortOrder = "desc",
    } = {}
  ) {
    const filter = { ownerUserId: userId };
    if (!includeArchived) {
      filter.isActive = true;
    }

    const direction = sortOrder === "asc" ? 1 : -1;
    const skip = (page - 1) * limit;

    const findQuery = applySelect(BusinessModel.find(filter), OWNER_BUSINESS_PROJECTION);
    const [docs, total] = await Promise.all([
      findQuery.sort({ [sortBy]: direction, _id: direction }).skip(skip).limit(limit),
      BusinessModel.countDocuments(filter),
    ]);

    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

    return {
      businesses: docs.map(formatOwnerBusiness),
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

  async function getMyBusinessById(userId, businessId) {
    assertObjectId(businessId);

    const doc = await applySelect(
      BusinessModel.findOne({ _id: businessId, ownerUserId: userId }),
      OWNER_BUSINESS_PROJECTION
    );

    if (!doc) {
      throw new AppError("Business not found", HTTP_STATUS.NOT_FOUND, {
        code: "BUSINESS_NOT_FOUND",
      });
    }

    return formatOwnerBusiness(doc);
  }

  async function updateMyBusiness(userId, businessId, input) {
    assertObjectId(businessId);

    const { update, suppliedMajorFields } = buildUpdateOperations(input);
    const hasHoursPatch = input.businessHours !== undefined;
    const hasOfferPatch = input.communityOffer !== undefined;
    const hasLocationPatch = input.location !== undefined;
    if (Object.keys(update).length === 0 && !hasHoursPatch && !hasOfferPatch && !hasLocationPatch) {
      throw new AppError(
        "Provide at least one business field to update",
        HTTP_STATUS.BAD_REQUEST,
        { code: "VALIDATION_ERROR" }
      );
    }

    const mergeAndValidateMinorStructured = (currentDoc, targetSet) => {
      if (hasHoursPatch) {
        const mergedHours = mergeBusinessHours(currentDoc.businessHours, input.businessHours);
        const hoursIssues = validateMergedBusinessHours(mergedHours);
        if (hoursIssues.length > 0) {
          throw new AppError("Validation failed", HTTP_STATUS.BAD_REQUEST, {
            code: "VALIDATION_ERROR",
            details: hoursIssues,
          });
        }
        // Persist complete merged schedule if none existed yet so defaults stay intact;
        // otherwise dot-notation update supplied days to preserve sibling days atomically.
        if (!currentDoc.businessHours || !currentDoc.businessHours.days) {
          targetSet.businessHours = mergedHours;
        } else {
          targetSet["businessHours.timezone"] = BUSINESS_HOURS_TIMEZONE;
          for (const day of BUSINESS_DAYS) {
            if (input.businessHours.days?.[day] !== undefined) {
              targetSet[`businessHours.days.${day}`] = mergedHours.days[day];
            }
          }
        }
      }

      if (hasOfferPatch) {
        const mergedOffer = mergeCommunityOffer(currentDoc.communityOffer, input.communityOffer);
        const offerIssues = validateMergedCommunityOffer(mergedOffer);
        if (offerIssues.length > 0) {
          throw new AppError("Validation failed", HTTP_STATUS.BAD_REQUEST, {
            code: "VALIDATION_ERROR",
            details: offerIssues,
          });
        }
        if (!currentDoc.communityOffer) {
          targetSet.communityOffer = mergedOffer;
        } else {
          for (const key of ["enabled", "title", "description", "discountPercent", "couponCode"]) {
            if (input.communityOffer[key] !== undefined) {
              targetSet[`communityOffer.${key}`] = mergedOffer[key];
            }
          }
        }
      }
    };

    // Minor-only updates without merged structured patches stay single-query atomic
    if (suppliedMajorFields.length === 0 && !hasHoursPatch && !hasOfferPatch && !hasLocationPatch) {
      const updated = await applySelect(
        BusinessModel.findOneAndUpdate(
          { _id: businessId, ownerUserId: userId, isActive: true },
          update,
          { new: true, runValidators: true }
        ),
        OWNER_BUSINESS_PROJECTION
      );

      if (!updated) {
        throw new AppError("Business not found", HTTP_STATUS.NOT_FOUND, {
          code: "BUSINESS_NOT_FOUND",
        });
      }

      return {
        business: formatOwnerBusiness(updated),
        resetToPending: false,
      };
    }

    // Load current owner-scoped active business for semantic major comparison
    // and merged validation of partial businessHours / communityOffer / location updates.
    const current = await applySelect(
      BusinessModel.findOne({ _id: businessId, ownerUserId: userId, isActive: true }),
      OWNER_BUSINESS_PROJECTION
    );

    if (!current) {
      throw new AppError("Business not found", HTTP_STATUS.NOT_FOUND, {
        code: "BUSINESS_NOT_FOUND",
      });
    }

    const mergedUpdate = {
      ...(update.$set ? { $set: { ...update.$set } } : {}),
      ...(update.$unset ? { $unset: { ...update.$unset } } : {}),
    };
    if (hasHoursPatch || hasOfferPatch) {
      mergedUpdate.$set = mergedUpdate.$set || {};
      mergeAndValidateMinorStructured(current, mergedUpdate.$set);
    }

    let coarseLocationChanged = false;
    if (hasLocationPatch) {
      const mergedLocation = mergeLocation(current.location, input.location);
      const locationIssues = validateMergedLocation(mergedLocation, { requireCoarse: true });
      if (locationIssues.length > 0) {
        throw new AppError("Validation failed", HTTP_STATUS.BAD_REQUEST, {
          code: "VALIDATION_ERROR",
          details: locationIssues,
        });
      }
      coarseLocationChanged = hasCoarseLocationChanged(current.location, mergedLocation);
      mergedUpdate.$set = mergedUpdate.$set || {};
      if (!current.location) {
        mergedUpdate.$set.location = mergedLocation;
      } else {
        for (const key of LOCATION_ALL_FIELDS) {
          if (input.location[key] !== undefined) {
            mergedUpdate.$set[`location.${key}`] = mergedLocation[key];
          }
        }
      }
    }

    const changedMajorFields = suppliedMajorFields.filter((field) =>
      isMajorFieldValueChanged(field, input[field], current)
    );
    if (coarseLocationChanged) {
      changedMajorFields.push("location");
    }

    if (changedMajorFields.length === 0) {
      // Strip unchanged major fields so we never overwrite a concurrent major edit
      const minorOnlySet = { ...(mergedUpdate.$set || {}) };
      for (const field of suppliedMajorFields) {
        delete minorOnlySet[field];
      }
      const minorOnlyUpdate = {};
      if (Object.keys(minorOnlySet).length > 0) minorOnlyUpdate.$set = minorOnlySet;
      if (mergedUpdate.$unset) minorOnlyUpdate.$unset = mergedUpdate.$unset;

      if (Object.keys(minorOnlyUpdate).length === 0) {
        return {
          business: formatOwnerBusiness(current),
          resetToPending: false,
        };
      }

      const updatedMinor = await applySelect(
        BusinessModel.findOneAndUpdate(
          { _id: businessId, ownerUserId: userId, isActive: true },
          minorOnlyUpdate,
          { new: true, runValidators: true }
        ),
        OWNER_BUSINESS_PROJECTION
      );

      if (!updatedMinor) {
        throw new AppError("Business not found", HTTP_STATUS.NOT_FOUND, {
          code: "BUSINESS_NOT_FOUND",
        });
      }

      return {
        business: formatOwnerBusiness(updatedMinor),
        resetToPending: false,
      };
    }

    // Actual major-field change on an `approved` business MUST reset approvalStatus -> pending atomically.
    // Conditional two-step prevents a concurrent Admin approval from being bypassed.
    const resetApprovedUpdate = {
      ...mergedUpdate,
      $set: {
        ...(mergedUpdate.$set || {}),
        approvalStatus: BUSINESS_APPROVAL_STATUSES.PENDING,
        approvalReviewedAt: null,
        approvalReviewedBy: null,
        rejectionReason: "",
        resubmittedAt: new Date(),
      },
    };

    const updatedApproved = await applySelect(
      BusinessModel.findOneAndUpdate(
        {
          _id: businessId,
          ownerUserId: userId,
          isActive: true,
          approvalStatus: BUSINESS_APPROVAL_STATUSES.APPROVED,
        },
        resetApprovedUpdate,
        { new: true, runValidators: true }
      ),
      OWNER_BUSINESS_PROJECTION
    );

    if (updatedApproved) {
      return {
        business: formatOwnerBusiness(updatedApproved),
        resetToPending: true,
      };
    }

    const updatedNonApproved = await applySelect(
      BusinessModel.findOneAndUpdate(
        {
          _id: businessId,
          ownerUserId: userId,
          isActive: true,
          approvalStatus: {
            $in: [
              BUSINESS_APPROVAL_STATUSES.PENDING,
              BUSINESS_APPROVAL_STATUSES.REJECTED,
            ],
          },
        },
        mergedUpdate,
        { new: true, runValidators: true }
      ),
      OWNER_BUSINESS_PROJECTION
    );

    if (updatedNonApproved) {
      return {
        business: formatOwnerBusiness(updatedNonApproved),
        resetToPending: false,
      };
    }

    // Distinguish missing/other-owner/archived (404) from concurrent approval flip (409)
    const stillExists = await BusinessModel.findOne({
      _id: businessId,
      ownerUserId: userId,
      isActive: true,
    });
    if (stillExists) {
      throw new AppError(
        "Business approval status changed concurrently. Please retry your update.",
        HTTP_STATUS.CONFLICT,
        { code: "CONCURRENT_MODIFICATION" }
      );
    }

    throw new AppError("Business not found", HTTP_STATUS.NOT_FOUND, {
      code: "BUSINESS_NOT_FOUND",
    });
  }

  async function resubmitMyBusiness(userId, businessId) {
    assertObjectId(businessId);

    const existing = await BusinessModel.findOne({
      _id: businessId,
      ownerUserId: userId,
      isActive: true,
    });

    if (!existing) {
      throw new AppError("Business not found", HTTP_STATUS.NOT_FOUND, {
        code: "BUSINESS_NOT_FOUND",
      });
    }

    if (existing.approvalStatus !== BUSINESS_APPROVAL_STATUSES.REJECTED) {
      throw new AppError(
        "Only rejected businesses can be resubmitted for review",
        HTTP_STATUS.CONFLICT,
        { code: "INVALID_APPROVAL_TRANSITION" }
      );
    }

    const updated = await applySelect(
      BusinessModel.findOneAndUpdate(
        {
          _id: businessId,
          ownerUserId: userId,
          isActive: true,
          approvalStatus: BUSINESS_APPROVAL_STATUSES.REJECTED,
        },
        {
          $set: {
            approvalStatus: BUSINESS_APPROVAL_STATUSES.PENDING,
            rejectionReason: "",
            approvalReviewedAt: null,
            approvalReviewedBy: null,
            resubmittedAt: new Date(),
          },
        },
        { new: true, runValidators: true }
      ),
      OWNER_BUSINESS_PROJECTION
    );

    if (!updated) {
      throw new AppError(
        "Only rejected businesses can be resubmitted for review",
        HTTP_STATUS.CONFLICT,
        { code: "INVALID_APPROVAL_TRANSITION" }
      );
    }

    return formatOwnerBusiness(updated);
  }

  async function archiveMyBusiness(userId, businessId) {
    assertObjectId(businessId);

    return runInTransaction(async (session) => {
      // M2: Consistent lock order (Member -> Business) matching `createBusiness`
      // to eliminate WiredTiger WriteConflict lock-order inversions.
      const member = await applySession(MemberModel.findOne({ userId }), session);
      if (!member) {
        throw new AppError("Business not found", HTTP_STATUS.NOT_FOUND, {
          code: "BUSINESS_NOT_FOUND",
        });
      }

      // Acquire real exclusive Member write lock FIRST (speculative decrement rolled back
      // automatically on error or restored immediately if already archived).
      const decrementedMember = await applySelect(
        MemberModel.findOneAndUpdate(
          { _id: member._id, activeBusinessCount: { $gt: 0 } },
          { $inc: { activeBusinessCount: -1 } },
          { new: true, session }
        ),
        "+activeBusinessCount"
      );

      const archiveQuery = BusinessModel.findOneAndUpdate(
        { _id: businessId, ownerUserId: userId, isActive: true },
        { $set: { isActive: false, archivedAt: new Date() } },
        { new: true, runValidators: true, session }
      );
      const archived = await applySelect(archiveQuery, OWNER_BUSINESS_PROJECTION);

      if (archived) {
        // Drift safety: if counter was already 0/missing while an active business existed,
        // reconcile counter from authoritative active count inside the same transaction.
        if (!decrementedMember) {
          const remainingActive = await applySession(
            BusinessModel.countDocuments({
              ownerMemberId: member._id,
              isActive: true,
            }),
            session
          );
          await MemberModel.findOneAndUpdate(
            { _id: member._id },
            { $set: { activeBusinessCount: remainingActive } },
            { session }
          );
        }

        return {
          business: formatOwnerBusiness(archived),
          alreadyArchived: false,
        };
      }

      // Check idempotency: already archived business owned by the same user
      const existingArchivedQuery = applySession(
        BusinessModel.findOne({ _id: businessId, ownerUserId: userId, isActive: false }),
        session
      );
      const existingArchived = await applySelect(
        existingArchivedQuery,
        OWNER_BUSINESS_PROJECTION
      );

      if (existingArchived) {
        // Restore speculative decrement so repeated archive never double-decrements
        if (decrementedMember) {
          await MemberModel.findOneAndUpdate(
            { _id: member._id },
            { $inc: { activeBusinessCount: 1 } },
            { session }
          );
        }
        return {
          business: formatOwnerBusiness(existingArchived),
          alreadyArchived: true,
        };
      }

      // Not found / cross-owner: abort transaction so speculative decrement rolls back cleanly
      throw new AppError("Business not found", HTTP_STATUS.NOT_FOUND, {
        code: "BUSINESS_NOT_FOUND",
      });
    });
  }

  async function listPublicBusinesses({
    search,
    category,
    kshetra,
    city,
    state,
    area,
    product,
    page = 1,
    limit = 20,
    sortBy = "createdAt",
    sortOrder = "desc",
  } = {}) {
    // Public directory strictly requires approved, active, non-archived businesses
    const match = {
      approvalStatus: BUSINESS_APPROVAL_STATUSES.APPROVED,
      isActive: true,
      archivedAt: null,
    };

    if (category) {
      match.category = category;
    }

    if (kshetra) {
      match.kshetra = kshetra;
    }

    applyLocationQueryFilters(match, { city, state, area });

    if (product && product.length > 0) {
      match.products = new RegExp(escapeRegex(product), "i");
    }

    if (search && search.length > 0) {
      const rx = new RegExp(escapeRegex(search), "i");
      match.$or = [{ name: rx }, { description: rx }, { products: rx }];
    }

    const direction = sortOrder === "asc" ? 1 : -1;
    const sortStage = { [sortBy]: direction, _id: direction };
    const skip = (page - 1) * limit;

    const pipeline = [
      { $match: match },
      ...PUBLIC_ELIGIBILITY_LOOKUP_STAGES,
      { $project: PUBLIC_BUSINESS_PROJECTION_STAGE },
      {
        $facet: {
          data: [{ $sort: sortStage }, { $skip: skip }, { $limit: limit }],
          total: [{ $count: "count" }],
        },
      },
    ];

    const [result] = await BusinessModel.aggregate(pipeline);
    const docs = result?.data || [];
    const total = result?.total?.[0]?.count || 0;
    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

    return {
      businesses: docs.map(formatPublicBusiness),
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

  async function getPublicBusinessById(businessId) {
    assertObjectId(businessId);

    const pipeline = [
      {
        $match: {
          _id: new mongoose.Types.ObjectId(businessId),
          approvalStatus: BUSINESS_APPROVAL_STATUSES.APPROVED,
          isActive: true,
          archivedAt: null,
        },
      },
      ...PUBLIC_ELIGIBILITY_LOOKUP_STAGES,
      { $project: PUBLIC_BUSINESS_PROJECTION_STAGE },
      { $limit: 1 },
    ];

    const [doc] = await BusinessModel.aggregate(pipeline);

    if (!doc) {
      throw new AppError("Business not found", HTTP_STATUS.NOT_FOUND, {
        code: "BUSINESS_NOT_FOUND",
      });
    }

    return formatPublicBusiness(doc);
  }

  /**
   * Owner GET QR (Phase 4.6) — strictly read-only.
   * Never generates a token, never writes to DB, never updates timestamps, never writes audit logs.
   */
  async function getMyBusinessQr(userId, businessId) {
    assertObjectId(businessId);

    const doc = await applySelect(
      BusinessModel.findOne({ _id: businessId, ownerUserId: userId }),
      OWNER_QR_PROJECTION
    );

    if (!doc) {
      throw new AppError("Business not found", HTTP_STATUS.NOT_FOUND, {
        code: "BUSINESS_NOT_FOUND",
      });
    }

    const hasQr = Boolean(doc.qrCodeValue);
    if (!hasQr) {
      return formatOwnerQrState({ businessDoc: doc, hasQr: false, isScannable: false });
    }

    const isScannable = await checkBusinessPublicEligibility(doc, null);
    return formatOwnerQrState({ businessDoc: doc, hasQr: true, isScannable });
  }

  /**
   * Owner explicit QR generation (Phase 4.6).
   * - Idempotent: returns existing QR with `isNew: false` (200) if one already exists.
   * - Requires current 9-rule public eligibility for first-time creation (201).
   * - Never alters moderation, ownership, activeBusinessCount, archive state, or profile fields.
   * - Bounded fresh-transaction retry ONLY on `qrCodeValue` duplicate-key collisions (11000).
   */
  async function generateMyBusinessQr(userId, businessId) {
    assertObjectId(businessId);
    assertQrConfigured();

    for (let attempt = 1; attempt <= MAX_QR_COLLISION_RETRIES; attempt += 1) {
      try {
        return await runInTransaction(async (session) => {
          const existing = await applySession(
            applySelect(
              BusinessModel.findOne({ _id: businessId, ownerUserId: userId, isActive: true }),
              OWNER_QR_PROJECTION
            ),
            session
          );

          if (!existing) {
            throw new AppError("Business not found", HTTP_STATUS.NOT_FOUND, {
              code: "BUSINESS_NOT_FOUND",
            });
          }

          if (existing.qrCodeValue) {
            const isScannable = await checkBusinessPublicEligibility(existing, session);
            return {
              qr: formatOwnerQrState({ businessDoc: existing, hasQr: true, isScannable }),
              isNew: false,
            };
          }

          const isEligible = await checkBusinessPublicEligibility(existing, session);
          if (!isEligible) {
            throw new AppError(
              "Business must be approved, active, and publicly eligible before generating a QR code",
              HTTP_STATUS.CONFLICT,
              { code: "BUSINESS_NOT_ELIGIBLE_FOR_QR" }
            );
          }

          const token = qrTokenGenerator();
          const updated = await applySelect(
            BusinessModel.findOneAndUpdate(
              {
                _id: existing._id,
                ownerUserId: userId,
                isActive: true,
                archivedAt: null,
                approvalStatus: BUSINESS_APPROVAL_STATUSES.APPROVED,
                qrCodeValue: { $exists: false },
              },
              { $set: { qrCodeValue: token } },
              { new: true, runValidators: true, session }
            ),
            OWNER_QR_PROJECTION
          );

          if (!updated) {
            // Re-read inside same session to handle concurrent generate idempotently
            const latest = await applySession(
              applySelect(
                BusinessModel.findOne({ _id: businessId, ownerUserId: userId, isActive: true }),
                OWNER_QR_PROJECTION
              ),
              session
            );
            if (latest?.qrCodeValue) {
              const latestScannable = await checkBusinessPublicEligibility(latest, session);
              return {
                qr: formatOwnerQrState({
                  businessDoc: latest,
                  hasQr: true,
                  isScannable: latestScannable,
                }),
                isNew: false,
              };
            }
            throw new AppError(
              "Business eligibility changed concurrently. Please retry.",
              HTTP_STATUS.CONFLICT,
              { code: "BUSINESS_NOT_ELIGIBLE_FOR_QR" }
            );
          }

          return {
            qr: formatOwnerQrState({ businessDoc: updated, hasQr: true, isScannable: true }),
            isNew: true,
          };
        });
      } catch (err) {
        if (isQrDuplicateKeyError(err) && attempt < MAX_QR_COLLISION_RETRIES) {
          continue;
        }
        throw err;
      }
    }

    throw new AppError(
      "Unable to allocate a unique QR token right now. Please retry.",
      HTTP_STATUS.CONFLICT,
      { code: "QR_TOKEN_CONFLICT" }
    );
  }

  /**
   * Owner explicit QR regeneration (Phase 4.6) — intentionally non-idempotent.
   * Atomically replaces the exact existing `qrCodeValue` with a fresh 192-bit CSPRNG token.
   * A stale regeneration CANNOT resurrect a concurrently revoked QR (`qrCodeValue` mismatch -> 409).
   */
  async function regenerateMyBusinessQr(userId, businessId) {
    assertObjectId(businessId);
    assertQrConfigured();

    let expectedQrToken = null;

    for (let attempt = 1; attempt <= MAX_QR_COLLISION_RETRIES; attempt += 1) {
      try {
        return await runInTransaction(async (session) => {
          const existing = await applySession(
            applySelect(
              BusinessModel.findOne({ _id: businessId, ownerUserId: userId, isActive: true }),
              OWNER_QR_PROJECTION
            ),
            session
          );

          if (!existing) {
            throw new AppError("Business not found", HTTP_STATUS.NOT_FOUND, {
              code: "BUSINESS_NOT_FOUND",
            });
          }

          if (!existing.qrCodeValue) {
            throw new AppError(
              "No active QR code exists for this business. Generate one first.",
              HTTP_STATUS.CONFLICT,
              { code: "QR_CODE_NOT_FOUND" }
            );
          }

          // Bind retry/transient-error loops to the originally observed QR token so a stale
          // regeneration can never silently rotate a newer QR lifecycle.
          if (expectedQrToken === null) {
            expectedQrToken = existing.qrCodeValue;
          } else if (existing.qrCodeValue !== expectedQrToken) {
            throw new AppError(
              "QR state changed concurrently. Please refresh and retry.",
              HTTP_STATUS.CONFLICT,
              { code: "CONCURRENT_MODIFICATION" }
            );
          }

          const isEligible = await checkBusinessPublicEligibility(existing, session);
          if (!isEligible) {
            throw new AppError(
              "Business must be approved, active, and publicly eligible before regenerating a QR code",
              HTTP_STATUS.CONFLICT,
              { code: "BUSINESS_NOT_ELIGIBLE_FOR_QR" }
            );
          }

          let nextToken = null;
          for (let genTry = 0; genTry < MAX_QR_COLLISION_RETRIES; genTry += 1) {
            const candidate = qrTokenGenerator();
            if (candidate !== existing.qrCodeValue) {
              nextToken = candidate;
              break;
            }
          }
          if (!nextToken) {
            throw new AppError(
              "Unable to allocate a unique QR token right now. Please retry.",
              HTTP_STATUS.CONFLICT,
              { code: "QR_TOKEN_CONFLICT" }
            );
          }

          // Match exact previous token so concurrent revoke/regenerate cannot resurrect or clobber
          const updated = await applySelect(
            BusinessModel.findOneAndUpdate(
              {
                _id: existing._id,
                ownerUserId: userId,
                isActive: true,
                archivedAt: null,
                approvalStatus: BUSINESS_APPROVAL_STATUSES.APPROVED,
                qrCodeValue: existing.qrCodeValue,
              },
              { $set: { qrCodeValue: nextToken } },
              { new: true, runValidators: true, session }
            ),
            OWNER_QR_PROJECTION
          );

          if (!updated) {
            throw new AppError(
              "QR state changed concurrently. Please refresh and retry.",
              HTTP_STATUS.CONFLICT,
              { code: "CONCURRENT_MODIFICATION" }
            );
          }

          return formatOwnerQrState({ businessDoc: updated, hasQr: true, isScannable: true });
        });
      } catch (err) {
        if (isQrDuplicateKeyError(err) && attempt < MAX_QR_COLLISION_RETRIES) {
          continue;
        }
        throw err;
      }
    }

    throw new AppError(
      "Unable to allocate a unique QR token right now. Please retry.",
      HTTP_STATUS.CONFLICT,
      { code: "QR_TOKEN_CONFLICT" }
    );
  }

  /**
   * Public QR resolution (Phase 4.6) — strictly read-only.
   * Reuses the EXACT Phase 4.3 `PUBLIC_ELIGIBILITY_LOOKUP_STAGES`, `PUBLIC_BUSINESS_PROJECTION_STAGE`,
   * and `formatPublicBusiness()`. Returns the exact same generic 404 for malformed, unknown,
   * revoked, replaced, or ineligible tokens without disclosing reason.
   */
  async function resolvePublicBusinessByQr(token) {
    if (!isValidQrToken(token)) {
      throw new AppError("Business not found", HTTP_STATUS.NOT_FOUND, {
        code: "BUSINESS_NOT_FOUND",
      });
    }

    const pipeline = [
      {
        $match: {
          qrCodeValue: token,
          approvalStatus: BUSINESS_APPROVAL_STATUSES.APPROVED,
          isActive: true,
          archivedAt: null,
        },
      },
      ...PUBLIC_ELIGIBILITY_LOOKUP_STAGES,
      { $project: PUBLIC_BUSINESS_PROJECTION_STAGE },
      { $limit: 1 },
    ];

    const [doc] = await BusinessModel.aggregate(pipeline);

    if (!doc) {
      throw new AppError("Business not found", HTTP_STATUS.NOT_FOUND, {
        code: "BUSINESS_NOT_FOUND",
      });
    }

    return formatPublicBusiness(doc);
  }

  return {
    createBusiness,
    listMyBusinesses,
    getMyBusinessById,
    updateMyBusiness,
    resubmitMyBusiness,
    archiveMyBusiness,
    listPublicBusinesses,
    getPublicBusinessById,
    getMyBusinessQr,
    generateMyBusinessQr,
    regenerateMyBusinessQr,
    resolvePublicBusinessByQr,
  };
}
