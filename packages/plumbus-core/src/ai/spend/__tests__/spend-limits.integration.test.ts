import {
  createDecisionHttpTransport,
  parseDecisionResponse,
  validateDecisionRequest,
} from '@plumbus/ai-decision';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { definePrompt } from '../../../define/definePrompt.js';
import { AIBudgetExceededError } from '../../../errors/index.js';
import { startPostgres } from '../../../flows/__tests__/postgres-fixture.js';
import { type AIServiceConfig, createAIService, singleProviderConfig } from '../../ai-service.js';
import { PromptRegistry } from '../../prompt-registry.js';
import {
  type AIProviderAdapter,
  createAnthropicAdapter,
  createOpenAIAdapter,
  ProviderAPIError,
  type ProviderResponse,
} from '../../provider.js';
import { createRAGPipeline } from '../../rag/index.js';
import {
  type AISpendCall,
  type AISpendLimit,
  aiSpendReservationTable,
  aiSpendTable,
  createPostgresSpendLimiter,
  type PostgresSpendLimiterOptions,
  sweepAISpendReservations,
  withSpendLimits,
} from '../index.js';

let pg: Awaited<ReturnType<typeof startPostgres>>;
beforeAll(async () => {
  pg = await startPostgres();
  const statements = await generateMigration(
    generateDrizzleJson({}),
    generateDrizzleJson({ aiSpendTable, aiSpendReservationTable }),
  );
  for (const statement of statements) await pg.sql.unsafe(statement);
}, 30_000);
afterAll(async () => {
  await pg?.close();
});
beforeEach(async () => {
  await pg.sql.unsafe('TRUNCATE plumbus_ai_spend, plumbus_ai_spend_reservation');
});
const trackedClients: ReturnType<typeof pg.connect>[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  const toClose = trackedClients.splice(0);
  await Promise.all(toClose.map((c) => c.sql.end()));
});

const call: AISpendCall = { provider: 'scripted', model: 'm', operation: 'generate' };
const total = (usd: number | string, extra: Partial<AISpendLimit> = {}): AISpendLimit => ({
  name: 'total',
  usd,
  window: 'total',
  ...extra,
});
/** A limiter of its own connection and memory, like another process or a restart. */
function limiterWith(limits: AISpendLimit[], options: Partial<PostgresSpendLimiterOptions> = {}) {
  const conn = pg.connect({ max: 4 });
  trackedClients.push(conn);
  return createPostgresSpendLimiter(conn.db, { limits, ...options });
}
const usd = (value: string | undefined) => Number(value);
async function held() {
  const rows = await pg.sql`
    SELECT status, max_usd, actual_usd, model, operation, run_id
    FROM plumbus_ai_spend_reservation ORDER BY created_at, id`;
  return rows.map((row) => row);
}
async function summary(limits: AISpendLimit[], context: Partial<AISpendCall> = {}) {
  const status = await limiterWith(limits).status(context);
  return status.map((row) => [
    row.limit,
    usd(row.spentUsd),
    usd(row.reservedUsd),
    usd(row.availableUsd),
  ]);
}

