import { describe, expect, it, vi } from 'vitest';
import type { AIProviderSlotConfig, PlumbusConfig } from '../../types/config.js';
import { loadConfig, loadPromptOverrides, validateConfig } from '../loader.js';

// ── Tests ──

describe('Config Loader', () => {
  describe('loadConfig', () => {
    it('loads development defaults when no env vars set', () => {
      const config = loadConfig({ env: {} });
      expect(config.environment).toBe('development');
      expect(config.database.host).toBe('localhost');
      expect(config.database.port).toBe(5432);
      expect(config.database.database).toBe('plumbus_dev');
      expect(config.database.user).toBe('postgres');
      expect(config.database.password).toBe('postgres');
      expect(config.database.poolSize).toBe(10);
      expect(config.execution?.transactionalOutbox).toBe(true);
    });

    it('audits successful queries unless PLUMBUS_AUDIT_SUCCESSFUL_QUERIES=false', () => {
      expect(loadConfig({ env: {} }).execution?.auditSuccessfulQueries).toBe(true);
      expect(
        loadConfig({ env: { PLUMBUS_AUDIT_SUCCESSFUL_QUERIES: 'false' } }).execution
          ?.auditSuccessfulQueries,
      ).toBe(false);
    });

    it('reads workers.flowConcurrency from PLUMBUS_FLOW_CONCURRENCY, unset by default', () => {
      expect(loadConfig({ env: {} }).workers?.flowConcurrency).toBeUndefined();
      expect(loadConfig({ env: { PLUMBUS_FLOW_CONCURRENCY: '4' } }).workers).toEqual({
        flowConcurrency: 4,
      });
      expect(
        loadConfig({ env: { PLUMBUS_FLOW_CONCURRENCY: '2', PLUMBUS_ENABLE_SCHEDULER: 'false' } })
          .workers,
      ).toEqual({ flowConcurrency: 2, enableScheduler: false });
    });

    it('reads flow lanes, the step history limit and the event outbox pump from env', () => {
      expect(
        loadConfig({
          env: {
            PLUMBUS_FLOW_RESERVED_UNTENANTED: '1',
            PLUMBUS_FLOW_MAX_PER_TENANT: '2',
            PLUMBUS_FLOW_MAX_PER_FLOW: '3',
            PLUMBUS_FLOW_TENANT_ORDER: 'fifo',
            PLUMBUS_FLOW_STEP_HISTORY_LIMIT: '200',
            PLUMBUS_EVENT_OUTBOX_PUMP: 'none',
          },
        }).workers,
      ).toEqual({
        flowLanes: { reservedUntenanted: 1, maxPerTenant: 2, maxPerFlow: 3, tenantOrder: 'fifo' },
        flowStepHistoryLimit: 200,
        eventOutboxPump: 'none',
      });
      // One of them alone turns lanes on with only that limit.
      expect(loadConfig({ env: { PLUMBUS_FLOW_MAX_PER_TENANT: '1' } }).workers).toEqual({
        flowLanes: { maxPerTenant: 1 },
      });
      for (const [variable, value] of [
        ['PLUMBUS_FLOW_RESERVED_UNTENANTED', '-1'],
        ['PLUMBUS_FLOW_MAX_PER_TENANT', '0'],
        ['PLUMBUS_FLOW_MAX_PER_FLOW', '1.5'],
        ['PLUMBUS_FLOW_TENANT_ORDER', 'random'],
        ['PLUMBUS_FLOW_STEP_HISTORY_LIMIT', 'all'],
        ['PLUMBUS_EVENT_OUTBOX_PUMP', 'off'],
      ] as const) {
        expect(() => loadConfig({ env: { [variable]: value } }), variable).toThrow(variable);
      }
    });

    it('reads workers.flowSkipDelaysUpToMs from PLUMBUS_FLOW_SKIP_DELAYS_UP_TO_MS, unset by default', () => {
      expect(loadConfig({ env: {} }).workers?.flowSkipDelaysUpToMs).toBeUndefined();
      expect(
        loadConfig({ env: { PLUMBUS_FLOW_SKIP_DELAYS_UP_TO_MS: '' } }).workers,
      ).toBeUndefined();
      expect(loadConfig({ env: { PLUMBUS_FLOW_SKIP_DELAYS_UP_TO_MS: '0' } }).workers).toEqual({
        flowSkipDelaysUpToMs: 0,
      });
      expect(loadConfig({ env: { PLUMBUS_FLOW_SKIP_DELAYS_UP_TO_MS: '250' } }).workers).toEqual({
        flowSkipDelaysUpToMs: 250,
      });
      for (const value of ['-1', '1.5', '1s', 'none', '2147483648']) {
        expect(
          () => loadConfig({ env: { PLUMBUS_FLOW_SKIP_DELAYS_UP_TO_MS: value } }),
          value,
        ).toThrow('PLUMBUS_FLOW_SKIP_DELAYS_UP_TO_MS');
      }
      expect(loadConfig({ env: {}, workers: { flowSkipDelaysUpToMs: 0 } }).workers).toEqual({
        flowSkipDelaysUpToMs: 0,
      });
      for (const flowSkipDelaysUpToMs of [-1, 0.5]) {
        expect(() => loadConfig({ env: {}, workers: { flowSkipDelaysUpToMs } })).toThrow(
          'Invalid configuration',
        );
      }
    });

    it('refuses a PLUMBUS_FLOW_CONCURRENCY that is not a whole number from 1 to 256', () => {
      for (const value of ['0', '-1', '1.5', 'four', '257']) {
        expect(() => loadConfig({ env: { PLUMBUS_FLOW_CONCURRENCY: value } })).toThrow(
          /PLUMBUS_FLOW_CONCURRENCY/,
        );
      }
    });

    it('reads the worker poll intervals and the outbox idle back-off from env', () => {
      expect(
        loadConfig({
          env: {
            PLUMBUS_OUTBOX_POLL_INTERVAL_MS: '5000',
            PLUMBUS_OUTBOX_IDLE_BACKOFF_MAX_MS: '0',
            PLUMBUS_FLOW_POLL_INTERVAL_MS: '2000',
            PLUMBUS_SCHEDULER_POLL_INTERVAL_MS: '120000',
          },
        }).workers,
      ).toEqual({
        outboxPollIntervalMs: 5000,
        outboxIdleBackoffMaxMs: 0,
        flowPollIntervalMs: 2000,
        schedulerPollIntervalMs: 120000,
      });
      expect(loadConfig({ env: {} }).workers).toBeUndefined();
      for (const [variable, value] of [
        ['PLUMBUS_OUTBOX_POLL_INTERVAL_MS', '0'],
        ['PLUMBUS_FLOW_POLL_INTERVAL_MS', '1s'],
        ['PLUMBUS_SCHEDULER_POLL_INTERVAL_MS', '2147483648'],
        ['PLUMBUS_OUTBOX_IDLE_BACKOFF_MAX_MS', '-5'],
      ] as const) {
        expect(() => loadConfig({ env: { [variable]: value } })).toThrow(variable);
      }
    });

    it('accepts the worker poll intervals as config overrides and refuses bad ones', () => {
      expect(
        loadConfig({
          env: {},
          workers: { outboxPollIntervalMs: 250, outboxIdleBackoffMaxMs: 30_000 },
        }).workers,
      ).toEqual({ outboxPollIntervalMs: 250, outboxIdleBackoffMaxMs: 30_000 });
      expect(() => loadConfig({ env: {}, workers: { outboxPollIntervalMs: 0 } })).toThrow();
      expect(() => loadConfig({ env: {}, workers: { flowPollIntervalMs: 1.5 } })).toThrow();
      expect(() => loadConfig({ env: {}, workers: { outboxIdleBackoffMaxMs: -1 } })).toThrow();
    });

    it('accepts workers.flowConcurrency as a config override and refuses a bad one', () => {
      expect(loadConfig({ env: {}, workers: { flowConcurrency: 3 } }).workers).toEqual({
        flowConcurrency: 3,
      });
      expect(() => loadConfig({ env: {}, workers: { flowConcurrency: 0 } })).toThrow();
      expect(() => loadConfig({ env: {}, workers: { flowConcurrency: 2.5 } })).toThrow();
    });

    it('disables transactional outbox when PLUMBUS_TRANSACTIONAL_OUTBOX=false', () => {
      const config = loadConfig({ env: { PLUMBUS_TRANSACTIONAL_OUTBOX: 'false' } });
      expect(config.execution?.transactionalOutbox).toBe(false);
    });

    it('uses PLUMBUS_ENV for environment', () => {
      const config = loadConfig({ env: { PLUMBUS_ENV: 'staging' } });
      expect(config.environment).toBe('staging');
    });

    it('falls back to NODE_ENV when PLUMBUS_ENV is not set', () => {
      const config = loadConfig({ env: { NODE_ENV: 'production' } });
      expect(config.environment).toBe('production');
    });

    it('prefers PLUMBUS_ENV over NODE_ENV', () => {
      const config = loadConfig({
        env: { PLUMBUS_ENV: 'staging', NODE_ENV: 'production' },
      });
      expect(config.environment).toBe('staging');
    });

    it('allows environment override via options', () => {
      const config = loadConfig({
        environment: 'production',
        env: { PLUMBUS_ENV: 'development' },
      });
      expect(config.environment).toBe('production');
    });

    it('reads database config from env vars', () => {
      const config = loadConfig({
        env: {
          DATABASE_HOST: 'db.example.com',
          DATABASE_PORT: '5433',
          DATABASE_NAME: 'mydb',
          DATABASE_USER: 'admin',
          DATABASE_PASSWORD: 'secret123',
          DATABASE_SSL: 'true',
          DATABASE_POOL_SIZE: '10',
        },
      });
      expect(config.database.host).toBe('db.example.com');
      expect(config.database.port).toBe(5433);
      expect(config.database.database).toBe('mydb');
      expect(config.database.user).toBe('admin');
      expect(config.database.password).toBe('secret123');
      expect(config.database.ssl).toBe(true);
      expect(config.database.poolSize).toBe(10);
    });

    it('supports PG* env var aliases', () => {
      const config = loadConfig({
        env: {
          PGHOST: 'pg.example.com',
          PGPORT: '5434',
          PGDATABASE: 'pgdb',
          PGUSER: 'pgadmin',
          PGPASSWORD: 'pgpass',
        },
      });
      expect(config.database.host).toBe('pg.example.com');
      expect(config.database.port).toBe(5434);
      expect(config.database.database).toBe('pgdb');
      expect(config.database.user).toBe('pgadmin');
      expect(config.database.password).toBe('pgpass');
    });

    it('prefers DATABASE_* over PG* aliases', () => {
      const config = loadConfig({
        env: {
          DATABASE_HOST: 'primary',
          PGHOST: 'secondary',
        },
      });
      expect(config.database.host).toBe('primary');
    });

    it('supports DB_* env var aliases (scaffold-generated)', () => {
      const config = loadConfig({
        env: {
          DB_HOST: 'db.scaffold.com',
          DB_PORT: '5435',
          DB_NAME: 'scaffold_db',
          DB_USER: 'scaffolduser',
          DB_PASSWORD: 'scaffoldpass',
        },
      });
      expect(config.database.host).toBe('db.scaffold.com');
      expect(config.database.port).toBe(5435);
      expect(config.database.database).toBe('scaffold_db');
      expect(config.database.user).toBe('scaffolduser');
      expect(config.database.password).toBe('scaffoldpass');
    });

    it('prefers DATABASE_* over DB_* aliases', () => {
      const config = loadConfig({
        env: {
          DATABASE_HOST: 'full-form',
          DB_HOST: 'short-form',
        },
      });
      expect(config.database.host).toBe('full-form');
    });

    it('enables SSL in production by default', () => {
      const config = loadConfig({
        environment: 'production',
        env: {},
      });
      expect(config.database.ssl).toBe(true);
    });

    it('lets DATABASE_SSL=false turn SSL off in production, for a Postgres without TLS', () => {
      expect(
        loadConfig({ environment: 'production', env: { DATABASE_SSL: 'false' } }).database.ssl,
      ).toBe(false);
      expect(
        loadConfig({ environment: 'production', env: { DATABASE_SSL: 'true' } }).database.ssl,
      ).toBe(true);
      expect(loadConfig({ environment: 'development', env: {} }).database.ssl).toBe(false);
    });

    it('keeps the driver default pool size of 10 in every environment when unset', () => {
      expect(loadConfig({ environment: 'production', env: {} }).database.poolSize).toBe(10);
      expect(loadConfig({ environment: 'staging', env: {} }).database.poolSize).toBe(10);
    });

    it('refuses a pool size that is not a whole number of at least 1', () => {
      for (const value of ['0', '-3', 'many']) {
        const config = loadConfig({ env: { DATABASE_POOL_SIZE: value } });
        expect(validateConfig(config).errors).toContain(
          'database.poolSize (DATABASE_POOL_SIZE) must be a whole number of at least 1',
        );
      }
      expect(validateConfig(loadConfig({ env: { DATABASE_POOL_SIZE: '7' } })).errors).toEqual([]);
    });

    it('leaves the server-side session timeouts unset by default', () => {
      const config = loadConfig({ env: {} });
      expect(config.database).not.toHaveProperty('statementTimeoutMs');
      expect(config.database).not.toHaveProperty('idleInTransactionTimeoutMs');
    });

    it('reads the session timeouts from env vars', () => {
      const config = loadConfig({
        env: {
          DATABASE_STATEMENT_TIMEOUT_MS: '30000',
          DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS: '60000',
        },
      });
      expect(config.database.statementTimeoutMs).toBe(30000);
      expect(config.database.idleInTransactionTimeoutMs).toBe(60000);
      expect(validateConfig(config).errors).toEqual([]);
    });

    it('turns prepared statements on only with DATABASE_PREPARED_STATEMENTS=true', () => {
      const read = (value?: string) =>
        loadConfig({ env: { DATABASE_PREPARED_STATEMENTS: value } }).database.preparedStatements;
      expect([read(), read('false'), read('true')]).toEqual([undefined, false, true]);
    });

    it('refuses a session timeout that is not a whole number of milliseconds', () => {
      for (const value of ['0', '-5', '1.5', 'soon', '2147483648']) {
        const config = loadConfig({
          env: {
            DATABASE_STATEMENT_TIMEOUT_MS: value,
            DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS: value,
          },
        });
        expect(validateConfig(config).errors).toEqual(
          expect.arrayContaining([
            expect.stringContaining('database.statementTimeoutMs (DATABASE_STATEMENT_TIMEOUT_MS)'),
            expect.stringContaining(
              'database.idleInTransactionTimeoutMs (DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS)',
            ),
          ]),
        );
      }
    });

    it('reads queue config from env vars', () => {
      const config = loadConfig({
        env: {
          QUEUE_HOST: 'redis.example.com',
          QUEUE_PORT: '6380',
          QUEUE_PASSWORD: 'redispass',
          QUEUE_PREFIX: 'myapp:',
        },
      });
      expect(config.queue.host).toBe('redis.example.com');
      expect(config.queue.port).toBe(6380);
      expect(config.queue.password).toBe('redispass');
      expect(config.queue.prefix).toBe('myapp:');
    });

    it('supports REDIS_* env var aliases for queue', () => {
      const config = loadConfig({
        env: {
          REDIS_HOST: 'redis2.example.com',
          REDIS_PORT: '6381',
          REDIS_PASSWORD: 'redispass2',
        },
      });
      expect(config.queue.host).toBe('redis2.example.com');
      expect(config.queue.port).toBe(6381);
      expect(config.queue.password).toBe('redispass2');
    });

    it('defaults queue prefix to plumbus:{environment}', () => {
      const config = loadConfig({ env: {} });
      expect(config.queue.prefix).toBe('plumbus:development');
    });

    it('returns undefined for AI when no AI env vars set', () => {
      const config = loadConfig({ env: {} });
      expect(config.ai).toBeUndefined();
    });

    it('loads AI config when both provider and apiKey are set', () => {
      const config = loadConfig({
        env: {
          AI_PROVIDER: 'openai',
          AI_API_KEY: 'sk-test',
          AI_MODEL: 'gpt-4',
          AI_BASE_URL: 'https://api.openai.com',
          AI_MAX_TOKENS: '4096',
          AI_DAILY_COST_LIMIT: '10.5',
        },
      });
      expect(config.ai).toBeDefined();
      expect(config.ai?.provider).toBe('openai');
      expect(config.ai?.apiKey).toBe('sk-test');
      expect(config.ai?.model).toBe('gpt-4');
      expect(config.ai?.baseUrl).toBe('https://api.openai.com');
      expect(config.ai?.maxTokensPerRequest).toBe(4096);
      expect(config.ai?.dailyCostLimit).toBe(10.5);
    });

    it('returns undefined for AI when only provider set (no key)', () => {
      const config = loadConfig({ env: { AI_PROVIDER: 'openai' } });
      expect(config.ai).toBeUndefined();
    });

    it('reads auth config from env vars', () => {
      const config = loadConfig({
        env: {
          AUTH_PROVIDER: 'auth0',
          AUTH_ISSUER: 'https://issuer.example.com',
          AUTH_AUDIENCE: 'https://api.example.com',
          AUTH_JWKS_URI: 'https://issuer.example.com/.well-known/jwks.json',
          AUTH_SECRET: 'my-secret',
        },
      });
      expect(config.auth.provider).toBe('auth0');
      expect(config.auth.issuer).toBe('https://issuer.example.com');
      expect(config.auth.audience).toBe('https://api.example.com');
      expect(config.auth.jwksUri).toBe('https://issuer.example.com/.well-known/jwks.json');
      expect(config.auth.secret).toBe('my-secret');
    });

    it('does not inject an authentication secret in development', () => {
      const config = loadConfig({ env: {} });
      expect(config.auth.secret).toBeUndefined();
    });

    it('does not default auth secret in production', () => {
      const config = loadConfig({ environment: 'production', env: {} });
      expect(config.auth.secret).toBeUndefined();
    });

    it('parses compliance profiles from comma-separated env var', () => {
      const config = loadConfig({
        env: { PLUMBUS_COMPLIANCE_PROFILES: 'hipaa,gdpr,sox' },
      });
      expect(config.complianceProfiles).toEqual(['hipaa', 'gdpr', 'sox']);
    });

    it('trims whitespace from compliance profiles', () => {
      const config = loadConfig({
        env: { PLUMBUS_COMPLIANCE_PROFILES: ' hipaa , gdpr ' },
      });
      expect(config.complianceProfiles).toEqual(['hipaa', 'gdpr']);
    });

    it('returns undefined compliance profiles when env var not set', () => {
      const config = loadConfig({ env: {} });
      expect(config.complianceProfiles).toBeUndefined();
    });
  });

  describe('validateConfig', () => {
    function makeValidConfig(overrides?: Partial<PlumbusConfig>): PlumbusConfig {
      return {
        environment: 'development',
        database: {
          host: 'localhost',
          port: 5432,
          database: 'plumbus_dev',
          user: 'postgres',
          password: 'postgres',
        },
        queue: { host: 'localhost', port: 6379, prefix: 'plumbus:dev' },
        auth: { provider: 'jwt', secret: 'test-signing-secret-at-least-32-characters' },
        ...overrides,
      };
    }

    it('returns valid for a complete dev config', () => {
      const result = validateConfig(makeValidConfig());
      expect(result.valid).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    it('errors when database host is empty', () => {
      const result = validateConfig(
        makeValidConfig({
          database: { host: '', port: 5432, database: 'db', user: 'u', password: 'p' },
        }),
      );
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('database.host is required');
    });

    it('errors when database name is empty', () => {
      const result = validateConfig(
        makeValidConfig({
          database: { host: 'h', port: 5432, database: '', user: 'u', password: 'p' },
        }),
      );
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('database.database is required');
    });

    it('errors when database user is empty', () => {
      const result = validateConfig(
        makeValidConfig({
          database: { host: 'h', port: 5432, database: 'db', user: '', password: 'p' },
        }),
      );
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('database.user is required');
    });

    it('errors in production when database password is empty', () => {
      const result = validateConfig(
        makeValidConfig({
          environment: 'production',
          database: { host: 'h', port: 5432, database: 'db', user: 'u', password: '', ssl: true },
          auth: { provider: 'jwt', secret: 'production-signing-secret-at-least-32-characters' },
        }),
      );
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('database.password is required in production');
    });

    it('refuses workers.flowSkipDelaysUpToMs in production only', () => {
      const production = makeValidConfig({
        environment: 'production',
        database: { host: 'h', port: 5432, database: 'db', user: 'u', password: 'p', ssl: true },
        auth: { provider: 'jwt', secret: 'production-signing-secret-at-least-32-characters' },
      });
      expect(validateConfig(production).valid).toBe(true);
      const skipping = validateConfig({ ...production, workers: { flowSkipDelaysUpToMs: 0 } });
      expect(skipping.valid).toBe(false);
      expect(skipping.errors).toContain(
        'workers.flowSkipDelaysUpToMs (PLUMBUS_FLOW_SKIP_DELAYS_UP_TO_MS) must not be set in production: it skips flow delay steps',
      );
      for (const environment of ['development', 'staging'] as const) {
        expect(
          validateConfig({
            ...makeValidConfig({ environment }),
            workers: { flowSkipDelaysUpToMs: 0 },
          }).valid,
          environment,
        ).toBe(true);
      }
    });

    it('warns in production when SSL is disabled', () => {
      const result = validateConfig(
        makeValidConfig({
          environment: 'production',
          database: { host: 'h', port: 5432, database: 'db', user: 'u', password: 'p', ssl: false },
          auth: { provider: 'jwt', secret: 'production-signing-secret-at-least-32-characters' },
        }),
      );
      expect(result.warnings).toContain('database.ssl should be enabled in production');
    });

    it('errors in production when auth secret is development-secret', () => {
      const result = validateConfig(
        makeValidConfig({
          environment: 'production',
          database: { host: 'h', port: 5432, database: 'db', user: 'u', password: 'p', ssl: true },
          auth: { provider: 'jwt', secret: 'development-secret' },
        }),
      );
      expect(result.errors).toContain('auth.secret must be changed from default in production');
    });

    it('errors in production when no auth secret or jwksUri', () => {
      const result = validateConfig(
        makeValidConfig({
          environment: 'production',
          database: { host: 'h', port: 5432, database: 'db', user: 'u', password: 'p', ssl: true },
          auth: { provider: 'jwt' },
        }),
      );
      expect(result.errors).toContain('auth.secret or auth.jwksUri is required in production');
    });

    it('warns in production when auth provider is custom without secret', () => {
      const result = validateConfig(
        makeValidConfig({
          environment: 'production',
          database: { host: 'h', port: 5432, database: 'db', user: 'u', password: 'p', ssl: true },
          auth: { provider: 'custom' },
        }),
      );
      expect(result.warnings).toContain(
        "auth.provider is 'custom' — the server must supply an authAdapter or authenticationRuntime",
      );
      expect(result.errors).not.toContain('auth.secret or auth.jwksUri is required in production');
    });

    it('valid in production with jwksUri and no secret', () => {
      const result = validateConfig(
        makeValidConfig({
          environment: 'production',
          database: { host: 'h', port: 5432, database: 'db', user: 'u', password: 'p', ssl: true },
          auth: { provider: 'auth0', jwksUri: 'https://example.com/.well-known/jwks.json' },
        }),
      );
      expect(result.valid).toBe(true);
    });

    it('errors when AI config has no apiKey', () => {
      const result = validateConfig(
        makeValidConfig({
          ai: { provider: 'openai', apiKey: '' },
        }),
      );
      expect(result.errors).toContain('ai.apiKey is required when AI is configured');
    });

    it('errors when AI config has no provider', () => {
      const result = validateConfig(
        makeValidConfig({
          ai: { provider: '', apiKey: 'sk-test' },
        }),
      );
      expect(result.errors).toContain('ai.provider is required when AI is configured');
    });

    it('valid when AI is not configured (undefined)', () => {
      const result = validateConfig(makeValidConfig());
      expect(result.valid).toBe(true);
    });

    it('returns multiple errors when config has multiple issues', () => {
      const result = validateConfig(
        makeValidConfig({
          environment: 'production',
          database: { host: '', port: 5432, database: '', user: '', password: '', ssl: false },
          auth: { provider: 'jwt', secret: 'development-secret' },
        }),
      );
      expect(result.valid).toBe(false);
      expect(result.errors.length).toBeGreaterThanOrEqual(3);
    });
  });

  describe('loadPromptOverrides', () => {
    it('should return undefined when no PROMPT_ env vars exist', () => {
      const result = loadPromptOverrides({});
      expect(result).toBeUndefined();
    });

    it('should parse PROMPT_{NAME}_MODEL env var', () => {
      const result = loadPromptOverrides({
        PROMPT_WRITER_MODEL: 'claude-sonnet-4-20250514',
      });
      expect(result).toEqual({
        writer: { model: 'claude-sonnet-4-20250514' },
      });
    });

    it('should parse PROMPT_{NAME}_PROVIDER env var', () => {
      const result = loadPromptOverrides({
        PROMPT_WRITER_PROVIDER: 'anthropic',
      });
      expect(result).toEqual({
        writer: { provider: 'anthropic' },
      });
    });

    it('should parse PROMPT_{NAME}_TEMPERATURE env var', () => {
      const result = loadPromptOverrides({
        PROMPT_WRITER_TEMPERATURE: '0.7',
      });
      expect(result).toEqual({
        writer: { temperature: 0.7 },
      });
    });

    it('should parse PROMPT_{NAME}_MAX_TOKENS env var', () => {
      const result = loadPromptOverrides({
        PROMPT_WRITER_MAX_TOKENS: '4096',
      });
      expect(result).toEqual({
        writer: { maxTokens: 4096 },
      });
    });

    it('should parse PROMPT_{NAME}_TIMEOUT_MS env var', () => {
      const result = loadPromptOverrides({
        PROMPT_WRITER_TIMEOUT_MS: '900000',
      });
      expect(result).toEqual({
        writer: { timeoutMs: 900_000 },
      });
    });

    it('should combine multiple fields for same prompt', () => {
      const result = loadPromptOverrides({
        PROMPT_WRITER_PROVIDER: 'anthropic',
        PROMPT_WRITER_MODEL: 'claude-sonnet-4-20250514',
        PROMPT_WRITER_TEMPERATURE: '0.5',
        PROMPT_WRITER_MAX_TOKENS: '2048',
      });
      expect(result).toEqual({
        writer: {
          provider: 'anthropic',
          model: 'claude-sonnet-4-20250514',
          temperature: 0.5,
          maxTokens: 2048,
        },
      });
    });

    it('should handle multiple prompt overrides', () => {
      const result = loadPromptOverrides({
        PROMPT_WRITER_MODEL: 'gpt-4o',
        PROMPT_ANALYZER_MODEL: 'claude-sonnet-4-20250514',
        PROMPT_ANALYZER_PROVIDER: 'anthropic',
      });
      expect(result).toEqual({
        writer: { model: 'gpt-4o' },
        analyzer: { provider: 'anthropic', model: 'claude-sonnet-4-20250514' },
      });
    });

    it('should handle multi-word prompt names with underscores', () => {
      const result = loadPromptOverrides({
        PROMPT_WRITE_CHAPTER_MODEL: 'gpt-4o-mini',
      });
      expect(result).toEqual({
        write_chapter: { model: 'gpt-4o-mini' },
      });
    });

    it('should ignore non-PROMPT_ env vars', () => {
      const result = loadPromptOverrides({
        AI_DEFAULT_MODEL: 'gpt-4o',
        DATABASE_URL: 'postgres://localhost',
        PROMPT_WRITER_MODEL: 'gpt-4o',
      });
      expect(result).toEqual({
        writer: { model: 'gpt-4o' },
      });
    });

    it('should lowercase the prompt name key', () => {
      const result = loadPromptOverrides({
        PROMPT_WRITER_MODEL: 'gpt-4o',
      });
      expect(Object.keys(result ?? {})).toEqual(['writer']);
    });

    it.each([
      'abc',
      '-5',
      '0',
      '1.5',
      '30s',
      '2147483648',
    ])('rejects PROMPT_{NAME}_TIMEOUT_MS=%s, naming the variable', (value) => {
      expect(() => loadPromptOverrides({ PROMPT_WRITER_TIMEOUT_MS: value })).toThrow(
        `Invalid PROMPT_WRITER_TIMEOUT_MS="${value}": expected a whole number of milliseconds from 1 to 2147483647`,
      );
    });

    it('accepts PROMPT_{NAME}_TIMEOUT_MS at both ends of its range', () => {
      expect(
        loadPromptOverrides({ PROMPT_A_TIMEOUT_MS: '1', PROMPT_B_TIMEOUT_MS: '2147483647' }),
      ).toEqual({ a: { timeoutMs: 1 }, b: { timeoutMs: 2_147_483_647 } });
    });

    it.each([
      'abc',
      '0',
      '-1',
      '1.5',
      '4k',
    ])('rejects PROMPT_{NAME}_MAX_TOKENS=%s, naming the variable', (value) => {
      expect(() => loadPromptOverrides({ PROMPT_WRITER_MAX_TOKENS: value })).toThrow(
        `Invalid PROMPT_WRITER_MAX_TOKENS="${value}": expected a whole number of tokens, at least 1`,
      );
    });

    it.each([
      'abc',
      'NaN',
      '-0.1',
      '2.5',
    ])('rejects PROMPT_{NAME}_TEMPERATURE=%s, naming the variable', (value) => {
      expect(() => loadPromptOverrides({ PROMPT_WRITER_TEMPERATURE: value })).toThrow(
        `Invalid PROMPT_WRITER_TEMPERATURE="${value}": expected a number from 0 to 2`,
      );
    });

    it('accepts PROMPT_{NAME}_TEMPERATURE from 0 to 2', () => {
      expect(
        loadPromptOverrides({
          PROMPT_A_TEMPERATURE: '0',
          PROMPT_B_TEMPERATURE: '.5',
          PROMPT_C_TEMPERATURE: '2',
        }),
      ).toEqual({ a: { temperature: 0 }, b: { temperature: 0.5 }, c: { temperature: 2 } });
    });

    it('treats an empty numeric PROMPT_{NAME}_* value as unset', () => {
      const result = loadPromptOverrides({
        PROMPT_WRITER_MODEL: 'gpt-4o',
        PROMPT_WRITER_TIMEOUT_MS: '',
        PROMPT_WRITER_MAX_TOKENS: ' ',
        PROMPT_WRITER_TEMPERATURE: '',
      });
      expect(result?.writer).toEqual({ model: 'gpt-4o' });
    });
  });

  describe('loadConfig with multi-provider and prompt overrides', () => {
    it('fails to load when a PROMPT_{NAME}_TIMEOUT_MS is not a usable timeout', () => {
      expect(() =>
        loadConfig({
          environment: 'development',
          env: {
            AI_DEFAULT_PROVIDER: 'openai',
            AI_OPENAI_API_KEY: 'sk-test',
            PROMPT_REPORT_DRAFT_TIMEOUT_MS: '15m',
          },
        }),
      ).toThrow('Invalid PROMPT_REPORT_DRAFT_TIMEOUT_MS="15m"');
    });

    it('should include defaultModel from AI_DEFAULT_MODEL', () => {
      const config = loadConfig({
        environment: 'development',
        env: {
          AI_DEFAULT_PROVIDER: 'openai',
          AI_DEFAULT_MODEL: 'gpt-4o-mini',
          AI_OPENAI_API_KEY: 'sk-test',
        },
      });
      expect(config.aiProviders?.defaultModel).toBe('gpt-4o-mini');
    });

    it('should include prompt overrides from PROMPT_ env vars', () => {
      const config = loadConfig({
        environment: 'development',
        env: {
          AI_DEFAULT_PROVIDER: 'openai',
          AI_OPENAI_API_KEY: 'sk-test',
          PROMPT_WRITER_MODEL: 'claude-sonnet-4-20250514',
          PROMPT_WRITER_PROVIDER: 'anthropic',
        },
      });
      expect(config.aiProviders?.promptOverrides).toEqual({
        writer: { model: 'claude-sonnet-4-20250514', provider: 'anthropic' },
      });
    });

    it('ignores unsupported AI_*_API_KEY env vars (openai, anthropic, bedrock are supported)', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const config = loadConfig({
        environment: 'development',
        env: {
          AI_DEFAULT_PROVIDER: 'openai',
          AI_OPENAI_API_KEY: 'sk-test',
          AI_OLLAMA_API_KEY: 'ollama-key',
        },
      });
      expect(config.aiProviders?.providers).toEqual({
        openai: expect.objectContaining({ provider: 'openai' }),
      });
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('AI_OLLAMA_API_KEY'));
      warnSpy.mockRestore();
    });

    it('loads bedrock from AI_BEDROCK_REGION without an API key', () => {
      const config = loadConfig({
        environment: 'development',
        env: {
          AI_DEFAULT_PROVIDER: 'bedrock',
          AI_BEDROCK_REGION: 'us-east-1',
          AI_BEDROCK_MODEL: 'anthropic.claude-haiku-4-5-20251001-v1:0',
          AI_BEDROCK_PRICING_FILE: '/config/bedrock-pricing.json',
        },
      });
      expect(config.aiProviders?.providers.bedrock).toEqual(
        expect.objectContaining({
          provider: 'bedrock',
          region: 'us-east-1',
          model: 'anthropic.claude-haiku-4-5-20251001-v1:0',
          pricingFilePath: '/config/bedrock-pricing.json',
        }),
      );
      // Bedrock has no API key, but the slot still carries one so that
      // `AIProviderConfig.apiKey` stays a required `string` for readers of
      // `config.ai` / `config.aiProviders.providers[...]`.
      expect(config.aiProviders?.providers.bedrock?.apiKey).toBe('');
    });

    it('keeps apiKey a required string on provider config (no consumer widening)', () => {
      const config = loadConfig({
        environment: 'development',
        env: {
          AI_PROVIDER: 'openai',
          AI_API_KEY: 'sk-test',
          AI_DEFAULT_PROVIDER: 'openai',
          AI_OPENAI_API_KEY: 'sk-test',
        },
      });

      // Consumer bootstrap does `createOpenAIAdapter({ apiKey: config.ai.apiKey })`,
      // which only compiles while apiKey is `string`. These assignments fail
      // typecheck if the field is ever widened to `string | undefined`.
      if (config.ai) {
        const legacyKey: string = config.ai.apiKey;
        expect(legacyKey).toBe('sk-test');
      }
      const slot = config.aiProviders?.providers.openai;
      if (slot) {
        const slotKey: string = slot.apiKey;
        expect(slotKey).toBe('sk-test');
      }

      // …while a hand-built slot for a keyless provider needs no placeholder.
      const bedrockSlot: AIProviderSlotConfig = { provider: 'bedrock', region: 'us-east-1' };
      expect(bedrockSlot.apiKey).toBeUndefined();
    });

    it('should include both defaultModel and promptOverrides together', () => {
      const config = loadConfig({
        environment: 'development',
        env: {
          AI_DEFAULT_PROVIDER: 'openai',
          AI_DEFAULT_MODEL: 'gpt-4o',
          AI_OPENAI_API_KEY: 'sk-test',
          AI_ANTHROPIC_API_KEY: 'sk-ant-test',
          PROMPT_ANALYZER_PROVIDER: 'anthropic',
          PROMPT_ANALYZER_MODEL: 'claude-sonnet-4-20250514',
        },
      });
      expect(config.aiProviders?.defaultModel).toBe('gpt-4o');
      expect(config.aiProviders?.promptOverrides).toEqual({
        analyzer: { provider: 'anthropic', model: 'claude-sonnet-4-20250514' },
      });
    });

    it('skips provider slots whose API key is an empty placeholder line', () => {
      // A dotenv line like `AI_ANTHROPIC_API_KEY=` (present but empty, often
      // alongside a leftover model var) must not produce a provider slot —
      // createProviderAdapter validates keys at boot and would crash the
      // worker on a slot that was never really configured.
      const config = loadConfig({
        environment: 'development',
        env: {
          AI_DEFAULT_PROVIDER: 'openai',
          AI_OPENAI_API_KEY: 'sk-test',
          AI_ANTHROPIC_API_KEY: '',
          AI_ANTHROPIC_MODEL: 'claude-sonnet-4-20250514',
        },
      });
      expect(Object.keys(config.aiProviders?.providers ?? {})).toEqual(['openai']);
    });

    it('loads AI security config from env vars', () => {
      const config = loadConfig({
        environment: 'development',
        env: {
          AI_DEFAULT_PROVIDER: 'openai',
          AI_OPENAI_API_KEY: 'sk-test',
          AI_SECURITY_MODE: 'block',
          AI_SECURITY_WARN_THRESHOLD: 'personal',
        },
      });
      expect(config.aiProviders?.security).toEqual({
        mode: 'block',
        warnThreshold: 'personal',
        redactThreshold: undefined,
      });
    });

    it('loads the AI_PROMPT_CACHE default into both AI config shapes', () => {
      const env = {
        AI_PROVIDER: 'anthropic',
        AI_API_KEY: 'sk-ant-test',
        AI_DEFAULT_PROVIDER: 'anthropic',
        AI_ANTHROPIC_API_KEY: 'sk-ant-test',
      };
      const on = loadConfig({
        environment: 'development',
        env: { ...env, AI_PROMPT_CACHE: 'true' },
      });
      expect(on.ai?.cache).toBe(true);
      expect(on.aiProviders?.cache).toBe(true);

      const sections = loadConfig({
        environment: 'development',
        env: { ...env, AI_PROMPT_CACHE: 'system, messages' },
      });
      expect(sections.aiProviders?.cache).toEqual({ system: true, messages: true });

      expect(loadConfig({ environment: 'development', env }).aiProviders?.cache).toBeUndefined();
    });

    it('ignores an invalid AI_PROMPT_CACHE value with a warning', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const config = loadConfig({
        environment: 'development',
        env: {
          AI_DEFAULT_PROVIDER: 'anthropic',
          AI_ANTHROPIC_API_KEY: 'sk-ant-test',
          AI_PROMPT_CACHE: 'system,history',
        },
      });
      expect(config.aiProviders?.cache).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('AI_PROMPT_CACHE'));
      warn.mockRestore();
    });

    it('ignores invalid AI_SECURITY_WARN_THRESHOLD values', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const config = loadConfig({
        environment: 'development',
        env: {
          AI_DEFAULT_PROVIDER: 'openai',
          AI_OPENAI_API_KEY: 'sk-test',
          AI_SECURITY_WARN_THRESHOLD: 'not-a-classification',
        },
      });
      expect(config.aiProviders?.security?.warnThreshold).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('AI_SECURITY_WARN_THRESHOLD'));
      warn.mockRestore();
    });
  });
});

