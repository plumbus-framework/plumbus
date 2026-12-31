import type { DecisionProviderAdapter, DecisionRuntimeModule } from '@plumbus/ai-decision/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  createAIService,
  loadDecisionRuntime,
  resetDecisionRuntimeCache,
  singleProviderConfig,
} from '../ai-service.js';
import { createMockProvider } from './mock-provider.js';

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
      expect(seenSchemas[1]).toEqual(seenSchemas[0]);
      expect(seenSchemas[2]).toEqual(seenSchemas[0]);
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
      expect(seenSchemas[1]).toEqual(seenSchemas[0]);
      expect(seenSchemas[1]).not.toBe(seenSchemas[0]);
    });

    it('bypasses cache for dynamic z.default() and z.lazy() schemas, invalidates mutated z.late.object(), and protects cached schemas', async () => {
      const seenSchemas: Array<Record<string, unknown> | undefined> = [];
      let tenant = 'tenant-1';
      let categories: [string, ...string[]] = ['a'];
      let currentLateShape: Record<string, z.ZodTypeAny> = { first: z.string() };

      const provider = createMockProvider({
        complete: vi.fn(async (req) => {
          seenSchemas.push(req.responseSchema);
          return {
            content: JSON.stringify({
              x: tenant,
              c: categories[0],
              first: 'v',
              second: 2,
            }),
            model: 'gpt-4o',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            finishReason: 'stop',
          };
        }),
      });

      const service1 = createAIService(
        singleProviderConfig(provider, { enableStrictStructuredOutputs: true }),
      );
      const service2 = createAIService(
        singleProviderConfig(provider, { enableStrictStructuredOutputs: true }),
      );

      // 1. Dynamic default function must not leak tenant-1's default to tenant-2
      const dynamicDefault = z.object({ x: z.string().default(() => tenant) });
      await service1.extract({ schema: dynamicDefault, text: 't1' });
      tenant = 'tenant-2';
      await service2.extract({ schema: dynamicDefault, text: 't2' });
      expect((seenSchemas[0] as any).properties.x.default).toBe('tenant-1');
      expect((seenSchemas[1] as any).properties.x.default).toBe('tenant-2');

      // 2. z.lazy() must reflect updated target enum on subsequent extract() calls
      seenSchemas.length = 0;
      const lazySchema = z.object({ c: z.lazy(() => z.enum(categories)) });
      await service1.extract({ schema: lazySchema, text: 'a' });
      categories = ['b'];
      await service1.extract({ schema: lazySchema, text: 'b' });
      expect((seenSchemas[0] as any).properties.c.enum).toEqual(['a']);
      expect((seenSchemas[1] as any).properties.c.enum).toEqual(['b']);

      // 3. z.late.object() invalidates cache when shape changes
      seenSchemas.length = 0;
      const lateSchema = z.late.object(() => currentLateShape);
      await service1.extract({ schema: lateSchema, text: 'first' });
      currentLateShape = { second: z.number() };
      await service1.extract({ schema: lateSchema, text: 'second' });
      expect(Object.keys((seenSchemas[0] as any).properties)).toEqual(['first']);
      expect(Object.keys((seenSchemas[1] as any).properties)).toEqual(['second']);

      // 4. An adapter may change the schema it gets, without changing the cached one
      seenSchemas.length = 0;
      const staticSchema = z.object({ nested: z.object({ flag: z.boolean() }) });
      const staticProvider = createMockProvider({
        complete: vi.fn(async (req) => {
          seenSchemas.push(req.responseSchema);
          return {
            content: '{"nested":{"flag":true}}',
            model: 'gpt-4o',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            finishReason: 'stop',
          };
        }),
      });
      const staticService = createAIService(
        singleProviderConfig(staticProvider, { enableStrictStructuredOutputs: true }),
      );
      await staticService.extract({ schema: staticSchema, text: 'ok' });
      (seenSchemas[0] as any).properties.nested.tampered = true;
      await staticService.extract({ schema: staticSchema, text: 'ok' });
      expect((seenSchemas[1] as any).properties.nested.properties.flag).toBeDefined();
      expect((seenSchemas[1] as any).properties.nested.tampered).toBeUndefined();

      // 5. Mutating a z.union() options array in place invalidates the cache
      seenSchemas.length = 0;
      const unionOptions: [z.ZodLiteral<string>, z.ZodLiteral<string>] = [
        z.literal('tenant-a'),
        z.literal('shared'),
      ];
      const unionSchema = z.object({ tag: z.union(unionOptions) });
      const unionProvider = createMockProvider({
        complete: vi.fn(async (req) => {
          seenSchemas.push(req.responseSchema);
          return {
            content: JSON.stringify({ tag: 'shared' }),
            model: 'gpt-4o',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            finishReason: 'stop',
          };
        }),
      });
      const unionService = createAIService(
        singleProviderConfig(unionProvider, { enableStrictStructuredOutputs: true }),
      );
      await unionService.extract({ schema: unionSchema, text: 'a' });
      unionOptions[0] = z.literal('tenant-b');
      await unionService.extract({ schema: unionSchema, text: 'b' });
      expect(JSON.stringify(seenSchemas[0])).toContain('tenant-a');
      expect(JSON.stringify(seenSchemas[1])).toContain('tenant-b');
      expect(JSON.stringify(seenSchemas[1])).not.toContain('tenant-a');

      // 6. Schema with properties literally named `_def` and `safeParse` keeps its cached copy apart too
      seenSchemas.length = 0;
      const trickySchema = z.object({ _def: z.string(), safeParse: z.string() });
      const trickyProvider = createMockProvider({
        complete: vi.fn(async (req) => {
          seenSchemas.push(req.responseSchema);
          return {
            content: '{"_def":"a","safeParse":"b"}',
            model: 'gpt-4o',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            finishReason: 'stop',
          };
        }),
      });
      const trickyService = createAIService(
        singleProviderConfig(trickyProvider, { enableStrictStructuredOutputs: true }),
      );
      await trickyService.extract({ schema: trickySchema, text: 'ok' });
      (seenSchemas[0] as any).properties.tampered = true;
      await trickyService.extract({ schema: trickySchema, text: 'ok' });
      expect(Object.keys((seenSchemas[1] as any).properties)).toEqual(['_def', 'safeParse']);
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

    it('prevents an in-flight load started before resetDecisionRuntimeCache() from repopulating stale state', async () => {
      const staleModule = { runDecision: vi.fn() } as unknown as DecisionRuntimeModule;
      const freshModule = { runDecision: vi.fn() } as unknown as DecisionRuntimeModule;
      let resolveStale!: (mod: DecisionRuntimeModule) => void;
      const stalePromise = new Promise<DecisionRuntimeModule>((resolve) => {
        resolveStale = resolve;
      });

      const pending = loadDecisionRuntime(() => stalePromise);
      resetDecisionRuntimeCache();
      resolveStale(staleModule);
      expect(await pending).toBe(staleModule);

      const loaded = await loadDecisionRuntime(async () => freshModule);
      expect(loaded).toBe(freshModule);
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
