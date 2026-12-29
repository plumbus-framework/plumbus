import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineFlow } from '../../define/defineFlow.js';
import { FlowStepType } from '../../types/enums.js';
import { createFlowEngine } from '../engine.js';
import { FlowRegistry } from '../registry.js';
import { FlowStatus } from '../state-machine.js';

const dialect = new PgDialect();

interface MockRow {
  id: string;
  flowName: string;
  currentStep: string | null;
  status: string;
  waitingForEvent: string | null;
  tenantId: string | null;
  leaseToken: string | null;
  waitKind: string | null;
  retryCount: number;
  correlationId: string | null;
  state: unknown;
}

function createBatchMockDb(rows: MockRow[], opts?: { onAfterSelect?: () => void }) {
  const stats = { selects: 0, updates: 0, updateSqls: [] as string[] };
  const db = {
    select: vi.fn().mockImplementation((fields?: Record<string, unknown>) => ({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockImplementation((where: SQL) => {
          const { sql, params } = dialect.sqlToQuery(where);
          const exec = async (lim?: number) => {
            stats.selects++;
            const filtered = rows.filter((r) => {
              if (sql.includes('"status" = ') && r.status !== FlowStatus.Waiting) return false;
              if (sql.includes('"waiting_for_event" = ') && !params.includes(r.waitingForEvent)) {
                return false;
              }
              if (sql.includes('"tenant_id" is null') && r.tenantId !== null) return false;
              const tenantMatch = sql.match(/"flow_executions"\."tenant_id" = \$(\d+)/);
              if (tenantMatch && r.tenantId !== params[Number(tenantMatch[1]) - 1]) return false;
              return true;
            });
            const sliced = lim !== undefined ? filtered.slice(0, lim) : filtered;
            const result = sliced.map((r) => {
              if (!fields) return { ...r };
              const obj: Record<string, unknown> = {};
              for (const k of Object.keys(fields)) {
                obj[k] = r[k as keyof MockRow];
              }
              return obj;
            });
            opts?.onAfterSelect?.();
            return result;
          };
          let promise: Promise<unknown[]> | undefined;
          const run = (lim?: number) => {
            if (!promise) promise = exec(lim);
            return promise;
          };
          return {
            limit: (lim: number) => run(lim),
            then: (res: (v: unknown) => void, rej: (e: unknown) => void) => run().then(res, rej),
          };
        }),
      }),
    })),
    update: vi.fn().mockReturnValue({
      set: vi.fn().mockImplementation((values: Record<string, unknown>) => ({
        where: vi.fn().mockImplementation((where: SQL) => {
          const { sql, params } = dialect.sqlToQuery(where);
          stats.updates++;
          stats.updateSqls.push(sql);
          const paramSet = new Set(params);
          const tenantMatch = sql.match(/"flow_executions"\."tenant_id" = \$(\d+)/);
          const expectedTenant = tenantMatch ? params[Number(tenantMatch[1]) - 1] : undefined;
          const requireNullTenant = sql.includes('"tenant_id" is null');
          const requireNullToken = sql.includes('"lease_token" is null');

          const hit: MockRow[] = [];
          for (const row of rows) {
            if (row.status !== FlowStatus.Waiting) continue;
            if (!paramSet.has(row.id)) continue;
            if (requireNullToken && row.leaseToken !== null) continue;
            if (!requireNullToken && row.leaseToken !== null && !paramSet.has(row.leaseToken)) {
              continue;
            }
            if (requireNullTenant && row.tenantId !== null) continue;
            if (expectedTenant !== undefined && row.tenantId !== expectedTenant) continue;
            Object.assign(row, values);
            hit.push(row);
          }

          return {
            returning: async (retFields?: Record<string, unknown>) =>
              hit.map((r) => {
                if (!retFields) return { ...r };
                const obj: Record<string, unknown> = {};
                for (const k of Object.keys(retFields)) {
                  obj[k] = r[k as keyof MockRow];
                }
                return obj;
              }),
          };
        }),
      })),
    }),
  };
  return { db: db as any, stats };
}

function makeRegistry() {
  const registry = new FlowRegistry();
  registry.register(
    defineFlow({
      name: 'flow-a',
      domain: 'orders',
      input: z.object({}),
      steps: [
        { name: 'wait_a', type: FlowStepType.Wait, event: 'evt.ready' },
        { name: 'next_a', type: FlowStepType.Capability },
      ],
    }),
  );
  registry.register(
    defineFlow({
      name: 'flow-b',
      domain: 'orders',
      input: z.object({}),
      steps: [
        { name: 'wait_b', type: FlowStepType.Wait, event: 'evt.ready' },
        { name: 'next_b', type: FlowStepType.Capability },
      ],
    }),
  );
  return registry;
}

