import { describe, expect, it, vi } from 'vitest';
import { PlumbusError } from '@plumbus/core/errors';
import {
  createDecisionHttpTransport,
  DecisionJsonSchema,
  DecisionProviderError,
  defineDecision,
  parseDecisionResponse,
  runDecision,
  toSystemOneQuestions,
  validateDecisionRequest,
  type DecisionCallRecord,
  type DecisionDefinition,
  type DecisionJson,
  type DecisionProviderAdapter,
  type DecisionQuestions,
  type DecisionResult,
  type DecisionRuntimeHooks,
} from '../index.js';
import { DecisionJsonTextSchema } from '../json.js';

const baseQuestions = {
  route: {
    type: 'choice',
    instructions: 'Pick a queue',
    criteria: { billing: 'Payments', support: 'Help' },
  },
  urgent: {
    type: 'probability',
    instructions: 'Is it urgent?',
  },
} as const;

function makeNestedObject(depth: number, leaf: unknown = 'end'): Record<string, unknown> {
  let current: unknown = leaf;
  for (let i = 0; i < depth; i++) {
    current = { next: current };
  }
  return current as Record<string, unknown>;
}

function makeNestedArray(depth: number, leaf: unknown = 1): unknown[] {
  let current: unknown = leaf;
  for (let i = 0; i < depth; i++) {
    current = [current];
  }
  return current as unknown[];
}

function makeLargeState(itemCount: number): Record<string, DecisionJson> {
  const items: DecisionJson[] = [];
  for (let i = 0; i < itemCount; i++) {
    items.push({
      id: `item-${i}`,
      title: `Order line item ${i} — שלום 😀`,
      amount: i * 12.5,
      flagged: i % 7 === 0,
      tags: ['retail', 'priority', `cat-${i % 10}`],
      meta: { source: 'web', region: 'us-east-1', retries: i % 3 },
    });
  }
  return {
    customer: { id: 'cust_123', tier: 'enterprise', active: true, score: 92.5 },
    items,
  };
}

function makeValidWireResponse() {
  return {
    model: 'mock-1',
    usage: { input_tokens: 42, output_tokens: 8 },
    answers: {
      route: {
        type: 'choice',
        choice: 'billing',
        probabilities: { billing: 0.8, support: 0.2 },
        confidence: 0.85,
      },
      urgent: { type: 'noul', noul: 0.6, confidence: 0.9 },
    },
  };
}

function makeSuccessResult<Q extends DecisionQuestions = typeof baseQuestions>(
  provider = 'mock',
): DecisionResult<Q> {
  return {
    provider,
    model: 'mock-1',
    answers: {
      route: {
        type: 'choice' as const,
        choice: 'billing' as const,
        probabilities: { billing: 0.8, support: 0.2 },
        confidence: 0.85,
      },
      urgent: { type: 'probability' as const, probability: 0.6, confidence: 0.9 },
    },
    usage: { inputTokens: 42, outputTokens: 8, totalTokens: 50 },
    cost: 0.001,
    costAvailable: true,
    latencyMs: 1,
  } as unknown as DecisionResult<Q>;
}

