import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "test/**/*.test.ts"],
    environment: "node",
    restoreMocks: true,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // The two entry points only hand the real process to tested functions
      // (bootstrap() and runHealthcheck()).
      exclude: ["src/**/*.test.ts", "src/main.ts", "src/healthcheck-main.ts", "src/cli/main.ts"],
      reporter: ["text", "html", "lcov", "json-summary"],
      thresholds: {
        lines: 90,
        functions: 90,
        branches: 90,
        statements: 90,
        "src/domain/**": { 100: true },
      },
    },
  },
});
