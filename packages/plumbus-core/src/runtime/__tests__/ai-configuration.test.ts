import { describe, expect, it, vi, type TestContext } from 'vitest';
import { z } from 'zod';
import { PromptRegistry, type AIProviderAdapter } from '../../ai/index.js';
import { loadConfig } from '../../config/index.js';
import { EntityRegistry } from '../../data/index.js';
import { defineEntity, definePrompt } from '../../define/index.js';
import { AIBudgetExceededError, AISecurityBlockedError } from '../../errors/index.js';
import { ConsumerRegistry, EventRegistry } from '../../events/index.js';
import { CapabilityRegistry } from '../../execution/index.js';
import { field } from '../../fields/index.js';
import { FlowRegistry } from '../../flows/index.js';
import { createServer, type ServerConfig } from '../../server/index.js';
import { createTestContext } from '../../testing/index.js';
import type { AIService } from '../../types/index.js';
import { buildWorkerAiService } from '../bootstrap.js';

const dispatch = vi.hoisted(() => vi.fn());
vi.mock('../../ai/provider.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../ai/provider.js')>()),
  createProviderAdapter(name: string): AIProviderAdapter {
    const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
    return {
      name,
      async complete(request) {
        dispatch(name, request.model);
        return {
          content: '{"ok":true}',
          model: request.model ?? name,
          usage,
          cost: 1,
          finishReason: 'stop',
        };
      },
      async *stream(request) {
        dispatch(name, request.model);
        yield { type: 'content_delta', delta: 'ok' };
        yield { type: 'done', usage, cost: 1, finishReason: 'stop' };
      },
      embed: vi.fn(),
    };
  },
}));

const providers = {
  AI_DEFAULT_PROVIDER: 'anthropic',
  AI_DEFAULT_MODEL: 'base',
  AI_OPENAI_API_KEY: 'test',
  AI_ANTHROPIC_API_KEY: 'test',
};

