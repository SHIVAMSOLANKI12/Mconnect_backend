/**
 * Constants isolated to the Admin module (Phase 3.4).
 */

export const AUDIT_ACTIONS = Object.freeze({
  MEMBER_APPROVED: "MEMBER_APPROVED",
  MEMBER_REJECTED: "MEMBER_REJECTED",
  USER_BLOCKED: "USER_BLOCKED",
  USER_UNBLOCKED: "USER_UNBLOCKED",
  MEMBER_UPDATED_BY_ADMIN: "MEMBER_UPDATED_BY_ADMIN",
  BUSINESS_APPROVED: "BUSINESS_APPROVED",
  BUSINESS_REJECTED: "BUSINESS_REJECTED",
  BUSINESS_ARCHIVED: "BUSINESS_ARCHIVED",
  BUSINESS_RESTORED: "BUSINESS_RESTORED",
  BUSINESS_UPDATED_BY_ADMIN: "BUSINESS_UPDATED_BY_ADMIN",
  BUSINESS_QR_REVOKED: "BUSINESS_QR_REVOKED",
});

export const AUDIT_ACTION_LIST = Object.freeze(Object.values(AUDIT_ACTIONS));

export const BUSINESS_AUDIT_ACTION_LIST = Object.freeze([
  AUDIT_ACTIONS.BUSINESS_APPROVED,
  AUDIT_ACTIONS.BUSINESS_REJECTED,
  AUDIT_ACTIONS.BUSINESS_ARCHIVED,
  AUDIT_ACTIONS.BUSINESS_RESTORED,
  AUDIT_ACTIONS.BUSINESS_UPDATED_BY_ADMIN,
  AUDIT_ACTIONS.BUSINESS_QR_REVOKED,
]);

export const AUDIT_TARGET_TYPES = Object.freeze({
  MEMBER: "member",
  USER: "user",
  BUSINESS: "business",
});

export const AUDIT_TARGET_TYPE_LIST = Object.freeze(Object.values(AUDIT_TARGET_TYPES));

/**
 * Allowed directory moderation state transitions performed by an Admin.
 * (Owners use `POST /api/v1/members/profile/resubmit` for `rejected -> pending`.)
 */
export const ADMIN_APPROVAL_TRANSITIONS = Object.freeze({
  pending: Object.freeze(["approved", "rejected"]),
  approved: Object.freeze(["rejected"]),
  rejected: Object.freeze(["approved"]),
});

/**
 * Allowed Business moderation state transitions performed by an Admin.
 * (Owners use `POST /api/v1/businesses/mine/:id/resubmit` for `rejected -> pending`.)
 */
export const ADMIN_BUSINESS_APPROVAL_TRANSITIONS = Object.freeze({
  pending: Object.freeze(["approved", "rejected"]),
  approved: Object.freeze(["rejected"]),
  rejected: Object.freeze(["approved"]),
});

export const ADMIN_BUSINESS_ACCOUNT_STATUSES = Object.freeze({
  ACTIVE: "active",
  ARCHIVED: "archived",
});

export const ADMIN_BUSINESS_ACCOUNT_STATUS_LIST = Object.freeze(
  Object.values(ADMIN_BUSINESS_ACCOUNT_STATUSES)
);

export const ADMIN_MEMBER_SORT_FIELDS = Object.freeze([
  "fullName",
  "kshetra",
  "gotra",
  "approvalStatus",
  "createdAt",
  "updatedAt",
]);

export const ADMIN_BUSINESS_SORT_FIELDS = Object.freeze([
  "name",
  "category",
  "kshetra",
  "approvalStatus",
  "isActive",
  "createdAt",
  "updatedAt",
]);

export const ADMIN_MEMBER_SORT_ORDERS = Object.freeze(["asc", "desc"]);

/**
 * Roles counted under `blockedAccounts` dashboard statistic.
 * Explicitly excludes `directory_admin`.
 */
export const NON_ADMIN_ROLES = Object.freeze(["community_member", "business_owner"]);
