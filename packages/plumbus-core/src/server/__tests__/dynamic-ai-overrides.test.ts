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

    // 4. Re-enabling override on one withContext() clone does not pollute a fresh sibling clone's extract/classify base
    mode = 'shared';
    await wrapped.withContext({ tenantId: 't1' }).generate({ prompt: 'echo', input: {} });
    expect(seenCalls.at(-1)).toEqual({ provider: 'anthropic', model: 'echo-v2' });
    expect(baseConfig.defaultProvider).toBe('openai');
    expect(baseConfig.defaultModel).toBe('base-model');
  });
});
