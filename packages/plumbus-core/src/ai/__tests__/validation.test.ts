import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AIIncompleteOutputError } from '../refusal.js';
import { AIValidationError, generateWithValidation } from '../validation.js';
import { zodToProviderJsonSchema } from '../zod-to-provider-schema.js';
import { createMockProvider } from './provider.test.js';

describe('generateWithValidation', () => {
  const schema = z.object({ name: z.string(), age: z.number() });

  it('returns validated data on first try', async () => {
    const provider = createMockProvider({
      complete: vi.fn(async () => ({
        content: '{"name":"Alice","age":30}',
        model: 'mock',
        usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
        finishReason: 'stop',
      })),
    });

    const result = await generateWithValidation(provider, { prompt: 'test' }, schema);

    expect(result.data).toEqual({ name: 'Alice', age: 30 });
    expect(result.attempts).toBe(1);
    expect(result.usage.totalTokens).toBe(30);
  });

  it('retries on invalid JSON and succeeds', async () => {
    let callCount = 0;
    const provider = createMockProvider({
      complete: vi.fn(async () => {
        callCount++;
        if (callCount === 1) {
          return {
            content: 'not json',
            model: 'mock',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            finishReason: 'stop',
          };
        }
        return {
          content: '{"name":"Bob","age":25}',
          model: 'mock',
          usage: { inputTokens: 15, outputTokens: 20, totalTokens: 35 },
          finishReason: 'stop',
        };
      }),
    });

    const result = await generateWithValidation(provider, { prompt: 'test' }, schema);

    expect(result.data).toEqual({ name: 'Bob', age: 25 });
    expect(result.attempts).toBe(2);
    expect(result.usage.totalTokens).toBe(50); // 15 + 35
  });

  it('accepts JSON wrapped in markdown fences', async () => {
    const provider = createMockProvider({
      complete: vi.fn(async () => ({
        content: '```json\n{"name":"Dana","age":29}\n```',
        model: 'mock',
        usage: { inputTokens: 10, outputTokens: 12, totalTokens: 22 },
        finishReason: 'stop',
      })),
    });

    const result = await generateWithValidation(provider, { prompt: 'test' }, schema);

    expect(result.data).toEqual({ name: 'Dana', age: 29 });
    expect(result.attempts).toBe(1);
  });

  it('accepts JSON with raw newlines inside string fields', async () => {
    const multilineSchema = z.object({ content: z.string(), language: z.string() });
    const provider = createMockProvider({
      complete: vi.fn(async () => ({
        content: '{"content":"Line 1\nLine 2","language":"en"}',
        model: 'mock',
        usage: { inputTokens: 10, outputTokens: 16, totalTokens: 26 },
        finishReason: 'stop',
      })),
    });

    const result = await generateWithValidation(provider, { prompt: 'test json' }, multilineSchema);

    expect(result.data).toEqual({ content: 'Line 1\nLine 2', language: 'en' });
    expect(result.attempts).toBe(1);
  });

  it('escapes raw \\n, \\r, and \\t inside strings while preserving escaped quotes, backslashes, and emojis', async () => {
    const richSchema = z.object({ text: z.string(), tail: z.string() });
    const raw = '{"text":"hello \\"world\\" \\\\ path\nline2\r\nline3\tend 🚀😀","tail":"ok\t👍"}';
    const provider = createMockProvider({
      complete: vi.fn(async () => ({
        content: raw,
        model: 'mock',
        usage: { inputTokens: 10, outputTokens: 16, totalTokens: 26 },
        finishReason: 'stop',
      })),
    });

    const result = await generateWithValidation(provider, { prompt: 'test json' }, richSchema);

    expect(result.data).toEqual({
      text: 'hello "world" \\ path\nline2\r\nline3\tend 🚀😀',
      tail: 'ok\t👍',
    });
    expect(result.attempts).toBe(1);
  });

  it('throws after max retries exhausted', async () => {
    const provider = createMockProvider({
      complete: vi.fn(async () => ({
        content: '{"wrong":"schema"}',
        model: 'mock',
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        finishReason: 'stop',
      })),
    });

    await expect(
      generateWithValidation(provider, { prompt: 'test' }, schema, { maxRetries: 1 }),
    ).rejects.toThrow('AI output validation failed after 2 attempts');
  });

  it('does not retry incomplete provider outputs', async () => {
    const provider = createMockProvider({
      complete: vi.fn(async () => ({
        content: '{"name":"Alice"',
        model: 'mock',
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        finishReason: 'length',
      })),
    });

    await expect(generateWithValidation(provider, { prompt: 'test json' }, schema)).rejects.toThrow(
      AIIncompleteOutputError,
    );
    expect(provider.complete).toHaveBeenCalledTimes(1);
  });

  it('a truncation after a retried attempt reports what the whole call spent', async () => {
    const complete = vi
      .fn()
      .mockResolvedValueOnce({
        content: '{"wrong":"schema"}',
        model: 'mock',
        usage: { inputTokens: 24000, outputTokens: 12000, totalTokens: 36000 },
        finishReason: 'stop',
      })
      .mockResolvedValueOnce({
        content: '{"name":"Alice"',
        model: 'mock',
        usage: { inputTokens: 24100, outputTokens: 32000, totalTokens: 56100 },
        finishReason: 'length',
      });
    const provider = createMockProvider({ complete });

    const failure = await generateWithValidation(provider, { prompt: 'test json' }, schema, {
      maxRetries: 1,
    }).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(AIIncompleteOutputError);
    // Both attempts were billed; a ledger reading only the last one would lose the first.
    expect((failure as AIIncompleteOutputError).usage).toMatchObject({
      inputTokens: 48100,
      outputTokens: 44000,
      totalTokens: 92100,
    });
  });

  it('does not silently repair truncated JSON', async () => {
    const provider = createMockProvider({
      complete: vi.fn(async () => ({
        content: '{"name":"Alice","age":30',
        model: 'mock',
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        finishReason: 'stop',
      })),
    });

    await expect(
      generateWithValidation(provider, { prompt: 'test json' }, schema, { maxRetries: 0 }),
    ).rejects.toThrow('AI output validation failed after 1 attempts');
  });

  it('does not phone home to a debug ingest endpoint on structured parse failure', async () => {
    const mockFetch = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', mockFetch);
    const provider = createMockProvider({
      complete: vi.fn(async () => ({
        content: '{"name":"Alice","age":30',
        model: 'mock-model',
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        finishReason: 'stop',
      })),
    });

    await expect(
      generateWithValidation(
        provider,
        {
          prompt: 'test json',
          responseSchema: { type: 'object' },
          maxTokens: 400000,
        },
        schema,
        { maxRetries: 0, provider: 'mock-provider', model: 'mock-model' },
      ),
    ).rejects.toThrow('AI output validation failed after 1 attempts');

    const ingestCall = mockFetch.mock.calls.find(([url]) => String(url).includes('/ingest/'));
    expect(ingestCall).toBeUndefined();

    vi.unstubAllGlobals();
  });

  it('preserves the last raw output on validation failure', async () => {
    const provider = createMockProvider({
      complete: vi.fn(async () => ({
        content: '{"name":"Alice","age":30',
        model: 'mock',
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        finishReason: 'stop',
      })),
    });

    let caught: unknown;
    try {
      await generateWithValidation(provider, { prompt: 'test json' }, schema, { maxRetries: 0 });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AIValidationError);
    expect((caught as AIValidationError).attempts).toBe(1);
    expect((caught as AIValidationError).rawOutput).toBe('{"name":"Alice","age":30');
  });

  it('AIValidationError carries accumulated usage, model, and provider', async () => {
    const provider = createMockProvider({
      complete: vi.fn(async () => ({
        content: '{"bad":"shape"}',
        model: 'mock',
        usage: { inputTokens: 7, outputTokens: 8, totalTokens: 15 },
        finishReason: 'stop',
      })),
    });

    let caught: unknown;
    try {
      await generateWithValidation(provider, { prompt: 'test json' }, schema, {
        maxRetries: 1,
        feedbackOnError: false,
        model: 'grok-4-fast-non-reasoning',
        provider: 'xai',
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AIValidationError);
    const err = caught as AIValidationError;
    // Two attempts × 15 tokens = 30 accumulated
    expect(err.usage.totalTokens).toBe(30);
    expect(err.usage.inputTokens).toBe(14);
    expect(err.usage.outputTokens).toBe(16);
    expect(err.model).toBe('grok-4-fast-non-reasoning');
    expect(err.provider).toBe('xai');
  });

  it('AIValidationError defaults to provider.name when no explicit provider is threaded', async () => {
    const provider = createMockProvider({
      name: 'named-mock',
      complete: vi.fn(async () => ({
        content: '{"bad":"shape"}',
        model: 'mock',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        finishReason: 'stop',
      })),
    });

    let caught: unknown;
    try {
      await generateWithValidation(provider, { prompt: 'x json' }, schema, { maxRetries: 0 });
    } catch (error) {
      caught = error;
    }

    expect((caught as AIValidationError).provider).toBe('named-mock');
    expect((caught as AIValidationError).model).toBe('');
  });

  it('accumulates token usage across retries', async () => {
    let callCount = 0;
    const provider = createMockProvider({
      complete: vi.fn(async () => {
        callCount++;
        if (callCount <= 2) {
          return {
            content: '{}',
            model: 'mock',
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
            finishReason: 'stop',
          };
        }
        return {
          content: '{"name":"Carl","age":40}',
          model: 'mock',
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          finishReason: 'stop',
        };
      }),
    });

    const result = await generateWithValidation(provider, { prompt: 'test' }, schema, {
      maxRetries: 2,
    });

    expect(result.data).toEqual({ name: 'Carl', age: 40 });
    expect(result.attempts).toBe(3);
    expect(result.usage.totalTokens).toBe(60);
  });

  describe('per-attempt cost', () => {
    // Each 60K-token attempt stays under Claude Haiku 5.5's 100K tier ($0.10 / $0.50
    // per MTok, so $0.0065); the 120K sum alone would price at $0.50 / $2.50 ($0.065).
    const reply = (content: string) => ({
      content,
      model: 'claude-haiku-5-5',
      usage: { inputTokens: 60_000, outputTokens: 1_000, totalTokens: 61_000 },
      finishReason: 'stop',
    });

    it('prices each attempt on its own usage', async () => {
      const provider = createMockProvider({
        complete: vi
          .fn()
          .mockResolvedValueOnce(reply('not json'))
          .mockResolvedValueOnce(reply('{"name":"Bob","age":25}')),
      });

      const result = await generateWithValidation(provider, { prompt: 'test' }, schema);

      expect(result.usage.inputTokens).toBe(120_000);
      expect(result.cost).toBeCloseTo(0.013, 12);
    });

    it('carries the per-attempt cost on AIValidationError, and none for unknown models', async () => {
      const failing = (model?: string) =>
        generateWithValidation(
          createMockProvider({ complete: vi.fn(async () => reply('{"bad":"shape"}')) }),
          { prompt: 'test json' },
          schema,
          { maxRetries: 1, model },
        ).catch((error: unknown) => error as AIValidationError);

      expect((await failing()).cost).toBeCloseTo(0.013, 12);
      expect((await failing('unpriced-model')).cost).toBeUndefined();
    });
  });

  it('appends error feedback when feedbackOnError is true', async () => {
    const calls: string[] = [];
    const provider = createMockProvider({
      complete: vi.fn(async (req) => {
        calls.push(req.prompt);
        if (calls.length === 1) {
          return {
            content: '{}',
            model: 'mock',
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
            finishReason: 'stop',
          };
        }
        return {
          content: '{"name":"D","age":1}',
          model: 'mock',
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          finishReason: 'stop',
        };
      }),
    });

    await generateWithValidation(provider, { prompt: 'original' }, schema, {
      maxRetries: 1,
      feedbackOnError: true,
    });

    expect(calls[1]).toContain('previous response was invalid');
  });

  it('auto-injects JSON instruction when prompt lacks "json"', async () => {
    const prompts: string[] = [];
    const provider = createMockProvider({
      complete: vi.fn(async (req) => {
        prompts.push(req.prompt);
        return {
          content: '{"name":"E","age":2}',
          model: 'mock',
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          finishReason: 'stop',
        };
      }),
    });

    await generateWithValidation(provider, { prompt: 'Tell me about Alice' }, schema);

    expect(prompts[0]).toContain('Respond with a valid JSON object.');
  });

  it('does not inject JSON instruction when prompt already mentions json', async () => {
    const prompts: string[] = [];
    const provider = createMockProvider({
      complete: vi.fn(async (req) => {
        prompts.push(req.prompt);
        return {
          content: '{"name":"F","age":3}',
          model: 'mock',
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          finishReason: 'stop',
        };
      }),
    });

    await generateWithValidation(provider, { prompt: 'Return the answer as json' }, schema);

    expect(prompts[0]).toBe('Return the answer as json');
    expect(prompts[0]).not.toContain('Respond with a valid JSON object.');
  });

  describe('with z.string() output schema', () => {
    it('uses responseFormat="text" and passes raw content through unwrapped', async () => {
      const stringSchema = z.string();
      const observed: Record<string, unknown>[] = [];
      const provider = createMockProvider({
        complete: vi.fn(async (req) => {
          observed.push(req as unknown as Record<string, unknown>);
          return {
            content: 'E|Childhood|1930|0.87||A description|||||||self|',
            model: 'mock',
            usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
            finishReason: 'stop',
          };
        }),
      });

      const result = await generateWithValidation(
        provider,
        { prompt: 'Return pipe rows' },
        stringSchema,
      );

      expect(result.data).toBe('E|Childhood|1930|0.87||A description|||||||self|');
      expect(result.attempts).toBe(1);
      expect(observed[0]?.responseFormat).toBe('text');
    });

    it('does NOT inject the "Respond with a valid JSON object" hint when the schema is z.string()', async () => {
      const stringSchema = z.string();
      const prompts: string[] = [];
      const provider = createMockProvider({
        complete: vi.fn(async (req) => {
          prompts.push(req.prompt);
          return {
            content: 'some text',
            model: 'mock',
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
            finishReason: 'stop',
          };
        }),
      });

      await generateWithValidation(provider, { prompt: 'Say hi' }, stringSchema);

      expect(prompts[0]).toBe('Say hi');
      expect(prompts[0]).not.toContain('Respond with a valid JSON object.');
    });

    it('passes a raw pipe payload through even when it contains JSON-like braces', async () => {
      // Regression: the old code path ran JSON.parse on the content first,
      // so a pipe row containing `{}` would have thrown before reaching the
      // schema. With text mode we pass the raw string straight through.
      const stringSchema = z.string();
      const provider = createMockProvider({
        complete: vi.fn(async () => ({
          content: 'E|Event with {braces}|1950|0.5||{partial json} description|||||||self|',
          model: 'mock',
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
          finishReason: 'stop',
        })),
      });

      const result = await generateWithValidation(
        provider,
        { prompt: 'Return pipe rows' },
        stringSchema,
      );

      expect(result.data).toContain('{braces}');
      expect(result.data).toContain('{partial json}');
    });

    it('still forces JSON mode for object schemas (backward compat)', async () => {
      // Ensures the string-output path is strictly additive: any non-string
      // schema (the common case) still gets responseFormat='json' and the
      // JSON auto-hint.
      const prompts: string[] = [];
      const observed: Record<string, unknown>[] = [];
      const provider = createMockProvider({
        complete: vi.fn(async (req) => {
          prompts.push(req.prompt);
          observed.push(req as unknown as Record<string, unknown>);
          return {
            content: '{"name":"Hi","age":1}',
            model: 'mock',
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
            finishReason: 'stop',
          };
        }),
      });

      await generateWithValidation(provider, { prompt: 'Tell me' }, schema);

      expect(observed[0]?.responseFormat).toBe('json');
      expect(prompts[0]).toContain('Respond with a valid JSON object.');
    });

    it('unwraps z.string().optional() and still uses text mode', async () => {
      const optionalString = z.string().optional();
      const observed: Record<string, unknown>[] = [];
      const provider = createMockProvider({
        complete: vi.fn(async (req) => {
          observed.push(req as unknown as Record<string, unknown>);
          return {
            content: 'raw text payload',
            model: 'mock',
            usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
            finishReason: 'stop',
          };
        }),
      });

      const result = await generateWithValidation(provider, { prompt: 'Say hi' }, optionalString);

      expect(result.data).toBe('raw text payload');
      expect(observed[0]?.responseFormat).toBe('text');
    });
  });

  describe('with a provider schema (OpenAI strict nulls)', () => {
    // OpenAI strict mode sends optional properties as required-but-nullable, so an omitted one
    // comes back as null. Only those nulls may be dropped; everything else must still fail.
    const lessonSchema = z.object({
      title: z.string(),
      note: z.string().optional(),
      reviewer: z.string().nullable(),
    });
    const responseSchema = zodToProviderJsonSchema(lessonSchema).schema;

    function providerAnswering(...contents: string[]) {
      const prompts: string[] = [];
      const provider = createMockProvider({
        complete: vi.fn(async (req) => {
          prompts.push(req.prompt);
          return {
            content: contents[Math.min(prompts.length - 1, contents.length - 1)] ?? '',
            model: 'mock',
            usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
            finishReason: 'stop',
          };
        }),
      });
      return { provider, prompts };
    }

    it('drops the null of an omitted optional property and keeps a nullable null', async () => {
      const { provider } = providerAnswering('{"title":"Fractions","note":null,"reviewer":null}');

      const result = await generateWithValidation(
        provider,
        { prompt: 'Plan a lesson', responseSchema },
        lessonSchema,
      );

      expect(result.attempts).toBe(1);
      expect(result.data).toEqual({ title: 'Fractions', reviewer: null });
      expect(result.data).not.toHaveProperty('note');
    });

    it('still rejects a null in a required property and feeds the error back', async () => {
      const { provider, prompts } = providerAnswering('{"title":null,"note":null,"reviewer":null}');

      let caught: unknown;
      try {
        await generateWithValidation(
          provider,
          { prompt: 'Plan a lesson', responseSchema },
          lessonSchema,
          { maxRetries: 1 },
        );
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(AIValidationError);
      expect((caught as AIValidationError).attempts).toBe(2);
      expect((caught as AIValidationError).rawOutput).toBe(
        '{"title":null,"note":null,"reviewer":null}',
      );
      expect(prompts[1]).toContain('Your previous response was invalid.');
      expect(prompts[1]).toContain('title');
    });

    it('does not touch nulls when no provider schema was sent', async () => {
      const { provider } = providerAnswering('{"title":"Fractions","note":null,"reviewer":null}');

      await expect(
        generateWithValidation(provider, { prompt: 'Plan a lesson as json' }, lessonSchema, {
          maxRetries: 0,
        }),
      ).rejects.toThrow('AI output validation failed after 1 attempts');
    });
  });
});
