import crypto from "node:crypto";

export const DEFAULT_OTP_LENGTH = 6;

/**
 * Generates a cryptographically secure numeric OTP using Node.js CSPRNG (`crypto.randomInt`).
 * Uniformly distributed with zero modulo bias.
 *
 * @param {number} [length=6]
 * @returns {string}
 */
export function generateNumericOtp(length = DEFAULT_OTP_LENGTH) {
  if (!Number.isInteger(length) || length < 4 || length > 8) {
    throw new Error("OTP length must be an integer between 4 and 8");
  }
  const max = 10 ** length;
  return crypto.randomInt(0, max).toString().padStart(length, "0");
}

/**
 * Computes an HMAC-SHA256 hash of the OTP bound to both email and purpose.
 * Never store or log the plaintext OTP.
 *
 * @param {{ email: string, purpose: string, code: string, secret: string }} params
 * @returns {string} 64-character hex digest
 */
export function hashOtp({ email, purpose, code, secret }) {
  if (!secret || typeof secret !== "string") {
    throw new Error("OTP hashing secret is required");
  }
  return crypto
    .createHmac("sha256", secret)
    .update(`${email}:${purpose}:${code}`)
    .digest("hex");
}

/**
 * Verifies a candidate OTP code against its stored hash using constant-time comparison.
 *
 * @param {{ email: string, purpose: string, code: string, expectedHash: string, secret: string }} params
 * @returns {boolean}
 */
export function verifyOtpHash({ email, purpose, code, expectedHash, secret }) {
  if (
    typeof code !== "string" ||
    typeof expectedHash !== "string" ||
    !/^[a-f0-9]{64}$/i.test(expectedHash)
  ) {
    return false;
  }

  const candidateHash = hashOtp({ email, purpose, code, secret });
  const a = Buffer.from(candidateHash, "hex");
  const b = Buffer.from(expectedHash, "hex");

  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Builds plain-text and HTML email content for MConnect Email OTP verification.
 * Intentionally lightweight (no tracking pixels or external assets).
 *
 * @param {{ code: string, purpose: "login" | "registration", expiresInSeconds: number }} params
 */
export function buildOtpEmailContent({ code, purpose, expiresInSeconds }) {
  const expiresInMinutes = Math.max(1, Math.round(expiresInSeconds / 60));
  const actionLabel = purpose === "registration" ? "complete your registration" : "sign in";
  const subject = `MConnect Verification Code: ${code}`;

  const text = [
    "Jai Mahesh,",
    "",
    `Use the following 6-digit verification code to ${actionLabel} on MConnect:`,
    "",
    `    ${code}`,
    "",
    `This code expires in ${expiresInMinutes} minute(s).`,
    "Do not share this code with anyone. MConnect team will never ask for your OTP.",
    "",
    "If you did not request this code, you can safely ignore this email.",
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
        <p style="margin:0 0 18px;font-size:14px;line-height:1.5;">
          Use the following 6-digit verification code to <strong>${actionLabel}</strong> on MConnect:
        </p>
        <div style="background:#f8fafc;border:1px dashed #cbd5e1;border-radius:8px;padding:16px;text-align:center;margin:0 0 18px;">
          <span style="font-size:28px;font-weight:700;letter-spacing:8px;color:#0b1536;">${code}</span>
        </div>
        <p style="margin:0 0 10px;font-size:13px;color:#475569;">
          This code expires in <strong>${expiresInMinutes} minute(s)</strong>.
        </p>
        <p style="margin:0 0 10px;font-size:13px;color:#475569;">
          Do not share this code with anyone. If you did not request this email, you can safely ignore it.
        </p>
      </div>
    </div>
  </body>
</html>`.trim();

  return { subject, text, html };
}
