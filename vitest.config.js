import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/tests/**/*.test.js"],
    globals: false,
    restoreMocks: true,
    clearMocks: true,
    testTimeout: 10000,
    env: {
      NODE_ENV: "test",
      LOG_LEVEL: "silent",
      SWAGGER_ENABLED: "true",
      CORS_ORIGINS: "http://localhost:3000",
      API_PREFIX: "/api/v1",
    },
  },
});
