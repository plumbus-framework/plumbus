import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
const { testRunOptions } = await import(
  new URL('../../../../scripts/test.mjs', import.meta.url).href
);

const { memoryTestRunOptions } = await import(
  new URL('../../../../scripts/test-memory.mjs', import.meta.url).href
);

describe('bounded framework test runner', () => {
  it('defaults to two package tasks and two workers, preserving other environment settings', () => {
    const options = testRunOptions(['--filter=@plumbus/ai-decision-laya'], {
      NODE_OPTIONS: '--max-old-space-size=512',
    });
    expect(options.args).toEqual([
      'run',
      'test',
      '--concurrency=2',
      '--filter=@plumbus/ai-decision-laya',
    ]);
    expect(options.env).toMatchObject({
      VITEST_MAX_WORKERS: '2',
      NODE_OPTIONS: '--max-old-space-size=512',
    });
  });
  it.each([
    ['--concurrency=1'],
    ['--concurrency', '1'],
  ])('accepts explicit package concurrency without duplicate flags: %j', (...args) => {
    expect(testRunOptions(args, {}).args).toEqual(['run', 'test', ...args]);
  });
  it('preserves explicit worker controls from the environment and forwarded CLI arguments', () => {
    expect(testRunOptions([], { VITEST_MAX_WORKERS: '1' }).env).toMatchObject({
      VITEST_MAX_WORKERS: '1',
    });
    const args = ['--filter=@plumbus/ai-decision-laya', '--', '--maxWorkers=1'];
    const options = testRunOptions(args, {});
    expect(options.args.slice(-args.length)).toEqual(args);
    expect(options.env.VITEST_MAX_WORKERS).toBeUndefined();
    expect(testRunOptions(['--', '--maxWorkers', '1'], {}).env.VITEST_MAX_WORKERS).toBeUndefined();
  });
  it('separates memory runs from forwarded Vitest options and enables GC only once', () => {
    const args = ['--', '--concurrency=3'];
    const options = memoryTestRunOptions(args, { NODE_OPTIONS: '--trace-warnings' });
    expect(options.args).toEqual(['run', 'test:memory', '--concurrency=1', ...args]);
    expect(options.env).toMatchObject({
      PLUMBUS_MEMORY_TEST: '1',
      VITEST_MAX_WORKERS: '1',
      NODE_OPTIONS: '--trace-warnings --expose-gc',
    });
    const rerun = memoryTestRunOptions(['--concurrency=2'], options.env);
    expect(rerun.env.NODE_OPTIONS).toBe(options.env.NODE_OPTIONS);
    expect(rerun.args).toEqual(['run', 'test:memory', '--concurrency=2']);
  });
  it('runs Turbo with filtering and a concurrency override without running any tests', () => {
    const runner = fileURLToPath(new URL('../../../../scripts/test.mjs', import.meta.url));
    const output = execFileSync(
      process.execPath,
      [runner, '--filter=@plumbus/ai-decision-laya', '--concurrency=1', '--dry=json'],
      { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const plan = JSON.parse(output);
    expect(
      plan.tasks.some(
        (task: { taskId: string }) => task.taskId === '@plumbus/ai-decision-laya#test',
      ),
    ).toBe(true);
  }, 20000);
});
