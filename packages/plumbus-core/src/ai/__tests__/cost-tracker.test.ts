import { describe, expect, it, vi } from 'vitest';
import { type BudgetConfig, createCostTracker } from '../cost-tracker.js';
import type { UsageAPIClient } from '../usage-client.js';
import { UsageAPIError } from '../usage-client.js';

describe('Cost Tracker', () => {
  describe('createCostTracker', () => {
    it('records and retrieves cost entries', () => {
      const tracker = createCostTracker();
      tracker.record({
        model: 'gpt-4o',
        provider: 'openai',
        operation: 'generate',
        usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
        cost: null,
        latencyMs: 500,
      });

      const records = tracker.getRecords();
      expect(records).toHaveLength(1);
      expect(records[0]?.model).toBe('gpt-4o');
      expect(records[0]?.cost).toBeNull();
      expect(records[0]?.id).toBeDefined();
      expect(records[0]?.timestamp).toBeInstanceOf(Date);
    });

    it('records entries with actual cost from usage API', () => {
      const tracker = createCostTracker();
      tracker.record({
        model: 'gpt-4o',
        provider: 'openai',
        operation: 'generate',
        usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
        cost: 0.001,
        latencyMs: 500,
      });

      const records = tracker.getRecords();
      expect(records[0]?.cost).toBe(0.001);
    });

    it('enforces limits changed on the budget object after creation', () => {
      const budget = { maxTokensPerRequest: 100 };
      const tracker = createCostTracker(budget);
      expect(tracker.checkBudget({ estimatedTokens: 150 }).allowed).toBe(false);
      budget.maxTokensPerRequest = 200;
      expect(tracker.checkBudget({ estimatedTokens: 150 }).allowed).toBe(true);
    });

    it('records voice/media operations with media usage metadata', () => {
      const tracker = createCostTracker();
      tracker.record({
        model: 'whisper-1',
        provider: 'openai',
        operation: 'transcribe',
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        mediaUsage: { audioInputSeconds: 12.5, participantMinutes: 0.21 },
        cost: 0.0031,
        latencyMs: 800,
      });

      const record = tracker.getRecords()[0];
      expect(record?.operation).toBe('transcribe');
      expect(record?.mediaUsage).toEqual({
        audioInputSeconds: 12.5,
        participantMinutes: 0.21,
      });
    });

    it('tracks daily usage with cost available', () => {
      const tracker = createCostTracker();
      tracker.record({
        model: 'gpt-4o',
        provider: 'openai',
        operation: 'generate',
        usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
        cost: 0.001,
        latencyMs: 500,
      });
      tracker.record({
        model: 'gpt-4o',
        provider: 'openai',
        operation: 'extract',
        usage: { inputTokens: 200, outputTokens: 100, totalTokens: 300 },
        cost: 0.002,
        latencyMs: 300,
      });

      const daily = tracker.getDailyUsage();
      expect(daily.requestCount).toBe(2);
      expect(daily.totalTokens).toBe(450);
      expect(daily.totalCost).toBeCloseTo(0.003, 4);
      expect(daily.costAvailable).toBe(true);
    });

    it('reports costAvailable=false when no cost data', () => {
      const tracker = createCostTracker();
      tracker.record({
        model: 'gpt-4o',
        provider: 'openai',
        operation: 'generate',
        usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
        cost: null,
        latencyMs: 500,
      });

      const daily = tracker.getDailyUsage();
      expect(daily.costAvailable).toBe(false);
      expect(daily.totalCost).toBe(0);
    });

    it('filters daily usage by tenant', () => {
      const tracker = createCostTracker();
      tracker.record({
        model: 'gpt-4o',
        provider: 'openai',
        operation: 'generate',
        usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
        cost: null,
        latencyMs: 500,
        tenantId: 't1',
      });
      tracker.record({
        model: 'gpt-4o',
        provider: 'openai',
        operation: 'generate',
        usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
        cost: null,
        latencyMs: 500,
        tenantId: 't2',
      });

      expect(tracker.getDailyUsage('t1').requestCount).toBe(1);
      expect(tracker.getDailyUsage('t2').requestCount).toBe(1);
    });

    it('enforces max tokens per request', () => {
      const budget: BudgetConfig = { maxTokensPerRequest: 1000 };
      const tracker = createCostTracker(budget);

      expect(tracker.checkBudget({ estimatedTokens: 500 }).allowed).toBe(true);
      expect(tracker.checkBudget({ estimatedTokens: 1500 }).allowed).toBe(false);
      expect(tracker.checkBudget({ estimatedTokens: 1500 }).reason).toContain('per-request limit');
    });

    it('enforces daily cost limit when cost data is available', () => {
      const budget: BudgetConfig = { dailyCostLimit: 0.01 };
      const tracker = createCostTracker(budget);

      tracker.record({
        model: 'gpt-4o',
        provider: 'openai',
        operation: 'generate',
        usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
        cost: 0.01,
        latencyMs: 200,
      });

      const result = tracker.checkBudget({});
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain('Daily cost limit');
    });

    it('denies when prior cost data is unavailable for a configured daily budget', () => {
      const budget: BudgetConfig = { dailyCostLimit: 0.01 };
      const tracker = createCostTracker(budget);

      tracker.record({
        model: 'gpt-4o',
        provider: 'openai',
        operation: 'generate',
        usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
        cost: null,
        latencyMs: 200,
      });

      const result = tracker.checkBudget({});
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain('Cost data unavailable');
    });

    it('enforces per-tenant daily limit', () => {
      const budget: BudgetConfig = { perTenantDailyLimit: 0.005 };
      const tracker = createCostTracker(budget);

      tracker.record({
        model: 'gpt-4o',
        provider: 'openai',
        operation: 'generate',
        usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
        cost: 0.005,
        latencyMs: 200,
        tenantId: 't1',
      });

      expect(tracker.checkBudget({ tenantId: 't1' }).allowed).toBe(false);
      expect(tracker.checkBudget({ tenantId: 't2' }).allowed).toBe(true);
    });

    it('allows when under budget', () => {
      const budget: BudgetConfig = {
        maxTokensPerRequest: 5000,
        dailyCostLimit: 100,
        perTenantDailyLimit: 50,
      };
      const tracker = createCostTracker(budget);

      const result = tracker.checkBudget({
        tenantId: 't1',
        estimatedTokens: 1000,
      });
      expect(result.allowed).toBe(true);
    });

    it('enforces daily cost limit using estimated USD for media pre-checks', () => {
      const budget: BudgetConfig = { dailyCostLimit: 1 };
      const tracker = createCostTracker(budget);

      tracker.record({
        model: 'gpt-4o',
        provider: 'openai',
        operation: 'generate',
        usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
        cost: 0.8,
        latencyMs: 200,
      });

      const result = tracker.checkBudget({ estimatedCostUsd: 0.25 });
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain('Daily cost limit reached');
      expect(result.reason).toContain('$1.0500');
    });
  });

  describe('syncCosts', () => {
    it('returns error when no usage clients configured', async () => {
      const tracker = createCostTracker();
      const result = await tracker.syncCosts?.();
      expect(result?.synced).toBe(false);
      expect(result?.error).toContain('No usage API clients');
    });

    it('fetches costs from usage API client', async () => {
      const mockClient: UsageAPIClient = {
        provider: 'openai',
        fetchUsage: vi.fn(async () => ({
          totalCost: 1.5,
          currency: 'usd',
          entries: [
            { model: 'gpt-4o', inputTokens: 1000, outputTokens: 500, cost: 1.5, requestCount: 10 },
          ],
        })),
      };

      const tracker = createCostTracker(undefined, [mockClient]);
      const result = await tracker.syncCosts?.();
      expect(result?.synced).toBe(true);
      expect(result?.totalCost).toBe(1.5);
      expect(mockClient.fetchUsage).toHaveBeenCalled();
    });

    it('handles usage API errors gracefully', async () => {
      const failingClient: UsageAPIClient = {
        provider: 'openai',
        fetchUsage: vi.fn(async () => {
          throw new UsageAPIError('openai', 'OpenAI Usage API returned 401: Unauthorized');
        }),
      };

      const tracker = createCostTracker(undefined, [failingClient]);
      const result = await tracker.syncCosts?.();
      expect(result?.synced).toBe(false);
      expect(result?.error).toContain('401');
    });
  });

  describe('memory bounds & day rollover', () => {
    it('caps retained records to maxRecords while keeping daily budget totals exact', () => {
      const tracker = createCostTracker({ dailyCostLimit: 100, maxRecords: 50 });

      for (let i = 0; i < 200; i++) {
        tracker.record({
          model: 'gpt-4o',
          provider: 'openai',
          operation: 'generate',
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          cost: 0.1,
          latencyMs: 5,
          tenantId: i % 2 === 0 ? 't1' : 't2',
        });
      }

      expect(tracker.getRecords()).toHaveLength(50);
      const daily = tracker.getDailyUsage();
      expect(daily.requestCount).toBe(200);
      expect(daily.totalTokens).toBe(3000);
      expect(daily.totalCost).toBeCloseTo(20, 4);
      expect(tracker.getDailyUsage('t1').requestCount).toBe(100);
      expect(tracker.getDailyUsage('t2').requestCount).toBe(100);
    });

    it('resets daily counters on midnight rollover without dropping getRecords() history', () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date(2026, 4, 1, 23, 59, 0));
        const tracker = createCostTracker({ dailyCostLimit: 1, maxRecords: 100 });
        tracker.record({
          model: 'gpt-4o',
          provider: 'openai',
          operation: 'generate',
          usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
          cost: 1,
          latencyMs: 10,
          tenantId: 't1',
        });
        expect(tracker.checkBudget({}).allowed).toBe(false);

        vi.setSystemTime(new Date(2026, 4, 2, 0, 1, 0));
        expect(tracker.checkBudget({}).allowed).toBe(true);
        expect(tracker.getDailyUsage().requestCount).toBe(0);
        expect(tracker.getDailyUsage('t1').requestCount).toBe(0);
        expect(tracker.getRecords()).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('re-syncs across multiple day rollovers and rejects invalid record identity', () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date(2026, 4, 1, 23, 59, 59, 900));
        const tracker = createCostTracker({ dailyCostLimit: 2, maxRecords: 10 });
        expect(() =>
          tracker.record({
            id: '',
            model: 'gpt-4o',
            provider: 'openai',
            operation: 'generate',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            cost: 0.5,
            latencyMs: 5,
          }),
        ).toThrow('Invalid AI cost record identity');
        expect(() =>
          tracker.record({
            timestamp: new Date('invalid'),
            model: 'gpt-4o',
            provider: 'openai',
            operation: 'generate',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            cost: 0.5,
            latencyMs: 5,
          }),
        ).toThrow('Invalid AI cost record identity');

        tracker.record({
          model: 'gpt-4o',
          provider: 'openai',
          operation: 'generate',
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          cost: 1.5,
          latencyMs: 5,
        });
        expect(tracker.checkBudget({ estimatedCostUsd: 0.6 }).allowed).toBe(false);

        // Exact local midnight rollover
        vi.setSystemTime(new Date(2026, 4, 2, 0, 0, 0, 0));
        expect(tracker.checkBudget({ estimatedCostUsd: 0.6 }).allowed).toBe(true);
        tracker.record({
          model: 'gpt-4o',
          provider: 'openai',
          operation: 'generate',
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          cost: 0.4,
          latencyMs: 5,
        });
        expect(tracker.getDailyUsage().totalCost).toBeCloseTo(0.4, 6);

        // Second rollover two days later
        vi.setSystemTime(new Date(2026, 4, 4, 12, 0, 0, 0));
        expect(tracker.getDailyUsage().requestCount).toBe(0);
        expect(tracker.getRecords()).toHaveLength(2);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
