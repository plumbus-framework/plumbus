// Batched claims on the per-tenant path: which planes a drain revisits, what keeps a plane from
// backing off as idle, and what the pending gauge counts.

import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPlumbusMetrics } from '../../observability/metrics.js';
import { createOutboxDispatcher } from '../dispatcher.js';
import type { EventQueue } from '../queue.js';

const TRACEPARENT = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';

/** A plane that answers the dispatcher's statements from a count of pending events. */
function makePlane(options: { pending: number; waitingRetries?: number }) {
  let pending = options.pending;
  let claims = 0;
  const execute = vi.fn(async (statement: SQL) => {
    const text = new PgDialect().sqlToQuery(statement).sql;
    if (text.includes('COUNT(*)')) return [{ count: pending + (options.waitingRetries ?? 0) }];
    if (text.includes('AS waiting')) return options.waitingRetries ? [{ waiting: 1 }] : [];
    claims += 1;
    const take = Math.min(pending, 2);
    pending -= take;
    return Array.from({ length: take }, (_, i) => ({
      id: `event-${claims}-${i}`,
      eventType: 'order.placed',
      payload: {},
      actor: 'u',
      traceparent: TRACEPARENT,
      correlationId: 'c',
      occurredAt: new Date(),
      claimOrder: i,
    }));
  });
  const db = {
    execute,
    update: () => ({ set: () => ({ where: () => Promise.resolve({ rowCount: 1 }) }) }),
  };
  return { db, claims: () => claims };
}

function setUp(
  planes: Record<string, ReturnType<typeof makePlane>>,
  options: Partial<Parameters<typeof createOutboxDispatcher>[0]> = {},
) {
  const published: unknown[] = [];
  const queue: EventQueue = {
    durable: true,
    publish: async (envelope) => void published.push(envelope),
    publishMany: async (envelopes) => void published.push(...envelopes),
    subscribe: () => () => {},
    close: async () => {},
  };
  const dispatcher = createOutboxDispatcher({
    db: {} as never,
    queue,
    batchSize: 2,
    pollIntervalMs: 1_000,
    resolver: {
      resolve: async (tenantRef: string) => ({
        // A new handle each visit, as a lease may give.
        db: { ...planes[tenantRef]?.db } as never,
        coreSchema: 'core_plumbus',
        packageSchemaPrefix: 'pkg_',
        tenantRef,
      }),
    },
    listTenantRefs: () => Object.keys(planes),
    ...options,
  });
  return { dispatcher, published };
}

describe('outbox dispatcher: batches on tenant planes', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('revisits only the plane with a full batch until it is drained', async () => {
    const busy = makePlane({ pending: 25 });
    const quiet = makePlane({ pending: 1 });
    const { dispatcher, published } = setUp({ busy, quiet });

    dispatcher.start();
    await vi.advanceTimersByTimeAsync(900);
    expect(published).toHaveLength(26);
    expect(published[0]).toMatchObject({ traceparent: TRACEPARENT });
    // 12 full batches and the one that came back short.
    expect(busy.claims()).toBe(13);
    expect(quiet.claims()).toBe(1);

    await vi.advanceTimersByTimeAsync(200);
    expect(quiet.claims()).toBe(2);
    dispatcher.stop();
  });

  it('does not back off a plane whose only events are retries waiting for their delay', async () => {
    const waiting = makePlane({ pending: 0, waitingRetries: 1 });
    const idle = makePlane({ pending: 0 });
    const { dispatcher } = setUp({ waiting, idle }, { idlePlaneBackoffMaxMs: 60_000 });

    for (let i = 0; i < 4; i++) {
      await dispatcher.poll();
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(waiting.claims()).toBe(4);
    expect(idle.claims()).toBeLessThan(4);
  });

  it('counts the waiting events of every plane in the pending gauge', async () => {
    const metrics = createPlumbusMetrics();
    const set = vi.spyOn(metrics.outboxPending, 'set');
    const { dispatcher } = setUp(
      { a: makePlane({ pending: 3 }), b: makePlane({ pending: 4 }) },
      { metrics },
    );
    await dispatcher.poll();
    expect(set).toHaveBeenLastCalledWith(7);
  });
});
