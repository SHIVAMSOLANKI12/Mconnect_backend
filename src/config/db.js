import mongoose from "mongoose";
import { logger } from "./logger.js";

const READY_STATE_LABELS = Object.freeze({
  0: "disconnected",
  1: "connected",
  2: "connecting",
  3: "disconnecting",
});

let listenersRegistered = false;
let lastConfigured = false;
let lastErrorMessage = null;

function sanitizeErrorMessage(err) {
  const msg = err?.message || "Unknown MongoDB connection error";
  // Strip any accidental URI credentials before logging/returning metadata.
  return msg.replace(/mongodb(\+srv)?:\/\/[^@\s]+@/gi, "mongodb$1://[REDACTED]@");
}

function registerConnectionListeners() {
  if (listenersRegistered) return;
  listenersRegistered = true;

  mongoose.connection.on("connected", () => {
    lastErrorMessage = null;
    logger.info(
      { dbName: mongoose.connection.name, host: mongoose.connection.host },
      "MongoDB Atlas connection established"
    );
  });

  mongoose.connection.on("disconnected", () => {
    logger.warn("MongoDB connection lost / disconnected");
  });

  mongoose.connection.on("reconnected", () => {
    lastErrorMessage = null;
    logger.info("MongoDB connection re-established");
  });

  mongoose.connection.on("error", (err) => {
    lastErrorMessage = sanitizeErrorMessage(err);
    logger.error({ error: lastErrorMessage }, "MongoDB connection error");
  });
}

/**
 * Connects to MongoDB Atlas via Mongoose when MONGODB_URI is configured.
 * Never claims connectivity unless mongoose.connection.readyState === 1.
 *
 * @param {{ uri: string, dbName: string, connectTimeoutMs: number, isConfigured: boolean }} mongoConfig
 */
export async function connectDatabase(mongoConfig) {
  lastConfigured = Boolean(mongoConfig?.isConfigured && mongoConfig?.uri);

  if (!lastConfigured) {
    lastErrorMessage = null;
    logger.warn(
      "MONGODB_URI is not configured. Skipping database connection; /api/v1/health will report database.status='not_configured'."
    );
    return {
      configured: false,
      connected: false,
      status: "not_configured",
    };
  }

  registerConnectionListeners();

  try {
    mongoose.set("strictQuery", true);

    await mongoose.connect(mongoConfig.uri, {
      dbName: mongoConfig.dbName,
      serverSelectionTimeoutMS: mongoConfig.connectTimeoutMs,
      connectTimeoutMS: mongoConfig.connectTimeoutMs,
      autoIndex: process.env.NODE_ENV !== "production",
    });

    return getDatabaseStatus();
  } catch (err) {
    lastErrorMessage = sanitizeErrorMessage(err);
    logger.error(
      { error: lastErrorMessage, dbName: mongoConfig.dbName },
      "Failed to connect to MongoDB Atlas"
    );
    return {
      configured: true,
      connected: false,
      status: "disconnected",
      error: lastErrorMessage,
    };
  }
}

/**
 * Cleanly closes the Mongoose connection on shutdown.
 */
export async function disconnectDatabase() {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.connection.close();
    logger.info("MongoDB connection closed cleanly");
  }
}

/**
 * Reports truthful database connection state based on Mongoose readyState.
 */
export function getDatabaseStatus() {
  const readyState = mongoose.connection.readyState;

  if (!lastConfigured && readyState === 0) {
    return {
      configured: false,
      connected: false,
      status: "not_configured",
    };
  }

  return {
    configured: lastConfigured,
    connected: readyState === 1,
    status: READY_STATE_LABELS[readyState] || "unknown",
    ...(lastErrorMessage && readyState !== 1 ? { error: lastErrorMessage } : {}),
  };
}
