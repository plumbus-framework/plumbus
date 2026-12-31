import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { definePrompt } from '../../define/definePrompt.js';
import { createAIService, singleProviderConfig } from '../ai-service.js';
import { createExplainabilityTracker } from '../explainability.js';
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
  await vi.waitFor(() => expect(complete).toHaveBeenCalled());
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

describe('explainability input snapshots', () => {
  it('never fails a call because the input cannot be read a second time for the record', async () => {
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
      kept: 'yes',
      meta: {
        get tag() {
          reads += 1;
          if (reads > 1) throw new Error('second read exploded');
          return 'v1';
        },
      },
    };
    await service.generate({ prompt: 'summarize', input });
    expect(capturedPrompt).toContain('"tag":"v1"');
    expect(tracker.getRecords()[0]?.input).toEqual({
      kept: 'yes',
      meta: { tag: '[uncloneable]' },
    });
  });

  it('copies the input once per call', async () => {
    const provider = {
      name: 'local',
      complete: async () => ({
        content: '{"summary":"ok"}',
        model: 'local',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      }),
    } as unknown as AIProviderAdapter;
    let recorded: Record<string, unknown> | undefined;
    const tracker = createExplainabilityTracker();
    const service = createAIService(
      singleProviderConfig(provider, {
        explainability: {
          ...tracker,
          record(invocation) {
            recorded = invocation.input;
            return tracker.record(invocation);
          },
        },
      }),
    );
    const input = { meta: { tag: 'v1' } };
    await service.generate({ prompt: 'summarize', input });
    expect(recorded).toEqual(input);
    expect(recorded?.meta).not.toBe(input.meta);
    expect(tracker.getRecords()[0]?.input).toBe(recorded);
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
    expect(listOn.capturedPrompt).not.toContain('123-45-6789');
    expect(listOn.capturedPrompt).toMatch(/"tag":"v\d"/);
    expect(listOn.record?.input.items).toEqual([
      { ssn: '[REDACTED]' },
      { tag: expect.stringMatching(/^v\d$/) },
    ]);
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
    expect(capturedPrompt).toContain('"u":[1,{"a":2,"tag":1}]');
    expect(tracker.getRecords()[0]?.input.u).toEqual([1, { a: 2, tag: expect.any(Number) }]);

    // Boxed BigInt must still fail serialization identically to explainability-off
    await expect(
      service.generate({ prompt: 'inspect', input: { big: Object(1n) } }),
    ).rejects.toThrow();
  });
});