describe('read ceiling and capability transaction settings', () => {
  it('defaults: 1000 rows, warn; lazy transactions with a 10 s wait', () => {
    const config = loadConfig({ env: {} });
    expect(config.data).toEqual({ readCeiling: 1000, readCeilingMode: 'warn' });
    expect(config.execution).toMatchObject({
      transactionBegin: 'lazy',
      transactionAcquireTimeoutMs: 10_000,
    });
  });

  it('reads them from the environment', () => {
    const config = loadConfig({
      env: {
        PLUMBUS_READ_CEILING: '250',
        PLUMBUS_READ_CEILING_MODE: 'error',
        PLUMBUS_TRANSACTION_BEGIN: 'eager',
        PLUMBUS_TRANSACTION_ACQUIRE_TIMEOUT_MS: '0',
      },
    });
    expect(config.data).toEqual({ readCeiling: 250, readCeilingMode: 'error' });
    expect(config.execution).toMatchObject({
      transactionBegin: 'eager',
      transactionAcquireTimeoutMs: 0,
    });
  });

  it('fails startup on a value it cannot use', () => {
    for (const env of [
      { PLUMBUS_READ_CEILING: '0' },
      { PLUMBUS_READ_CEILING: 'many' },
      { PLUMBUS_READ_CEILING_MODE: 'loud' },
      { PLUMBUS_TRANSACTION_BEGIN: 'later' },
      { PLUMBUS_TRANSACTION_ACQUIRE_TIMEOUT_MS: '-5' },
    ]) {
      expect(() => loadConfig({ env })).toThrow();
    }
    expect(() => loadConfig({ env: {}, data: { readCeilingMode: 'loud' as never } })).toThrow();
    expect(() => loadConfig({ env: {}, execution: { transactionBegin: 'x' as never } })).toThrow();
  });

  it('validateConfig reports invalid values set in code', () => {
    const base = loadConfig({ env: {} });
    const result = validateConfig({
      ...base,
      data: { readCeiling: 0 },
      execution: { ...base.execution, transactionAcquireTimeoutMs: -1 },
    });
    expect(result.errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining('data.readCeiling'),
        expect.stringContaining('execution.transactionAcquireTimeoutMs'),
      ]),
    );
  });
});
