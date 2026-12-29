import mongoose from "mongoose";
import {
  BUSINESS_APPROVAL_STATUSES,
  COLLECTIONS,
  HTTP_STATUS,
} from "../../constants/domain.js";
import { Business, OWNER_BUSINESS_PROJECTION } from "../../models/Business.js";
import { Member } from "../../models/Member.js";
import { AppError } from "../../utils/AppError.js";
import {
  applyLocationQueryFilters,
  buildPublicLocationProjection,
  formatCoarseLocation,
  hasCoarseLocationChanged,
  LOCATION_COARSE_FIELDS,
  mergeLocation,
  validateMergedLocation,
} from "../../utils/location.js";
import {
  BUSINESS_DAYS,
  BUSINESS_HOURS_TIMEZONE,
  BUSINESS_MAJOR_FIELD_SET,
  BUSINESS_MINOR_FIELDS,
  BUSINESS_VISIBILITY_FIELDS,
  DEFAULT_MAX_ACTIVE_BUSINESSES,
  areBusinessHoursEqual,
  areCommunityOffersEqual,
  formatBusinessHours,
  formatOwnerCommunityOffer,
  mergeBusinessHours,
  mergeCommunityOffer,
  validateMergedBusinessHours,
  validateMergedCommunityOffer,
} from "../business/business.constants.js";
import {
  ADMIN_BUSINESS_ACCOUNT_STATUSES,
  ADMIN_BUSINESS_APPROVAL_TRANSITIONS,
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
} from "./admin.constants.js";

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

function applySelect(queryOrDoc, projection) {
  return typeof queryOrDoc?.select === "function"
    ? queryOrDoc.select(projection)
    : queryOrDoc;
}

