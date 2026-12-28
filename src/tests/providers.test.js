import { describe, expect, it, vi } from "vitest";
import { createEmailService } from "../services/email.service.js";
import { createTwilioService } from "../services/twilio.service.js";

describe("email.service (Nodemailer Gmail SMTP)", () => {
  const configuredSmtp = {
    host: "smtp.gmail.com",
    port: 587,
    secure: false,
    user: "sender@gmail.com",
    pass: "abcd efgh ijkl mnop",
    fromEmail: "sender@gmail.com",
    isConfigured: true,
  };

  it("throws 503 EMAIL_PROVIDER_NOT_CONFIGURED when SMTP credentials are missing", async () => {
    const service = createEmailService({ isConfigured: false });
    await expect(
      service.sendEmail({ to: "user@example.com", subject: "Hi", text: "Hello" })
    ).rejects.toMatchObject({
      statusCode: 503,
      code: "EMAIL_PROVIDER_NOT_CONFIGURED",
    });
  });

  it("throws 400 INVALID_EMAIL_PAYLOAD when required fields are missing", async () => {
    const service = createEmailService(configuredSmtp, () => ({ sendMail: vi.fn() }));
    await expect(
      service.sendEmail({ to: "user@example.com", subject: "Missing body" })
    ).rejects.toMatchObject({
      statusCode: 400,
      code: "INVALID_EMAIL_PAYLOAD",
    });
  });

  it("configures STARTTLS (secure=false, requireTLS=true) on port 587 and returns messageId", async () => {
    const sendMail = vi.fn().mockResolvedValue({ messageId: "<smtp-msg-01@gmail.com>" });
    const transportFactory = vi.fn(() => ({ sendMail, verify: vi.fn().mockResolvedValue(true) }));

    const service = createEmailService(configuredSmtp, transportFactory);
    const result = await service.sendEmail({
      to: "member@example.com",
      subject: "MConnect Verification Code",
      text: "Code: 123456",
      html: "<p>Code: 123456</p>",
    });

    expect(transportFactory).toHaveBeenCalledTimes(1);
    expect(transportFactory).toHaveBeenCalledWith(
      expect.objectContaining({
        host: "smtp.gmail.com",
        port: 587,
        secure: false,
        requireTLS: true,
        auth: {
          user: "sender@gmail.com",
          pass: "abcd efgh ijkl mnop",
        },
      })
    );
    expect(sendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        from: "sender@gmail.com",
        to: "member@example.com",
        subject: "MConnect Verification Code",
      })
    );
    expect(result).toEqual({ sent: true, messageId: "<smtp-msg-01@gmail.com>" });
  });

  it("maps SMTP auth failure (EAUTH/535) safely without leaking password", async () => {
    const service = createEmailService(configuredSmtp, () => ({
      sendMail: vi.fn().mockRejectedValue(
        Object.assign(new Error("Invalid login abcd efgh ijkl mnop"), {
          code: "EAUTH",
          responseCode: 535,
        })
      ),
    }));

    try {
      await service.sendEmail({
        to: "member@example.com",
        subject: "OTP",
        text: "Hello",
      });
      throw new Error("Should have thrown");
    } catch (err) {
      expect(err.statusCode).toBe(502);
      expect(err.code).toBe("EMAIL_PROVIDER_ERROR");
      expect(err.message).not.toContain("abcd efgh ijkl mnop");
    }
  });

  it("maps SMTP timeout (ETIMEDOUT) and generic errors safely", async () => {
    const timeoutService = createEmailService(configuredSmtp, () => ({
      sendMail: vi.fn().mockRejectedValue(
        Object.assign(new Error("Connection timeout"), { code: "ETIMEDOUT" })
      ),
    }));
    await expect(
      timeoutService.sendEmail({ to: "a@example.com", subject: "Hi", text: "Hello" })
    ).rejects.toMatchObject({ statusCode: 503, code: "EMAIL_PROVIDER_TIMEOUT" });

    const genericService = createEmailService(configuredSmtp, () => ({
      sendMail: vi.fn().mockRejectedValue(new Error("Unexpected SMTP failure")),
    }));
    await expect(
      genericService.sendEmail({ to: "a@example.com", subject: "Hi", text: "Hello" })
    ).rejects.toMatchObject({ statusCode: 503, code: "EMAIL_PROVIDER_ERROR" });
  });

  it("supports verifyConnection handshake check", async () => {
    const verify = vi.fn().mockResolvedValue(true);
    const service = createEmailService(configuredSmtp, () => ({ sendMail: vi.fn(), verify }));

    await expect(service.verifyConnection()).resolves.toEqual({ ok: true });
    expect(verify).toHaveBeenCalledTimes(1);
  });
});

describe("twilio.service (legacy unused wrapper)", () => {
  it("throws 503 OTP_PROVIDER_NOT_CONFIGURED when unconfigured", async () => {
    const service = createTwilioService({ isConfigured: false });
    await expect(service.sendVerificationOtp("+919826099881")).rejects.toMatchObject({
      statusCode: 503,
      code: "OTP_PROVIDER_NOT_CONFIGURED",
    });
  });
});
