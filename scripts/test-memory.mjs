// Run Tier 2 GC / heap-soak regression suites (`**/*.memory.test.ts`) with --expose-gc and 1 worker.
import { spawnSync } from 'node:child_process';
import { constants } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function memoryTestRunOptions(args = [], environment = process.env) {
  const existingNodeOptions = environment.NODE_OPTIONS?.trim() ?? '';
  const hasExposeGc = /(?:^|\s)--expose-gc(?:\s|$)/.test(existingNodeOptions);
  const nodeOptions = hasExposeGc
    ? existingNodeOptions
    : existingNodeOptions
      ? `${existingNodeOptions} --expose-gc`
      : '--expose-gc';

  const separator = args.indexOf('--');
  const turboArgs = separator < 0 ? args : args.slice(0, separator);
  const explicitConcurrency = turboArgs.some(
    (arg) => arg === '--concurrency' || arg.startsWith('--concurrency='),
  );

  return {
    args: ['run', 'test:memory', ...(explicitConcurrency ? [] : ['--concurrency=1']), ...args],
    env: {
      ...environment,
      PLUMBUS_MEMORY_TEST: '1',
      VITEST_MAX_WORKERS: '1',
      NODE_OPTIONS: nodeOptions,
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const options = memoryTestRunOptions(process.argv.slice(2));
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('../node_modules/turbo/bin/turbo', import.meta.url)), ...options.args],
    { cwd: fileURLToPath(new URL('..', import.meta.url)), env: options.env, stdio: 'inherit' },
  );
  if (result.error) console.error(`Unable to start memory tests: ${result.error.message}`);
  process.exitCode =
    result.status ?? (result.signal ? 128 + (constants.signals[result.signal] ?? 1) : 1);
}