function applySession(query, session) {
  return typeof query?.session === "function" ? query.session(session) : query;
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

function areValuesEqual(field, incomingValue, currentDoc) {
  if (field === "products") {
    const nextArr = normalizeProductsForComparison(incomingValue);
    const currArr = normalizeProductsForComparison(currentDoc?.products);
    if (nextArr.length !== currArr.length) return false;
    return nextArr.every((val, idx) => val === currArr[idx]);
  }
  return (incomingValue ?? "") === (currentDoc?.[field] ?? "");
}

/**
 * Computes strictly changed fields against the persisted Business document.
 * Prevents unchanged full-form edits from resetting approval or creating noisy audit logs.
 */
function buildSemanticAdminUpdate(input, currentDoc) {
  const $set = {};
  const changedFields = [];
  let hasActualMajorChange = false;

  for (const key of BUSINESS_MAJOR_FIELD_SET) {
    if (input[key] !== undefined && !areValuesEqual(key, input[key], currentDoc)) {
      $set[key] = input[key];
      changedFields.push(key);
      hasActualMajorChange = true;
    }
  }

  for (const key of BUSINESS_MINOR_FIELDS) {
    if (input[key] !== undefined && !areValuesEqual(key, input[key], currentDoc)) {
      $set[key] = input[key];
      changedFields.push(key);
    }
  }

  if (input.visibility) {
    for (const key of BUSINESS_VISIBILITY_FIELDS) {
      if (input.visibility[key] !== undefined) {
        const defaultVal = key === "showAddress";
        const currVal = currentDoc?.visibility?.[key] ?? defaultVal;
        if (input.visibility[key] !== currVal) {
          $set[`visibility.${key}`] = input.visibility[key];
          changedFields.push(`visibility.${key}`);
        }
      }
    }
  }

  if (input.businessHours !== undefined) {
    const mergedHours = mergeBusinessHours(currentDoc?.businessHours, input.businessHours);
    const hoursIssues = validateMergedBusinessHours(mergedHours);
    if (hoursIssues.length > 0) {
      throw new AppError("Validation failed", HTTP_STATUS.BAD_REQUEST, {
        code: "VALIDATION_ERROR",
        details: hoursIssues,
      });
    }
    if (!areBusinessHoursEqual(currentDoc?.businessHours, mergedHours)) {
      if (!currentDoc?.businessHours || !currentDoc.businessHours.days) {
        $set.businessHours = mergedHours;
        changedFields.push("businessHours");
      } else {
        $set["businessHours.timezone"] = BUSINESS_HOURS_TIMEZONE;
        for (const day of BUSINESS_DAYS) {
          if (input.businessHours.days?.[day] !== undefined) {
            $set[`businessHours.days.${day}`] = mergedHours.days[day];
            changedFields.push(`businessHours.days.${day}`);
          }
        }
      }
    }
  }

  if (input.communityOffer !== undefined) {
    const mergedOffer = mergeCommunityOffer(currentDoc?.communityOffer, input.communityOffer);
    const offerIssues = validateMergedCommunityOffer(mergedOffer);
    if (offerIssues.length > 0) {
      throw new AppError("Validation failed", HTTP_STATUS.BAD_REQUEST, {
        code: "VALIDATION_ERROR",
        details: offerIssues,
      });
    }
    if (!areCommunityOffersEqual(currentDoc?.communityOffer, mergedOffer)) {
      if (!currentDoc?.communityOffer) {
        $set.communityOffer = mergedOffer;
        changedFields.push("communityOffer");
      } else {
        for (const key of ["enabled", "title", "description", "discountPercent", "couponCode"]) {
          if (input.communityOffer[key] !== undefined) {
            $set[`communityOffer.${key}`] = mergedOffer[key];
            changedFields.push(`communityOffer.${key}`);
          }
        }
      }
    }
  }

  if (input.location !== undefined) {
    const mergedLocation = mergeLocation(currentDoc?.location, input.location);
    const locationIssues = validateMergedLocation(mergedLocation, { requireCoarse: true });
    if (locationIssues.length > 0) {
      throw new AppError("Validation failed", HTTP_STATUS.BAD_REQUEST, {
        code: "VALIDATION_ERROR",
        details: locationIssues,
      });
    }
    if (hasCoarseLocationChanged(currentDoc?.location, mergedLocation)) {
      hasActualMajorChange = true;
      if (!currentDoc?.location) {
        $set.location = {
          country: mergedLocation.country,
          state: mergedLocation.state,
          city: mergedLocation.city,
          area: mergedLocation.area,
        };
        changedFields.push("location");
      } else {
        for (const key of LOCATION_COARSE_FIELDS) {
          if (input.location[key] !== undefined) {
            const prevVal = String(currentDoc.location?.[key] || "").trim().toLowerCase();
            const nextVal = String(mergedLocation[key] || "").trim().toLowerCase();
            if (prevVal !== nextVal) {
              $set[`location.${key}`] = mergedLocation[key];
              changedFields.push(`location.${key}`);
            }
          }
        }
      }
    }
  }

  return { $set, changedFields, hasActualMajorChange };
}

/**
 * Safe `$lookup` stages for Admin Business views.
 * Never projects passwords, OTP hashes, refresh tokens, personal Member mobile,
 * homeAddress, homeMapUrl, or internal counters.
 */
const ADMIN_BUSINESS_LOOKUP_STAGES = [
  {
    $lookup: {
      from: COLLECTIONS.USERS,
      localField: "ownerUserId",
      foreignField: "_id",
      pipeline: [
        {
          $project: {
            email: 1,
            emailVerifiedAt: 1,
            role: 1,
            status: 1,
            lastLoginAt: 1,
          },
        },
      ],
      as: "ownerAccount",
    },
  },
  {
    $unwind: {
      path: "$ownerAccount",
      preserveNullAndEmptyArrays: true,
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
          },
        },
        {
          $project: {
            fullName: 1,
            gotra: 1,
            kshetra: 1,
            location: buildPublicLocationProjection("$location"),
            approvalStatus: 1,
            profilePhoto: 1,
          },
        },
      ],
      as: "ownerMember",
    },
  },
  {
    $unwind: {
      path: "$ownerMember",
      preserveNullAndEmptyArrays: true,
    },
  },
];

const ADMIN_BUSINESS_LIST_PROJECTION = {
  name: 1,
  designation: 1,
  category: 1,
  kshetra: 1,
  location: buildPublicLocationProjection("$location"),
  logoUrl: 1,
  isPrimary: 1,
  isActive: 1,
  archivedAt: 1,
  approvalStatus: 1,
  rejectionReason: 1,
  approvalReviewedAt: 1,
  resubmittedAt: 1,
  createdAt: 1,
  updatedAt: 1,
  ownerAccount: 1,
  ownerMember: 1,
};

