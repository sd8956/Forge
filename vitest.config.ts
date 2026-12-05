import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // Tests never update the checkout they run from; the self-update tests use a scratch repository.
    env: { FORGE_SELF_UPDATE_MS: "0" },
    projects: [
      {
        extends: true,
        test: { name: "backend", environment: "node", include: ["packages/backend/src/**/*.test.ts", "packages/backend/test/**/*.test.ts", "packages/shared/src/**/*.test.ts"] },
      },
      {
        extends: true,
        plugins: [react()],
        test: { name: "web", environment: "jsdom", include: ["packages/web/src/**/*.test.tsx", "packages/web/src/**/*.test.ts"] },
      },
    ],
  },
});
