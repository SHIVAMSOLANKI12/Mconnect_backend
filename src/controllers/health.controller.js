import { getDatabaseStatus } from "../config/db.js";
import { HTTP_STATUS } from "../constants/domain.js";

/**
 * GET /api/v1/health
 * Returns truthful service, MongoDB connection, and provider configuration status.
 * Never exposes SMTP credentials, host, user, or password.
 */
export function getHealthStatus(env) {
  return (_req, res) => {
    const rawDatabase = getDatabaseStatus();
    // F12: Never expose raw MongoDB error text on unauthenticated production health checks
    const database =
      env.isProduction && "error" in rawDatabase
        ? {
            configured: rawDatabase.configured,
            connected: rawDatabase.connected,
            status: rawDatabase.status,
          }
        : rawDatabase;

    res.status(HTTP_STATUS.OK).json({
      success: true,
      status: database.connected || !database.configured ? "ok" : "degraded",
      service: env.serviceName,
      version: "1.0.0",
      environment: env.nodeEnv,
      apiPrefix: env.apiPrefix,
      uptimeSeconds: Number(process.uptime().toFixed(2)),
      timestamp: new Date().toISOString(),
      database,
      providers: {
        smtpEmail: {
          configured: Boolean(env.smtp?.isConfigured),
        },
      },
    });
  };
}
