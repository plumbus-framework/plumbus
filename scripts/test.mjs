// Bound both layers of test parallelism without changing build/dev commands.
import { spawnSync } from 'node:child_process';
import { constants } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function testArgs(task, args, concurrency) {
  const separator = args.indexOf('--');
  const turbo = separator < 0 ? args : args.slice(0, separator);
  const explicit = turbo.some((arg) => arg === '--concurrency' || arg.startsWith('--concurrency='));
  return ['run', task, ...(explicit ? [] : [`--concurrency=${concurrency}`]), ...args];
}

export function testRunOptions(args = [], environment = process.env) {
  const separator = args.indexOf('--');
  const vitestArgs = separator < 0 ? [] : args.slice(separator + 1);
  const hasWorkers = vitestArgs.some(
    (arg) => arg === '--maxWorkers' || arg.startsWith('--maxWorkers='),
  );
  return {
    args: testArgs('test', args, 2),
    env: {
      ...environment,
      VITEST_MAX_WORKERS: environment.VITEST_MAX_WORKERS ?? (hasWorkers ? undefined : '2'),
    },
  };
}

export function runTests(options) {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('../node_modules/turbo/bin/turbo', import.meta.url)), ...options.args],
    { cwd: fileURLToPath(new URL('..', import.meta.url)), env: options.env, stdio: 'inherit' },
  );
  if (result.error) console.error(`Unable to start ${options.args[1]}: ${result.error.message}`);
  process.exitCode =
    result.status ?? (result.signal ? 128 + (constants.signals[result.signal] ?? 1) : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runTests(testRunOptions(process.argv.slice(2)));
}
