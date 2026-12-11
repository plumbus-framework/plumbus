import { describe, expect, it } from 'vitest';
import { createCostTracker } from '../../ai/cost-tracker.js';
import { createExplainabilityTracker } from '../../ai/explainability.js';
import { maskSensitiveValues } from '../../data/mask-fields.js';
import { createInMemoryQueue } from '../../events/queue.js';
import { createFlowEngine } from '../../flows/engine.js';
import { FlowRegistry } from '../../flows/registry.js';
import { createTracer } from '../../observability/metrics.js';
import { assertBoundedHeapGrowth, assertGarbageCollected } from '../memory.js';

describe('@plumbus/core Tier 2 memory & GC regressions', () => {
  it('assertGarbageCollected verifies collection and catches retained leaks', async () => {
    await assertGarbageCollected(
      (sentinel) => {
        expect(sentinel.payload.byteLength).toBeGreaterThan(0);
      },
      { label: 'unretained-sentinel', sentinelBytes: 256 * 1024 },
    );

    const leaked: unknown[] = [];
    await expect(
      assertGarbageCollected(
        (sentinel) => {
          leaked.push(sentinel);
        },
        { label: 'intentionally-leaked-sentinel', sentinelBytes: 64 * 1024, maxGcRounds: 2 },
      ),
    ).rejects.toThrow(/Memory leak detected/);
    leaked.length = 0;
  });

  it('CostTracker bounds memory via ring buffer and releases overwritten records', async () => {
    const tracker = createCostTracker({ maxRecords: 200 });

    await assertBoundedHeapGrowth({
      label: 'CostTracker ring buffer',
      warmup: 250,
      iterations: 2_000,
      maxBytesPerIteration: 512,
      fn: (i) => {
        tracker.record({
          model: 'gpt-4o',
          provider: 'openai',
          operation: 'generate',
          usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
          cost: 0.001,
          latencyMs: 10,
          tenantId: `tenant-${i % 10}`,
          status: 'success',
        });
      },
    });
    expect(tracker.getRecords()).toHaveLength(200);
  });

  it('AIExplainabilityTracker releases sentinel objects overwritten in its ring buffer', async () => {
    const tracker = createExplainabilityTracker({ maxRecords: 16 });

    await assertGarbageCollected(
      (sentinel) => {
        tracker.record({
          operation: 'generate',
          input: { sentinel },
          output: { ok: true },
          latencyMs: 1,
        });
        for (let i = 0; i < 32; i += 1) {
          tracker.record({
            operation: 'generate',
            input: { i },
            output: { ok: true },
            latencyMs: 1,
          });
        }
      },
      { label: 'AIExplainabilityTracker evicted record' },
    );
    expect(tracker.getRecords()).toHaveLength(16);
  });

  it('createTracer bounds finished spans and releases spans on flush()', async () => {
    const tracer = createTracer(undefined, undefined, { maxFinishedSpans: 32 });

    await assertGarbageCollected(
      (sentinel) => {
        const span = tracer.startSpan('op', { attributes: { sentinel: sentinel as never } });
        span.end();
        tracer.flush();
      },
      { label: 'createTracer flushed span' },
    );

    await assertBoundedHeapGrowth({
      label: 'createTracer ring buffer',
      warmup: 50,
      iterations: 1_500,
      maxBytesPerIteration: 512,
      fn: (i) => {
        const span = tracer.startSpan(`span-${i}`, { attributes: { i } });
        span.end();
      },
    });
    expect(tracer.getFinishedSpans()).toHaveLength(32);
  });

  it('createInMemoryQueue drains settled deliveries and collects sentinel payloads', async () => {
    const queue = createInMemoryQueue();
    let handled = 0;
    queue.subscribe(async () => {
      handled += 1;
    });

    await assertGarbageCollected(
      async (sentinel) => {
        await queue.publish({
          id: 'evt-sentinel',
          eventType: 'test.gc',
          version: '1',
          occurredAt: new Date(),
          actor: 'u1',
          correlationId: 'c1',
          payload: { sentinel },
        });
      },
      { label: 'createInMemoryQueue settled payload' },
    );

    await assertBoundedHeapGrowth({
      label: 'createInMemoryQueue publish/deliver soak',
      warmup: 50,
      iterations: 1_000,
      maxBytesPerIteration: 512,
      fn: async (i) => {
        await queue.publish({
          id: `evt-${i}`,
          eventType: 'test.soak',
          version: '1',
          occurredAt: new Date(),
          actor: 'u1',
          correlationId: `c-${i}`,
          payload: { i },
        });
      },
    });
    expect(handled).toBeGreaterThan(1_000);
    await queue.close();
  });

  it('createFlowEngine releases claim entries across lease-loss churn', async () => {
    const registry = new FlowRegistry();
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [],
          }),
        }),
      }),
      execute: async () => [],
    };
    const engine = createFlowEngine({
      db: db as never,
      registry,
      stepDeps: {
        executeCapability: async () => ({ success: true }),
        evaluateCondition: () => true,
      },
      workerId: 'soak-worker',
    });

    for (let i = 0; i < 200; i += 1) {
      await expect(engine.runNext(`missing-${i}`, {} as never, `lease-${i}`)).rejects.toThrow();
    }
    expect(engine.activeClaimCount).toBe(0);
  });

  it('maskSensitiveValues handles circular object churn with bounded heap', async () => {
    const maskKeys = new Set(['secret', 'ssn']);

    await assertBoundedHeapGrowth({
      label: 'maskSensitiveValues circular churn',
      warmup: 100,
      iterations: 2_000,
      maxBytesPerIteration: 512,
      fn: (i) => {
        const obj: Record<string, unknown> = {
          id: i,
          secret: `sec-${i}`,
          nested: { ssn: '123-45-6789', ok: 'yes' },
        };
        obj.self = obj;
        const masked = maskSensitiveValues(obj, maskKeys) as Record<string, unknown>;
        expect(masked.self).toBe('[Circular]');
      },
    });
  });
});
