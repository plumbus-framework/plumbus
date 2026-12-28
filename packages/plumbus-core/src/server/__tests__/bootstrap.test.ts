import { z } from 'zod';
import { defineCapability } from '../../define/defineCapability.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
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
import { createMemoryCredentialCatalog } from '../../credentials/catalog.js';
import { EntityRegistry } from '../../data/registry.js';
import { GENERIC_INTERNAL_MESSAGE } from '../../errors/http.js';
import { ConsumerRegistry } from '../../events/consumer-registry.js';
import { EventRegistry } from '../../events/registry.js';
import { CapabilityRegistry } from '../../execution/capability-registry.js';
import { FlowRegistry } from '../../flows/registry.js';
import type { TranslationDefinition } from '../../types/translation.js';
import type { ServerConfig } from '../bootstrap.js';
import { createServer } from '../bootstrap.js';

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

    it('keeps an optional credentials catalog on the server and does not log secrets', () => {
      const password = 'smtp-boot-pass-not-for-logs';
      const logger: LoggerService = {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      };
      const credentials = createMemoryCredentialCatalog({
        types: [
          {
            id: 'smtp',
            fields: [
              { name: 'host', secret: false },
              { name: 'password', secret: true },
            ],
          },
        ],
        resolve: () => ({ host: 'mail.test', password }),
      });
      credentials.bind({
        name: 'outbound-mail',
        typeId: 'smtp',
        ref: 'secret:smtp/outbound-mail#r1',
      });

      const server = createServer(makeServerConfig({ credentials, logger }));
      expect(server.credentials).toBe(credentials);
      expect(createServer(makeServerConfig()).credentials).toBeUndefined();

      const logged = JSON.stringify([
        logger.debug.mock.calls,
        logger.info.mock.calls,
        logger.warn.mock.calls,
        logger.error.mock.calls,
      ]);
      expect(logged).not.toContain(password);
    });

    it('wires a filesystem governed artifact store onto request dependencies without dropping credentials', () => {
      const password = 'smtp-boot-pass-not-for-logs';
      const logger: LoggerService = {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      };
      const credentials = createMemoryCredentialCatalog({
        types: [
          {
            id: 'smtp',
            fields: [
              { name: 'host', secret: false },
              { name: 'password', secret: true },
            ],
          },
        ],
        resolve: () => ({ host: 'mail.test', password }),
      });
      credentials.bind({
        name: 'outbound-mail',
        typeId: 'smtp',
        ref: 'secret:smtp/outbound-mail#r1',
      });
      const directory = mkdtempSync(join(tmpdir(), 'plumbus-server-artifacts-'));
      try {
        const server = createServer(
          makeServerConfig({ credentials, logger, artifactsDirectory: directory }),
        );
        expect(server.credentials).toBe(credentials);
        expect(server.artifacts).toBeDefined();
        const published = server.artifacts?.publish({
          kind: 'prompt',
          id: 'boot.prompt',
          body: 'Keep this text.',
        });
        expect(published?.digest).toMatch(/^[0-9a-f]{64}$/);
        const routeConfig = (registerAllRoutes as any).mock.calls.at(-1)?.[2];
        const deps = routeConfig?.createDependencies({
          userId: 'user-1',
          tenantId: 'tenant-1',
          roles: ['admin'],
          scopes: [],
          provider: 'test',
        });
        expect(deps.artifacts).toBe(server.artifacts);
        expect(JSON.stringify([logger.debug.mock.calls, logger.info.mock.calls])).not.toContain(
          password,
        );
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it('gives the request audit service the host onAuditWriteFailure hook', async () => {
      const { createAuditService } = await import('../../audit/service.js');
      const onAuditWriteFailure = vi.fn();
      createServer(makeServerConfig({ onAuditWriteFailure }));
      const routeConfig = (registerAllRoutes as any).mock.calls.at(-1)?.[2];
      (createAuditService as any).mockClear();
      routeConfig?.createDependencies({
        userId: 'user-1',
        tenantId: 'tenant-1',
        roles: ['admin'],
        scopes: [],
        provider: 'test',
      });
      expect(createAuditService).toHaveBeenCalledWith(
        expect.objectContaining({ onWriteFailure: onAuditWriteFailure }),
      );
    });

    it('leaves artifacts unwired when the default directory is absent', () => {
      const server = createServer(makeServerConfig());
      expect(server.artifacts).toBeUndefined();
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

    it('passes rejectActionsOverGet to route registration only when it is set', () => {
      createServer(makeServerConfig({ rejectActionsOverGet: true }));
      expect(vi.mocked(registerAllRoutes).mock.lastCall?.[2]).toMatchObject({
        rejectActionsOverGet: true,
      });
      createServer(makeServerConfig());
      expect(vi.mocked(registerAllRoutes).mock.lastCall?.[2]).not.toHaveProperty(
        'rejectActionsOverGet',
      );
    });

    it('uses custom port and host for start', async () => {
      const server = createServer(makeServerConfig({ port: 4000, host: '127.0.0.1' }));
      const address = await server.start();
      expect(address).toBe('http://127.0.0.1:4000');
    });

    it('refuses to listen without an explicit port', async () => {
      const server = createServer(makeServerConfig());
      await expect(server.start()).rejects.toThrow(/createServer\(\{ port \}\) is required/);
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

  describe('idempotency store warning', () => {
    function idempotentCapabilities() {
      const caps = new CapabilityRegistry();
      caps.register({
        name: 'createOrder',
        domain: 'shop',
        kind: 'action',
        description: 'd',
        input: {} as any,
        handler: async () => ({}),
        api: { idempotency: { required: true } },
      } as any);
      return caps;
    }
    const warning = expect.stringContaining('Idempotency-Key records are kept in process memory');

    it.each([
      'production',
      'staging',
    ] as const)('warns in %s when idempotent routes use the in-memory store', (environment) => {
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      createServer(
        makeServerConfig({
          config: makeConfig({ environment }),
          capabilities: idempotentCapabilities(),
          logger,
        }),
      );
      expect(logger.warn).toHaveBeenCalledWith(warning);
    });

    it('stays quiet with a database store, in development, or without idempotent routes', () => {
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const databaseStore = {
        kind: 'database',
        claim: vi.fn(),
        complete: vi.fn(),
        abort: vi.fn(),
      };
      createServer(
        makeServerConfig({
          config: makeConfig({ environment: 'production' }),
          capabilities: idempotentCapabilities(),
          idempotencyStore: databaseStore,
          logger,
        }),
      );
      createServer(makeServerConfig({ capabilities: idempotentCapabilities(), logger }));
      createServer(makeServerConfig({ config: makeConfig({ environment: 'production' }), logger }));
      expect(logger.warn).not.toHaveBeenCalledWith(warning);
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

    it('answers 503 shutting down once markShuttingDown is called, without probing the DB', async () => {
      const db = { execute: vi.fn(async () => [{ '?column?': 1 }]) };
      const server = createServer(makeServerConfig({ db: db as any }));
      const handler = ((server.app as any)._routes as Map<string, AnyFn>).get('/ready');
      const reply = { status: vi.fn().mockReturnThis() };
      expect(await handler?.({}, reply)).toEqual({ status: 'ready' });

      server.markShuttingDown?.();
      db.execute.mockClear();
      expect(await handler?.({}, reply)).toEqual({
        status: 'not_ready',
        reason: 'shutting down',
      });
      expect(reply.status).toHaveBeenCalledWith(503);
      expect(db.execute).not.toHaveBeenCalled();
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

      // A transport-level 4xx is a client mistake: the code names the condition, not
      // 'internal'.
      expect(reply.send).toHaveBeenCalledWith({
        error: { code: 'validation', message: 'bad request detail' },
      });
    });

    it('names a 415 unsupported media type in the Fastify error handler', async () => {
      const onProcessError = vi.fn(async () => {});
      const server = createServer(makeServerConfig({ onProcessError }));
      const handler = (server.app as { _errorHandler?: AnyFn })._errorHandler;

      const reply = {
        status: vi.fn().mockReturnThis(),
        send: vi.fn(),
      };
      const err = Object.assign(new Error('Unsupported Media Type'), { statusCode: 415 });
      await handler?.(err, { url: '/x', method: 'POST', ip: '127.0.0.1' }, reply);

      expect(reply.send).toHaveBeenCalledWith({
        error: { code: 'unsupported-media-type', message: 'Unsupported Media Type' },
      });
      // The process-error hook does not treat a client refusal as a server fault.
      expect(onProcessError).not.toHaveBeenCalled();
    });

    it('adds no request id hooks, Fastify id generator or error-body field by default', async () => {
      const { createFastify } = await import('../fastify.js');
      vi.mocked(createFastify).mockClear();
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
      const server = createServer(makeServerConfig({ logger }));
      const options = vi.mocked(createFastify).mock.calls[0]?.[0] as Record<string, unknown>;
      expect(options).not.toHaveProperty('genReqId');
      const hooks = vi.mocked(server.app.addHook).mock.calls as unknown as [string, AnyFn][];
      expect(hooks.some(([name]) => name === 'onSend')).toBe(false);

      const handler = (server.app as { _errorHandler?: AnyFn })._errorHandler;
      const reply = { status: vi.fn().mockReturnThis(), send: vi.fn() };
      const err = Object.assign(new Error('boom'), { statusCode: 500 });
      await handler?.(
        err,
        { url: '/x', method: 'GET', ip: '127.0.0.1', headers: { 'x-request-id': 'edge-req-0003' } },
        reply,
      );
      expect(reply.send).toHaveBeenCalledWith({
        error: { code: 'internal', message: GENERIC_INTERNAL_MESSAGE },
      });
      expect(logger.error.mock.calls[0]?.[1]).not.toHaveProperty('requestId');
    });

    it('under requestIds.expose, gives the error handler the proposed id, in body and log', async () => {
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
      const server = createServer(makeServerConfig({ logger, requestIds: { expose: true } }));
      const handler = (server.app as { _errorHandler?: AnyFn })._errorHandler;
      const reply = { status: vi.fn().mockReturnThis(), send: vi.fn() };
      const err = Object.assign(new Error('boom'), { statusCode: 500 });
      const request = {
        url: '/x',
        method: 'GET',
        ip: '127.0.0.1',
        headers: { 'x-request-id': 'edge-req-0003' },
      };
      await handler?.(err, request, reply);

      expect(reply.send.mock.calls[0]?.[0].error.requestId).toBe('edge-req-0003');
      expect(logger.error).toHaveBeenCalledWith(
        'Fastify error: boom',
        expect.objectContaining({ requestId: 'edge-req-0003' }),
      );
    });

    it('under requestIds.expose, wires one id into Fastify ids, header and error bodies', async () => {
      const { createFastify } = await import('../fastify.js');
      vi.mocked(createFastify).mockClear();
      const server = createServer(makeServerConfig({ requestIds: { expose: true } }));
      const options = vi.mocked(createFastify).mock.calls[0]?.[0] as {
        genReqId: (raw: unknown) => string;
      };
      const raw = { headers: { 'x-request-id': 'edge-req-0004' } };
      expect(options.genReqId(raw)).toBe('edge-req-0004');

      const hooks = vi.mocked(server.app.addHook).mock.calls as unknown as [string, AnyFn][];
      const onRequest = hooks.find(([name]) => name === 'onRequest')?.[1];
      const onSend = hooks.find(([name]) => name === 'onSend')?.[1];
      const reply = { header: vi.fn(), statusCode: 404 };
      await onRequest?.({ raw }, reply);
      expect(reply.header).toHaveBeenCalledWith('x-request-id', 'edge-req-0004');

      const sent = await onSend?.({ raw }, reply, JSON.stringify({ error: { code: 'not_found' } }));
      expect(JSON.parse(sent)).toEqual({
        error: { code: 'not_found', requestId: 'edge-req-0004' },
      });
      const ok = JSON.stringify({ data: 1 });
      expect(await onSend?.({ raw }, { ...reply, statusCode: 200 }, ok)).toBe(ok);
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

    it("asks once for simultaneous calls of one tenant, and never answers one tenant with another's overrides", async () => {
      let release: () => void = () => {};
      const waiting = new Promise<void>((resolve) => {
        release = resolve;
      });
      const resolver = vi.fn(async () => {
        await waiting;
        return { defaultModel: 'gpt-4o' };
      });
      createServer(
        makeServerConfig({
          config: makeConfig(makeAiConfig()),
          db: {} as any,
          resolveAiOverrides: resolver,
        }),
      );
      const routeConfigArg = (registerAllRoutes as any).mock.calls.at(-1)?.[2];
      const { ai } = routeConfigArg.createDependencies({
        userId: 'user-1',
        tenantId: 'tenant-1',
        roles: ['admin'],
        permissions: [],
      });
      const calls = ['tenant-1', 'tenant-1', 'tenant-2'].map((tenantId) =>
        ai.withContext({ tenantId }).generateWithUsage({ prompt: 'test', input: {} }),
      );
      await Promise.resolve();
      expect(resolver).toHaveBeenCalledTimes(2);
      release();
      await Promise.all(calls);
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
});
