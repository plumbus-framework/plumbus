import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { definePrompt } from '../../define/index.js';
import { AIBudgetExceededError } from '../../errors/index.js';
import { createAIService, singleProviderConfig } from '../ai-service.js';
import { createCostTracker } from '../cost-tracker.js';
import { estimateModelCost } from '../model-pricing.js';
import { PromptRegistry } from '../prompt-registry.js';
import {
  type AIProviderAdapter,
  createAnthropicAdapter,
  createOpenAIAdapter,
} from '../provider.js';
import { AIIncompleteOutputError, AIRefusalError } from '../refusal.js';
import { withSpendLimits } from '../spend/guard.js';
import type { AISpendLimiter } from '../spend/types.js';
import { generateWithValidation } from '../validation.js';

afterEach(() => vi.unstubAllGlobals());

const usage = { inputTokens: 100, outputTokens: 10, totalTokens: 110 };
const response = { content: '{"ok":true}', usage, model: 'gpt-4o', finishReason: 'stop' };
const invalid = { ...response, content: 'bad', cost: 0.25 };
const request = { prompt: 'structured', input: {} };

function setup(overrides: Partial<AIProviderAdapter> = {}, spendLimiter?: AISpendLimiter) {
  const promptRegistry = new PromptRegistry();
  for (const [name, output] of [
    ['structured', z.object({ ok: z.boolean() })],
    ['text', z.string()],
  ] as const) {
    promptRegistry.register(
      definePrompt({ name, description: 'Answer', input: z.object({}), output }),
    );
  }
  const costTracker = createCostTracker({ dailyCostLimit: 5, maxTokensPerRequest: 200 });
  const hook = vi.fn();
  const complete = vi.fn<AIProviderAdapter['complete']>().mockResolvedValue(response);
  const adapter: AIProviderAdapter = {
    name: 'custom',
    reportsRetries: true,
    complete,
    embed: vi.fn(),
    async *stream() {
      yield { type: 'content_delta', delta: 'bad' };
      yield { type: 'done', usage, cost: 0.5 };
    },
    ...overrides,
  };
  const ai = createAIService(
    singleProviderConfig(adapter, {
      promptRegistry,
      costTracker,
      onAICostRecorded: hook,
      spendLimiter,
    }),
  );
  return { ai, costTracker, hook, complete };
}

async function collect<T>(events: AsyncIterable<T>) {
  const received = [];
  for await (const event of events) received.push(event);
  return received;
}

function limiter(): AISpendLimiter {
  return {
    defaultMaxOutputTokens: 100,
    reserve: vi.fn(async () => 'id'),
    dispatch: vi.fn(async () => true),
    settle: vi.fn(async () => true),
    release: vi.fn(),
    record: vi.fn(),
    status: vi.fn(),
    listUnsettled: vi.fn(),
  };
}

