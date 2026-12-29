import mongoose from "mongoose";
import {
  COLLECTIONS,
  HTTP_STATUS,
  MEMBER_APPROVAL_STATUSES,
  USER_ROLES,
  USER_STATUSES,
} from "../../constants/domain.js";
import { Member } from "../../models/Member.js";
import { RefreshToken } from "../../models/RefreshToken.js";
import { User } from "../../models/User.js";
import { AppError } from "../../utils/AppError.js";
import {
  applyLocationQueryFilters,
  buildPublicLocationProjection,
  formatCoarseLocation,
  LOCATION_COARSE_FIELDS,
  mergeLocation,
  validateMergedLocation,
} from "../../utils/location.js";
import {
  ADMIN_APPROVAL_TRANSITIONS,
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
  NON_ADMIN_ROLES,
} from "./admin.constants.js";

function escapeRegex(input) {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function assertObjectId(id) {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new AppError("Invalid member ID", HTTP_STATUS.BAD_REQUEST, {
      code: "INVALID_ID",
    });
  }
}

/**
 * Formats a Member + linked User account safely for Admin views.
 * Explicitly NEVER exposes homeAddress, homeMapUrl, passwords, tokens, or OTP hashes.
 */
function formatAdminMemberView(doc) {
  const account = doc.account || {};
  return {
    id: doc._id.toString(),
    memberCode: doc.memberCode || null,
    fullName: doc.fullName,
    gotra: doc.gotra,
    kshetra: doc.kshetra || null,
    location: formatCoarseLocation(doc.location),
    abmmId: doc.abmmId || null,
    profilePhoto: doc.profilePhoto || "",
    cardTheme: doc.cardTheme,
    business: {
      name: doc.business?.name || "",
      designation: doc.business?.designation || "",
      category: doc.business?.category || "",
      address: doc.business?.address || "",
      mapUrl: doc.business?.mapUrl || "",
      website: doc.business?.website || "",
      products: Array.isArray(doc.business?.products) ? doc.business.products : [],
    },
    visibility: {
      showMobile: Boolean(doc.visibility?.showMobile),
      showHomeAddress: false,
      showBusinessInfo: doc.visibility?.showBusinessInfo ?? true,
      showProfilePhoto: doc.visibility?.showProfilePhoto ?? true,
    },
    approvalStatus: doc.approvalStatus || MEMBER_APPROVAL_STATUSES.PENDING,
    rejectionReason: doc.rejectionReason || "",
    approvalReviewedAt: doc.approvalReviewedAt || null,
    resubmittedAt: doc.resubmittedAt || null,
    createdAt: doc.createdAt || null,
    updatedAt: doc.updatedAt || null,
    account: {
      id: account._id?.toString?.() || null,
      email: account.email || null,
      emailVerifiedAt: account.emailVerifiedAt || null,
      mobileVerifiedAt: account.mobileVerifiedAt || null,
      role: account.role || null,
      status: account.status || null,
      lastLoginAt: account.lastLoginAt || null,
    },
  };
}

const ADMIN_ACCOUNT_LOOKUP_STAGES = [
  {
    $lookup: {
      from: COLLECTIONS.USERS,
      localField: "userId",
      foreignField: "_id",
      pipeline: [
        {
          $project: {
            email: 1,
            emailVerifiedAt: 1,
            mobileVerifiedAt: 1,
            role: 1,
            status: 1,
            lastLoginAt: 1,
          },
        },
      ],
      as: "account",
    },
  },
  { $unwind: "$account" },
];

// Strictly exclude homeAddress, homeMapUrl, mobile, location coordinates & postalCode
const ADMIN_PROJECTION_STAGE = {
  memberCode: 1,
  fullName: 1,
  gotra: 1,
  kshetra: 1,
  location: buildPublicLocationProjection("$location"),
  abmmId: 1,
  profilePhoto: 1,
  cardTheme: 1,
  business: 1,
  visibility: 1,
  approvalStatus: 1,
  rejectionReason: 1,
  approvalReviewedAt: 1,
  resubmittedAt: 1,
  createdAt: 1,
  updatedAt: 1,
  account: 1,
};

