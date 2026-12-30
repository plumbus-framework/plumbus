import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadAppConfig, loadConfig } from '../index.js';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function fixture(content: string) {
  const root = await mkdtemp(join(tmpdir(), 'plumbus-config-'));
  directories.push(root);
  await mkdir(join(root, 'config'));
  await writeFile(join(root, 'config/app.config.ts'), content);
  return root;
}
describe('configuration resolution', () => {
  it('applies typed nested overrides without losing environment siblings', () => {
    const config = loadConfig({
      env: { QUEUE_HOST: 'broker', QUEUE_PREFIX: 'environment' },
      queue: { prefix: 'explicit', visibilityTimeoutSec: 75 },
    });
    expect(config.queue).toMatchObject({
      host: 'broker',
      port: 6379,
      prefix: 'explicit',
      visibilityTimeoutSec: 75,
    });
  });
  it('rejects unknown nested keys and invalid timing without echoing secrets', () => {
    expect(() =>
      loadConfig({ env: {}, queue: { password: 'do-not-print', typo: 3 } } as any),
    ).toThrow('Invalid configuration');
    expect(() => loadConfig({ env: { QUEUE_POLL_INTERVAL_MS: '-1' } })).toThrow();
    expect(() => loadConfig({ env: { QUEUE_BACKEND: 'reddis' } })).toThrow();
  });
  it('accepts flow lanes, the step history limit and the event outbox pump, and refuses bad ones', () => {
    const config = loadConfig({
      env: { PLUMBUS_FLOW_MAX_PER_TENANT: '2' },
      workers: {
        flowConcurrency: 3,
        flowLanes: {
          reservedUntenanted: 1,
          lanes: { authoring: { max: 1, domains: ['report-builder'] } },
        },
        flowStepHistoryLimit: 200,
        eventOutboxPump: 'none',
      },
    });
    expect(config.workers).toEqual({
      flowConcurrency: 3,
      flowLanes: {
        maxPerTenant: 2,
        reservedUntenanted: 1,
        lanes: { authoring: { max: 1, domains: ['report-builder'] } },
      },
      flowStepHistoryLimit: 200,
      eventOutboxPump: 'none',
    });
    for (const workers of [
      { flowLanes: { maxPerTenant: 0 } },
      { flowLanes: { lanes: { heavy: { max: 1, flow: ['x'] } } } },
      { flowLanes: { tenantOrder: 'random' } },
      { flowStepHistoryLimit: -1 },
      { eventOutboxPump: 'off' },
    ]) {
      expect(() => loadConfig({ env: {}, workers } as never)).toThrow('Invalid configuration');
    }
  });
  it('loads TS config with file < env < explicit precedence', async () => {
    const root = await fixture(
      `export const config = { environment: 'staging', queue: { host: 'file-host', prefix: 'file-prefix', visibilityTimeoutSec: 60 }, database: { database: 'file-db' } } as const;`,
    );
    const config = await loadAppConfig(
      {
        env: { QUEUE_HOST: 'localhost', QUEUE_PREFIX: 'env-prefix' },
        environment: 'production',
        queue: { prefix: 'explicit' },
      },
      root,
    );
    expect(config.environment).toBe('production');
    expect(config.queue).toMatchObject({
      host: 'localhost',
      prefix: 'explicit',
      visibilityTimeoutSec: 60,
    });
    expect(config.database.database).toBe('file-db');
  });
  it('takes the session timeouts and auditSuccessfulQueries from the file and the env', async () => {
    const root = await fixture(
      `export default { database: { statementTimeoutMs: 15000, idleInTransactionTimeoutMs: 20000 }, execution: { auditSuccessfulQueries: false } };`,
    );
    const fromFile = await loadAppConfig({ env: {} }, root);
    expect(fromFile.database.statementTimeoutMs).toBe(15000);
    expect(fromFile.database.idleInTransactionTimeoutMs).toBe(20000);
    expect(fromFile.execution?.auditSuccessfulQueries).toBe(false);
    expect(fromFile.execution?.transactionalOutbox).toBe(true);

    const fromEnv = await loadAppConfig(
      {
        env: {
          DATABASE_STATEMENT_TIMEOUT_MS: '5000',
          PLUMBUS_AUDIT_SUCCESSFUL_QUERIES: 'true',
        },
      },
      root,
    );
    expect(fromEnv.database.statementTimeoutMs).toBe(5000);
    expect(fromEnv.database.idleInTransactionTimeoutMs).toBe(20000);
    expect(fromEnv.execution?.auditSuccessfulQueries).toBe(true);

    const bad = await fixture(`export default { database: { statementTimeoutMs: 0 } };`);
    await expect(loadAppConfig({ env: {} }, bad)).rejects.toThrow('Invalid configuration');
    const badFlag = await fixture(
      `export default { execution: { auditSuccessfulQueries: 'no' } };`,
    );
    await expect(loadAppConfig({ env: {} }, badFlag)).rejects.toThrow('Invalid configuration');
  });

  it('takes preparedStatements from the file, and the env over it', async () => {
    const root = await fixture(`export default { database: { preparedStatements: true } };`);
    expect((await loadAppConfig({ env: {} }, root)).database.preparedStatements).toBe(true);
    const off = await loadAppConfig({ env: { DATABASE_PREPARED_STATEMENTS: 'false' } }, root);
    expect(off.database.preparedStatements).toBe(false);
  });

  it('loads a compiled JS config natively in JavaScript-only mode', async () => {
    const root = await mkdtemp(join(tmpdir(), 'plumbus-config-'));
    directories.push(root);
    await mkdir(join(root, 'config'));
    await writeFile(
      join(root, 'config/app.config.ts'),
      `export const config = { queue: { prefix: 'ts' } };`,
    );
    await writeFile(
      join(root, 'config/app.config.js'),
      `export const config = { queue: { prefix: 'compiled-js' } };`,
    );
    const config = await loadAppConfig({ env: {} }, root, { javascriptOnly: true });
    expect(config.queue.prefix).toBe('compiled-js');
  });
  it('supports default exports and rejects unsupported file settings', async () => {
    const root = await fixture(`export default { queue: { prefix: 'default-export' } };`);
    expect((await loadAppConfig({ env: {} }, root)).queue.prefix).toBe('default-export');
    const bad = await fixture(`export default { queue: { unknown: true } };`);
    await expect(loadAppConfig({ env: {} }, bad)).rejects.toThrow('Invalid configuration');
  });
  it('accepts every value the environment loader allows (zero limits, prompt timeouts)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'plumbus-config-'));
    directories.push(root);
    const config = await loadAppConfig(
      {
        env: {
          AI_DEFAULT_PROVIDER: 'openai',
          AI_OPENAI_API_KEY: 'k',
          AI_OPENAI_MAX_TOKENS: '0',
          AI_BEDROCK_REGION: 'us-east-1',
          AI_BEDROCK_PRICING_TTL_MS: '0',
          PROMPT_SUMMARY_PROVIDER: 'openai',
          PROMPT_SUMMARY_TIMEOUT_MS: '5000',
        },
      },
      root,
    );
    expect(config.aiProviders?.providers.openai?.maxTokensPerRequest).toBe(0);
    expect(config.aiProviders?.providers.bedrock?.pricingCacheTtlMs).toBe(0);
    expect(config.aiProviders?.promptOverrides?.summary?.timeoutMs).toBe(5000);
    const single = await loadAppConfig(
      { env: { AI_PROVIDER: 'openai', AI_API_KEY: 'k', AI_MAX_TOKENS: '0' } },
      root,
    );
    expect(single.ai?.maxTokensPerRequest).toBe(0);
  });
  it('accepts an OpenAI prompt-cache key and ttl and rejects other cache fields', async () => {
    const root = await fixture(
      `export default { ai: { cache: { system: true, key: 'app:summary', ttl: '12h' } }, aiProviders: { cache: { key: 'app:any', ttl: '30m' } } };`,
    );
    const config = await loadAppConfig({ env: {} }, root);
    expect(config.ai?.cache).toEqual({ system: true, key: 'app:summary', ttl: '12h' });
    expect(config.aiProviders?.cache).toEqual({ key: 'app:any', ttl: '30m' });
    for (const cache of [`{ key: 'k', ttl: '24h' }`, `{ key: 'k', retention: '24h' }`]) {
      const bad = await fixture(`export default { ai: { cache: ${cache} } };`);
      await expect(loadAppConfig({ env: {} }, bad), cache).rejects.toThrow('Invalid configuration');
    }
  });
  it('rejects AI numbers from the file that the environment loader refuses', async () => {
    const cases = [
      `ai: { requestTimeout: 3_000_000_000 }`,
      `ai: { requestTimeout: 2.5 }`,
      `aiProviders: { providers: { openai: { requestTimeout: 3_000_000_000 } } }`,
      `aiProviders: { promptOverrides: { summary: { temperature: 7 } } }`,
      `aiProviders: { promptOverrides: { summary: { temperature: -0.1 } } }`,
      `aiProviders: { promptOverrides: { summary: { maxTokens: 1.5 } } }`,
    ];
    for (const settings of cases) {
      const root = await fixture(`export default { ${settings} };`);
      await expect(loadAppConfig({ env: {} }, root), settings).rejects.toThrow(
        'Invalid configuration',
      );
    }
    const root = await fixture(
      `export default { ai: { requestTimeout: 2_147_483_647 }, aiProviders: { promptOverrides: { summary: { temperature: 2, maxTokens: 1 } } } };`,
    );
    const config = await loadAppConfig({ env: {} }, root);
    expect(config.ai?.requestTimeout).toBe(2_147_483_647);
    expect(config.aiProviders?.promptOverrides?.summary).toMatchObject({
      temperature: 2,
      maxTokens: 1,
    });
  });
  it('accepts workers.flowConcurrency override and rejects non-positive values', () => {
    const config = loadConfig({ env: {}, workers: { flowConcurrency: 8 } });
    expect(config.workers?.flowConcurrency).toBe(8);
    expect(() => loadConfig({ env: {}, workers: { flowConcurrency: 0 } })).toThrow(
      'Invalid configuration',
    );
    expect(() => loadConfig({ env: {}, workers: { flowConcurrency: 1.5 } })).toThrow(
      'Invalid configuration',
    );
  });
});
