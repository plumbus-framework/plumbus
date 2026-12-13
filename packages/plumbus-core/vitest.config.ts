import { configDefaults, defineConfig } from "vitest/config";

const isMemoryRun = process.env.PLUMBUS_MEMORY_TEST === "1";

export default defineConfig({
  test: {
    include: isMemoryRun ? ["src/**/*.memory.test.ts"] : ["src/**/*.test.ts"],
    exclude: isMemoryRun
      ? configDefaults.exclude
      : [...configDefaults.exclude, "src/**/*.memory.test.ts"],
    pool: isMemoryRun ? "forks" : "threads",
    maxWorkers: isMemoryRun ? 1 : process.env.VITEST_MAX_WORKERS ? undefined : 2,
  },
});
