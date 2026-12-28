export const QR_SCAN_SOURCES = Object.freeze({
  MOBILE_APP: "mobile_app",
  WEB_FALLBACK: "web_fallback",
  UNKNOWN: "unknown",
});

export const QR_SCAN_SOURCE_LIST = Object.freeze(Object.values(QR_SCAN_SOURCES));

// 365 days in seconds (asynchronous MongoDB TTL deletion)
export const QR_SCAN_EVENT_TTL_SECONDS = 365 * 24 * 60 * 60; // 31_536_000

// Default rolling qualified-visit deduplication window (60 minutes)
export const DEFAULT_QR_SCAN_DEDUPE_WINDOW_SECONDS = 60 * 60; // 3_600

// Extra buffer after the rolling window before TTL may purge dedupe state
export const QR_SCAN_DEDUPE_EXPIRY_BUFFER_MS = 5 * 60 * 1000; // 300_000

// Default timezone for daily visitor identity rotation (IST)
export const DEFAULT_ANALYTICS_TIMEZONE = "Asia/Kolkata";

// Bounded fresh-transaction retries on dedupe-state unique-index conflicts
export const MAX_SCAN_TX_RETRIES = 4;

// Phase 5.2 Owner QR Analytics constants
export const ANALYTICS_PRESETS = Object.freeze({
  TODAY: "today",
  LAST_7_DAYS: "7d",
  LAST_30_DAYS: "30d",
});
export const ANALYTICS_PRESET_LIST = Object.freeze(Object.values(ANALYTICS_PRESETS));
export const ANALYTICS_RETENTION_DAYS = 365;
export const ANALYTICS_MAX_RANGE_DAYS = 90;
export const SCAN_HISTORY_MAX_PAGE = 100;
export const SCAN_HISTORY_DEFAULT_LIMIT = 20;
export const SCAN_HISTORY_MAX_LIMIT = 50;