describe('AI provider dispatch and validation accounting', () => {
  it.each([
    'generate',
    'stream',
    'extract',
    'classify',
  ])('skips %s ledger writes for denied requests and leaves room for a smaller call', async (operation) => {
    const { ai, costTracker, hook, complete } = setup();
    const text = 'x'.repeat(1000);
    const denied =
      operation === 'generate'
        ? ai.generate({ ...request, prompt: text })
        : operation === 'stream'
          ? collect(ai.streamGenerate({ ...request, prompt: text }))
          : operation === 'extract'
            ? ai.extract({ text, schema: z.object({}) })
            : ai.classify({ text, labels: ['ok'] });
    await expect(denied).rejects.toBeInstanceOf(AIBudgetExceededError);
    expect(complete).not.toHaveBeenCalled();
    expect(hook).not.toHaveBeenCalled();
    expect(costTracker.getRecords()).toEqual([]);
    await expect(ai.generate(request)).resolves.toEqual({ ok: true });
  });

  it.each([
    '',
    '   ',
  ])('prices a blank response model %j using the adapter default', async (model) => {
    const { ai, costTracker, complete } = setup({ defaultModel: 'gpt-4o' });
    complete.mockResolvedValueOnce({ ...response, model });
    const result = await ai.generateWithUsage(request);
    expect(result).toMatchObject({ model: 'gpt-4o', costAvailable: true });
    expect(result.cost).toBeGreaterThan(0);
    expect(costTracker.checkBudget({}).allowed).toBe(true);
    complete.mockRejectedValueOnce(
      new AIRefusalError({ provider: 'custom', model, refusalText: 'no', usage }),
    );
    await expect(ai.generate(request)).rejects.toBeInstanceOf(AIRefusalError);
    expect(costTracker.getRecords()[1]).toMatchObject({
      model: 'gpt-4o',
      status: 'refused',
      cost: result.cost,
    });
  });

  it.each([
    ['stop', 'AIValidationError'],
    ['length', 'AIIncompleteOutputError'],
  ])('uses the priced adapter default on %s when request and response names are blank', async (finishReason, name) => {
    const { ai, costTracker, complete } = setup({ defaultModel: ' gpt-4o-mini ' });
    complete.mockResolvedValueOnce({ ...response, content: 'bad', model: '  ', finishReason });
    await expect(
      ai.generateWithUsage({ ...request, model: '\t', validation: { maxRetries: 0 } }),
    ).rejects.toMatchObject({
      name,
      model: 'gpt-4o-mini',
      usage,
    });
    expect(complete).toHaveBeenCalledWith(expect.objectContaining({ model: 'gpt-4o-mini' }));
    expect(costTracker.getRecords()).toMatchObject([
      {
        model: 'gpt-4o-mini',
        cost: estimateModelCost(100, 10, 'gpt-4o-mini'),
      },
    ]);
  });

  it('normalizes a typed incomplete error raised directly by a custom provider', async () => {
    const { ai, complete } = setup({ defaultModel: 'gpt-4o' });
    complete.mockRejectedValueOnce(
      new AIIncompleteOutputError({
        model: ' ',
        provider: 'custom',
        usage,
        finishReason: 'length',
        partialText: '{',
      }),
    );
    await expect(
      ai.generateWithUsage({ ...request, model: ' gpt-4o-mini ' }),
    ).rejects.toMatchObject({
      name: 'AIIncompleteOutputError',
      model: 'gpt-4o-mini',
      usage,
      partialText: '{',
    });
  });

  it('uses the response for billing when only the adapter supplied a dispatch default', async () => {
    const { ai, complete } = setup({ defaultModel: 'gpt-4o' });
    complete.mockResolvedValueOnce({ ...response, model: ' gpt-4o-mini ' });
    await expect(ai.generateWithUsage({ ...request, model: ' ' })).resolves.toMatchObject({
      model: 'gpt-4o-mini',
      cost: estimateModelCost(100, 10, 'gpt-4o-mini'),
    });
    expect(complete).toHaveBeenCalledWith(expect.objectContaining({ model: 'gpt-4o' }));
  });

  it('uses a nonblank service default for text classification when its override is blank', async () => {
    const complete = vi
      .fn<AIProviderAdapter['complete']>()
      .mockResolvedValue({ ...response, content: '["ok"]', model: '' });
    const ai = createAIService(
      singleProviderConfig(
        {
          name: 'custom',
          defaultModel: 'gpt-4o',
          complete,
          stream: vi.fn(),
          embed: vi.fn(),
        },
        { defaultModel: ' gpt-4o-mini ' },
      ),
    );
    await expect(ai.classify({ text: 'x', labels: ['ok'], model: ' ' })).resolves.toEqual(['ok']);
    expect(complete).toHaveBeenCalledWith(expect.objectContaining({ model: 'gpt-4o-mini' }));
  });

  it('falls back to the adapter name for an unpriced validation failure', async () => {
    const { ai, costTracker, complete } = setup({ defaultModel: ' ' });
    complete.mockResolvedValueOnce({ ...response, model: '', content: 'bad' });
    await expect(
      ai.generateWithUsage({ ...request, validation: { maxRetries: 0 } }),
    ).rejects.toMatchObject({
      name: 'AIValidationError',
      model: 'custom',
    });
    expect(costTracker.getRecords()).toMatchObject([{ model: 'custom', cost: null }]);
  });

  it('resolves standalone validation metadata without overriding an explicit request', async () => {
    const complete = vi
      .fn<AIProviderAdapter['complete']>()
      .mockResolvedValue({ ...response, model: '  ', content: 'bad' });
    const provider = {
      name: 'custom',
      complete,
      stream: vi.fn(),
      embed: vi.fn(),
      defaultModel: 'gpt-4o-mini',
    };
    for (const model of [' ', ' gpt-4o ']) {
      const expected = model.trim() || provider.defaultModel;
      await expect(
        generateWithValidation(provider, { prompt: 'json', model }, z.object({}), {
          provider: provider.name,
          model: ' ',
          maxRetries: 0,
        }),
      ).rejects.toMatchObject({
        name: 'AIValidationError',
        model: expected,
        cost: estimateModelCost(100, 10, expected),
      });
    }
  });

  it.each([
    [' gpt-4o-mini ', 'gpt-4o', 'gpt-4o', 'gpt-4o', 'gpt-4o-mini'],
    [' ', ' gpt-4o-mini ', 'gpt-4o', 'gpt-4o', 'gpt-4o-mini'],
    [' ', '', ' gpt-4o-mini ', 'gpt-4o', 'gpt-4o-mini'],
    [' ', '', '\t', ' gpt-4o-mini ', 'gpt-4o-mini'],
    [' ', '', '\t', ' ', 'gpt-4o'],
  ])('reserves and sends the same model for request %j, override %j, prompt %j and service %j', async (model, override, promptModel, defaultModel, expected) => {
    const spendLimiter = limiter();
    const promptRegistry = new PromptRegistry();
    promptRegistry.register(
      definePrompt({
        name: request.prompt,
        input: z.object({}),
        output: z.object({ ok: z.boolean() }),
        model: { name: promptModel },
      }),
    );
    const complete = vi
      .fn<AIProviderAdapter['complete']>()
      .mockResolvedValue({ ...response, model: ' ' });
    const ai = createAIService(
      singleProviderConfig(
        {
          name: 'custom',
          defaultModel: ' gpt-4o ',
          reportsRetries: true,
          complete,
          stream: vi.fn(),
          embed: vi.fn(),
        },
        {
          promptRegistry,
          defaultModel,
          promptOverrides: { structured: { model: override } },
          spendLimiter,
        },
      ),
    );
    const cost = estimateModelCost(100, 10, expected);
    await expect(ai.generateWithUsage({ ...request, model })).resolves.toMatchObject({
      model: expected,
      cost,
    });
    expect(spendLimiter.reserve).toHaveBeenCalledWith(
      expect.objectContaining({ model: expected }),
      expect.any(Number),
    );
    expect(complete).toHaveBeenCalledWith(expect.objectContaining({ model: expected }));
    expect(spendLimiter.settle).toHaveBeenCalledWith('id', cost);
  });

  it.each([
    [' ', ' '],
    ['unpriced', 'gpt-4o'],
  ])('refuses a missing or unpriced model %j before dispatch', async (model, defaultModel) => {
    const spend = limiter();
    const { ai, complete, hook } = setup({ defaultModel }, spend);
    await expect(ai.generateWithUsage({ ...request, model })).rejects.toBeInstanceOf(
      AIBudgetExceededError,
    );
    expect(spend.reserve).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(hook).not.toHaveBeenCalled();
  });

  it('normalizes model defaults for guarded streams and separate embedding requests', async () => {
    const spend = limiter();
    const adapter = createOpenAIAdapter({ apiKey: 'test', model: '  ', embeddingModel: '\t' });
    const guarded = withSpendLimits(adapter, spend, { operation: 'generate', defaultModel: ' ' });
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('data:[DONE]\r\n\r\n'))
      .mockResolvedValueOnce(
        Response.json({ model: ' ', data: [{ embedding: [1] }], usage: { total_tokens: 10 } }),
      );
    vi.stubGlobal('fetch', fetchMock);
    await collect(guarded.stream({ prompt: 'test', model: '  ' }));
    await expect(guarded.embed({ texts: ['test'], model: '' })).resolves.toMatchObject({
      model: 'text-embedding-3-small',
    });
    const expected = ['gpt-4o', 'text-embedding-3-small'];
    expect(vi.mocked(spend.reserve).mock.calls.map(([call]) => call.model)).toEqual(expected);
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).model)).toEqual(
      expected,
    );
  });

  it('uses the wire model for a truncated Anthropic answer with blank metadata', async () => {
    const adapter = createAnthropicAdapter({ apiKey: 'test', model: ' ' });
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        model: ' ',
        content: [{ type: 'text', text: '{' }],
        stop_reason: 'max_tokens',
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      adapter.complete({ prompt: 'json', model: ' ', responseFormat: 'json' }),
    ).rejects.toMatchObject({
      name: 'AIIncompleteOutputError',
      model: 'claude-sonnet-4-20250514',
    });
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)).model).toBe(
      'claude-sonnet-4-20250514',
    );
  });

  it('skips a refused reservation but records an opaque error after dispatch', async () => {
    const spend = limiter();
    vi.mocked(spend.dispatch).mockResolvedValueOnce(false);
    const { ai, hook, complete, costTracker } = setup({ defaultModel: 'gpt-4o' }, spend);
    await expect(collect(ai.streamGenerate(request))).rejects.toBeInstanceOf(AIBudgetExceededError);
    expect(hook).not.toHaveBeenCalled();
    complete.mockRejectedValueOnce(new TypeError('interrupted'));
    await expect(ai.generate(request)).rejects.toThrow('interrupted');
    expect(costTracker.getRecords()).toMatchObject([{ status: 'failed', cost: null }]);
    expect(costTracker.checkBudget({}).allowed).toBe(false);
  });

  it.each([
    'generate',
    'stream',
    'extract',
    'classify',
  ])('keeps earlier provider charges when a %s retry is denied', async (operation) => {
    const spend = limiter();
    vi.mocked(spend.dispatch).mockResolvedValueOnce(true);
    if (operation === 'stream') vi.mocked(spend.dispatch).mockResolvedValueOnce(true);
    vi.mocked(spend.dispatch).mockResolvedValueOnce(false);
    const { ai, hook, complete, costTracker } = setup({ defaultModel: 'gpt-4o' }, spend);
    complete.mockResolvedValueOnce(invalid);
    const call =
      operation === 'generate'
        ? ai.generate(request)
        : operation === 'stream'
          ? collect(ai.streamGenerate(request))
          : operation === 'extract'
            ? ai.extract({ text: 'x', schema: z.object({}) })
            : ai.classify({ text: 'x', labels: ['ok'] });
    await expect(call).rejects.toBeInstanceOf(AIBudgetExceededError);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(hook).toHaveBeenCalledTimes(1);
    expect(costTracker.getRecords()).toMatchObject([
      {
        status: 'failed',
        cost: operation === 'stream' ? 0.75 : 0.25,
        usage: { totalTokens: operation === 'stream' ? 220 : 110 },
      },
    ]);
    expect(costTracker.checkBudget({}).allowed).toBe(true);
  });

  it.each([
    'refusal',
    'length',
    'transport',
  ])('keeps earlier attempt spend on %s and preserves the terminal failure', async (failure) => {
    const { ai, hook, complete, costTracker } = setup();
    const error =
      failure === 'refusal'
        ? new AIRefusalError({ provider: 'custom', model: 'gpt-4o', refusalText: 'No', usage })
        : new TypeError('interrupted');
    complete.mockResolvedValueOnce(invalid);
    if (failure === 'length')
      complete.mockResolvedValueOnce({ ...invalid, finishReason: 'length', cost: 0.4 });
    else complete.mockRejectedValueOnce(error);
    const call = ai.generate(request);
    if (failure === 'length')
      await expect(call).rejects.toMatchObject({
        name: AIIncompleteOutputError.name,
        usage: { totalTokens: 220 },
      });
    else await expect(call).rejects.toBe(error);
    const expected = {
      status: failure === 'refusal' ? 'refused' : failure === 'length' ? 'incomplete' : 'failed',
      usage: { totalTokens: failure === 'transport' ? 110 : 220 },
      cost:
        0.25 +
        (failure === 'refusal'
          ? (estimateModelCost(100, 10, 'gpt-4o') ?? 0)
          : failure === 'length'
            ? 0.4
            : 0),
    };
    expect(costTracker.getRecords()[0]).toMatchObject(expected);
    expect(hook.mock.calls[0]?.[0]).toMatchObject(expected);
    if (failure === 'transport') {
      expect(costTracker.getRecords()[1]).toMatchObject({
        status: 'failed',
        cost: null,
        usage: { totalTokens: 0 },
      });
      expect(costTracker.checkBudget({}).allowed).toBe(false);
    } else {
      expect(hook).toHaveBeenCalledTimes(1);
    }
  });

  it('separates an unpriced refusal from earlier known spend', async () => {
    const { ai, costTracker, complete } = setup();
    const refusal = new AIRefusalError({
      provider: 'custom',
      model: 'local',
      refusalText: 'No',
      usage,
    });
    complete.mockResolvedValueOnce({ ...invalid, model: 'local' }).mockRejectedValueOnce(refusal);
    await expect(ai.generate(request)).rejects.toBe(refusal);
    expect(costTracker.getRecords()).toMatchObject([
      { status: 'refused', cost: 0.25, usage },
      { status: 'refused', cost: null, usage },
    ]);
    expect(costTracker.checkBudget({}).allowed).toBe(false);
  });

  it('keeps an unpriced attempt unknown when the last response has a catalog model', async () => {
    const { ai, costTracker, complete } = setup();
    complete.mockResolvedValueOnce({ ...response, model: 'unknown', content: 'bad' });
    await expect(ai.generateWithUsage(request)).resolves.toMatchObject({
      model: 'gpt-4o',
      costAvailable: false,
    });
    expect(costTracker.getRecords()).toMatchObject([{ cost: null }]);
    expect(costTracker.checkBudget({}).allowed).toBe(false);
  });

  it('uses the actual model on a validation error without a service default', async () => {
    const { ai, costTracker, complete } = setup();
    complete.mockResolvedValueOnce(invalid);
    await expect(ai.generate({ ...request, validation: { maxRetries: 0 } })).rejects.toMatchObject({
      name: 'AIValidationError',
      model: response.model,
      cost: 0.25,
    });
    expect(costTracker.getRecords()).toMatchObject([{ model: response.model, cost: 0.25 }]);
  });

  it('prices the built-in OpenAI default even with no service model under hard spending limits', async () => {
    const spend = limiter();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          choices: [{ message: { content: response.content }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
          model: 'gpt-4o',
        }),
      ),
    );
    const { ai, costTracker } = setup(createOpenAIAdapter({ apiKey: 'test' }), spend);
    await expect(ai.generateWithUsage(request)).resolves.toMatchObject({
      model: 'gpt-4o',
      costAvailable: true,
    });
    expect(spend.reserve).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'gpt-4o' }),
      expect.any(Number),
    );
    expect(costTracker.checkBudget({}).allowed).toBe(true);
  });

  it('uses each response model unless the service selected one', async () => {
    const { ai, costTracker, complete } = setup();
    complete.mockResolvedValueOnce({ ...response, model: 'gpt-4o-mini', content: 'bad' });
    const expectedCost =
      (estimateModelCost(100, 10, 'gpt-4o-mini') ?? 0) +
      (estimateModelCost(100, 10, 'gpt-4o') ?? 0);
    await expect(ai.generateWithUsage(request)).resolves.toMatchObject({
      model: 'gpt-4o',
      cost: expectedCost,
      costAvailable: true,
    });
    await ai.extract({ text: 'x', schema: z.object({ ok: z.boolean() }) });
    complete.mockResolvedValueOnce({ ...response, content: '["ok"]' });
    await ai.classify({ text: 'x', labels: ['ok'] });
    await expect(ai.generateWithUsage({ ...request, prompt: 'raw' })).resolves.toMatchObject({
      model: 'gpt-4o',
    });
    await expect(ai.generateWithUsage({ ...request, model: 'gpt-4o-mini' })).resolves.toMatchObject(
      { model: 'gpt-4o-mini', cost: estimateModelCost(100, 10, 'gpt-4o-mini') },
    );
    expect(costTracker.getRecords().map((r) => r.model)).toEqual([
      'gpt-4o',
      'gpt-4o',
      'gpt-4o',
      'gpt-4o',
      'gpt-4o-mini',
    ]);
  });
});