function buildAdminUpdateOperations(input) {
  const $set = {};
  const $unset = {};
  const changedFields = [];

  for (const key of ["fullName", "gotra", "kshetra", "profilePhoto", "cardTheme"]) {
    if (input[key] !== undefined) {
      $set[key] = input[key];
      changedFields.push(key);
    }
  }

  if (input.abmmId === null) {
    $unset.abmmId = "";
    changedFields.push("abmmId");
  } else if (input.abmmId !== undefined) {
    $set.abmmId = input.abmmId;
    changedFields.push("abmmId");
  }

  if (input.business) {
    for (const key of ["name", "designation", "category", "address", "mapUrl", "website", "products"]) {
      if (input.business[key] !== undefined) {
        $set[`business.${key}`] = input.business[key];
        changedFields.push(`business.${key}`);
      }
    }
  }

  if (input.visibility) {
    for (const key of ["showMobile", "showHomeAddress", "showBusinessInfo", "showProfilePhoto"]) {
      if (input.visibility[key] !== undefined) {
        $set[`visibility.${key}`] = input.visibility[key];
        changedFields.push(`visibility.${key}`);
      }
    }
  }

  const update = {};
  if (Object.keys($set).length > 0) update.$set = $set;
  if (Object.keys($unset).length > 0) update.$unset = $unset;
  return { update, changedFields };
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

function mapAdminDuplicateKey(err) {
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
 * Isolated Admin Member Management service (Phase 3.4).
 *
 * Security & Consistency Guarantees:
 * - Every mutating operation runs inside a single MongoDB transaction session,
 *   forwarding `{ session }` to EVERY DB call (Member, User, RefreshToken, AuditLog).
 * - Fail-closed: if AuditLog creation fails, the entire transaction aborts.
 * - Strict separation: approval never unblocks; unblocking never approves.
 * - Admins cannot block themselves or other Directory Admins.
 * - Role, mobile, homeAddress, and homeMapUrl cannot be modified or exposed here.
 */
export function createAdminService({
  MemberModel = Member,
  UserModel = User,
  RefreshTokenModel = RefreshToken,
  auditService,
  runInTransaction = defaultRunInTransaction,
}) {
  async function getDashboardStats() {
    const [memberFacets, blockedAccounts] = await Promise.all([
      MemberModel.aggregate([
        {
          $facet: {
            total: [{ $count: "count" }],
            pending: [
              { $match: { approvalStatus: MEMBER_APPROVAL_STATUSES.PENDING } },
              { $count: "count" },
            ],
            approved: [
              { $match: { approvalStatus: MEMBER_APPROVAL_STATUSES.APPROVED } },
              { $count: "count" },
            ],
            rejected: [
              { $match: { approvalStatus: MEMBER_APPROVAL_STATUSES.REJECTED } },
              { $count: "count" },
            ],
          },
        },
      ]),
      // Explicitly exclude directory_admin accounts from blockedAccounts statistic
      UserModel.countDocuments({
        status: USER_STATUSES.BLOCKED,
        role: { $in: NON_ADMIN_ROLES },
      }),
    ]);

    const facet = memberFacets?.[0] || {};
    return {
      totalMembers: facet.total?.[0]?.count || 0,
      pendingMembers: facet.pending?.[0]?.count || 0,
      approvedMembers: facet.approved?.[0]?.count || 0,
      rejectedMembers: facet.rejected?.[0]?.count || 0,
      blockedAccounts,
    };
  }

  async function listMembers({
    search,
    gotra,
    kshetra,
    city,
    state,
    area,
    businessCategory,
    approvalStatus,
    accountStatus,
    page = 1,
    limit = 20,
    sortBy = "createdAt",
    sortOrder = "desc",
  } = {}) {
    const memberMatch = {};
    if (kshetra) memberMatch.kshetra = kshetra;
    applyLocationQueryFilters(memberMatch, { city, state, area });
    if (businessCategory) memberMatch["business.category"] = businessCategory;
    if (approvalStatus) memberMatch.approvalStatus = approvalStatus;
    if (gotra && gotra.length > 0) memberMatch.gotra = new RegExp(`^${escapeRegex(gotra)}$`, "i");
    if (search && search.length > 0) {
      const rx = new RegExp(escapeRegex(search), "i");
      memberMatch.$or = [{ fullName: rx }, { memberCode: rx }];
    }

    const direction = sortOrder === "asc" ? 1 : -1;
    const sortStage = { [sortBy]: direction, _id: direction };
    const skip = (page - 1) * limit;

    const pipeline = [
      ...(Object.keys(memberMatch).length > 0 ? [{ $match: memberMatch }] : []),
      ...ADMIN_ACCOUNT_LOOKUP_STAGES,
      ...(accountStatus ? [{ $match: { "account.status": accountStatus } }] : []),
      { $project: ADMIN_PROJECTION_STAGE },
      {
        $facet: {
          data: [{ $sort: sortStage }, { $skip: skip }, { $limit: limit }],
          total: [{ $count: "count" }],
        },
      },
    ];

    const [result] = await MemberModel.aggregate(pipeline);
    const docs = result?.data || [];
    const total = result?.total?.[0]?.count || 0;
    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

    return {
      members: docs.map(formatAdminMemberView),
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

  async function getMemberById(memberId) {
    assertObjectId(memberId);

    const pipeline = [
      { $match: { _id: new mongoose.Types.ObjectId(memberId) } },
      ...ADMIN_ACCOUNT_LOOKUP_STAGES,
      { $project: ADMIN_PROJECTION_STAGE },
      { $limit: 1 },
    ];

    const [doc] = await MemberModel.aggregate(pipeline);
    if (!doc) {
      throw new AppError("Member profile not found", HTTP_STATUS.NOT_FOUND, {
        code: "MEMBER_NOT_FOUND",
      });
    }

    return formatAdminMemberView(doc);
  }

  async function reviewMemberApproval({ actor, memberId, decision, reason = "", reqMeta = {} }) {
    assertObjectId(memberId);

    return runInTransaction(async (session) => {
      const existingQuery = MemberModel.findById(memberId);
      const existing =
        typeof existingQuery?.session === "function"
          ? await existingQuery.session(session)
          : await existingQuery;

      if (!existing) {
        throw new AppError("Member profile not found", HTTP_STATUS.NOT_FOUND, {
          code: "MEMBER_NOT_FOUND",
        });
      }

      const currentStatus = existing.approvalStatus || MEMBER_APPROVAL_STATUSES.PENDING;
      const allowedNext = ADMIN_APPROVAL_TRANSITIONS[currentStatus] || [];
      if (!allowedNext.includes(decision)) {
        throw new AppError(
          `Cannot transition member approval status from '${currentStatus}' to '${decision}'`,
          HTTP_STATUS.CONFLICT,
          { code: "INVALID_APPROVAL_TRANSITION" }
        );
      }

      const now = new Date();
      const updated = await MemberModel.findOneAndUpdate(
        { _id: existing._id, approvalStatus: currentStatus },
        {
          $set: {
            approvalStatus: decision,
            approvalReviewedAt: now,
            approvalReviewedBy: actor.id,
            rejectionReason: decision === MEMBER_APPROVAL_STATUSES.REJECTED ? reason : "",
          },
        },
        { new: true, runValidators: true, session }
      );

      if (!updated) {
        throw new AppError(
          "Member approval status changed concurrently. Please retry.",
          HTTP_STATUS.CONFLICT,
          { code: "INVALID_APPROVAL_TRANSITION" }
        );
      }

      // Fail-closed: audit log uses the EXACT same transaction session
      await auditService.recordAuditLog(
        {
          actorUserId: actor.id,
          actorRole: actor.role,
          action:
            decision === MEMBER_APPROVAL_STATUSES.APPROVED
              ? AUDIT_ACTIONS.MEMBER_APPROVED
              : AUDIT_ACTIONS.MEMBER_REJECTED,
          targetType: AUDIT_TARGET_TYPES.MEMBER,
          targetId: existing._id,
          reason: decision === MEMBER_APPROVAL_STATUSES.REJECTED ? reason : "",
          changedFields: ["approvalStatus", "approvalReviewedAt", "rejectionReason"],
          metadata: { fromStatus: currentStatus, toStatus: decision },
          requestId: reqMeta.requestId || null,
          ip: reqMeta.ip || null,
        },
        { session }
      );

      return {
        id: updated._id.toString(),
        approvalStatus: updated.approvalStatus,
        rejectionReason: updated.rejectionReason || "",
        approvalReviewedAt: updated.approvalReviewedAt || null,
      };
    });
  }

  async function updateMemberAccountStatus({ actor, memberId, status, reason = "", reqMeta = {} }) {
    assertObjectId(memberId);

    return runInTransaction(async (session) => {
      const memberQuery = MemberModel.findById(memberId);
      const member =
        typeof memberQuery?.session === "function"
          ? await memberQuery.session(session)
          : await memberQuery;

      if (!member) {
        throw new AppError("Member profile not found", HTTP_STATUS.NOT_FOUND, {
          code: "MEMBER_NOT_FOUND",
        });
      }

      const userQuery = UserModel.findById(member.userId);
      const targetUser =
        typeof userQuery?.session === "function" ? await userQuery.session(session) : await userQuery;

      if (!targetUser) {
        throw new AppError("Linked user account not found", HTTP_STATUS.NOT_FOUND, {
          code: "USER_NOT_FOUND",
        });
      }

      if (targetUser._id.toString() === actor.id && status === USER_STATUSES.BLOCKED) {
        throw new AppError(
          "Directory admins cannot block their own account",
          HTTP_STATUS.BAD_REQUEST,
          { code: "CANNOT_BLOCK_SELF" }
        );
      }

      if (
        targetUser.role === USER_ROLES.DIRECTORY_ADMIN &&
        status === USER_STATUSES.BLOCKED
      ) {
        throw new AppError(
          "Directory admins cannot block another directory admin account",
          HTTP_STATUS.FORBIDDEN,
          { code: "CANNOT_BLOCK_ADMIN" }
        );
      }

      const currentStatus = targetUser.status;
      if (currentStatus === status) {
        throw new AppError(
          `User account is already '${status}'`,
          HTTP_STATUS.CONFLICT,
          { code: "INVALID_ACCOUNT_STATUS_TRANSITION" }
        );
      }

      const userUpdateFilter = {
        _id: targetUser._id,
        status: currentStatus,
        ...(status === USER_STATUSES.BLOCKED
          ? { role: { $ne: USER_ROLES.DIRECTORY_ADMIN } }
          : {}),
      };

      const updatedUser = await UserModel.findOneAndUpdate(
        userUpdateFilter,
        { $set: { status } },
        { new: true, runValidators: true, session }
      );

      if (!updatedUser) {
        throw new AppError(
          "User account status changed concurrently. Please retry.",
          HTTP_STATUS.CONFLICT,
          { code: "INVALID_ACCOUNT_STATUS_TRANSITION" }
        );
      }

      let revokedTokensCount = 0;
      if (status === USER_STATUSES.BLOCKED) {
        const revokeResult = await RefreshTokenModel.updateMany(
          { userId: targetUser._id, revokedAt: null },
          { $set: { revokedAt: new Date(), revokedReason: "account_blocked" } },
          { session }
        );
        revokedTokensCount = revokeResult?.modifiedCount || 0;
      }

      // Fail-closed: audit log uses the EXACT same transaction session
      await auditService.recordAuditLog(
        {
          actorUserId: actor.id,
          actorRole: actor.role,
          action:
            status === USER_STATUSES.BLOCKED
              ? AUDIT_ACTIONS.USER_BLOCKED
              : AUDIT_ACTIONS.USER_UNBLOCKED,
          targetType: AUDIT_TARGET_TYPES.USER,
          targetId: targetUser._id,
          reason,
          changedFields: ["status"],
          metadata: {
            memberId: member._id.toString(),
            fromStatus: currentStatus,
            toStatus: status,
            revokedTokensCount,
          },
          requestId: reqMeta.requestId || null,
          ip: reqMeta.ip || null,
        },
        { session }
      );

      // Never changes Member.approvalStatus
      return {
        memberId: member._id.toString(),
        accountId: updatedUser._id.toString(),
        accountStatus: updatedUser.status,
        memberApprovalStatus: member.approvalStatus || MEMBER_APPROVAL_STATUSES.PENDING,
        revokedTokensCount,
      };
    });
  }

  async function updateMemberByAdmin({ actor, memberId, input, reqMeta = {} }) {
    assertObjectId(memberId);

    const { update, changedFields } = buildAdminUpdateOperations(input);
    const hasLocationPatch = input.location !== undefined;
    if (changedFields.length === 0 && !hasLocationPatch) {
      throw new AppError(
        "Provide at least one permitted member field to update",
        HTTP_STATUS.BAD_REQUEST,
        { code: "VALIDATION_ERROR" }
      );
    }

    try {
      return await runInTransaction(async (session) => {
        const existingQuery = MemberModel.findById(memberId);
        const existing =
          typeof existingQuery?.session === "function"
            ? await existingQuery.session(session)
            : await existingQuery;

        if (!existing) {
          throw new AppError("Member profile not found", HTTP_STATUS.NOT_FOUND, {
            code: "MEMBER_NOT_FOUND",
          });
        }

        const mergedUpdate = {
          ...(update.$set ? { $set: { ...update.$set } } : {}),
          ...(update.$unset ? { $unset: { ...update.$unset } } : {}),
        };
        const auditChangedFields = [...changedFields];

        if (hasLocationPatch) {
          const mergedLocation = mergeLocation(existing.location, input.location);
          const locationIssues = validateMergedLocation(mergedLocation, { requireCoarse: true });
          if (locationIssues.length > 0) {
            throw new AppError("Validation failed", HTTP_STATUS.BAD_REQUEST, {
              code: "VALIDATION_ERROR",
              details: locationIssues,
            });
          }
          mergedUpdate.$set = mergedUpdate.$set || {};
          if (!existing.location) {
            mergedUpdate.$set.location = {
              country: mergedLocation.country,
              state: mergedLocation.state,
              city: mergedLocation.city,
              area: mergedLocation.area,
            };
            auditChangedFields.push("location");
          } else {
            for (const key of LOCATION_COARSE_FIELDS) {
              if (input.location[key] !== undefined) {
                mergedUpdate.$set[`location.${key}`] = mergedLocation[key];
                auditChangedFields.push(`location.${key}`);
              }
            }
          }
        }

        const updated = await MemberModel.findOneAndUpdate(
          { _id: existing._id },
          mergedUpdate,
          { new: true, runValidators: true, session }
        );

        // Fail-closed: audit log uses the EXACT same transaction session
        await auditService.recordAuditLog(
          {
            actorUserId: actor.id,
            actorRole: actor.role,
            action: AUDIT_ACTIONS.MEMBER_UPDATED_BY_ADMIN,
            targetType: AUDIT_TARGET_TYPES.MEMBER,
            targetId: existing._id,
            reason: "",
            changedFields: auditChangedFields,
            metadata: {},
            requestId: reqMeta.requestId || null,
            ip: reqMeta.ip || null,
          },
          { session }
        );

        return {
          id: updated._id.toString(),
          memberCode: updated.memberCode || null,
          fullName: updated.fullName,
          gotra: updated.gotra,
          kshetra: updated.kshetra || null,
          location: formatCoarseLocation(updated.location),
          abmmId: updated.abmmId || null,
          profilePhoto: updated.profilePhoto || "",
          cardTheme: updated.cardTheme,
          business: {
            name: updated.business?.name || "",
            designation: updated.business?.designation || "",
            category: updated.business?.category || "",
            address: updated.business?.address || "",
            mapUrl: updated.business?.mapUrl || "",
            website: updated.business?.website || "",
            products: Array.isArray(updated.business?.products) ? updated.business.products : [],
          },
          visibility: {
            showMobile: Boolean(updated.visibility?.showMobile),
            showHomeAddress: false,
            showBusinessInfo: updated.visibility?.showBusinessInfo ?? true,
            showProfilePhoto: updated.visibility?.showProfilePhoto ?? true,
          },
          approvalStatus: updated.approvalStatus || MEMBER_APPROVAL_STATUSES.PENDING,
          updatedAt: updated.updatedAt || null,
        };
      });
    } catch (err) {
      if (err instanceof AppError) throw err;
      if (err?.code === 11000) {
        throw mapAdminDuplicateKey(err);
      }
      throw err;
    }
  }

  return {
    getDashboardStats,
    listMembers,
    getMemberById,
    reviewMemberApproval,
    updateMemberAccountStatus,
    updateMemberByAdmin,
  };
}
