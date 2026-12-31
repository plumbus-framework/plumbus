import { describe, expect, it, vi } from 'vitest';
import { allKnownModels } from '../model-pricing.js';
import {
  type AIProviderAdapter,
  createAnthropicAdapter,
  createOpenAIAdapter,
  createProviderAdapter,
  joinAndFilterModels,
  type ListModelsFilter,
  ProviderAPIError,
} from '../provider.js';
import { AIIncompleteOutputError, AIInvalidRequestError, AIRefusalError } from '../refusal.js';

// The built-in OpenAI and Anthropic adapters always implement `listModels`;
// the interface marks it optional only for third-party adapters. This helper
// narrows the type so tests don't need non-null assertions on every call.
function callListModels(adapter: AIProviderAdapter, filter?: ListModelsFilter) {
  if (!adapter.listModels) throw new Error('adapter must implement listModels');
  return adapter.listModels(filter);
}

// ── Helper: create a mock provider ──
// biome-ignore lint/suspicious/noExportsInTest: shared test helper used by multiple test files
export function createMockProvider(overrides?: Partial<AIProviderAdapter>): AIProviderAdapter {
  return {
    name: 'mock',
    complete: vi.fn(async () => ({
      content: '{"result": "test"}',
      model: 'mock-model',
      usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
      finishReason: 'stop',
    })),
    async *stream() {
      yield { type: 'content_delta' as const, delta: 'mock' };
      yield { type: 'done' as const, finishReason: 'stop' };
    },
    embed: vi.fn(async () => ({
      embeddings: [[0.1, 0.2, 0.3]],
      model: 'mock-embed',
      usage: { totalTokens: 5 },
      cost: 0,
    })),
    ...overrides,
  };
}

