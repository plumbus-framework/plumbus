import { describe, expect, it, vi } from 'vitest';
import type {
  AIFinalGenerateResult,
  AIGenerateWithUsageConfig,
  AIService,
  AITokenUsage,
  AIToolCallsGenerateResult,
  AIToolEnabledGenerateResult,
} from '../../types/context.js';
import type { AITool, AIToolCall } from '../provider.js';
import { runToolLoop, safeJsonStringify } from '../tool-loop.js';

const sampleTool: AITool = {
  name: 'do_thing',
  description: 'Do a thing',
  parameters: {
    type: 'object',
    properties: { x: { type: 'number' } },
    required: ['x'],
  },
};

function usage(inputTokens: number, outputTokens: number): AITokenUsage {
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
}

function parsedCall(id: string, name: string, args: unknown): AIToolCall {
  return { id, name, argumentsStatus: 'parsed', arguments: args };
}

function invalidCall(id: string, name: string): AIToolCall {
  return {
    id,
    name,
    argumentsStatus: 'invalid',
    rawArguments: '{bad',
    parseError: 'unexpected token',
  };
}

function toolCallsResult(
  toolCalls: AIToolCall[],
  usageValue = usage(10, 5),
  cost = 0.01,
  providerState?: AIToolCallsGenerateResult['providerState'],
): AIToolCallsGenerateResult {
  return {
    finishReason: 'tool_calls',
    toolCalls,
    usage: usageValue,
    model: 'mock-model',
    provider: 'mock',
    cost,
    ...(providerState ? { providerState } : {}),
  };
}

function stopResult<T extends Record<string, unknown>>(
  data: T,
  usageValue = usage(10, 5),
  cost = 0.01,
): AIFinalGenerateResult<T> {
  return {
    finishReason: 'stop',
    data,
    usage: usageValue,
    model: 'mock-model',
    provider: 'mock',
    cost,
  };
}

function exhaustedLoopScript(
  maxRounds: number,
  finalData: Record<string, unknown> = { done: true },
): AIToolEnabledGenerateResult[] {
  const script: AIToolEnabledGenerateResult[] = [];
  for (let i = 0; i < maxRounds; i++) {
    script.push(
      toolCallsResult([parsedCall(`call_${i}`, 'do_thing', { x: i })], usage(10, 5), 0.01),
    );
  }
  script.push(stopResult(finalData, usage(20, 10), 0.02));
  return script;
}

function createScriptedAI(script: AIToolEnabledGenerateResult[]) {
  const configs: AIGenerateWithUsageConfig[] = [];
  let index = 0;

  const ai = {
    async recordProviderCost() {},
    checkProviderCostBudget() {},
    async generate() {
      return {};
    },
    generateWithUsage: vi.fn(async (config: AIGenerateWithUsageConfig) => {
      configs.push(config);
      const next = script[index];
      index += 1;
      if (next === undefined) {
        throw new Error(`Unexpected generateWithUsage call #${index}`);
      }
      return next;
    }) as AIService['generateWithUsage'],
    async *streamGenerate() {
      yield {
        type: 'done' as const,
        result: {},
        usage: usage(0, 0),
        model: 'mock-model',
        provider: 'mock',
        cost: 0,
      };
    },
    async extract() {
      return {};
    },
    async classify() {
      return [];
    },
    async retrieve() {
      return [];
    },
  } satisfies AIService;

  return { ai, configs };
}

const baseParams = {
  prompt: 'tool-prompt',
  input: {},
  tools: [sampleTool],
};