describe('DecisionJsonSchema and DecisionJsonTextSchema boundaries', () => {
  it('accepts depth 64 and rejects depth 65 for both leaf and empty containers', () => {
    const obj64 = makeNestedObject(64, 'leaf');
    const obj65 = makeNestedObject(65, 'leaf');
    const emptyAt64 = makeNestedObject(63, {});
    const emptyAt65 = makeNestedObject(64, {});
    const arr64 = makeNestedArray(64, true);
    const arr65 = makeNestedArray(65, true);

    expect(DecisionJsonSchema.safeParse(obj64).success).toBe(true);
    expect(DecisionJsonSchema.safeParse(emptyAt64).success).toBe(true);
    expect(DecisionJsonSchema.safeParse(arr64).success).toBe(true);

    for (const tooDeep of [obj65, emptyAt65, arr65]) {
      const parsed = DecisionJsonSchema.safeParse(tooDeep);
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.message).toContain('64');
      }
      expect(() =>
        validateDecisionRequest({ state: tooDeep as never, questions: baseQuestions }, 'test'),
      ).toThrow(expect.objectContaining({ kind: 'invalid_request' }));
    }

    expect(DecisionJsonTextSchema.safeParse(JSON.stringify(obj64)).success).toBe(true);
    expect(DecisionJsonTextSchema.safeParse(JSON.stringify(emptyAt64)).success).toBe(true);
    expect(DecisionJsonTextSchema.safeParse(JSON.stringify(arr64)).success).toBe(true);

    for (const tooDeep of [obj65, emptyAt65, arr65]) {
      const parsed = DecisionJsonTextSchema.safeParse(JSON.stringify(tooDeep));
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.message).toContain('64');
      }
    }
  });

  it('enforces exact depth when a cached depth-64 frozen state is wrapped inside an HTTP body', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(async () => new Response(JSON.stringify(makeValidWireResponse())));
    const post = createDecisionHttpTransport('http-depth', {
      baseUrl: 'https://example.test/v1',
      fetch,
    });
    const adapter: DecisionProviderAdapter = {
      name: 'http-depth',
      async decide(req) {
        const input = validateDecisionRequest(req, 'http-depth');
        const wire = await post(
          { state: input.state, questions: toSystemOneQuestions(input.questions) },
          input,
        );
        const parsed = parseDecisionResponse(wire, input.questions, 'http-depth');
        return { ...parsed, cost: null, costAvailable: false, latencyMs: 1 };
      },
    };
    const hooks: DecisionRuntimeHooks = {
      secure: (x) => x,
      checkBudget: () => {},
      record: async () => {},
    };
    const config = { providers: { 'http-depth': adapter }, defaultProvider: 'http-depth' };

    // Depth 63 state + 1 outer HTTP envelope object = 64 -> accepted
    await expect(
      runDecision({ state: makeNestedObject(63, 'ok'), questions: baseQuestions }, config, hooks),
    ).resolves.toMatchObject({ provider: 'http-depth' });

    // Depth 64 state + 1 outer HTTP envelope object = 65 -> rejected by HTTP transport!
    await expect(
      runDecision(
        { state: makeNestedObject(64, 'too-deep-wrapped'), questions: baseQuestions },
        config,
        hooks,
      ),
    ).rejects.toMatchObject({ kind: 'invalid_request' });
  });

  it('rejects lone surrogates, non-finite numbers, __proto__, sparse arrays, and class instances', () => {
    const highSurrogate = '\ud800';
    const lowSurrogate = '\udc00';
    const reversedSurrogate = '\udc00\ud800';
    const protoParsed = JSON.parse('{"__proto__":{"polluted":true}}');
    const nonEnumProto = Object.defineProperty({}, '__proto__', { value: 1, enumerable: false });
    class CustomBox {
      x = 1;
    }

    const invalidInputs: unknown[] = [
      undefined,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      { nested: [1, Number.NaN] },
      highSurrogate,
      lowSurrogate,
      reversedSurrogate,
      { [highSurrogate]: 'ok' },
      { ok: lowSurrogate },
      protoParsed,
      { deep: protoParsed },
      nonEnumProto,
      new Array(3),
      new CustomBox(),
      new Date(),
      () => {},
    ];

    for (const bad of invalidInputs) {
      const parsed = DecisionJsonSchema.safeParse(bad);
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues.length).toBeGreaterThan(0);
      }
    }

    // Valid Unicode surrogate pairs and normal constructor/prototype keys remain accepted
    expect(
      DecisionJsonSchema.safeParse({
        emoji: '😀🎉',
        hebrew: 'שלום',
        constructor: 'acme',
        prototype: 'v1',
        nullProto: Object.assign(Object.create(null), { ok: true }),
      }).success,
    ).toBe(true);
  });

  it('detects duplicate keys in small, >16-key, sibling, and escape-heavy JSON text', () => {
    // Escaped duplicate and escaped string literals
    expect(DecisionJsonTextSchema.safeParse('{"a":1,"\\u0061":2}').success).toBe(false);
    expect(DecisionJsonTextSchema.safeParse('{"a\\"b":1,"a\\"b":2}').success).toBe(false);
    expect(
      DecisionJsonTextSchema.safeParse('{"a":"\\"quoted\\",{\\"a\\":1}","b":"ok\\\\"}').success,
    ).toBe(true);

    // >16 keys (exercises linear-to-Set promotion) with duplicate at end
    const manyEntries = Array.from({ length: 40 }, (_, i) => `"k${i}":${i}`);
    const validMany = `{${manyEntries.join(',')}}`;
    const dupMany = `{${manyEntries.join(',')},"k0":999}`;
    expect(DecisionJsonTextSchema.safeParse(validMany).success).toBe(true);
    expect(DecisionJsonTextSchema.safeParse(dupMany).success).toBe(false);

    // Sibling objects after a >16-key object must NOT carry stale keys into the next sibling
    const siblings = `[${validMany},${validMany}]`;
    expect(DecisionJsonTextSchema.safeParse(siblings).success).toBe(true);

    // Lone surrogate & overflow & __proto__ in JSON text
    expect(DecisionJsonTextSchema.safeParse('{"a":"\\ud800"}').success).toBe(false);
    expect(DecisionJsonTextSchema.safeParse('{"a":1e999}').success).toBe(false);
    expect(DecisionJsonTextSchema.safeParse('{"__proto__":{"x":1}}').success).toBe(false);
  });

  it('handles huge ~450KB payloads end-to-end through JSON validation and runDecision', async () => {
    const hugeState = makeLargeState(2000);
    const hugeText = JSON.stringify(hugeState);
    expect(Buffer.byteLength(hugeText, 'utf8')).toBeGreaterThan(350_000);

    expect(DecisionJsonSchema.safeParse(hugeState).success).toBe(true);
    expect(DecisionJsonTextSchema.safeParse(hugeText).success).toBe(true);

    const def = defineDecision({ name: 'huge_decision', questions: baseQuestions });
    const receivedBodies: string[] = [];
    const post = createDecisionHttpTransport('huge-http', {
      baseUrl: 'https://example.test/v1',
      fetch: async (_url, init) => {
        receivedBodies.push(String(init?.body ?? ''));
        return new Response(JSON.stringify(makeValidWireResponse()));
      },
    });
    const adapter: DecisionProviderAdapter = {
      name: 'huge-http',
      async decide(req) {
        const input = validateDecisionRequest(req, 'huge-http');
        const wire = await post(
          { state: input.state, questions: toSystemOneQuestions(input.questions), model: 'mock-1' },
          input,
        );
        const parsed = parseDecisionResponse(wire, input.questions, 'huge-http');
        return { ...parsed, cost: 0.001, costAvailable: true, latencyMs: 1 };
      },
    };
    const budgetTokens: number[] = [];
    const result = await runDecision<typeof baseQuestions>(
      { decision: 'huge_decision', state: hugeState },
      { providers: { 'huge-http': adapter }, defaultProvider: 'huge-http', definitions: [def] },
      {
        secure: (x) => x,
        checkBudget: (tokens) => budgetTokens.push(tokens),
        record: async () => {},
      },
    );
    expect(result.answers.route.choice).toBe('billing');
    expect(budgetTokens[0]).toBeGreaterThan(90_000);
    expect(JSON.parse(receivedBodies[0] ?? '{}').state).toEqual(hugeState);
  });
});