const ADMIN_BUSINESS_DETAIL_PROJECTION = {
  ...ADMIN_BUSINESS_LIST_PROJECTION,
  description: 1,
  address: 1,
  mapUrl: 1,
  website: 1,
  products: 1,
  businessPhone: 1,
  whatsappNumber: 1,
  visibility: 1,
  businessHours: 1,
  communityOffer: 1,
  approvalReviewedBy: 1,
};

function formatAdminBusinessSummary(doc) {
  const acc = doc.ownerAccount || {};
  const mem = doc.ownerMember || {};
  return {
    id: doc._id.toString(),
    name: doc.name,
    designation: doc.designation || "",
    category: doc.category,
    kshetra: doc.kshetra || null,
    location: formatCoarseLocation(doc.location),
    logoUrl: doc.logoUrl || "",
    isPrimary: Boolean(doc.isPrimary),
    isActive: doc.isActive ?? true,
    archivedAt: doc.archivedAt || null,
    approvalStatus: doc.approvalStatus || BUSINESS_APPROVAL_STATUSES.PENDING,
    rejectionReason: doc.rejectionReason || "",
    approvalReviewedAt: doc.approvalReviewedAt || null,
    resubmittedAt: doc.resubmittedAt || null,
    createdAt: doc.createdAt || null,
    updatedAt: doc.updatedAt || null,
    owner: {
      id: mem._id?.toString?.() || null,
      fullName: mem.fullName || null,
      gotra: mem.gotra || null,
      kshetra: mem.kshetra || null,
      location: formatCoarseLocation(mem.location),
      approvalStatus: mem.approvalStatus || null,
    },
    account: {
      id: acc._id?.toString?.() || null,
      email: acc.email || null,
      emailVerifiedAt: acc.emailVerifiedAt || null,
      role: acc.role || null,
      status: acc.status || null,
      lastLoginAt: acc.lastLoginAt || null,
    },
  };
}

function formatAdminBusinessDetail(doc) {
  return {
    ...formatAdminBusinessSummary(doc),
    description: doc.description || "",
    address: doc.address || "",
    mapUrl: doc.mapUrl || "",
    website: doc.website || "",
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
    approvalReviewedBy: doc.approvalReviewedBy?.toString?.() || null,
  };
}

function formatAdminBusinessMutationResult(doc) {
  return {
    id: doc._id.toString(),
    name: doc.name,
    designation: doc.designation || "",
    category: doc.category,
    kshetra: doc.kshetra || null,
    location: formatCoarseLocation(doc.location),
    description: doc.description || "",
    address: doc.address || "",
    mapUrl: doc.mapUrl || "",
    website: doc.website || "",
    logoUrl: doc.logoUrl || "",
    products: Array.isArray(doc.products) ? doc.products : [],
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
    approvalReviewedBy: doc.approvalReviewedBy?.toString?.() || null,
    resubmittedAt: doc.resubmittedAt || null,
    updatedAt: doc.updatedAt || null,
  };
}

/**
 * Isolated Admin Business Moderation service (Phase 4.4).
 *
 * Security & Concurrency Guarantees:
 * - Reuses Phase 3.4 append-only `auditService` and MongoDB transactions (fail-closed).
 * - Strict lock order where Member counter participates: **Member -> Business -> AuditLog**.
 * - Reuses Phase 4.2 `Member.activeBusinessCount` (no second counter architecture).
 * - Never mutates `User.status`, `User.role`, or `Member.approvalStatus`.
 */
