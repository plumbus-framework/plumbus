import { configDefaults, defineConfig } from 'vitest/config';
import { testSuite } from '../../scripts/vitest-suites.js';

export default defineConfig({
  test: { environment: 'node', ...testSuite(configDefaults.exclude) },
});
