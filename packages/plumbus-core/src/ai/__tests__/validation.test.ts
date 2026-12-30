import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AIProviderAdapter, ProviderResponse } from '../provider.js';
import { AIIncompleteOutputError } from '../refusal.js';
import { AIValidationError, generateWithValidation } from '../validation.js';
import { createMockProvider } from './mock-provider.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

function reply(
  content: string,
  inputTokens = 10,
  outputTokens = 10,
  model = 'mock',
): ProviderResponse {
  return {
    content,
    model,
    finishReason: 'stop',
    usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
  };
}

function respondingWith(response: ProviderResponse, name = 'mock') {
  const complete = vi.fn<AIProviderAdapter['complete']>().mockResolvedValue(response);
  return createMockProvider({ name, complete });
}

describe('generateWithValidation', () => {
  const schema = z.object({ name: z.string(), age: z.number() });

  it('returns validated data on first try', async () => {
    const provider = respondingWith(reply('{"name":"Alice","age":30}', 10, 20));

    const result = await generateWithValidation(provider, { prompt: 'test' }, schema);

    expect(result.data).toEqual({ name: 'Alice', age: 30 });
    expect(result.attempts).toBe(1);
    expect(result.usage.totalTokens).toBe(30);
  });

  it('retries on invalid JSON and succeeds', async () => {
    const provider = createMockProvider({
      complete: vi
        .fn<AIProviderAdapter['complete']>()
        .mockResolvedValueOnce(reply('not json', 10, 5))
        .mockResolvedValueOnce(reply('{"name":"Bob","age":25}', 15, 20)),
    });

    const result = await generateWithValidation(provider, { prompt: 'test' }, schema);

    expect(result.data).toEqual({ name: 'Bob', age: 25 });
    expect(result.attempts).toBe(2);
    expect(result.usage.totalTokens).toBe(50); // 15 + 35
  });

  it('accepts JSON wrapped in markdown fences', async () => {
    const provider = respondingWith(reply('```json\n{"name":"Dana","age":29}\n```', 10, 12));

    const result = await generateWithValidation(provider, { prompt: 'test' }, schema);

    expect(result.data).toEqual({ name: 'Dana', age: 29 });
    expect(result.attempts).toBe(1);
  });

  it('accepts JSON with raw newlines inside string fields', async () => {
    const multilineSchema = z.object({ content: z.string(), language: z.string() });
    const provider = respondingWith(reply('{"content":"Line 1\nLine 2","language":"en"}', 10, 16));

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
    const provider = respondingWith(reply('{"wrong":"schema"}'));

    await expect(
      generateWithValidation(provider, { prompt: 'test' }, schema, { maxRetries: 1 }),
    ).rejects.toThrow('AI output validation failed after 2 attempts');
  });

  it('does not retry incomplete provider outputs', async () => {
    const provider = respondingWith({ ...reply('{"name":"Alice"'), finishReason: 'length' });

    await expect(generateWithValidation(provider, { prompt: 'test json' }, schema)).rejects.toThrow(
      AIIncompleteOutputError,
    );
    expect(provider.complete).toHaveBeenCalledTimes(1);
  });

  it('does not phone home to a debug ingest endpoint on structured parse failure', async () => {
    const mockFetch = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', mockFetch);
    const provider = respondingWith(reply('{"name":"Alice","age":30', 10, 10, 'mock-model'));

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
  });

  it('preserves the last raw output on validation failure', async () => {
    const provider = respondingWith(reply('{"name":"Alice","age":30'));

    const result = generateWithValidation(provider, { prompt: 'test json' }, schema, {
      maxRetries: 0,
    });
    await expect(result).rejects.toBeInstanceOf(AIValidationError);
    await expect(result).rejects.toMatchObject({
      message: expect.stringContaining('AI output validation failed after 1 attempts'),
      attempts: 1,
      rawOutput: '{"name":"Alice","age":30',
    });
  });

  it('AIValidationError carries accumulated usage, model, and provider', async () => {
    const provider = respondingWith(reply('{"bad":"shape"}', 7, 8));

    const result = generateWithValidation(provider, { prompt: 'test json' }, schema, {
      maxRetries: 1,
      feedbackOnError: false,
      model: 'grok-4-fast-non-reasoning',
      provider: 'xai',
    });
    await expect(result).rejects.toBeInstanceOf(AIValidationError);
    await expect(result).rejects.toMatchObject({
      usage: { totalTokens: 30, inputTokens: 14, outputTokens: 16 },
      model: 'grok-4-fast-non-reasoning',
      provider: 'xai',
    });
  });

  it('AIValidationError defaults to provider.name when no explicit provider is threaded', async () => {
    const provider = respondingWith(reply('{"bad":"shape"}', 1, 1), 'named-mock');

    await expect(
      generateWithValidation(provider, { prompt: 'x json' }, schema, { maxRetries: 0 }),
    ).rejects.toMatchObject({ provider: 'named-mock', model: '' });
  });

  it('accumulates token usage across retries', async () => {
    const provider = createMockProvider({
      complete: vi
        .fn<AIProviderAdapter['complete']>()
        .mockResolvedValueOnce(reply('{}'))
        .mockResolvedValueOnce(reply('{}'))
        .mockResolvedValueOnce(reply('{"name":"Carl","age":40}')),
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
    const haikuReply = (content: string) => reply(content, 60_000, 1_000, 'claude-haiku-5-5');

    it('prices each attempt on its own usage', async () => {
      const provider = createMockProvider({
        complete: vi
          .fn<AIProviderAdapter['complete']>()
          .mockResolvedValueOnce(haikuReply('not json'))
          .mockResolvedValueOnce(haikuReply('{"name":"Bob","age":25}')),
      });

      const result = await generateWithValidation(provider, { prompt: 'test' }, schema);

      expect(result.usage.inputTokens).toBe(120_000);
      expect(result.cost).toBeCloseTo(0.013, 12);
    });

    it('carries the per-attempt cost on AIValidationError, and none for unknown models', async () => {
      const failing = (model?: string) =>
        generateWithValidation(
          respondingWith(haikuReply('{"bad":"shape"}')),
          { prompt: 'test json' },
          schema,
          { maxRetries: 1, model },
        ).catch((error: unknown) => error as AIValidationError);

      expect((await failing()).cost).toBeCloseTo(0.013, 12);
      expect((await failing('unpriced-model')).cost).toBeUndefined();
    });
  });

  it('appends error feedback when feedbackOnError is true', async () => {
    const provider = createMockProvider({
      complete: vi
        .fn<AIProviderAdapter['complete']>()
        .mockResolvedValueOnce(reply('{}'))
        .mockResolvedValueOnce(reply('{"name":"D","age":1}')),
    });

    await generateWithValidation(provider, { prompt: 'original' }, schema, {
      maxRetries: 1,
      feedbackOnError: true,
    });

    expect(vi.mocked(provider.complete).mock.calls[1]?.[0].prompt).toContain(
      'previous response was invalid',
    );
  });

  it('auto-injects JSON instruction when prompt lacks "json"', async () => {
    const provider = respondingWith(reply('{"name":"E","age":2}'));

    await generateWithValidation(provider, { prompt: 'Tell me about Alice' }, schema);

    const request = vi.mocked(provider.complete).mock.calls[0]?.[0];
    expect(request?.responseFormat).toBe('json');
    expect(request?.prompt).toContain('Respond with a valid JSON object.');
  });

  it('does not inject JSON instruction when prompt already mentions json', async () => {
    const provider = respondingWith(reply('{"name":"F","age":3}'));

    await generateWithValidation(provider, { prompt: 'Return the answer as json' }, schema);

    expect(vi.mocked(provider.complete).mock.calls[0]?.[0].prompt).toBe(
      'Return the answer as json',
    );
  });

  describe('with z.string() output schema', () => {
    it('uses responseFormat="text" and passes raw content through unwrapped', async () => {
      const stringSchema = z.string();
      const provider = respondingWith(
        reply('E|Childhood|1930|0.87||A description|||||||self|', 10, 20),
      );

      const result = await generateWithValidation(
        provider,
        { prompt: 'Return pipe rows' },
        stringSchema,
      );

      expect(result.data).toBe('E|Childhood|1930|0.87||A description|||||||self|');
      expect(result.attempts).toBe(1);
      expect(vi.mocked(provider.complete).mock.calls[0]?.[0]).toMatchObject({
        prompt: 'Return pipe rows',
        responseFormat: 'text',
      });
    });

    it('passes a raw pipe payload through even when it contains JSON-like braces', async () => {
      // Regression: the old code path ran JSON.parse on the content first,
      // so a pipe row containing `{}` would have thrown before reaching the
      // schema. With text mode we pass the raw string straight through.
      const stringSchema = z.string();
      const provider = respondingWith(
        reply('E|Event with {braces}|1950|0.5||{partial json} description|||||||self|', 5, 5),
      );

      const result = await generateWithValidation(
        provider,
        { prompt: 'Return pipe rows' },
        stringSchema,
      );

      expect(result.data).toContain('{braces}');
      expect(result.data).toContain('{partial json}');
    });

    it('unwraps z.string().optional() and still uses text mode', async () => {
      const optionalString = z.string().optional();
      const provider = respondingWith(reply('raw text payload', 5, 5));

      const result = await generateWithValidation(provider, { prompt: 'Say hi' }, optionalString);

      expect(result.data).toBe('raw text payload');
      expect(vi.mocked(provider.complete).mock.calls[0]?.[0]?.responseFormat).toBe('text');
    });
  });
});
