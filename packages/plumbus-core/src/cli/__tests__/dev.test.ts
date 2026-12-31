import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

// Mock discoverResources before importing dev module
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

vi.mock('../../runtime/queue-factory.js', () => ({
  resolveRuntimeQueues: vi.fn(async () => ({
    events: {},
    flows: {},
    jobs: {},
    backend: 'memory',
    isDurable: false,
    close: vi.fn(async () => {}),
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

import { loadConfig } from '../../config/index.js';
import { createInMemoryIdempotencyStore } from '../../idempotency/index.js';
import { createServer } from '../../server/bootstrap.js';
import { loadServerExtensions } from '../../runtime/load-extensions.js';
import { startWorkerPool } from '../../runtime/start-worker-pool.js';
import { runDev, startDevServer } from '../commands/dev.js';
import { discoverResources } from '../discover.js';

// ── Tests ──

describe('CLI dev command', () => {
  beforeEach(() => {
    // CLI utils use console.log for info/warn and console.error for error
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  describe('runDev', () => {
    it('defaults to port 3000 and host localhost', () => {
      const result = runDev({});
      expect(result.serverUrl).toBe('http://localhost:3000');
    });

    it('uses custom port from options', () => {
      const result = runDev({ port: '4000' });
      expect(result.serverUrl).toBe('http://localhost:4000');
    });

    it('uses custom host from options', () => {
      const result = runDev({ host: '0.0.0.0' });
      expect(result.serverUrl).toBe('http://0.0.0.0:3000');
    });

    it('uses both custom port and host', () => {
      const result = runDev({ port: '8080', host: '127.0.0.1' });
      expect(result.serverUrl).toBe('http://127.0.0.1:8080');
    });

    it('loads config with development environment', () => {
      const result = runDev({});
      expect(result.config.environment).toBe('development');
    });

    it('config has development database defaults', () => {
      const result = runDev({});
      expect(result.config.database.host).toBe('localhost');
      expect(result.config.database.database).toBe('plumbus_dev');
    });

    it('validation is valid for development defaults', () => {
      const result = runDev({});
      expect(result.validation.valid).toBe(true);
      expect(result.validation.errors).toHaveLength(0);
    });

    it('suppresses info output in JSON mode', () => {
      runDev({ json: true });
      expect(console.log).not.toHaveBeenCalled();
    });

    it.each([
      'Server URL',
      'Database',
      'Queue',
      'AI provider not configured',
    ])('prints %s with development defaults', (message) => {
      runDev({}, loadConfig({ environment: 'development', env: {} }));
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining(message));
    });
  });

  describe('startDevServer', () => {
    beforeEach(() => {
      vi.mocked(createServer).mockClear();
      vi.mocked(discoverResources).mockClear();
      vi.mocked(startWorkerPool).mockClear();
    });

    it('calls discoverResources to auto-discover app primitives', async () => {
      await startDevServer({ db: {} as never });
      expect(discoverResources).toHaveBeenCalled();
    });

    it('passes discovered capabilities to createServer', async () => {
      await startDevServer({ db: {} as never });
      expect(createServer).toHaveBeenCalled();
      const serverConfig = (createServer as any).mock.calls[0][0];
      expect(serverConfig.capabilities.getAll()).toHaveLength(1);
      expect(serverConfig.capabilities.getAll()[0].name).toBe('testCap');
    });

    it('uses provided db when given', async () => {
      const mockDb = { execute: vi.fn() };
      await startDevServer({ db: mockDb as never });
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
      await startDevServer({ db: {} as never });
      const serverConfig = (createServer as any).mock.calls[0][0];
      expect(serverConfig.authenticationRuntime).toBe(authenticationRuntime);
    });

    it('leaves authenticationRuntime unset when app/server.ts exports none', async () => {
      await startDevServer({ db: {} as never });
      const serverConfig = (createServer as any).mock.calls[0][0];
      expect(serverConfig.authenticationRuntime).toBeUndefined();
    });

    it.each([
      undefined,
      { event: 'test.event' },
    ])('starts workers for a flow with trigger %j and shares the API store', async (trigger) => {
      const store = createInMemoryIdempotencyStore();
      vi.mocked(loadServerExtensions).mockResolvedValueOnce({ idempotencyStore: () => store });
      vi.mocked(discoverResources).mockResolvedValueOnce({
        capabilities: [],
        entities: [],
        flows: [
          {
            name: 'flowA',
            domain: 'test',
            trigger,
            steps: [{ name: 'pause', type: 'delay', duration: '1s' }],
            input: z.object({}),
          },
        ],
        events: [],
        prompts: [],
        translations: [],
        schemas: {},
      });

      await startDevServer({ db: { execute: vi.fn() } as never });

      expect(vi.mocked(createServer).mock.calls[0]?.[0].idempotencyStore).toBe(store);
      expect(vi.mocked(startWorkerPool).mock.calls[0]?.[0].extensions?.idempotencyStore).toBe(
        store,
      );
    });
  });
});
