import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    setupFiles: ["./src/test/setup.ts"],
    clearMocks: true,
    restoreMocks: true,
    // Shared runners can expose more CPUs than the job can actually use.
    // Bound competing jsdom/geometry workers instead of sizing from the host.
    maxWorkers: process.env.CI ? 2 : undefined,
    // The App tests drive whole workflows and pass slowly on CI runners
    // (agreed with Ray, 2026-12-01).
    testTimeout: 20_000,
  },
});