describe('createPostgresSpendLimiter', () => {
  it('lets exactly one of two workers reserve 60 of 100, then frees what was not spent', async () => {
    const limits = [total(100)];
    const attempts = await Promise.allSettled([
      limiterWith(limits).reserve(call, 60),
      limiterWith(limits).reserve(call, 60),
    ]);
    const winners = attempts.filter((attempt) => attempt.status === 'fulfilled');
    expect(winners).toHaveLength(1);
    expect(attempts.find((attempt) => attempt.status === 'rejected')).toMatchObject({
      reason: { name: 'AIBudgetExceededError', metadata: { limit: 'total' } },
    });

    const id = winners[0]?.value as string;
    const restarted = limiterWith(limits);
    expect(await restarted.settle(id, 37)).toBe(true);
    expect(await summary(limits)).toEqual([['total', 37, 0, 63]]);
    expect(await restarted.settle(id, 37)).toBe(false);
    expect(await restarted.release(id)).toBe(false);
    expect(await summary(limits)).toEqual([['total', 37, 0, 63]]);
  });

  it('never exceeds a limit under many concurrent calls over several limits', async () => {
    const limits = [
      total(1),
      total('10', { name: 'tenant', scope: 'tenant', window: 'day' }),
      total('10', { name: 'month', window: 'month', timezone: 'Asia/Jerusalem' }),
    ];
    const workers = [limiterWith(limits), limiterWith(limits), limiterWith([...limits].reverse())];
    const results = await Promise.allSettled(
      Array.from({ length: 30 }, (_, i) =>
        workers[i % 3]?.reserve({ ...call, tenantId: `t${i % 2}` }, '0.07'),
      ),
    );
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(14);
    expect(
      results.every(
        (result) => result.status === 'fulfilled' || result.reason instanceof AIBudgetExceededError,
      ),
    ).toBe(true);
    expect((await summary([total(1)]))[0]?.[2]).toBeCloseTo(0.98, 10);
  });

  it('never deadlocks under concurrent reserve() and record() across fresh tenant and shared limits', async () => {
    const limits = [
      total(100),
      total('100', { name: 'tenant', scope: 'tenant', window: 'day' }),
      total('100', { name: 'month', window: 'month', timezone: 'Asia/Jerusalem' }),
    ];
    const clients: ReturnType<typeof pg.connect>[] = [];
    const makeOwnedLimiter = (l: AISpendLimit[]) => {
      const conn = pg.connect({ max: 2 });
      clients.push(conn);
      return createPostgresSpendLimiter(conn.db, { limits: l });
    };
    try {
      // Pre-seed only the shared month limit so concurrent workers race on missing tenant/total rows
      await makeOwnedLimiter([limits[2] as AISpendLimit]).record(call, '0.01');

      const workers = Array.from({ length: 6 }, (_, i) =>
        makeOwnedLimiter(i % 2 === 0 ? limits : [...limits].reverse()),
      );
      const results = await Promise.allSettled(
        Array.from({ length: 36 }, (_, i) => {
          const w = workers[i % workers.length] as ReturnType<typeof makeOwnedLimiter>;
          const ctx = { ...call, tenantId: `fresh-${i % 3}` };
          return i % 2 === 0 ? w.reserve(ctx, '0.05') : w.record(ctx, '0.02');
        }),
      );

      expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
      const finalStatus = await summary([limits[0] as AISpendLimit]);
      expect(finalStatus[0]?.[1]).toBeCloseTo(0.36, 10);
      expect(finalStatus[0]?.[2]).toBeCloseTo(0.9, 10);
    } finally {
      await Promise.all(clients.map((c) => c.sql.end()));
    }
  });

  it('re-ensures truncated known keys even when another limit key in the same call is unknown', async () => {
    const tightLimits = [total(1), total(10, { name: 'tenant', scope: 'tenant', window: 'day' })];
    const reused = limiterWith(tightLimits);
    await reused.reserve({ ...call, tenantId: 'warm-a' }, '0.10');
    await pg.sql.unsafe('TRUNCATE plumbus_ai_spend, plumbus_ai_spend_reservation');

    const afterTruncate = await Promise.allSettled([
      reused.reserve({ ...call, tenantId: 'fresh-b' }, '0.75'),
      reused.reserve({ ...call, tenantId: 'fresh-c' }, '0.75'),
    ]);
    expect(afterTruncate.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(
      afterTruncate.filter(
        (r) => r.status === 'rejected' && r.reason instanceof AIBudgetExceededError,
      ),
    ).toHaveLength(1);
    expect((await summary([total(1)]))[0]?.[2]).toBeCloseTo(0.75, 10);
  });

  it('changes no limit when one refuses', async () => {
    const limits = [total(100), total(5, { name: 'run', scope: 'run' })];
    const limiter = limiterWith(limits);
    await expect(limiter.reserve({ ...call, runId: 'r1' }, 6)).rejects.toThrow('limit "run"');
    expect(await summary(limits, { runId: 'r1' })).toEqual([
      ['run', 0, 0, 5],
      ['total', 0, 0, 100],
    ]);
    // Another run has its own amount; a call outside any run has no run limit.
    await limiter.reserve({ ...call, runId: 'r2' }, 5);
    await limiter.reserve(call, 6);
  });

  it('turns a reservation into at most one call', async () => {
    const limits = [total(100)];
    const id = await limiterWith(limits).reserve(call, 1);
    const sent = await Promise.all([
      limiterWith(limits).dispatch(id),
      limiterWith(limits).dispatch(id),
    ]);
    expect(sent.sort()).toEqual([false, true]);
  });

  it('gives back what a dead worker never sent, and keeps what it may have sent', async () => {
    const limits = [total(10)];
    const dead = limiterWith(limits);
    const neverSent = await dead.reserve(call, 6);
    const maybeSent = await dead.reserve(call, 4);
    await dead.dispatch(maybeSent);
    await expect(limiterWith(limits).reserve(call, 5)).rejects.toThrow(AIBudgetExceededError);

    const later = limiterWith(limits, { undispatchedTimeoutMs: 1 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await later.dispatch(await later.reserve(call, 5));
    expect(await dead.dispatch(neverSent)).toBe(false);
    await expect(later.reserve(call, 2)).rejects.toThrow(AIBudgetExceededError);

    expect((await later.listUnsettled()).map((row) => row.id)).toEqual([
      maybeSent,
      expect.any(String),
    ]);
    expect(await later.release(maybeSent)).toBe(true);
    expect(await later.listUnsettled()).toHaveLength(1);
    await later.reserve(call, 5);
  });

  it.each([
    ['ahead of', 3_600_000],
    ['behind', -3_600_000],
  ])('does not depend on the clock of a worker %s the database', async (_name, skewMs) => {
    const limits = [total(10)];
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + skewMs });
    try {
      const limiter = limiterWith(limits, { undispatchedTimeoutMs: 60_000 });
      const sent = await limiter.reserve(call, 4);
      await limiter.dispatch(sent);
      expect((await limiter.listUnsettled()).map((row) => row.id)).toEqual([sent]);
      // Another worker's fresh reservation is not taken for an abandoned one, an old one is.
      const fresh = await limiter.reserve(call, 6);
      await expect(limiter.reserve(call, 1)).rejects.toThrow(AIBudgetExceededError);
      await pg.sql`UPDATE plumbus_ai_spend_reservation SET created_at = now() - interval '2 minutes' WHERE id = ${fresh}`;
      await limiter.reserve(call, 1);
      expect(await limiter.dispatch(fresh)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts a new day at zero and settles a call against the day it began', async () => {
    const daily = [total(10, { name: 'daily', window: 'day' })];
    const id = await limiterWith(daily).reserve(call, 10);
    await pg.sql`
      UPDATE plumbus_ai_spend
      SET limit_key = replace(limit_key, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD'), '2020-01-01')`;
    await pg.sql`
      UPDATE plumbus_ai_spend_reservation
      SET limit_keys = replace(limit_keys::text, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD'), '2020-01-01')::jsonb`;
    expect(await summary(daily)).toEqual([['daily', 0, 0, 10]]);
    await limiterWith(daily).settle(id, 3);
    expect(await summary(daily)).toEqual([['daily', 0, 0, 10]]);
    const [old] = await pg.sql`SELECT spent_usd, reserved_usd FROM plumbus_ai_spend`;
    expect(old).toEqual({ spent_usd: '3.0000000000', reserved_usd: '0.0000000000' });
  });

  it('sweeps ended reservations and keeps the totals', async () => {
    const limits = [total(10)];
    const limiter = limiterWith(limits);
    await limiter.settle(await limiter.reserve(call, 1), 1);
    await limiter.dispatch(await limiter.reserve(call, 1));
    expect(await sweepAISpendReservations(pg.db, new Date(Date.now() + 1000))).toBe(1);
    expect(await summary(limits)).toEqual([['total', 1, 1, 8]]);
  });

  it.each([
    [{ limits: [] }],
    [{ limits: [total(-1)] }],
    [{ limits: [total('ten')] }],
    [{ limits: [total(1), total(2)] }],
    [{ limits: [total(1, { timezone: 'Mars/Base' })] }],
  ])('refuses invalid limits: %j', (options) => {
    expect(() => createPostgresSpendLimiter(pg.db, options)).toThrow();
  });
});

const usage = { inputTokens: 1_000, outputTokens: 100, totalTokens: 1_100 };
/** $1 per output token and nothing for input, so a call's maximum is its maxTokens in USD. */
const price = () => ({ inputPerMTok: 0, outputPerMTok: 1e6 });
type Step = Partial<ProviderResponse> | Error;

function scripted(steps: Step[], extra: Partial<AIProviderAdapter> = {}) {
  const sent: string[] = [];
  const next = async (kind: string) => {
    const step = steps[sent.length] ?? steps.at(-1);
    sent.push(kind);
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (step instanceof Error) throw step;
    return { content: 'ok', model: 'm', usage, finishReason: 'stop', ...step };
  };
  const adapter: AIProviderAdapter = {
    name: 'scripted',
    reportsRetries: true,
    complete: () => next('complete') as Promise<ProviderResponse>,
    async *stream() {
      const response = await next('stream');
      yield { type: 'content_delta', delta: response.content };
      yield { type: 'done', usage: response.usage, cost: response.cost, finishReason: 'stop' };
    },
    embed: async () => {
      sent.push('embed');
      return { embeddings: [[1]], model: 'm', usage: { totalTokens: 10 } };
    },
    ...extra,
  };
  return { adapter, sent };
}

function promptsWith(maxTokens: number | undefined) {
  const registry = new PromptRegistry();
  registry.register(
    definePrompt({
      name: 'answer',
      domain: 'test',
      description: 'Answer',
      input: z.object({}),
      output: z.object({ a: z.string(), b: z.number() }),
      model: { name: 'm', ...(maxTokens ? { maxTokens } : {}) },
    }),
  );
  return registry;
}

function serviceWith(
  adapter: AIProviderAdapter,
  limits: AISpendLimit[],
  options: Partial<PostgresSpendLimiterOptions> & { maxTokens?: number } = {},
  extra: Partial<AIServiceConfig> = {},
) {
  const { maxTokens = 60, ...limiterOptions } = options;
  return createAIService(
    singleProviderConfig(adapter, {
      defaultModel: 'm',
      promptRegistry: promptsWith(maxTokens || undefined),
      spendLimiter: limiterWith(limits, { price, ...limiterOptions }),
      ...extra,
    }),
  );
}
const valid = '{"a":"x","b":1}';
const ask = (service: ReturnType<typeof serviceWith>) =>
  service.generate({ prompt: 'answer', input: {} });

describe('ctx.ai under hard limits', () => {
  it('sends one of five simultaneous calls, across processes and after a restart', async () => {
    const { adapter, sent } = scripted([{ content: valid, cost: 60 }]);
    const limits = [total(100)];
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => ask(serviceWith(adapter, limits))),
    );
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(sent).toHaveLength(1);
    await expect(ask(serviceWith(adapter, limits))).rejects.toThrow('has $40.0000000000 left');
    expect(sent).toHaveLength(1);
    expect(await summary(limits)).toEqual([['total', 60, 0, 40]]);
  });

  it('reserves every validation retry by itself', async () => {
    const { adapter, sent } = scripted([
      { content: '{}', cost: 30 },
      { content: valid, cost: 30 },
    ]);
    const service = serviceWith(adapter, [total(80)]);
    // The first answer costs 30, which leaves 50: too little for a second call of up to 60.
    await expect(ask(service)).rejects.toThrow(AIBudgetExceededError);
    expect(sent).toHaveLength(1);
    await ask(serviceWith(scripted([{ content: valid, cost: 1 }]).adapter, [total(200)]));
  });

  it('refuses a call without a known price or without a maximum, before sending it', async () => {
    const { adapter, sent } = scripted([{ content: valid }]);
    await expect(ask(serviceWith(adapter, [total(100)], { price: undefined }))).rejects.toThrow(
      'no known price',
    );
    await expect(ask(serviceWith(adapter, [total(100)], { maxTokens: 0 }))).rejects.toThrow(
      'no maxTokens',
    );
    expect(sent).toEqual([]);
    expect(await held()).toEqual([]);

    const seen: Array<number | undefined> = [];
    const capped = {
      ...adapter,
      complete: (request: Parameters<AIProviderAdapter['complete']>[0]) => {
        seen.push(request.maxTokens);
        return adapter.complete(request);
      },
    };
    await ask(serviceWith(capped, [total(100)], { maxTokens: 0, defaultMaxOutputTokens: 7 }));
    expect(seen).toEqual([7]);
  });

  it('computes the cost when the provider reports none, or 0 for a model it cannot price', async () => {
    for (const cost of [undefined, 0]) {
      await pg.sql.unsafe('TRUNCATE plumbus_ai_spend, plumbus_ai_spend_reservation');
      const { adapter } = scripted([
        { content: valid, cost, usage: { inputTokens: 5, outputTokens: 7, totalTokens: 12 } },
      ]);
      await ask(serviceWith(adapter, [total(100)]));
      expect(await summary([total(100)])).toEqual([['total', 7, 0, 93]]);
    }
  });

  it.each([
    ['a dropped connection', new TypeError('terminated'), 'dispatched'],
    ['a timeout', new DOMException('timed out', 'TimeoutError'), 'dispatched'],
    ['a gateway timeout', apiError(504), 'dispatched'],
    ['a refused connection', refusedConnection(), 'released'],
    ['a provider error', apiError(500), 'released'],
    ['a rate limit', apiError(429), 'released'],
  ])('after %s the reservation is %s', async (_name, error, status) => {
    const { adapter } = scripted([error]);
    await expect(ask(serviceWith(adapter, [total(100)]))).rejects.toThrow();
    expect(await held()).toMatchObject([{ status }]);
    expect((await summary([total(100)]))[0]?.[2]).toBe(status === 'released' ? 0 : 60);
  });

  it('settles a stream when it ends and holds one that was cut off', async () => {
    const limits = [total(200)];
    const { adapter } = scripted([{ content: valid, cost: 5 }]);
    const service = serviceWith(adapter, limits);
    for await (const _event of service.streamGenerate({ prompt: 'answer', input: {} })) {
      // drain
    }
    expect(await summary(limits)).toEqual([['total', 5, 0, 195]]);
    for await (const _event of service.streamGenerate({ prompt: 'answer', input: {} })) break;
    expect(await summary(limits)).toEqual([['total', 5, 60, 135]]);
  });

  it('reserves the non-streaming fallback of an invalid stream separately', async () => {
    const { adapter, sent } = scripted([
      { content: '{}', cost: 5 },
      { content: valid, cost: 6 },
    ]);
    const limits = [total(200)];
    const service = serviceWith(adapter, limits);
    for await (const _event of service.streamGenerate({ prompt: 'answer', input: {} })) {
      // drain
    }
    expect(sent).toEqual(['stream', 'complete']);
    expect(await summary(limits)).toEqual([['total', 11, 0, 189]]);
  });

  it('covers extract, classify and retrieval embeddings', async () => {
    const limits = [total(100_000)];
    const { adapter } = scripted([{ content: '["x"]', cost: 1 }]);
    const options = { defaultMaxOutputTokens: 10 };
    await serviceWith(adapter, limits, options).classify({ text: 't', labels: ['x'] });
    await serviceWith(scripted([{ content: valid, cost: 1 }]).adapter, limits, options).extract({
      text: 't',
      schema: z.object({ a: z.string(), b: z.number() }),
    });
    const vectorStore = {
      insert: async () => {},
      search: async () => [],
      deleteByDocumentId: async () => {},
    };
    const embedPrice = () => ({ inputPerMTok: 1e6, outputPerMTok: 0 });
    const ragPipeline = createRAGPipeline({ provider: adapter, vectorStore });
    await serviceWith(adapter, limits, { price: embedPrice }, { ragPipeline }).retrieve({
      query: 'q',
    });
    expect(
      (await held()).map((row) => [row.operation, row.status, Number(row.actual_usd)]),
    ).toEqual([
      ['classify', 'settled', 1],
      ['extract', 'settled', 1],
      ['embed', 'settled', 10],
    ]);
    const { supportsProviderGuard: _guard, ...custom } = ragPipeline;
    await expect(
      serviceWith(adapter, limits, {}, { ragPipeline: custom }).retrieve({ query: 'q' }),
    ).rejects.toThrow('outside the hard spending limits');
  });

  it('covers decision providers, which need a price of their own', async () => {
    const limits = [total(10)];
    const decide = vi.fn(async () => ({
      answers: { ok: { type: 'probability' as const, probability: 0.9 } },
      provider: 'jev',
      model: 'j',
      usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 },
      cost: 0.5,
      costAvailable: true,
      latencyMs: 1,
    }));
    const decisions = {
      providers: { jev: { name: 'jev', reportsRetries: true, decide } },
      defaultProvider: 'jev',
    };
    const questions = { ok: { type: 'probability' as const, instructions: 'Is it ok?' } };
    const run = (priced: PostgresSpendLimiterOptions['price']) =>
      serviceWith(
        scripted([]).adapter,
        limits,
        { price: priced },
        {
          decisions: decisions as never,
        },
      ).decide({ state: { a: 1 }, questions });
    await expect(run(() => undefined)).rejects.toThrow('no known price for decision provider');
    await expect(run(price)).rejects.toThrow('maxUsdPerCall');
    expect(decide).not.toHaveBeenCalled();
    await run(() => ({ maxUsdPerCall: 2 }));
    expect(await summary(limits)).toEqual([['total', 0.5, 0, 9.5]]);
  });

  it('counts speech recorded after the fact, and binds calls to tenant, actor and run', async () => {
    const limits = [total(100), total(100, { name: 'run', scope: 'run' })];
    const { adapter } = scripted([{ content: valid, cost: 2 }]);
    const service = serviceWith(adapter, limits).withContext?.({ tenantId: 't', runId: 'r1' });
    if (!service) throw new Error('withContext');
    await ask(service);
    await service.recordProviderCost(
      {
        model: 'stt',
        provider: 'soniox',
        operation: 'transcribe',
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        cost: 3,
        latencyMs: 1,
      },
      undefined,
    );
    expect(await summary(limits, { runId: 'r1' })).toEqual([
      ['run', 5, 0, 95],
      ['total', 5, 0, 95],
    ]);
    expect(await held()).toMatchObject([{ run_id: 'r1' }]);
  });

  it('returns the answer when settling fails, and keeps the amount held', async () => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    const limiter = limiterWith([total(100)], { price });
    const { adapter } = scripted([{ content: valid, cost: 1 }]);
    const service = serviceWith(
      adapter,
      [total(100)],
      {},
      {
        spendLimiter: { ...limiter, settle: () => Promise.reject(new Error('database gone')) },
      },
    );
    expect(await ask(service)).toEqual({ a: 'x', b: 1 });
    expect(stderr).toHaveBeenCalledOnce();
    expect(await summary([total(100)])).toEqual([['total', 0, 60, 40]]);
  });
});

