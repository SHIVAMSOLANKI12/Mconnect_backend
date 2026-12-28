const UNIT_TO_MS = Object.freeze({
  s: 1000,
  m: 60 * 1000,
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
});

/**
 * Parses duration strings such as "15m", "30d", "1h", "900s" into milliseconds.
 *
 * @param {string} value
 * @returns {number | null}
 */
export function parseDurationToMs(value) {
  if (typeof value !== "string") return null;
  const match = value.trim().match(/^(\d+)([smhd])$/i);
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  if (!Number.isSafeInteger(amount) || amount <= 0) return null;
  return amount * UNIT_TO_MS[unit];
}
