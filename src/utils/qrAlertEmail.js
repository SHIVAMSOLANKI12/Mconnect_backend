/**
 * Branded MConnect QR Visit Alert & Daily Digest email builder (Phase 5.3).
 *
 * Security guarantees:
 * - Escapes ALL dynamic values in HTML to prevent XSS / broken markup.
 * - Strips CR/LF and control characters from email subjects to prevent header injection.
 * - Never includes visitor identity, email, mobile, IP, anonymous ID, hashes,
 *   raw QR tokens, full QR payload URLs, tracking pixels, or external assets.
 * - Never invents unconfigured analytics URLs or public website links.
 */

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function sanitizeHeaderText(value, maxLen = 140) {
  return String(value ?? "")
    .replace(/[\r\n\u0000-\u001F\u007F]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function formatIstDateTime(date) {
  return (
    new Intl.DateTimeFormat("en-IN", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    }).format(date) + " IST"
  );
}

/**
 * Builds plain-text and HTML email content for QR visit alert or daily digest.
 *
 * @param {{
 *   type: "qr_scan_alert" | "qr_daily_digest",
 *   businessName: string,
 *   visitCount: number,
 *   windowStart: Date,
 *   windowEnd: Date,
 *   coveredDate?: string | null,
 * }} params
 */
export function buildQrAlertEmailContent({
  type,
  businessName,
  visitCount,
  windowStart,
  windowEnd,
  coveredDate = null,
}) {
  const safeBizName = sanitizeHeaderText(businessName || "Your Business", 120);
  const count = Math.max(0, Number(visitCount) || 0);
  const visitLabel = count === 1 ? "qualified QR visit" : "qualified QR visits";
  const isDigest = type === "qr_daily_digest";

  const notificationTypeLabel = isDigest ? "Daily QR Visit Digest" : "QR Visit Alert";
  const subject = sanitizeHeaderText(
    isDigest
      ? `MConnect Daily Digest: ${count} ${visitLabel} for ${safeBizName}`
      : `MConnect Alert: ${count} new ${visitLabel} for ${safeBizName}`
  );

  const windowLabel =
    isDigest && coveredDate
      ? `${coveredDate} (00:00–23:59 IST)`
      : `${formatIstDateTime(windowStart)} to ${formatIstDateTime(windowEnd)}`;

  const escapedBizName = escapeHtml(safeBizName);
  const escapedTypeLabel = escapeHtml(notificationTypeLabel);
  const escapedWindowLabel = escapeHtml(windowLabel);

  const text = [
    "Jai Mahesh,",
    "",
    `${notificationTypeLabel} for ${safeBizName}`,
    "",
    `Your business received ${count} ${visitLabel} during:`,
    `  ${windowLabel}`,
    "",
    "Open the MConnect app and go to your Business Analytics screen to review daily trends and visit sources.",
    "You can update alert frequency, cooldown, or turn off these emails anytime under Business Notification Preferences in the MConnect app.",
    "",
    "Note: Qualified QR visits reflect verified visits to your active business QR link and do not disclose visitor identity.",
    "",
    "— MConnect (ABMM Digital Card & Community Vyapar)",
  ].join("\n");

  const html = `
<!DOCTYPE html>
<html lang="en">
  <body style="margin:0;padding:24px;background:#f4f6fa;font-family:Arial,Helvetica,sans-serif;color:#0b1536;">
    <div style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:10px;border:1px solid #e2e8f0;overflow:hidden;">
      <div style="background:#0b1536;padding:18px 24px;color:#ffffff;">
        <div style="font-size:18px;font-weight:700;letter-spacing:0.3px;">MConnect</div>
        <div style="font-size:12px;color:#f5b800;margin-top:2px;">ABMM Digital Card &amp; Community Vyapar</div>
      </div>
      <div style="padding:24px;">
        <p style="margin:0 0 12px;font-size:14px;">Jai Mahesh,</p>
        <p style="margin:0 0 8px;font-size:12px;font-weight:700;color:#475569;text-transform:uppercase;letter-spacing:0.5px;">
          ${escapedTypeLabel}
        </p>
        <p style="margin:0 0 16px;font-size:14px;line-height:1.5;">
          Your business <strong>${escapedBizName}</strong> received <strong>${count}</strong> ${escapeHtml(visitLabel)}.
        </p>
        <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:14px 16px;margin:0 0 18px;">
          <div style="font-size:22px;font-weight:700;color:#0b1536;margin-bottom:4px;">${count} ${escapeHtml(visitLabel)}</div>
          <div style="font-size:12px;color:#475569;">Period: ${escapedWindowLabel}</div>
        </div>
        <p style="margin:0 0 10px;font-size:13px;line-height:1.5;color:#334155;">
          Open the <strong>MConnect app</strong> to view your full Business Analytics and manage your notification preferences (cooldown, daily digest, or turn alerts off).
        </p>
        <p style="margin:18px 0 0;font-size:11px;line-height:1.4;color:#64748b;border-top:1px solid #e2e8f0;padding-top:12px;">
          For privacy, these emails never include visitor identity, contact details, or QR tokens. Qualified QR visits reflect verified visits to your active QR link.
        </p>
      </div>
    </div>
  </body>
</html>`.trim();

  return { subject, text, html };
}
