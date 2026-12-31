import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineCapability } from '../../define/defineCapability.js';
import type { PlumbusConfig } from '../../types/config.js';
import type { LoggerService } from '../../types/context.js';

// ── Mocks ──

type AnyFn = (...args: any[]) => any;

vi.mock('../fastify.js', () => {
  const routes = new Map<string, AnyFn>();
  let errorHandler: AnyFn | undefined;
  const closeHooks: AnyFn[] = [];
  const app = {
    get: vi.fn((path: string, handler: AnyFn) => {
      routes.set(path, handler);
    }),
    post: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
    register: vi.fn(),
    addHook: vi.fn((name: string, handler: AnyFn) => {
      if (name === 'onClose') {
        closeHooks.push(handler);
      }
    }),
    setErrorHandler: vi.fn((handler: AnyFn) => {
      errorHandler = handler;
    }),
    listen: vi.fn(
      async (opts: { host: string; port: number }) => `http://${opts.host}:${opts.port}`,
    ),
    close: vi.fn(async () => {
      for (const hook of closeHooks) {
        await hook();
      }
    }),
    _routes: routes,
    get _errorHandler() {
      return errorHandler;
    },
  };
  return { createFastify: vi.fn(() => app) };
});

vi.mock('../../auth/adapter.js', () => ({
  createJwtAdapter: vi.fn(() => ({
    authenticate: vi.fn(async () => ({
      userId: 'user-1',
      tenantId: 'tenant-1',
      roles: ['admin'],
      permissions: [],
    })),
  })),
}));

vi.mock('../../audit/service.js', () => ({
  createAuditService: vi.fn(() => ({
    record: vi.fn(async () => {}),
  })),
}));

vi.mock('../../api/route-generator.js', () => ({
  registerAllRoutes: vi.fn(),
}));

const mockGenerateWithUsage = vi.fn(async () => ({
  data: { answer: 'test' },
  usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
  model: 'mock-model',
  provider: 'mock',
  cost: 0,
}));

const mockAIService = {
  recordProviderCost: vi.fn(async () => {}),
  checkProviderCostBudget: vi.fn(),
  generate: vi.fn(async () => ({ answer: 'test' })),
  generateWithUsage: mockGenerateWithUsage,
  streamGenerate: vi.fn(async function* () {
    yield { type: 'done' as const, data: { answer: 'test' } };
  }),
  extract: vi.fn(async () => ({})),
  classify: vi.fn(async () => []),
  retrieve: vi.fn(async () => []),
};

vi.mock('../../ai/ai-service.js', () => ({
  createAIService: vi.fn(() => ({ ...mockAIService })),
  singleProviderConfig: vi.fn((adapter: any, rest: any) => ({
    providers: { [adapter.name]: adapter },
    defaultProvider: adapter.name,
    ...rest,
  })),
}));

vi.mock('../../ai/provider.js', () => ({
  createProviderAdapter: vi.fn((name: string) => ({ name })),
}));

vi.mock('../../ai/cost-tracker.js', () => ({
  createCostTracker: vi.fn(() => ({
    checkBudget: vi.fn(() => ({ allowed: true })),
    record: vi.fn(),
  })),
}));

import { createAIService } from '../../ai/ai-service.js';
import { registerAllRoutes } from '../../api/route-generator.js';
import { createAuditService } from '../../audit/service.js';
import { EntityRegistry } from '../../data/registry.js';
import { GENERIC_INTERNAL_MESSAGE } from '../../errors/http.js';
import { ConsumerRegistry } from '../../events/consumer-registry.js';
import { EventRegistry } from '../../events/registry.js';
import { CapabilityRegistry } from '../../execution/capability-registry.js';
import { wireContextDependencies } from '../../execution/context-deps.js';
import { field } from '../../fields/index.js';
import { FlowRegistry } from '../../flows/registry.js';
import type { TranslationDefinition } from '../../types/translation.js';
import type { ServerConfig } from '../bootstrap.js';
import { createServer, wrapAIServiceWithDynamicOverrides } from '../bootstrap.js';

// ── Helpers ──

function makeConfig(overrides?: Partial<PlumbusConfig>): PlumbusConfig {
  return {
    environment: 'development',
    database: {
      host: 'localhost',
      port: 5432,
      database: 'plumbus_dev',
      user: 'postgres',
      password: 'postgres',
      ssl: false,
      poolSize: 5,
    },
    queue: { host: 'localhost', port: 6379, prefix: 'plumbus:dev' },
    auth: { provider: 'jwt', secret: 'test-secret-placeholder-32chars-min' },
    ...overrides,
  };
}