describe('AI Provider Adapters', () => {
  describe('createOpenAIAdapter', () => {
    it("creates an adapter with name 'openai'", () => {
      const adapter = createOpenAIAdapter({ apiKey: 'test-key' });
      expect(adapter.name).toBe('openai');
    });

    it('calls OpenAI chat completions endpoint', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: 'Hello' }, finish_reason: 'stop' }],
          model: 'gpt-4o',
          usage: {
            prompt_tokens: 10,
            completion_tokens: 5,
            total_tokens: 15,
            prompt_tokens_details: { cached_tokens: 4 },
          },
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test' });
      const result = await adapter.complete({ prompt: 'Say hello' });

      expect(result.content).toBe('Hello');
      expect(result.model).toBe('gpt-4o');
      expect(result.usage.inputTokens).toBe(10);
      expect(result.usage.outputTokens).toBe(5);
      expect(result.usage.cachedInputTokens).toBe(4);
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.openai.com/v1/chat/completions',
        expect.objectContaining({ method: 'POST' }),
      );

      vi.unstubAllGlobals();
    });

    it('sends system message when provided', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: 'Hi' }, finish_reason: 'stop' }],
          model: 'gpt-4o',
          usage: { prompt_tokens: 15, completion_tokens: 3, total_tokens: 18 },
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test' });
      await adapter.complete({ prompt: 'Hello', system: 'Be nice' });

      const call = mockFetch.mock.calls[0];
      const body = JSON.parse(call?.[1].body);
      expect(body.messages).toHaveLength(2);
      expect(body.messages[0].role).toBe('system');

      vi.unstubAllGlobals();
    });

    it('uses max_completion_tokens for newer OpenAI completion models', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: 'Hello' }, finish_reason: 'stop' }],
          model: 'gpt-5-mini',
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test', model: 'gpt-5-mini' });
      await adapter.complete({ prompt: 'Say hello', maxTokens: 1234 });

      const call = mockFetch.mock.calls[0];
      const body = JSON.parse(call?.[1].body);
      expect(body.max_completion_tokens).toBe(1234);
      expect(body.max_tokens).toBeUndefined();

      vi.unstubAllGlobals();
    });

    it('uses GPT-6 Chat Completions parameters when reasoning is disabled', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: 'Hello' }, finish_reason: 'stop' }],
          model: 'gpt-6-luna',
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test', model: 'gpt-6-luna' });
      await adapter.complete({
        prompt: 'Say hello',
        maxTokens: 1234,
        temperature: 0.2,
        reasoning: { mode: 'disabled' },
      });

      expect(mockFetch.mock.calls[0]?.[0]).toBe('https://api.openai.com/v1/chat/completions');
      const body = JSON.parse(mockFetch.mock.calls[0]?.[1].body);
      expect(body.max_completion_tokens).toBe(1234);
      expect(body.max_tokens).toBeUndefined();
      expect(body.reasoning_effort).toBe('none');
      expect(body.temperature).toBe(0.2);

      vi.unstubAllGlobals();
    });

    it('omits GPT-6 temperature when default reasoning is active', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: 'Hello' }, finish_reason: 'stop' }],
          model: 'gpt-6-luna',
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test', model: 'gpt-6-luna' });
      await adapter.complete({ prompt: 'Say hello', temperature: 0.2 });

      const body = JSON.parse(mockFetch.mock.calls[0]?.[1].body);
      expect(body.temperature).toBeUndefined();

      vi.unstubAllGlobals();
    });

    it('uses max_completion_tokens for newer OpenAI streaming models', async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        new Response('data: [DONE]\n\n', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      );
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test', model: 'o4-mini' });
      for await (const event of adapter.stream({ prompt: 'Stream hello', maxTokens: 4321 })) {
        expect(event.type).toBe('done');
        break;
      }

      const call = mockFetch.mock.calls[0];
      const body = JSON.parse(call?.[1].body);
      expect(body.max_completion_tokens).toBe(4321);
      expect(body.max_tokens).toBeUndefined();

      vi.unstubAllGlobals();
    });

    it('uses GPT-6 streaming parameters with active reasoning', async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        new Response('data: [DONE]\n\n', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      );
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test', model: 'gpt-6-luna' });
      for await (const event of adapter.stream({
        prompt: 'Stream hello',
        maxTokens: 4321,
        temperature: 0.2,
        reasoning: { mode: 'effort', effort: 'high' },
      })) {
        expect(event.type).toBe('done');
        break;
      }

      const body = JSON.parse(mockFetch.mock.calls[0]?.[1].body);
      expect(body.max_completion_tokens).toBe(4321);
      expect(body.max_tokens).toBeUndefined();
      expect(body.reasoning_effort).toBe('high');
      expect(body.temperature).toBeUndefined();

      vi.unstubAllGlobals();
    });

    it('emits content_delta before done when finish_reason shares the content chunk (Mantle)', async () => {
      // Bedrock Mantle often puts the last text delta on the same SSE object as finish_reason.
      const sse = [
        'data: {"choices":[{"delta":{"content":"","role":"assistant"},"finish_reason":null,"index":0}]}',
        '',
        'data: {"choices":[{"delta":{"content":"stream-ok"},"finish_reason":"stop","index":0}]}',
        '',
        'data: [DONE]',
        '',
        '',
      ].join('\n');
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(sse, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      );
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test', model: 'qwen.qwen3-32b' });
      const events: Array<{ type: string; delta?: string; finishReason?: string }> = [];
      for await (const event of adapter.stream({ prompt: 'Stream hello' })) {
        events.push(event);
      }

      expect(events.map((e) => e.type)).toEqual(['content_delta', 'done', 'done']);
      expect(events[0]).toMatchObject({ type: 'content_delta', delta: 'stream-ok' });
      expect(events[1]).toMatchObject({ type: 'done', finishReason: 'stop' });

      vi.unstubAllGlobals();
    });

    it('sends reasoning_effort only when explicitly set', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: 'Hello' }, finish_reason: 'stop' }],
          model: 'gpt-5.5',
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test', model: 'gpt-5.5' });
      await adapter.complete({
        prompt: 'Say hello',
        reasoning: { mode: 'effort', effort: 'medium' },
      });
      await adapter.complete({ prompt: 'Say hello' });

      const withEffort = JSON.parse(mockFetch.mock.calls[0]?.[1].body);
      expect(withEffort.reasoning_effort).toBe('medium');
      const without = JSON.parse(mockFetch.mock.calls[1]?.[1].body);
      expect(without.reasoning_effort).toBeUndefined();

      vi.unstubAllGlobals();
    });

    it('maps disabled reasoning to explicit none and rejects token budgets before I/O', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: 'Hello' }, finish_reason: 'stop' }],
          model: 'gpt-5.5',
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test', model: 'gpt-5.5' });
      await adapter.complete({ prompt: 'Say hello', reasoning: { mode: 'disabled' } });
      const body = JSON.parse(mockFetch.mock.calls[0]?.[1].body);
      expect(body.reasoning_effort).toBe('none');

      await expect(
        adapter.complete({
          prompt: 'Say hello',
          reasoning: { mode: 'budget', maxTokens: 2048 },
        }),
      ).rejects.toMatchObject({
        name: 'AIInvalidRequestError',
        reason: 'reasoning_budget_unsupported',
      });
      expect(mockFetch).toHaveBeenCalledTimes(1);

      vi.unstubAllGlobals();
    });

    it('sends reasoning_effort on the streaming path when set', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        body: null,
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test', model: 'gpt-5.5' });
      try {
        for await (const event of adapter.stream({
          prompt: 'Stream hello',
          reasoningEffort: 'high',
        })) {
          void event;
          break;
        }
      } catch {
        // Body handling is irrelevant here — only the request matters.
      }

      const body = JSON.parse(mockFetch.mock.calls[0]?.[1].body);
      expect(body.reasoning_effort).toBe('high');

      vi.unstubAllGlobals();
    });

    it('omits temperature for gpt-5.5+ models', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: 'Hello' }, finish_reason: 'stop' }],
          model: 'gpt-5.5',
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test', model: 'gpt-5.5' });
      await adapter.complete({ prompt: 'Say hello', temperature: 0.2 });

      const call = mockFetch.mock.calls[0];
      const body = JSON.parse(call?.[1].body);
      expect(body.temperature).toBeUndefined();

      vi.unstubAllGlobals();
    });

    it('omits temperature for gpt-5.5 streaming models', async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        new Response('data: [DONE]\n\n', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      );
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test', model: 'gpt-5.5-pro' });
      for await (const event of adapter.stream({ prompt: 'Stream hello', temperature: 0.2 })) {
        expect(event.type).toBe('done');
        break;
      }

      const call = mockFetch.mock.calls[0];
      const body = JSON.parse(call?.[1].body);
      expect(body.temperature).toBeUndefined();

      vi.unstubAllGlobals();
    });

    it('sends temperature for gpt-5.4-mini', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: 'Hello' }, finish_reason: 'stop' }],
          model: 'gpt-5.4-mini',
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test', model: 'gpt-5.4-mini' });
      await adapter.complete({ prompt: 'Say hello', temperature: 0.2 });

      const call = mockFetch.mock.calls[0];
      const body = JSON.parse(call?.[1].body);
      expect(body.temperature).toBe(0.2);

      vi.unstubAllGlobals();
    });

    it('sends default temperature for classic OpenAI models', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: 'Hello' }, finish_reason: 'stop' }],
          model: 'gpt-4o',
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test', model: 'gpt-4o' });
      await adapter.complete({ prompt: 'Say hello' });

      const call = mockFetch.mock.calls[0];
      const body = JSON.parse(call?.[1].body);
      expect(body.temperature).toBe(0.7);

      vi.unstubAllGlobals();
    });

    it('sends strict JSON Schema response_format when responseSchema is provided', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: '{"name":"Alice"}' }, finish_reason: 'stop' }],
          model: 'gpt-4o',
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test' });
      await adapter.complete({
        prompt: 'Return JSON',
        responseFormat: 'json',
        responseSchema: {
          type: 'object',
          properties: { name: { type: 'string' } },
          required: ['name'],
          additionalProperties: false,
        },
      });

      const call = mockFetch.mock.calls[0];
      const body = JSON.parse(call?.[1].body);
      expect(body.response_format).toEqual({
        type: 'json_schema',
        json_schema: {
          name: 'response',
          strict: true,
          schema: {
            type: 'object',
            properties: { name: { type: 'string' } },
            required: ['name'],
            additionalProperties: false,
          },
        },
      });

      vi.unstubAllGlobals();
    });

    describe('optional properties under OpenAI strict mode', () => {
      // OpenAI strict mode answers 400 "'required' ... including every key in properties.
      // Missing 'b'" for this schema as it is; it has to go out required-but-nullable.
      function schemaWithOptional(): Record<string, unknown> {
        return {
          type: 'object',
          properties: {
            a: { type: 'string' },
            b: { type: 'string' },
            steps: {
              type: 'array',
              items: {
                type: 'object',
                properties: { label: { type: 'string' }, weight: { type: 'number' } },
                required: ['label'],
                additionalProperties: false,
              },
            },
          },
          required: ['a'],
          additionalProperties: false,
        };
      }
      const strictSchema = {
        type: 'object',
        properties: {
          a: { type: 'string' },
          b: { type: ['string', 'null'] },
          steps: {
            anyOf: [
              {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    label: { type: 'string' },
                    weight: { type: ['number', 'null'] },
                  },
                  required: ['label', 'weight'],
                  additionalProperties: false,
                },
              },
              { type: 'null' },
            ],
          },
        },
        required: ['a', 'b', 'steps'],
        additionalProperties: false,
      };

      it('sends them required and nullable in response_format, leaving the request schema alone', async () => {
        const mockFetch = vi.fn().mockResolvedValue({
          ok: true,
          json: async () => ({
            choices: [
              { message: { content: '{"a":"x","b":null,"steps":null}' }, finish_reason: 'stop' },
            ],
            model: 'gpt-6-luna',
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
        });
        vi.stubGlobal('fetch', mockFetch);
        try {
          const responseSchema = schemaWithOptional();
          const adapter = createOpenAIAdapter({ apiKey: 'sk-test', model: 'gpt-6-luna' });
          const result = await adapter.complete({
            prompt: 'Return JSON',
            responseFormat: 'json',
            responseSchema,
          });

          const body = JSON.parse(mockFetch.mock.calls[0]?.[1].body);
          expect(body.response_format).toEqual({
            type: 'json_schema',
            json_schema: { name: 'response', strict: true, schema: strictSchema },
          });
          expect(responseSchema).toEqual(schemaWithOptional());
          // The adapter returns OpenAI's answer as sent; the AI service restores the omissions.
          expect(result.content).toBe('{"a":"x","b":null,"steps":null}');
        } finally {
          vi.unstubAllGlobals();
        }
      });

      it('sends them required and nullable in the Chat Completions structured-output tool', async () => {
        const mockFetch = vi.fn().mockResolvedValue({
          ok: true,
          json: async () => ({
            choices: [
              {
                message: {
                  content: null,
                  tool_calls: [
                    {
                      type: 'function',
                      function: {
                        name: 'return_structured_response',
                        arguments: '{"a":"x","b":null,"steps":null}',
                      },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
            model: 'gpt-6-luna',
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
        });
        vi.stubGlobal('fetch', mockFetch);
        try {
          const adapter = createOpenAIAdapter({ apiKey: 'sk-test', model: 'gpt-6-luna' });
          await adapter.complete({
            prompt: 'Return JSON',
            responseFormat: 'json',
            structuredOutputTransport: 'tool',
            responseSchema: schemaWithOptional(),
            // GPT-6 takes function tools on Chat Completions only with reasoning off; under
            // reasoning the tool goes to Responses (see the structured-output tool tests).
            reasoning: { mode: 'disabled' },
          });

          expect(mockFetch.mock.calls[0]?.[0]).toBe('https://api.openai.com/v1/chat/completions');
          const body = JSON.parse(mockFetch.mock.calls[0]?.[1].body);
          expect(body.response_format).toBeUndefined();
          expect(body.tools).toEqual([
            {
              type: 'function',
              function: {
                name: 'return_structured_response',
                description: 'Return the complete structured response for this request.',
                strict: true,
                parameters: strictSchema,
              },
            },
          ]);
        } finally {
          vi.unstubAllGlobals();
        }
      });

      it('sends them required and nullable on the streaming response_format', async () => {
        const mockFetch = vi.fn().mockResolvedValue(
          new Response('data: [DONE]\n\n', {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          }),
        );
        vi.stubGlobal('fetch', mockFetch);
        try {
          const adapter = createOpenAIAdapter({ apiKey: 'sk-test', model: 'gpt-6-luna' });
          for await (const _event of adapter.stream({
            prompt: 'Return JSON',
            responseFormat: 'json',
            responseSchema: schemaWithOptional(),
          })) {
            // drain
          }

          const body = JSON.parse(mockFetch.mock.calls[0]?.[1].body);
          expect(body.response_format.json_schema.schema).toEqual(strictSchema);
        } finally {
          vi.unstubAllGlobals();
        }
      });
    });

    describe('structured-output tool under reasoning', () => {
      // gpt-6-luna on Chat Completions answers 400 "Function tools with reasoning_effort are not
      // supported for gpt-6-luna in /v1/chat/completions. To use function tools, use
      // /v1/responses or set reasoning_effort to 'none'." for the forced structured-output tool.
      const schema = {
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
        additionalProperties: false,
      };
      const structuredTool = {
        type: 'function',
        name: 'return_structured_response',
        description: 'Return the complete structured response for this request.',
        strict: true,
        parameters: schema,
      };

      function responsesFetch(overrides: Record<string, unknown> = {}) {
        return vi.fn().mockResolvedValue({
          ok: true,
          json: async () => ({
            id: 'resp_1',
            status: 'completed',
            model: 'gpt-6-luna',
            output: [
              { id: 'rs_1', type: 'reasoning', encrypted_content: 'encrypted', summary: [] },
              {
                id: 'fc_1',
                type: 'function_call',
                status: 'completed',
                call_id: 'call_1',
                name: 'return_structured_response',
                arguments: '{"name":"Alice"}',
              },
            ],
            usage: { input_tokens: 12, output_tokens: 7, total_tokens: 19 },
            ...overrides,
          }),
        });
      }

      it('sends the tool to Responses under GPT-6 default reasoning and answers with its arguments', async () => {
        const mockFetch = responsesFetch();
        vi.stubGlobal('fetch', mockFetch);
        try {
          const adapter = createOpenAIAdapter({ apiKey: 'sk-test', model: 'gpt-6-luna' });
          const result = await adapter.complete({
            system: 'Extract the name.',
            prompt: 'Alice wrote this.',
            responseFormat: 'json',
            structuredOutputTransport: 'tool',
            responseSchema: schema,
            maxTokens: 300,
            temperature: 0.2,
          });

          expect(mockFetch.mock.calls[0]?.[0]).toBe('https://api.openai.com/v1/responses');
          const body = JSON.parse(mockFetch.mock.calls[0]?.[1].body);
          expect(body).toEqual({
            model: 'gpt-6-luna',
            input: [{ role: 'user', content: 'Alice wrote this.' }],
            instructions: 'Extract the name.',
            store: false,
            include: ['reasoning.encrypted_content'],
            max_output_tokens: 300,
            tools: [structuredTool],
            tool_choice: { type: 'function', name: 'return_structured_response' },
          });
          expect(result).toEqual({
            content: '{"name":"Alice"}',
            model: 'gpt-6-luna',
            usage: { inputTokens: 12, outputTokens: 7, totalTokens: 19, cachedInputTokens: 0 },
            finishReason: 'stop',
          });
        } finally {
          vi.unstubAllGlobals();
        }
      });

      it.each([
        [
          'reasoning effort',
          'gpt-6-luna',
          { reasoning: { mode: 'effort' as const, effort: 'high' as const } },
          'high',
        ],
        [
          'legacy reasoningEffort',
          'gpt-5.6-terra',
          { reasoningEffort: 'medium' as const },
          'medium',
        ],
      ])('keeps an explicit %s on the Responses tool request (%s)', async (_label, model, reasoning, effort) => {
        const mockFetch = responsesFetch();
        vi.stubGlobal('fetch', mockFetch);
        try {
          const adapter = createOpenAIAdapter({ apiKey: 'sk-test', model });
          const result = await adapter.complete({
            prompt: 'Alice wrote this.',
            responseFormat: 'json',
            structuredOutputTransport: 'tool',
            responseSchema: schema,
            ...reasoning,
          });

          expect(mockFetch.mock.calls[0]?.[0]).toBe('https://api.openai.com/v1/responses');
          const body = JSON.parse(mockFetch.mock.calls[0]?.[1].body);
          expect(body.reasoning).toEqual({ effort });
          expect(body.reasoning_effort).toBeUndefined();
          expect(body.tools).toEqual([structuredTool]);
          expect(result.content).toBe('{"name":"Alice"}');
        } finally {
          vi.unstubAllGlobals();
        }
      });

      it('keeps the tool on Chat Completions with its effort on models outside GPT-5.6/GPT-6', async () => {
        // Only GPT-5.6/GPT-6 Chat Completions refuse the forced function under reasoning. Other
        // models keep the transport they always had, so an OpenAI-compatible baseUrl without
        // /responses is not sent there and `seed` still reaches the provider.
        const mockFetch = vi.fn().mockResolvedValue({
          ok: true,
          json: async () => ({
            choices: [
              {
                message: {
                  content: null,
                  tool_calls: [
                    {
                      type: 'function',
                      function: {
                        name: 'return_structured_response',
                        arguments: '{"name":"Alice"}',
                      },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
            model: 'gpt-5.4-mini',
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
        });
        vi.stubGlobal('fetch', mockFetch);
        try {
          const adapter = createOpenAIAdapter({
            apiKey: 'sk-test',
            model: 'gpt-5.4-mini',
            baseUrl: 'https://compatible.example/v1',
          });
          const result = await adapter.complete({
            prompt: 'Alice wrote this.',
            responseFormat: 'json',
            structuredOutputTransport: 'tool',
            responseSchema: schema,
            reasoning: { mode: 'effort', effort: 'high' },
            seed: 7,
          });

          expect(mockFetch.mock.calls[0]?.[0]).toBe(
            'https://compatible.example/v1/chat/completions',
          );
          const body = JSON.parse(mockFetch.mock.calls[0]?.[1].body);
          expect(body.reasoning_effort).toBe('high');
          expect(body.seed).toBe(7);
          expect(body.tools).toEqual([
            {
              type: 'function',
              function: {
                name: 'return_structured_response',
                description: 'Return the complete structured response for this request.',
                strict: true,
                parameters: schema,
              },
            },
          ]);
          expect(result.content).toBe('{"name":"Alice"}');
        } finally {
          vi.unstubAllGlobals();
        }
      });

      it('reports a tool call cut off at max_output_tokens as length', async () => {
        const mockFetch = responsesFetch({
          status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' },
          output: [
            {
              type: 'function_call',
              call_id: 'call_1',
              name: 'return_structured_response',
              arguments: '{"na',
            },
          ],
        });
        vi.stubGlobal('fetch', mockFetch);
        try {
          const adapter = createOpenAIAdapter({ apiKey: 'sk-test', model: 'gpt-6-luna' });
          const result = await adapter.complete({
            prompt: 'Alice wrote this.',
            responseFormat: 'json',
            structuredOutputTransport: 'tool',
            responseSchema: schema,
          });

          expect(result.content).toBe('{"na');
          expect(result.finishReason).toBe('length');
          expect(result.toolCalls).toBeUndefined();
        } finally {
          vi.unstubAllGlobals();
        }
      });

      it('refuses a reasoning budget instead of dropping it', async () => {
        const mockFetch = responsesFetch();
        vi.stubGlobal('fetch', mockFetch);
        try {
          const adapter = createOpenAIAdapter({ apiKey: 'sk-test', model: 'gpt-6-luna' });
          await expect(
            adapter.complete({
              prompt: 'Alice wrote this.',
              responseFormat: 'json',
              structuredOutputTransport: 'tool',
              responseSchema: schema,
              reasoning: { mode: 'budget', maxTokens: 2048 },
            }),
          ).rejects.toBeInstanceOf(AIInvalidRequestError);
          expect(mockFetch).not.toHaveBeenCalled();
        } finally {
          vi.unstubAllGlobals();
        }
      });
    });

    describe('string formats under OpenAI strict mode', () => {
      // OpenAI strict mode answers 400 "Invalid schema for response_format 'response': In
      // context=('properties', 'link'), 'uri' is not a valid format." (`z.string().url()`).
      function schemaWithFormats(): Record<string, unknown> {
        return {
          type: 'object',
          properties: {
            link: { type: 'string', format: 'uri' },
            email: { type: 'string', format: 'email' },
          },
          required: ['link', 'email'],
          additionalProperties: false,
        };
      }
      const strictSchema = {
        type: 'object',
        properties: {
          link: { type: 'string', description: 'Expected string format: uri.' },
          email: { type: 'string', format: 'email' },
        },
        required: ['link', 'email'],
        additionalProperties: false,
      };
      const answer = '{"link":"https://example.com","email":"a@example.com"}';
      const callerTool = {
        name: 'fetch_page',
        description: 'Fetch a page',
        parameters: {
          type: 'object',
          properties: { url: { type: 'string', format: 'uri' } },
          required: ['url'],
        },
      };

      function openAIFetch() {
        return vi.fn(async (url: string, init: RequestInit) => {
          if (url.endsWith('/responses')) {
            return new Response(
              JSON.stringify({
                status: 'completed',
                model: 'gpt-6-luna',
                output: [
                  {
                    type: 'function_call',
                    call_id: 'call_1',
                    name: 'return_structured_response',
                    arguments: answer,
                  },
                ],
                usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
              }),
            );
          }
          if (JSON.parse(String(init.body)).stream) {
            return new Response('data: [DONE]\n\n', {
              headers: { 'Content-Type': 'text/event-stream' },
            });
          }
          return new Response(
            JSON.stringify({
              choices: [{ message: { content: answer }, finish_reason: 'stop' }],
              model: 'gpt-6-luna',
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            }),
          );
        });
      }

      const paths: Array<{
        path: string;
        url: string;
        run: (adapter: AIProviderAdapter, responseSchema: Record<string, unknown>) => Promise<void>;
        sentSchema: (body: Record<string, any>) => unknown;
      }> = [
        {
          path: 'Chat Completions response_format',
          url: 'https://api.openai.com/v1/chat/completions',
          run: async (adapter, responseSchema) => {
            await adapter.complete({
              prompt: 'Return JSON',
              responseFormat: 'json',
              responseSchema,
            });
          },
          sentSchema: (body) => body.response_format.json_schema.schema,
        },
        {
          path: 'streaming response_format',
          url: 'https://api.openai.com/v1/chat/completions',
          run: async (adapter, responseSchema) => {
            for await (const _event of adapter.stream({
              prompt: 'Return JSON',
              responseFormat: 'json',
              responseSchema,
            })) {
              // drain
            }
          },
          sentSchema: (body) => body.response_format.json_schema.schema,
        },
        {
          path: 'Chat Completions structured-output tool',
          url: 'https://api.openai.com/v1/chat/completions',
          run: async (adapter, responseSchema) => {
            await adapter.complete({
              prompt: 'Return JSON',
              responseFormat: 'json',
              responseSchema,
              structuredOutputTransport: 'tool',
              reasoning: { mode: 'disabled' },
            });
          },
          sentSchema: (body) => body.tools[0].function.parameters,
        },
        {
          path: 'Responses structured-output tool',
          url: 'https://api.openai.com/v1/responses',
          run: async (adapter, responseSchema) => {
            await adapter.complete({
              prompt: 'Return JSON',
              responseFormat: 'json',
              responseSchema,
              structuredOutputTransport: 'tool',
            });
          },
          sentSchema: (body) => body.tools[0].parameters,
        },
        {
          path: 'Responses text.format',
          url: 'https://api.openai.com/v1/responses',
          run: async (adapter, responseSchema) => {
            await adapter.complete({
              prompt: 'Return JSON',
              responseFormat: 'json',
              responseSchema,
              tools: [callerTool],
            });
          },
          sentSchema: (body) => body.text.format.schema,
        },
      ];

      it.each(paths)('drops the uri format on the $path', async ({ url, run, sentSchema }) => {
        const mockFetch = openAIFetch();
        vi.stubGlobal('fetch', mockFetch);
        try {
          const responseSchema = schemaWithFormats();
          const adapter = createOpenAIAdapter({ apiKey: 'sk-test', model: 'gpt-6-luna' });
          await run(adapter, responseSchema);

          expect(mockFetch.mock.calls[0]?.[0]).toBe(url);
          const body = JSON.parse(String(mockFetch.mock.calls[0]?.[1].body));
          expect(sentSchema(body)).toEqual(strictSchema);
          expect(responseSchema).toEqual(schemaWithFormats());
        } finally {
          vi.unstubAllGlobals();
        }
      });

      it('sends caller tools as declared and not strict, so OpenAI does not reject the format', async () => {
        const mockFetch = openAIFetch();
        vi.stubGlobal('fetch', mockFetch);
        try {
          const adapter = createOpenAIAdapter({ apiKey: 'sk-test', model: 'gpt-6-luna' });
          await adapter.complete({ prompt: 'Fetch it', tools: [callerTool] });

          const body = JSON.parse(String(mockFetch.mock.calls[0]?.[1].body));
          expect(body.tools).toEqual([
            {
              type: 'function',
              name: 'fetch_page',
              description: 'Fetch a page',
              parameters: callerTool.parameters,
              strict: false,
            },
          ]);
        } finally {
          vi.unstubAllGlobals();
        }
      });
    });

    it('uses strict tool-call arguments for Grok structured output', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    type: 'function',
                    function: {
                      name: 'return_structured_response',
                      arguments: '{"name":"Alice"}',
                    },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
          model: 'grok-4-1-fast-non-reasoning',
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({
        apiKey: 'sk-test',
        model: 'grok-4-1-fast-non-reasoning',
      });
      const result = await adapter.complete({
        prompt: 'Return JSON',
        responseFormat: 'json',
        structuredOutputTransport: 'tool',
        responseSchema: {
          type: 'object',
          properties: { name: { type: 'string' } },
          required: ['name'],
          additionalProperties: false,
        },
      });

      const call = mockFetch.mock.calls[0];
      const body = JSON.parse(call?.[1].body);
      expect(body.response_format).toBeUndefined();
      expect(body.tool_choice).toEqual({
        type: 'function',
        function: { name: 'return_structured_response' },
      });
      expect(body.tools).toEqual([
        {
          type: 'function',
          function: {
            name: 'return_structured_response',
            description: 'Return the complete structured response for this request.',
            strict: true,
            parameters: {
              type: 'object',
              properties: { name: { type: 'string' } },
              required: ['name'],
              additionalProperties: false,
            },
          },
        },
      ]);
      expect(result.content).toBe('{"name":"Alice"}');
      expect(result.finishReason).toBe('tool_calls');

      vi.unstubAllGlobals();
    });

    it('keeps Grok structured output on response_format unless explicitly opted into tools', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: '{"name":"Alice"}' }, finish_reason: 'stop' }],
          model: 'grok-4-1-fast-non-reasoning',
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({
        apiKey: 'sk-test',
        model: 'grok-4-1-fast-non-reasoning',
      });
      await adapter.complete({
        prompt: 'Return JSON',
        responseFormat: 'json',
        responseSchema: {
          type: 'object',
          properties: { name: { type: 'string' } },
          required: ['name'],
          additionalProperties: false,
        },
      });

      const call = mockFetch.mock.calls[0];
      const body = JSON.parse(call?.[1].body);
      expect(body.tools).toBeUndefined();
      expect(body.tool_choice).toBeUndefined();
      expect(body.response_format?.type).toBe('json_schema');

      vi.unstubAllGlobals();
    });

    it('throws a descriptive error when structured JSON content is empty', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          id: 'chatcmpl-empty',
          choices: [
            {
              message: { content: null, role: 'assistant' },
              finish_reason: 'stop',
            },
          ],
          model: 'grok-4-1-fast-non-reasoning',
          usage: { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 },
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({
        apiKey: 'sk-test',
        model: 'grok-4-1-fast-non-reasoning',
      });
      await expect(
        adapter.complete({
          prompt: 'Return JSON',
          responseFormat: 'json',
          responseSchema: {
            type: 'object',
            properties: { evidence: { type: 'array', items: { type: 'object' } } },
            required: ['evidence'],
            additionalProperties: false,
          },
        }),
      ).rejects.toThrow(
        /OpenAI-compatible provider returned empty JSON response content .*finish_reason=stop/,
      );
      // Ensure the framework does NOT phone home to a debug ingest endpoint.
      const debugCall = mockFetch.mock.calls.find(([url]) => String(url).includes('/ingest/'));
      expect(debugCall).toBeUndefined();

      vi.unstubAllGlobals();
    });

    it('throws AIRefusalError when OpenAI returns a refusal', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          json: async () => ({
            choices: [{ message: { content: null, refusal: 'No.' }, finish_reason: 'stop' }],
            model: 'gpt-4o',
            usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
          }),
        }),
      );

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test' });
      await expect(adapter.complete({ prompt: 'bad', responseFormat: 'json' })).rejects.toThrow(
        AIRefusalError,
      );

      vi.unstubAllGlobals();
    });

    it('throws AIIncompleteOutputError when OpenAI stops for length', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          json: async () => ({
            choices: [{ message: { content: '{"partial":' }, finish_reason: 'length' }],
            model: 'gpt-4o',
            usage: { prompt_tokens: 3, completion_tokens: 8, total_tokens: 11 },
          }),
        }),
      );

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test' });
      await expect(adapter.complete({ prompt: 'long', responseFormat: 'json' })).rejects.toThrow(
        AIIncompleteOutputError,
      );

      vi.unstubAllGlobals();
    });

    it('throws on non-retryable API error', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: false,
          status: 400,
          headers: new Headers(),
          text: async () => 'rate limited',
        }),
      );

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test' });
      await expect(adapter.complete({ prompt: 'test' })).rejects.toThrow('OpenAI API error (400)');

      vi.unstubAllGlobals();
    });

    it('retries transient API errors before succeeding', async () => {
      vi.useFakeTimers();
      const mockFetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          status: 503,
          headers: new Headers(),
          text: async () => 'capacity',
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            choices: [{ message: { content: 'Recovered' }, finish_reason: 'stop' }],
            model: 'gpt-4o',
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
        });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test' });
      const resultPromise = adapter.complete({ prompt: 'retry me' });

      await vi.runAllTimersAsync();
      const result = await resultPromise;

      expect(result.content).toBe('Recovered');
      expect(mockFetch).toHaveBeenCalledTimes(2);

      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    it('throws ProviderAPIError after exhausting transient retries', async () => {
      vi.useFakeTimers();
      const mockFetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
        headers: new Headers(),
        text: async () => 'still unavailable',
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test' });
      const errorPromise = adapter.complete({ prompt: 'retry me' }).then(
        () => new Error('Expected provider error'),
        (reason) => reason,
      );

      await vi.runAllTimersAsync();
      const error = await errorPromise;

      expect(error).toBeInstanceOf(ProviderAPIError);
      expect(error).toMatchObject({
        providerName: 'openai',
        retryable: true,
        statusCode: 503,
        attempts: 3,
      });
      expect(mockFetch).toHaveBeenCalledTimes(3);

      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    it('calls embeddings endpoint', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          data: [{ embedding: [0.1, 0.2, 0.3] }],
          model: 'text-embedding-3-small',
          usage: { total_tokens: 8 },
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test' });
      const result = await adapter.embed({ texts: ['hello world'] });

      expect(result.embeddings).toHaveLength(1);
      expect(result.embeddings[0]).toEqual([0.1, 0.2, 0.3]);
      expect(result.model).toBe('text-embedding-3-small');
      expect(result.usage.totalTokens).toBe(8);

      vi.unstubAllGlobals();
    });

    it('computes cost from the pricing catalog for a known embedding model', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          data: [{ embedding: [0.1] }],
          model: 'text-embedding-3-large',
          usage: { total_tokens: 1_000_000 },
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test' });
      const result = await adapter.embed({ texts: ['x'] });

      // text-embedding-3-large: $0.13 per 1M input tokens → 1M tokens = $0.13
      expect(result.cost).toBeCloseTo(0.13, 6);

      vi.unstubAllGlobals();
    });

    it('omits cost for an embedding model not in the pricing catalog', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          data: [{ embedding: [0.1] }],
          model: 'custom-embedding-model-not-in-catalog',
          usage: { total_tokens: 1000 },
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test' });
      const result = await adapter.embed({ texts: ['x'] });

      expect(result.cost).toBeUndefined();

      vi.unstubAllGlobals();
    });

    it('sends multi-turn messages verbatim and does not append prompt as an extra user message', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
          model: 'gpt-4o',
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test' });
      await adapter.complete({
        prompt: 'IGNORED_WHEN_MESSAGES',
        system: 'Sys',
        messages: [
          { role: 'user', content: 'Hi' },
          { role: 'assistant', content: 'Hello' },
          { role: 'user', content: 'Last' },
        ],
      });

      const call = mockFetch.mock.calls[0];
      const body = JSON.parse(call?.[1].body as string);
      expect(body.messages).toEqual([
        { role: 'system', content: 'Sys' },
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: 'Hello' },
        { role: 'user', content: 'Last' },
      ]);

      vi.unstubAllGlobals();
    });

    it('still maps plain user/assistant messages (no tools) unchanged', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
          model: 'gpt-4o',
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test' });
      await adapter.complete({
        prompt: 'fallback',
        messages: [{ role: 'user', content: 'Hello legacy' }],
      });

      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.messages).toEqual([{ role: 'user', content: 'Hello legacy' }]);

      vi.unstubAllGlobals();
    });
  });

  describe('createAnthropicAdapter', () => {
    it("creates an adapter with name 'anthropic'", () => {
      const adapter = createAnthropicAdapter({ apiKey: 'test-key' });
      expect(adapter.name).toBe('anthropic');
    });

    it('calls Anthropic messages endpoint', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          content: [{ type: 'text', text: 'Hello from Claude' }],
          model: 'claude-sonnet-4-20250514',
          usage: {
            input_tokens: 10,
            output_tokens: 8,
            cache_read_input_tokens: 3,
            cache_creation_input_tokens: 2,
          },
          stop_reason: 'end_turn',
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createAnthropicAdapter({ apiKey: 'ant-test' });
      const result = await adapter.complete({ prompt: 'Say hello' });

      expect(result.content).toBe('Hello from Claude');
      expect(result.usage.totalTokens).toBe(23);
      expect(result.usage.cachedInputTokens).toBe(3);
      expect(result.usage.cacheWriteTokens).toBe(2);
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.anthropic.com/v1/messages',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({ 'x-api-key': 'ant-test' }),
        }),
      );

      vi.unstubAllGlobals();
    });

    it('preserves legacy defaults and ignores legacy reasoningEffort', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          content: [{ type: 'text', text: 'Legacy behavior' }],
          model: 'claude-sonnet-4',
          usage: { input_tokens: 10, output_tokens: 4 },
          stop_reason: 'end_turn',
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createAnthropicAdapter({ apiKey: 'ant-test' });
      await adapter.complete({ prompt: 'Hello', reasoningEffort: 'high' });

      const body = JSON.parse(mockFetch.mock.calls[0]?.[1].body);
      expect(body.temperature).toBe(0.7);
      expect(body.thinking).toBeUndefined();
      expect(body.output_config).toBeUndefined();
      vi.unstubAllGlobals();
    });

    it('sends Anthropic output_config.format when responseSchema is provided', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          content: [{ type: 'text', text: '{"name":"Alice"}' }],
          model: 'claude-sonnet-4-5',
          usage: { input_tokens: 10, output_tokens: 8 },
          stop_reason: 'end_turn',
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createAnthropicAdapter({ apiKey: 'ant-test' });
      await adapter.complete({
        prompt: 'Return JSON',
        responseFormat: 'json',
        responseSchema: {
          type: 'object',
          properties: { name: { type: 'string' } },
          required: ['name'],
          additionalProperties: false,
        },
      });

      const call = mockFetch.mock.calls[0];
      const body = JSON.parse(call?.[1].body);
      expect(body.output_config).toEqual({
        format: {
          type: 'json_schema',
          schema: {
            type: 'object',
            properties: { name: { type: 'string' } },
            required: ['name'],
            additionalProperties: false,
          },
        },
      });
      expect(call?.[1].headers).not.toHaveProperty('anthropic-beta');

      vi.unstubAllGlobals();
    });

    it('keeps optional properties optional in the Anthropic schema', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          content: [{ type: 'text', text: '{"a":"x"}' }],
          model: 'claude-sonnet-4-5',
          usage: { input_tokens: 10, output_tokens: 8 },
          stop_reason: 'end_turn',
        }),
      });
      vi.stubGlobal('fetch', mockFetch);
      try {
        const responseSchema = {
          type: 'object',
          properties: { a: { type: 'string' }, b: { type: 'string' } },
          required: ['a'],
          additionalProperties: false,
        };
        const adapter = createAnthropicAdapter({ apiKey: 'ant-test' });
        await adapter.complete({ prompt: 'Return JSON', responseFormat: 'json', responseSchema });

        const body = JSON.parse(mockFetch.mock.calls[0]?.[1].body);
        // Only OpenAI's strict mode needs the required-and-nullable projection.
        expect(body.output_config.format.schema).toEqual(responseSchema);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('maps reasoning intent and preserves thinking blocks across tool rounds', async () => {
      const firstContent = [
        { type: 'thinking', thinking: 'private', signature: 'sig-1' },
        { type: 'tool_use', id: 'tool-1', name: 'lookup', input: { id: '1' } },
      ];
      const mockFetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            content: firstContent,
            model: 'claude-sonnet-5',
            usage: { input_tokens: 10, output_tokens: 8 },
            stop_reason: 'tool_use',
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            content: [{ type: 'text', text: 'Done' }],
            model: 'claude-sonnet-5',
            usage: { input_tokens: 12, output_tokens: 4 },
            stop_reason: 'end_turn',
          }),
        });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createAnthropicAdapter({ apiKey: 'ant-test' });
      const first = await adapter.complete({
        prompt: 'Use a tool',
        maxTokens: 8192,
        reasoning: { mode: 'effort', effort: 'medium' },
        tools: [{ name: 'lookup', description: 'Lookup', parameters: { type: 'object' } }],
      });
      expect(first.providerState).toEqual({ provider: 'anthropic', content: firstContent });

      await adapter.complete({
        prompt: '',
        maxTokens: 8192,
        reasoning: { mode: 'effort', effort: 'medium' },
        messages: [
          {
            role: 'assistant',
            content: '',
            toolCalls: first.toolCalls,
            providerState: first.providerState,
          },
          { role: 'tool', content: '{"ok":true}', toolCallId: 'tool-1', name: 'lookup' },
        ],
      });

      const firstBody = JSON.parse(mockFetch.mock.calls[0]?.[1].body);
      expect(firstBody.temperature).toBeUndefined();
      expect(firstBody.thinking).toEqual({ type: 'adaptive', display: 'omitted' });
      expect(firstBody.output_config).toEqual({ effort: 'medium' });
      const secondBody = JSON.parse(mockFetch.mock.calls[1]?.[1].body);
      expect(secondBody.messages[0]).toEqual({ role: 'assistant', content: firstContent });

      vi.unstubAllGlobals();
    });

    it('maps disabled and budget reasoning and validates Anthropic constraints', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          content: [{ type: 'text', text: 'Done' }],
          model: 'claude-sonnet-4-5',
          usage: { input_tokens: 10, output_tokens: 8 },
          stop_reason: 'end_turn',
        }),
      });
      vi.stubGlobal('fetch', mockFetch);
      const adapter = createAnthropicAdapter({ apiKey: 'ant-test' });

      await adapter.complete({ prompt: 'Fast', reasoning: { mode: 'disabled' } });
      await adapter.complete({
        prompt: 'Think',
        maxTokens: 4096,
        reasoning: { mode: 'budget', maxTokens: 2048 },
      });
      expect(JSON.parse(mockFetch.mock.calls[0]?.[1].body).thinking).toEqual({
        type: 'disabled',
      });
      expect(JSON.parse(mockFetch.mock.calls[1]?.[1].body).thinking).toEqual({
        type: 'enabled',
        budget_tokens: 2048,
        display: 'omitted',
      });

      await expect(
        adapter.complete({
          prompt: 'Think',
          maxTokens: 2048,
          reasoning: { mode: 'budget', maxTokens: 2048 },
        }),
      ).rejects.toBeInstanceOf(AIInvalidRequestError);
      await expect(
        adapter.complete({
          prompt: 'Think',
          reasoning: { mode: 'effort', effort: 'minimal' },
        }),
      ).rejects.toMatchObject({
        name: 'AIInvalidRequestError',
        reason: 'reasoning_effort_unsupported',
      });
      expect(mockFetch).toHaveBeenCalledTimes(2);

      vi.unstubAllGlobals();
    });

    it('throws AIRefusalError when Anthropic returns stop_reason refusal', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          json: async () => ({
            content: [{ type: 'text', text: 'No.' }],
            model: 'claude-sonnet-4-5',
            usage: { input_tokens: 10, output_tokens: 2 },
            stop_reason: 'refusal',
          }),
        }),
      );

      const adapter = createAnthropicAdapter({ apiKey: 'ant-test' });
      await expect(adapter.complete({ prompt: 'bad', responseFormat: 'json' })).rejects.toThrow(
        AIRefusalError,
      );

      vi.unstubAllGlobals();
    });

    it('throws AIIncompleteOutputError when Anthropic reaches max_tokens', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          json: async () => ({
            content: [{ type: 'text', text: '{"partial":' }],
            model: 'claude-sonnet-4-5',
            usage: { input_tokens: 10, output_tokens: 8 },
            stop_reason: 'max_tokens',
          }),
        }),
      );

      const adapter = createAnthropicAdapter({ apiKey: 'ant-test' });
      await expect(adapter.complete({ prompt: 'long', responseFormat: 'json' })).rejects.toThrow(
        AIIncompleteOutputError,
      );

      vi.unstubAllGlobals();
    });

    it('throws on embed (unsupported)', async () => {
      const adapter = createAnthropicAdapter({ apiKey: 'ant-test' });
      await expect(adapter.embed({ texts: ['hello'] })).rejects.toThrow(
        'Anthropic does not provide an embedding API',
      );
    });

    it('sends multi-turn messages verbatim when messages array is provided', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          content: [{ type: 'text', text: 'ok' }],
          model: 'claude-sonnet-4-20250514',
          usage: { input_tokens: 10, output_tokens: 5 },
          stop_reason: 'end_turn',
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createAnthropicAdapter({ apiKey: 'ant-test' });
      await adapter.complete({
        prompt: 'IGNORED',
        system: 'Merged system text',
        messages: [
          { role: 'user', content: 'First' },
          { role: 'assistant', content: 'Second' },
        ],
      });

      const call = mockFetch.mock.calls[0];
      const body = JSON.parse(call?.[1].body as string);
      expect(body.system).toBe('Merged system text');
      expect(body.messages).toEqual([
        { role: 'user', content: 'First' },
        { role: 'assistant', content: [{ type: 'text', text: 'Second' }] },
      ]);

      vi.unstubAllGlobals();
    });

    it('adds Anthropic cache_control marks when cache is enabled', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          content: [{ type: 'text', text: 'ok' }],
          model: 'claude-sonnet-4-20250514',
          usage: { input_tokens: 10, output_tokens: 5 },
          stop_reason: 'end_turn',
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createAnthropicAdapter({ apiKey: 'ant-test' });
      await adapter.complete({
        prompt: 'IGNORED',
        system: 'Long reusable system prompt',
        messages: [
          { role: 'user', content: 'First' },
          { role: 'user', content: 'Latest' },
        ],
        tools: [
          { name: 'a', description: 'tool a', parameters: { type: 'object' } },
          { name: 'b', description: 'tool b', parameters: { type: 'object' } },
        ],
        cache: true,
      });

      const body = JSON.parse(mockFetch.mock.calls[0]?.[1].body as string);
      expect(body.system).toEqual([
        {
          type: 'text',
          text: 'Long reusable system prompt',
          cache_control: { type: 'ephemeral' },
        },
      ]);
      expect(body.tools?.[0]?.cache_control).toBeUndefined();
      expect(body.tools?.[1]?.cache_control).toEqual({ type: 'ephemeral' });
      // cache: true does not mark messages
      expect(body.messages?.[1]).toEqual({ role: 'user', content: 'Latest' });

      vi.unstubAllGlobals();
    });

    it('marks the last message when cache.messages is true', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          content: [{ type: 'text', text: 'ok' }],
          model: 'claude-sonnet-4-20250514',
          usage: { input_tokens: 10, output_tokens: 5 },
          stop_reason: 'end_turn',
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createAnthropicAdapter({ apiKey: 'ant-test' });
      await adapter.complete({
        prompt: 'hi',
        messages: [
          { role: 'user', content: 'First' },
          { role: 'assistant', content: 'Second' },
        ],
        cache: { messages: true },
      });

      const body = JSON.parse(mockFetch.mock.calls[0]?.[1].body as string);
      expect(body.system).toBeUndefined();
      expect(body.messages?.[1]).toEqual({
        role: 'assistant',
        content: [{ type: 'text', text: 'Second', cache_control: { type: 'ephemeral' } }],
      });

      vi.unstubAllGlobals();
    });

    it('omits Anthropic cache_control when cache is off', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          content: [{ type: 'text', text: 'ok' }],
          model: 'claude-sonnet-4-20250514',
          usage: { input_tokens: 10, output_tokens: 5 },
          stop_reason: 'end_turn',
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createAnthropicAdapter({ apiKey: 'ant-test' });
      await adapter.complete({
        prompt: 'hi',
        system: 'Be terse.',
        tools: [{ name: 'a', description: 'd', parameters: { type: 'object' } }],
        cache: false,
      });

      const body = JSON.parse(mockFetch.mock.calls[0]?.[1].body as string);
      expect(body.system).toBe('Be terse.');
      expect(body.tools?.[0]?.cache_control).toBeUndefined();

      vi.unstubAllGlobals();
    });

    it('streams with cache marks but no tools, and reports cache reads', async () => {
      const sse = [
        'event: message_start',
        'data: {"type":"message_start","message":{"usage":{"input_tokens":5,"output_tokens":0,"cache_read_input_tokens":40}}}',
        '',
        'event: message_delta',
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}',
        '',
        '',
      ].join('\n');
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(sse, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      );
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createAnthropicAdapter({ apiKey: 'ant-test' });
      const events: Array<{ type: string }> = [];
      for await (const event of adapter.stream({
        prompt: 'hi',
        system: 'Cached system',
        // stream() parses text deltas only, so a tool call could not be returned.
        tools: [{ name: 'a', description: 'd', parameters: { type: 'object' } }],
        cache: true,
      })) {
        events.push(event);
      }

      const body = JSON.parse(mockFetch.mock.calls[0]?.[1].body as string);
      expect(body.stream).toBe(true);
      expect(body.system).toEqual([
        {
          type: 'text',
          text: 'Cached system',
          cache_control: { type: 'ephemeral' },
        },
      ]);
      expect(body.tools).toBeUndefined();
      expect(events.at(-1)).toMatchObject({
        type: 'done',
        usage: { inputTokens: 45, outputTokens: 3, cachedInputTokens: 40 },
      });

      vi.unstubAllGlobals();
    });

    it('stream maps tool turns in history the same way as complete()', async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        new Response('', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      );
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createAnthropicAdapter({ apiKey: 'ant-test' });
      for await (const _ of adapter.stream({
        prompt: '',
        messages: [
          { role: 'user', content: 'Look it up' },
          {
            role: 'assistant',
            content: '',
            toolCalls: [
              { id: 'call_1', name: 'lookup', argumentsStatus: 'parsed', arguments: { q: 'x' } },
            ],
          },
          { role: 'tool', content: '{"ok":true}', toolCallId: 'call_1', name: 'lookup' },
          { role: 'user', content: 'Summarize' },
        ],
      })) {
        // drain
      }

      const body = JSON.parse(mockFetch.mock.calls[0]?.[1].body as string);
      expect(body.messages).toEqual([
        { role: 'user', content: 'Look it up' },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'call_1', name: 'lookup', input: { q: 'x' } }],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'call_1', content: '{"ok":true}' }],
        },
        { role: 'user', content: 'Summarize' },
      ]);

      vi.unstubAllGlobals();
    });
  });

  describe('prompt cache option on OpenAI', () => {
    it('does not alter OpenAI chat completions body when cache is true', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
          model: 'gpt-4o',
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test' });
      await adapter.complete({
        prompt: 'hi',
        system: 'sys',
        tools: [{ name: 'a', description: 'd', parameters: { type: 'object' } }],
        cache: true,
      });

      const withCache = JSON.parse(mockFetch.mock.calls[0]?.[1].body as string);
      mockFetch.mockClear();
      await adapter.complete({
        prompt: 'hi',
        system: 'sys',
        tools: [{ name: 'a', description: 'd', parameters: { type: 'object' } }],
      });
      const withoutCache = JSON.parse(mockFetch.mock.calls[0]?.[1].body as string);
      expect(withCache).toEqual(withoutCache);
      expect(JSON.stringify(withCache)).not.toContain('cache_control');

      vi.unstubAllGlobals();
    });

    const chatAnswer = () => ({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
        model: 'gpt-4o',
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    });
    const responsesAnswer = () => ({
      ok: true,
      status: 200,
      json: async () => ({
        status: 'completed',
        model: 'gpt-6-luna',
        output: [
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] },
        ],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      }),
    });
    const sentBody = (mockFetch: ReturnType<typeof vi.fn>) =>
      JSON.parse(String(mockFetch.mock.calls[0]?.[1].body)) as Record<string, unknown>;

    it('sends prompt_cache_key and prompt_cache_options.ttl on Chat Completions', async () => {
      const mockFetch = vi.fn().mockResolvedValue(chatAnswer());
      vi.stubGlobal('fetch', mockFetch);

      await createOpenAIAdapter({ apiKey: 'sk-test' }).complete({
        prompt: 'hi',
        system: 'sys',
        cache: { system: true, key: 'tenant-1:summary', ttl: '30m' },
      });

      expect(mockFetch.mock.calls[0]?.[0]).toBe('https://api.openai.com/v1/chat/completions');
      const body = sentBody(mockFetch);
      expect(body.prompt_cache_key).toBe('tenant-1:summary');
      expect(body.prompt_cache_options).toEqual({ ttl: '30m' });
      expect(body).not.toHaveProperty('prompt_cache_retention');
      expect(JSON.stringify(body)).not.toContain('cache_control');

      vi.unstubAllGlobals();
    });

    it('sends the key and ttl on a Chat Completions stream', async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        new Response('data: [DONE]\n\n', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      );
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test' });
      for await (const _event of adapter.stream({
        prompt: 'hi',
        cache: { key: 'tenant-1:chat', ttl: '30m' },
      })) {
        // drain
      }

      const body = sentBody(mockFetch);
      expect(body.prompt_cache_key).toBe('tenant-1:chat');
      expect(body.prompt_cache_options).toEqual({ ttl: '30m' });

      vi.unstubAllGlobals();
    });

    it('sends prompt_cache_key and a 12h ttl on the Responses API', async () => {
      const mockFetch = vi.fn().mockResolvedValue(responsesAnswer());
      vi.stubGlobal('fetch', mockFetch);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      await createOpenAIAdapter({ apiKey: 'sk-test', model: 'gpt-6-luna' }).complete({
        prompt: 'hi',
        system: 'sys',
        tools: [{ name: 'a', description: 'd', parameters: { type: 'object' } }],
        cache: { system: true, tools: true, key: 'tenant-1:agent', ttl: '12h' },
      });

      expect(mockFetch.mock.calls[0]?.[0]).toBe('https://api.openai.com/v1/responses');
      const body = sentBody(mockFetch);
      expect(body.prompt_cache_key).toBe('tenant-1:agent');
      expect(body.prompt_cache_options).toEqual({ ttl: '12h' });
      expect(JSON.stringify(body)).not.toContain('cache_control');
      expect(warn).not.toHaveBeenCalled();

      warn.mockRestore();
      vi.unstubAllGlobals();
    });

    it('does not send a 12h ttl through Chat Completions and warns once per adapter', async () => {
      const mockFetch = vi
        .fn()
        .mockResolvedValueOnce(chatAnswer())
        .mockResolvedValueOnce(chatAnswer())
        .mockResolvedValueOnce(
          new Response('data: [DONE]\n\n', {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          }),
        );
      vi.stubGlobal('fetch', mockFetch);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const adapter = createOpenAIAdapter({ apiKey: 'sk-test' });
      const cache = { system: true, key: 'tenant-1:summary', ttl: '12h' } as const;

      await adapter.complete({ prompt: 'hi', system: 'sys', cache });
      await adapter.complete({ prompt: 'again', system: 'sys', cache });
      for await (const _event of adapter.stream({ prompt: 'hi', cache })) {
        // drain
      }

      for (const call of mockFetch.mock.calls) {
        expect(String(call[0])).toBe('https://api.openai.com/v1/chat/completions');
        const body = JSON.parse(String(call[1].body)) as Record<string, unknown>;
        // The key still goes; the Responses-only ttl does not, so OpenAI's 30m default applies.
        expect(body.prompt_cache_key).toBe('tenant-1:summary');
        expect(body).not.toHaveProperty('prompt_cache_options');
      }
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain("ttl '12h' is a Responses API value");

      // A second adapter warns again: the warning is per adapter instance.
      mockFetch.mockResolvedValueOnce(chatAnswer());
      await createOpenAIAdapter({ apiKey: 'sk-test' }).complete({ prompt: 'hi', cache });
      expect(warn).toHaveBeenCalledTimes(2);

      warn.mockRestore();
      vi.unstubAllGlobals();
    });

    it('omits both fields when the option has no key or ttl', async () => {
      const mockFetch = vi
        .fn()
        .mockResolvedValueOnce(chatAnswer())
        .mockResolvedValueOnce(chatAnswer())
        .mockResolvedValueOnce(chatAnswer())
        .mockResolvedValueOnce(responsesAnswer());
      vi.stubGlobal('fetch', mockFetch);
      const adapter = createOpenAIAdapter({ apiKey: 'sk-test' });

      await adapter.complete({ prompt: 'hi' });
      await adapter.complete({ prompt: 'hi', cache: { system: true } });
      await adapter.complete({ prompt: 'hi', cache: { key: '' } });
      await createOpenAIAdapter({ apiKey: 'sk-test', model: 'gpt-6-luna' }).complete({
        prompt: 'hi',
        tools: [{ name: 'a', description: 'd', parameters: { type: 'object' } }],
        cache: true,
      });

      expect(mockFetch.mock.calls[3]?.[0]).toBe('https://api.openai.com/v1/responses');
      for (const call of mockFetch.mock.calls) {
        const body = JSON.parse(String(call[1].body)) as Record<string, unknown>;
        expect(body).not.toHaveProperty('prompt_cache_key');
        expect(body).not.toHaveProperty('prompt_cache_options');
      }

      vi.unstubAllGlobals();
    });

    it('leaves Anthropic requests unchanged by key and ttl', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          content: [{ type: 'text', text: 'ok' }],
          model: 'claude-sonnet-4-20250514',
          usage: { input_tokens: 10, output_tokens: 5 },
          stop_reason: 'end_turn',
        }),
      });
      vi.stubGlobal('fetch', mockFetch);
      const adapter = createAnthropicAdapter({ apiKey: 'ant-test' });

      await adapter.complete({ prompt: 'hi', system: 'sys', cache: { system: true } });
      await adapter.complete({
        prompt: 'hi',
        system: 'sys',
        cache: { system: true, key: 'tenant-1:summary', ttl: '12h' },
      });
      await adapter.complete({ prompt: 'hi', system: 'sys', cache: { key: 'tenant-1:summary' } });

      const [marked, markedWithKey, keyOnly] = mockFetch.mock.calls.map(
        (call) => JSON.parse(String(call[1].body)) as Record<string, unknown>,
      );
      expect(markedWithKey).toEqual(marked);
      expect(JSON.stringify(markedWithKey)).not.toContain('prompt_cache');
      // A key alone enables no section, so no cache_control marks are placed.
      expect(keyOnly?.system).toBe('sys');

      vi.unstubAllGlobals();
    });
  });

  describe('external AbortSignal propagation', () => {
    it('fetch is called with a signal that fires when the caller aborts', async () => {
      let capturedSignal: AbortSignal | undefined;
      const mockFetch = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
        capturedSignal = init.signal as AbortSignal;
        // Never resolves unless aborted — simulates an in-flight long request.
        return await new Promise((_resolve, reject) => {
          capturedSignal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test' });
      const ac = new AbortController();

      const p = adapter.complete({ prompt: 'long', signal: ac.signal });
      // Give the mock a tick to be called.
      await new Promise((r) => setTimeout(r, 10));
      ac.abort();

      await expect(p).rejects.toThrow(/abort/i);
      expect(capturedSignal).toBeInstanceOf(AbortSignal);

      vi.unstubAllGlobals();
    });

    it('completing normally before abort does not surface as aborted', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
          model: 'gpt-4o',
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test' });
      const ac = new AbortController(); // never aborted

      const result = await adapter.complete({ prompt: 'fast', signal: ac.signal });
      expect(result.content).toBe('ok');

      vi.unstubAllGlobals();
    });

    it('uses a 600 second default request timeout for OpenAI-compatible calls', async () => {
      const originalTimeout = AbortSignal.timeout;
      let capturedTimeoutMs: number | undefined;
      const timeoutSpy = vi
        .spyOn(AbortSignal, 'timeout')
        .mockImplementation((timeoutMs: number) => {
          capturedTimeoutMs = timeoutMs;
          return originalTimeout.call(AbortSignal, timeoutMs);
        });
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
          model: 'gpt-4o',
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test' });
      await adapter.complete({ prompt: 'fast' });

      expect(capturedTimeoutMs).toBe(120_000);

      timeoutSpy.mockRestore();
      vi.unstubAllGlobals();
    });
  });

  describe('createProviderAdapter', () => {
    it('creates an OpenAI adapter for "openai"', () => {
      const adapter = createProviderAdapter('openai', { provider: 'openai', apiKey: 'sk-test' });
      expect(adapter.name).toBe('openai');
    });

    it('creates an Anthropic adapter for "anthropic"', () => {
      const adapter = createProviderAdapter('anthropic', {
        provider: 'anthropic',
        apiKey: 'ant-test',
      });
      expect(adapter.name).toBe('anthropic');
    });

    it('throws for unsupported provider names', () => {
      expect(() =>
        createProviderAdapter('ollama', {
          provider: 'ollama',
          apiKey: '',
          baseUrl: 'http://localhost:11434/v1',
        }),
      ).toThrow(/Unsupported AI provider "ollama"/);
    });
  });

  describe('joinAndFilterModels', () => {
    it('joins entries against the pricing catalog (kind + prices for known, unknown otherwise)', () => {
      const result = joinAndFilterModels({
        provider: 'openai',
        entries: [{ id: 'gpt-4o' }, { id: 'text-embedding-3-small' }, { id: 'llama3:8b' }],
        filter: undefined,
        isOfficial: true,
      });
      expect(result).toHaveLength(3);
      const gpt = result.find((m) => m.id === 'gpt-4o');
      expect(gpt?.kind).toBe('text');
      expect(gpt?.inputPerMTok).toBe(2.5);
      const emb = result.find((m) => m.id === 'text-embedding-3-small');
      expect(emb?.kind).toBe('embedding');
      const llama = result.find((m) => m.id === 'llama3:8b');
      expect(llama?.kind).toBe('unknown');
      expect(llama?.inputPerMTok).toBeNull();
      expect(llama?.outputPerMTok).toBeNull();
    });

    it('passes through every entry when no filter is supplied', () => {
      const r = joinAndFilterModels({
        provider: 'openai',
        entries: [{ id: 'gpt-4o' }, { id: 'text-embedding-3-small' }, { id: 'mystery' }],
        filter: undefined,
        isOfficial: false,
      });
      expect(r.map((m) => m.id)).toEqual(['gpt-4o', 'text-embedding-3-small', 'mystery']);
    });

    it('single-kind filter against the official endpoint excludes unknowns', () => {
      const r = joinAndFilterModels({
        provider: 'openai',
        entries: [{ id: 'gpt-4o' }, { id: 'text-embedding-3-small' }, { id: 'nomic-embed' }],
        filter: { kind: 'embedding' },
        isOfficial: true,
      });
      expect(r.map((m) => m.id)).toEqual(['text-embedding-3-small']);
    });

    it('single-kind filter against a custom endpoint includes unknowns alongside matches', () => {
      const r = joinAndFilterModels({
        provider: 'ollama',
        entries: [{ id: 'gpt-4o' }, { id: 'text-embedding-3-small' }, { id: 'nomic-embed' }],
        filter: { kind: 'embedding' },
        isOfficial: false,
      });
      expect(r.map((m) => m.id).sort()).toEqual(['nomic-embed', 'text-embedding-3-small']);
    });

    it('multi-kind filter accepts arrays', () => {
      const r = joinAndFilterModels({
        provider: 'openai',
        entries: [
          { id: 'gpt-4o' },
          { id: 'text-embedding-3-small' },
          { id: 'omni-moderation-latest' },
        ],
        filter: { kind: ['text', 'embedding'] },
        isOfficial: true,
      });
      expect(r.map((m) => m.id).sort()).toEqual(['gpt-4o', 'text-embedding-3-small']);
    });

    it('carries through optional displayName / createdAt / ownedBy fields', () => {
      const r = joinAndFilterModels({
        provider: 'anthropic',
        entries: [
          {
            id: 'claude-opus-4-7',
            displayName: 'Claude Opus 4.7',
            createdAt: '2026-01-15T00:00:00Z',
          },
        ],
        filter: undefined,
        isOfficial: true,
      });
      expect(r[0]?.displayName).toBe('Claude Opus 4.7');
      expect(r[0]?.createdAt).toBe('2026-01-15T00:00:00Z');
    });
  });

  describe('OpenAI listModels', () => {
    it('returns joined entries from /v1/models with kind + pricing', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          object: 'list',
          data: [
            { id: 'gpt-4o', object: 'model', created: 1715367049, owned_by: 'system' },
            {
              id: 'text-embedding-3-small',
              object: 'model',
              created: 1700000000,
              owned_by: 'openai',
            },
          ],
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test' });
      const models = await callListModels(adapter);

      const call = mockFetch.mock.calls[0];
      expect(call?.[0]).toBe('https://api.openai.com/v1/models');
      expect(call?.[1].headers.Authorization).toBe('Bearer sk-test');

      expect(models).toHaveLength(2);
      expect(models[0]).toMatchObject({
        id: 'gpt-4o',
        provider: 'openai',
        kind: 'text',
        inputPerMTok: 2.5,
        outputPerMTok: 10,
        ownedBy: 'system',
      });
      expect(models[0]?.createdAt).toBe(new Date(1715367049 * 1000).toISOString());

      vi.unstubAllGlobals();
    });

    it('filters by kind against the official endpoint (unknowns excluded)', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          data: [
            { id: 'gpt-4o' },
            { id: 'text-embedding-3-small' },
            { id: 'fine-tune-ft-custom-12345' },
          ],
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test' });
      const models = await callListModels(adapter, { kind: 'embedding' });
      expect(models.map((m) => m.id)).toEqual(['text-embedding-3-small']);

      vi.unstubAllGlobals();
    });

    it('filters by kind against a custom endpoint and includes unknowns', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          data: [{ id: 'gpt-4o' }, { id: 'nomic-embed-text' }, { id: 'llama3:8b' }],
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({
        apiKey: 'ollama',
        baseUrl: 'http://localhost:11434/v1',
      });
      const models = await callListModels(adapter, { kind: 'embedding' });
      // text-known stays out, but both unknowns (nomic-embed-text, llama3:8b) come through.
      expect(models.map((m) => m.id).sort()).toEqual(['llama3:8b', 'nomic-embed-text']);

      vi.unstubAllGlobals();
    });

    it('returns empty list and warns on 404 (endpoint not implemented)', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 404,
        statusText: 'Not Found',
      });
      vi.stubGlobal('fetch', mockFetch);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const adapter = createOpenAIAdapter({
        apiKey: 'azure-key',
        baseUrl: 'https://example.openai.azure.com/openai/v1',
      });
      const models = await callListModels(adapter);
      expect(models).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toMatch(/returned 404/);

      warn.mockRestore();
      vi.unstubAllGlobals();
    });

    it('returns empty list and warns on network error', async () => {
      const mockFetch = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'));
      vi.stubGlobal('fetch', mockFetch);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test' });
      const models = await callListModels(adapter);
      expect(models).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toMatch(/ECONNREFUSED/);

      warn.mockRestore();
      vi.unstubAllGlobals();
    });

    it('returns empty list when response shape is unexpected', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ message: 'hello' }),
      });
      vi.stubGlobal('fetch', mockFetch);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test' });
      const models = await callListModels(adapter);
      expect(models).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);

      warn.mockRestore();
      vi.unstubAllGlobals();
    });
  });

  describe('Anthropic listModels', () => {
    it('returns joined entries from /v1/models with displayName + createdAt', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          data: [
            {
              id: 'claude-opus-4-7',
              type: 'model',
              display_name: 'Claude Opus 4.7',
              created_at: '2026-01-15T00:00:00Z',
            },
            {
              id: 'claude-sonnet-4-6',
              type: 'model',
              display_name: 'Claude Sonnet 4.6',
              created_at: '2025-09-01T00:00:00Z',
            },
          ],
          has_more: false,
          last_id: 'claude-sonnet-4-6',
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createAnthropicAdapter({ apiKey: 'ant-test' });
      const models = await callListModels(adapter);

      const call = mockFetch.mock.calls[0];
      expect(String(call?.[0])).toContain('https://api.anthropic.com/v1/models');
      expect(call?.[1].headers['x-api-key']).toBe('ant-test');
      expect(call?.[1].headers['anthropic-version']).toBe('2023-06-01');

      expect(models).toHaveLength(2);
      expect(models[0]).toMatchObject({
        id: 'claude-opus-4-7',
        provider: 'anthropic',
        kind: 'text',
        inputPerMTok: 5,
        outputPerMTok: 25,
        displayName: 'Claude Opus 4.7',
        createdAt: '2026-01-15T00:00:00Z',
      });

      vi.unstubAllGlobals();
    });

    it('paginates via has_more / last_id', async () => {
      const mockFetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            data: [{ id: 'claude-opus-4-7', display_name: 'Claude Opus 4.7' }],
            has_more: true,
            last_id: 'claude-opus-4-7',
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            data: [{ id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6' }],
            has_more: false,
            last_id: 'claude-sonnet-4-6',
          }),
        });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createAnthropicAdapter({ apiKey: 'ant-test' });
      const models = await callListModels(adapter);

      expect(mockFetch).toHaveBeenCalledTimes(2);
      const page2Url = String(mockFetch.mock.calls[1]?.[0]);
      expect(page2Url).toContain('after_id=claude-opus-4-7');
      expect(models.map((m) => m.id)).toEqual(['claude-opus-4-7', 'claude-sonnet-4-6']);

      vi.unstubAllGlobals();
    });

    it('returns empty list and warns on 401', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
      });
      vi.stubGlobal('fetch', mockFetch);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const adapter = createAnthropicAdapter({ apiKey: 'bad-key' });
      const models = await callListModels(adapter);
      expect(models).toEqual([]);
      expect(warn).toHaveBeenCalled();

      warn.mockRestore();
      vi.unstubAllGlobals();
    });

    it('filters by kind (Anthropic models are all text)', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          data: [
            { id: 'claude-opus-4-7', display_name: 'Claude Opus 4.7' },
            { id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6' },
          ],
          has_more: false,
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createAnthropicAdapter({ apiKey: 'ant-test' });

      const embeddings = await callListModels(adapter, { kind: 'embedding' });
      expect(embeddings).toEqual([]);

      const texts = await callListModels(adapter, { kind: 'text' });
      expect(texts.map((m) => m.id)).toEqual(['claude-opus-4-7', 'claude-sonnet-4-6']);

      vi.unstubAllGlobals();
    });
  });

  describe('retry abort handling', () => {
    it('aborts promptly during retry backoff when request.signal aborts', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 429,
        statusText: 'Too Many Requests',
        headers: {
          get: (name: string) => (name.toLowerCase() === 'retry-after' ? '30' : null),
        },
        text: async () => 'rate limited',
      });
      vi.stubGlobal('fetch', mockFetch);

      const adapter = createOpenAIAdapter({ apiKey: 'sk-test-retry-abort-1' });
      const controller = new AbortController();
      const start = Date.now();
      const promise = adapter.complete({
        prompt: 'Say hello',
        signal: controller.signal,
      });

      setTimeout(() => controller.abort(), 20);
      await expect(promise).rejects.toThrow(/abort|cancel/i);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(Date.now() - start).toBeLessThan(2000);

      vi.unstubAllGlobals();
    });

    it('keeps the retry backoff timer referenced so standalone scripts complete retries', async () => {
      const unrefSpy = vi.fn();
      const origSetTimeout = globalThis.setTimeout;
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
        fn: (...args: unknown[]) => void,
        delay?: number,
        ...args: unknown[]
      ) => {
        const handle = origSetTimeout(fn, delay, ...args);
        vi.spyOn(handle, 'unref').mockImplementation(() => {
          unrefSpy();
          return handle;
        });
        return handle;
      }) as typeof setTimeout);

      const mockFetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          status: 429,
          statusText: 'Too Many Requests',
          headers: {
            get: (name: string) => (name.toLowerCase() === 'retry-after' ? '0' : null),
          },
          text: async () => 'rate limited',
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{ message: { content: 'recovered' }, finish_reason: 'stop' }],
            model: 'gpt-4o',
            usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
          }),
        });
      vi.stubGlobal('fetch', mockFetch);

      try {
        const adapter = createOpenAIAdapter({ apiKey: 'sk-test-retry-timer-2' });
        const result = await adapter.complete({ prompt: 'Say hello' });
        expect(result.content).toBe('recovered');
        expect(mockFetch).toHaveBeenCalledTimes(2);
        expect(unrefSpy).not.toHaveBeenCalled();
      } finally {
        setTimeoutSpy.mockRestore();
        vi.unstubAllGlobals();
      }
    });
  });

  describe('SSE streaming edge & bad-condition handling', () => {
    it('reassembles a 4MB fragmented SSE line split into 1400-byte chunks without loss', async () => {
      const payloadText = 'x'.repeat(4 * 1024 * 1024);
      const fullBytes = new TextEncoder().encode(
        `data: ${JSON.stringify({ choices: [{ delta: { content: payloadText }, finish_reason: null }] })}\n\ndata: [DONE]\n\n`,
      );
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let offset = 0; offset < fullBytes.length; offset += 1400) {
            controller.enqueue(
              fullBytes.subarray(offset, Math.min(offset + 1400, fullBytes.length)),
            );
          }
          controller.close();
        },
      });
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { status: 200 })));

      try {
        const adapter = createOpenAIAdapter({ apiKey: 'sk-test' });
        let received = '';
        let sawDone = false;
        for await (const evt of adapter.stream({ prompt: 'big' })) {
          if (evt.type === 'content_delta' && evt.delta) received += evt.delta;
          if (evt.type === 'done') sawDone = true;
        }
        expect(received.length).toBe(payloadText.length);
        expect(received).toBe(payloadText);
        expect(sawDone).toBe(true);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('decodes multi-byte UTF-8 emojis and CJK split byte-by-byte across chunk boundaries', async () => {
      const message = 'Hello 🚀😀🎉 日本語テスト café';
      const fullBytes = new TextEncoder().encode(
        `event: content_block_delta\ndata: ${JSON.stringify({ delta: { type: 'text_delta', text: message } })}\n\n`,
      );
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          // Push 1 byte per chunk to force every multi-byte UTF-8 sequence to split across chunks
          for (let i = 0; i < fullBytes.length; i++) {
            controller.enqueue(fullBytes.subarray(i, i + 1));
          }
          controller.close();
        },
      });
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { status: 200 })));

      try {
        const adapter = createAnthropicAdapter({ apiKey: 'ant-test' });
        let received = '';
        for await (const evt of adapter.stream({ prompt: 'utf8' })) {
          if (evt.type === 'content_delta' && evt.delta) received += evt.delta;
        }
        expect(received).toBe(message);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('handles dropped EOF mid-line and aborted streams mid-line cleanly without hanging', async () => {
      // Case 1: EOF mid-line after one valid event
      const truncatedBytes = new TextEncoder().encode(
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'first' } }] })}\n\ndata: {"choices":[{"delta":{"content":"partial`,
      );
      const eofBody = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(truncatedBytes);
          controller.close();
        },
      });
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(eofBody, { status: 200 })));

      try {
        const adapter = createOpenAIAdapter({ apiKey: 'sk-test' });
        const deltas: string[] = [];
        for await (const evt of adapter.stream({ prompt: 'eof' })) {
          if (evt.type === 'content_delta' && evt.delta) deltas.push(evt.delta);
        }
        expect(deltas).toEqual(['first']);
      } finally {
        vi.unstubAllGlobals();
      }

      // Case 2: Stream errors mid-line (simulating dropped/aborted connection)
      const errBody = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(
            new TextEncoder().encode('data: {"choices":[{"delta":{"content":"incomp'),
          );
          controller.error(new Error('connection reset mid-line'));
        },
      });
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(errBody, { status: 200 })));

      try {
        const adapter = createOpenAIAdapter({ apiKey: 'sk-test' });
        const consume = async () => {
          for await (const _evt of adapter.stream({ prompt: 'abort' })) {
            // noop
          }
        };
        await expect(consume()).rejects.toThrow('connection reset mid-line');
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });
});

