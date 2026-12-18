import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "test/**/*.test.ts"],
    environment: "node",
    restoreMocks: true,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // main.ts only wires bootstrap() to the real process; bootstrap() itself is tested.
      exclude: ["src/**/*.test.ts", "src/main.ts"],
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