function makeServerConfig(overrides?: Partial<ServerConfig>): ServerConfig {
  return {
    config: makeConfig(),
    db: {} as any,
    capabilities: new CapabilityRegistry(),
    entities: new EntityRegistry(),
    events: new EventRegistry(),
    consumers: new ConsumerRegistry(),
    flows: new FlowRegistry(),
    ...overrides,
  };
}

const testTranslations: TranslationDefinition[] = [
  {
    name: 'errors',
    defaultLocale: 'en',
    locales: ['en', 'he'],
    messages: {
      en: { maxGenerationAttempts: 'Maximum number of generation attempts reached' },
      he: { maxGenerationAttempts: 'הגעת למספר המרבי של ניסיונות יצירה' },
    },
  },
];

// ── Tests ──

describe('Server Bootstrap', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('createServer', () => {
    it('returns a PlumbusServer with app, start, and stop', () => {
      const server = createServer(makeServerConfig());
      expect(server).toHaveProperty('app');
      expect(server).toHaveProperty('start');
      expect(server).toHaveProperty('stop');
      expect(typeof server.start).toBe('function');
      expect(typeof server.stop).toBe('function');
    });

    it('refuses to start without the store a strict capability needs', () => {
      const strict = () => {
        const capabilities = new CapabilityRegistry();
        capabilities.register(
          defineCapability({
            name: 'post',
            domain: 'ledger',
            kind: 'action',
            description: 'Post an entry',
            access: { roles: ['admin'] },
            idempotency: { mode: 'required', commit: 'transactional' },
            input: z.object({}),
            output: z.object({}),
            effects: { data: [], events: [], external: [], ai: false },
            handler: async () => ({}),
          }) as never,
        );
        return capabilities;
      };
      const idempotencyStore = {
        claim: vi.fn(),
        complete: vi.fn(),
        abort: vi.fn(),
        completeInTransaction: vi.fn(),
      };
      expect(() => createServer(makeServerConfig({ capabilities: strict() }))).toThrow(
        /ledger\.post/,
      );
      expect(() =>
        createServer(makeServerConfig({ capabilities: strict(), idempotencyStore })),
      ).not.toThrow();
      expect(() =>
        createServer(
          makeServerConfig({
            capabilities: strict(),
            idempotencyStore,
            config: { ...makeConfig(), execution: { transactionalOutbox: false } },
          }),
        ),
      ).toThrow(/transactionalOutbox/);
    });

    it('registers /health endpoint', () => {
      const server = createServer(makeServerConfig());
      expect(server.app.get).toHaveBeenCalledWith('/health', expect.any(Function));
    });

    it('registers /ready endpoint', () => {
      const server = createServer(makeServerConfig());
      expect(server.app.get).toHaveBeenCalledWith('/ready', expect.any(Function));
    });

    it('calls registerAllRoutes with capabilities', () => {
      const caps = new CapabilityRegistry();
      createServer(makeServerConfig({ capabilities: caps }));
      expect(registerAllRoutes).toHaveBeenCalledWith(
        expect.anything(),
        caps.getAll(),
        expect.objectContaining({
          authAdapter: expect.anything(),
          createDependencies: expect.any(Function),
        }),
      );
    });

    it('uses custom port and host for start', async () => {
      const server = createServer(makeServerConfig({ port: 4000, host: '127.0.0.1' }));
      const address = await server.start();
      expect(address).toBe('http://127.0.0.1:4000');
    });

    it('defaults to port 3000 and host 0.0.0.0', async () => {
      const server = createServer(makeServerConfig());
      const address = await server.start();
      expect(address).toBe('http://0.0.0.0:3000');
    });

    it('calls app.close on stop', async () => {
      const server = createServer(makeServerConfig());
      await server.stop();
      expect(server.app.close).toHaveBeenCalled();
    });
  });

  describe('/health handler', () => {
    it('returns status ok with environment and capability count', async () => {
      const server = createServer(makeServerConfig());
      const routes = (server.app as any)._routes as Map<string, AnyFn>;
      const healthHandler = routes.get('/health');
      expect(healthHandler).toBeDefined();

      const response = await healthHandler?.();
      expect(response).toMatchObject({
        status: 'ok',
        environment: 'development',
        capabilities: 0,
      });
      expect(response.timestamp).toBeDefined();
    });

    it('returns correct capability count', async () => {
      const caps = new CapabilityRegistry();
      caps.register({
        name: 'cap1',
        domain: 'test',
        description: 'd',
        input: {} as any,
        handler: async () => ({}),
      } as any);
      const server = createServer(makeServerConfig({ capabilities: caps }));
      const routes = (server.app as any)._routes as Map<string, AnyFn>;
      const healthHandler = routes.get('/health');
      const response = await healthHandler?.();
      expect(response.capabilities).toBe(1);
    });
  });

  describe('/ready handler', () => {
    it('returns ready when DB is reachable', async () => {
      const db = {
        execute: vi.fn(async () => [{ '?column?': 1 }]),
      };
      const server = createServer(makeServerConfig({ db: db as any }));
      const routes = (server.app as any)._routes as Map<string, AnyFn>;
      const readyHandler = routes.get('/ready');

      const response = await readyHandler?.({}, { status: vi.fn().mockReturnThis() });
      expect(response).toEqual({ status: 'ready' });
    });

    it('returns 503 when the durable queue is unavailable and recovers readiness', async () => {
      const probe = vi
        .fn()
        .mockRejectedValueOnce(new Error('broker down'))
        .mockResolvedValue(undefined);
      const server = createServer(
        makeServerConfig({
          db: { execute: vi.fn(async () => []) } as any,
          checkQueueReadiness: probe,
        }),
      );
      const handler = ((server.app as any)._routes as Map<string, AnyFn>).get('/ready');
      const reply = { status: vi.fn().mockReturnThis() };
      expect(await handler?.({}, reply)).toEqual({
        status: 'not_ready',
        reason: 'queue unavailable',
      });
      expect(reply.status).toHaveBeenCalledWith(503);
      expect(await handler?.({}, reply)).toEqual({ status: 'ready' });
    });

    it('returns 503 when DB is unreachable', async () => {
      const db = {
        execute: vi.fn(async () => {
          throw new Error('connection refused');
        }),
      };
      const reply = { status: vi.fn().mockReturnThis() };
      const server = createServer(makeServerConfig({ db: db as any }));
      const routes = (server.app as any)._routes as Map<string, AnyFn>;
      const readyHandler = routes.get('/ready');

      const response = await readyHandler?.({}, reply);
      expect(reply.status).toHaveBeenCalledWith(503);
      expect(response).toEqual({ status: 'not_ready', reason: 'database unavailable' });
    });
  });

  describe('custom logger', () => {
    it('uses provided custom logger', () => {
      const customLogger: LoggerService = {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      };
      createServer(makeServerConfig({ logger: customLogger }));
      expect(customLogger.info).toHaveBeenCalledWith('Registered 0 capability routes');
    });
  });

  describe('custom auth adapter', () => {
    it('uses provided auth adapter instead of JWT default', () => {
      const customAuth = {
        authenticate: vi.fn(async () => null),
      };
      createServer(makeServerConfig({ authAdapter: customAuth }));
      expect(registerAllRoutes).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ authAdapter: customAuth }),
      );
    });
  });

  describe('custom route hooks', () => {
    it('passes the live DB connection to onRoutesRegistered', () => {
      const db = { execute: vi.fn() } as any;
      const onRoutesRegistered = vi.fn();

      createServer(
        makeServerConfig({
          db,
          onRoutesRegistered,
        }),
      );

      expect(onRoutesRegistered).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ db }),
      );
    });

    it('passes ServerConfig.idempotencyStore into request dependencies', () => {
      const idempotencyStore = {
        claim: vi.fn(),
        complete: vi.fn(),
        abort: vi.fn(),
      };
      createServer(makeServerConfig({ idempotencyStore }));
      const routeConfigArg = (registerAllRoutes as any).mock.calls.at(-1)?.[2];
      const deps = routeConfigArg.createDependencies({
        userId: 'user-1',
        roles: [],
        scopes: [],
        provider: 'test',
      });
      expect(deps.idempotencyStore).toBe(idempotencyStore);

      createServer(makeServerConfig());
      const withoutStore = (registerAllRoutes as any).mock.calls
        .at(-1)?.[2]
        .createDependencies({ userId: 'user-1', roles: [], scopes: [], provider: 'test' });
      expect(withoutStore.idempotencyStore).toBeUndefined();
    });

    it('injects discovered translations into request dependencies', () => {
      createServer(
        makeServerConfig({
          translations: testTranslations,
        }),
      );

      const routeConfigArg = (registerAllRoutes as any).mock.calls.at(-1)?.[2];
      expect(routeConfigArg).toBeDefined();

      const deps = routeConfigArg.createDependencies({
        userId: 'user-1',
        tenantId: 'tenant-1',
        roles: ['admin'],
        scopes: [],
        provider: 'test',
      });

      expect(deps.translations?.t('errors.maxGenerationAttempts')).toBe(
        'Maximum number of generation attempts reached',
      );
    });
  });

  describe('trustProxy', () => {
    it('passes trustProxy to Fastify when set', async () => {
      const Fastify = (await import('../fastify.js')).createFastify;
      createServer(makeServerConfig({ trustProxy: true }));
      expect(Fastify).toHaveBeenCalledWith(expect.objectContaining({ trustProxy: true }));
    });

    it('does not include trustProxy when not set', async () => {
      const Fastify = (await import('../fastify.js')).createFastify;
      createServer(makeServerConfig());
      const callArg = (Fastify as any).mock.calls.at(-1)?.[0];
      expect(callArg).not.toHaveProperty('trustProxy');
    });
  });

  describe('production environment', () => {
    it('creates server with production config', () => {
      const server = createServer(
        makeServerConfig({
          config: makeConfig({ environment: 'production' }),
        }),
      );
      expect(server).toBeDefined();
      expect(server.app).toBeDefined();
    });

    it('throws when no auth secret is provided in production', () => {
      expect(() =>
        createServer(
          makeServerConfig({
            config: makeConfig({
              environment: 'production',
              auth: { provider: 'jwt' },
            }),
          }),
        ),
      ).toThrow('auth.secret is required outside development');
    });

    it('does not throw in production with custom authAdapter and no secret', () => {
      expect(() =>
        createServer(
          makeServerConfig({
            config: makeConfig({
              environment: 'production',
              auth: { provider: 'jwt' },
            }),
            authAdapter: { authenticate: vi.fn(async () => null) },
          }),
        ),
      ).not.toThrow();
    });

    it('does not throw in production with authenticationRuntime and no secret', () => {
      expect(() =>
        createServer(
          makeServerConfig({
            config: makeConfig({
              environment: 'production',
              auth: { provider: 'jwt' },
            }),
            authenticationRuntime: {
              authenticator: { authenticate: vi.fn(async () => ({ status: 'anonymous' })) },
              initialize: vi.fn(async () => {}),
              registerRoutes: vi.fn(),
            },
          }),
        ),
      ).not.toThrow();
    });

    it('does not throw in development when no auth secret is provided', () => {
      expect(() =>
        createServer(
          makeServerConfig({
            config: makeConfig({
              environment: 'development',
              auth: { provider: 'jwt' },
            }),
          }),
        ),
      ).not.toThrow();
    });
  });

  describe('resolveAiOverrides', () => {
    function makeAiConfig(): Partial<PlumbusConfig> {
      return {
        aiProviders: {
          defaultProvider: 'openai',
          defaultModel: 'gpt-4o-mini',
          providers: {
            openai: {
              provider: 'openai',
              apiKey: 'test-key',
              model: 'gpt-4o-mini',
            },
          },
        },
      };
    }

    it('creates AI service with defaultModel and promptOverrides from config', () => {
      const aiProviders = {
        defaultProvider: 'openai',
        defaultModel: 'gpt-4o',
        providers: {
          openai: { provider: 'openai', apiKey: 'test-key', model: 'gpt-4o' },
        },
        promptOverrides: {
          interview_ask_next_question: { model: 'gpt-4o-mini', temperature: 0.5 },
        },
      };
      createServer(
        makeServerConfig({
          config: makeConfig({ aiProviders }),
        }),
      );
      expect(createAIService).toHaveBeenCalledWith(
        expect.objectContaining({
          defaultModel: 'gpt-4o',
          promptOverrides: {
            interview_ask_next_question: { model: 'gpt-4o-mini', temperature: 0.5 },
          },
        }),
      );
    });

    it.each<[string, Partial<PlumbusConfig>]>([
      ['ai', { ai: { provider: 'anthropic', apiKey: 'test-key', cache: true } }],
      [
        'aiProviders',
        {
          aiProviders: {
            defaultProvider: 'anthropic',
            providers: { anthropic: { provider: 'anthropic', apiKey: 'test-key' } },
            cache: true,
          },
        },
      ],
    ])('passes the %s prompt-cache default to createAIService', (_, ai) => {
      createServer(makeServerConfig({ config: makeConfig(ai) }));
      expect(createAIService).toHaveBeenCalledWith(expect.objectContaining({ cache: true }));
    });

    it('wraps AI service when resolveAiOverrides is provided', () => {
      const resolver = vi.fn(async () => ({
        defaultModel: 'gpt-4o',
        promptOverrides: { test_prompt: { model: 'gpt-4o' } },
      }));
      const server = createServer(
        makeServerConfig({
          config: makeConfig(makeAiConfig()),
          resolveAiOverrides: resolver,
        }),
      );
      // The server should be created successfully with the resolver
      expect(server).toBeDefined();
    });

    it.each([
      true,
      false,
    ])('sanitizes 5xx messages with onProcessError configured=%s', async (configured) => {
      const onProcessError = configured ? vi.fn(async () => {}) : undefined;
      const server = createServer(makeServerConfig({ onProcessError }));
      const handler = (server.app as { _errorHandler?: AnyFn })._errorHandler;
      expect(handler).toBeDefined();

      const reply = {
        status: vi.fn().mockReturnThis(),
        send: vi.fn(),
      };
      const err = Object.assign(new Error('secret database connection string'), {
        statusCode: 500,
      });
      await handler?.(err, { url: '/x', method: 'GET', ip: '127.0.0.1' }, reply);

      expect(reply.send).toHaveBeenCalledWith({
        error: { code: 'internal', message: GENERIC_INTERNAL_MESSAGE },
      });
    });

    it('returns original message for 4xx in Fastify error handler', async () => {
      const onProcessError = vi.fn(async () => {});
      const server = createServer(makeServerConfig({ onProcessError }));
      const handler = (server.app as { _errorHandler?: AnyFn })._errorHandler;

      const reply = {
        status: vi.fn().mockReturnThis(),
        send: vi.fn(),
      };
      const err = Object.assign(new Error('bad request detail'), { statusCode: 400 });
      await handler?.(err, { url: '/x', method: 'GET', ip: '127.0.0.1' }, reply);

      expect(reply.send).toHaveBeenCalledWith({
        error: { code: 'internal', message: 'bad request detail' },
      });
    });

    it('calls resolver with DB before AI generate', async () => {
      const db = { execute: vi.fn(async () => []) } as any;
      const resolver = vi.fn(async () => ({
        defaultModel: 'gpt-4o',
      }));
      createServer(
        makeServerConfig({
          config: makeConfig(makeAiConfig()),
          db,
          resolveAiOverrides: resolver,
        }),
      );

      // Get the routeConfig from registerAllRoutes call to exercise the AI service
      const routeConfigArg = (registerAllRoutes as any).mock.calls.at(-1)?.[2];
      expect(routeConfigArg).toBeDefined();

      const deps = routeConfigArg.createDependencies({
        userId: 'user-1',
        tenantId: 'tenant-1',
        roles: ['admin'],
        permissions: [],
      });

      // Calling AI should trigger the resolver
      await deps.ai.generateWithUsage({ prompt: 'test', input: {} });
      expect(resolver).toHaveBeenCalledWith(db);
    });

    it('shares one lookup between concurrent calls only when a cache TTL is set', async () => {
      const run = async (options?: { cacheTtlMs: number }) => {
        let releaseResolver!: () => void;
        const gate = new Promise<void>((resolve) => {
          releaseResolver = resolve;
        });
        const resolver = vi.fn(async () => {
          await gate;
          return { defaultModel: 'gpt-4o' };
        });
        const baseConfig: any = {
          providers: {},
          defaultProvider: 'openai',
          defaultModel: 'gpt-4o-mini',
        };
        const wrapped = wrapAIServiceWithDynamicOverrides(
          { ...mockAIService } as any,
          baseConfig,
          resolver,
          {} as any,
          options,
        );
        const calls = Array.from({ length: 50 }, (_, i) =>
          wrapped
            .withContext({ tenantId: 't1', actor: `u-${i}` })
            .generate({ prompt: 'summarize', input: {} }),
        );
        releaseResolver();
        await Promise.all(calls);
        expect(baseConfig.defaultModel).toBe('gpt-4o-mini');
        return resolver.mock.calls.length;
      };
      expect(await run({ cacheTtlMs: 60_000 })).toBe(1);
      expect(await run()).toBe(50);
    });

    it('lets a hung override lookup block only its own call, and by default only the caller of it', async () => {
      const wrap = (resolver: any, options?: { cacheTtlMs: number }) =>
        wrapAIServiceWithDynamicOverrides(
          { ...mockAIService } as any,
          { providers: {}, defaultProvider: 'openai', defaultModel: 'm' } as any,
          resolver,
          {} as any,
          options,
        );
      const hangsOnce = () => {
        let first = true;
        return vi.fn(() => {
          if (!first) return Promise.resolve({});
          first = false;
          return new Promise(() => {});
        });
      };
      const direct = wrap(hangsOnce());
      void direct.generate({ prompt: 'p', input: {} });
      await direct.generate({ prompt: 'p', input: {} });

      vi.useFakeTimers();
      try {
        const resolver = hangsOnce();
        const cached = wrap(resolver, { cacheTtlMs: 60_000 });
        void cached.generate({ prompt: 'p', input: {} });
        await vi.advanceTimersByTimeAsync(1_000);
        await cached.generate({ prompt: 'p', input: {} });
        expect(resolver).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('resolves fresh on sequential calls when aiOverridesCacheTtlMs is 0 (default)', async () => {
      const db = { execute: vi.fn(async () => []) } as any;
      let version = 0;
      const resolver = vi.fn(async () => {
        version++;
        return { defaultModel: `model-v${version}` };
      });
      const baseConfig: any = {
        providers: {},
        defaultProvider: 'openai',
        defaultModel: 'initial',
      };
      const wrapped = wrapAIServiceWithDynamicOverrides(
        { ...mockAIService } as any,
        baseConfig,
        resolver,
        db,
        { cacheTtlMs: 0 },
      );

      await wrapped.withContext({ tenantId: 't1' }).generate({ prompt: 'p', input: {} });
      await wrapped.withContext({ tenantId: 't1' }).generate({ prompt: 'p', input: {} });
      expect(resolver).toHaveBeenCalledTimes(2);
      expect(baseConfig.defaultModel).toBe('initial');
    });

    it('caches overrides across withContext() clones within cacheTtlMs, refreshes after expiry, and never caches errors', async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
        const db = { execute: vi.fn(async () => []) } as any;
        const resolver = vi
          .fn()
          .mockResolvedValueOnce({
            defaultModel: 'model-v1',
            promptOverrides: { p1: { model: 'model-v1' } },
          })
          .mockRejectedValueOnce(new Error('db transient failure'))
          .mockResolvedValueOnce({
            defaultModel: 'model-v2',
            promptOverrides: { p1: { model: 'model-v2' } },
          });

        const baseConfig: any = {
          providers: {},
          defaultProvider: 'openai',
          defaultModel: 'env-default',
        };
        const wrapped = wrapAIServiceWithDynamicOverrides(
          { ...mockAIService } as any,
          baseConfig,
          resolver,
          db,
          { cacheTtlMs: 5_000 },
        );

        // First call populates cache
        await wrapped.withContext({ tenantId: 't1' }).generate({ prompt: 'p1', input: {} });
        expect(resolver).toHaveBeenCalledTimes(1);
        expect(baseConfig.defaultModel).toBe('env-default');

        // Within TTL: generate, generateWithUsage, and streamGenerate all hit cache
        vi.advanceTimersByTime(2_000);
        await wrapped.withContext({ tenantId: 't2' }).generate({ prompt: 'p1', input: {} });
        await wrapped
          .withContext({ tenantId: 't3' })
          .generateWithUsage({ prompt: 'p1', input: {} });
        for await (const _chunk of wrapped
          .withContext({ tenantId: 't4' })
          .streamGenerate({ prompt: 'p1', input: {} })) {
          // drain
        }
        expect(resolver).toHaveBeenCalledTimes(1);

        // Past TTL: resolver fails -> error propagates and is NOT cached
        vi.advanceTimersByTime(3_500);
        await expect(
          wrapped.withContext({ tenantId: 't5' }).generate({ prompt: 'p1', input: {} }),
        ).rejects.toThrow('db transient failure');
        expect(resolver).toHaveBeenCalledTimes(2);

        // Immediate retry after error calls resolver again and caches v2
        await wrapped.withContext({ tenantId: 't6' }).generate({ prompt: 'p1', input: {} });
        expect(resolver).toHaveBeenCalledTimes(3);

        // Subsequent call within new TTL hits v2 cache
        await wrapped.withContext({ tenantId: 't7' }).generate({ prompt: 'p1', input: {} });
        expect(resolver).toHaveBeenCalledTimes(3);
      } finally {
        vi.useRealTimers();
      }
    });

    it('validates cacheTtlMs and handles synchronous throwing resolvers cleanly', async () => {
      const db = { execute: vi.fn(async () => []) } as any;
      const baseConfig: any = {
        providers: {},
        defaultProvider: 'openai',
        defaultModel: 'base-model',
      };
      const resolver = vi.fn(async () => ({}));

      // Synchronous throwing resolver rejects cleanly via Promise (never throws synchronously)
      const throwingWrapped = wrapAIServiceWithDynamicOverrides(
        { ...mockAIService } as any,
        baseConfig,
        (() => {
          throw new Error('sync boom');
        }) as any,
        db,
        { cacheTtlMs: 5_000 },
      );
      await expect(
        throwingWrapped.withContext({ tenantId: 't1' }).generate({ prompt: 'echo', input: {} }),
      ).rejects.toThrow('sync boom');

      // Invalid negative / NaN / Infinity cacheTtlMs throws DataValidationError
      expect(() =>
        wrapAIServiceWithDynamicOverrides({ ...mockAIService } as any, baseConfig, resolver, db, {
          cacheTtlMs: -1,
        }),
      ).toThrow(/aiOverridesCacheTtlMs/);
      expect(() =>
        wrapAIServiceWithDynamicOverrides({ ...mockAIService } as any, baseConfig, resolver, db, {
          cacheTtlMs: Number.NaN,
        }),
      ).toThrow(/aiOverridesCacheTtlMs/);
      expect(() =>
        wrapAIServiceWithDynamicOverrides({ ...mockAIService } as any, baseConfig, resolver, db, {
          cacheTtlMs: Number.POSITIVE_INFINITY,
        }),
      ).toThrow(/aiOverridesCacheTtlMs/);
    });

    it('forwards ServerConfig.aiOverridesCacheTtlMs from createServer', async () => {
      const db = { execute: vi.fn(async () => []) } as any;
      const resolver = vi.fn(async () => ({ defaultModel: 'gpt-4o' }));
      createServer(
        makeServerConfig({
          config: makeConfig(makeAiConfig()),
          db,
          resolveAiOverrides: resolver,
          aiOverridesCacheTtlMs: 30_000,
        }),
      );

      const routeConfigArg = (registerAllRoutes as any).mock.calls.at(-1)?.[2];
      const deps1 = routeConfigArg.createDependencies({
        userId: 'u1',
        tenantId: 't1',
        roles: ['admin'],
        permissions: [],
      });
      const deps2 = routeConfigArg.createDependencies({
        userId: 'u2',
        tenantId: 't1',
        roles: ['admin'],
        permissions: [],
      });

      await deps1.ai.generateWithUsage({ prompt: 'test', input: {} });
      await deps2.ai.generateWithUsage({ prompt: 'test', input: {} });
      expect(resolver).toHaveBeenCalledTimes(1);
    });
  });

  describe('authenticationRuntime', () => {
    it('registers runtime plugin and passes requestAuthenticator to routes', async () => {
      const initialize = vi.fn(async () => {});
      const registerRoutes = vi.fn(async () => {});
      const close = vi.fn(async () => {});
      const authenticator = { authenticate: vi.fn(async () => ({ status: 'anonymous' })) };

      const server = createServer(
        makeServerConfig({
          authenticationRuntime: {
            authenticator,
            initialize,
            registerRoutes,
            close,
            describeHealth: () => ({ status: 'ok', providers: { cognito: 'available' } }),
          },
        }),
      );

      expect(server.app.register).toHaveBeenCalled();
      const plugin = (server.app.register as any).mock.calls[0]?.[0];
      expect(typeof plugin).toBe('function');
      await plugin(server.app);
      expect(initialize).toHaveBeenCalled();
      expect(registerRoutes).toHaveBeenCalledWith(server.app);

      expect(registerAllRoutes).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ requestAuthenticator: authenticator }),
      );

      await server.stop();
      expect(close).toHaveBeenCalled();
    });

    it('includes auth health component when describeHealth is present', async () => {
      const server = createServer(
        makeServerConfig({
          authenticationRuntime: {
            authenticator: { authenticate: vi.fn(async () => ({ status: 'anonymous' })) },
            initialize: vi.fn(async () => {}),
            registerRoutes: vi.fn(),
            describeHealth: () => ({ status: 'degraded', providers: { cognito: 'unavailable' } }),
          },
        }),
      );
      const routes = (server.app as any)._routes as Map<string, AnyFn>;
      const healthHandler = routes.get('/health');
      const response = await healthHandler?.();
      expect(response.components.auth).toEqual({
        status: 'degraded',
        providers: { cognito: 'unavailable' },
      });
    });
  });

  describe('auditWriter and audit.batched wiring', () => {
    const auth = {
      userId: 'user-1',
      tenantId: 'tenant-1',
      roles: ['admin'],
      scopes: [],
      provider: 'test',
    };

    it('reuses a single default database audit writer across requests when auditWriter is omitted', () => {
      createServer(makeServerConfig());
      const routeConfigArg = (registerAllRoutes as any).mock.calls.at(-1)?.[2];

      routeConfigArg.createDependencies(auth);
      routeConfigArg.createDependencies(auth);

      const calls = (createAuditService as any).mock.calls;
      expect(calls).toHaveLength(2);
      expect(calls[0]?.[0]?.writer).toBeDefined();
      expect(calls[0]?.[0]?.writer).toBe(calls[1]?.[0]?.writer);
    });

    it('wires caller-supplied auditWriter into requests and calls flush() on stop() without closing it', async () => {
      const auditWriter = {
        write: vi.fn(async () => {}),
        flush: vi.fn(async () => {}),
        close: vi.fn(async () => {}),
      };
      const server = createServer(makeServerConfig({ auditWriter }));
      const routeConfigArg = (registerAllRoutes as any).mock.calls.at(-1)?.[2];

      routeConfigArg.createDependencies(auth);
      expect(createAuditService).toHaveBeenCalledWith(
        expect.objectContaining({ writer: auditWriter }),
      );

      await server.stop();
      expect(auditWriter.flush).toHaveBeenCalledTimes(1);
      expect(auditWriter.close).not.toHaveBeenCalled();
    });

    it('calls close() on stop() when caller-supplied auditWriter exposes close() without flush()', async () => {
      const auditWriter = {
        write: vi.fn(async () => {}),
        close: vi.fn(async () => {}),
      };
      const server = createServer(makeServerConfig({ auditWriter }));
      await server.stop();
      expect(auditWriter.close).toHaveBeenCalledTimes(1);
    });

    it('creates a server-owned batched writer for audit.batched and closes it on stop()', async () => {
      const inserted: unknown[] = [];
      const db = {
        insert: vi.fn().mockReturnValue({
          values: vi.fn().mockImplementation((rows: unknown) => {
            inserted.push(rows);
            return { onConflictDoNothing: async () => [] };
          }),
        }),
      } as any;

      const server = createServer(
        makeServerConfig({
          db,
          audit: { batched: { maxBatchSize: 10, flushIntervalMs: 60_000 } },
        }),
      );
      const routeConfigArg = (registerAllRoutes as any).mock.calls.at(-1)?.[2];

      routeConfigArg.createDependencies(auth);
      const writer = (createAuditService as any).mock.calls.at(-1)?.[0]?.writer;
      expect(writer).toBeDefined();
      expect(typeof writer.flush).toBe('function');
      expect(typeof writer.close).toBe('function');

      await writer.write({ component: 'orders', action: 'create', outcome: 'success' });
      expect(db.insert).not.toHaveBeenCalled();

      await server.stop();
      expect(db.insert).toHaveBeenCalledTimes(1);
      expect(inserted[0]).toHaveLength(1);
    });

    it('passes auditWriter through wireContextDependencies when provided', () => {
      const auditWriter = { write: vi.fn(async () => {}) };
      wireContextDependencies({
        db: {} as any,
        auth,
        entities: new EntityRegistry(),
        events: new EventRegistry(),
        auditWriter,
      });
      expect(createAuditService).toHaveBeenCalledWith(
        expect.objectContaining({ writer: auditWriter }),
      );
    });
  });

  describe('per-request masked logger isolation', () => {
    it('creates a distinct masked logger wrapper per request so handler mutations do not leak', () => {
      const entities = new EntityRegistry();
      entities.register({
        name: 'Account',
        fields: {
          id: field.id(),
          secretToken: field.string({ maskedInLogs: true }),
        },
      });
      const customLogger: LoggerService = {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      };

      createServer(makeServerConfig({ entities, logger: customLogger }));

      const routeConfigArg = (registerAllRoutes as any).mock.calls.at(-1)?.[2];
      expect(routeConfigArg).toBeDefined();

      const auth = {
        userId: 'user-1',
        tenantId: 'tenant-1',
        roles: ['admin'],
        scopes: [],
        provider: 'jwt',
      };
      const req1Deps = routeConfigArg.createDependencies(auth);
      const req2Deps = routeConfigArg.createDependencies(auth);

      expect(req1Deps.logger).not.toBe(req2Deps.logger);

      // Mutating req1's logger method must not affect req2
      const hijackedInfo = vi.fn();
      req1Deps.logger.info = hijackedInfo;

      req2Deps.logger.info('request-two', { secretToken: 'shh', visible: 'ok' });
      expect(hijackedInfo).not.toHaveBeenCalled();
      expect(customLogger.info).toHaveBeenCalledWith('request-two', {
        secretToken: '***MASKED***',
        visible: 'ok',
      });
    });
  });
});
