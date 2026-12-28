import dotenv from "dotenv";
import mongoose from "mongoose";
import { connectDatabase, disconnectDatabase } from "../config/db.js";
import { USER_ROLES, USER_STATUSES } from "../constants/domain.js";
import { User } from "../models/User.js";
import { maskEmail, tryNormalizeEmail } from "../utils/email.js";
import { tryNormalizeIndianMobile } from "../utils/phone.js";

dotenv.config();

/**
 * One-time protected CLI script to bootstrap the FIRST `directory_admin` account.
 *
 * Security guarantees:
 * - Never exposed as an HTTP API route.
 * - Never hardcodes any admin email, mobile number, or secret.
 * - Refuses to run if ANY `directory_admin` already exists.
 * - Refuses to overwrite or silently elevate an existing user with the same email or mobile.
 * - Admin must still verify their email via real Email OTP on first login.
 *
 * Usage (PowerShell):
 *   $env:ADMIN_BOOTSTRAP_EMAIL="admin@yourdomain.com"
 *   $env:ADMIN_BOOTSTRAP_SECRET="<min-24-char-secret>"
 *   # Optional unverified contact mobile: $env:ADMIN_BOOTSTRAP_MOBILE="+91XXXXXXXXXX"
 *   node src/scripts/bootstrap-admin.js
 */
async function run() {
  const mongoUri = (process.env.MONGODB_URI || "").trim();
  const dbName = (process.env.MONGODB_DB_NAME || "mconnect").trim();
  const rawEmail = (process.env.ADMIN_BOOTSTRAP_EMAIL || "").trim();
  const rawMobile = (process.env.ADMIN_BOOTSTRAP_MOBILE || "").trim();
  const bootstrapSecret = (process.env.ADMIN_BOOTSTRAP_SECRET || "").trim();

  const errors = [];

  if (!mongoUri) {
    errors.push("MONGODB_URI is required");
  }
  const normalizedEmail = tryNormalizeEmail(rawEmail);
  if (!normalizedEmail) {
    errors.push("ADMIN_BOOTSTRAP_EMAIL must be a valid email address");
  }
  let normalizedMobile;
  if (rawMobile) {
    normalizedMobile = tryNormalizeIndianMobile(rawMobile);
    if (!normalizedMobile) {
      errors.push("ADMIN_BOOTSTRAP_MOBILE must be a valid Indian mobile number if provided");
    }
  }
  if (!bootstrapSecret || bootstrapSecret.length < 24) {
    errors.push("ADMIN_BOOTSTRAP_SECRET is required (minimum 24 characters)");
  }

  if (errors.length > 0) {
    console.error(`[Bootstrap Error] Invalid configuration:\n - ${errors.join("\n - ")}`);
    process.exit(1);
  }

  const dbStatus = await connectDatabase({
    uri: mongoUri,
    dbName,
    connectTimeoutMs: 10000,
    isConfigured: true,
  });

  if (!dbStatus.connected || mongoose.connection.readyState !== 1) {
    console.error("[Bootstrap Error] Could not connect to MongoDB Atlas.");
    process.exit(1);
  }

  try {
    const existingAdmin = await User.findOne({ role: USER_ROLES.DIRECTORY_ADMIN });
    if (existingAdmin) {
      console.error(
        `[Bootstrap Aborted] A directory_admin account already exists (${maskEmail(existingAdmin.email)}). Bootstrap will not overwrite or add another admin.`
      );
      process.exitCode = 1;
      return;
    }

    const existingByEmail = await User.findOne({ email: normalizedEmail });
    if (existingByEmail) {
      console.error(
        `[Bootstrap Aborted] A user with email ${maskEmail(normalizedEmail)} already exists with role '${existingByEmail.role}'. Bootstrap will not silently elevate existing accounts.`
      );
      process.exitCode = 1;
      return;
    }

    if (normalizedMobile) {
      const existingByMobile = await User.findOne({ mobile: normalizedMobile });
      if (existingByMobile) {
        console.error(
          `[Bootstrap Aborted] A user with that mobile number already exists. Bootstrap will not silently elevate existing accounts.`
        );
        process.exitCode = 1;
        return;
      }
    }

    const admin = await User.create({
      email: normalizedEmail,
      ...(normalizedMobile ? { mobile: normalizedMobile } : {}),
      role: USER_ROLES.DIRECTORY_ADMIN,
      status: USER_STATUSES.ACTIVE,
      emailVerifiedAt: null,
      mobileVerifiedAt: null,
      lastLoginAt: null,
    });

    console.log(
      `[Bootstrap Success] Initial directory_admin created (id=${admin._id.toString()}, email=${maskEmail(admin.email)}). The admin must complete Email OTP login to verify this email.`
    );
  } finally {
    await disconnectDatabase();
  }
}

run().catch(async (err) => {
  console.error("[Bootstrap Error]", err?.message || "Unexpected error");
  await disconnectDatabase().catch(() => {});
  process.exit(1);
});
