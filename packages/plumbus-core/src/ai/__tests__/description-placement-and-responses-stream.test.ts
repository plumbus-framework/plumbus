import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { definePrompt } from '../../define/definePrompt.js';
import { createAIService, singleProviderConfig } from '../ai-service.js';
import { PromptRegistry } from '../prompt-registry.js';
import {
  type AIProviderAdapter,
  type AITool,
  createAnthropicAdapter,
  createOpenAIAdapter,
  ProviderAPIError,
  type ProviderRequest,
  type ProviderStreamEvent,
} from '../provider.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

function responsesSse(events: Array<{ event?: string; data: unknown }>): Response {
  const payload = events
    .map((e) => `${e.event ? `event: ${e.event}\n` : ''}data: ${JSON.stringify(e.data)}\n\n`)
    .join('');
  return new Response(payload, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

describe('PromptDefinition.descriptionPlacement', () => {
  it('validates descriptionPlacement in definePrompt', () => {
    const prompt = definePrompt({
      name: 'cachedPrompt',
      system: 'Stable policy rules.',
      description: 'Dynamic context: {{context}}',
      descriptionPlacement: 'user',
      input: z.object({ context: z.string() }),
      output: z.object({ answer: z.string() }),
    });
    expect(prompt.descriptionPlacement).toBe('user');

    expect(() =>
      definePrompt({
        name: 'badPlacement',
        descriptionPlacement: 'assistant' as unknown as 'user',
        input: z.object({}),
        output: z.object({ answer: z.string() }),
      }),
    ).toThrow(/descriptionPlacement/);
  });

  it('keeps system strictly static and prepends description as a user message on multi-turn generate and streamGenerate', async () => {
    const seenComplete: ProviderRequest[] = [];
    const seenStream: ProviderRequest[] = [];
    const adapter: AIProviderAdapter = {
      name: 'mock',
      capabilities: {
        tools: false,
        streamingTools: false,
        parallelToolCalls: false,
        parallelToolCallControl: false,
        namedToolChoice: false,
        imageInput: true,
      },
      async complete(request) {
        seenComplete.push(request);
        return {
          content: JSON.stringify({ answer: 'ok', ok: true }),
          model: 'mock-1',
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          finishReason: 'stop',
        };
      },
      async *stream(request): AsyncIterable<ProviderStreamEvent> {
        seenStream.push(request);
        yield { type: 'content_delta', delta: '{"answer":"ok","ok":true}' };
        yield {
          type: 'done',
          finishReason: 'stop',
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
      async embed() {
        return { embeddings: [], model: 'mock-e', usage: { totalTokens: 0 } };
      },
    };

    const registry = new PromptRegistry();
    registry.register(
      definePrompt({
        name: 'userPlaced',
        system: 'STATIC_SYSTEM_PREFIX',
        description: 'DYNAMIC_TURN_BLOCK {{turnData}}',
        descriptionPlacement: 'user',
        input: z.object({ turnData: z.string() }),
        output: z.object({ answer: z.string(), ok: z.boolean() }),
      }),
    );
    registry.register(
      definePrompt({
        name: 'defaultPlaced',
        system: 'STATIC_SYSTEM_PREFIX',
        description: 'DYNAMIC_TURN_BLOCK {{turnData}}',
        input: z.object({ turnData: z.string() }),
        output: z.object({ answer: z.string(), ok: z.boolean() }),
      }),
    );

    const ai = createAIService({ ...singleProviderConfig(adapter), promptRegistry: registry });

    // 1. generateWithUsage with descriptionPlacement: 'user' merges into the leading user turn
    //    (preserving alternating user/assistant roles across OpenAI, Anthropic, and Bedrock Converse).
    await ai.generateWithUsage({
      prompt: 'userPlaced',
      input: { turnData: 'req-1' },
      messages: [{ role: 'user', content: 'Follow up question' }],
    });
    expect(seenComplete[0]?.system).toBe('STATIC_SYSTEM_PREFIX');
    expect(seenComplete[0]?.prompt).not.toContain('DYNAMIC_TURN_BLOCK');
    expect(seenComplete[0]?.messages).toEqual([
      { role: 'user', content: 'DYNAMIC_TURN_BLOCK req-1\n\nFollow up question' },
    ]);

    // 1b. Preserves ContentPart[] (images + text) when the leading user turn is multimodal.
    // Minimal 1x1 PNG header so Plumbus image-dimension inspection passes.
    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
      0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90,
      0x77, 0x53, 0xde,
    ]);
    await ai.generateWithUsage({
      prompt: 'userPlaced',
      input: { turnData: 'req-img' },
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', mediaType: 'image/png', data: pngBytes },
            { type: 'text', text: 'Describe this' },
          ],
        },
      ],
    });
    expect(seenComplete[1]?.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'DYNAMIC_TURN_BLOCK req-img' },
          { type: 'image', mediaType: 'image/png', data: pngBytes },
          { type: 'text', text: 'Describe this' },
        ],
      },
    ]);

    // 1c. Prepends a user message when the first message is not a user turn.
    await ai.generateWithUsage({
      prompt: 'userPlaced',
      input: { turnData: 'req-asst' },
      messages: [
        { role: 'assistant', content: 'Prior greeting' },
        { role: 'user', content: 'Next turn' },
      ],
    });
    expect(seenComplete[2]?.messages).toEqual([
      { role: 'user', content: 'DYNAMIC_TURN_BLOCK req-asst' },
      { role: 'assistant', content: 'Prior greeting' },
      { role: 'user', content: 'Next turn' },
    ]);

    // 2. streamGenerate with descriptionPlacement: 'user'
    for await (const _event of ai.streamGenerate({
      prompt: 'userPlaced',
      input: { turnData: 'req-2' },
      messages: [{ role: 'user', content: 'Stream follow up' }],
    })) {
      // drain
    }
    expect(seenStream[0]?.system).toBe('STATIC_SYSTEM_PREFIX');
    expect(seenStream[0]?.messages).toEqual([
      { role: 'user', content: 'DYNAMIC_TURN_BLOCK req-2\n\nStream follow up' },
    ]);

    // 3. Default placement still merges description into system for backwards compatibility.
    await ai.generateWithUsage({
      prompt: 'defaultPlaced',
      input: { turnData: 'req-3' },
      messages: [{ role: 'user', content: 'Legacy follow up' }],
    });
    expect(seenComplete[3]?.system).toContain('STATIC_SYSTEM_PREFIX');
    expect(seenComplete[3]?.system).toContain('DYNAMIC_TURN_BLOCK req-3');
    expect(seenComplete[3]?.messages).toEqual([{ role: 'user', content: 'Legacy follow up' }]);
  });

  it('preserves static system prompt separately from consecutive user messages on Anthropic adapter', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        content: [{ type: 'text', text: 'hello' }],
        model: 'claude-sonnet-4-20250514',
        stop_reason: 'end_turn',
        usage: { input_tokens: 20, output_tokens: 4 },
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = createAnthropicAdapter({ apiKey: 'sk-ant-test' });
    await adapter.complete({
      system: 'STATIC_SYSTEM',
      prompt: '',
      messages: [
        { role: 'user', content: 'DYNAMIC_CONTEXT' },
        { role: 'user', content: 'User turn' },
      ],
    });

    const call = fetchMock.mock.calls[0];
    const body = JSON.parse(String(call?.[1]?.body)) as {
      system: string;
      messages: Array<{ role: string; content: unknown }>;
    };
    expect(body.system).toBe('STATIC_SYSTEM');
    expect(body.messages).toEqual([
      { role: 'user', content: 'DYNAMIC_CONTEXT' },
      { role: 'user', content: 'User turn' },
    ]);
  });
});

