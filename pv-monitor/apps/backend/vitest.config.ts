import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    fileParallelism: false,
    testTimeout: 20000,
    hookTimeout: 30000,
    coverage: { provider: "v8", include: ["src/**"], exclude: ["src/index.ts", "src/migrate-cli.ts"], reporter: ["text-summary", "html"] },
  },
});
