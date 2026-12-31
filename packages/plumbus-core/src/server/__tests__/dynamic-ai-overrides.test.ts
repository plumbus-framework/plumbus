import { AsyncLocalStorage } from 'node:async_hooks';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createAIService, PromptRegistry } from '../../ai/index.js';
import { definePrompt } from '../../define/index.js';
import { wrapAIServiceWithDynamicOverrides } from '../bootstrap.js';

describe('wrapAIServiceWithDynamicOverrides (real AIService integration)', () => {
  it('reverts removed overrides cleanly, re-applies mutated same-object results, and applies them to extract()/classify() only after a generation in the scope', async () => {
    const seenCalls: Array<{ provider: string; model: string }> = [];
    const makeProvider = (name: string) => ({
      name,
      complete: vi.fn(async (req: { model?: string }) => {
        seenCalls.push({ provider: name, model: req.model ?? '' });
        return {
          content: JSON.stringify({ text: 'ok' }),
          model: req.model ?? 'default',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          finishReason: 'stop' as const,
        };
      }),
      stream: vi.fn(),
      embed: vi.fn(),
    });

    const prompt = definePrompt({
      name: 'echo',
      input: z.object({}),
      output: z.object({ text: z.string() }),
      system: 'sys',
      user: 'usr',
    });
    const promptRegistry = new PromptRegistry();
    promptRegistry.register(prompt);
    const baseConfig = {
      providers: {
        openai: makeProvider('openai') as any,
        anthropic: makeProvider('anthropic') as any,
      },
      defaultProvider: 'openai',
      defaultModel: 'base-model',
      promptRegistry,
    };
    const realAi = createAIService(baseConfig);
    const db = { execute: vi.fn(async () => []) } as any;

    const sharedOverrides: Record<string, unknown> = {
      defaultProvider: 'anthropic',
      defaultModel: 'claude-override',
      promptOverrides: { echo: { model: 'echo-v1' } },
    };
    let mode: 'shared' | 'empty' = 'shared';
    // Synchronous resolver returning a mutable shared object (also exercises sync normalization)
    const resolver = vi.fn(() => (mode === 'shared' ? sharedOverrides : {})) as any;

    const wrapped = wrapAIServiceWithDynamicOverrides(realAi, baseConfig, resolver, db, {
      cacheTtlMs: 0,
    });

    // 1. Applies override on scoped clone without mutating root baseConfig
    await wrapped.withContext({ tenantId: 't1' }).generate({ prompt: 'echo', input: {} });
    expect(seenCalls.at(-1)).toEqual({ provider: 'anthropic', model: 'echo-v1' });
    expect(baseConfig.defaultProvider).toBe('openai');
    expect(baseConfig.defaultModel).toBe('base-model');

    // 2. Mutating the same returned overrides object in place still re-applies cleanly
    sharedOverrides.promptOverrides = { echo: { model: 'echo-v2' } };
    await wrapped.withContext({ tenantId: 't1' }).generate({ prompt: 'echo', input: {} });
    expect(seenCalls.at(-1)).toEqual({ provider: 'anthropic', model: 'echo-v2' });

    // 3. Returning `{}` reverts cleanly to baseConfig (openai / base-model)
    mode = 'empty';
    await wrapped.withContext({ tenantId: 't1' }).generate({ prompt: 'echo', input: {} });
    expect(seenCalls.at(-1)).toEqual({ provider: 'openai', model: 'base-model' });

    // 4. extract() and classify() never look overrides up themselves: a fresh scope uses the
    // base config, and a scope that generated uses the overrides that generation applied.
    mode = 'shared';
    const scoped = wrapped.withContext({ tenantId: 't1' });
    await scoped.extract({
      text: 'hello',
      schema: z.object({ text: z.string() }),
    });
    expect(seenCalls.at(-1)).toEqual({ provider: 'openai', model: 'base-model' });

    await scoped.generate({ prompt: 'echo', input: {} });
    expect(seenCalls.at(-1)).toEqual({ provider: 'anthropic', model: 'echo-v2' });

    await scoped.extract({
      text: 'hello again',
      schema: z.object({ text: z.string() }),
    });
    expect(seenCalls.at(-1)).toEqual({ provider: 'anthropic', model: 'claude-override' });

    // Root generate() never mutates the caller's config or reaches other scopes
    await wrapped.generate({ prompt: 'echo', input: {} });
    expect(seenCalls.at(-1)).toEqual({ provider: 'anthropic', model: 'echo-v2' });
    expect(baseConfig.defaultProvider).toBe('openai');
    expect(baseConfig.defaultModel).toBe('base-model');

    await wrapped.extract({
      text: 'root extract',
      schema: z.object({ text: z.string() }),
    });
    expect(seenCalls.at(-1)).toEqual({ provider: 'anthropic', model: 'claude-override' });
    await wrapped.withContext({ tenantId: 't1' }).extract({
      text: 'other scope',
      schema: z.object({ text: z.string() }),
    });
    expect(seenCalls.at(-1)).toEqual({ provider: 'openai', model: 'base-model' });

    // classify() follows the same rule
    const classifyProvider = makeProvider('anthropic');
    classifyProvider.complete = vi.fn(async (req: { model?: string }) => {
      seenCalls.push({ provider: 'anthropic', model: req.model ?? '' });
      return {
        content: JSON.stringify(['pos']),
        model: req.model ?? 'default',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        finishReason: 'stop' as const,
      };
    });
    const classifyBaseConfig = {
      providers: {
        openai: makeProvider('openai') as any,
        anthropic: classifyProvider as any,
      },
      defaultProvider: 'openai',
      defaultModel: 'base-model',
      promptRegistry,
    };
    const classifyWrapped = wrapAIServiceWithDynamicOverrides(
      createAIService(classifyBaseConfig),
      classifyBaseConfig,
      resolver,
      db,
      { cacheTtlMs: 0 },
    );
    const classifyScoped = classifyWrapped.withContext({ tenantId: 't2' });
    // The mocked provider answers with classification JSON, which `echo` rejects.
    await classifyScoped.generate({ prompt: 'echo', input: {} }).catch(() => {});
    await classifyScoped.classify({ text: 'great', labels: ['pos', 'neg'] });
    expect(seenCalls.at(-1)).toEqual({ provider: 'anthropic', model: 'claude-override' });
    expect(classifyBaseConfig.defaultProvider).toBe('openai');
    expect(classifyBaseConfig.defaultModel).toBe('base-model');
  });

  it('ignores an override of the default provider that the app has not configured', async () => {
    const complete = vi.fn(async (req: { model?: string }) => ({
      content: JSON.stringify({ text: 'ok' }),
      model: req.model ?? '',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    }));
    const baseConfig = {
      providers: { openai: { name: 'openai', complete } as any },
      defaultProvider: 'openai',
      defaultModel: 'base-model',
    };
    const wrapped = wrapAIServiceWithDynamicOverrides(
      createAIService(baseConfig),
      baseConfig,
      async () => ({ defaultProvider: 'not-configured' }),
      {} as any,
    );
    await wrapped.withContext({ tenantId: 't1' }).generate({ prompt: 'hi', input: {} });
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it.each([
    'generate',
    'generateWithUsage',
    'streamGenerate',
  ] as const)('keeps the overrides of concurrent %s() calls in one scope apart', async (method) => {
    const seen: string[] = [];
    const response = { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
    const makeProvider = (name: string) => ({
      name,
      complete: vi.fn(async (req: { prompt?: string; model?: string }) => {
        seen.push(`${req.prompt?.split('\n')[0]} ${name} ${req.model}`);
        return { ...response, content: JSON.stringify({ text: 'ok' }), model: req.model ?? '' };
      }),
      stream: vi.fn(async function* (req: { prompt?: string; model?: string }) {
        seen.push(`${req.prompt?.split('\n')[0]} ${name} ${req.model}`);
        yield { type: 'content_delta', delta: '{"text":"ok"}' };
        yield { ...response, type: 'done', finishReason: 'stop' };
      }),
      embed: vi.fn(),
    });
    const baseConfig = {
      providers: { a: makeProvider('a') as any, b: makeProvider('b') as any },
      defaultProvider: 'a',
      defaultModel: 'base',
    };
    const caller = new AsyncLocalStorage<string>();
    const scope = wrapAIServiceWithDynamicOverrides(
      createAIService(baseConfig),
      baseConfig,
      async () => ({
        defaultProvider: caller.getStore(),
        defaultModel: `${caller.getStore()}-model`,
      }),
      {} as any,
    ).withContext({ tenantId: 't1' });
    const call = async (prompt: string) => {
      if (method !== 'streamGenerate') return scope[method]({ prompt, input: {} });
      for await (const _ of scope.streamGenerate({ prompt, input: {} })) void _;
    };

    await Promise.all([
      caller.run('a', () => call('first')),
      caller.run('b', () => call('second')),
    ]);

    expect(seen.sort()).toEqual(['first a a-model', 'second b b-model']);
  });

  it('deep-clones cached promptOverrides entries and nested reasoning settings during TTL', async () => {
    const seenRequests: Array<{ model?: string; reasoning?: unknown }> = [];
    const provider = {
      name: 'openai',
      complete: vi.fn(async (req: { model?: string; reasoning?: unknown }) => {
        seenRequests.push({ model: req.model, reasoning: req.reasoning });
        return {
          content: JSON.stringify({ text: 'ok' }),
          model: req.model ?? 'default',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          finishReason: 'stop' as const,
        };
      }),
      stream: vi.fn(),
      embed: vi.fn(),
    };
    const prompt = definePrompt({
      name: 'echo',
      input: z.object({}),
      output: z.object({ text: z.string() }),
      system: 'sys',
      user: 'usr',
    });
    const promptRegistry = new PromptRegistry();
    promptRegistry.register(prompt);
    const baseConfig = {
      providers: { openai: provider as any },
      defaultProvider: 'openai',
      defaultModel: 'base-model',
      promptRegistry,
    };
    const nestedPromptOverrides: Record<string, any> = {
      echo: { model: 'cached-v1', reasoning: { effort: 'low' } },
    };
    const resolver = vi.fn(async () => ({
      promptOverrides: nestedPromptOverrides,
    })) as any;
    const wrapped = wrapAIServiceWithDynamicOverrides(
      createAIService(baseConfig),
      baseConfig,
      resolver,
      { execute: vi.fn(async () => []) } as any,
      { cacheTtlMs: 60_000 },
    );

    await wrapped.withContext({ tenantId: 't1' }).generate({ prompt: 'echo', input: {} });
    expect(seenRequests.at(-1)?.model).toBe('cached-v1');

    // Mutate nested prompt entry and nested reasoning in place; TTL cache snapshot must not change
    nestedPromptOverrides.echo.model = 'mutated-v2';
    nestedPromptOverrides.echo.reasoning.effort = 'high';
    await wrapped.withContext({ tenantId: 't1' }).generate({ prompt: 'echo', input: {} });
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(seenRequests.at(-1)?.model).toBe('cached-v1');
  });
});
