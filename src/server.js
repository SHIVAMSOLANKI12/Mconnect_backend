import http from "node:http";
import { createApp } from "./app.js";
import { connectDatabase, disconnectDatabase } from "./config/db.js";
import { getEnv } from "./config/env.js";
import { logger } from "./config/logger.js";
import { createNotificationWorker } from "./jobs/notificationWorker.js";

let server = null;
let notificationWorker = null;
let isShuttingDown = false;

async function gracefulShutdown(signal, exitCode = 0) {
  if (isShuttingDown) return;
  isShuttingDown = true;

  logger.info({ signal }, "Received shutdown signal; closing resources gracefully");

  try {
    if (notificationWorker) {
      await notificationWorker.stop();
    }

    if (server) {
      await new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      logger.info("HTTP server closed");
    }

    await disconnectDatabase();
  } catch (err) {
    logger.error({ err }, "Error during graceful shutdown");
    process.exit(1);
  }

  process.exit(exitCode);
}

async function bootstrap() {
  let env;
  try {
    env = getEnv();
  } catch (err) {
    // Print safe validation summary before exiting non-zero
    console.error(`[Startup Error] ${err.message}`);
    process.exit(1);
  }

  // Attempt MongoDB Atlas connection if MONGODB_URI is configured
  const dbStatus = await connectDatabase(env.mongo);
  if (env.isProduction && !dbStatus.connected) {
    logger.fatal(
      { dbStatus },
      "Refusing to start in production without a live MongoDB connection"
    );
    process.exit(1);
  }

  // Truthfully warn when optional dev providers are not configured
  if (!env.jwt.isConfigured) {
    logger.warn("JWT_ACCESS_SECRET / JWT_REFRESH_SECRET not configured. Auth token signing is unavailable.");
  }
  if (!env.smtp.isConfigured) {
    logger.warn("SMTP credentials not configured. Email OTP and transactional email delivery are unavailable.");
  }

  const app = createApp(env);
  server = http.createServer(app);
  // F13: Explicit HTTP server timeout hardening (headersTimeout > keepAliveTimeout)
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.requestTimeout = 30000;

  if (env.notifications?.enabled && dbStatus.connected && env.smtp.isConfigured) {
    notificationWorker = createNotificationWorker({
      notificationService: app.locals.services.notificationService,
      emailService: app.locals.services.emailService,
      config: env.notifications,
    });
    notificationWorker.start();
  }

  server.listen(env.port, () => {
    logger.info(
      {
        port: env.port,
        apiPrefix: env.apiPrefix,
        healthUrl: `http://localhost:${env.port}${env.apiPrefix}/health`,
        swaggerUrl: env.swagger.enabled
          ? `http://localhost:${env.port}${env.swagger.path}`
          : "disabled",
        databaseStatus: dbStatus.status,
        smtpConfigured: env.smtp.isConfigured,
      },
      `MConnect backend started in ${env.nodeEnv} mode`
    );
  });

  process.on("SIGINT", () => gracefulShutdown("SIGINT"));
  process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));

  process.on("unhandledRejection", (reason) => {
    logger.fatal({ reason }, "Unhandled Promise Rejection");
    gracefulShutdown("unhandledRejection", 1);
  });

  process.on("uncaughtException", (err) => {
    logger.fatal({ err }, "Uncaught Exception");
    gracefulShutdown("uncaughtException", 1);
  });
}

bootstrap();