describe('built-in adapters', () => {
  const completion = {
    choices: [{ message: { content: valid }, finish_reason: 'stop' }],
    model: 'gpt-6.2-sol',
    usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
  };
  const respond = (...statuses: number[]) => {
    const fetchMock = vi.fn(async () => {
      const status = statuses.shift() ?? 200;
      return new Response(status === 200 ? JSON.stringify(completion) : 'error', {
        status,
        headers: { 'retry-after': '0' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  };
  const openai = (limits: AISpendLimit[]) =>
    createAIService(
      singleProviderConfig(createOpenAIAdapter({ apiKey: 'test' }), {
        defaultModel: 'gpt-4.1',
        spendLimiter: limiterWith(limits, { defaultMaxOutputTokens: 1_000 }),
      }),
    ).generate({ prompt: 'hello', input: {} });

  it('uses the catalog price, and holds a retried attempt that may have been billed', async () => {
    const fetchMock = respond(504, 429, 200);
    await openai([total(100)]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    // The 504 stays held; the 429 was not billed, so its reservation served the last attempt.
    expect((await held()).map((row) => row.status).sort()).toEqual(['dispatched', 'settled']);
    const [row] = await summary([total(100)]);
    expect(row?.[1]).toBeGreaterThan(0);
    expect(row?.[1]).toBeLessThan(0.01);
  });

  it('stops retrying when the limit has no room for another attempt', async () => {
    const [max] = await (async () => {
      respond(200);
      await openai([total(100)]);
      const rows = await held();
      await pg.sql.unsafe('TRUNCATE plumbus_ai_spend, plumbus_ai_spend_reservation');
      return rows.map((row) => Number(row.max_usd));
    })();
    const fetchMock = respond(504, 200);
    await expect(openai([total((max ?? 0) * 1.5)])).rejects.toThrow(AIBudgetExceededError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

function apiError(statusCode: number): Error {
  return new ProviderAPIError({
    providerName: 'scripted',
    message: `status ${statusCode}`,
    retryable: true,
    attempts: 1,
    statusCode,
  });
}
function refusedConnection(): Error {
  return new TypeError('fetch failed', {
    cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }),
  });
}

/** Server-sent events, then a clean end of the connection. */
function sse(...events: [string, unknown][]): Response {
  const text = events
    .map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    .join('');
  return new Response(text, { headers: { 'content-type': 'text/event-stream' } });
}
const drain = async (events: AsyncIterable<{ type: string }>) => {
  const types: string[] = [];
  for await (const event of events) types.push(event.type);
  return types;
};

describe('costs that are not known stay held', () => {
  const start = {
    message: { usage: { input_tokens: 100, output_tokens: 1 } },
  };
  const text = { delta: { type: 'text_delta', text: 'hi' } };
  const end = { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 50 } };
  const anthropic = (limits: AISpendLimit[]) =>
    createAIService(
      singleProviderConfig(createAnthropicAdapter({ apiKey: 'test' }), {
        defaultModel: 'claude-sonnet-4-5',
        spendLimiter: limiterWith(limits, { defaultMaxOutputTokens: 1_000 }),
      }),
    ).streamGenerate({ prompt: 'hello', input: {} });

  it('a stream whose connection closes before the final usage', async () => {
    vi.stubGlobal('fetch', async () =>
      sse(['message_start', start], ['content_block_delta', text]),
    );
    await drain(anthropic([total(100)])).catch(() => undefined);
    expect(await held()).toMatchObject([{ status: 'dispatched', actual_usd: null }]);
  });

  it.each([
    [
      'the output',
      [
        ['message_start', start],
        ['message_delta', { delta: end.delta }],
      ],
    ],
    ['the input', [['message_delta', end]]],
    [
      'an input count that is null',
      [
        ['message_start', { message: { usage: { input_tokens: null, output_tokens: 1 } } }],
        ['message_delta', end],
      ],
    ],
  ] as [
    string,
    [string, unknown][],
  ][])('a stream that ends without usage for %s', async (_name, events) => {
    vi.stubGlobal('fetch', async () => sse(...events));
    await drain(anthropic([total(100)])).catch(() => undefined);
    expect(await held()).toMatchObject([{ status: 'dispatched', actual_usd: null }]);
  });

  it.each([
    ['null', { input_tokens: null, output_tokens: 50 }],
    ['missing', { input_tokens: 100 }],
  ])('an Anthropic answer in which a count is %s', async (_name, usage) => {
    vi.stubGlobal('fetch', async () =>
      Response.json({
        content: [{ type: 'text', text: 'hi' }],
        model: 'claude-sonnet-4-5',
        stop_reason: 'end_turn',
        usage,
      }),
    );
    await createAIService(
      singleProviderConfig(createAnthropicAdapter({ apiKey: 'test' }), {
        defaultModel: 'claude-sonnet-4-5',
        spendLimiter: limiterWith([total(100)], { defaultMaxOutputTokens: 1_000 }),
      }),
    )
      .generate({ prompt: 'hello', input: {} })
      .catch(() => undefined);
    expect(await held()).toMatchObject([{ status: 'dispatched', actual_usd: null }]);
  });

  it('a batch of embeddings of which one was refused, since the others may be billed', async () => {
    const { adapter } = scripted([]);
    let requests = 0;
    const perText: AIProviderAdapter = {
      ...adapter,
      embed: async ({ texts }) => {
        for (const _text of texts) if (++requests > 1) throw apiError(400);
        return { embeddings: [], model: 'm', usage: { totalTokens: 1 } };
      },
    };
    const embed = (...texts: string[]) =>
      withSpendLimits(
        perText,
        limiterWith([total(1e6)], { price: () => ({ inputPerMTok: 1, outputPerMTok: 0 }) }),
        {
          operation: 'embed',
        },
      ).embed({ texts, model: 'm' });
    await expect(embed('a', 'b')).rejects.toThrow();
    await expect(embed('c')).rejects.toThrow();
    expect((await held()).map((row) => row.status)).toEqual(['dispatched', 'released']);
  });

  it('but a complete stream is settled with input and output', async () => {
    vi.stubGlobal('fetch', async () =>
      sse(['message_start', start], ['content_block_delta', text], ['message_delta', end]),
    );
    await drain(anthropic([total(100)]));
    // 100 tokens at $3 and 50 at $15 per million.
    expect(await held()).toMatchObject([{ status: 'settled', actual_usd: '0.0010500000' }]);
  });

  it('an answer without usage data', async () => {
    const { adapter } = scripted([
      { content: valid, cost: 0, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
    ]);
    await ask(serviceWith(adapter, [total(100)]));
    expect(await held()).toMatchObject([{ status: 'dispatched' }]);
  });

  it('unless the model is free', async () => {
    const { adapter } = scripted([
      { content: valid, cost: 0, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
    ]);
    const free = () => ({ inputPerMTok: 0, outputPerMTok: 0 });
    await ask(serviceWith(adapter, [total(0)], { price: free }));
    expect(await held()).toMatchObject([{ status: 'settled', actual_usd: '0.0000000000' }]);
  });

  it('while a stream that was refused outright is released', async () => {
    vi.stubGlobal('fetch', async () => new Response('bad request', { status: 400 }));
    const types = await drain(anthropic([total(100)])).catch(() => ['threw']);
    expect(types.length).toBeGreaterThan(0);
    expect(await held()).toMatchObject([{ status: 'released' }]);
  });

  it('and a stream retry without room is refused as a limit, not as a provider error', async () => {
    vi.stubGlobal('fetch', async () => sse(['message_start', start], ['message_delta', end]));
    await drain(anthropic([total(100)]));
    const max = Number((await held())[0]?.max_usd);
    await pg.sql.unsafe('TRUNCATE plumbus_ai_spend, plumbus_ai_spend_reservation');
    vi.stubGlobal(
      'fetch',
      async () => new Response('late', { status: 504, headers: { 'retry-after': '0' } }),
    );
    await expect(drain(anthropic([total(max * 1.5)]))).rejects.toThrow(AIBudgetExceededError);
  });
});

describe('what is priced is what runs', () => {
  const store = {
    insert: async () => {},
    search: async () => [],
    deleteByDocumentId: async () => {},
  };
  const retrieve = (embeddingModel: string) => {
    const provider = createOpenAIAdapter({ apiKey: 'test', embeddingModel });
    return createAIService(
      singleProviderConfig(provider, {
        defaultModel: 'gpt-4.1',
        ragPipeline: createRAGPipeline({ provider, vectorStore: store }),
        spendLimiter: limiterWith([total(100)]),
      }),
    ).retrieve({ query: 'q' });
  };
  const embeddings = () =>
    vi.fn(async (_url: string, _init: { body: string }) =>
      Response.json({ data: [{ embedding: [1] }], model: 'e', usage: { total_tokens: 10 } }),
    );

  it('embeddings are priced by the embedding model, never by the text model', async () => {
    const fetchMock = embeddings();
    vi.stubGlobal('fetch', fetchMock);
    await retrieve('text-embedding-3-large');
    expect(await held()).toMatchObject([{ model: 'text-embedding-3-large', status: 'settled' }]);
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1].body ?? '{}').model).toBe(
      'text-embedding-3-large',
    );
  });

  it('an embedding model without a price is refused before it is sent', async () => {
    const fetchMock = embeddings();
    vi.stubGlobal('fetch', fetchMock);
    await expect(retrieve('unknown-price')).rejects.toThrow('no known price');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('hidden retries', () => {
  it('refuses an adapter that does not report them, unless the operator accepts the risk', async () => {
    const { adapter, sent } = scripted([{ content: valid, cost: 1 }], {
      reportsRetries: undefined,
    });
    await expect(ask(serviceWith(adapter, [total(1_000)]))).rejects.toThrow(
      'does not report its retries',
    );
    expect(sent).toEqual([]);
    await ask(serviceWith(adapter, [total(1_000)], { unreportedAttempts: 3 }));
    expect(Number((await held())[0]?.max_usd)).toBe(180);
  });

  it('holds a decision attempt that may have been billed before the one that answered', async () => {
    const answers = { ok: { type: 'noul', noul: 0.9 } };
    const statuses = [504, 200];
    const post = createDecisionHttpTransport('jev', {
      baseUrl: 'http://decisions.test',
      fetch: async () => {
        const status = statuses.shift() ?? 200;
        return status === 200
          ? Response.json({
              model: 'j',
              answers,
              usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 },
            })
          : new Response('late', { status, headers: { 'retry-after': '0' } });
      },
    });
    const jev = {
      name: 'jev',
      reportsRetries: true,
      async decide(request: Parameters<typeof post>[1] & { questions: never }) {
        // As the published adapters do: the validated copy must still carry the callback.
        const input = validateDecisionRequest(request, 'jev');
        const wire = parseDecisionResponse(await post({}, input), input.questions, 'jev');
        return { ...wire, provider: 'jev', cost: 1, costAvailable: true, latencyMs: 1 };
      },
    };
    const service = serviceWith(
      scripted([]).adapter,
      [total(3)],
      { price: () => ({ maxUsdPerCall: 1 }) },
      { decisions: { providers: { jev }, defaultProvider: 'jev' } as never },
    );
    await service.decide({
      state: { a: 1 },
      questions: { ok: { type: 'probability', instructions: 'Is it ok?' } },
    });
    expect(await summary([total(3)])).toEqual([['total', 1, 1, 1]]);
  });
});

describe('images', () => {
  /** A PNG header is all the size of an image is read from. */
  function png(width: number, height: number): Uint8Array {
    const bytes = Buffer.alloc(33);
    Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(bytes);
    bytes.writeUInt32BE(width, 16);
    bytes.writeUInt32BE(height, 20);
    return bytes;
  }
  const image = { mediaType: 'image/png' as const, data: png(4_000, 4_000) };
  const seeing: AIProviderAdapter = {
    name: 'scripted',
    reportsRetries: true,
    capabilities: { imageInput: true },
    estimateImageInputTokens: () => 1_600,
    complete: async () => ({
      content: 'a cat',
      model: 'm',
      finishReason: 'stop',
      cost: 0.01,
      usage: { inputTokens: 1_700, outputTokens: 10, totalTokens: 1_710 },
    }),
    stream: async function* () {},
    embed: async () => ({ embeddings: [], model: 'm', usage: { totalTokens: 0 } }),
  };
  const price = () => ({ inputPerMTok: 1, outputPerMTok: 1 });

  it.each([
    ['in a prompt', { prompt: 'What is this?', images: [image] }],
    [
      'in a message',
      {
        prompt: '',
        messages: [{ role: 'user' as const, content: [{ type: 'image' as const, ...image }] }],
      },
    ],
  ])('holds more than a small file suggests (%s)', async (_name, request) => {
    const guarded = withSpendLimits(
      seeing,
      createPostgresSpendLimiter(pg.db, { limits: [total(1)], price }),
      {
        operation: 'generate',
      },
    );
    await guarded.complete({ ...request, model: 'm', maxTokens: 100 });
    const [row] = await held();
    expect(Number(row?.max_usd)).toBeGreaterThan(0.05);
    expect(Number(row?.max_usd)).toBeLessThan(0.06);
    expect(Number(row?.actual_usd)).toBe(0.01);
  });

  it('refuses a call whose images may not fit, unless the limiter knows their cost', async () => {
    const send = (options: Partial<PostgresSpendLimiterOptions>) =>
      withSpendLimits(
        seeing,
        createPostgresSpendLimiter(pg.db, { limits: [total(0.05)], price, ...options }),
        {
          operation: 'generate',
        },
      ).complete({ prompt: 'x', images: [image], model: 'm', maxTokens: 100 });
    await expect(send({})).rejects.toBeInstanceOf(AIBudgetExceededError);
    await expect(send({ maxImageInputTokens: 2_000 })).resolves.toMatchObject({ content: 'a cat' });
  });
});
