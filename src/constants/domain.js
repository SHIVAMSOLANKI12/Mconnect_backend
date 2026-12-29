/**
 * Domain reference constants derived directly from FRONTEND_DATA_MODELS.md
 * and Phase 2 Email OTP authentication requirements.
 */

export const INDORE_KSHETRAS = Object.freeze([
  "Annapurna",
  "Balaji",
  "Bijasan",
  "Dakshin",
  "Hiway",
  "Madhya",
  "Meghdoot",
  "Poorvi",
  "Sanyogeetaganj",
]);

export const BUSINESS_CATEGORIES = Object.freeze([
  "Textiles & Garments",
  "Jewellery & Gems",
  "Hardware & Building",
  "Electronics & IT",
  "Grocery & Dry Fruits",
  "Healthcare & Pharma",
  "Food, Sweets & Cafe",
  "Professional Services",
  "Automobile & Transport",
  "General Retail & Others",
]);

export const CARD_THEMES = Object.freeze([
  "royal-gold-navy",
  "heritage-maroon",
  "emerald-green",
  "onyx-titanium",
]);

export const USER_ROLES = Object.freeze({
  COMMUNITY_MEMBER: "community_member",
  BUSINESS_OWNER: "business_owner",
  DIRECTORY_ADMIN: "directory_admin",
});

export const USER_ROLE_LIST = Object.freeze(Object.values(USER_ROLES));

export const USER_STATUSES = Object.freeze({
  ACTIVE: "active",
  BLOCKED: "blocked",
});

export const USER_STATUS_LIST = Object.freeze(Object.values(USER_STATUSES));

export const MEMBER_APPROVAL_STATUSES = Object.freeze({
  PENDING: "pending",
  APPROVED: "approved",
  REJECTED: "rejected",
});

export const MEMBER_APPROVAL_STATUS_LIST = Object.freeze(Object.values(MEMBER_APPROVAL_STATUSES));

export const BUSINESS_APPROVAL_STATUSES = Object.freeze({
  PENDING: "pending",
  APPROVED: "approved",
  REJECTED: "rejected",
});

export const BUSINESS_APPROVAL_STATUS_LIST = Object.freeze(
  Object.values(BUSINESS_APPROVAL_STATUSES)
);

export const OTP_PURPOSES = Object.freeze({
  LOGIN: "login",
  REGISTRATION: "registration",
});

export const OTP_PURPOSE_LIST = Object.freeze(Object.values(OTP_PURPOSES));

export const OTP_PROVIDERS = Object.freeze({
  SMTP: "smtp",
});

export const OTP_SESSION_STATUSES = Object.freeze({
  RESERVING: "reserving",
  PENDING: "pending",
  APPROVED: "approved",
  EXPIRED: "expired",
  FAILED: "failed",
});

export const OTP_SESSION_STATUS_LIST = Object.freeze(Object.values(OTP_SESSION_STATUSES));

export const COLLECTIONS = Object.freeze({
  USERS: "users",
  MEMBERS: "members",
  COUNTERS: "counters",
  BUSINESSES: "businesses",
  SHOPS: "shops",
  OTP_SESSIONS: "otp_sessions",
  REFRESH_TOKENS: "refresh_tokens",
  SCAN_ALERTS: "scan_alerts",
  EMAIL_LOGS: "email_logs",
  ADMIN_SETTINGS: "admin_settings",
  AUDIT_LOGS: "audit_logs",
  QR_SCAN_EVENTS: "qr_scan_events",
  QR_SCAN_DEDUPE_STATE: "qr_scan_dedupe_state",
  NOTIFICATION_JOBS: "notification_jobs",
  NOTIFICATION_SCHEDULES: "notification_schedules",
  NOTIFICATION_QUOTA: "notification_quota",
});

export const HTTP_STATUS = Object.freeze({
  OK: 200,
  CREATED: 201,
  ACCEPTED: 202,
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  PAYLOAD_TOO_LARGE: 413,
  UNPROCESSABLE_ENTITY: 422,
  TOO_MANY_REQUESTS: 429,
  INTERNAL_SERVER_ERROR: 500,
  BAD_GATEWAY: 502,
  SERVICE_UNAVAILABLE: 503,
});
