import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadAppConfig, loadConfig } from '../../config/index.js';
import { startDevServer } from '../commands/dev.js';
import { startProductionServer } from '../commands/start.js';
import { startWorkerProcess } from '../commands/worker.js';
import { registerProcessLifecycle } from '../process-lifecycle.js';

const { onProcessError, stop } = vi.hoisted(() => ({
  onProcessError: vi.fn(),
  stop: vi.fn(),
}));

vi.mock('../../config/app-config.js', () => ({ loadAppConfig: vi.fn() }));
vi.mock('../discover.js', () => ({
  discoverResources: async () => ({
    capabilities: [],
    entities: [],
    events: [{ name: 'test.event' }],
    flows: [],
    prompts: [],
  }),
}));
vi.mock('../../runtime/load-extensions.js', () => ({
  loadServerExtensions: async () => ({ onProcessError }),
}));
vi.mock('../../runtime/start-worker-pool.js', () => ({
  startWorkerPool: async () => ({ stop }),
}));
vi.mock('../../server/bootstrap.js', () => ({
  createServer: () => ({ start: async () => 'http://localhost', stop: async () => {} }),
}));
vi.mock('../../runtime/worker-health.js', () => ({
  createWorkerHealthServer: () => ({ start: async () => 'http://localhost', stop: async () => {} }),
}));

function listener(event: string) {
  const handler = vi.mocked(process.on).mock.calls.find(([name]) => name === event)?.[1];
  expect(handler).toBeTypeOf('function');
  return handler as (...args: unknown[]) => void;
}

beforeEach(() => {
  vi.stubEnv('PLUMBUS_RUNTIME_ROLE', undefined);
  vi.useFakeTimers();
  vi.spyOn(process, 'on').mockReturnValue(process);
  vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  onProcessError.mockReset();
  stop.mockReset();
  const config = loadConfig({ env: { QUEUE_BACKEND: 'memory' } });
  config.queue.shutdownTimeoutMs = 20_000;
  vi.mocked(loadAppConfig).mockResolvedValue(config);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe.each([
  ['dev', startDevServer],
  ['start', startProductionServer],
  ['worker', startWorkerProcess],
] as const)('plumbus %s process handlers', (_, launch) => {
  it.each([
    'uncaughtException',
    'unhandledRejection',
  ])('isolates sync and async %s hook failures', async (event) => {
    onProcessError
      .mockImplementationOnce(() => {
        throw new Error('sync failure');
      })
      .mockRejectedValueOnce(new Error('async failure'));
    const { shutdown } = await launch({ db: {} as never });
    const handle = listener(event);
    const cause = new Error('original');
    expect(() => handle(cause)).not.toThrow();
    expect(() => handle(cause)).not.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    expect(onProcessError).toHaveBeenCalledWith({
      source: event,
      message: cause.message,
      stack: cause.stack,
    });
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('failed: sync failure'));
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('failed: async failure'));
    await shutdown();
  });

  it('allows configured drain, unwind and queue close before clearing the watchdog', async () => {
    // Four 20 s windows plus grace exceeds the default deadline, so this also checks config wiring.
    stop.mockImplementation(() => new Promise<void>((resolve) => setTimeout(resolve, 81_000)));
    const { shutdown } = await launch({ db: {} as never });
    const done = shutdown();
    await vi.advanceTimersByTimeAsync(81_000);
    await done;
    await vi.runAllTimersAsync();
    expect(stop).toHaveBeenCalledOnce();
    expect(process.exit).not.toHaveBeenCalled();
  });

  it('escalates a second signal immediately', async () => {
    stop.mockImplementation(() => new Promise(() => {}));
    await launch({ db: {} as never });
    listener('SIGTERM')();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(process.exit).not.toHaveBeenCalled();
    listener('SIGINT')();
    expect(process.exit).toHaveBeenCalledWith(130);
    expect(stop).toHaveBeenCalledOnce();
  });
});

it.each([
  { worker: undefined, deadlineMs: 10_000 },
  { worker: { durable: true }, deadlineMs: 51_000 },
  { worker: { durable: false }, deadlineMs: 61_000 },
  { worker: { durable: true, shutdownTimeoutMs: 20_000 }, deadlineMs: 91_000 },
  { worker: { durable: false, shutdownTimeoutMs: 20_000 }, deadlineMs: 111_000 },
  { worker: { durable: true, shutdownTimeoutMs: 600_000_000 }, deadlineMs: 2_147_483_647 },
])('forces exit only at the $deadlineMs ms deadline if shutdown hangs', async ({
  worker,
  deadlineMs,
}) => {
  stop.mockImplementation(() => new Promise(() => {}));
  const shutdown = registerProcessLifecycle({ worker, stop });
  void shutdown();
  await vi.advanceTimersByTimeAsync(deadlineMs - 1);
  expect(process.exit).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(process.exit).toHaveBeenCalledWith(1);
});
