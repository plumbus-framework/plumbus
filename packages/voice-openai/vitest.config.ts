import { configDefaults, defineConfig } from 'vitest/config';

const isMemoryRun = process.env.PLUMBUS_MEMORY_TEST === '1';

export default defineConfig({
  test: {
    environment: 'node',
    include: isMemoryRun ? ['src/**/*.memory.test.ts'] : ['src/**/*.test.ts'],
    exclude: isMemoryRun
      ? configDefaults.exclude
      : [...configDefaults.exclude, 'src/**/*.memory.test.ts'],
    ...(isMemoryRun ? { pool: 'forks', maxWorkers: 1 } : {}),
  },
});
