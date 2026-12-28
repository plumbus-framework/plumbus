import { Readable } from 'node:stream';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { describe, expect, it, vi } from 'vitest';
import { createBedrockAdapter } from '../bedrock-adapter.js';
import type { BedrockPricingStore } from '../pricing.js';

function mockPricing(inputPerMTok = 1.1, outputPerMTok = 5.5): BedrockPricingStore {
  return {
    warm: vi.fn().mockResolvedValue(undefined),
    getRate: vi.fn().mockReturnValue({ inputPerMTok, outputPerMTok, kind: 'text' as const }),
    listRates: vi.fn().mockReturnValue([
      {
        id: 'anthropic.claude-haiku-4-5',
        rate: { inputPerMTok, outputPerMTok, kind: 'text' as const },
      },
    ]),
    calculateCost: vi.fn().mockImplementation((_model, usage) => {
      return Number(
        (
          (usage.inputTokens * inputPerMTok + usage.outputTokens * outputPerMTok) /
          1_000_000
        ).toFixed(6),
      );
    }),
  };
}

describe('createBedrockAdapter', () => {
  it('complete maps Converse response and attaches cost', async () => {
    const send = vi.fn().mockResolvedValue({
      output: {
        message: {
          role: 'assistant',
          content: [{ text: 'hello' }],
        },
      },
      stopReason: 'end_turn',
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    });
    const pricing = mockPricing();
    const adapter = createBedrockAdapter({
      region: 'us-east-1',
      pricingStore: pricing,
      runtimeClient: { send } as never,
      warmPricingOnCreate: false,
    });

    const result = await adapter.complete({ prompt: 'hi', model: 'anthropic.claude-haiku-4-5' });
    expect(result.content).toBe('hello');
    expect(result.finishReason).toBe('stop');
    expect(result.usage.totalTokens).toBe(15);
    expect(result.cost).toBe(pricing.calculateCost('anthropic.claude-haiku-4-5', result.usage));
    expect(send).toHaveBeenCalled();
  });

  it('complete maps tool_use to tool_calls', async () => {
    const send = vi.fn().mockResolvedValue({
      output: {
        message: {
          role: 'assistant',
          content: [
            {
              toolUse: {
                toolUseId: 't1',
                name: 'lookup',
                input: { q: 'x' },
              },
            },
          ],
        },
      },
      stopReason: 'tool_use',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    });
    const adapter = createBedrockAdapter({
      region: 'us-east-1',
      pricingStore: mockPricing(),
      runtimeClient: { send } as never,
      warmPricingOnCreate: false,
    });

    const result = await adapter.complete({
      prompt: 'hi',
      tools: [{ name: 'lookup', description: 'd', parameters: { type: 'object' } }],
    });
    expect(result.finishReason).toBe('tool_calls');
    expect(result.toolCalls?.[0]?.name).toBe('lookup');
  });

  it('embed uses InvokeModel and sets cost', async () => {
    const body = new TextEncoder().encode(
      JSON.stringify({ embedding: [0.1, 0.2], inputTextTokenCount: 4 }),
    );
    const send = vi.fn().mockResolvedValue({ body });
    const pricing = mockPricing(0.02, 0);
    const adapter = createBedrockAdapter({
      region: 'us-east-1',
      pricingStore: pricing,
      runtimeClient: { send } as never,
      warmPricingOnCreate: false,
    });

    const result = await adapter.embed({ texts: ['a'] });
    expect(result.embeddings).toEqual([[0.1, 0.2]]);
    expect(result.usage.totalTokens).toBe(4);
    expect(result.cost).toBeDefined();
  });

  it('stream yields deltas and done with cost', async () => {
    async function* events() {
      yield { contentBlockDelta: { delta: { text: 'Hel' } } };
      yield { contentBlockDelta: { delta: { text: 'lo' } } };
      yield { metadata: { usage: { inputTokens: 2, outputTokens: 2, totalTokens: 4 } } };
      yield { messageStop: { stopReason: 'end_turn' } };
    }
    const send = vi.fn().mockResolvedValue({ stream: events() });
    const adapter = createBedrockAdapter({
      region: 'us-east-1',
      pricingStore: mockPricing(),
      runtimeClient: { send } as never,
      warmPricingOnCreate: false,
    });

    const collected: string[] = [];
    let doneCost: number | undefined;
    for await (const ev of adapter.stream({ prompt: 'x' })) {
      if (ev.type === 'content_delta' && ev.delta) collected.push(ev.delta);
      if (ev.type === 'done') doneCost = ev.cost;
    }
    expect(collected.join('')).toBe('Hello');
    expect(doneCost).toBeTypeOf('number');
  });

  it('listModels returns rates from pricing store', async () => {
    const adapter = createBedrockAdapter({
      region: 'us-east-1',
      pricingStore: mockPricing(),
      runtimeClient: { send: vi.fn() } as never,
      warmPricingOnCreate: false,
    });
    const models = await adapter.listModels?.({ kind: 'text' });
    expect(models?.[0]?.id).toBe('anthropic.claude-haiku-4-5');
    expect(models?.[0]?.inputPerMTok).toBe(1.1);
  });

  it('loads pricingFilePath even when warmPricingOnCreate is false', async () => {
    const { mkdir, writeFile, rm } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const dir = join(tmpdir(), `plumbus-bedrock-adapter-pricing-${Date.now()}`);
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'pricing.json');
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        models: {
          'amazon.nova-lite-v1': { inputPerMTok: 0.06, outputPerMTok: 0.24, kind: 'text' },
        },
      }),
    );
    try {
      const adapter = createBedrockAdapter({
        region: 'eu-north-1',
        pricingFilePath: file,
        runtimeClient: { send: vi.fn() } as never,
        warmPricingOnCreate: false,
      });
      const models = await adapter.listModels?.({ kind: 'text' });
      expect(models?.some((m) => m.id === 'amazon.nova-lite-v1')).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

/** Extract AWS SDK command `.input` from a mock send call. */
function commandInput(send: ReturnType<typeof vi.fn>, callIndex = 0): Record<string, unknown> {
  const cmd = send.mock.calls[callIndex]?.[0] as { input?: Record<string, unknown> } | undefined;
  return cmd?.input ?? {};
}

describe('createBedrockAdapter adversarial / edge cases', () => {
  it('1. toolChoice none omits toolConfig on complete (Bedrock has no true none)', async () => {
    const send = vi.fn().mockResolvedValue({
      output: { message: { role: 'assistant', content: [{ text: 'ok' }] } },
      stopReason: 'end_turn',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    });
    const adapter = createBedrockAdapter({
      region: 'us-east-1',
      pricingStore: mockPricing(),
      runtimeClient: { send } as never,
      warmPricingOnCreate: false,
    });

    await adapter.complete({
      prompt: 'hi',
      tools: [{ name: 'lookup', description: 'd', parameters: { type: 'object' } }],
      toolChoice: 'none',
    });

    expect(commandInput(send).toolConfig).toBeUndefined();
  });

  it('2. stream sends toolConfig when tools are present', async () => {
    async function* events() {
      yield { messageStop: { stopReason: 'end_turn' } };
    }
    const send = vi.fn().mockResolvedValue({ stream: events() });
    const adapter = createBedrockAdapter({
      region: 'us-east-1',
      pricingStore: mockPricing(),
      runtimeClient: { send } as never,
      warmPricingOnCreate: false,
    });

    for await (const _ of adapter.stream({
      prompt: 'hi',
      tools: [{ name: 'lookup', description: 'd', parameters: { type: 'object' } }],
    })) {
      // drain
    }

    const toolConfig = commandInput(send).toolConfig as { tools?: unknown[] } | undefined;
    expect(toolConfig?.tools?.length).toBe(1);
  });

  it('3. stream omits toolConfig when toolChoice is none', async () => {
    async function* events() {
      yield { messageStop: { stopReason: 'end_turn' } };
    }
    const send = vi.fn().mockResolvedValue({ stream: events() });
    const adapter = createBedrockAdapter({
      region: 'us-east-1',
      pricingStore: mockPricing(),
      runtimeClient: { send } as never,
      warmPricingOnCreate: false,
    });

    for await (const _ of adapter.stream({
      prompt: 'hi',
      tools: [{ name: 'lookup', description: 'd', parameters: { type: 'object' } }],
      toolChoice: 'none',
    })) {
      // drain
    }

    expect(commandInput(send).toolConfig).toBeUndefined();
  });

  it('4. stream accumulates partial tool-use JSON across deltas', async () => {
    async function* events() {
      yield {
        contentBlockStart: {
          contentBlockIndex: 0,
          start: { toolUse: { toolUseId: 't1', name: 'lookup' } },
        },
      };
      yield {
        contentBlockDelta: {
          contentBlockIndex: 0,
          delta: { toolUse: { input: '{"q":' } },
        },
      };
      yield {
        contentBlockDelta: {
          contentBlockIndex: 0,
          delta: { toolUse: { input: '"x"}' } },
        },
      };
      yield { contentBlockStop: { contentBlockIndex: 0 } };
      yield { metadata: { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } } };
      yield { messageStop: { stopReason: 'tool_use' } };
    }
    const send = vi.fn().mockResolvedValue({ stream: events() });
    const adapter = createBedrockAdapter({
      region: 'us-east-1',
      pricingStore: mockPricing(),
      runtimeClient: { send } as never,
      warmPricingOnCreate: false,
    });

    let done:
      | { toolCalls?: Array<{ name: string; arguments?: Record<string, unknown> }> }
      | undefined;
    for await (const ev of adapter.stream({ prompt: 'x' })) {
      if (ev.type === 'done') done = ev;
    }
    expect(done?.toolCalls?.[0]?.name).toBe('lookup');
    expect(done?.toolCalls?.[0]?.arguments).toEqual({ q: 'x' });
  });

  it('5. multi-turn history maps assistant toolCalls + tool results for Converse', async () => {
    const send = vi.fn().mockResolvedValue({
      output: { message: { role: 'assistant', content: [{ text: 'done' }] } },
      stopReason: 'end_turn',
      usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 },
    });
    const adapter = createBedrockAdapter({
      region: 'us-east-1',
      pricingStore: mockPricing(),
      runtimeClient: { send } as never,
      warmPricingOnCreate: false,
    });

    await adapter.complete({
      prompt: '',
      messages: [
        { role: 'user', content: 'weather?' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: 'call_1',
              name: 'get_weather',
              argumentsStatus: 'parsed',
              arguments: { city: 'TLV' },
            },
          ],
        },
        { role: 'tool', content: '{"temp":22}', toolCallId: 'call_1' },
      ],
    });

    const messages = commandInput(send).messages as {
      role: string;
      content: Record<string, unknown>[];
    }[];
    expect(messages[1]?.role).toBe('assistant');
    expect(messages[1]?.content.some((c) => c.toolUse != null)).toBe(true);
    expect(messages[2]?.role).toBe('user');
    expect(messages[2]?.content.some((c) => c.toolResult != null)).toBe(true);
  });

  it('6. AccessDeniedException is remapped with Bedrock prefix', async () => {
    const err = new Error('not authorized to perform: bedrock:Converse');
    err.name = 'AccessDeniedException';
    const send = vi.fn().mockRejectedValue(err);
    const adapter = createBedrockAdapter({
      region: 'us-east-1',
      pricingStore: mockPricing(),
      runtimeClient: { send } as never,
      warmPricingOnCreate: false,
    });

    await expect(adapter.complete({ prompt: 'hi' })).rejects.toThrow(
      /Bedrock request failed \(AccessDeniedException\)/,
    );
  });

  it('7. empty assistant content still returns a structured response', async () => {
    const send = vi.fn().mockResolvedValue({
      output: { message: { role: 'assistant', content: [] } },
      stopReason: 'end_turn',
      usage: { inputTokens: 1, outputTokens: 0, totalTokens: 1 },
    });
    const adapter = createBedrockAdapter({
      region: 'us-east-1',
      pricingStore: mockPricing(),
      runtimeClient: { send } as never,
      warmPricingOnCreate: false,
    });

    const result = await adapter.complete({ prompt: 'hi' });
    expect(result.content).toBe('');
    expect(result.finishReason).toBe('stop');
    expect(result.cost).toBeTypeOf('number');
  });

  it('8. Converse cache token fields map onto usage for cost', async () => {
    const pricing = mockPricing(1, 1);
    pricing.calculateCost = vi.fn().mockReturnValue(0.001);
    const send = vi.fn().mockResolvedValue({
      output: { message: { role: 'assistant', content: [{ text: 'x' }] } },
      stopReason: 'end_turn',
      usage: {
        inputTokens: 100,
        outputTokens: 10,
        totalTokens: 110,
        cacheReadInputTokens: 40,
        cacheWriteInputTokens: 20,
      },
    });
    const adapter = createBedrockAdapter({
      region: 'us-east-1',
      pricingStore: pricing,
      runtimeClient: { send } as never,
      warmPricingOnCreate: false,
    });

    const result = await adapter.complete({ prompt: 'hi' });
    expect(result.usage.cachedInputTokens).toBe(40);
    expect(result.usage.cacheWriteTokens).toBe(20);
    expect(pricing.calculateCost).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        inputTokens: 100,
        cachedInputTokens: 40,
        cacheWriteTokens: 20,
      }),
    );
  });

  it('9. missing pricingFilePath fails inference loudly but degrades listModels', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const adapter = createBedrockAdapter({
        region: 'us-east-1',
        pricingFilePath: `/tmp/plumbus-bedrock-missing-${Date.now()}.json`,
        runtimeClient: { send: vi.fn() } as never,
        warmPricingOnCreate: false,
      });

      // A misconfigured mount must not be silent on the inference path.
      await expect(adapter.complete({ prompt: 'hi' })).rejects.toThrow();
      // …but listModels is contractually non-throwing: warn once, return [].
      await expect(adapter.listModels?.()).resolves.toEqual([]);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('10. named toolChoice forces a specific Bedrock tool', async () => {
    const send = vi.fn().mockResolvedValue({
      output: { message: { role: 'assistant', content: [{ text: 'ok' }] } },
      stopReason: 'end_turn',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    });
    const adapter = createBedrockAdapter({
      region: 'us-east-1',
      pricingStore: mockPricing(),
      runtimeClient: { send } as never,
      warmPricingOnCreate: false,
    });

    await adapter.complete({
      prompt: 'hi',
      tools: [
        { name: 'a', description: 'd', parameters: { type: 'object' } },
        { name: 'b', description: 'd', parameters: { type: 'object' } },
      ],
      toolChoice: { type: 'function', function: { name: 'b' } },
    });

    const toolConfig = commandInput(send).toolConfig as {
      toolChoice?: { tool?: { name?: string } };
    };
    expect(toolConfig.toolChoice?.tool?.name).toBe('b');
  });

  it('11. system prompt is sent as Converse system blocks', async () => {
    const send = vi.fn().mockResolvedValue({
      output: { message: { role: 'assistant', content: [{ text: 'ok' }] } },
      stopReason: 'end_turn',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    });
    const adapter = createBedrockAdapter({
      region: 'us-east-1',
      pricingStore: mockPricing(),
      runtimeClient: { send } as never,
      warmPricingOnCreate: false,
    });

    await adapter.complete({ prompt: 'hi', system: 'Be terse.' });
    const system = commandInput(send).system as Array<{ text?: string }>;
    expect(system?.[0]?.text).toBe('Be terse.');
  });

  it('11b. cache:true adds cachePoint after system and tools for Claude', async () => {
    const send = vi.fn().mockResolvedValue({
      output: { message: { role: 'assistant', content: [{ text: 'ok' }] } },
      stopReason: 'end_turn',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    });
    const adapter = createBedrockAdapter({
      region: 'us-east-1',
      pricingStore: mockPricing(),
      runtimeClient: { send } as never,
      warmPricingOnCreate: false,
    });

    await adapter.complete({
      prompt: 'hi',
      system: 'Be terse.',
      // Any geo inference-profile prefix (jp., au., us-gov., …) is still Claude.
      model: 'jp.anthropic.claude-sonnet-4-5-20250929-v1:0',
      tools: [
        { name: 'a', description: 'd', parameters: { type: 'object' } },
        { name: 'b', description: 'd', parameters: { type: 'object' } },
      ],
      cache: true,
    });

    const input = commandInput(send);
    const system = input.system as Array<{ text?: string; cachePoint?: { type?: string } }>;
    expect(system).toEqual([{ text: 'Be terse.' }, { cachePoint: { type: 'default' } }]);
    const tools = (input.toolConfig as { tools?: unknown[] }).tools;
    expect(tools).toHaveLength(3);
    expect(tools?.[2]).toEqual({ cachePoint: { type: 'default' } });
  });

  it('11c. cache.messages adds cachePoint on the last message', async () => {
    const send = vi.fn().mockResolvedValue({
      output: { message: { role: 'assistant', content: [{ text: 'ok' }] } },
      stopReason: 'end_turn',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    });
    const adapter = createBedrockAdapter({
      region: 'us-east-1',
      pricingStore: mockPricing(),
      runtimeClient: { send } as never,
      warmPricingOnCreate: false,
    });

    await adapter.complete({
      prompt: '',
      model: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
      messages: [
        { role: 'user', content: 'First' },
        { role: 'user', content: 'Latest' },
      ],
      cache: { messages: true },
    });

    const messages = commandInput(send).messages as {
      role: string;
      content: { text?: string; cachePoint?: { type?: string } }[];
    }[];
    expect(messages[1]?.content).toEqual([{ text: 'Latest' }, { cachePoint: { type: 'default' } }]);
  });

  it.each([
    'amazon.nova-lite-v1:0',
    // Older Claude models reject cachePoint with a ValidationException.
    'anthropic.claude-3-haiku-20240307-v1:0',
    'us.anthropic.claude-3-haiku-20240307-v1:0',
    // Explicit caching is Preview-only for Claude 3.5 Sonnet v2.
    'anthropic.claude-3-5-sonnet-20241022-v2:0',
  ])('11d. cache marks are skipped for %s', async (model) => {
    const send = vi.fn().mockResolvedValue({
      output: { message: { role: 'assistant', content: [{ text: 'ok' }] } },
      stopReason: 'end_turn',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    });
    const adapter = createBedrockAdapter({
      region: 'us-east-1',
      pricingStore: mockPricing(),
      runtimeClient: { send } as never,
      warmPricingOnCreate: false,
    });

    await adapter.complete({
      prompt: 'hi',
      system: 'Be terse.',
      model,
      tools: [{ name: 'a', description: 'd', parameters: { type: 'object' } }],
      cache: true,
    });

    const input = commandInput(send);
    expect(input.system).toEqual([{ text: 'Be terse.' }]);
    const tools = (input.toolConfig as { tools?: unknown[] }).tools;
    expect(tools).toHaveLength(1);
  });

  it('11f. OpenAI-only cache key and ttl change nothing on Converse', async () => {
    const send = vi.fn().mockResolvedValue({
      output: { message: { role: 'assistant', content: [{ text: 'ok' }] } },
      stopReason: 'end_turn',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    });
    const adapter = createBedrockAdapter({
      region: 'us-east-1',
      pricingStore: mockPricing(),
      runtimeClient: { send } as never,
      warmPricingOnCreate: false,
    });
    const request = {
      prompt: 'hi',
      system: 'Be terse.',
      model: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
    };

    await adapter.complete({ ...request, cache: { system: true } });
    await adapter.complete({
      ...request,
      cache: { system: true, key: 'tenant-1:summary', ttl: '12h' },
    });
    await adapter.complete({ ...request, cache: { key: 'tenant-1:summary' } });

    const [marked, markedWithKey, keyOnly] = send.mock.calls.map(
      (call) => (call[0] as { input: Record<string, unknown> }).input,
    );
    expect(markedWithKey).toEqual(marked);
    expect(JSON.stringify(markedWithKey)).not.toContain('tenant-1');
    expect(keyOnly?.system).toEqual([{ text: 'Be terse.' }]);
  });

  it('11e. stream applies the same cachePoint marks as complete and reports cache reads', async () => {
    async function* events() {
      yield { messageStop: { stopReason: 'end_turn' } };
      yield { metadata: { usage: { inputTokens: 5, outputTokens: 3, cacheReadInputTokens: 40 } } };
    }
    const send = vi.fn().mockResolvedValue({ stream: events() });
    const adapter = createBedrockAdapter({
      region: 'us-east-1',
      pricingStore: mockPricing(),
      runtimeClient: { send } as never,
      warmPricingOnCreate: false,
    });

    const streamed: Array<{ type: string }> = [];
    for await (const event of adapter.stream({
      prompt: 'hi',
      system: 'Cached',
      model: 'anthropic.claude-sonnet-4-5-20250929-v1:0',
      cache: true,
    })) {
      streamed.push(event);
    }

    const system = commandInput(send).system as Array<{
      text?: string;
      cachePoint?: { type?: string };
    }>;
    expect(system).toEqual([{ text: 'Cached' }, { cachePoint: { type: 'default' } }]);
    expect(streamed.at(-1)).toMatchObject({ type: 'done', usage: { cachedInputTokens: 40 } });
  });

  it('13. parallel tool results collapse into ONE user turn with all toolResult blocks', async () => {
    const send = vi.fn().mockResolvedValue({
      output: { message: { role: 'assistant', content: [{ text: 'done' }] } },
      stopReason: 'end_turn',
      usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 },
    });
    const adapter = createBedrockAdapter({
      region: 'us-east-1',
      pricingStore: mockPricing(),
      runtimeClient: { send } as never,
      warmPricingOnCreate: false,
    });

    // runToolLoop emits one `tool` message per call; Converse requires them in a
    // single user turn (and alternating roles).
    await adapter.complete({
      prompt: '',
      messages: [
        { role: 'user', content: 'weather in two cities?' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: 'c1',
              name: 'get_weather',
              argumentsStatus: 'parsed',
              arguments: { city: 'TLV' },
            },
            {
              id: 'c2',
              name: 'get_weather',
              argumentsStatus: 'parsed',
              arguments: { city: 'NYC' },
            },
          ],
        },
        { role: 'tool', content: '{"temp":22}', toolCallId: 'c1', name: 'get_weather' },
        { role: 'tool', content: '{"temp":17}', toolCallId: 'c2', name: 'get_weather' },
      ],
    });

    const messages = commandInput(send).messages as {
      role: string;
      content: { toolResult?: { toolUseId?: string } }[];
    }[];
    expect(messages.length).toBe(3);
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    const results = (messages[2]?.content ?? []).filter((c) => c.toolResult != null);
    expect(results.length).toBe(2);
    expect(results.map((c) => c.toolResult?.toolUseId)).toEqual(['c1', 'c2']);
  });

  it('14. omits toolChoice when auto so models without toolChoice support still work', async () => {
    const send = vi.fn().mockResolvedValue({
      output: { message: { role: 'assistant', content: [{ text: 'ok' }] } },
      stopReason: 'end_turn',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    });
    const adapter = createBedrockAdapter({
      region: 'us-east-1',
      pricingStore: mockPricing(),
      runtimeClient: { send } as never,
      warmPricingOnCreate: false,
    });

    await adapter.complete({
      prompt: 'hi',
      tools: [{ name: 'lookup', description: 'd', parameters: { type: 'object' } }],
      toolChoice: 'auto',
    });

    const toolConfig = commandInput(send).toolConfig as {
      tools?: unknown[];
      toolChoice?: unknown;
    };
    expect(toolConfig.tools?.length).toBe(1);
    expect(toolConfig.toolChoice).toBeUndefined();
  });

  it('15. mid-stream service exception surfaces as an error event, not a clean done', async () => {
    async function* events() {
      yield { contentBlockDelta: { delta: { text: 'partial' } } };
      yield { throttlingException: { message: 'Too many requests' } };
    }
    const send = vi.fn().mockResolvedValue({ stream: events() });
    const adapter = createBedrockAdapter({
      region: 'us-east-1',
      pricingStore: mockPricing(),
      runtimeClient: { send } as never,
      warmPricingOnCreate: false,
    });

    const seen: string[] = [];
    let errorMessage: string | undefined;
    for await (const ev of adapter.stream({ prompt: 'x' })) {
      seen.push(ev.type);
      if (ev.type === 'error') errorMessage = ev.error;
    }
    expect(seen).not.toContain('done');
    expect(errorMessage).toMatch(/ThrottlingException/);
  });

  it('16. omits cost entirely when no rate is known for the model', async () => {
    const pricing = mockPricing();
    pricing.calculateCost = vi.fn().mockReturnValue(undefined);
    const send = vi.fn().mockResolvedValue({
      output: { message: { role: 'assistant', content: [{ text: 'ok' }] } },
      stopReason: 'end_turn',
      usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
    });
    const adapter = createBedrockAdapter({
      region: 'us-east-1',
      pricingStore: pricing,
      runtimeClient: { send } as never,
      warmPricingOnCreate: false,
    });

    const result = await adapter.complete({ prompt: 'hi' });
    // `cost: 0` would beat core's `providerCost ?? calculateModelCost(...)` fallback.
    expect('cost' in result).toBe(false);
  });

  it('17. totalTokens falls back to include cache tokens Bedrock reports separately', async () => {
    const send = vi.fn().mockResolvedValue({
      output: { message: { role: 'assistant', content: [{ text: 'ok' }] } },
      stopReason: 'end_turn',
      // Service omitted totalTokens.
      usage: {
        inputTokens: 100,
        outputTokens: 10,
        cacheReadInputTokens: 40,
        cacheWriteInputTokens: 20,
      },
    });
    const adapter = createBedrockAdapter({
      region: 'us-east-1',
      pricingStore: mockPricing(),
      runtimeClient: { send } as never,
      warmPricingOnCreate: false,
    });

    const result = await adapter.complete({ prompt: 'hi' });
    expect(result.usage.totalTokens).toBe(170);
  });

  it('18. maps guardrail / filter / context-window stop reasons to core vocabulary', async () => {
    const cases: [string, string][] = [
      ['content_filtered', 'refusal'],
      ['guardrail_intervened', 'refusal'],
      ['model_context_window_exceeded', 'length'],
    ];
    for (const [bedrockReason, expected] of cases) {
      const send = vi.fn().mockResolvedValue({
        output: { message: { role: 'assistant', content: [{ text: '' }] } },
        stopReason: bedrockReason,
        usage: { inputTokens: 1, outputTokens: 0, totalTokens: 1 },
      });
      const adapter = createBedrockAdapter({
        region: 'us-east-1',
        pricingStore: mockPricing(),
        runtimeClient: { send } as never,
        warmPricingOnCreate: false,
      });
      const result = await adapter.complete({ prompt: 'hi' });
      expect(result.finishReason).toBe(expected);
    }
  });

  it('19. embeds with Cohere request/response shapes when the model is Cohere', async () => {
    const send = vi.fn().mockResolvedValue({
      body: new TextEncoder().encode(JSON.stringify({ embeddings: [[0.5, 0.6]] })),
    });
    const adapter = createBedrockAdapter({
      region: 'us-east-1',
      pricingStore: mockPricing(0.1, 0),
      runtimeClient: { send } as never,
      warmPricingOnCreate: false,
    });

    const result = await adapter.embed({ texts: ['hello'], model: 'cohere.embed-english-v3' });
    expect(result.embeddings).toEqual([[0.5, 0.6]]);
    const body = JSON.parse(new TextDecoder().decode(commandInput(send).body as Uint8Array));
    expect(body).toEqual({ texts: ['hello'], input_type: 'search_document' });
  });

  it('19b. batches Cohere embeddings up to 96 texts per InvokeModel call', async () => {
    const batchSizes: number[] = [];
    const send = vi.fn().mockImplementation(async (cmd: { input: { body: Uint8Array } }) => {
      const parsed = JSON.parse(new TextDecoder().decode(cmd.input.body)) as { texts: string[] };
      batchSizes.push(parsed.texts.length);
      return {
        body: new TextEncoder().encode(
          JSON.stringify({
            embeddings: parsed.texts.map((t) => [Number(t.slice(2))]),
            inputTextTokenCount: parsed.texts.length,
          }),
        ),
      };
    });
    const adapter = createBedrockAdapter({
      region: 'us-east-1',
      pricingStore: mockPricing(0.1, 0),
      runtimeClient: { send } as never,
      warmPricingOnCreate: false,
    });

    const texts = Array.from({ length: 100 }, (_, i) => `t-${i}`);
    const result = await adapter.embed({ texts, model: 'cohere.embed-english-v3' });
    expect(send).toHaveBeenCalledTimes(2);
    expect(batchSizes.sort((a, b) => b - a)).toEqual([96, 4]);
    expect(result.embeddings).toHaveLength(100);
    expect(result.embeddings[0]).toEqual([0]);
    expect(result.embeddings[99]).toEqual([99]);
    expect(result.usage.totalTokens).toBe(100);
  });

  it('20. embeds concurrently while preserving input order', async () => {
    const order = ['a', 'b', 'c', 'd', 'e'];
    const send = vi.fn().mockImplementation(async (cmd: { input: { body: Uint8Array } }) => {
      const { inputText } = JSON.parse(new TextDecoder().decode(cmd.input.body));
      const index = order.indexOf(inputText);
      // Earlier texts resolve last, so a wrong implementation reorders output.
      await new Promise((r) => setTimeout(r, (order.length - index) * 5));
      return {
        body: new TextEncoder().encode(
          JSON.stringify({ embedding: [index], inputTextTokenCount: 1 }),
        ),
      };
    });
    const adapter = createBedrockAdapter({
      region: 'us-east-1',
      pricingStore: mockPricing(0.02, 0),
      runtimeClient: { send } as never,
      warmPricingOnCreate: false,
      embedConcurrency: 5,
    });

    const result = await adapter.embed({ texts: order });
    expect(result.embeddings).toEqual([[0], [1], [2], [3], [4]]);
    expect(result.usage.totalTokens).toBe(5);
    expect(send).toHaveBeenCalledTimes(5);
  });

  it('21. sends outputConfig only when structuredOutputs is native', async () => {
    const responseSchema = { type: 'object', properties: { a: { type: 'string' } } };
    const reply = {
      output: { message: { role: 'assistant', content: [{ text: '{}' }] } },
      stopReason: 'end_turn',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    };

    const offSend = vi.fn().mockResolvedValue(reply);
    const offAdapter = createBedrockAdapter({
      region: 'us-east-1',
      pricingStore: mockPricing(),
      runtimeClient: { send: offSend } as never,
      warmPricingOnCreate: false,
    });
    await offAdapter.complete({ prompt: 'hi', responseFormat: 'json', responseSchema });
    // Default must stay on core's validate-and-repair path.
    expect(commandInput(offSend).outputConfig).toBeUndefined();

    const nativeSend = vi.fn().mockResolvedValue(reply);
    const nativeAdapter = createBedrockAdapter({
      region: 'us-east-1',
      pricingStore: mockPricing(),
      runtimeClient: { send: nativeSend } as never,
      warmPricingOnCreate: false,
      structuredOutputs: 'native',
    });
    await nativeAdapter.complete({ prompt: 'hi', responseFormat: 'json', responseSchema });

    const outputConfig = commandInput(nativeSend).outputConfig as {
      textFormat?: { type?: string; structure?: { jsonSchema?: { schema?: string } } };
    };
    expect(outputConfig.textFormat?.type).toBe('json_schema');
    // Converse takes the schema as a JSON string, not an object.
    const schema = outputConfig.textFormat?.structure?.jsonSchema?.schema;
    expect(typeof schema).toBe('string');
    expect(JSON.parse(schema ?? '{}')).toEqual(responseSchema);
  });

  it('22. native structured outputs defer to the tool transport when core picks it', async () => {
    const send = vi.fn().mockResolvedValue({
      output: { message: { role: 'assistant', content: [{ text: '{}' }] } },
      stopReason: 'end_turn',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    });
    const adapter = createBedrockAdapter({
      region: 'us-east-1',
      pricingStore: mockPricing(),
      runtimeClient: { send } as never,
      warmPricingOnCreate: false,
      structuredOutputs: 'native',
    });

    await adapter.complete({
      prompt: 'hi',
      responseFormat: 'json',
      responseSchema: { type: 'object' },
      structuredOutputTransport: 'tool',
    });
    // Double-constraining the response would be wrong.
    expect(commandInput(send).outputConfig).toBeUndefined();
  });

  it('12. stream marks invalid tool JSON as argumentsStatus invalid', async () => {
    async function* events() {
      yield {
        contentBlockStart: {
          contentBlockIndex: 0,
          start: { toolUse: { toolUseId: 't1', name: 'lookup' } },
        },
      };
      yield {
        contentBlockDelta: {
          contentBlockIndex: 0,
          delta: { toolUse: { input: '{not-json' } },
        },
      };
      yield { contentBlockStop: { contentBlockIndex: 0 } };
      yield { messageStop: { stopReason: 'tool_use' } };
    }
    const send = vi.fn().mockResolvedValue({ stream: events() });
    const adapter = createBedrockAdapter({
      region: 'us-east-1',
      pricingStore: mockPricing(),
      runtimeClient: { send } as never,
      warmPricingOnCreate: false,
    });

    let done: { toolCalls?: Array<{ argumentsStatus: string; rawArguments?: string }> } | undefined;
    for await (const ev of adapter.stream({ prompt: 'x' })) {
      if (ev.type === 'done') done = ev;
    }
    expect(done?.toolCalls?.[0]?.argumentsStatus).toBe('invalid');
    expect(done?.toolCalls?.[0]?.rawArguments).toBe('{not-json');
  });
});

