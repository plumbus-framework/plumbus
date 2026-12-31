import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

// Mock discoverResources before importing start module
vi.mock('../discover.js', () => ({
  discoverResources: vi.fn(async () => ({
    capabilities: [
      {
        name: 'testCap',
        kind: 'query',
        domain: 'test',
        handler: async () => ({}),
        effects: { data: [], events: [], external: [], ai: false },
        input: { parse: (v: unknown) => v },
        output: { parse: (v: unknown) => v },
        access: { roles: ['admin'] },
      },
    ],
    entities: [],
    flows: [],
    events: [],
    prompts: [],
  })),
}));

// Mock server bootstrap
vi.mock('../../server/bootstrap.js', () => ({
  createServer: vi.fn(() => ({
    app: {},
    start: vi.fn(async () => 'http://0.0.0.0:3000'),
    stop: vi.fn(async () => {}),
  })),
}));

const closeQueues = vi.fn(async () => {});

vi.mock('../../runtime/queue-factory.js', () => ({
  resolveRuntimeQueues: vi.fn(async () => ({
    events: {},
    flows: {},
    jobs: {},
    backend: 'memory',
    isDurable: false,
    close: closeQueues,
  })),
}));

vi.mock('../../runtime/load-extensions.js', () => ({
  loadServerExtensions: vi.fn(async () => ({})),
}));

vi.mock('../../runtime/start-worker-pool.js', () => ({
  startWorkerPool: vi.fn(async () => ({
    stop: vi.fn(async () => {}),
  })),
}));

import { createServer } from '../../server/bootstrap.js';
import { loadServerExtensions } from '../../runtime/load-extensions.js';
import { createInMemoryIdempotencyStore } from '../../idempotency/index.js';
import { startWorkerPool } from '../../runtime/start-worker-pool.js';
import { startProductionServer } from '../commands/start.js';
import { discoverResources } from '../discover.js';

// startProductionServer installs process signal/error handlers; drop the ones each
// test added so the suite does not exceed Node's default listener limit.
const processEvents = ['SIGINT', 'SIGTERM', 'uncaughtException', 'unhandledRejection'] as const;
let listenersBefore = new Map<string, ((...args: never) => unknown)[]>();

describe('CLI start command', () => {
  afterEach(() => {
    for (const event of processEvents) {
      const before = listenersBefore.get(event) ?? [];
      for (const listener of process.listeners(event)) {
        if (!before.includes(listener)) process.removeListener(event, listener as never);
      }
    }
  });

  beforeEach(() => {
    listenersBefore = new Map(processEvents.map((event) => [event, [...process.listeners(event)]]));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(createServer).mockClear();
    vi.mocked(discoverResources).mockClear();
    vi.mocked(startWorkerPool).mockClear();
    closeQueues.mockClear();
    delete process.env.PLUMBUS_RUNTIME_ROLE;
    // Production config requires these
    process.env.DB_PASSWORD = 'test-password';
    process.env.AUTH_SECRET = 'test-secret-that-is-long-enough-for-production';
  });

  it('loads config with production environment', async () => {
    const { server } = await startProductionServer({ db: {} as never });
    const serverConfig = (createServer as any).mock.calls[0][0];
    expect(serverConfig.config.environment).toBe('production');
    expect(server).toBeDefined();
  });

  it('defaults host to 0.0.0.0', async () => {
    await startProductionServer({ db: {} as never });
    const serverConfig = (createServer as any).mock.calls[0][0];
    expect(serverConfig.host).toBe('0.0.0.0');
  });

  it('defaults port to 3000', async () => {
    await startProductionServer({ db: {} as never });
    const serverConfig = (createServer as any).mock.calls[0][0];
    expect(serverConfig.port).toBe(3000);
  });

  it('uses custom port from options', async () => {
    await startProductionServer({ port: '8080', db: {} as never });
    const serverConfig = (createServer as any).mock.calls[0][0];
    expect(serverConfig.port).toBe(8080);
  });

  it('uses custom host from options', async () => {
    await startProductionServer({ host: '127.0.0.1', db: {} as never });
    const serverConfig = (createServer as any).mock.calls[0][0];
    expect(serverConfig.host).toBe('127.0.0.1');
  });

  it('calls discoverResources', async () => {
    await startProductionServer({ db: {} as never });
    expect(discoverResources).toHaveBeenCalled();
  });

  it('passes discovered capabilities to createServer', async () => {
    await startProductionServer({ db: {} as never });
    const serverConfig = (createServer as any).mock.calls[0][0];
    expect(serverConfig.capabilities.getAll()).toHaveLength(1);
    expect(serverConfig.capabilities.getAll()[0].name).toBe('testCap');
  });

  it('uses provided db when given', async () => {
    const mockDb = { execute: vi.fn() };
    await startProductionServer({ db: mockDb as never });
    const serverConfig = (createServer as any).mock.calls[0][0];
    expect(serverConfig.db).toBe(mockDb);
  });

  it('passes an authenticationRuntime exported from app/server.ts to createServer', async () => {
    const authenticationRuntime = {
      authenticator: {},
      initialize: vi.fn(),
      registerRoutes: vi.fn(),
    };
    vi.mocked(loadServerExtensions).mockResolvedValueOnce({
      authenticationRuntime: authenticationRuntime as never,
    });
    await startProductionServer({ db: {} as never });
    const serverConfig = (createServer as any).mock.calls[0][0];
    expect(serverConfig.authenticationRuntime).toBe(authenticationRuntime);
  });

  it.each([
    'all',
    'api',
  ])('runs a manual flow app with the configured store in role %s', async (role) => {
    process.env.PLUMBUS_RUNTIME_ROLE = role;
    vi.mocked(discoverResources).mockResolvedValueOnce({
      capabilities: [],
      entities: [],
      events: [],
      prompts: [],
      translations: [],
      schemas: {},
      flows: [
        {
          name: 'manual',
          domain: 'test',
          steps: [{ name: 'pause', type: 'delay', duration: '1s' }],
          input: z.object({}),
        },
      ],
    });
    const store = createInMemoryIdempotencyStore();
    const factory = vi.fn(() => store);
    vi.mocked(loadServerExtensions).mockResolvedValueOnce({ idempotencyStore: factory });
    await startProductionServer({ db: {} as never });

    expect(factory).toHaveBeenCalledTimes(1);
    expect(vi.mocked(createServer).mock.calls[0]?.[0].idempotencyStore).toBe(store);
    if (role === 'api') {
      expect(startWorkerPool).not.toHaveBeenCalled();
    } else {
      expect(vi.mocked(startWorkerPool).mock.calls[0]?.[0].extensions?.idempotencyStore).toBe(
        store,
      );
    }
  });

  it('returns shutdown function', async () => {
    const { shutdown } = await startProductionServer({ db: {} as never });
    expect(typeof shutdown).toBe('function');
  });

  it('closes queues on shutdown even when worker pool is not started', async () => {
    process.env.PLUMBUS_RUNTIME_ROLE = 'api';
    const { shutdown } = await startProductionServer({ db: {} as never });

    await shutdown();

    expect(closeQueues).toHaveBeenCalledTimes(1);
  });

  it('closes queues if loadServerExtensions rejects during parallel startup', async () => {
    vi.mocked(loadServerExtensions).mockRejectedValueOnce(new Error('server hook failed'));

    await expect(startProductionServer({ db: {} as never })).rejects.toThrow('server hook failed');
    expect(closeQueues).toHaveBeenCalledTimes(1);
  });
});