describe('model reasoning metadata', () => {
  it('distinguishes supported, unsupported, unknown, and custom endpoints', () => {
    const entries = [{ id: 'gpt-5.6-sol' }, { id: 'gpt-4o' }, { id: 'future-model' }];
    const official = joinAndFilterModels({
      provider: 'openai',
      entries,
      filter: undefined,
      isOfficial: true,
    });
    expect(official[0]?.reasoningEfforts).toEqual([
      'none',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    expect(official[1]?.reasoningEfforts).toEqual([]);
    expect(official[2]?.reasoningEfforts).toBeNull();
    const custom = joinAndFilterModels({
      provider: 'openai',
      entries,
      filter: undefined,
      isOfficial: false,
    });
    expect(custom.every((model) => model.reasoningEfforts === null)).toBe(true);
  });

  it('knows the GPT-6 family, which differs on `none`', () => {
    const official = joinAndFilterModels({
      provider: 'openai',
      entries: [
        { id: 'gpt-6-sol' },
        { id: 'gpt-6-luna' },
        { id: 'gpt-6-astra' },
        { id: 'gpt-6.1-sol' },
        { id: 'gpt-6.1-terra' },
      ],
      filter: undefined,
      isOfficial: true,
    });
    const all = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
    expect(official.map((model) => model.reasoningEfforts)).toEqual([
      all,
      all,
      all.slice(1),
      all.slice(1),
      all,
    ]);
  });

  it('lists GPT-6.2 Astra and Sol (and dated snapshots) without `none`', () => {
    const official = joinAndFilterModels({
      provider: 'openai',
      entries: [{ id: 'gpt-6.2-astra' }, { id: 'gpt-6.2-sol' }, { id: 'gpt-6.2-sol-2026-11-18' }],
      filter: undefined,
      isOfficial: true,
    });
    const withoutNone = ['low', 'medium', 'high', 'xhigh', 'max'];
    expect(official.map((model) => model.reasoningEfforts)).toEqual([
      withoutNone,
      withoutNone,
      withoutNone,
    ]);
  });

  it('does not offer `none` to GPT-6 models where it is undocumented', () => {
    const official = joinAndFilterModels({
      provider: 'openai',
      entries: [{ id: 'gpt-6-cyber' }, { id: 'gpt-6-rosalind' }, { id: 'gpt-6.9-future' }],
      filter: undefined,
      isOfficial: true,
    });
    const withoutNone = ['low', 'medium', 'high', 'xhigh', 'max'];
    expect(official.map((model) => model.reasoningEfforts)).toEqual([
      withoutNone,
      withoutNone,
      withoutNone,
    ]);
  });

  it('gives every priced GPT-6 model the full effort scale', () => {
    // Guard: adding a GPT-6 model to the pricing catalog must never leave it without
    // reasoning efforts. This walks the catalog instead of naming models by hand.
    const gpt6 = allKnownModels()
      .map(([id]) => id)
      .filter((id) => /^gpt-6(?:$|[-.])/.test(id));
    expect(gpt6.length).toBeGreaterThan(0);
    const official = joinAndFilterModels({
      provider: 'openai',
      entries: gpt6.map((id) => ({ id })),
      filter: undefined,
      isOfficial: true,
    });
    for (const model of official) {
      expect(model.reasoningEfforts, model.id).not.toBeNull();
      expect(model.reasoningEfforts?.slice(-5), model.id).toEqual([
        'low',
        'medium',
        'high',
        'xhigh',
        'max',
      ]);
    }
  });
});
