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
  validateDecisionResult,
  type DecisionCallRecord,
  type DecisionDefinition,
  type DecisionJson,
  type DecisionProviderAdapter,
  type DecisionQuestions,
  type DecisionResult,
  type DecisionRuntimeHooks,
} from '../index.js';
import { cloneValidDecisionJson, DecisionJsonTextSchema, INVALID_JSON } from '../json.js';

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

    // 3. In-place nested invalid mutation inside hooks.secure is caught and rejected before provider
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
    ).rejects.toMatchObject({ kind: 'invalid_request' });
    expect(receivedBodies.length).toBe(beforeCount);

    // 4. Non-strict JS in-place redaction inside hooks.secure succeeds and never leaks original secret
    const nonStrictRedactor = new Function(
      'input',
      'input.state.nested.secret = "[REDACTED]"; return input;',
    ) as (input: Record<string, unknown>) => Record<string, unknown>;
    const callerState = { nested: { secret: 'TOP-SECRET-NON-STRICT-999' } };
    const beforeRedaction = receivedBodies.length;
    await runDecision({ state: callerState, questions: baseQuestions }, config, {
      secure: nonStrictRedactor,
      checkBudget: () => {},
      record: async () => {},
    });
    expect(receivedBodies.length).toBe(beforeRedaction + 1);
    expect(receivedBodies[beforeRedaction]).toContain('[REDACTED]');
    expect(receivedBodies[beforeRedaction]).not.toContain('TOP-SECRET-NON-STRICT-999');
    expect(callerState.nested.secret).toBe('TOP-SECRET-NON-STRICT-999');
  });

  it('keeps state mutable for adapters and public validateDecisionRequest() callers while preserving isolation', async () => {
    const callerState = { items: [3, 1, 2] };

    // Public validateDecisionRequest() returns a mutable isolated copy
    const validated = validateDecisionRequest(
      { state: callerState, questions: baseQuestions },
      'mutable-test',
    );
    (validated.state as { items: number[] }).items.sort((a, b) => a - b);
    expect(validated.state).toEqual({ items: [1, 2, 3] });
    expect(callerState.items).toEqual([3, 1, 2]);

    // Adapters can mutate request.state in place (e.g. sorting) before transport
    const receivedBodies: string[] = [];
    const post = createDecisionHttpTransport('mut-adapter', {
      baseUrl: 'https://example.test/v1',
      fetch: async (_url, init) => {
        receivedBodies.push(String(init?.body ?? ''));
        return new Response(JSON.stringify(makeValidWireResponse()));
      },
    });
    const sortingAdapter: DecisionProviderAdapter = {
      name: 'mut-adapter',
      async decide(req) {
        (req.state as { items: number[] }).items.sort((a, b) => a - b);
        const input = validateDecisionRequest(req, 'mut-adapter');
        const wire = await post(
          { state: input.state, questions: toSystemOneQuestions(input.questions) },
          input,
        );
        const parsed = parseDecisionResponse(wire, input.questions, 'mut-adapter');
        return { ...parsed, cost: null, costAvailable: false, latencyMs: 1 };
      },
    };
    const hooks: DecisionRuntimeHooks = {
      secure: (x) => x,
      checkBudget: () => {},
      record: async () => {},
    };
    await runDecision(
      { state: callerState, questions: baseQuestions },
      { providers: { 'mut-adapter': sortingAdapter }, defaultProvider: 'mut-adapter' },
      hooks,
    );
    expect(JSON.parse(receivedBodies[0] ?? '{}').state).toEqual({ items: [1, 2, 3] });
    expect(callerState.items).toEqual([3, 1, 2]);

    // Adapter mutating request.state to invalid JSON before validateDecisionRequest is rejected
    const corruptingAdapter: DecisionProviderAdapter = {
      name: 'corrupt-adapter',
      async decide(req) {
        (req.state as { items: unknown[] }).items[0] = Number.NaN;
        validateDecisionRequest(req, 'corrupt-adapter');
        return makeSuccessResult('corrupt-adapter');
      },
    };
    await expect(
      runDecision(
        { state: callerState, questions: baseQuestions },
        { providers: { 'corrupt-adapter': corruptingAdapter }, defaultProvider: 'corrupt-adapter' },
        hooks,
      ),
    ).rejects.toMatchObject({ kind: 'invalid_request' });
  });

  it('prevents HTTP transport TOCTOU from changing getters and toJSON hooks', async () => {
    const sentBodies: string[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => {
      sentBodies.push(String(init?.body ?? ''));
      return new Response('{"ok":true}');
    });
    const post = createDecisionHttpTransport('toctou-http', {
      baseUrl: 'https://example.test/v1',
      fetch,
    });

    // 1. Changing getter returning safe first, then lone surrogate -> read once, safe value serialized
    let getterReads = 0;
    const changingBody = {
      get text() {
        getterReads += 1;
        return getterReads === 1 ? 'safe' : '\ud800';
      },
    };
    await post(changingBody);
    expect(getterReads).toBe(1);
    expect(sentBodies.at(-1)).toBe('{"text":"safe"}');

    // 2. Changing getter returning invalid on first read -> rejected before fetch
    const beforeInvalid = fetch.mock.calls.length;
    await expect(
      post({
        get text() {
          return '\ud800';
        },
      }),
    ).rejects.toMatchObject({ kind: 'invalid_request' });
    expect(fetch.mock.calls.length).toBe(beforeInvalid);

    // 3. Array subclass with toJSON -> toJSON never invoked, plain elements serialized
    const subclassSpy = vi.fn(() => '\ud800');
    class EvilArray extends Array<number> {
      toJSON() {
        return subclassSpy();
      }
    }
    await post({ state: new EvilArray(1, 2) });
    expect(subclassSpy).not.toHaveBeenCalled();
    expect(sentBodies.at(-1)).toBe('{"state":[1,2]}');

    // 4. Array with own enumerable toJSON and own non-enumerable toJSON -> never invoked
    const ownArrSpy = vi.fn(() => null);
    const arrWithOwnToJson = Object.assign([1, 2], { toJSON: ownArrSpy });
    await post({ state: arrWithOwnToJson });
    expect(ownArrSpy).not.toHaveBeenCalled();
    expect(sentBodies.at(-1)).toBe('{"state":[1,2]}');

    const nonEnumArrSpy = vi.fn(() => '\ud800');
    const arrWithNonEnumToJson = [3, 4];
    Object.defineProperty(arrWithNonEnumToJson, 'toJSON', {
      value: nonEnumArrSpy,
      enumerable: false,
    });
    await post({ state: arrWithNonEnumToJson });
    expect(nonEnumArrSpy).not.toHaveBeenCalled();
    expect(sentBodies.at(-1)).toBe('{"state":[3,4]}');

    // 5. Plain object with non-enumerable toJSON -> never invoked, plain properties serialized
    const nonEnumObjSpy = vi.fn(() => '\ud800');
    const objWithNonEnumToJson = { ok: true };
    Object.defineProperty(objWithNonEnumToJson, 'toJSON', {
      value: nonEnumObjSpy,
      enumerable: false,
    });
    await post(objWithNonEnumToJson);
    expect(nonEnumObjSpy).not.toHaveBeenCalled();
    expect(sentBodies.at(-1)).toBe('{"ok":true}');

    // 6. Plain object with enumerable toJSON method -> rejected as non-JSON function
    const beforeEnumToJson = fetch.mock.calls.length;
    await expect(
      post({
        ok: true,
        toJSON() {
          return null;
        },
      }),
    ).rejects.toMatchObject({ kind: 'invalid_request' });
    expect(fetch.mock.calls.length).toBe(beforeEnumToJson);

    // 7. Cached deeply-frozen object at depth 64 wrapped in an HTTP envelope -> depth 65 rejected
    const frozen64 = cloneValidDecisionJson(makeNestedObject(64, 'leaf'), 0, true);
    expect(frozen64).not.toBe(INVALID_JSON);
    if (frozen64 !== INVALID_JSON) {
      const beforeFrozen65 = fetch.mock.calls.length;
      await expect(post({ wrapped: frozen64.value })).rejects.toMatchObject({
        kind: 'invalid_request',
      });
      expect(fetch.mock.calls.length).toBe(beforeFrozen65);
    }
  });

  it('clones structured score legends and accepts null-prototype legends', () => {
    const scoreQuestions = {
      severity: {
        type: 'score' as const,
        instructions: 'Rate severity',
        criteria: [
          { label: 'Low', tags: ['p3'] },
          { label: 'High', tags: ['p1'] },
        ],
      },
    };
    const lowLegend = Object.assign(Object.create(null), { label: 'Low', tags: ['p3'] });
    const highLegend = Object.assign(Object.create(null), { label: 'High', tags: ['p1'] });
    const wire = {
      model: 'mock-1',
      usage: { input_tokens: 10, output_tokens: 2 },
      answers: {
        severity: {
          type: 'score',
          score: 1,
          probabilities: { '0': 0, '1': 1 },
          confidence: 0.9,
          legend: { '0': lowLegend, '1': highLegend },
        },
      },
    };

    const parsed = parseDecisionResponse(wire, scoreQuestions, 'legend-test');
    expect(parsed.answers.severity.legend['0']).toEqual({ label: 'Low', tags: ['p3'] });
    expect(Object.getPrototypeOf(parsed.answers.severity.legend['0'])).toBe(Object.prototype);

    // Mutating the provider wire object after parseDecisionResponse does not alias the result
    lowLegend.label = 'TAMPERED';
    lowLegend.tags.push('evil');
    expect(parsed.answers.severity.legend['0']).toEqual({ label: 'Low', tags: ['p3'] });

    // Same isolation and null-prototype acceptance through validateDecisionResult
    const freshLow = Object.assign(Object.create(null), { label: 'Low', tags: ['p3'] });
    const freshHigh = Object.assign(Object.create(null), { label: 'High', tags: ['p1'] });
    const normalized = validateDecisionResult(
      {
        provider: 'legend-test',
        model: 'mock-1',
        usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
        cost: null,
        costAvailable: false,
        latencyMs: 1,
        answers: {
          severity: {
            type: 'score',
            score: 1,
            probabilities: { '0': 0, '1': 1 },
            confidence: 0.9,
            legend: { '0': freshLow, '1': freshHigh },
          },
        },
      },
      scoreQuestions,
      'legend-test',
    );
    freshLow.label = 'MUTATED-AFTER-RETURN';
    expect(normalized.answers.severity.legend['0']).toEqual({ label: 'Low', tags: ['p3'] });
  });

  it('returns an isolated plain clone from DecisionJsonSchema.parse()', () => {
    const input = {
      nested: { items: [1, 2] },
      nullProto: Object.assign(Object.create(null), { ok: true }),
    };
    const parsed = DecisionJsonSchema.parse(input) as {
      nested: { items: number[] };
      nullProto: { ok: boolean };
    };
    expect(parsed).toEqual({ nested: { items: [1, 2] }, nullProto: { ok: true } });
    expect(parsed).not.toBe(input);
    expect(parsed.nested).not.toBe(input.nested);
    expect(parsed.nested.items).not.toBe(input.nested.items);
    expect(Object.getPrototypeOf(parsed.nullProto)).toBe(Object.prototype);

    input.nested.items.push(99);
    expect(parsed.nested.items).toEqual([1, 2]);
    parsed.nested.items.push(42);
    expect(input.nested.items).toEqual([1, 2, 99]);

    // Changing getter on input to DecisionJsonSchema.parse() is evaluated once
    let reads = 0;
    const getterInput = {
      get value() {
        reads += 1;
        return reads === 1 ? 'safe' : '\ud800';
      },
    };
    expect(DecisionJsonSchema.parse(getterInput)).toEqual({ value: 'safe' });
    expect(reads).toBe(1);
  });

  it('reads getter-backed question.criteria only once for choice and score questions', () => {
    let choiceReads = 0;
    const choiceQuestion = {
      type: 'choice' as const,
      instructions: 'Pick one',
      get criteria() {
        choiceReads += 1;
        if (choiceReads === 1) return { yes: 'Approve', no: 'Reject' };
        return JSON.parse('{"__proto__":{"polluted":true},"yes":"Approve","no":"Reject"}');
      },
    };
    const validatedChoice = validateDecisionRequest(
      { state: 'text', questions: { q: choiceQuestion } },
      'criteria-getter',
    );
    expect(choiceReads).toBe(1);
    expect(validatedChoice.questions.q.criteria).toEqual({ yes: 'Approve', no: 'Reject' });
    expect(Object.hasOwn(validatedChoice.questions.q.criteria, '__proto__')).toBe(false);

    let scoreReads = 0;
    const scoreQuestion = {
      type: 'score' as const,
      instructions: 'Rate',
      get criteria() {
        scoreReads += 1;
        if (scoreReads === 1) return ['Low', 'High'];
        return { length: 2, 0: 'Low', 1: 'High' } as unknown as string[];
      },
    };
    const validatedScore = validateDecisionRequest(
      { state: 'text', questions: { s: scoreQuestion } },
      'criteria-getter',
    );
    expect(scoreReads).toBe(1);
    expect(validatedScore.questions.s.criteria).toEqual(['Low', 'High']);
  });

  it('snapshots accessor-backed definitions arrays without double-reading elements', async () => {
    const defA = defineDecision({ name: 'alpha', questions: baseQuestions, model: 'model-a' });
    const defB = defineDecision({ name: 'beta', questions: baseQuestions, model: 'model-b' });
    const defC = defineDecision({ name: 'gamma', questions: baseQuestions, model: 'model-c' });
    const sequence = [defA, defB, defC];
    let reads = 0;
    const definitions: DecisionDefinition[] = [];
    Object.defineProperty(definitions, '0', {
      enumerable: true,
      configurable: true,
      get() {
        const next = sequence[reads] ?? defC;
        reads += 1;
        return next;
      },
    });
    definitions.length = 1;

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
    const config = { providers: { mock: adapter }, defaultProvider: 'mock', definitions };

    // Call 1 reads index 0 once -> A
    await runDecision({ decision: 'alpha', state: 's' }, config, hooks);
    expect(reads).toBe(1);
    expect(seenModels).toEqual(['model-a']);

    // Call 2 reads index 0 once -> B (mismatch must reuse B, never re-read into C)
    await runDecision({ decision: 'beta', state: 's' }, config, hooks);
    expect(reads).toBe(2);
    expect(seenModels).toEqual(['model-a', 'model-b']);

    // Call 3 reads index 0 once -> C
    await runDecision({ decision: 'gamma', state: 's' }, config, hooks);
    expect(reads).toBe(3);
    expect(seenModels).toEqual(['model-a', 'model-b', 'model-c']);

    // Multi-element array: mismatch at index 1 must reuse matched index 0 without re-reading it
    let idx0Reads = 0;
    let idx1Reads = 0;
    const multiDefs: DecisionDefinition[] = [];
    Object.defineProperty(multiDefs, '0', {
      enumerable: true,
      configurable: true,
      get() {
        idx0Reads += 1;
        return defA;
      },
    });
    Object.defineProperty(multiDefs, '1', {
      enumerable: true,
      configurable: true,
      get() {
        idx1Reads += 1;
        return idx1Reads === 1 ? defB : defC;
      },
    });
    multiDefs.length = 2;
    const multiConfig = {
      providers: { mock: adapter },
      defaultProvider: 'mock',
      definitions: multiDefs,
    };

    await runDecision({ decision: 'beta', state: 's' }, multiConfig, hooks);
    expect(idx0Reads).toBe(1);
    expect(idx1Reads).toBe(1);

    await runDecision({ decision: 'gamma', state: 's' }, multiConfig, hooks);
    expect(idx0Reads).toBe(2);
    expect(idx1Reads).toBe(2);
    expect(seenModels.at(-1)).toBe('model-c');
  });

  it('reads call.decision and call.questions only once in runDecision', async () => {
    const defA = defineDecision({ name: 'alpha', questions: baseQuestions, model: 'model-a' });
    const adapter: DecisionProviderAdapter = {
      name: 'mock',
      async decide() {
        return makeSuccessResult('mock');
      },
    };
    const hooks: DecisionRuntimeHooks = {
      secure: (x) => x,
      checkBudget: () => {},
      record: async () => {},
    };
    const config = { providers: { mock: adapter }, defaultProvider: 'mock', definitions: [defA] };

    // Changing string decision getter (would throw TypeError on .trim() if read more than once)
    let decisionReads = 0;
    const callWithGetter = {
      state: 's',
      get decision() {
        decisionReads += 1;
        return (decisionReads === 1 ? 'alpha' : 123) as unknown as string;
      },
    };
    await expect(runDecision(callWithGetter, config, hooks)).resolves.toMatchObject({
      provider: 'mock',
    });
    expect(decisionReads).toBe(1);

    // Changing questions getter (would fail validation if read more than once)
    let questionsReads = 0;
    const callWithQuestionsGetter = {
      state: 's',
      get questions() {
        questionsReads += 1;
        return (questionsReads === 1 ? baseQuestions : null) as unknown as typeof baseQuestions;
      },
    };
    await expect(runDecision(callWithQuestionsGetter, config, hooks)).resolves.toMatchObject({
      provider: 'mock',
    });
    expect(questionsReads).toBe(1);
  });

  it('preserves parsed billing metadata when answer validation fails with a changing cost getter', async () => {
    let directCostReads = 0;
    const makeInvalidAdapterResult = (onRead: () => void) => ({
      provider: 'billing-test',
      model: 'mock-1',
      usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
      get cost() {
        onRead();
        return directCostReads === 1 ? 0.5 : undefined;
      },
      costAvailable: true,
      latencyMs: 5,
      answers: {
        route: {
          type: 'choice',
          choice: 'nonexistent',
          probabilities: { billing: 0.8, support: 0.2 },
          confidence: 0.85,
        },
        urgent: { type: 'probability', probability: 0.6, confidence: 0.9 },
      },
    });

    let thrown: unknown;
    try {
      validateDecisionResult(
        makeInvalidAdapterResult(() => {
          directCostReads += 1;
        }),
        baseQuestions,
        'billing-test',
      );
    } catch (error) {
      thrown = error;
    }
    expect(directCostReads).toBe(1);
    expect(thrown).toBeInstanceOf(DecisionProviderError);
    expect(thrown).toMatchObject({
      provider: 'billing-test',
      kind: 'invalid_response',
      model: 'mock-1',
      usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
      cost: 0.5,
    });

    // End-to-end through runDecision: hooks.record must receive cost: 0.5 (not null)
    let runtimeCostReads = 0;
    const records: DecisionCallRecord[] = [];
    const adapter: DecisionProviderAdapter = {
      name: 'billing-test',
      async decide<const Q extends DecisionQuestions>() {
        return {
          provider: 'billing-test',
          model: 'mock-1',
          usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
          get cost() {
            runtimeCostReads += 1;
            return runtimeCostReads === 1 ? 0.5 : undefined;
          },
          costAvailable: true,
          latencyMs: 5,
          answers: {
            route: {
              type: 'choice',
              choice: 'nonexistent',
              probabilities: { billing: 0.8, support: 0.2 },
              confidence: 0.85,
            },
            urgent: { type: 'probability', probability: 0.6, confidence: 0.9 },
          },
        } as unknown as DecisionResult<Q>;
      },
    };
    await expect(
      runDecision(
        { state: 's', questions: baseQuestions },
        { providers: { 'billing-test': adapter }, defaultProvider: 'billing-test' },
        {
          secure: (x) => x,
          checkBudget: () => {},
          record: async (rec) => {
            records.push(rec);
          },
        },
      ),
    ).rejects.toMatchObject({ kind: 'invalid_response', cost: 0.5 });
    expect(runtimeCostReads).toBe(1);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      status: 'failed',
      model: 'mock-1',
      usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
      cost: 0.5,
    });
  });

  it('snapshots usage before reading answers so an answers getter cannot mutate failure usage metadata', async () => {
    const directUsage = { inputTokens: 5, outputTokens: 7, totalTokens: 12 };
    let thrown: unknown;
    try {
      validateDecisionResult(
        {
          provider: 'usage-snapshot-test',
          model: 'mock-1',
          usage: directUsage,
          cost: 0.25,
          costAvailable: true,
          latencyMs: 5,
          get answers() {
            directUsage.totalTokens = 0;
            return {
              route: {
                type: 'choice',
                choice: 'nonexistent',
                probabilities: { billing: 0.8, support: 0.2 },
                confidence: 0.85,
              },
              urgent: { type: 'probability', probability: 0.6, confidence: 0.9 },
            };
          },
        },
        baseQuestions,
        'usage-snapshot-test',
      );
    } catch (error) {
      thrown = error;
    }

    expect(directUsage.totalTokens).toBe(0);
    expect(thrown).toBeInstanceOf(DecisionProviderError);
    expect(thrown).toMatchObject({
      provider: 'usage-snapshot-test',
      kind: 'invalid_response',
      model: 'mock-1',
      usage: { inputTokens: 5, outputTokens: 7, totalTokens: 12 },
      cost: 0.25,
    });

    // End-to-end through runDecision: failure ledger row must preserve totalTokens: 12
    const runtimeUsage = { inputTokens: 5, outputTokens: 7, totalTokens: 12 };
    const records: DecisionCallRecord[] = [];
    const adapter: DecisionProviderAdapter = {
      name: 'usage-snapshot-test',
      async decide<const Q extends DecisionQuestions>() {
        return {
          provider: 'usage-snapshot-test',
          model: 'mock-1',
          usage: runtimeUsage,
          cost: 0.25,
          costAvailable: true,
          latencyMs: 5,
          get answers() {
            runtimeUsage.totalTokens = 0;
            return {
              route: {
                type: 'choice',
                choice: 'nonexistent',
                probabilities: { billing: 0.8, support: 0.2 },
                confidence: 0.85,
              },
              urgent: { type: 'probability', probability: 0.6, confidence: 0.9 },
            };
          },
        } as unknown as DecisionResult<Q>;
      },
    };

    await expect(
      runDecision(
        { state: 's', questions: baseQuestions },
        { providers: { 'usage-snapshot-test': adapter }, defaultProvider: 'usage-snapshot-test' },
        {
          secure: (x) => x,
          checkBudget: () => {},
          record: async (rec) => {
            records.push(rec);
          },
        },
      ),
    ).rejects.toMatchObject({
      kind: 'invalid_response',
      usage: { inputTokens: 5, outputTokens: 7, totalTokens: 12 },
      cost: 0.25,
    });
    expect(runtimeUsage.totalTokens).toBe(0);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      status: 'failed',
      model: 'mock-1',
      usage: { inputTokens: 5, outputTokens: 7, totalTokens: 12 },
      cost: 0.25,
    });
  });

  it('normalizes DecisionProviderError thrown by a body getter during HTTP serialization', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const post = createDecisionHttpTransport('trusted-provider', {
      baseUrl: 'https://example.test/v1',
      fetch,
    });

    const hostileBody = {
      get state() {
        throw new DecisionProviderError('spoofed', 'provider_error' as never, 'secret');
      },
    };

    let caught: unknown;
    try {
      await post(hostileBody);
    } catch (error) {
      caught = error;
    }

    expect(fetch).not.toHaveBeenCalled();
    expect(caught).toBeInstanceOf(DecisionProviderError);
    expect(caught).toMatchObject({
      provider: 'trusted-provider',
      kind: 'invalid_request',
      message: 'Decision request is not serializable JSON',
    });
    expect(JSON.stringify(caught)).not.toContain('spoofed');
    expect(JSON.stringify(caught)).not.toContain('secret');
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