describe('retries of the AWS SDK', () => {
  it('are reported before each one is sent, with the status that failed', async () => {
    const statuses = [504, 429, 200];
    let sent = 0;
    const client = new BedrockRuntimeClient({
      region: 'us-east-1',
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
      maxAttempts: 3,
      requestHandler: {
        handle: async () => {
          const statusCode = statuses[sent++] ?? 200;
          const body = JSON.stringify(
            statusCode === 200
              ? {
                  output: { message: { role: 'assistant', content: [{ text: 'ok' }] } },
                  stopReason: 'end_turn',
                  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                }
              : { message: 'busy' },
          );
          return {
            response: {
              statusCode,
              headers: { 'content-type': 'application/json' },
              body: Readable.from([Buffer.from(body)]),
            },
          };
        },
      } as never,
    });
    const adapter = createBedrockAdapter({
      region: 'us-east-1',
      pricingStore: mockPricing(),
      runtimeClient: client,
      warmPricingOnCreate: false,
    });
    expect(adapter.reportsRetries).toBe(true);
    const reported: [number | undefined, number][] = [];
    const onRetry = async (status: number | undefined) => {
      reported.push([status, sent]);
    };
    await adapter.complete({ prompt: 'hi', model: 'm', onRetry });
    expect(reported).toEqual([
      [504, 1],
      [429, 2],
    ]);

    sent = 0;
    const stop = () => Promise.reject(new Error('no room'));
    await expect(adapter.complete({ prompt: 'hi', model: 'm', onRetry: stop })).rejects.toThrow(
      'no room',
    );
    expect(sent).toBe(1);
  });
});
