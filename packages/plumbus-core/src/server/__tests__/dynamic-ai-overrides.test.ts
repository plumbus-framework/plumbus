import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createAIService, PromptRegistry } from '../../ai/index.js';
import { definePrompt } from '../../define/index.js';
import { wrapAIServiceWithDynamicOverrides } from '../bootstrap.js';

describe('wrapAIServiceWithDynamicOverrides (real AIService integration)', () => {
  it('reverts removed overrides cleanly, re-applies mutated same-object results, and keeps classify() isolated from generate() overrides', async () => {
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

    // 4. Re-enabling override on root and withContext() clone keeps extract() and classify()
    // strictly isolated on the base config (never leaking provider/model or mutating root config).
    mode = 'shared';
    const scoped = wrapped.withContext({ tenantId: 't1' });
    await scoped.extract({
      text: 'hello',
      schema: z.object({ text: z.string() }),
    });
    expect(seenCalls.at(-1)).toEqual({ provider: 'openai', model: 'base-model' });

    await scoped.generate({ prompt: 'echo', input: {} });
    expect(seenCalls.at(-1)).toEqual({ provider: 'anthropic', model: 'echo-v2' });

    // Subsequent extract() and classify() on the SAME scoped clone still use base provider/model
    await scoped.extract({
      text: 'hello again',
      schema: z.object({ text: z.string() }),
    });
    expect(seenCalls.at(-1)).toEqual({ provider: 'openai', model: 'base-model' });

    // Root generate() also never mutates baseConfig or leaks to root extract()/classify()
    await wrapped.generate({ prompt: 'echo', input: {} });
    expect(seenCalls.at(-1)).toEqual({ provider: 'anthropic', model: 'echo-v2' });
    expect(baseConfig.defaultProvider).toBe('openai');
    expect(baseConfig.defaultModel).toBe('base-model');

    await wrapped.extract({
      text: 'root extract',
      schema: z.object({ text: z.string() }),
    });
    expect(seenCalls.at(-1)).toEqual({ provider: 'openai', model: 'base-model' });

    // classify() on both root and scoped clone stays on base provider/model too
    const classifyProvider = makeProvider('openai');
    classifyProvider.complete = vi.fn(async (req: { model?: string }) => {
      seenCalls.push({ provider: 'openai', model: req.model ?? '' });
      return {
        content: JSON.stringify(['pos']),
        model: req.model ?? 'default',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        finishReason: 'stop' as const,
      };
    });
    const classifyBaseConfig = {
      providers: {
        openai: classifyProvider as any,
        anthropic: makeProvider('anthropic') as any,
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
    await classifyScoped.generate({ prompt: 'echo', input: {} });
    expect(seenCalls.at(-1)).toEqual({ provider: 'anthropic', model: 'echo-v2' });
    await classifyScoped.classify({ text: 'great', labels: ['pos', 'neg'] });
    expect(seenCalls.at(-1)).toEqual({ provider: 'openai', model: 'base-model' });
    await classifyWrapped.generate({ prompt: 'echo', input: {} });
    await classifyWrapped.classify({ text: 'great', labels: ['pos', 'neg'] });
    expect(seenCalls.at(-1)).toEqual({ provider: 'openai', model: 'base-model' });
    expect(classifyBaseConfig.defaultProvider).toBe('openai');
    expect(classifyBaseConfig.defaultModel).toBe('base-model');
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