describe('OpenAI Responses API streaming and api: "responses" opt-in', () => {
  it('routes non-tool calls to /v1/responses and sends 12h ttl when api: "responses"', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        status: 'completed',
        model: 'gpt-6-luna',
        output: [
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] },
        ],
        usage: {
          input_tokens: 1000,
          output_tokens: 20,
          total_tokens: 1020,
          input_tokens_details: { cached_tokens: 800 },
          output_tokens_details: { reasoning_tokens: 5 },
        },
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      const adapter = createOpenAIAdapter({
        apiKey: 'sk-test',
        model: 'gpt-6-luna',
        api: 'responses',
      });
      expect(adapter.capabilities?.streamingTools).toBe(true);

      const result = await adapter.complete({
        system: 'Rules',
        prompt: 'Question',
        cache: { key: 'tenant-1:shared', ttl: '12h' },
      });

      const [url, init] = fetchMock.mock.calls[0] as [string, { body: string }];
      expect(url).toBe('https://api.openai.com/v1/responses');
      const body = JSON.parse(init.body) as Record<string, unknown>;
      expect(body.prompt_cache_key).toBe('tenant-1:shared');
      expect(body.prompt_cache_options).toEqual({ ttl: '12h' });
      expect(result.usage).toEqual({
        inputTokens: 1000,
        outputTokens: 20,
        totalTokens: 1020,
        cachedInputTokens: 800,
        reasoningTokens: 5,
      });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('streams text deltas and full usage from OpenAI Responses SSE', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      responsesSse([
        {
          event: 'response.output_text.delta',
          data: { type: 'response.output_text.delta', delta: 'Hello ' },
        },
        {
          event: 'response.output_text.delta',
          data: { type: 'response.output_text.delta', delta: 'world' },
        },
        {
          event: 'response.completed',
          data: {
            type: 'response.completed',
            response: {
              status: 'completed',
              model: 'gpt-6-luna',
              output: [
                {
                  type: 'message',
                  role: 'assistant',
                  content: [{ type: 'output_text', text: 'Hello world' }],
                },
              ],
              usage: {
                input_tokens: 500,
                output_tokens: 12,
                total_tokens: 512,
                input_tokens_details: { cached_tokens: 400, cache_write_tokens: 50 },
                output_tokens_details: { reasoning_tokens: 4 },
              },
            },
          },
        },
      ]),
    );
    vi.stubGlobal('fetch', fetchMock);

    const adapter = createOpenAIAdapter({
      apiKey: 'sk-test',
      model: 'gpt-6-luna',
      api: 'responses',
    });

    const events: ProviderStreamEvent[] = [];
    for await (const event of adapter.stream({ system: 'Sys', prompt: 'Hi' })) {
      events.push(event);
    }

    const [url, init] = fetchMock.mock.calls[0] as [string, { body: string }];
    expect(url).toBe('https://api.openai.com/v1/responses');
    expect(JSON.parse(init.body)).toMatchObject({ stream: true, model: 'gpt-6-luna' });

    const deltas = events.filter((e) => e.type === 'content_delta').map((e) => e.delta);
    expect(deltas).toEqual(['Hello ', 'world']);
    const done = events.find((e) => e.type === 'done');
    expect(done).toMatchObject({
      type: 'done',
      finishReason: 'stop',
      usage: {
        inputTokens: 500,
        outputTokens: 12,
        totalTokens: 512,
        cachedInputTokens: 400,
        cacheWriteTokens: 50,
        reasoningTokens: 4,
      },
    });
  });

  it('streams tool calls and providerState through streamGenerate on GPT-6 Responses', async () => {
    const toolOutput = [
      {
        type: 'function_call',
        call_id: 'call_1',
        name: 'lookup_item',
        arguments: '{"id":"item-42"}',
      },
    ];
    const fetchMock = vi.fn().mockResolvedValue(
      responsesSse([
        {
          event: 'response.completed',
          data: {
            type: 'response.completed',
            response: {
              status: 'completed',
              model: 'gpt-6-luna',
              output: toolOutput,
              usage: { input_tokens: 300, output_tokens: 25, total_tokens: 325 },
            },
          },
        },
      ]),
    );
    vi.stubGlobal('fetch', fetchMock);

    const adapter = createOpenAIAdapter({ apiKey: 'sk-test', model: 'gpt-6-luna' });
    const registry = new PromptRegistry();
    registry.register(
      definePrompt({
        name: 'toolStreamPrompt',
        system: 'Use tools when needed.',
        description: '{{q}}',
        input: z.object({ q: z.string() }),
        output: z.object({ answer: z.string(), ok: z.boolean() }),
      }),
    );

    const ai = createAIService({ ...singleProviderConfig(adapter), promptRegistry: registry });
    const tools: AITool[] = [
      {
        name: 'lookup_item',
        description: 'Look up an item by id',
        parameters: { type: 'object', properties: { id: { type: 'string' } } },
      },
    ];

    const collected = [];
    for await (const event of ai.streamGenerate({
      prompt: 'toolStreamPrompt',
      input: { q: 'Find item 42' },
      tools,
      toolChoice: 'auto',
      toolExecution: { parallelToolCalls: false },
    })) {
      collected.push(event);
    }

    const done = collected.find((e) => e.type === 'done');
    expect(done?.finishReason).toBe('tool_calls');
    expect(done?.toolCalls).toEqual([
      {
        id: 'call_1',
        name: 'lookup_item',
        argumentsStatus: 'parsed',
        arguments: { id: 'item-42' },
      },
    ]);
    expect(done?.providerState).toEqual({
      provider: 'openai-responses',
      content: toolOutput,
    });
  });

  it('handles response.incomplete and response.failed on Responses stream', async () => {
    const adapter = createOpenAIAdapter({
      apiKey: 'sk-test',
      model: 'gpt-6-luna',
      api: 'responses',
    });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        responsesSse([
          {
            event: 'response.incomplete',
            data: {
              type: 'response.incomplete',
              response: {
                status: 'incomplete',
                incomplete_details: { reason: 'max_output_tokens' },
                usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
              },
            },
          },
        ]),
      ),
    );
    const incEvents: ProviderStreamEvent[] = [];
    for await (const e of adapter.stream({ prompt: 'x' })) incEvents.push(e);
    expect(incEvents.find((e) => e.type === 'done')?.finishReason).toBe('length');

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        responsesSse([
          {
            event: 'response.failed',
            data: {
              type: 'response.failed',
              response: {
                status: 'failed',
                error: { code: 'rate_limit_exceeded', message: 'rate limit reached' },
              },
            },
          },
        ]),
      ),
    );
    const failEvents: ProviderStreamEvent[] = [];
    for await (const e of adapter.stream({ prompt: 'x' })) failEvents.push(e);
    const failEvent = failEvents.find((e) => e.type === 'error');
    expect(failEvent?.error).toContain('rate limit reached');
    expect(failEvent?.cause).toBeInstanceOf(ProviderAPIError);
    expect((failEvent?.cause as ProviderAPIError).statusCode).toBe(429);
    expect((failEvent?.cause as ProviderAPIError).retryable).toBe(true);

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        responsesSse([
          {
            event: 'error',
            data: {
              type: 'error',
              error: { code: 'server_error', message: 'upstream overloaded' },
            },
          },
        ]),
      ),
    );
    const errEvents: ProviderStreamEvent[] = [];
    for await (const e of adapter.stream({ prompt: 'x' })) errEvents.push(e);
    const errEvent = errEvents.find((e) => e.type === 'error');
    expect(errEvent?.error).toContain('upstream overloaded');
    expect(errEvent?.cause).toBeInstanceOf(ProviderAPIError);
    expect((errEvent?.cause as ProviderAPIError).statusCode).toBe(503);
    expect((errEvent?.cause as ProviderAPIError).retryable).toBe(true);

    // Malformed SSE payload emits an explicit error rather than silently dropping `done`.
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response('event: response.completed\ndata: {not-valid-json\n\n', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      ),
    );
    const malformedEvents: ProviderStreamEvent[] = [];
    for await (const e of adapter.stream({ prompt: 'x' })) malformedEvents.push(e);
    const malformed = malformedEvents.find((e) => e.type === 'error');
    expect(malformed?.error).toContain('Malformed OpenAI Responses SSE response.completed');
    expect(malformed?.cause).toBeInstanceOf(SyntaxError);
  });
});
