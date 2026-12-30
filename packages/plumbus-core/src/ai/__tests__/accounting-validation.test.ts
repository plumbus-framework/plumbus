import { describe, expect, it } from 'vitest';
import { createCostTracker } from '../cost-tracker.js';
import { calculateModelCost } from '../model-pricing.js';
import { validateTokenUsage } from '../usage-validation.js';

describe('accounting validation', () => {
  it('keeps reasoningTokens, and drops an unusable one instead of failing the call', () => {
    const counted = { inputTokens: 3, outputTokens: 9, totalTokens: 12 };
    expect(validateTokenUsage({ ...counted, reasoningTokens: 6 })).toEqual({
      ...counted,
      reasoningTokens: 6,
    });
    // Informational only (already inside outputTokens): a custom adapter's bad value is not a
    // reason to refuse a call that is priced without it.
    for (const bad of [-1, Number.NaN, null, '6']) {
      const usage = validateTokenUsage({ ...counted, reasoningTokens: bad as unknown as number });
      expect(usage).toEqual(counted);
      expect(usage).not.toHaveProperty('reasoningTokens');
    }
  });

  it.each([
    -1,
    NaN,
    Infinity,
    -Infinity,
    Number.MAX_SAFE_INTEGER + 2,
  ])('rejects invalid token counts and fails closed for invalid cost %s', (bad) => {
    expect(() => calculateModelCost(bad, 1, 'gpt-4o')).toThrow('Invalid provider token usage');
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

  it('strips unknown token usage fields and rejects malformed shapes through createCostTracker', () => {
    const tracker = createCostTracker();
    tracker.record({
      model: 'custom',
      provider: 'custom',
      operation: 'generate',
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
        cachedInputTokens: 2,
        cacheWriteTokens: 1,
        incomplete: false,
        extra: 'strip-me',
      } as never,
      cost: 0.01,
      latencyMs: 0,
    });
    const validated = tracker.getRecords()[0]?.usage;
    expect(validated).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      cachedInputTokens: 2,
      cacheWriteTokens: 1,
      incomplete: false,
    });
    expect(validated && 'extra' in validated).toBe(false);

    for (const badUsage of [
      null,
      [],
      { inputTokens: 1, outputTokens: 1, totalTokens: 2, cachedInputTokens: -1 },
      { inputTokens: 1, outputTokens: 1, totalTokens: 2, incomplete: 'yes' },
    ]) {
      expect(() =>
        tracker.record({
          model: 'custom',
          provider: 'custom',
          operation: 'generate',
          usage: badUsage as never,
          cost: 0,
          latencyMs: 0,
        }),
      ).toThrow('Invalid provider token usage');
    }
  });

  it('reads accessor-backed usage and budget estimate properties once via Zod parsed.data', () => {
    const tracker = createCostTracker({ dailyCostLimit: 10, maxTokensPerRequest: 100 });
    let usageReads = 0;
    const accessorUsage = {
      get inputTokens() {
        usageReads += 1;
        return usageReads === 1 ? 10 : -999;
      },
      outputTokens: 5,
      totalTokens: 15,
    };
    tracker.record({
      model: 'custom',
      provider: 'custom',
      operation: 'generate',
      usage: accessorUsage,
      cost: 0.5,
      latencyMs: 0,
    });
    expect(usageReads).toBe(1);
    expect(tracker.getRecords()[0]?.usage.inputTokens).toBe(10);

    let estimateReads = 0;
    const accessorEstimate = {
      get estimatedTokens() {
        estimateReads += 1;
        return estimateReads === 1 ? 50 : 10_000;
      },
    };
    expect(tracker.checkBudget(accessorEstimate).allowed).toBe(true);
    expect(estimateReads).toBe(1);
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
