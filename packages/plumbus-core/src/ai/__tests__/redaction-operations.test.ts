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
});
