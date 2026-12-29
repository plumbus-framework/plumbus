import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { definePrompt } from '../../define/definePrompt.js';
import { createAIService, singleProviderConfig } from '../ai-service.js';
import { createExplainabilityTracker, createReadOnceView } from '../explainability.js';
import { PromptRegistry } from '../prompt-registry.js';
import type { AIProviderAdapter, ProviderStreamEvent } from '../provider.js';
import type { RAGPipeline } from '../rag/pipeline.js';

it.each([
  'extract',
  'classify',
] as const)('redacts %s text in provider requests and explainability', async (operation) => {
  const complete = vi.fn(async () => ({
    content: operation === 'extract' ? '{"ok":true}' : '["ok"]',
    model: 'local',
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  }));
  const provider = { name: 'local', complete } as unknown as AIProviderAdapter;
  const tracker = createExplainabilityTracker();
  const service = createAIService(
    singleProviderConfig(provider, {
      explainability: tracker,
      security: {
        entities: [
          {
            name: 'PrivateText',
            fields: { text: { type: 'string', options: { classification: 'highly_sensitive' } } },
          },
        ],
      },
    }),
  );
  if (operation === 'extract')
    await service.extract({ text: 'private data', schema: z.object({ ok: z.boolean() }) });
  else await service.classify({ text: 'private data', labels: ['ok'] });
  expect(JSON.stringify(complete.mock.calls)).not.toContain('private data');
  expect(JSON.stringify(complete.mock.calls)).toContain('[REDACTED]');
  expect(JSON.stringify(tracker.getRecords())).not.toContain('private data');
});

describe('blocked free text', () => {
  it.each(['extract', 'classify'] as const)('blocks %s before provider work', async (operation) => {
    const complete = vi.fn();
    const service = createAIService(
      singleProviderConfig({ name: 'local', complete } as unknown as AIProviderAdapter, {
        security: {
          mode: 'block',
          entities: [
            {
              name: 'Text',
              fields: { text: { type: 'string', options: { classification: 'highly_sensitive' } } },
            },
          ],
        },
      }),
    );
    const promise =
      operation === 'extract'
        ? service.extract({ text: 'secret', schema: z.object({}) })
        : service.classify({ text: 'secret', labels: ['ok'] });
    await expect(promise).rejects.toThrow('AI security');
    expect(complete).not.toHaveBeenCalled();
  });
});

it('isolates explainability snapshots when copy-on-write redaction shares untouched nested caller objects', async () => {
  const complete = vi.fn(async () => ({
    content: '{"summary":"ok"}',
    model: 'local',
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  }));
  const provider = { name: 'local', complete } as unknown as AIProviderAdapter;
  const tracker = createExplainabilityTracker();
  const service = createAIService(
    singleProviderConfig(provider, {
      explainability: tracker,
      security: {
        mode: 'redact',
        entities: [
          {
            name: 'User',
            fields: { ssn: { type: 'string', options: { classification: 'highly_sensitive' } } },
          },
        ],
      },
    }),
  );

  const untouchedMeta = { tag: 'original' };
  const input = { ssn: '123-45-6789', meta: untouchedMeta };
  await service.generate({ prompt: 'summarize', input });

  // Mutate the untouched sibling subtree after generate() finishes
  untouchedMeta.tag = 'mutated-after-call';

  const recorded = tracker.getRecords()[0];
  expect(recorded?.input.ssn).toBe('[REDACTED]');
  expect((recorded?.input.meta as { tag: string }).tag).toBe('original');
});

it('captures explainability input before async provider work so in-flight mutations cannot alter stored records', async () => {
  let resolveProvider!: (value: {
    content: string;
    model: string;
    usage: { inputTokens: number; outputTokens: number; totalTokens: number };
  }) => void;
  let capturedPrompt = '';
  const complete = vi.fn(async (req: { prompt: string }) => {
    capturedPrompt = req.prompt;
    return await new Promise<{
      content: string;
      model: string;
      usage: { inputTokens: number; outputTokens: number; totalTokens: number };
    }>((resolve) => {
      resolveProvider = resolve;
    });
  });
  const provider = { name: 'local', complete } as unknown as AIProviderAdapter;
  const tracker = createExplainabilityTracker();
  const service = createAIService(
    singleProviderConfig(provider, {
      explainability: tracker,
      security: {
        mode: 'redact',
        entities: [
          {
            name: 'User',
            fields: { ssn: { type: 'string', options: { classification: 'highly_sensitive' } } },
          },
        ],
      },
    }),
  );

  const meta = { tag: 'original' };
  const input = { ssn: '123-45-6789', meta };
  const pending = service.generate({ prompt: 'summarize', input });

  // Mutate the caller-owned object while the provider call is still in flight
  meta.tag = 'updated';
  resolveProvider({
    content: '{"summary":"ok"}',
    model: 'local',
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  });
  await pending;

  expect(capturedPrompt).toContain('original');
  expect(capturedPrompt).not.toContain('updated');
  expect(capturedPrompt).toContain('[REDACTED]');

  const recorded = tracker.getRecords()[0];
  expect(recorded?.input.ssn).toBe('[REDACTED]');
  expect((recorded?.input.meta as { tag: string }).tag).toBe('original');
});