describe('runDecision cache invalidation, hooks.secure boundaries, and failure conditions', () => {
  it('invalidates cached DecisionRegistry when config.definitions array is mutated', async () => {
    const defA = defineDecision({ name: 'alpha', questions: baseQuestions, model: 'model-a' });
    const defB = defineDecision({ name: 'beta', questions: baseQuestions, model: 'model-b' });
    const defAReplaced = defineDecision({
      name: 'alpha',
      questions: baseQuestions,
      model: 'model-a-v2',
    });

    const seenModels: Array<string | undefined> = [];
    const adapter: DecisionProviderAdapter = {
      name: 'mock',
      async decide(req) {
        seenModels.push(req.model);
        return makeSuccessResult('mock');
      },
    };
    const hooks: DecisionRuntimeHooks = {
      secure: (x) => x,
      checkBudget: () => {},
      record: async () => {},
    };
    const definitions: DecisionDefinition[] = [defA];
    const config = { providers: { mock: adapter }, defaultProvider: 'mock', definitions };

    // Populate cache
    await runDecision({ decision: 'alpha', state: 's' }, config, hooks);
    expect(seenModels).toEqual(['model-a']);

    // Mutate: push new definition
    definitions.push(defB);
    await runDecision({ decision: 'beta', state: 's' }, config, hooks);
    expect(seenModels).toEqual(['model-a', 'model-b']);

    // Mutate: replace element at index 0
    definitions[0] = defAReplaced;
    await runDecision({ decision: 'alpha', state: 's' }, config, hooks);
    expect(seenModels).toEqual(['model-a', 'model-b', 'model-a-v2']);

    // Mutate: pop definition
    definitions.pop();
    await expect(runDecision({ decision: 'beta', state: 's' }, config, hooks)).rejects.toThrow(
      /Unknown decision/,
    );

    // Mutate: push duplicate name
    definitions.push(defA);
    await expect(runDecision({ decision: 'alpha', state: 's' }, config, hooks)).rejects.toThrow(
      /Duplicate decision/,
    );
  });

  it('does not cache stale unfrozen hand-crafted definitions', async () => {
    const mutableDef = {
      kind: 'decision' as const,
      name: 'handcrafted',
      questions: baseQuestions,
      model: 'v1',
    };
    const seenModels: Array<string | undefined> = [];
    const adapter: DecisionProviderAdapter = {
      name: 'mock',
      async decide(req) {
        seenModels.push(req.model);
        return makeSuccessResult('mock');
      },
    };
    const hooks: DecisionRuntimeHooks = {
      secure: (x) => x,
      checkBudget: () => {},
      record: async () => {},
    };
    const config = {
      providers: { mock: adapter },
      defaultProvider: 'mock',
      definitions: [mutableDef],
    };

    await runDecision({ decision: 'handcrafted', state: 's' }, config, hooks);
    mutableDef.model = 'v2';
    await runDecision({ decision: 'handcrafted', state: 's' }, config, hooks);
    expect(seenModels).toEqual(['v1', 'v2']);
  });

  it('re-validates and re-serializes whenever hooks.secure replaces or mutates the request', async () => {
    const receivedBodies: string[] = [];
    const post = createDecisionHttpTransport('sec-http', {
      baseUrl: 'https://example.test/v1',
      fetch: async (_url, init) => {
        receivedBodies.push(String(init?.body ?? ''));
        return new Response(JSON.stringify(makeValidWireResponse()));
      },
    });
    const adapter: DecisionProviderAdapter = {
      name: 'sec-http',
      async decide(req) {
        const input = validateDecisionRequest(req, 'sec-http');
        const wire = await post(
          { state: input.state, questions: toSystemOneQuestions(input.questions) },
          input,
        );
        const parsed = parseDecisionResponse(wire, input.questions, 'sec-http');
        return { ...parsed, cost: 0.001, costAvailable: true, latencyMs: 1 };
      },
    };
    const config = { providers: { 'sec-http': adapter }, defaultProvider: 'sec-http' };

    // 1. hooks.secure returns a redacted state object -> HTTP body must contain REDACTED, not original!
    await runDecision({ state: { secret: 'TOP-SECRET-123' }, questions: baseQuestions }, config, {
      secure: (input) => ({ ...input, state: { secret: '[REDACTED]' } }),
      checkBudget: () => {},
      record: async () => {},
    });
    expect(receivedBodies[0]).toContain('[REDACTED]');
    expect(receivedBodies[0]).not.toContain('TOP-SECRET-123');

    // 2. hooks.secure returns invalid new state (NaN / lone surrogate / __proto__) -> rejected before provider
    const invalidHookVariants: Array<(input: Record<string, unknown>) => Record<string, unknown>> =
      [
        (input) => ({ ...input, state: { bad: Number.NaN } }),
        (input) => ({ ...input, state: { bad: '\ud800' } }),
        (input) => ({ ...input, state: JSON.parse('{"__proto__":{"x":1}}') }),
        (input) => {
          input.state = { bad: Number.POSITIVE_INFINITY };
          return input;
        },
        (input) => ({ ...input, model: '   ' }),
        (input) => ({ ...input, timeoutMs: 0 }),
      ];

    for (const secure of invalidHookVariants) {
      const beforeCount = receivedBodies.length;
      await expect(
        runDecision({ state: { ok: true }, questions: baseQuestions }, config, {
          secure,
          checkBudget: () => {},
          record: async () => {},
        }),
      ).rejects.toMatchObject({ kind: 'invalid_request' });
      expect(receivedBodies.length).toBe(beforeCount);
    }

    // 3. In-place nested mutation of frozen request.state inside hooks.secure throws TypeError and never reaches provider
    const beforeCount = receivedBodies.length;
    await expect(
      runDecision({ state: { nested: { value: 'ok' } }, questions: baseQuestions }, config, {
        secure: (input) => {
          (
            (input.state as Record<string, Record<string, unknown>>).nested as Record<
              string,
              unknown
            >
          ).value = Number.NaN;
          return input;
        },
        checkBudget: () => {},
        record: async () => {},
      }),
    ).rejects.toThrow(TypeError);
    expect(receivedBodies.length).toBe(beforeCount);
  });

  it('handles aborted AbortSignal, slow adapter timeout, and dropped connection during runDecision', async () => {
    const records: DecisionCallRecord[] = [];
    const hooks: DecisionRuntimeHooks = {
      secure: (x) => x,
      checkBudget: () => {},
      record: async (rec) => {
        records.push(rec);
      },
    };

    // 1. Mid-flight AbortSignal cancellation
    const controller = new AbortController();
    const cancelPost = createDecisionHttpTransport('net-test', {
      baseUrl: 'https://example.test/v1',
      maxRetries: 0,
      fetch: async () => {
        setTimeout(() => controller.abort('caller-cancelled'), 10);
        return new Promise<Response>(() => undefined);
      },
    });
    const cancelAdapter: DecisionProviderAdapter = {
      name: 'net-test',
      async decide(req) {
        await cancelPost({ state: req.state, questions: toSystemOneQuestions(req.questions) }, req);
        return makeSuccessResult('net-test');
      },
    };
    await expect(
      runDecision(
        { state: { ok: true }, questions: baseQuestions, signal: controller.signal },
        { providers: { 'net-test': cancelAdapter }, defaultProvider: 'net-test' },
        hooks,
      ),
    ).rejects.toMatchObject({ kind: 'cancelled' });
    expect(records.at(-1)).toMatchObject({
      status: 'failed',
      errorMessage: 'Decision provider cancelled',
    });

    // 2. Slow adapter timeout
    const slowPost = createDecisionHttpTransport('net-test', {
      baseUrl: 'https://example.test/v1',
      maxRetries: 0,
      fetch: () => new Promise<Response>(() => undefined),
    });
    const slowAdapter: DecisionProviderAdapter = {
      name: 'net-test',
      async decide(req) {
        await slowPost({ state: req.state, questions: toSystemOneQuestions(req.questions) }, req);
        return makeSuccessResult('net-test');
      },
    };
    await expect(
      runDecision(
        { state: { ok: true }, questions: baseQuestions, timeoutMs: 15 },
        { providers: { 'net-test': slowAdapter }, defaultProvider: 'net-test' },
        hooks,
      ),
    ).rejects.toMatchObject({ kind: 'timeout' });
    expect(records.at(-1)).toMatchObject({
      status: 'failed',
      errorMessage: 'Decision provider timeout',
    });

    // 3. Dropped connection mid-stream
    const dropPost = createDecisionHttpTransport('net-test', {
      baseUrl: 'https://example.test/v1',
      maxRetries: 0,
      fetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(streamController) {
              streamController.enqueue(new TextEncoder().encode('{"partial":'));
              streamController.error(new Error('ECONNRESET'));
            },
          }),
        ),
    });
    const dropAdapter: DecisionProviderAdapter = {
      name: 'net-test',
      async decide(req) {
        await dropPost({ state: req.state, questions: toSystemOneQuestions(req.questions) }, req);
        return makeSuccessResult('net-test');
      },
    };
    await expect(
      runDecision(
        { state: { ok: true }, questions: baseQuestions },
        { providers: { 'net-test': dropAdapter }, defaultProvider: 'net-test' },
        hooks,
      ),
    ).rejects.toMatchObject({ kind: 'network' });
    expect(records.at(-1)).toMatchObject({
      status: 'failed',
      errorMessage: 'Decision provider network',
    });
  });

  it('keeps DecisionProviderError instanceof PlumbusError from @plumbus/core/errors', () => {
    const err = new DecisionProviderError('test', 'invalid_request', 'bad input');
    expect(err).toBeInstanceOf(PlumbusError);
    expect(err.code).toBe('validation');
    expect(err.kind).toBe('invalid_request');
  });
});
