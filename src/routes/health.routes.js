import { Router } from "express";
import { getHealthStatus } from "../controllers/health.controller.js";

/**
 * @openapi
 * /api/v1/health:
 *   get:
 *     summary: Service and database health check
 *     description: Returns backend service metadata and truthful MongoDB Atlas connection status.
 *     tags:
 *       - System
 *     responses:
 *       200:
 *         description: Health report retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 status:
 *                   type: string
 *                   enum: [ok, degraded]
 *                   example: ok
 *                 service:
 *                   type: string
 *                   example: mconnect-backend
 *                 version:
 *                   type: string
 *                   example: 1.0.0
 *                 environment:
 *                   type: string
 *                   example: development
 *                 apiPrefix:
 *                   type: string
 *                   example: /api/v1
 *                 uptimeSeconds:
 *                   type: number
 *                   example: 12.34
 *                 timestamp:
 *                   type: string
 *                   format: date-time
 *                 database:
 *                   type: object
 *                   properties:
 *                     configured:
 *                       type: boolean
 *                       example: false
 *                     connected:
 *                       type: boolean
 *                       example: false
 *                     status:
 *                       type: string
 *                       enum: [not_configured, disconnected, connecting, connected, disconnecting]
 *                       example: not_configured
 */
export function createHealthRouter(env) {
  const router = Router();
  router.get("/health", getHealthStatus(env));
  return router;
}