export function createAdminBusinessService({
  BusinessModel = Business,
  MemberModel = Member,
  auditService,
  maxActiveBusinesses = DEFAULT_MAX_ACTIVE_BUSINESSES,
  runInTransaction = defaultRunInTransaction,
}) {
  async function listBusinesses({
    search,
    category,
    kshetra,
    city,
    state,
    area,
    approvalStatus,
    isActive,
    page = 1,
    limit = 20,
    sortBy = "createdAt",
    sortOrder = "desc",
  } = {}) {
    const match = {};
    if (category) match.category = category;
    if (kshetra) match.kshetra = kshetra;
    applyLocationQueryFilters(match, { city, state, area });
    if (approvalStatus) match.approvalStatus = approvalStatus;
    if (typeof isActive === "boolean") match.isActive = isActive;

    const searchRegex = search && search.length > 0 ? new RegExp(escapeRegex(search), "i") : null;
    const direction = sortOrder === "asc" ? 1 : -1;
    const sortStage = { [sortBy]: direction, _id: direction };
    const skip = (page - 1) * limit;

    const pipeline = [
      ...(Object.keys(match).length > 0 ? [{ $match: match }] : []),
      ...ADMIN_BUSINESS_LOOKUP_STAGES,
      ...(searchRegex
        ? [
            {
              $match: {
                $or: [
                  { name: searchRegex },
                  { "ownerMember.fullName": searchRegex },
                ],
              },
            },
          ]
        : []),
      { $project: ADMIN_BUSINESS_LIST_PROJECTION },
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
      businesses: docs.map(formatAdminBusinessSummary),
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

  async function getBusinessById(businessId) {
    assertObjectId(businessId);

    const pipeline = [
      { $match: { _id: new mongoose.Types.ObjectId(businessId) } },
      ...ADMIN_BUSINESS_LOOKUP_STAGES,
      { $project: ADMIN_BUSINESS_DETAIL_PROJECTION },
      { $limit: 1 },
    ];

    const [doc] = await BusinessModel.aggregate(pipeline);
    if (!doc) {
      throw new AppError("Business not found", HTTP_STATUS.NOT_FOUND, {
        code: "BUSINESS_NOT_FOUND",
      });
    }

    return formatAdminBusinessDetail(doc);
  }

  async function reviewBusinessApproval({ actor, businessId, decision, reason = "", reqMeta = {} }) {
    assertObjectId(businessId);

    return runInTransaction(async (session) => {
      const existing = await applySession(BusinessModel.findById(businessId), session);
      if (!existing) {
        throw new AppError("Business not found", HTTP_STATUS.NOT_FOUND, {
          code: "BUSINESS_NOT_FOUND",
        });
      }

      const currentStatus = existing.approvalStatus || BUSINESS_APPROVAL_STATUSES.PENDING;
      const allowedNext = ADMIN_BUSINESS_APPROVAL_TRANSITIONS[currentStatus] || [];
      if (!allowedNext.includes(decision)) {
        throw new AppError(
          `Cannot transition business approval status from '${currentStatus}' to '${decision}'`,
          HTTP_STATUS.CONFLICT,
          { code: "INVALID_APPROVAL_TRANSITION" }
        );
      }

      const now = new Date();
      const updated = await BusinessModel.findOneAndUpdate(
        { _id: existing._id, approvalStatus: currentStatus },
        {
          $set: {
            approvalStatus: decision,
            approvalReviewedAt: now,
            approvalReviewedBy: actor.id,
            rejectionReason: decision === BUSINESS_APPROVAL_STATUSES.REJECTED ? reason : "",
          },
        },
        { new: true, runValidators: true, session }
      );

      if (!updated) {
        throw new AppError(
          "Business approval status changed concurrently. Please retry.",
          HTTP_STATUS.CONFLICT,
          { code: "INVALID_APPROVAL_TRANSITION" }
        );
      }

      await auditService.recordAuditLog(
        {
          actorUserId: actor.id,
          actorRole: actor.role,
          action:
            decision === BUSINESS_APPROVAL_STATUSES.APPROVED
              ? AUDIT_ACTIONS.BUSINESS_APPROVED
              : AUDIT_ACTIONS.BUSINESS_REJECTED,
          targetType: AUDIT_TARGET_TYPES.BUSINESS,
          targetId: existing._id,
          reason: decision === BUSINESS_APPROVAL_STATUSES.REJECTED ? reason : "",
          changedFields: ["approvalStatus", "approvalReviewedAt", "rejectionReason"],
          metadata: { fromStatus: currentStatus, toStatus: decision },
          requestId: reqMeta.requestId || null,
          ip: reqMeta.ip || null,
        },
        { session }
      );

      return formatAdminBusinessMutationResult(updated);
    });
  }

  async function updateBusinessAccountStatus({
    actor,
    businessId,
    status,
    reason = "",
    reqMeta = {},
  }) {
    assertObjectId(businessId);

    return runInTransaction(async (session) => {
      // Plain read to locate ownerMemberId before acquiring strict lock order: Member -> Business -> AuditLog
      const bizRef = await applySession(
        applySelect(BusinessModel.findById(businessId), "ownerMemberId ownerUserId isActive"),
        session
      );
      if (!bizRef) {
        throw new AppError("Business not found", HTTP_STATUS.NOT_FOUND, {
          code: "BUSINESS_NOT_FOUND",
        });
      }

      if (status === ADMIN_BUSINESS_ACCOUNT_STATUSES.ARCHIVED) {
        // 1. Lock Member FIRST (speculative decrement rolled back on error or restored if already archived)
        const decrementedMember = await applySelect(
          MemberModel.findOneAndUpdate(
            { _id: bizRef.ownerMemberId, activeBusinessCount: { $gt: 0 } },
            { $inc: { activeBusinessCount: -1 } },
            { new: true, session }
          ),
          "+activeBusinessCount"
        );

        // 2. Flip Business SECOND (isActive: true -> false)
        const archived = await BusinessModel.findOneAndUpdate(
          { _id: bizRef._id, isActive: true },
          { $set: { isActive: false, archivedAt: new Date() } },
          { new: true, runValidators: true, session }
        );

        if (archived) {
          // Drift safety: reconcile counter if stuck at 0/missing while an active business existed
          if (!decrementedMember) {
            const remainingActive = await applySession(
              BusinessModel.countDocuments({
                ownerMemberId: bizRef.ownerMemberId,
                isActive: true,
              }),
              session
            );
            await MemberModel.findOneAndUpdate(
              { _id: bizRef.ownerMemberId },
              { $set: { activeBusinessCount: remainingActive } },
              { session }
            );
          }

          // 3. Write AuditLog THIRD (fail-closed)
          await auditService.recordAuditLog(
            {
              actorUserId: actor.id,
              actorRole: actor.role,
              action: AUDIT_ACTIONS.BUSINESS_ARCHIVED,
              targetType: AUDIT_TARGET_TYPES.BUSINESS,
              targetId: bizRef._id,
              reason,
              changedFields: ["isActive", "archivedAt"],
              metadata: { fromState: "active", toState: "archived" },
              requestId: reqMeta.requestId || null,
              ip: reqMeta.ip || null,
            },
            { session }
          );

          return {
            business: formatAdminBusinessMutationResult(archived),
            alreadyArchived: false,
            alreadyActive: false,
            changed: true,
          };
        }

        // Idempotent repeat archive: restore speculative decrement and write NO duplicate audit log
        if (decrementedMember) {
          await MemberModel.findOneAndUpdate(
            { _id: bizRef.ownerMemberId },
            { $inc: { activeBusinessCount: 1 } },
            { session }
          );
        }

        const existingArchived = await applySession(
          applySelect(BusinessModel.findById(bizRef._id), OWNER_BUSINESS_PROJECTION),
          session
        );
        return {
          business: formatAdminBusinessMutationResult(existingArchived),
          alreadyArchived: true,
          alreadyActive: false,
          changed: false,
        };
      }

      // Restore flow (`status === "active"`): strict lock order Member -> Business -> AuditLog
      // 1. Lock Member FIRST (acquires exclusive per-member write lock)
      const reservedMember = await applySelect(
        MemberModel.findOneAndUpdate(
          { _id: bizRef.ownerMemberId },
          { $inc: { activeBusinessCount: 1 } },
          { new: true, session }
        ),
        "+activeBusinessCount"
      );
      if (!reservedMember) {
        throw new AppError("Linked owner member profile not found", HTTP_STATUS.NOT_FOUND, {
          code: "MEMBER_NOT_FOUND",
        });
      }

      // Check current Business state under the Member lock before applying limit
      const latestBiz = await applySession(BusinessModel.findById(bizRef._id), session);
      if (!latestBiz) {
        throw new AppError("Business not found", HTTP_STATUS.NOT_FOUND, {
          code: "BUSINESS_NOT_FOUND",
        });
      }

      if (latestBiz.isActive === true) {
        // Idempotent repeat restore: undo speculative increment; write NO duplicate audit log
        await MemberModel.findOneAndUpdate(
          { _id: bizRef.ownerMemberId },
          { $inc: { activeBusinessCount: -1 } },
          { session }
        );
        return {
          business: formatAdminBusinessMutationResult(latestBiz),
          alreadyArchived: false,
          alreadyActive: true,
          changed: false,
        };
      }

      const activeCount = await applySession(
        BusinessModel.countDocuments({
          ownerMemberId: bizRef.ownerMemberId,
          isActive: true,
        }),
        session
      );

      if (activeCount >= maxActiveBusinesses) {
        throw new AppError(
          `Cannot restore business: owner already has ${maxActiveBusinesses} active businesses`,
          HTTP_STATUS.CONFLICT,
          { code: "BUSINESS_LIMIT_REACHED" }
        );
      }

      // 2. Flip Business SECOND (isActive: false -> true, clear archivedAt)
      const restored = await BusinessModel.findOneAndUpdate(
        { _id: bizRef._id, isActive: false },
        { $set: { isActive: true, archivedAt: null } },
        { new: true, runValidators: true, session }
      );

      if (!restored) {
        throw new AppError(
          "Business archive state changed concurrently. Please retry.",
          HTTP_STATUS.CONFLICT,
          { code: "CONCURRENT_MODIFICATION" }
        );
      }

      const expectedCount = activeCount + 1;
      if (reservedMember.activeBusinessCount !== expectedCount) {
        await MemberModel.findOneAndUpdate(
          { _id: bizRef.ownerMemberId },
          { $set: { activeBusinessCount: expectedCount } },
          { session }
        );
      }

      // 3. Write AuditLog THIRD (fail-closed)
      await auditService.recordAuditLog(
        {
          actorUserId: actor.id,
          actorRole: actor.role,
          action: AUDIT_ACTIONS.BUSINESS_RESTORED,
          targetType: AUDIT_TARGET_TYPES.BUSINESS,
          targetId: bizRef._id,
          reason,
          changedFields: ["isActive", "archivedAt"],
          metadata: { fromState: "archived", toState: "active" },
          requestId: reqMeta.requestId || null,
          ip: reqMeta.ip || null,
        },
        { session }
      );

      return {
        business: formatAdminBusinessMutationResult(restored),
        alreadyArchived: false,
        alreadyActive: false,
        changed: true,
      };
    });
  }

  async function updateBusinessByAdmin({ actor, businessId, input, reqMeta = {} }) {
    assertObjectId(businessId);

    return runInTransaction(async (session) => {
      const current = await applySession(BusinessModel.findById(businessId), session);
      if (!current) {
        throw new AppError("Business not found", HTTP_STATUS.NOT_FOUND, {
          code: "BUSINESS_NOT_FOUND",
        });
      }

      const { $set, changedFields, hasActualMajorChange } = buildSemanticAdminUpdate(
        input,
        current
      );

      if (changedFields.length === 0) {
        return {
          business: formatAdminBusinessMutationResult(current),
          resetToPending: false,
          changed: false,
        };
      }

      const currentStatus = current.approvalStatus || BUSINESS_APPROVAL_STATUSES.PENDING;
      const shouldResetToPending =
        hasActualMajorChange && currentStatus === BUSINESS_APPROVAL_STATUSES.APPROVED;

      const updateSet = { ...$set };
      const auditFields = [...changedFields];
      if (shouldResetToPending) {
        // F2: Do NOT modify `resubmittedAt` on Admin major edits — preserve historical
        // owner resubmission timestamps and avoid conflating Admin edits with owner resubmits.
        updateSet.approvalStatus = BUSINESS_APPROVAL_STATUSES.PENDING;
        updateSet.approvalReviewedAt = null;
        updateSet.approvalReviewedBy = null;
        updateSet.rejectionReason = "";
        // F6: Record all reset fields changed during approval reset
        auditFields.push(
          "approvalStatus",
          "approvalReviewedAt",
          "approvalReviewedBy",
          "rejectionReason"
        );
      }

      const updated = await BusinessModel.findOneAndUpdate(
        { _id: current._id, approvalStatus: currentStatus },
        { $set: updateSet },
        { new: true, runValidators: true, session }
      );

      if (!updated) {
        throw new AppError(
          "Business moderation state changed concurrently. Please retry.",
          HTTP_STATUS.CONFLICT,
          { code: "CONCURRENT_MODIFICATION" }
        );
      }

      await auditService.recordAuditLog(
        {
          actorUserId: actor.id,
          actorRole: actor.role,
          action: AUDIT_ACTIONS.BUSINESS_UPDATED_BY_ADMIN,
          targetType: AUDIT_TARGET_TYPES.BUSINESS,
          targetId: current._id,
          reason: "",
          changedFields: auditFields,
          metadata: {
            resetToPending: shouldResetToPending,
            fromStatus: currentStatus,
            toStatus: updated.approvalStatus,
          },
          requestId: reqMeta.requestId || null,
          ip: reqMeta.ip || null,
        },
        { session }
      );

      return {
        business: formatAdminBusinessMutationResult(updated),
        resetToPending: shouldResetToPending,
        changed: true,
      };
    });
  }

  async function listBusinessAuditLogs(businessId, filters = {}) {
    assertObjectId(businessId);

    const exists = await BusinessModel.findById(businessId);
    if (!exists) {
      throw new AppError("Business not found", HTTP_STATUS.NOT_FOUND, {
        code: "BUSINESS_NOT_FOUND",
      });
    }

    return auditService.listAuditLogs({
      ...filters,
      targetType: AUDIT_TARGET_TYPES.BUSINESS,
      targetId: businessId,
    });
  }

  /**
   * Admin explicit QR revocation (Phase 4.6).
   * - Permits revoking even when business is temporarily ineligible.
   * - Preserves strict lock order: Member -> Business -> AuditLog (no counter mutation).
   * - Uses `$unset: { qrCodeValue: "" }` (NEVER null) so sparse unique index stays intact.
   * - Fail-closed: AuditLog failure aborts transaction and preserves existing QR token.
   * - Never stores raw QR token or URL in AuditLog metadata.
   * - Idempotent: repeated revoke on business without QR returns success with NO duplicate audit log.
   */
  async function revokeBusinessQr({ actor, businessId, reason = "", reqMeta = {} }) {
    assertObjectId(businessId);

    return runInTransaction(async (session) => {
      const bizRef = await applySession(
        applySelect(
          BusinessModel.findById(businessId),
          "ownerMemberId ownerUserId +qrCodeValue"
        ),
        session
      );

      if (!bizRef) {
        throw new AppError("Business not found", HTTP_STATUS.NOT_FOUND, {
          code: "BUSINESS_NOT_FOUND",
        });
      }

      // Preserve lock-order convention (Member -> Business -> AuditLog) without altering counters
      if (bizRef.ownerMemberId) {
        await applySession(MemberModel.findOne({ _id: bizRef.ownerMemberId }), session);
      }

      if (!bizRef.qrCodeValue) {
        return {
          businessId: bizRef._id.toString(),
          hasQr: false,
          revoked: false,
        };
      }

      const updated = await BusinessModel.findOneAndUpdate(
        { _id: bizRef._id, qrCodeValue: { $exists: true } },
        { $unset: { qrCodeValue: "" } },
        { new: true, session }
      );

      if (!updated) {
        // Concurrent revoke already unset the token; idempotent no-op with NO duplicate audit log
        return {
          businessId: bizRef._id.toString(),
          hasQr: false,
          revoked: false,
        };
      }

      await auditService.recordAuditLog(
        {
          actorUserId: actor.id,
          actorRole: actor.role,
          action: AUDIT_ACTIONS.BUSINESS_QR_REVOKED,
          targetType: AUDIT_TARGET_TYPES.BUSINESS,
          targetId: bizRef._id,
          reason,
          changedFields: ["qrCodeValue"],
          metadata: {
            ownerMemberId: bizRef.ownerMemberId?.toString?.() || null,
          },
          requestId: reqMeta.requestId || null,
          ip: reqMeta.ip || null,
        },
        { session }
      );

      return {
        businessId: bizRef._id.toString(),
        hasQr: false,
        revoked: true,
      };
    });
  }

  return {
    listBusinesses,
    getBusinessById,
    reviewBusinessApproval,
    updateBusinessAccountStatus,
    updateBusinessByAdmin,
    listBusinessAuditLogs,
    revokeBusinessQr,
  };
}