describe('AI stream termination', () => {
  it('accepts a custom adapter completion without a finish reason and accounts for late usage', async () => {
    const { ai, costTracker } = setup({
      async *stream() {
        yield { type: 'content_delta', delta: 'hello' };
        yield { type: 'done' };
        yield { type: 'usage', usage, cost: 0.3 };
      },
    });
    const events = await collect(ai.streamGenerate({ ...request, prompt: 'raw' }));
    expect(events).toMatchObject([
      { type: 'delta', text: 'hello' },
      { type: 'done', data: { content: 'hello' }, usage, cost: 0.3 },
    ]);
    expect(costTracker.getRecords()).toMatchObject([{ status: 'success', usage, cost: 0.3 }]);
  });

  it.each([
    'raw',
    'text',
    'structured',
  ])('rejects premature EOF for %s without a paid validation fallback', async (prompt) => {
    const { ai, complete, costTracker } = setup({
      async *stream() {
        yield { type: 'content_delta', delta: 'part' };
        yield { type: 'usage', usage, cost: 0.3 };
      },
    });
    await expect(collect(ai.streamGenerate({ ...request, prompt }))).rejects.toMatchObject({
      name: 'AIIncompleteOutputError',
      partialText: 'part',
    });
    expect(complete).not.toHaveBeenCalled();
    expect(costTracker.getRecords()).toMatchObject([{ status: 'incomplete', usage, cost: 0.3 }]);
  });

  it.each([
    'openai',
    'anthropic',
  ])('propagates %s in-band SSE errors and stops reading', async (provider) => {
    const openai = provider === 'openai';
    const adapter = openai
      ? createOpenAIAdapter({ apiKey: 'test' })
      : createAnthropicAdapter({ apiKey: 'test' });
    const delta = openai
      ? 'data: {"choices":[{"delta":{"content":"part"}}]}'
      : 'event: content_block_delta\ndata: {"delta":{"type":"text_delta","text":"part"}}';
    const error = openai
      ? 'data: {"error":{"message":"overloaded"}}'
      : 'event: error\ndata: {"type":"error","error":{"message":"overloaded"}}';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response([delta, error, 'data: [DONE]', ''].join('\n\n'))),
    );
    const { ai, costTracker } = setup(adapter);
    expect(await collect(ai.streamGenerate({ ...request, prompt: 'raw' }))).toEqual([
      { type: 'delta', text: 'part' },
      { type: 'error', error: 'overloaded' },
    ]);
    expect(costTracker.getRecords()).toMatchObject([
      { status: 'failed', errorMessage: 'overloaded' },
    ]);
  });

  it('accepts finish and usage together without a second terminal marker', async () => {
    const data = {
      choices: [{ delta: { content: 'part' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(`data: ${JSON.stringify(data)}\n\n`)),
    );
    const { ai } = setup(createOpenAIAdapter({ apiKey: 'test', model: 'gpt-4o-mini' }));
    const events = await collect(ai.streamGenerate({ ...request, prompt: 'raw' }));
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      finishReason: 'stop',
      model: 'gpt-4o-mini',
      usage,
    });
  });

  it.each([
    '[DONE]',
    'finish_reason',
  ])('accepts %s and collects late usage at the adapter default price', async (terminal) => {
    const lines = ['data: {"choices":[{"delta":{"content":"part"}}]}'];
    if (terminal === 'finish_reason')
      lines.push('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}');
    lines.push(
      'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":10,"total_tokens":110}}',
      'data: [DONE]',
      '',
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(lines.join('\r\n\r\n'))),
    );
    const { ai, costTracker } = setup(createOpenAIAdapter({ apiKey: 'test' }));
    const events = await collect(ai.streamGenerate({ ...request, prompt: 'raw' }));
    const expected = { model: 'gpt-4o', cost: estimateModelCost(100, 10, 'gpt-4o'), usage };
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      finishReason: terminal === 'finish_reason' ? 'stop' : undefined,
      ...expected,
    });
    expect(costTracker.getRecords()).toMatchObject([{ status: 'success', ...expected }]);
  });
});
