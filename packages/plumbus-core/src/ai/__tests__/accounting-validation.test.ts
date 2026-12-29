import { describe, expect, it } from 'vitest';
import { calculateModelCost } from '../model-pricing.js';
import { createCostTracker } from '../cost-tracker.js';
import { normalizeCost, validateTokenUsage } from '../usage-validation.js';

describe('accounting validation', () => {
  it.each([
    -1,
    NaN,
    Infinity,
    -Infinity,
    Number.MAX_SAFE_INTEGER + 2,
  ])('rejects invalid token counts and fails closed for invalid cost %s', (bad) => {
    expect(() => calculateModelCost(bad, 1, 'gpt-4o')).toThrow('Invalid provider token usage');
    expect(normalizeCost(bad)).toBeNull();
    const tracker = createCostTracker({ dailyCostLimit: 1 });
    tracker.record({
      model: 'custom',
      provider: 'custom',
      operation: 'generate',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      cost: bad,
      latencyMs: 0,
    });
    expect(tracker.getRecords()[0]?.cost).toBeNull();
    expect(tracker.checkBudget({}).allowed).toBe(false);
    expect(tracker.checkBudget({ estimatedCostUsd: bad }).allowed).toBe(false);
    expect(tracker.checkBudget({ estimatedTokens: bad }).allowed).toBe(false);
  });

  it('validateTokenUsage strips unknown fields and rejects malformed shapes', () => {
    const validated = validateTokenUsage({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      cachedInputTokens: 2,
      cacheWriteTokens: 1,
      incomplete: false,
      extra: 'strip-me',
    } as never);
    expect(validated).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      cachedInputTokens: 2,
      cacheWriteTokens: 1,
      incomplete: false,
    });
    expect('extra' in validated).toBe(false);

    expect(() => validateTokenUsage(null as never)).toThrow('Invalid provider token usage');
    expect(() => validateTokenUsage([] as never)).toThrow('Invalid provider token usage');
    expect(() =>
      validateTokenUsage({
        inputTokens: 1,
        outputTokens: 1,
        totalTokens: 2,
        cachedInputTokens: -1,
      }),
    ).toThrow('Invalid provider token usage');
    expect(() =>
      validateTokenUsage({
        inputTokens: 1,
        outputTokens: 1,
        totalTokens: 2,
        incomplete: 'yes' as never,
      }),
    ).toThrow('Invalid provider token usage');
  });

  it('does not hide an unpriced row behind priced rows or a cost estimate', () => {
    const tracker = createCostTracker({ dailyCostLimit: 10 });
    for (const cost of [1, null])
      tracker.record({
        model: 'custom',
        provider: 'custom',
        operation: 'generate',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        cost,
        latencyMs: 0,
      });
    expect(tracker.checkBudget({ estimatedCostUsd: 1 }).allowed).toBe(false);
  });
  it('honors a zero-dollar cap and rejects invalid cap configuration', () => {
    expect(createCostTracker({ dailyCostLimit: 0 }).checkBudget({}).allowed).toBe(false);
    expect(() => createCostTracker({ dailyCostLimit: NaN })).toThrow('Invalid AI budget');
  });
});