describe('single-read explainability and prompt consistency', () => {
  it('generate reads nested getters once so provider prompt and explainability observe the same value', async () => {
    let capturedPrompt = '';
    const complete = vi.fn(async (req: { prompt: string }) => {
      capturedPrompt = req.prompt;
      return {
        content: '{"summary":"ok"}',
        model: 'local',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      };
    });
    const provider = { name: 'local', complete } as unknown as AIProviderAdapter;
    const tracker = createExplainabilityTracker();
    const service = createAIService(singleProviderConfig(provider, { explainability: tracker }));

    let reads = 0;
    const input = Object.freeze({
      meta: {
        get tag() {
          reads += 1;
          return reads === 1 ? 'v1' : 'v2';
        },
      },
    });

    await service.generate({ prompt: 'summarize', input });

    expect(reads).toBe(1);
    expect(capturedPrompt).toContain('"tag":"v1"');
    expect(capturedPrompt).not.toContain('"tag":"v2"');
    const recorded = tracker.getRecords()[0];
    expect((recorded?.input.meta as { tag: string }).tag).toBe('v1');
  });

  it('generate succeeds when a nested getter returns a value on read 1 and throws on read 2', async () => {
    let capturedPrompt = '';
    const complete = vi.fn(async (req: { prompt: string }) => {
      capturedPrompt = req.prompt;
      return {
        content: '{"summary":"ok"}',
        model: 'local',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      };
    });
    const provider = { name: 'local', complete } as unknown as AIProviderAdapter;
    const tracker = createExplainabilityTracker();
    const service = createAIService(singleProviderConfig(provider, { explainability: tracker }));

    let reads = 0;
    const input = {
      meta: {
        get tag() {
          reads += 1;
          if (reads > 1) throw new Error('second read exploded');
          return 'v1';
        },
      },
    };

    await service.generate({ prompt: 'summarize', input });

    expect(reads).toBe(1);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(capturedPrompt).toContain('"tag":"v1"');
    const recorded = tracker.getRecords()[0];
    expect((recorded?.input.meta as { tag: string }).tag).toBe('v1');
  });

  it('streamGenerate reads nested getters once and keeps prompt and explainability consistent', async () => {
    let capturedPrompt = '';
    const stream = vi.fn(async function* (req: {
      prompt: string;
    }): AsyncIterable<ProviderStreamEvent> {
      capturedPrompt = req.prompt;
      yield { type: 'content_delta', delta: 'hello' };
      yield {
        type: 'done',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        finishReason: 'stop',
      };
    });
    const provider = { name: 'local', stream } as unknown as AIProviderAdapter;
    const promptRegistry = new PromptRegistry();
    promptRegistry.register(
      definePrompt({
        name: 'answer',
        description: 'Answer concisely',
        input: z.object({ ssn: z.string(), meta: z.unknown() }),
        output: z.object({ text: z.string() }),
      }),
    );
    const tracker = createExplainabilityTracker();
    const service = createAIService(
      singleProviderConfig(provider, {
        promptRegistry,
        explainability: tracker,
        security: {
          mode: 'redact',
          entities: [
            {
              name: 'User',
              fields: { ssn: { type: 'string', options: { classification: 'highly_sensitive' } } },
            },
          ],
        },
      }),
    );

    let reads = 0;
    const input = {
      ssn: '123-45-6789',
      meta: {
        get tag() {
          reads += 1;
          return reads === 1 ? 'v1' : 'v2';
        },
      },
    };

    for await (const _ev of service.streamGenerate({ prompt: 'answer', input })) {
      // drain stream
    }

    expect(reads).toBe(1);
    expect(capturedPrompt).toContain('"tag":"v1"');
    expect(capturedPrompt).not.toContain('"tag":"v2"');
    expect(capturedPrompt).toContain('[REDACTED]');
    const recorded = tracker.getRecords()[0];
    expect(recorded?.input.ssn).toBe('[REDACTED]');
    expect((recorded?.input.meta as { tag: string }).tag).toBe('v1');
  });

  it('streamGenerate succeeds when a nested getter throws on its second read', async () => {
    let capturedPrompt = '';
    const stream = vi.fn(async function* (req: {
      prompt: string;
    }): AsyncIterable<ProviderStreamEvent> {
      capturedPrompt = req.prompt;
      yield { type: 'content_delta', delta: 'ok' };
      yield {
        type: 'done',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        finishReason: 'stop',
      };
    });
    const provider = { name: 'local', stream } as unknown as AIProviderAdapter;
    const promptRegistry = new PromptRegistry();
    promptRegistry.register(
      definePrompt({
        name: 'answer',
        description: 'Answer concisely',
        input: z.object({ ssn: z.string(), meta: z.unknown() }),
        output: z.object({ text: z.string() }),
      }),
    );
    const tracker = createExplainabilityTracker();
    const service = createAIService(
      singleProviderConfig(provider, {
        promptRegistry,
        explainability: tracker,
        security: {
          mode: 'redact',
          entities: [
            {
              name: 'User',
              fields: { ssn: { type: 'string', options: { classification: 'highly_sensitive' } } },
            },
          ],
        },
      }),
    );

    let reads = 0;
    const input = {
      ssn: '123-45-6789',
      meta: {
        get tag() {
          reads += 1;
          if (reads > 1) throw new Error('second read exploded');
          return 'v1';
        },
      },
    };

    for await (const _ev of service.streamGenerate({ prompt: 'answer', input })) {
      // drain stream
    }

    expect(reads).toBe(1);
    expect(stream).toHaveBeenCalledTimes(1);
    expect(capturedPrompt).toContain('"tag":"v1"');
    const recorded = tracker.getRecords()[0];
    expect((recorded?.input.meta as { tag: string }).tag).toBe('v1');
  });

  it('streamGenerate preserves pre-async explainability snapshot across in-flight input mutations', async () => {
    let releaseStream!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    let capturedPrompt = '';
    const stream = vi.fn(async function* (req: {
      prompt: string;
    }): AsyncIterable<ProviderStreamEvent> {
      capturedPrompt = req.prompt;
      yield { type: 'content_delta', delta: 'part1' };
      await gate;
      yield { type: 'content_delta', delta: 'part2' };
      yield {
        type: 'done',
        usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
        finishReason: 'stop',
      };
    });
    const provider = { name: 'local', stream } as unknown as AIProviderAdapter;
    const promptRegistry = new PromptRegistry();
    promptRegistry.register(
      definePrompt({
        name: 'answer',
        description: 'Answer concisely',
        input: z.object({ ssn: z.string(), meta: z.unknown() }),
        output: z.object({ text: z.string() }),
      }),
    );
    const tracker = createExplainabilityTracker();
    const service = createAIService(
      singleProviderConfig(provider, {
        promptRegistry,
        explainability: tracker,
        security: {
          mode: 'redact',
          entities: [
            {
              name: 'User',
              fields: { ssn: { type: 'string', options: { classification: 'highly_sensitive' } } },
            },
          ],
        },
      }),
    );

    const meta = { tag: 'original' };
    const input = { ssn: '123-45-6789', meta };
    const iterator = service.streamGenerate({ prompt: 'answer', input })[Symbol.asyncIterator]();

    const first = await iterator.next();
    expect(first.value).toEqual({ type: 'delta', text: 'part1' });

    // Mutate caller input while stream is paused in flight
    meta.tag = 'mutated-mid-stream';
    releaseStream();

    while (!(await iterator.next()).done) {
      // drain remaining events
    }

    expect(capturedPrompt).toContain('original');
    expect(capturedPrompt).not.toContain('mutated-mid-stream');
    const recorded = tracker.getRecords()[0];
    expect(recorded?.input.ssn).toBe('[REDACTED]');
    expect((recorded?.input.meta as { tag: string }).tag).toBe('original');
  });

  it('retrieve captures params.query before async retrieval so in-flight mutations do not alter explainability', async () => {
    let resolveRetrieve!: (docs: { content: string; source: string; score: number }[]) => void;
    let seenQuery = '';
    const ragPipeline: RAGPipeline = {
      supportsProviderGuard: true,
      ingest: vi.fn(async () => ({ documentId: 'd1', chunkCount: 0 })),
      deleteDocument: vi.fn(async () => {}),
      retrieve: vi.fn(async (req) => {
        seenQuery = req.query;
        return await new Promise((resolve) => {
          resolveRetrieve = resolve;
        });
      }),
    };
    const provider = { name: 'local' } as unknown as AIProviderAdapter;
    const tracker = createExplainabilityTracker();
    const service = createAIService(
      singleProviderConfig(provider, { ragPipeline, explainability: tracker }),
    );

    const params = { query: 'original query' };
    const pending = service.retrieve(params);

    // Mutate params.query while retrieval is in flight
    params.query = 'mutated query';
    resolveRetrieve([{ content: 'doc', source: 's1', score: 0.9 }]);
    await pending;

    expect(seenQuery).toBe('original query');
    const recorded = tracker.getRecords()[0];
    expect(recorded?.operation).toBe('retrieve');
    expect(recorded?.input.query).toBe('original query');
  });

  it('generate still propagates a getter that throws on its first read before reaching the provider', async () => {
    const complete = vi.fn();
    const provider = { name: 'local', complete } as unknown as AIProviderAdapter;
    const tracker = createExplainabilityTracker();
    const service = createAIService(singleProviderConfig(provider, { explainability: tracker }));

    const input = {
      meta: {
        get boom() {
          throw new Error('first read exploded');
        },
      },
    };

    await expect(service.generate({ prompt: 'summarize', input })).rejects.toThrow(
      'first read exploded',
    );
    expect(complete).not.toHaveBeenCalled();
  });

  it('streamGenerate without security reads a nested getter once when explainability is enabled', async () => {
    let capturedPrompt = '';
    const stream = vi.fn(async function* (req: {
      prompt: string;
    }): AsyncIterable<ProviderStreamEvent> {
      capturedPrompt = req.prompt;
      yield { type: 'content_delta', delta: '{"ok":true}' };
      yield {
        type: 'done',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        finishReason: 'stop',
      };
    });
    const provider = { name: 'local', stream } as unknown as AIProviderAdapter;
    const tracker = createExplainabilityTracker();
    const service = createAIService(singleProviderConfig(provider, { explainability: tracker }));

    let reads = 0;
    const input = {
      meta: {
        get tag() {
          reads += 1;
          if (reads > 1) throw new Error('second read exploded');
          return 'v1';
        },
      },
    };

    for await (const _ev of service.streamGenerate({ prompt: 'summarize', input })) {
      // drain stream
    }

    expect(reads).toBe(1);
    expect(stream).toHaveBeenCalledTimes(1);
    expect(capturedPrompt).toContain('"tag":"v1"');
  });

  it('preserves serialization for class instances with private fields, Temporal.Instant, boxed primitives, and JSON.rawJSON', async () => {
    class Money {
      #amount: number;
      constructor(amount: number) {
        this.#amount = amount;
      }
      toJSON() {
        return { amount: this.#amount, currency: 'USD' };
      }
    }

    const temporalGlobal = (
      globalThis as unknown as {
        Temporal?: { Instant?: { from(iso: string): unknown } };
      }
    ).Temporal;
    const jsonWithRaw = JSON as typeof JSON & { rawJSON?: (raw: string) => unknown };

    const makeInput = () => {
      const base: Record<string, unknown> = {
        money: new Money(42),
        boxedStr: new String('hi'),
        boxedNum: new Number(3),
        boxedBool: new Boolean(false),
        plainToJson: {
          count: 0,
          label: 'ok',
          toJSON() {
            this.count += 1;
            return { label: this.label, count: this.count };
          },
        },
      };
      if (temporalGlobal?.Instant) {
        base.instant = temporalGlobal.Instant.from('2025-01-01T00:00:00Z');
      }
      if (typeof jsonWithRaw.rawJSON === 'function') {
        base.raw = jsonWithRaw.rawJSON('12345');
      }
      return base;
    };

    const runWith = async (withExplainability: boolean) => {
      let capturedPrompt = '';
      const complete = vi.fn(async (req: { prompt: string }) => {
        capturedPrompt = req.prompt;
        return {
          content: '{"ok":true}',
          model: 'local',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        };
      });
      const provider = { name: 'local', complete } as unknown as AIProviderAdapter;
      const tracker = withExplainability ? createExplainabilityTracker() : undefined;
      const service = createAIService(singleProviderConfig(provider, { explainability: tracker }));
      await service.generate({ prompt: 'inspect', input: makeInput() });
      return { capturedPrompt, record: tracker?.getRecords()[0] };
    };

    const withoutExp = await runWith(false);
    const withExp = await runWith(true);

    expect(withExp.capturedPrompt).toBe(withoutExp.capturedPrompt);
    expect(withExp.capturedPrompt).toContain('"money":{"amount":42,"currency":"USD"}');
    expect(withExp.capturedPrompt).toContain('"boxedStr":"hi"');
    expect(withExp.capturedPrompt).toContain('"boxedNum":3');
    expect(withExp.capturedPrompt).toContain('"boxedBool":false');
    expect(withExp.capturedPrompt).toContain('"plainToJson":{"label":"ok","count":1}');
    if (temporalGlobal?.Instant) {
      expect(withExp.capturedPrompt).toContain('"instant":"2025-01-01T00:00:00Z"');
    }
    if (typeof jsonWithRaw.rawJSON === 'function') {
      expect(withExp.capturedPrompt).toContain('"raw":12345');
    }
    expect(withExp.record).toBeDefined();
    expect(JSON.stringify(withExp.record?.input)).not.toContain('[uncloneable]');
  });

  it.each([
    false,
    true,
  ])('handles memoizing and stateful plain-object getters identically with explainability on vs off (security=%s)', async (withSecurity) => {
    const securityConfig = withSecurity
      ? {
          mode: 'redact' as const,
          entities: [
            {
              name: 'User',
              fields: {
                ssn: {
                  type: 'string' as const,
                  options: { classification: 'highly_sensitive' as const },
                },
              },
            },
          ],
        }
      : undefined;

    const runCase = async (
      buildInput: () => Record<string, unknown>,
      withExplainability: boolean,
    ) => {
      let capturedPrompt = '';
      const complete = vi.fn(async (req: { prompt: string }) => {
        capturedPrompt = req.prompt;
        return {
          content: '{"ok":true}',
          model: 'local',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        };
      });
      const provider = { name: 'local', complete } as unknown as AIProviderAdapter;
      const tracker = withExplainability ? createExplainabilityTracker() : undefined;
      const service = createAIService(
        singleProviderConfig(provider, {
          explainability: tracker,
          security: securityConfig,
        }),
      );
      const input = buildInput();
      await service.generate({ prompt: 'inspect', input });
      return { capturedPrompt, record: tracker?.getRecords()[0], input };
    };

    // Key order 1: getter before backing field
    const buildGetterFirst = () => ({
      meta: {
        get full() {
          (this as { _c?: string })._c ??= 'v';
          return (this as { _c?: string })._c;
        },
        _c: undefined as string | undefined,
      },
    });
    const gfOff = await runCase(buildGetterFirst, false);
    const gfOn = await runCase(buildGetterFirst, true);
    expect(gfOn.capturedPrompt).toBe(gfOff.capturedPrompt);
    expect(gfOn.record?.input.meta).toEqual({ full: 'v', _c: 'v' });

    // Key order 2: backing field before getter
    const buildBackingFirst = () => ({
      meta: {
        _c: undefined as string | undefined,
        get full() {
          (this as { _c?: string })._c ??= 'v';
          return (this as { _c?: string })._c;
        },
      },
    });
    const bfOff = await runCase(buildBackingFirst, false);
    const bfOn = await runCase(buildBackingFirst, true);
    expect(bfOn.capturedPrompt).toBe(bfOff.capturedPrompt);
    expect(bfOn.record?.input.meta).toEqual({ _c: 'v', full: 'v' });

    // Counter-incrementing getter
    const buildCounter = () => ({
      meta: {
        reads: 0,
        get v() {
          this.reads += 1;
          return 'x';
        },
      },
    });
    const cntOff = await runCase(buildCounter, false);
    const cntOn = await runCase(buildCounter, true);
    expect(cntOn.capturedPrompt).toBe(cntOff.capturedPrompt);
    expect((cntOn.input.meta as { reads: number }).reads).toBe(1);
    expect(cntOn.record?.input.meta).toEqual({ reads: 1, v: 'x' });

    // Self-defining non-configurable property + deleting a temp property inside getter
    const buildDefineAndDelete = () => ({
      meta: {
        temp: 'ephemeral' as string | undefined,
        get computed() {
          delete this.temp;
          Object.defineProperty(this, 'computed', {
            value: 'memoized',
            enumerable: true,
            configurable: false,
          });
          return 'memoized';
        },
      },
    });
    const ddOff = await runCase(buildDefineAndDelete, false);
    const ddOn = await runCase(buildDefineAndDelete, true);
    expect(ddOn.capturedPrompt).toBe(ddOff.capturedPrompt);
    expect(ddOn.record?.input.meta).toEqual({ computed: 'memoized' });
    expect('temp' in (ddOn.input.meta as Record<string, unknown>)).toBe(false);

    // Self-defining non-configurable object-valued and array-valued memoizing getters
    const buildObjectMemoize = () => ({
      meta: {
        get obj() {
          const val = { nested: 'ok' };
          Object.defineProperty(this, 'obj', {
            value: val,
            enumerable: true,
            configurable: false,
            writable: false,
          });
          return val;
        },
        get arr() {
          const val = [1, 2, 3];
          Object.defineProperty(this, 'arr', {
            value: val,
            enumerable: true,
            configurable: false,
            writable: false,
          });
          return val;
        },
      },
    });
    const omOff = await runCase(buildObjectMemoize, false);
    const omOn = await runCase(buildObjectMemoize, true);
    expect(omOn.capturedPrompt).toBe(omOff.capturedPrompt);
    expect(omOn.record?.input.meta).toEqual({ obj: { nested: 'ok' }, arr: [1, 2, 3] });

    // Object.freeze(this) / Object.seal(this) / Object.preventExtensions(this) inside getter
    const buildFreezeInsideGetter = () => ({
      meta: {
        a: { k: 1 },
        get locked() {
          Object.freeze(this);
          return 'frozen';
        },
      },
      sealed: {
        b: 2,
        get tag() {
          Object.seal(this);
          return 'sealed';
        },
      },
    });
    const frOff = await runCase(buildFreezeInsideGetter, false);
    const frOn = await runCase(buildFreezeInsideGetter, true);
    expect(frOn.capturedPrompt).toBe(frOff.capturedPrompt);
    expect(Object.isFrozen(frOn.input.meta)).toBe(true);
    expect(Object.isSealed(frOn.input.sealed)).toBe(true);
    expect(frOn.record?.input.meta).toEqual({ a: { k: 1 }, locked: 'frozen' });
    expect(frOn.record?.input.sealed).toEqual({ b: 2, tag: 'sealed' });
  });

  it.each([
    false,
    true,
  ])('reads class-container getters and private-field toJSON once and preserves explainability fidelity (security=%s)', async (withSecurity) => {
    const securityConfig = withSecurity
      ? {
          mode: 'redact' as const,
          entities: [
            {
              name: 'User',
              fields: {
                ssn: {
                  type: 'string' as const,
                  options: { classification: 'highly_sensitive' as const },
                },
              },
            },
          ],
        }
      : undefined;

    class Box {
      meta: { readonly tag: string };
      constructor(meta: { readonly tag: string }) {
        this.meta = meta;
      }
    }
    class Secret {
      #s = 'ok';
      calls = 0;
      toJSON() {
        this.calls += 1;
        return { s: this.#s, count: this.calls };
      }
    }
    class TaggedList extends Array<string> {
      #prefix = 'tag';
      calls = 0;
      toJSON() {
        this.calls += 1;
        return [this.#prefix, ...this];
      }
    }

    const temporalGlobal = (
      globalThis as {
        Temporal?: { Instant?: { from: (iso: string) => unknown } };
      }
    ).Temporal;
    const jsonWithRaw = JSON as typeof JSON & { rawJSON?: (raw: string) => unknown };

    const runCase = async (withExplainability: boolean) => {
      let capturedPrompt = '';
      const complete = vi.fn(async (req: { prompt: string }) => {
        capturedPrompt = req.prompt;
        return {
          content: '{"ok":true}',
          model: 'local',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        };
      });
      const provider = { name: 'local', complete } as unknown as AIProviderAdapter;
      const tracker = withExplainability ? createExplainabilityTracker() : undefined;
      const service = createAIService(
        singleProviderConfig(provider, {
          explainability: tracker,
          security: securityConfig,
        }),
      );

      let tagReads = 0;
      const secret = new Secret();
      const list = new TaggedList('a', 'b');
      const input: Record<string, unknown> = {
        ssn: '123-45-6789',
        box: new Box({
          get tag() {
            tagReads += 1;
            return tagReads === 1 ? 'v1' : 'v2';
          },
        }),
        secret,
        list,
        boxedNum: new Number(42),
        boxedStr: new String('hi'),
        boxedBool: new Boolean(true),
      };
      if (temporalGlobal?.Instant) {
        input.instant = temporalGlobal.Instant.from('2025-01-01T00:00:00Z');
      }
      if (typeof jsonWithRaw.rawJSON === 'function') {
        input.raw = jsonWithRaw.rawJSON('12345');
      }

      await service.generate({ prompt: 'inspect', input });
      return {
        capturedPrompt,
        record: tracker?.getRecords()[0],
        tagReads,
        secretCalls: secret.calls,
        listCalls: list.calls,
      };
    };

    const off = await runCase(false);
    const on = await runCase(true);

    if (!withSecurity) {
      expect(on.capturedPrompt).toBe(off.capturedPrompt);
    } else {
      // With explainability on, the read-once view shares the single getter read across
      // security scanning, prompt serialization, and explainability snapshotting.
      expect(on.capturedPrompt).toContain('"tag":"v1"');
      expect(on.capturedPrompt).not.toContain('"tag":"v2"');
      expect(on.capturedPrompt.replace('"tag":"v1"', '"tag":"v2"')).toBe(off.capturedPrompt);
    }
    expect(on.tagReads).toBe(1);
    expect(on.secretCalls).toBe(1);
    expect(on.listCalls).toBe(1);
    expect(on.record?.input.box).toEqual({ meta: { tag: 'v1' } });
    expect(on.record?.input.secret).toEqual({ s: 'ok', count: 1 });
    expect(on.record?.input.list).toEqual(['tag', 'a', 'b']);
    expect(on.record?.input.boxedNum).toBe(42);
    expect(on.record?.input.boxedStr).toBe('hi');
    expect(on.record?.input.boxedBool).toBe(true);
    if (temporalGlobal?.Instant) {
      expect(on.record?.input.instant).toBe('2025-01-01T00:00:00Z');
    }
    if (typeof jsonWithRaw.rawJSON === 'function') {
      expect(JSON.stringify(on.record?.input.raw)).toBe('12345');
    }
  });

  it('redacts classified fields inside objects with own toJSON, nested/root/class-assigned, and Array subclasses', async () => {
    const securityConfig = {
      mode: 'redact' as const,
      entities: [
        {
          name: 'User',
          fields: {
            ssn: {
              type: 'string' as const,
              options: { classification: 'highly_sensitive' as const },
            },
          },
        },
      ],
    };

    const runCase = async (input: Record<string, unknown>, withExplainability: boolean) => {
      let capturedPrompt = '';
      const complete = vi.fn(async (req: { prompt: string }) => {
        capturedPrompt = req.prompt;
        return {
          content: '{"ok":true}',
          model: 'local',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        };
      });
      const provider = { name: 'local', complete } as unknown as AIProviderAdapter;
      const tracker = withExplainability ? createExplainabilityTracker() : undefined;
      const service = createAIService(
        singleProviderConfig(provider, { explainability: tracker, security: securityConfig }),
      );
      await service.generate({ prompt: 'inspect', input });
      return { capturedPrompt, record: tracker?.getRecords()[0] };
    };

    // 1. Nested object with own toJSON() { return { ...this }; }
    const nestedOff = await runCase(
      {
        user: {
          ssn: '123-45-6789',
          name: 'alice',
          toJSON() {
            return { ...this };
          },
        },
      },
      false,
    );
    const nestedOn = await runCase(
      {
        user: {
          ssn: '123-45-6789',
          name: 'alice',
          toJSON() {
            return { ...this };
          },
        },
      },
      true,
    );
    expect(nestedOn.capturedPrompt).toBe(nestedOff.capturedPrompt);
    expect(nestedOn.capturedPrompt).not.toContain('123-45-6789');
    expect(nestedOn.capturedPrompt).toContain('[REDACTED]');
    expect(nestedOn.record?.input.user).toEqual({ ssn: '[REDACTED]', name: 'alice' });

    // 2. Root input with own toJSON()
    const rootOn = await runCase(
      {
        ssn: '123-45-6789',
        name: 'bob',
        toJSON() {
          return { ...this };
        },
      },
      true,
    );
    expect(rootOn.capturedPrompt).not.toContain('123-45-6789');
    expect(rootOn.capturedPrompt).toContain('[REDACTED]');
    expect(rootOn.record?.input).toEqual({ ssn: '[REDACTED]', name: 'bob' });

    // 3. Class instance assigning this.toJSON in constructor (method, arrow, bound, closure)
    class OwnToJsonUser {
      ssn = '123-45-6789';
      name = 'carol';
      toJSON: () => Record<string, unknown>;
      constructor() {
        this.toJSON = function (this: Record<string, unknown>) {
          return { ...this };
        };
      }
    }
    class ArrowToJsonUser {
      ssn = '123-45-6789';
      name = 'dave';
      toJSON = () => ({ ssn: this.ssn, name: this.name });
    }
    class BoundToJsonUser {
      ssn = '123-45-6789';
      name = 'erin';
      constructor() {
        this.toJSON = this.toJSON.bind(this);
      }
      toJSON() {
        return { ssn: this.ssn, name: this.name };
      }
    }
    const secretClosureVal = '123-45-6789';
    let statefulCalls = 0;
    const closureUser = {
      ssn: secretClosureVal,
      name: 'frank',
      toJSON() {
        statefulCalls += 1;
        return { ssn: secretClosureVal, n: statefulCalls };
      },
    };
    for (const [label, user] of [
      ['method', new OwnToJsonUser()],
      ['arrow', new ArrowToJsonUser()],
      ['bound', new BoundToJsonUser()],
      ['closure', closureUser],
    ] as const) {
      for (const withExp of [false, true]) {
        const res = await runCase({ user }, withExp);
        expect(res.capturedPrompt, `${label} (exp=${withExp})`).not.toContain('123-45-6789');
        expect(res.capturedPrompt, `${label} (exp=${withExp})`).toContain('[REDACTED]');
        if (withExp) {
          expect(JSON.stringify(res.record?.input.user)).not.toContain('123-45-6789');
          expect(JSON.stringify(res.record?.input.user)).toContain('[REDACTED]');
        }
      }
    }
    expect(statefulCalls).toBe(0);

    // 4. Array subclass element redaction preserves read-once on sibling elements
    class CustomList extends Array<unknown> {}
    let siblingReads = 0;
    const items = new CustomList(
      { ssn: '123-45-6789' },
      {
        get tag() {
          siblingReads += 1;
          return `v${siblingReads}`;
        },
      },
    );
    const listOn = await runCase({ items }, true);
    expect(siblingReads).toBe(1);
    expect(listOn.capturedPrompt).not.toContain('123-45-6789');
    expect(listOn.capturedPrompt).toContain('"tag":"v1"');
    expect(listOn.record?.input.items).toEqual([{ ssn: '[REDACTED]' }, { tag: 'v1' }]);
  });

  it.each([
    false,
    true,
  ])('preserves nested read-once, null-proto/array freeze, tagged classes, single-step toJSON, key-varying toJSON, snapshot isolation, and constructor.name (security=%s)', async (withSecurity) => {
    const securityConfig = withSecurity
      ? {
          mode: 'redact' as const,
          entities: [
            {
              name: 'User',
              fields: {
                ssn: {
                  type: 'string' as const,
                  options: { classification: 'highly_sensitive' as const },
                },
              },
            },
          ],
        }
      : undefined;

    let capturedPrompt = '';
    const complete = vi.fn(async (req: { prompt: string }) => {
      capturedPrompt = req.prompt;
      return {
        content: '{"ok":true}',
        model: 'local',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      };
    });
    const provider = { name: 'local', complete } as unknown as AIProviderAdapter;
    const tracker = createExplainabilityTracker();
    const service = createAIService(
      singleProviderConfig(provider, { explainability: tracker, security: securityConfig }),
    );

    let memoNestedReads = 0;
    let frozenNestedReads = 0;
    let taggedCalls = 0;

    class TaggedSecret {
      #secret = 'hidden-ok';
      get [Symbol.toStringTag]() {
        return 'TaggedSecret';
      }
      toJSON() {
        taggedCalls += 1;
        return { s: this.#secret, call: taggedCalls };
      }
    }

    class InnerShown {
      shown = true;
      toJSON() {
        return { replaced: true };
      }
    }

    class OuterWrapper {
      toJSON() {
        return new InnerShown();
      }
    }

    class CloneSelf {
      v = 1;
      toJSON() {
        return new CloneSelf();
      }
    }

    class KeyVarying {
      base = 'yes';
      toJSON(key: string) {
        return key === 'first' ? this : 'second';
      }
    }

    class Child {}

    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto.a = 1;
    Object.defineProperty(nullProto, 'lock', {
      enumerable: true,
      configurable: true,
      get() {
        Object.freeze(this);
        return 'locked';
      },
    });

    const repeatFreezeArr: unknown[] = [0, 2];
    Object.defineProperty(repeatFreezeArr, '0', {
      enumerable: true,
      configurable: true,
      get() {
        Object.freeze(this);
        Object.freeze(this);
        return 1;
      },
    });

    let depChildReads = 0;
    const depParent = {
      child: {
        get tag() {
          depChildReads += 1;
          if (depChildReads > 1) throw new Error('second child read exploded');
          return `dep-${depChildReads}`;
        },
      },
      get combined() {
        return `via-${this.child.tag}`;
      },
    };

    const userProxyTarget = { field: 'old' };
    const userProxy = new Proxy(userProxyTarget, {
      get(target, prop, receiver) {
        if (prop === 'field') return 'new';
        return Reflect.get(target, prop, receiver);
      },
    });

    const keyRecursive = {
      secret: 'raw',
      toJSON(key: string): unknown {
        return key === 'inner' ? 'ok' : { inner: this };
      },
    };

    const toJsonFreezer: Record<string, unknown> = {
      v: 1,
      toJSON() {
        Object.freeze(this);
        return { v: this.v, froze: true };
      },
    };

    const toJsonDefiner: Record<string, unknown> = {
      v: 2,
      toJSON() {
        Object.defineProperty(this, 'pinned', {
          value: { ok: true },
          enumerable: true,
          configurable: false,
          writable: false,
        });
        return { v: this.v, pinned: (this as { pinned?: unknown }).pinned };
      },
    };

    const selfReturning: Record<string, unknown> = {
      v: 1,
      toJSON() {
        return this;
      },
    };

    const sharedKeyVarying = new KeyVarying();
    const input = {
      ssn: '123-45-6789',
      memoParent: {
        get computed() {
          const val = {
            get tag() {
              memoNestedReads += 1;
              return memoNestedReads;
            },
          };
          Object.defineProperty(this, 'computed', {
            value: val,
            enumerable: true,
            configurable: false,
            writable: false,
          });
          return val;
        },
      },
      frozenParent: {
        child: {
          get tag() {
            frozenNestedReads += 1;
            return frozenNestedReads;
          },
        },
        get lock() {
          Object.freeze(this);
          return 'ok';
        },
      },
      nullProto,
      repeatFreezeArr,
      depParent,
      userProxy,
      keyRecursive,
      toJsonFreezer,
      toJsonDefiner,
      tagged: new TaggedSecret(),
      outer: new OuterWrapper(),
      cloneSelf: new CloneSelf(),
      selfReturning,
      first: sharedKeyVarying,
      second: sharedKeyVarying,
      childHolder: {
        child: new Child(),
        toJSON() {
          return { ctor: this.child.constructor.name };
        },
      },
    };

    await service.generate({ prompt: 'inspect', input });

    // Mutate selfReturning after generate() to prove snapshot isolation
    selfReturning.leaked = 'mutated-after';

    expect(memoNestedReads).toBe(1);
    expect(frozenNestedReads).toBe(1);
    expect(taggedCalls).toBe(1);
    expect(depChildReads).toBe(1);
    expect(Object.isFrozen(nullProto)).toBe(true);
    expect(Object.isFrozen(repeatFreezeArr)).toBe(true);
    expect(Object.isFrozen(toJsonFreezer)).toBe(true);

    const record = tracker.getRecords()[0];
    expect(record).toBeDefined();
    expect(capturedPrompt).toContain('"memoParent":{"computed":{"tag":1}}');
    expect(record?.input.memoParent).toEqual({ computed: { tag: 1 } });
    expect(capturedPrompt).toContain('"frozenParent":{"child":{"tag":1},"lock":"ok"}');
    expect(record?.input.frozenParent).toEqual({ child: { tag: 1 }, lock: 'ok' });
    expect(record?.input.nullProto).toEqual({ a: 1, lock: 'locked' });
    expect(record?.input.repeatFreezeArr).toEqual([1, 2]);
    expect(capturedPrompt).toContain(
      '"depParent":{"child":{"tag":"dep-1"},"combined":"via-dep-1"}',
    );
    expect(record?.input.depParent).toEqual({ child: { tag: 'dep-1' }, combined: 'via-dep-1' });
    expect(capturedPrompt).toContain('"userProxy":{"field":"new"}');
    expect(record?.input.userProxy).toEqual({ field: 'new' });
    expect(capturedPrompt).toContain('"keyRecursive":{"inner":"ok"}');
    expect(record?.input.keyRecursive).toEqual({ inner: 'ok' });
    expect(capturedPrompt).toContain('"toJsonFreezer":{"v":1,"froze":true}');
    expect(record?.input.toJsonFreezer).toEqual({ v: 1, froze: true });
    expect(capturedPrompt).toContain('"toJsonDefiner":{"v":2,"pinned":{"ok":true}}');
    expect(record?.input.toJsonDefiner).toEqual({ v: 2, pinned: { ok: true } });
    expect(capturedPrompt).toContain('"tagged":{"s":"hidden-ok","call":1}');
    expect(record?.input.tagged).toEqual({ s: 'hidden-ok', call: 1 });
    expect(capturedPrompt).toContain('"outer":{"shown":true}');
    expect(record?.input.outer).toEqual({ shown: true });
    expect(capturedPrompt).toContain('"cloneSelf":{"v":1}');
    expect(record?.input.cloneSelf).toEqual({ v: 1 });
    expect(JSON.stringify(record?.input.selfReturning)).toBe('{"v":1}');
    expect(record?.input.first).toEqual({ base: 'yes' });
    expect(record?.input.second).toBe('second');
    expect(capturedPrompt).toContain('"childHolder":{"ctor":"Child"}');
    expect(record?.input.childHolder).toEqual({ ctor: 'Child' });
  });

  it('supports z.unknown().readonly() prompt schemas and preserves boxed BigInt serialization failure', async () => {
    let capturedPrompt = '';
    const complete = vi.fn(async (req: { prompt: string }) => {
      capturedPrompt = req.prompt;
      return {
        content: '{"summary":"ok"}',
        model: 'local',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      };
    });
    const provider = { name: 'local', complete } as unknown as AIProviderAdapter;
    const promptRegistry = new PromptRegistry();
    promptRegistry.register(
      definePrompt({
        name: 'readonlyPrompt',
        description: 'Validate readonly unknown',
        input: z.object({ u: z.unknown().readonly() }),
        output: z.object({ summary: z.string() }),
      }),
    );
    const tracker = createExplainabilityTracker();
    const service = createAIService(
      singleProviderConfig(provider, { promptRegistry, explainability: tracker }),
    );

    let nestedReads = 0;
    const input = {
      u: [
        1,
        {
          a: 2,
          get tag() {
            nestedReads += 1;
            return nestedReads;
          },
        },
      ],
    };

    await service.generate({ prompt: 'readonlyPrompt', input });
    expect(nestedReads).toBe(1);
    expect(capturedPrompt).toContain('"u":[1,{"a":2,"tag":1}]');
    expect(tracker.getRecords()[0]?.input.u).toEqual([1, { a: 2, tag: 1 }]);

    // Boxed BigInt must still fail serialization identically to explainability-off
    await expect(
      service.generate({ prompt: 'inspect', input: { big: Object(1n) } }),
    ).rejects.toThrow();
  });

  it('handles pre-frozen dependent getters, freeze-then-read, readonly class instances, and toJSON defining non-configurable nested getters', async () => {
    let capturedPrompt = '';
    const complete = vi.fn(async (req: { prompt: string }) => {
      capturedPrompt = req.prompt;
      return {
        content: '{"summary":"ok"}',
        model: 'local',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      };
    });
    const provider = { name: 'local', complete } as unknown as AIProviderAdapter;
    const promptRegistry = new PromptRegistry();
    promptRegistry.register(
      definePrompt({
        name: 'readonlyAll',
        description: 'Validate readonly inputs',
        input: z.object({
          order: z.unknown().readonly(),
          cls: z.unknown().readonly(),
          scannedGetter: z.unknown().readonly(),
          toJsonPinned: z.unknown(),
        }),
        output: z.object({ summary: z.string() }),
      }),
    );
    const tracker = createExplainabilityTracker();
    const service = createAIService(
      singleProviderConfig(provider, {
        promptRegistry,
        explainability: tracker,
        security: {
          mode: 'redact',
          entities: [
            {
              name: 'User',
              fields: {
                ssn: { type: 'string', options: { classification: 'highly_sensitive' } },
              },
            },
          ],
        },
      }),
    );

    const order = Object.freeze({
      items: Object.freeze([{ q: 2 }, { q: 3 }]),
      get total() {
        return this.items.reduce((a, i) => a + i.q, 0);
      },
    });

    class RecordModel {
      name = 'alpha';
    }

    let scannedReads = 0;
    const scannedGetter = {
      get value() {
        scannedReads += 1;
        if (scannedReads > 1) throw new Error('getter re-executed after freeze');
        return 'once';
      },
    };

    let pinnedTagReads = 0;
    const toJsonPinned: Record<string, unknown> = {
      toJSON() {
        Object.defineProperty(this, 'pinned', {
          value: {
            get tag() {
              pinnedTagReads += 1;
              return pinnedTagReads;
            },
          },
          enumerable: true,
          configurable: false,
          writable: false,
        });
        return this;
      },
    };

    await service.generate({
      prompt: 'readonlyAll',
      input: {
        order,
        cls: new RecordModel(),
        scannedGetter,
        toJsonPinned,
      },
    });

    expect(scannedReads).toBe(1);
    expect(pinnedTagReads).toBe(1);
    expect(capturedPrompt).toContain('"total":5');
    expect(capturedPrompt).toContain('"cls":{"name":"alpha"}');
    expect(capturedPrompt).toContain('"value":"once"');
    expect(capturedPrompt).toContain('"pinned":{"tag":1}');

    const record = tracker.getRecords()[0];
    expect(record?.input.cls).toEqual({ name: 'alpha' });
    expect(record?.input.scannedGetter).toEqual({ value: 'once' });
    expect(record?.input.toJsonPinned).toEqual({ pinned: { tag: 1 } });
  });

  it.each([
    false,
    true,
  ])('handles frozen-parent toJSON child caching, mutating/redefining toJSON without proxy leaks, and readonly Array subclasses (security=%s)', async (withSecurity) => {
    let capturedPrompt = '';
    const complete = vi.fn(async (req: { prompt: string }) => {
      capturedPrompt = req.prompt;
      return {
        content: '{"ok":true}',
        model: 'local',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      };
    });
    const provider = { name: 'local', complete } as unknown as AIProviderAdapter;
    const tracker = createExplainabilityTracker();

    class Rows extends Array<number> {}
    const rows = new Rows(1, 2);

    let frozenChildReads = 0;
    const frozenParent = Object.freeze({
      child: {
        get tag() {
          frozenChildReads += 1;
          if (frozenChildReads > 1) throw new Error('repeated child read');
          return 'single';
        },
      },
      toJSON() {
        return { tag: this.child.tag, child: this.child };
      },
    });

    const trimmedObj = {
      _v: ' a ',
      get v() {
        return this._v;
      },
      set v(x: string) {
        this._v = x;
      },
      toJSON() {
        this.v = this.v.trim();
        return this;
      },
    };

    const redefinedObj = {
      get v() {
        return 'old';
      },
      toJSON() {
        Object.defineProperty(this, 'v', {
          get: () => 'new',
          enumerable: true,
          configurable: true,
        });
        return this;
      },
    };

    const copyTarget: {
      child: { k: number };
      items: Array<{ k: number }>;
      copy?: { k: number };
      filtered?: Array<{ k: number }>;
      view?: { c: { k: number } };
      me?: unknown;
      selfProp?: unknown;
    } = {
      child: { k: 42 },
      items: [{ k: 1 }, { k: 2 }],
    };
    Object.defineProperty(copyTarget, 'toJSON', {
      enumerable: false,
      configurable: true,
      value() {
        this.copy = this.child;
        this.filtered = this.items.filter((it: { k: number }) => it.k > 0);
        this.view = { c: this.child };
        this.me = this;
        Object.defineProperty(this, 'selfProp', {
          value: this,
          enumerable: false,
          configurable: true,
        });
        return { k: this.child.k };
      },
    });

    const frozenCheck = Object.freeze({
      a: 1,
      toJSON() {
        if (!Object.isFrozen(this)) {
          (this as unknown as { memo: number }).memo = 1;
        }
        return { a: this.a, frozen: Object.isFrozen(this), extensible: Object.isExtensible(this) };
      },
    });

    const sealWriteFreeze = {
      val: 'old',
      toJSON() {
        Object.seal(this);
        this.val = 'new';
        Object.freeze(this);
        return { val: this.val };
      },
    };

    const dependentGetter = {
      _n: -1,
      get n() {
        return this._n;
      },
      toJSON() {
        if (this.n < 0) this._n = 0;
        return this;
      },
    };

    const nestedMutation = {
      items: [1, 2],
      get total() {
        return this.items.reduce((acc, x) => acc + x, 0);
      },
      toJSON() {
        const before = this.total;
        this.items.push(3);
        return { before, after: this.total };
      },
    };

    const promptRegistry = new PromptRegistry();
    promptRegistry.register({
      name: 'r9Check',
      description: 'Readonly schema prompt',
      input: z.object({
        frozenParent: z.unknown().readonly(),
        trimmedObj: z.unknown(),
        redefinedObj: z.unknown(),
        copyTarget: z.unknown(),
        rows: z.unknown().readonly(),
        frozenCheck: z.unknown(),
        sealWriteFreeze: z.unknown(),
        dependentGetter: z.unknown(),
        nestedMutation: z.unknown(),
      }),
      output: z.object({ ok: z.boolean() }),
    });
    const serviceWithPrompts = createAIService(
      singleProviderConfig(provider, {
        explainability: tracker,
        prompts: promptRegistry,
        ...(withSecurity
          ? {
              security: {
                mode: 'redact' as const,
                entities: [
                  {
                    name: 'User',
                    fields: {
                      ssn: {
                        type: 'string' as const,
                        options: { classification: 'highly_sensitive' as const },
                      },
                    },
                  },
                ],
              },
            }
          : {}),
      }),
    );

    await serviceWithPrompts.generate({
      prompt: 'r9Check',
      input: {
        frozenParent,
        trimmedObj,
        redefinedObj,
        copyTarget,
        rows,
        frozenCheck,
        sealWriteFreeze,
        dependentGetter,
        nestedMutation,
      },
    });

    expect(frozenChildReads).toBe(1);
    expect(capturedPrompt).toContain('"frozenParent":{"tag":"single","child":{"tag":"single"}}');
    expect(capturedPrompt).toContain('"trimmedObj":{"_v":"a","v":"a"}');
    expect(capturedPrompt).toContain('"redefinedObj":{"v":"new"}');
    expect(capturedPrompt).toContain('"rows":[1,2]');
    expect(capturedPrompt).toContain('"frozenCheck":{"a":1,"frozen":true,"extensible":false}');
    expect(capturedPrompt).toContain('"sealWriteFreeze":{"val":"new"}');
    expect(capturedPrompt).toContain('"dependentGetter":{"_n":0,"n":0}');
    expect(capturedPrompt).toContain('"nestedMutation":{"before":3,"after":6}');

    // Caller's input must NOT hold any read-once proxy after generate()
    expect(copyTarget.copy).toBe(copyTarget.child);
    expect(copyTarget.me).toBe(copyTarget);
    expect(copyTarget.selfProp).toBe(copyTarget);
    expect(copyTarget.filtered?.[0]).toBe(copyTarget.items[0]);
    expect(copyTarget.view?.c).toBe(copyTarget.child);
    expect(() =>
      structuredClone({
        copy: copyTarget.copy,
        filtered: copyTarget.filtered,
        view: copyTarget.view,
      }),
    ).not.toThrow();

    const record = tracker.getRecords()[0];
    expect(record?.input.frozenParent).toEqual({ tag: 'single', child: { tag: 'single' } });
    expect(record?.input.trimmedObj).toEqual({ _v: 'a', v: 'a' });
    expect(record?.input.redefinedObj).toEqual({ v: 'new' });
    expect(Array.from(record?.input.rows as number[])).toEqual([1, 2]);
    expect(record?.input.frozenCheck).toEqual({ a: 1, frozen: true, extensible: false });
    expect(record?.input.sealWriteFreeze).toEqual({ val: 'new' });
    expect(record?.input.dependentGetter).toEqual({ _n: 0, n: 0 });
    expect(record?.input.nestedMutation).toEqual({ before: 3, after: 6 });

    // R11 regressions: cyclic write (no stack overflow), unrelated ancestor getter (no prompt/record divergence),
    // shared/cyclic in-place unwrapping + later caller write visibility, indexed array getter preservation,
    // and frozen array Object.isFrozen(this) inside toJSON.
    let ancestorIdReads = 0;
    const cyclicParent: Record<string, unknown> = {
      get id() {
        ancestorIdReads += 1;
        return `id-${ancestorIdReads}`;
      },
      child: null as unknown,
    };
    const cyclicChild: Record<string, unknown> = {
      parent: cyclicParent,
      v: 'ok',
    };
    Object.defineProperty(cyclicChild, 'toJSON', {
      enumerable: false,
      configurable: true,
      value() {
        const parentId = (this.parent as { id: string }).id;
        this.memo = this.v;
        this.me = this;
        this.me.n = ((this.me.n as number | undefined) ?? 0) + 1;
        return { parentId, memo: this.memo, n: this.me.n };
      },
    });
    cyclicParent.child = cyclicChild;

    const aliasHolder: Record<string, unknown> = {
      child: { k: 7 },
      pair: null,
      view: null,
      indexedArr: null,
    };
    let indexedGetterReads = 0;
    Object.defineProperty(aliasHolder, 'toJSON', {
      enumerable: false,
      configurable: true,
      value() {
        const v: Record<string, unknown> = { c: this.child };
        v.self = v;
        this.pair = [v, v];
        this.view = v;
        v.n = 2;
        const arr: unknown[] = [];
        Object.defineProperty(arr, '0', {
          enumerable: true,
          configurable: true,
          get() {
            indexedGetterReads += 1;
            if (indexedGetterReads > 1) throw new Error('indexed getter read twice');
            return 'once-elem';
          },
        });
        this.indexedArr = arr;
        return {
          viewN: (this.view as { n: number }).n,
          firstElem: (this.indexedArr as string[])[0],
        };
      },
    });

    const frozenArr = [1, 2] as unknown as number[] & { toJSON?: () => unknown };
    Object.defineProperty(frozenArr, 'toJSON', {
      enumerable: false,
      configurable: false,
      writable: false,
      value() {
        return {
          len: this.length,
          frozen: Object.isFrozen(this),
          extensible: Object.isExtensible(this),
        };
      },
    });
    Object.freeze(frozenArr);

    const tracker2 = createExplainabilityTracker();
    let capturedPrompt2 = '';
    const complete2 = vi.fn(async (req: { prompt: string }) => {
      capturedPrompt2 = req.prompt;
      return {
        content: '{"ok":true}',
        model: 'local',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      };
    });
    const service2 = createAIService(
      singleProviderConfig({ name: 'local', complete: complete2 } as unknown as AIProviderAdapter, {
        explainability: tracker2,
      }),
    );

    await service2.generate({
      prompt: 'r11Check',
      input: {
        cyclicParent,
        aliasHolder,
        frozenArr,
      },
    });

    expect(ancestorIdReads).toBe(1);
    expect(indexedGetterReads).toBe(1);
    expect(capturedPrompt2).toContain('"parentId":"id-1"');
    expect(capturedPrompt2).toContain('"viewN":2');
    expect(capturedPrompt2).toContain('"firstElem":"once-elem"');
    expect(capturedPrompt2).toContain('"frozenArr":{"len":2,"frozen":true,"extensible":false}');

    const rec2 = tracker2.getRecords()[0];
    expect((rec2?.input.cyclicParent as { id: string }).id).toBe('id-1');
    expect(rec2?.input.frozenArr).toEqual({ len: 2, frozen: true, extensible: false });

    // Shared alias identity preserved and zero proxies leaked into caller's object graph
    const pair = aliasHolder.pair as Record<string, unknown>[];
    expect(pair[0]).toBe(pair[1]);
    expect(pair[0]?.c).toBe(aliasHolder.child);
    expect(pair[1]?.c).toBe(aliasHolder.child);
    expect(() => structuredClone(pair)).not.toThrow();

    // R12 regressions:
    // 1. Transitive getter invalidation (outer -> inner -> n)
    const transitive: Record<string, unknown> = {
      _n: 3,
      get inner() {
        return this._n;
      },
      get outer() {
        return this.inner;
      },
    };
    Object.defineProperty(transitive, 'toJSON', {
      enumerable: false,
      configurable: true,
      value() {
        const before = this.outer;
        this._n = 5;
        const after = this.outer;
        return { before, after };
      },
    });

    // 2. Class instance getters invalidated on direct property write, setter write, and method call
    class Counter {
      _n = 1;
      get dbl() {
        return this._n * 2;
      }
      set val(v: number) {
        this._n = v;
      }
      bump() {
        this._n += 3;
      }
    }
    const classParent: Record<string, unknown> = {
      child: new Counter(),
      get parentDbl() {
        return (this.child as Counter).dbl;
      },
    };
    Object.defineProperty(classParent, 'toJSON', {
      enumerable: false,
      configurable: true,
      value() {
        const c = this.child as Counter;
        const a = this.parentDbl;
        c._n = 5;
        const b = this.parentDbl;
        c.val = 7;
        const d = this.parentDbl;
        c.bump();
        const e = this.parentDbl;
        return { a, b, d, e };
      },
    });

    // 3. Plain object setter write via proxy.set invalidates dependent getters
    const setterParent: Record<string, unknown> = {
      child: {
        _n: 1,
        get dbl() {
          return this._n * 2;
        },
        set n(v: number) {
          this._n = v;
        },
      },
      get total() {
        return (this.child as { dbl: number }).dbl;
      },
    };
    Object.defineProperty(setterParent, 'toJSON', {
      enumerable: false,
      configurable: true,
      value() {
        const before = this.total;
        (this.child as { n: number }).n = 5;
        const after = this.total;
        return { before, after };
      },
    });

    // 4. Array non-index property write does NOT invalidate length; length truncation DOES invalidate removed index
    let arrLenGetterReads = 0;
    const arrSub: number[] & { memo?: number } = [10, 20, 30];
    const arrayParent: Record<string, unknown> = {
      arr: arrSub,
      get lenTag() {
        arrLenGetterReads += 1;
        return `${(this.arr as number[]).length}-${arrLenGetterReads}`;
      },
      get third() {
        return (this.arr as number[])[2];
      },
    };
    Object.defineProperty(arrayParent, 'toJSON', {
      enumerable: false,
      configurable: true,
      value() {
        const tag1 = this.lenTag;
        (this.arr as number[] & { memo?: number }).memo = 1;
        const tag2 = this.lenTag;
        const beforeThird = this.third;
        (this.arr as number[]).length = 1;
        const afterThird = this.third;
        return { tag1, tag2, beforeThird, afterThird };
      },
    });

    // 5. Conditional getter detaches obsolete subscriptions when switching branches
    let condReads = 0;
    const condObj: Record<string, unknown> = {
      useA: true,
      a: 'A1',
      b: 'B1',
      get picked() {
        condReads += 1;
        return this.useA ? this.a : this.b;
      },
    };
    Object.defineProperty(condObj, 'toJSON', {
      enumerable: false,
      configurable: true,
      value() {
        const v1 = this.picked;
        this.useA = false;
        const v2 = this.picked;
        this.a = 'A2'; // obsolete dependency — must NOT trigger a 3rd read
        const v3 = this.picked;
        return { v1, v2, v3 };
      },
    });

    // 6. Object.keys / `in` / delete tracking
    const keysObj: Record<string, unknown> = {
      items: { a: 1 } as Record<string, number>,
      get count() {
        return Object.keys(this.items as Record<string, number>).length;
      },
      get hasB() {
        return 'b' in (this.items as Record<string, number>);
      },
    };
    Object.defineProperty(keysObj, 'toJSON', {
      enumerable: false,
      configurable: true,
      value() {
        const c1 = this.count;
        const h1 = this.hasB;
        (this.items as Record<string, number>).b = 2;
        const c2 = this.count;
        const h2 = this.hasB;
        delete (this.items as Record<string, number>).a;
        const c3 = this.count;
        return { c1, h1, c2, h2, c3 };
      },
    });

    // 7. Frozen & configurable-readonly container unwrapping + frozen array child check
    const rawLeaf = { id: 'leaf' };
    const frozenChildArr = Object.freeze([1, 2, 3]);
    const freezeHolder: Record<string, unknown> = {
      child: rawLeaf,
      frozenChildArr,
      box: null,
      frozenBoxArr: null,
      cfgReadonly: null,
    };
    Object.defineProperty(freezeHolder, 'toJSON', {
      enumerable: false,
      configurable: true,
      value() {
        this.box = Object.freeze({ c: this.child });
        this.frozenBoxArr = Object.freeze([this.child]);
        const cfgObj: Record<string, unknown> = {};
        Object.defineProperty(cfgObj, 'c', {
          value: this.child,
          writable: false,
          configurable: true,
          enumerable: true,
        });
        this.cfgReadonly = cfgObj;
        return {
          childFrozen: Object.isFrozen(this.frozenChildArr),
          boxId: (this.box as { c: { id: string } }).c.id,
        };
      },
    });

    // 8. Non-extensible class instance with own getter deleting a configurable own property
    class DeletingNonExtensible {
      tmp: string | undefined = 'gone';
      constructor() {
        Object.defineProperty(this, 'val', {
          enumerable: true,
          configurable: true,
          get: () => {
            delete this.tmp;
            return 'ok';
          },
        });
        Object.preventExtensions(this);
      }
    }
    const nonExtInstance = new DeletingNonExtensible();

    // 9. 24-level shared getter DAG (reading both l and r) with 1,000 mutations & recomputations finishes fast
    const dagLeaf: { v: number } = { v: 1 };
    let dagRoot: Record<string, unknown> = {
      leaf: dagLeaf,
      get sum() {
        return (this.leaf as { v: number }).v;
      },
    };
    for (let i = 0; i < 24; i++) {
      const child = dagRoot;
      dagRoot = {
        l: child,
        r: child,
        get val() {
          const lv =
            (this.l as { val?: number; sum?: number }).val ?? (this.l as { sum: number }).sum;
          const rv =
            (this.r as { val?: number; sum?: number }).val ?? (this.r as { sum: number }).sum;
          return Math.max(lv, rv);
        },
      };
    }
    const dagView = createReadOnceView(dagRoot) as Record<string, unknown>;
    let cursor: Record<string, unknown> = dagView;
    for (let i = 0; i < 24; i++) {
      cursor = cursor.l as Record<string, unknown>;
    }
    const tDag = performance.now();
    for (let i = 0; i < 1000; i++) {
      (cursor.leaf as { v: number }).v = i;
      expect(dagView.val).toBe(i);
    }
    expect(performance.now() - tDag).toBeLessThan(1_000);

    // R13 regressions:
    // (a) Shared-counter getters do NOT invalidate sibling getters during evaluation (no redaction bypass)
    let sharedGetterCalls = 0;
    const sharedCounterObj = {
      _s: 0,
      get a() {
        sharedGetterCalls += 1;
        this._s += 1;
        return this._s > 2 ? { ssn: '123-45-6789' } : { n: this._s };
      },
      get b() {
        sharedGetterCalls += 1;
        return { k: ++this._s };
      },
    };

    // (b) Frozen cyclic container unwraps cleanly with self-reference preserved and no DataCloneError
    const cyclicFreezeRaw: { child: { id: number }; box: unknown; a: unknown; b: unknown } = {
      child: { id: 1 },
      box: null,
      a: null,
      b: null,
    };
    const cyclicFreezeView = createReadOnceView(cyclicFreezeRaw);
    const frozenCycle: Record<string, unknown> = { c: cyclicFreezeView.child };
    frozenCycle.self = frozenCycle;
    cyclicFreezeView.box = Object.freeze(frozenCycle);
    expect((cyclicFreezeRaw.box as { self: unknown }).self).toBe(cyclicFreezeRaw.box);
    expect((cyclicFreezeRaw.box as { c: unknown }).c).toBe(cyclicFreezeRaw.child);
    expect(() => structuredClone(cyclicFreezeRaw.box)).not.toThrow();

    // (c) Frozen object containing NaN preserves identity (Object.is check)
    const frozenNan = Object.freeze({ n: Number.NaN });
    cyclicFreezeView.a = frozenNan;
    cyclicFreezeView.b = frozenNan;
    expect(cyclicFreezeRaw.a).toBe(frozenNan);
    expect(cyclicFreezeRaw.a).toBe(cyclicFreezeRaw.b);

    // (d) Array truncation clears cached accessor at removed index
    const truncArr: unknown[] = [1, 2, 3];
    Object.defineProperty(truncArr, 2, {
      configurable: true,
      enumerable: true,
      get: () => 30,
    });
    const truncView = createReadOnceView({
      arr: truncArr,
      get third() {
        return (this.arr as unknown[])[2];
      },
    });
    expect(truncView.third).toBe(30);
    truncView.arr.length = 1;
    expect(truncView.third).toBeUndefined();

    // (e) Class setters & methods invalidate parent getters reading instance data fields directly
    class RawFieldCounter {
      n = 1;
      set val(x: number) {
        this.n = x;
      }
      bump() {
        this.n += 1;
      }
    }
    const rawFieldView = createReadOnceView({
      c: new RawFieldCounter(),
      get total() {
        return this.c.n * 2;
      },
    });
    expect(rawFieldView.total).toBe(2);
    rawFieldView.c.val = 3;
    expect(rawFieldView.total).toBe(6);
    rawFieldView.c.bump();
    expect(rawFieldView.total).toBe(8);

    // (f) Non-extensible shadow prunes deleted keys in `in` (`has`) and `Object.hasOwn` (`getOwnPropertyDescriptor`) independently
    class RemovableRow {
      tmp: number | undefined = 1;
      remove() {
        delete this.tmp;
      }
    }
    const nonExtRow = createReadOnceView(Object.preventExtensions(new RemovableRow()));
    expect(Object.isExtensible(nonExtRow)).toBe(false);
    nonExtRow.remove();
    expect('tmp' in nonExtRow).toBe(false);

    const nonExtRow2 = createReadOnceView(Object.preventExtensions(new RemovableRow()));
    expect(Object.isExtensible(nonExtRow2)).toBe(false);
    nonExtRow2.remove();
    expect(Object.hasOwn(nonExtRow2, 'tmp')).toBe(false);

    // R14 regressions:
    // (g) Large frozen object & array stay O(N) (single-key pruning in has/getOwnPropertyDescriptor)
    const largeFrozenObj: Record<string, number> = {};
    for (let i = 0; i < 2000; i++) largeFrozenObj[`k${i}`] = i;
    Object.freeze(largeFrozenObj);
    const largeFrozenArr = Object.freeze(Array.from({ length: 2000 }, (_, i) => i));
    const tFrozen = performance.now();
    const frozenObjView = createReadOnceView(largeFrozenObj);
    expect(Object.keys(frozenObjView).length).toBe(2000);
    expect(JSON.stringify(frozenObjView).length).toBeGreaterThan(10000);
    const frozenArrView = createReadOnceView(largeFrozenArr);
    expect(Object.keys(frozenArrView).length).toBe(2000);
    expect(performance.now() - tFrozen).toBeLessThan(1_000);

    // (h) Unwrap updates writable properties in place even next to unrelated immutable properties
    const mixedRaw: { child: { id: number }; a: unknown; b: unknown } = {
      child: { id: 1 },
      a: null,
      b: null,
    };
    const mixedView = createReadOnceView(mixedRaw);
    const mixedObj: Record<string, unknown> = {};
    Object.defineProperty(mixedObj, 'id', { value: 7, enumerable: true });
    mixedObj.child = mixedView.child;
    mixedView.a = mixedObj;
    mixedView.b = mixedObj;
    mixedObj.later = 5;
    expect(mixedRaw.a).toBe(mixedObj);
    expect(mixedRaw.b).toBe(mixedObj);
    expect((mixedRaw.a as { later: number }).later).toBe(5);
    expect((mixedRaw.a as { child: unknown }).child).toBe(mixedRaw.child);

    // (i) Nested frozen cycles preserve identity for both mutable and frozen intermediate children
    const nestedCycleRaw: { child: { id: number }; box1: unknown; box2: unknown } = {
      child: { id: 2 },
      box1: null,
      box2: null,
    };
    const nestedCycleView = createReadOnceView(nestedCycleRaw);
    const aMutable: Record<string, unknown> = { m: { c: nestedCycleView.child } };
    aMutable.b = Object.freeze({ a: aMutable });
    nestedCycleView.box1 = Object.freeze(aMutable);
    expect(nestedCycleRaw.box1).toBe(aMutable);
    expect((nestedCycleRaw.box1 as { b: { a: unknown } }).b.a).toBe(nestedCycleRaw.box1);
    expect((nestedCycleRaw.box1 as { m: { c: unknown } }).m.c).toBe(nestedCycleRaw.child);
    expect(() => structuredClone(nestedCycleRaw.box1)).not.toThrow();

    const aFrozen: Record<string, unknown> = { m: Object.freeze({ c: nestedCycleView.child }) };
    aFrozen.b = Object.freeze({ a: aFrozen });
    nestedCycleView.box2 = Object.freeze(aFrozen);
    expect((nestedCycleRaw.box2 as { b: { a: unknown } }).b.a).toBe(nestedCycleRaw.box2);
    expect((nestedCycleRaw.box2 as { m: { c: unknown } }).m.c).toBe(nestedCycleRaw.child);
    expect(Object.isFrozen(nestedCycleRaw.box2)).toBe(true);
    expect(Object.isFrozen((nestedCycleRaw.box2 as { b: unknown }).b)).toBe(true);
    expect(Object.isFrozen((nestedCycleRaw.box2 as { m: unknown }).m)).toBe(true);
    expect(() => structuredClone(nestedCycleRaw.box2)).not.toThrow();

    // (j) Partially-failed array length truncation (Reflect.set and Reflect.defineProperty) clears removed cached index
    for (const mode of ['set', 'defineProperty'] as const) {
      const partialArr: unknown[] = [1, 2, 3];
      Object.defineProperty(partialArr, 1, { value: 2, configurable: false, enumerable: true });
      Object.defineProperty(partialArr, 2, {
        configurable: true,
        enumerable: true,
        get: () => 30,
      });
      const partialView = createReadOnceView({
        arr: partialArr,
        get third() {
          return (this.arr as unknown[])[2];
        },
        get len() {
          return (this.arr as unknown[]).length;
        },
      });
      expect(partialView.third).toBe(30);
      expect(partialView.len).toBe(3);
      const ok =
        mode === 'set'
          ? Reflect.set(partialView.arr, 'length', 0)
          : Reflect.defineProperty(partialView.arr, 'length', { value: 0, writable: false });
      expect(ok).toBe(false);
      expect(partialView.len).toBe(2);
      expect(partialView.third).toBeUndefined();
      if (mode === 'defineProperty') {
        expect(Object.getOwnPropertyDescriptor(partialView.arr, 'length')?.writable).toBe(false);
      }
    }

    // R15 regressions:
    // (k) Truncating an array inside a getter immediately evicts removed cached index accessors
    for (const mode of ['set', 'defineProperty'] as const) {
      const a: unknown[] = [0, 1, 2];
      Object.defineProperty(a, 1, { configurable: false });
      Object.defineProperty(a, 2, { get: () => 30, configurable: true });
      Object.defineProperty(a, 'probe', {
        configurable: true,
        get() {
          void this[2];
          if (mode === 'set') {
            Reflect.set(this, 'length', 0);
          } else {
            Reflect.defineProperty(this, 'length', { value: 0 });
          }
          return this[2];
        },
      });
      const v = createReadOnceView(a) as unknown[] & { probe: unknown };
      expect(v.probe).toBeUndefined();
      expect(v[2]).toBeUndefined();
      expect(2 in v).toBe(false);
    }

    // (l) Frozen cycle referencing itself through a read-once proxy resolves to the allocated clone
    const proxyCycleRaw: { box: unknown } = { box: null };
    const proxyCycleView = createReadOnceView(proxyCycleRaw);
    const selfViaProxy: Record<string, unknown> = {};
    proxyCycleView.box = selfViaProxy;
    selfViaProxy.self = proxyCycleView.box;
    proxyCycleView.box = Object.freeze(selfViaProxy);
    expect((proxyCycleRaw.box as { self: unknown }).self).toBe(proxyCycleRaw.box);
    expect(Object.isFrozen(proxyCycleRaw.box)).toBe(true);
    expect(() => structuredClone(proxyCycleRaw.box)).not.toThrow();

    // R16 regressions:
    // (m) Pre-locked array length and cross-proxy length locking preserve Proxy invariants
    const preLocked = Object.defineProperty([1, 2], 'length', { writable: false });
    const preLockedView = createReadOnceView(preLocked);
    expect(Object.keys(preLockedView)).toEqual(['0', '1']);
    expect(Object.getOwnPropertyDescriptor(preLockedView, 'length')?.writable).toBe(false);

    const lockedInGetter: unknown[] = [0, 1, 2];
    Object.defineProperty(lockedInGetter, 1, { configurable: false });
    Object.defineProperty(lockedInGetter, 'lock', {
      configurable: true,
      get() {
        Reflect.defineProperty(this, 'length', { value: 0, writable: false });
        return 'locked';
      },
    });
    const lockedInGetterView = createReadOnceView(lockedInGetter) as unknown[] & { lock: string };
    expect(lockedInGetterView.lock).toBe('locked');
    expect(Object.keys(lockedInGetterView)).toEqual(['0', '1']);
    expect(Object.getOwnPropertyDescriptor(lockedInGetterView, 'length')?.writable).toBe(false);

    // (n) Self-truncating array index getter does not repopulate cache for deleted index
    const selfTrunc: unknown[] = [1];
    Object.defineProperty(selfTrunc, 0, {
      configurable: true,
      get() {
        this.length = 0;
        return 30;
      },
    });
    const selfTruncView = createReadOnceView(selfTrunc);
    expect(selfTruncView[0]).toBe(30);
    expect(selfTruncView.length).toBe(0);
    expect(0 in selfTruncView).toBe(false);
    expect(selfTruncView[0]).toBeUndefined();

    // (o) Two-node proxy-mediated frozen cycle clones both nodes cleanly with no leaked proxies
    const nodeA: Record<string, unknown> = {};
    const nodeB: Record<string, unknown> = {};
    const twoNodeRaw = { box: nodeA, other: nodeB };
    const twoNodeView = createReadOnceView(twoNodeRaw);
    nodeA.b = twoNodeView.other;
    nodeB.a = twoNodeView.box;
    Object.freeze(nodeB);
    twoNodeView.box = Object.freeze(nodeA);
    expect((twoNodeRaw.box as { b: { a: unknown } }).b.a).toBe(twoNodeRaw.box);
    expect(() => structuredClone(twoNodeRaw.box)).not.toThrow();

    // R17 regressions:
    // (p) Inherited Proxy prototype with throwing `has` trap does not fail JSON serialization
    const throwingHasProto = new Proxy(
      {},
      {
        has() {
          throw new Error('has trap boom');
        },
      },
    );
    const withProxyProto = Object.assign(
      Object.create(throwingHasProto) as Record<string, unknown>,
      { x: 1 },
    );
    expect(JSON.stringify(createReadOnceView(withProxyProto))).toBe('{"x":1}');

    // (q) Unwrapping a wrapper holding a user-owned Proxy does not enumerate its `ownKeys`
    const throwingOwnKeysProxy = new Proxy(
      { ok: true },
      {
        ownKeys() {
          throw new Error('ownKeys boom');
        },
      },
    );
    const userProxyHolder: { child: unknown; a: unknown; b: unknown } = {
      child: throwingOwnKeysProxy,
      a: null,
      b: null,
    };
    const userProxyHolderView = createReadOnceView(userProxyHolder);
    expect(() => {
      const holder = { c: userProxyHolderView.child };
      userProxyHolderView.a = holder;
      userProxyHolderView.b = holder;
    }).not.toThrow();
    expect(userProxyHolder.a).toBe(userProxyHolder.b);
    expect((userProxyHolder.a as { c: unknown }).c).toBe(throwingOwnKeysProxy);

    // (r) Self-deleting own `toString` getter falls back to inherited Object.prototype.toString on next read
    const selfDelToString: Record<string, unknown> = {};
    Object.defineProperty(selfDelToString, 'toString', {
      configurable: true,
      get() {
        delete selfDelToString.toString;
        return () => 'once';
      },
    });
    const selfDelView = createReadOnceView(selfDelToString) as { toString: () => string };
    expect(selfDelView.toString()).toBe('once');
    expect(selfDelView.toString).toBe(Object.prototype.toString);

    const tracker3 = createExplainabilityTracker();
    let capturedPrompt3 = '';
    const complete3 = vi.fn(async (req: { prompt: string }) => {
      capturedPrompt3 = req.prompt;
      return {
        content: '{"ok":true}',
        model: 'local',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      };
    });
    const service3 = createAIService(
      singleProviderConfig({ name: 'local', complete: complete3 } as unknown as AIProviderAdapter, {
        explainability: tracker3,
        ...(withSecurity
          ? {
              security: {
                mode: 'redact' as const,
                entities: [
                  {
                    name: 'User',
                    fields: {
                      ssn: {
                        type: 'string' as const,
                        options: { classification: 'highly_sensitive' as const },
                      },
                    },
                  },
                ],
              },
            }
          : {}),
      }),
    );

    await service3.generate({
      prompt: 'r12Check',
      input: {
        transitive,
        classParent,
        setterParent,
        arrayParent,
        condObj,
        keysObj,
        freezeHolder,
        nonExtInstance,
        sharedCounterObj,
      },
    });
    expect(sharedGetterCalls).toBe(2);
    expect(capturedPrompt3).not.toContain('123-45-6789');
    expect(capturedPrompt3).toContain('"a":{"n":1},"b":{"k":2}');
    const rec3Shared = tracker3.getRecords()[0]?.input.sharedCounterObj as {
      a: { n: number };
      b: { k: number };
    };
    expect(rec3Shared.a).toEqual({ n: 1 });
    expect(rec3Shared.b).toEqual({ k: 2 });

    expect(arrLenGetterReads).toBe(1);
    expect(condReads).toBe(2);
    expect(capturedPrompt3).toContain('"transitive":{"before":3,"after":5}');
    expect(capturedPrompt3).toContain('"classParent":{"a":2,"b":10,"d":14,"e":20}');
    expect(capturedPrompt3).toContain('"setterParent":{"before":2,"after":10}');
    expect(capturedPrompt3).toContain('"arrayParent":{"tag1":"3-1","tag2":"3-1","beforeThird":30}');
    expect(capturedPrompt3).toContain('"condObj":{"v1":"A1","v2":"B1","v3":"B1"}');
    expect(capturedPrompt3).toContain('"keysObj":{"c1":1,"h1":false,"c2":2,"h2":true,"c3":1}');
    expect(capturedPrompt3).toContain('"freezeHolder":{"childFrozen":true,"boxId":"leaf"}');
    expect(capturedPrompt3).toContain(
      withSecurity ? '"nonExtInstance":{"val":"ok"}' : '"nonExtInstance":{"tmp":"gone","val":"ok"}',
    );

    const rec3 = tracker3.getRecords()[0];
    expect(rec3?.input.transitive).toEqual({ before: 3, after: 5 });
    expect(rec3?.input.classParent).toEqual({ a: 2, b: 10, d: 14, e: 20 });
    expect(rec3?.input.setterParent).toEqual({ before: 2, after: 10 });
    expect(rec3?.input.arrayParent).toEqual({
      tag1: '3-1',
      tag2: '3-1',
      beforeThird: 30,
      afterThird: undefined,
    });
    expect(rec3?.input.condObj).toEqual({ v1: 'A1', v2: 'B1', v3: 'B1' });
    expect(rec3?.input.keysObj).toEqual({ c1: 1, h1: false, c2: 2, h2: true, c3: 1 });
    expect(rec3?.input.freezeHolder).toEqual({ childFrozen: true, boxId: 'leaf' });
    expect(rec3?.input.nonExtInstance).toEqual({ val: 'ok' });

    // Frozen & readonly containers were unwrapped cleanly (no proxies leaked)
    expect((freezeHolder.box as { c: unknown }).c).toBe(rawLeaf);
    expect(Object.isFrozen(freezeHolder.box)).toBe(true);
    expect((freezeHolder.frozenBoxArr as unknown[])[0]).toBe(rawLeaf);
    expect(Object.isFrozen(freezeHolder.frozenBoxArr)).toBe(true);
    expect((freezeHolder.cfgReadonly as { c: unknown }).c).toBe(rawLeaf);
    expect(() => structuredClone(freezeHolder.box)).not.toThrow();
    expect(() => structuredClone(freezeHolder.frozenBoxArr)).not.toThrow();
    expect(() => structuredClone(freezeHolder.cfgReadonly)).not.toThrow();
  });

  it.each([
    false,
    true,
  ])('invokes a shared nested object getter once across direct properties, Map, and Set (security=%s)', async (withSecurity) => {
    let capturedPrompt = '';
    const complete = vi.fn(async (req: { prompt: string }) => {
      capturedPrompt = req.prompt;
      return {
        content: '{"ok":true}',
        model: 'local',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      };
    });
    const provider = { name: 'local', complete } as unknown as AIProviderAdapter;
    const tracker = createExplainabilityTracker();
    const service = createAIService(
      singleProviderConfig(provider, {
        explainability: tracker,
        ...(withSecurity
          ? {
              security: {
                mode: 'redact' as const,
                entities: [
                  {
                    name: 'User',
                    fields: {
                      ssn: {
                        type: 'string' as const,
                        options: { classification: 'highly_sensitive' as const },
                      },
                    },
                  },
                ],
              },
            }
          : {}),
      }),
    );

    let reads = 0;
    const shared = {
      get tag() {
        reads += 1;
        return reads === 1 ? 'v1' : 'v2';
      },
    };
    const input = {
      ssn: '123-45-6789',
      map: new Map([['k', shared]]),
      set: new Set([shared]),
      direct: shared,
    };

    await service.generate({ prompt: 'inspect', input });

    expect(reads).toBe(1);
    expect(capturedPrompt).toContain('"tag":"v1"');
    expect(capturedPrompt).not.toContain('"tag":"v2"');

    const recorded = tracker.getRecords()[0];
    expect(recorded?.input.ssn).toBe(withSecurity ? '[REDACTED]' : '123-45-6789');
    const recordedDirect = recorded?.input.direct as { tag: string };
    const recordedMap = recorded?.input.map as Map<string, { tag: string }>;
    const recordedSet = recorded?.input.set as Set<{ tag: string }>;
    expect(recordedDirect.tag).toBe('v1');
    expect(recordedMap.get('k')?.tag).toBe('v1');
    expect([...recordedSet][0]?.tag).toBe('v1');
    expect(recordedMap.get('k')).toBe(recordedDirect);
    expect([...recordedSet][0]).toBe(recordedDirect);
  });
});
