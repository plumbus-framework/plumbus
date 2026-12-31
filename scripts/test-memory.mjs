// Run Tier 2 GC / heap-soak regression suites (`**/*.memory.test.ts`) with --expose-gc and 1 worker.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTests, testArgs } from './test.mjs';

export function memoryTestRunOptions(args = [], environment = process.env) {
  const existingNodeOptions = environment.NODE_OPTIONS?.trim() ?? '';
  const hasExposeGc = /(?:^|\s)--expose-gc(?:\s|$)/.test(existingNodeOptions);
  const nodeOptions = hasExposeGc
    ? existingNodeOptions
    : existingNodeOptions
      ? `${existingNodeOptions} --expose-gc`
      : '--expose-gc';

  return {
    args: testArgs('test:memory', args, 1),
    env: {
      ...environment,
      PLUMBUS_MEMORY_TEST: '1',
      VITEST_MAX_WORKERS: '1',
      NODE_OPTIONS: nodeOptions,
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runTests(memoryTestRunOptions(process.argv.slice(2)));
}
