import type { DecisionProviderAdapter, DecisionRuntimeModule } from '@plumbus/ai-decision/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  createAIService,
  loadDecisionRuntime,
  resetDecisionRuntimeCache,
  singleProviderConfig,
} from '../ai-service.js';
import { createMockProvider } from './provider.test.js';

describe('AI Service caching optimizations', () => {
  beforeEach(() => {
    resetDecisionRuntimeCache();
  });

  afterEach(() => {
    resetDecisionRuntimeCache();
  });

  describe('extract() and classify() strict schema WeakMap caching', () => {
    it('reuses cached converted JSON schema across repeated extract() calls and withContext() children', async () => {
      const seenSchemas: Array<Record<string, unknown> | undefined> = [];
      const provider = createMockProvider({
        complete: vi.fn(async (req) => {
          seenSchemas.push(req.responseSchema);
          return {
            content: '{"invoiceNumber":"INV-1","total":42}',
            model: 'gpt-4o',
            usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
            finishReason: 'stop',
          };
        }),
      });

      const service = createAIService(
        singleProviderConfig(provider, { enableStrictStructuredOutputs: true }),
      );
      const schema = z.object({ invoiceNumber: z.string(), total: z.number() });

      await service.extract({ schema, text: 'Invoice INV-1 for $42' });
      await service.extract({ schema, text: 'Invoice INV-1 for $42 again' });
      const scoped = service.withContext({ tenantId: 't-1', actor: 'u-1' });
      await scoped.extract({ schema, text: 'Invoice INV-1 for $42 scoped' });

      expect(seenSchemas).toHaveLength(3);
      expect(seenSchemas[0]).toBeDefined();
      expect(seenSchemas[1]).toBe(seenSchemas[0]);
      expect(seenSchemas[2]).toBe(seenSchemas[0]);
    });

    it('keeps distinct Zod schemas isolated in extract() cache', async () => {
      const seenSchemas: Array<Record<string, unknown> | undefined> = [];
      let call = 0;
      const provider = createMockProvider({
        complete: vi.fn(async (req) => {
          seenSchemas.push(req.responseSchema);
          call++;
          return {
            content: call === 1 ? '{"alpha":"ok"}' : '{"beta":123}',
            model: 'gpt-4o',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            finishReason: 'stop',
          };
        }),
      });

      const service = createAIService(
        singleProviderConfig(provider, { enableStrictStructuredOutputs: true }),
      );
      const schemaA = z.object({ alpha: z.string() });
      const schemaB = z.object({ beta: z.number() });

      const resA = await service.extract({ schema: schemaA, text: 'alpha' });
      const resB = await service.extract({ schema: schemaB, text: 'beta' });

      expect(resA).toEqual({ alpha: 'ok' });
      expect(resB).toEqual({ beta: 123 });
      expect(seenSchemas[0]).toBeDefined();
      expect(seenSchemas[1]).toBeDefined();
      expect(seenSchemas[0]).not.toBe(seenSchemas[1]);
      expect(Object.keys((seenSchemas[0] as any).properties)).toEqual(['alpha']);
      expect(Object.keys((seenSchemas[1] as any).properties)).toEqual(['beta']);
    });

    it('reuses cached array schema in classify() when enableStrictStructuredOutputs is enabled', async () => {
      const seenSchemas: Array<Record<string, unknown> | undefined> = [];
      const provider = createMockProvider({
        complete: vi.fn(async (req) => {
          seenSchemas.push(req.responseSchema);
          return {
            content: '["billing"]',
            model: 'gpt-4o',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            finishReason: 'stop',
          };
        }),
      });

      const service = createAIService(
        singleProviderConfig(provider, { enableStrictStructuredOutputs: true }),
      );

      await service.classify({ labels: ['billing', 'support'], text: 'invoice' });
      await service.classify({ labels: ['billing', 'sales'], text: 'receipt' });

      expect(seenSchemas).toHaveLength(2);
      expect(seenSchemas[0]).toBeDefined();
      expect(seenSchemas[1]).toBe(seenSchemas[0]);
    });
  });

  describe('loadDecisionRuntime() dynamic import memoization and failure retry', () => {
    it('memoizes across concurrent and sequential calls so the loader runs only once', async () => {
      const fakeModule = { runDecision: vi.fn() } as unknown as DecisionRuntimeModule;
      const loader = vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 10));
        return fakeModule;
      });

      const [first, second] = await Promise.all([
        loadDecisionRuntime(loader),
        loadDecisionRuntime(loader),
      ]);
      const third = await loadDecisionRuntime(loader);

      expect(loader).toHaveBeenCalledTimes(1);
      expect(first).toBe(fakeModule);
      expect(second).toBe(fakeModule);
      expect(third).toBe(fakeModule);
    });

    it('clears the cached promise on rejection so transient dynamic import errors retry cleanly', async () => {
      const fakeModule = { runDecision: vi.fn() } as unknown as DecisionRuntimeModule;
      const loader = vi
        .fn<() => Promise<DecisionRuntimeModule>>()
        .mockRejectedValueOnce(new Error('transient import failure'))
        .mockResolvedValueOnce(fakeModule);

      await expect(loadDecisionRuntime(loader)).rejects.toThrow('transient import failure');

      // Second call must retry and succeed, then cache the resolved module
      const mod1 = await loadDecisionRuntime(loader);
      const mod2 = await loadDecisionRuntime(loader);

      expect(loader).toHaveBeenCalledTimes(2);
      expect(mod1).toBe(fakeModule);
      expect(mod2).toBe(fakeModule);
    });

    it('serves repeated ai.decide() calls cleanly using the cached runtime', async () => {
      const questions = {
        ok: { type: 'probability', instructions: 'Is it ok?' },
      } as const;
      const decide = vi.fn(async () => ({
        provider: 'stub',
        model: 'stub-1',
        answers: { ok: { type: 'probability' as const, probability: 0.9 } },
        usage: { inputTokens: 10, outputTokens: 0, totalTokens: 10 },
        cost: 0.01,
        costAvailable: true,
        latencyMs: 1,
      }));
      const provider = { name: 'stub', decide } as unknown as DecisionProviderAdapter;
      const ai = createAIService({
        providers: {},
        defaultProvider: '',
        decisions: { providers: { stub: provider }, defaultProvider: 'stub' },
      });

      const r1 = await ai.decide({ state: 'a', questions });
      const r2 = await ai.decide({ state: 'b', questions });

      expect(r1.answers.ok.probability).toBe(0.9);
      expect(r2.answers.ok.probability).toBe(0.9);
      expect(decide).toHaveBeenCalledTimes(2);
    });
  });
});