describe('runToolLoop', () => {
  it('returns the flat final result immediately when the first response has no tool calls', async () => {
    const execute = vi.fn();
    const { ai } = createScriptedAI([stopResult({ answer: 'done' })]);

    const result = await runToolLoop(ai, { ...baseParams, execute });

    expect(result.final.data).toBeDefined();
    expect(result.rounds).toBe(1);
    expect(execute).not.toHaveBeenCalled();
  });

  it('executes each parsed tool call in order and appends assistant then tool messages', async () => {
    const call1 = parsedCall('call_1', 'do_thing', { x: 1 });
    const call2 = parsedCall('call_2', 'do_thing', { x: 2 });
    const execute = vi.fn(async (call: Extract<AIToolCall, { argumentsStatus: 'parsed' }>) => ({
      echo: call.arguments,
    }));
    const { ai } = createScriptedAI([toolCallsResult([call1, call2]), stopResult({ done: true })]);

    const result = await runToolLoop(ai, { ...baseParams, execute });

    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls[0]?.[0]?.id).toBe('call_1');
    expect(execute.mock.calls[1]?.[0]?.id).toBe('call_2');

    const tail = result.messages.slice(-3);
    expect(tail[0]).toMatchObject({ role: 'assistant', toolCalls: [call1, call2] });
    expect(tail[1]).toMatchObject({ role: 'tool', toolCallId: 'call_1', name: 'do_thing' });
    expect(tail[2]).toMatchObject({ role: 'tool', toolCallId: 'call_2', name: 'do_thing' });
  });

  it('preserves opaque provider assistant state on the next tool round', async () => {
    const call = parsedCall('call_state', 'do_thing', { x: 1 });
    const providerState = {
      provider: 'anthropic',
      content: [{ type: 'thinking', thinking: 'opaque', signature: 'sig' }],
    };
    const { ai, configs } = createScriptedAI([
      toolCallsResult([call], usage(10, 5), 0.01, providerState),
      stopResult({ done: true }),
    ]);

    await runToolLoop(ai, {
      ...baseParams,
      execute: async () => ({ ok: true }),
    });

    expect(configs[1]?.messages?.[0]).toEqual(
      expect.objectContaining({ role: 'assistant', providerState }),
    );
  });

  it('never executes an invalid-argument call and emits a tool_arguments_invalid observation', async () => {
    const badCall = invalidCall('call_bad', 'do_thing');
    const execute = vi.fn();
    const { ai } = createScriptedAI([toolCallsResult([badCall]), stopResult({ done: true })]);

    const result = await runToolLoop(ai, { ...baseParams, execute });

    expect(execute).not.toHaveBeenCalled();
    const toolMessage = result.messages.find((m) => m.role === 'tool');
    expect(toolMessage).toBeDefined();
    const parsed = JSON.parse(toolMessage?.content ?? '{}') as {
      code?: string;
      rawArguments?: string;
      parseError?: string;
    };
    expect(parsed.code).toBe('tool_arguments_invalid');
    expect(parsed.rawArguments).toBeUndefined();
    expect(parsed.parseError).toBeUndefined();
  });

  it('catches executor errors and emits a tool_execution_failed observation without rejecting', async () => {
    const secret = 'super-secret-internal-error-detail';
    const execute = vi.fn(async () => {
      throw new Error(secret);
    });
    const { ai } = createScriptedAI([
      toolCallsResult([parsedCall('call_1', 'do_thing', { x: 1 })]),
      stopResult({ done: true }),
    ]);

    const result = await runToolLoop(ai, { ...baseParams, execute });

    const toolMessage = result.messages.find((m) => m.role === 'tool');
    expect(toolMessage).toBeDefined();
    const parsed = JSON.parse(toolMessage?.content ?? '{}') as { code?: string };
    expect(parsed.code).toBe('tool_execution_failed');
    expect(toolMessage?.content).not.toContain(secret);
  });

  it('stops after maxRounds and makes one final call omitting both tools and toolChoice', async () => {
    const maxRounds = 3;
    const execute = vi.fn(async () => ({ ok: true }));
    const { ai, configs } = createScriptedAI(exhaustedLoopScript(maxRounds));

    const result = await runToolLoop(ai, { ...baseParams, execute, maxRounds });

    expect(result.rounds).toBe(maxRounds);
    const lastConfig = configs[configs.length - 1];
    expect(lastConfig).toBeDefined();
    expect('tools' in lastConfig).toBe(false);
    expect('toolChoice' in lastConfig).toBe(false);
  });

  it('forwards cache and timeout to every round and to the final request', async () => {
    const execute = vi.fn(async () => ({ ok: true }));
    const { ai, configs } = createScriptedAI(exhaustedLoopScript(2));

    await runToolLoop(ai, {
      ...baseParams,
      execute,
      maxRounds: 2,
      cache: { messages: true },
      timeoutMs: 5_000,
    });

    expect(configs.map((config) => config.cache)).toEqual([
      { messages: true },
      { messages: true },
      { messages: true },
    ]);
    expect(configs.map((config) => config.timeoutMs)).toEqual([5_000, 5_000, 5_000]);
  });

  it('defaults maxRounds to 8 and clamps above the hard maximum of 20', async () => {
    const execute = vi.fn(async () => ({ ok: true }));

    const defaultResult = await runToolLoop(createScriptedAI(exhaustedLoopScript(8)).ai, {
      ...baseParams,
      execute,
    });
    expect(defaultResult.rounds).toBe(8);

    const clampedResult = await runToolLoop(createScriptedAI(exhaustedLoopScript(20)).ai, {
      ...baseParams,
      execute,
      maxRounds: 100,
    });
    expect(clampedResult.rounds).toBe(20);
  });

  it('aggregates usage and cost across every round', async () => {
    const execute = vi.fn(async () => ({ ok: true }));
    const script = [
      toolCallsResult([parsedCall('call_1', 'do_thing', { x: 1 })], usage(10, 5), 0.01),
      toolCallsResult([parsedCall('call_2', 'do_thing', { x: 2 })], usage(20, 10), 0.02),
      stopResult({ done: true }, usage(30, 15), 0.03),
    ];
    const { ai } = createScriptedAI(script);

    const result = await runToolLoop(ai, { ...baseParams, execute, maxRounds: 5 });

    expect(result.aggregatedUsage.totalTokens).toBe(90);
    expect(result.aggregatedCost).toBeCloseTo(0.06);
  });

  it('default formatObservation is cycle-safe and BigInt-safe', async () => {
    const execute = vi.fn(async () => {
      const value: { self?: unknown; big: bigint } = { big: 42n };
      value.self = value;
      return value;
    });
    const { ai } = createScriptedAI([
      toolCallsResult([parsedCall('call_1', 'do_thing', { x: 1 })]),
      stopResult({ done: true }),
    ]);

    const result = await runToolLoop(ai, { ...baseParams, execute });
    const toolMessage = result.messages.find((m) => m.role === 'tool');
    expect(toolMessage).toBeDefined();

    const parsed = JSON.parse(toolMessage?.content ?? '{}') as {
      result?: { self?: string; big?: string };
    };
    expect(parsed.result?.self).toBe('[Circular]');
    expect(parsed.result?.big).toBe('42');
  });

  it('truncates oversized successful results to a valid-JSON envelope within maxObservationBytes', async () => {
    const execute = vi.fn(async () => ({ blob: 'x'.repeat(10_000) }));
    const { ai } = createScriptedAI([
      toolCallsResult([parsedCall('call_1', 'do_thing', { x: 1 })]),
      stopResult({ done: true }),
    ]);

    const result = await runToolLoop(ai, {
      ...baseParams,
      execute,
      maxObservationBytes: 512,
    });
    const toolMessage = result.messages.find((m) => m.role === 'tool');
    expect(toolMessage).toBeDefined();
    expect(new TextEncoder().encode(toolMessage?.content ?? '').length).toBeLessThanOrEqual(512);

    const parsed = JSON.parse(toolMessage?.content ?? '{}') as { truncated?: boolean };
    expect(parsed.truncated).toBe(true);
  });

  it('safeJsonStringify serializes duplicate sibling references without [Circular]', () => {
    const shared = { id: 'u1' };
    const text = safeJsonStringify({ user: shared, owner: shared });
    const parsed = JSON.parse(text) as { user: { id: string }; owner: { id: string } };
    expect(parsed.user.id).toBe('u1');
    expect(parsed.owner.id).toBe('u1');
    expect(text).not.toContain('[Circular]');
  });

  it('safeJsonStringify preserves Date ISO strings and omits functions as valid JSON', () => {
    const text = safeJsonStringify({ at: new Date('2020-01-02T03:04:05.000Z'), fn: () => 1 });
    expect(() => JSON.parse(text)).not.toThrow();
    const parsed = JSON.parse(text) as { at: string; fn?: unknown };
    expect(parsed.at).toBe('2020-01-02T03:04:05.000Z');
    expect(parsed.fn).toBeUndefined();
  });

  it('safeJsonStringify serializes sparse arrays with null holes', () => {
    const arr: unknown[] = [];
    arr[1] = 1;
    const text = safeJsonStringify(arr);
    expect(() => JSON.parse(text)).not.toThrow();
    expect(JSON.parse(text)).toEqual([null, 1]);
  });

  it('safeJsonStringify serializes function array elements as null', () => {
    const text = safeJsonStringify([() => 1]);
    expect(() => JSON.parse(text)).not.toThrow();
    expect(JSON.parse(text)).toEqual([null]);
  });

  it('safeJsonStringify handles circular + BigInt + DAG siblings + top-level undefined/symbol/function', () => {
    const shared = { tag: 'shared' };
    const cyclic: Record<string, unknown> = {
      big: 9007199254740993123456n,
      a: shared,
      b: shared,
      fn: () => 1,
      sym: Symbol('s'),
      undef: undefined,
      arr: [1n, undefined, () => 2, Symbol('x')],
    };
    cyclic.self = cyclic;

    const text = safeJsonStringify(cyclic);
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(parsed.big).toBe('9007199254740993123456');
    expect(parsed.self).toBe('[Circular]');
    expect(parsed.a).toEqual({ tag: 'shared' });
    expect(parsed.b).toEqual({ tag: 'shared' });
    expect(parsed.fn).toBeUndefined();
    expect(parsed.sym).toBeUndefined();
    expect(parsed.undef).toBeUndefined();
    expect(parsed.arr).toEqual(['1', null, null, null]);

    expect(safeJsonStringify(undefined)).toBe('null');
    expect(safeJsonStringify(() => 1)).toBe('null');
    expect(safeJsonStringify(Symbol('top'))).toBe('null');
  });

  it('safeJsonStringify runs in a single pass so stateful getters before a BigInt or cycle execute only once', () => {
    let bigIntGetterCalls = 0;
    const withBigInt = {
      get count() {
        bigIntGetterCalls += 1;
        return bigIntGetterCalls;
      },
      big: 99n,
    };
    expect(JSON.parse(safeJsonStringify(withBigInt))).toEqual({ count: 1, big: '99' });
    expect(bigIntGetterCalls).toBe(1);

    let cycleGetterCalls = 0;
    const withCycle: Record<string, unknown> = {
      get count() {
        cycleGetterCalls += 1;
        return cycleGetterCalls;
      },
    };
    withCycle.self = withCycle;
    expect(JSON.parse(safeJsonStringify(withCycle))).toEqual({ count: 1, self: '[Circular]' });
    expect(cycleGetterCalls).toBe(1);
  });

  it('safeJsonStringify captures array length once so a shrinking getter cannot emit invalid JSON', () => {
    const arr: unknown[] = [undefined, 2];
    Object.defineProperty(arr, 0, {
      enumerable: true,
      get() {
        arr.length = 1;
        return 1;
      },
    });
    const text = safeJsonStringify(arr);
    expect(() => JSON.parse(text)).not.toThrow();
    expect(JSON.parse(text)).toEqual([1, null]);
  });

  it('safeJsonStringify invokes an enumerable non-callable toJSON getter only once', () => {
    let calls = 0;
    const obj = {
      get toJSON() {
        calls += 1;
        return `read-${calls}`;
      },
      other: 'ok',
    };
    const text = safeJsonStringify(obj);
    expect(calls).toBe(1);
    expect(JSON.parse(text)).toEqual({ toJSON: 'read-1', other: 'ok' });
  });

  it('bounds observation JSON strictly to maxObservationBytes even when callId alone exceeds the cap', async () => {
    const hugeCallId = 'c'.repeat(512);
    const cap = 512;

    // 1. Successful observation with normal result
    const okRun = await runToolLoop(
      createScriptedAI([
        toolCallsResult([parsedCall(hugeCallId, 'do_thing', { x: 1 })]),
        stopResult({ done: true }),
      ]).ai,
      {
        ...baseParams,
        maxObservationBytes: cap,
        execute: async () => ({ answer: 'hello' }),
      },
    );
    const okMsg = okRun.messages.find((m) => m.role === 'tool')?.content ?? '';
    expect(Buffer.byteLength(okMsg, 'utf8')).toBeLessThanOrEqual(cap);
    const okParsed = JSON.parse(okMsg) as { ok?: boolean; truncated?: boolean; name?: string };
    expect(okParsed.ok).toBe(true);
    expect(okParsed.truncated).toBe(true);
    expect(okParsed.name).toBe('do_thing');

    // 2. Successful observation with undefined result
    const undefRun = await runToolLoop(
      createScriptedAI([
        toolCallsResult([parsedCall(hugeCallId, 'do_thing', { x: 1 })]),
        stopResult({ done: true }),
      ]).ai,
      {
        ...baseParams,
        maxObservationBytes: cap,
        execute: async () => undefined,
      },
    );
    const undefMsg = undefRun.messages.find((m) => m.role === 'tool')?.content ?? '';
    expect(Buffer.byteLength(undefMsg, 'utf8')).toBeLessThanOrEqual(cap);
    const undefParsed = JSON.parse(undefMsg) as { ok?: boolean; truncated?: boolean };
    expect(undefParsed.ok).toBe(true);
    expect(undefParsed.truncated).toBe(true);

    // 3. Failed observation (executor throws)
    const failRun = await runToolLoop(
      createScriptedAI([
        toolCallsResult([parsedCall(hugeCallId, 'do_thing', { x: 1 })]),
        stopResult({ done: true }),
      ]).ai,
      {
        ...baseParams,
        maxObservationBytes: cap,
        execute: async () => {
          throw new Error('sensitive internal detail');
        },
      },
    );
    const failMsg = failRun.messages.find((m) => m.role === 'tool')?.content ?? '';
    expect(Buffer.byteLength(failMsg, 'utf8')).toBeLessThanOrEqual(cap);
    expect(failMsg).not.toContain('sensitive internal detail');
    const failParsed = JSON.parse(failMsg) as {
      ok?: boolean;
      code?: string;
      truncated?: boolean;
      name?: string;
    };
    expect(failParsed.ok).toBe(false);
    expect(failParsed.code).toBe('tool_execution_failed');
    expect(failParsed.truncated).toBe(true);
    expect(failParsed.name).toBe('do_thing');
  });

  it('truncates multi-byte UTF-8 emojis at the observation cap without splitting surrogate pairs', async () => {
    const emojis = '😀🚀🎉🔥'.repeat(500);
    const execute = vi.fn(async () => ({ text: emojis }));
    const { ai } = createScriptedAI([
      toolCallsResult([parsedCall('call_emoji', 'do_thing', { x: 1 })]),
      stopResult({ done: true }),
    ]);

    // Test several cap values to hit odd/even UTF-16 boundaries inside surrogate pairs
    for (const cap of [512, 513, 514, 515, 516, 600]) {
      const { ai: scriptedAi } = createScriptedAI([
        toolCallsResult([parsedCall('call_emoji', 'do_thing', { x: 1 })]),
        stopResult({ done: true }),
      ]);
      const result = await runToolLoop(scriptedAi, {
        ...baseParams,
        execute,
        maxObservationBytes: cap,
      });
      const toolMessage = result.messages.find((m) => m.role === 'tool');
      expect(toolMessage).toBeDefined();
      const content = toolMessage?.content ?? '';
      expect(Buffer.byteLength(content, 'utf8')).toBeLessThanOrEqual(cap);
      const parsed = JSON.parse(content) as { truncated?: boolean; resultPreview?: string };
      expect(parsed.truncated).toBe(true);
      expect(typeof parsed.resultPreview).toBe('string');
      expect(parsed.resultPreview?.isWellFormed()).toBe(true);
    }
    void ai;
  });

  it('omits result field when tool executor returns undefined', async () => {
    const { ai } = createScriptedAI([
      toolCallsResult([parsedCall('call_undef', 'do_thing', { x: 1 })]),
      stopResult({ done: true }),
    ]);
    const result = await runToolLoop(ai, {
      ...baseParams,
      execute: async () => undefined,
    });
    const toolMessage = result.messages.find((m) => m.role === 'tool');
    const parsed = JSON.parse(toolMessage?.content ?? '{}') as Record<string, unknown>;
    expect(parsed.ok).toBe(true);
    expect('result' in parsed).toBe(false);
  });

  it('does not mutate the caller-provided messages array', async () => {
    const initialMessages = [{ role: 'user' as const, content: 'hello' }];
    const snapshot = structuredClone(initialMessages);
    const execute = vi.fn(async () => ({ ok: true }));
    const { ai } = createScriptedAI([
      toolCallsResult([parsedCall('call_1', 'do_thing', { x: 1 })]),
      stopResult({ done: true }),
    ]);

    const result = await runToolLoop(ai, {
      ...baseParams,
      messages: initialMessages,
      execute,
    });

    expect(initialMessages).toEqual(snapshot);
    expect(initialMessages.length).toBe(1);
    expect(result.messages).not.toBe(initialMessages);
    expect(result.messages.length).toBeGreaterThan(initialMessages.length);
  });
});

it('preserves numeric loop totals while flagging any unknown-priced round', async () => {
  const ai = {
    generateWithUsage: vi.fn(async () => ({
      finishReason: 'stop' as const,
      data: { content: 'ok' },
      model: 'local',
      provider: 'local',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      cost: 0,
      costAvailable: false,
    })),
  } as unknown as AIService;
  const result = await runToolLoop(ai, {
    prompt: 'test',
    input: {},
    tools: [],
    execute: async () => ({}),
  });
  expect(result.aggregatedCost).toBe(0);
  expect(result.aggregatedCostAvailable).toBe(false);
});