describe('batched resumeWaitingByEvent', () => {
  it('batches homogeneous waiting rows into 1 SELECT + 1 UPDATE and wakes concurrently', async () => {
    const rows: MockRow[] = Array.from({ length: 50 }, (_, i) => ({
      id: `exec-${i}`,
      flowName: 'flow-a',
      currentStep: 'wait_a',
      status: FlowStatus.Waiting,
      waitingForEvent: 'evt.ready',
      tenantId: 'tenant-1',
      leaseToken: null,
      waitKind: 'event',
      retryCount: 0,
      correlationId: `corr-${i}`,
      state: { idx: i },
    }));
    const { db, stats } = createBatchMockDb(rows);
    const woken: Array<{ id: string; correlationId?: string }> = [];
    const engine = createFlowEngine({
      db,
      registry: makeRegistry(),
      onFlowStepEnqueue: async (id, correlationId) => {
        woken.push({ id, correlationId });
      },
      stepDeps: { executeCapability: vi.fn(), evaluateCondition: () => true },
    });

    const resumed = await engine.resumeWaitingByEvent(
      'evt.ready',
      { approved: true },
      { tenantId: 'tenant-1' },
    );

    expect(resumed).toHaveLength(50);
    expect(stats.selects).toBe(1);
    expect(stats.updates).toBe(1);
    expect(woken).toHaveLength(50);
    for (const row of rows) {
      expect(row.status).toBe(FlowStatus.Created);
      expect(row.currentStep).toBe('next_a');
      expect(row.state).toEqual({ approved: true });
      expect(row.waitingForEvent).toBeNull();
    }
  });

  it('groups by flow/step and handles non-null lease tokens, concurrent cancellation, and undefined signal', async () => {
    const rows: MockRow[] = [
      {
        id: 'exec-a1',
        flowName: 'flow-a',
        currentStep: 'wait_a',
        status: FlowStatus.Waiting,
        waitingForEvent: 'evt.ready',
        tenantId: 'tenant-1',
        leaseToken: 'tok-a1',
        waitKind: 'event',
        retryCount: 0,
        correlationId: 'c1',
        state: { keep: 'a1' },
      },
      {
        id: 'exec-a2',
        flowName: 'flow-a',
        currentStep: 'wait_a',
        status: FlowStatus.Waiting,
        waitingForEvent: 'evt.ready',
        tenantId: 'tenant-1',
        leaseToken: 'tok-a2',
        waitKind: 'event',
        retryCount: 0,
        correlationId: 'c2',
        state: { keep: 'a2' },
      },
      {
        id: 'exec-b1',
        flowName: 'flow-b',
        currentStep: 'wait_b',
        status: FlowStatus.Waiting,
        waitingForEvent: 'evt.ready',
        tenantId: 'tenant-1',
        leaseToken: null,
        waitKind: 'event',
        retryCount: 0,
        correlationId: 'c3',
        state: { keep: 'b1' },
      },
    ];
    // Simulate exec-a2 being concurrently cancelled between SELECT and UPDATE
    const { db, stats } = createBatchMockDb(rows, {
      onAfterSelect: () => {
        const target = rows.find((r) => r.id === 'exec-a2');
        if (target) target.status = FlowStatus.Cancelled;
      },
    });
    const engine = createFlowEngine({
      db,
      registry: makeRegistry(),
      stepDeps: { executeCapability: vi.fn(), evaluateCondition: () => true },
    });

    const resumed = await engine.resumeWaitingByEvent('evt.ready', undefined, {
      tenantId: 'tenant-1',
    });

    expect(resumed).toEqual(['exec-a1', 'exec-b1']);
    expect(stats.selects).toBe(1);
    expect(stats.updates).toBe(2); // 1 group for next_a (non-null tokens), 1 for next_b (null token)
    expect(rows[0]).toMatchObject({
      status: FlowStatus.Created,
      currentStep: 'next_a',
      state: { keep: 'a1' },
    });
    expect(rows[1]).toMatchObject({ status: FlowStatus.Cancelled, state: { keep: 'a2' } });
    expect(rows[2]).toMatchObject({
      status: FlowStatus.Created,
      currentStep: 'next_b',
      state: { keep: 'b1' },
    });
  });

  it('throws when a matched waiting row references an unregistered flow', async () => {
    const rows: MockRow[] = [
      {
        id: 'exec-missing',
        flowName: 'unknown-flow',
        currentStep: 'wait',
        status: FlowStatus.Waiting,
        waitingForEvent: 'evt.ready',
        tenantId: 'tenant-1',
        leaseToken: null,
        waitKind: 'event',
        retryCount: 0,
        correlationId: null,
        state: {},
      },
    ];
    const { db } = createBatchMockDb(rows);
    const engine = createFlowEngine({
      db,
      registry: makeRegistry(),
      stepDeps: { executeCapability: vi.fn(), evaluateCondition: () => true },
    });

    await expect(
      engine.resumeWaitingByEvent('evt.ready', {}, { tenantId: 'tenant-1' }),
    ).rejects.toThrow('Flow "unknown-flow" not registered');
  });

  it('isolates dropped wake failures without losing resumed execution IDs', async () => {
    const rows: MockRow[] = Array.from({ length: 4 }, (_, i) => ({
      id: `exec-${i}`,
      flowName: 'flow-a',
      currentStep: 'wait_a',
      status: FlowStatus.Waiting,
      waitingForEvent: 'evt.ready',
      tenantId: 'tenant-1',
      leaseToken: null,
      waitKind: 'event',
      retryCount: 0,
      correlationId: `corr-${i}`,
      state: {},
    }));
    const { db } = createBatchMockDb(rows);
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const engine = createFlowEngine({
      db,
      registry: makeRegistry(),
      logger,
      onFlowStepEnqueue: async (id) => {
        if (id === 'exec-1') throw new Error('Redis disconnected');
      },
      stepDeps: { executeCapability: vi.fn(), evaluateCondition: () => true },
    });

    const resumed = await engine.resumeWaitingByEvent('evt.ready', {}, { tenantId: 'tenant-1' });
    expect(resumed).toEqual(['exec-0', 'exec-1', 'exec-2', 'exec-3']);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});
