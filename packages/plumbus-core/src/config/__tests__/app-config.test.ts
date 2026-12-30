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

describe('AI configuration across sources', () => {
  it('overlays sparse AI environment fields while preserving file and explicit siblings', async () => {
    const root = await fixture(`export default {
      aiProviders: {
        defaultProvider: 'openai', defaultModel: 'file',
        providers: {
          openai: { provider: 'openai', apiKey: 'file-key', model: 'file-model' },
          bedrock: { provider: 'bedrock', apiKey: '', region: 'us-east-1' },
        },
        security: { mode: 'block', warnThreshold: 'personal' },
        promptOverrides: { writer: { provider: 'bedrock', temperature: 0.2 } },
        cache: true,
      },
    };`);
    const { aiProviders } = await loadAppConfig(
      {
        env: {
          AI_DEFAULT_MODEL: 'env',
          AI_SECURITY_MODE: 'redact',
          AI_PROMPT_CACHE: 'false',
          AI_OPENAI_DAILY_COST_LIMIT: '0',
          AI_BEDROCK_MODEL: 'env-bedrock',
          AI_ANTHROPIC_API_KEY: ' ',
          AI_ANTHROPIC_MODEL: 'placeholder',
          PROMPT_WRITER_MODEL: 'env-writer',
        },
        aiProviders: { promptOverrides: { writer: { temperature: 0.7 } } },
      },
      root,
    );
    expect(aiProviders).toMatchObject({
      defaultProvider: 'openai',
      defaultModel: 'env',
      providers: {
        openai: { apiKey: 'file-key', model: 'file-model', dailyCostLimit: 0 },
        bedrock: { region: 'us-east-1', model: 'env-bedrock' },
      },
      security: { mode: 'redact', warnThreshold: 'personal' },
      promptOverrides: { writer: { provider: 'bedrock', model: 'env-writer', temperature: 0.7 } },
      cache: false,
    });
    expect(aiProviders?.providers.anthropic).toBeUndefined();
    const thresholds = await loadAppConfig(
      {
        env: { AI_SECURITY_WARN_THRESHOLD: 'sensitive' },
      },
      root,
    );
    expect(thresholds.aiProviders?.security).toMatchObject({
      mode: 'block',
      warnThreshold: 'sensitive',
    });
  });

  it('combines file provider names with environment credentials in either mode', async () => {
    const root = await fixture(`export default {
      ai: { provider: 'anthropic' },
      aiProviders: { defaultProvider: 'openai' }
    };`);
    const config = await loadAppConfig(
      {
        env: { AI_API_KEY: 'legacy', AI_OPENAI_API_KEY: 'multi' },
      },
      root,
    );
    expect(config.ai).toMatchObject({ provider: 'anthropic', apiKey: 'legacy' });
    expect(config.aiProviders?.providers.openai).toMatchObject({
      provider: 'openai',
      apiKey: 'multi',
    });
  });

  it('keeps the legacy key with its provider while applying security overrides', async () => {
    const root = await fixture(`export default {
      ai: { provider: 'openai', apiKey: 'file-key', security: { mode: 'redact' } },
      aiProviders: { defaultProvider: 'openai', providers: { openai: { apiKey: 'multi-key' } } },
    };`);
    const { ai, aiProviders } = await loadAppConfig(
      {
        env: { AI_PROVIDER: 'anthropic', AI_SECURITY_MODE: 'block' },
      },
      root,
    );
    expect(aiProviders?.security?.mode).toBe('block');
    expect(ai).toMatchObject({
      provider: 'openai',
      apiKey: 'file-key',
      security: { mode: 'block' },
    });
  });

  it('combines sparse environment fields with explicit providers without creating phantom sections', () => {
    const env = { AI_OPENAI_API_KEY: 'multi', AI_API_KEY: 'legacy', AI_DEFAULT_MODEL: 'env' };
    expect(loadConfig({ env }).aiProviders).toBeUndefined();
    expect(loadConfig({ env }).ai).toBeUndefined();
    const config = loadConfig({
      env,
      ai: { provider: 'openai' },
      aiProviders: { defaultProvider: 'openai' },
    });
    expect(config.ai?.apiKey).toBe('legacy');
    expect(config.aiProviders?.providers.openai?.apiKey).toBe('multi');
    expect(config.aiProviders?.defaultModel).toBe('env');
  });
});