describe.each(['api', 'worker'])('%s AI configuration', (role) => {
  function setup(
    t: TestContext,
    env: Record<string, string>,
    resolveAiOverrides?: ServerConfig['resolveAiOverrides'],
    aiOverridesCacheTtlMs?: number,
  ) {
    dispatch.mockClear();
    const entities = new EntityRegistry();
    entities.register(
      defineEntity({
        name: 'Profile',
        fields: { id: field.id(), secret: field.string({ classification: 'highly_sensitive' }) },
      }),
    );
    const promptRegistry = new PromptRegistry();
    promptRegistry.register(
      definePrompt({ name: 'writer', input: z.object({}), output: z.object({ ok: z.boolean() }) }),
    );
    const onAICostRecorded = vi.fn();
    const options = {
      db: {} as never,
      resolveAiOverrides,
      aiOverridesCacheTtlMs,
      entities,
      promptRegistry,
      onAICostRecorded,
      config: loadConfig({
        env: { AUTH_SECRET: 'synthetic-test-secret-at-least-32-characters', ...env },
      }),
    };
    let ai: AIService | undefined;
    if (role === 'worker') {
      ai = buildWorkerAiService(options);
    } else {
      const server = createServer({
        ...options,
        capabilities: new CapabilityRegistry(),
        events: new EventRegistry(),
        consumers: new ConsumerRegistry(),
        flows: new FlowRegistry(),
        logger: { debug() {}, info() {}, warn() {}, error() {} },
        onRoutesRegistered(_app, routes) {
          ai = routes.createDependencies({
            userId: 'user',
            tenantId: 'tenant',
            roles: [],
            scopes: [],
            provider: 'test',
          }).ai;
        },
      });
      t.onTestFinished(() => server.stop());
    }
    expect(ai).toBeDefined();
    return { ai: createTestContext({ ai, auth: { tenantId: 'tenant' } }).ai, onAICostRecorded };
  }

  it('enforces single-provider block mode before dispatch', async (t) => {
    const { ai } = setup(t, {
      AI_PROVIDER: 'openai',
      AI_API_KEY: 'test',
      AI_SECURITY_MODE: 'block',
    });
    await expect(
      ai.generate({ prompt: 'hi', input: { secret: 'private' } }),
    ).rejects.toBeInstanceOf(AISecurityBlockedError);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('checks the strictest token and daily limits independently of provider order', async (t) => {
    const { ai } = setup(
      t,
      {
        ...providers,
        AI_OPENAI_MAX_TOKENS: '100',
        AI_ANTHROPIC_MAX_TOKENS: '50',
        AI_ANTHROPIC_DAILY_COST_LIMIT: '1',
      },
      async () => ({}),
    );
    expect(() => ai.checkProviderCostBudget({ estimatedTokens: 51 })).toThrow(
      AIBudgetExceededError,
    );
    await ai.generate({ prompt: 'hi', input: {} });
    await expect(ai.generate({ prompt: 'hi', input: {}, provider: 'openai' })).rejects.toThrow(
      'Daily cost limit',
    );
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('isolates concurrent provider and model overrides by default', async (t) => {
    const resolver = vi
      .fn()
      .mockResolvedValueOnce({ defaultProvider: 'openai', defaultModel: 'first' })
      .mockResolvedValueOnce({ defaultProvider: 'anthropic', defaultModel: 'second' });
    const { ai } = setup(t, providers, resolver);
    await Promise.all([
      ai.generate({ prompt: 'first', input: {} }),
      ai.generateWithUsage({ prompt: 'second', input: {} }),
    ]);
    expect(resolver).toHaveBeenCalledTimes(2);
    expect(dispatch.mock.calls).toEqual([
      ['openai', 'first'],
      ['anthropic', 'second'],
    ]);
  });

  it('shares lookups with caching enabled and refreshes both defaults at expiry', async (t) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    t.onTestFinished(() => {
      clock.mockRestore();
    });
    const resolver = vi
      .fn()
      .mockResolvedValueOnce({ defaultProvider: 'openai', defaultModel: 'first' })
      .mockResolvedValueOnce({ defaultProvider: 'anthropic', defaultModel: 'second' });
    const { ai } = setup(t, providers, resolver, 500);
    await Promise.all([
      ai.generate({ prompt: 'first', input: {} }),
      ai.generateWithUsage({ prompt: 'second', input: {} }),
    ]);
    expect(resolver).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(1500);
    await ai.generate({ prompt: 'third', input: {} });
    expect(resolver).toHaveBeenCalledTimes(2);
    expect(dispatch.mock.calls).toEqual([
      ['openai', 'first'],
      ['openai', 'first'],
      ['anthropic', 'second'],
    ]);
  });

  it('routes each generation with fresh defaults and retains static prompt overrides', async (t) => {
    const resolver = vi
      .fn()
      .mockResolvedValueOnce({ defaultProvider: 'openai', defaultModel: 'dynamic' })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({
        promptOverrides: { writer: { provider: 'anthropic', model: 'temporary' } },
      })
      .mockResolvedValueOnce({})
      .mockResolvedValue({ defaultProvider: 'openai', defaultModel: 'stream' });
    const { ai, onAICostRecorded } = setup(
      t,
      { ...providers, PROMPT_WRITER_PROVIDER: 'openai', PROMPT_WRITER_MODEL: 'static' },
      resolver,
    );
    const raw = { prompt: 'hi', input: {} };
    await ai.generate(raw);
    await ai.generateWithUsage(raw);
    await ai.generate({ prompt: 'writer', input: {} });
    await ai.generate({ prompt: 'writer', input: {} });
    for await (const _event of ai.streamGenerate(raw)) {
      /* drain */
    }
    await ai.generate({ ...raw, provider: 'anthropic', model: 'explicit' });
    expect(dispatch.mock.calls).toEqual([
      ['openai', 'dynamic'],
      ['anthropic', 'base'],
      ['anthropic', 'temporary'],
      ['openai', 'static'],
      ['openai', 'stream'],
      ['anthropic', 'explicit'],
    ]);
    expect(onAICostRecorded).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'tenant', provider: 'openai', model: 'dynamic' }),
      undefined,
      expect.anything(),
    );
  });
});
