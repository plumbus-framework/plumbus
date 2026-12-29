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
        returning: vi.fn(),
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

  it('resumes and wakes all valid waiters before throwing on an unregistered-flow orphan', async () => {
    const rows: MockRow[] = [
      {
        id: 'exec-orphan',
        flowName: 'removed-flow',
        currentStep: 'wait_removed',
        status: FlowStatus.Waiting,
        waitingForEvent: 'evt.ready',
        tenantId: 'tenant-1',
        leaseToken: null,
        waitKind: 'event',
        retryCount: 0,
        correlationId: 'corr-orphan',
        state: {},
      },
      {
        id: 'exec-valid-1',
        flowName: 'flow-a',
        currentStep: 'wait_a',
        status: FlowStatus.Waiting,
        waitingForEvent: 'evt.ready',
        tenantId: 'tenant-1',
        leaseToken: null,
        waitKind: 'event',
        retryCount: 0,
        correlationId: 'corr-1',
        state: {},
      },
      {
        id: 'exec-valid-2',
        flowName: 'flow-a',
        currentStep: 'wait_a',
        status: FlowStatus.Waiting,
        waitingForEvent: 'evt.ready',
        tenantId: 'tenant-1',
        leaseToken: null,
        waitKind: 'event',
        retryCount: 0,
        correlationId: 'corr-2',
        state: {},
      },
      {
        id: 'exec-valid-3',
        flowName: 'flow-b',
        currentStep: 'wait_b',
        status: FlowStatus.Waiting,
        waitingForEvent: 'evt.ready',
        tenantId: 'tenant-1',
        leaseToken: null,
        waitKind: 'event',
        retryCount: 0,
        correlationId: 'corr-3',
        state: {},
      },
    ];
    const { db } = createBatchMockDb(rows);
    const woken: string[] = [];
    const engine = createFlowEngine({
      db,
      registry: makeRegistry(),
      onFlowStepEnqueue: async (id) => {
        woken.push(id);
      },
      stepDeps: { executeCapability: vi.fn(), evaluateCondition: () => true },
    });

    await expect(
      engine.resumeWaitingByEvent('evt.ready', { ok: true }, { tenantId: 'tenant-1' }),
    ).rejects.toThrow('Flow "removed-flow" not registered');

    // All 3 valid waiters were resumed and awakened despite the orphan row appearing first
    expect(rows[0]?.status).toBe(FlowStatus.Waiting);
    expect(rows[1]).toMatchObject({ status: FlowStatus.Created, currentStep: 'next_a' });
    expect(rows[2]).toMatchObject({ status: FlowStatus.Created, currentStep: 'next_a' });
    expect(rows[3]).toMatchObject({ status: FlowStatus.Created, currentStep: 'next_b' });
    expect(woken.sort()).toEqual(['exec-valid-1', 'exec-valid-2', 'exec-valid-3']);
  });

  it('falls back to individual guarded updates when DB adapter lacks .returning()', async () => {
    const rows: MockRow[] = [
      {
        id: 'exec-1',
        flowName: 'flow-a',
        currentStep: 'wait_a',
        status: FlowStatus.Waiting,
        waitingForEvent: 'evt.ready',
        tenantId: 'tenant-1',
        leaseToken: null,
        waitKind: 'event',
        retryCount: 0,
        correlationId: 'c1',
        state: {},
      },
      {
        id: 'exec-2',
        flowName: 'flow-a',
        currentStep: 'wait_a',
        status: FlowStatus.Waiting,
        waitingForEvent: 'evt.ready',
        tenantId: 'tenant-1',
        leaseToken: null,
        waitKind: 'event',
        retryCount: 0,
        correlationId: 'c2',
        state: {},
      },
      {
        id: 'exec-3',
        flowName: 'flow-a',
        currentStep: 'wait_a',
        status: FlowStatus.Waiting,
        waitingForEvent: 'evt.ready',
        tenantId: 'tenant-1',
        leaseToken: null,
        waitKind: 'event',
        retryCount: 0,
        correlationId: 'c3',
        state: {},
      },
    ];

    // Non-RETURNING mock adapter: .where() resolves to { rowCount } without .returning()
    let updateCalls = 0;
    const nonReturningDb = {
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(async () => {
            const snapshot = rows.map((r) => ({ ...r }));
            // Simulate exec-1 and exec-3 concurrently cancelled/superseded right after SELECT
            if (rows[0]) rows[0].status = FlowStatus.Cancelled;
            if (rows[2]) rows[2].leaseToken = 'stolen-token';
            return snapshot;
          }),
        }),
      }),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockImplementation((values: Record<string, unknown>) => ({
          where: vi.fn().mockImplementation(async (where: SQL) => {
            updateCalls++;
            const { sql, params } = dialect.sqlToQuery(where);
            const idMatch = sql.match(/"flow_executions"\."id" = \$(\d+)/);
            const targetId = idMatch ? params[Number(idMatch[1]) - 1] : undefined;
            const requireNullToken = sql.includes('"lease_token" is null');
            let matched = 0;
            for (const row of rows) {
              if (targetId !== undefined && row.id !== targetId) continue;
              if (row.status !== FlowStatus.Waiting) continue;
              if (requireNullToken && row.leaseToken !== null) continue;
              Object.assign(row, values);
              matched++;
            }
            return { rowCount: matched };
          }),
        })),
      }),
    };

    const woken: string[] = [];
    const engine = createFlowEngine({
      db: nonReturningDb as any,
      registry: makeRegistry(),
      onFlowStepEnqueue: async (id) => {
        woken.push(id);
      },
      stepDeps: { executeCapability: vi.fn(), evaluateCondition: () => true },
    });

    const resumed = await engine.resumeWaitingByEvent(
      'evt.ready',
      { done: true },
      { tenantId: 'tenant-1' },
    );

    // Only the 1 still-valid row (exec-2) is returned and awakened; individual updates ran
    expect(updateCalls).toBe(3);
    expect(resumed).toEqual(['exec-2']);
    expect(woken).toEqual(['exec-2']);
    expect(rows[0]?.status).toBe(FlowStatus.Cancelled);
    expect(rows[1]?.status).toBe(FlowStatus.Created);
    expect(rows[2]?.status).toBe(FlowStatus.Waiting);
  });

  it('does not drop partial updates when .set() exposes .returning() but .where() does not (lazy and eager builders)', async () => {
    const makeRows = (): MockRow[] => [
      {
        id: 'exec-1',
        flowName: 'flow-a',
        currentStep: 'wait_a',
        status: FlowStatus.Waiting,
        waitingForEvent: 'evt.ready',
        tenantId: 'tenant-1',
        leaseToken: null,
        waitKind: 'event',
        retryCount: 0,
        correlationId: 'c1',
        state: {},
      },
      {
        id: 'exec-2',
        flowName: 'flow-a',
        currentStep: 'wait_a',
        status: FlowStatus.Waiting,
        waitingForEvent: 'evt.ready',
        tenantId: 'tenant-1',
        leaseToken: null,
        waitKind: 'event',
        retryCount: 0,
        correlationId: 'c2',
        state: {},
      },
      {
        id: 'exec-3',
        flowName: 'flow-a',
        currentStep: 'wait_a',
        status: FlowStatus.Waiting,
        waitingForEvent: 'evt.ready',
        tenantId: 'tenant-1',
        leaseToken: null,
        waitKind: 'event',
        retryCount: 0,
        correlationId: 'c3',
        state: {},
      },
    ];

    // 1. Lazy builder: .set() advertises .returning(), .where() returns a thenable WITHOUT .returning()
    {
      const rows = makeRows();
      let executedUpdates = 0;
      const lazyStubDb = {
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockImplementation(async () => {
              const snapshot = rows.map((r) => ({ ...r }));
              // Concurrently cancel exec-1 right after SELECT
              if (rows[0]) rows[0].status = FlowStatus.Cancelled;
              return snapshot;
            }),
          }),
        }),
        update: vi.fn().mockReturnValue({
          set: vi.fn().mockImplementation((values: Record<string, unknown>) => ({
            returning: vi.fn(),
            where: vi.fn().mockImplementation((where: SQL) => ({
              // Lazy thenable without .returning()
              then: (res: (v: unknown) => void, rej: (e: unknown) => void) =>
                Promise.resolve()
                  .then(() => {
                    executedUpdates++;
                    const { sql, params } = dialect.sqlToQuery(where);
                    const paramSet = new Set(params);
                    const requireNullToken = sql.includes('"lease_token" is null');
                    let matched = 0;
                    for (const row of rows) {
                      if (!paramSet.has(row.id)) continue;
                      if (row.status !== FlowStatus.Waiting) continue;
                      if (requireNullToken && row.leaseToken !== null) continue;
                      Object.assign(row, values);
                      matched++;
                    }
                    return { rowCount: matched };
                  })
                  .then(res, rej),
            })),
          })),
        }),
      };

      const woken: string[] = [];
      const engine = createFlowEngine({
        db: lazyStubDb as any,
        registry: makeRegistry(),
        onFlowStepEnqueue: async (id) => {
          woken.push(id);
        },
        stepDeps: { executeCapability: vi.fn(), evaluateCondition: () => true },
      });

      const resumed = await engine.resumeWaitingByEvent(
        'evt.ready',
        { ok: true },
        { tenantId: 'tenant-1' },
      );

      expect(executedUpdates).toBe(3); // Batch thenable never executed; fell back cleanly to 3 single updates
      expect(resumed).toEqual(['exec-2', 'exec-3']);
      expect(woken).toEqual(['exec-2', 'exec-3']);
      expect(rows[0]?.status).toBe(FlowStatus.Cancelled);
      expect(rows[1]?.status).toBe(FlowStatus.Created);
      expect(rows[2]?.status).toBe(FlowStatus.Created);
    }

    // 2. Eager async builder: .set() advertises .returning(), .where() eagerly mutates and returns a Promise
    {
      const rows = makeRows();
      let initialSelectDone = false;
      const eagerStubDb = {
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockImplementation(async () => {
              const snapshot = rows.map((r) => ({ ...r }));
              if (!initialSelectDone) {
                initialSelectDone = true;
                // Concurrently cancel exec-1 right after initial SELECT
                if (rows[0]) rows[0].status = FlowStatus.Cancelled;
              }
              return snapshot;
            }),
          }),
        }),
        update: vi.fn().mockReturnValue({
          set: vi.fn().mockImplementation((values: Record<string, unknown>) => ({
            returning: vi.fn(),
            where: vi.fn().mockImplementation(async (where: SQL) => {
              const { sql, params } = dialect.sqlToQuery(where);
              const paramSet = new Set(params);
              const requireNullToken = sql.includes('"lease_token" is null');
              let matched = 0;
              for (const row of rows) {
                if (!paramSet.has(row.id)) continue;
                if (row.status !== FlowStatus.Waiting) continue;
                if (requireNullToken && row.leaseToken !== null) continue;
                Object.assign(row, values);
                matched++;
              }
              return { rowCount: matched };
            }),
          })),
        }),
      };

      const woken: string[] = [];
      const engine = createFlowEngine({
        db: eagerStubDb as any,
        registry: makeRegistry(),
        onFlowStepEnqueue: async (id) => {
          woken.push(id);
        },
        stepDeps: { executeCapability: vi.fn(), evaluateCondition: () => true },
      });

      const resumed = await engine.resumeWaitingByEvent(
        'evt.ready',
        { ok: true },
        { tenantId: 'tenant-1' },
      );

      expect(resumed).toEqual(['exec-2', 'exec-3']);
      expect(woken).toEqual(['exec-2', 'exec-3']);
      expect(rows[0]?.status).toBe(FlowStatus.Cancelled);
      expect(rows[1]?.status).toBe(FlowStatus.Created);
      expect(rows[2]?.status).toBe(FlowStatus.Created);
    }
  });

  it('wakes each committed chunk immediately even if a subsequent chunk update fails', async () => {
    const rows: MockRow[] = [
      {
        id: 'exec-a1',
        flowName: 'flow-a',
        currentStep: 'wait_a',
        status: FlowStatus.Waiting,
        waitingForEvent: 'evt.ready',
        tenantId: 'tenant-1',
        leaseToken: null,
        waitKind: 'event',
        retryCount: 0,
        correlationId: 'ca1',
        state: {},
      },
      {
        id: 'exec-a2',
        flowName: 'flow-a',
        currentStep: 'wait_a',
        status: FlowStatus.Waiting,
        waitingForEvent: 'evt.ready',
        tenantId: 'tenant-1',
        leaseToken: null,
        waitKind: 'event',
        retryCount: 0,
        correlationId: 'ca2',
        state: {},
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
        correlationId: 'cb1',
        state: {},
      },
    ];

    const { db } = createBatchMockDb(rows);
    const origUpdate = db.update;
    let updateAttempt = 0;
    db.update = vi.fn().mockImplementation((...args: unknown[]) => {
      updateAttempt++;
      if (updateAttempt === 2) {
        return {
          set: vi.fn().mockReturnValue({
            returning: vi.fn(),
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockRejectedValue(new Error('DB connection lost on chunk 2')),
            }),
          }),
        };
      }
      return origUpdate(...args);
    });

    const woken: string[] = [];
    const engine = createFlowEngine({
      db,
      registry: makeRegistry(),
      onFlowStepEnqueue: async (id) => {
        woken.push(id);
      },
      stepDeps: { executeCapability: vi.fn(), evaluateCondition: () => true },
    });

    await expect(
      engine.resumeWaitingByEvent('evt.ready', { ok: true }, { tenantId: 'tenant-1' }),
    ).rejects.toThrow('DB connection lost on chunk 2');

    // Chunk 1 (flow-a) was already committed and awakened before chunk 2 failed
    expect(woken).toEqual(['exec-a1', 'exec-a2']);
    expect(rows[0]?.status).toBe(FlowStatus.Created);
    expect(rows[1]?.status).toBe(FlowStatus.Created);
    expect(rows[2]?.status).toBe(FlowStatus.Waiting);
  });

  describe('failures on adapters without a usable .returning()', () => {
    const makeRow = (id: string): MockRow => ({
      id,
      flowName: 'flow-a',
      currentStep: 'wait_a',
      status: FlowStatus.Waiting,
      waitingForEvent: 'evt.ready',
      tenantId: 'tenant-1',
      leaseToken: null,
      waitKind: 'event',
      retryCount: 0,
      correlationId: `corr-${id}`,
      state: {},
    });

    function applyUpdate(rows: MockRow[], values: Record<string, unknown>, where: SQL) {
      const params = new Set(dialect.sqlToQuery(where).params);
      const hit = rows.filter((r) => params.has(r.id) && r.status === FlowStatus.Waiting);
      for (const row of hit) Object.assign(row, values);
      return { rowCount: hit.length };
    }

    function makeEngine(db: unknown, woken: string[]) {
      return createFlowEngine({
        db: db as any,
        registry: makeRegistry(),
        onFlowStepEnqueue: async (id) => {
          woken.push(id);
        },
        stepDeps: { executeCapability: vi.fn(), evaluateCondition: () => true },
      });
    }

    it.each([
      ['throws', async () => Promise.reject(new Error('reconciliation query failed'))],
      ['returns no row list', async () => undefined],
      [
        'returns more rows than affected (same-ms concurrent resume)',
        async (rows: MockRow[]) =>
          rows.map((r) => ({
            id: r.id,
            correlationId: r.correlationId,
            status: FlowStatus.Created,
            waitingForEvent: null,
            updatedAt: rows[1]?.updatedAt,
          })),
      ],
      ['returns fewer rows than affected (claimed before reconciliation)', async () => []],
    ])('fails instead of guessing when an eager partial update cannot be reconciled: query %s', async (label, reconcile) => {
      const rows = [makeRow('exec-1'), makeRow('exec-2')];
      let selects = 0;
      const db = {
        select: () => ({
          from: () => ({
            where: async () => {
              selects++;
              if (selects > 1) return reconcile(rows);
              const snapshot = rows.map((r) => ({ ...r }));
              // exec-1 is cancelled between the SELECT and the UPDATE
              if (rows[0]) rows[0].status = FlowStatus.Cancelled;
              return snapshot;
            },
          }),
        }),
        update: () => ({
          set: (values: Record<string, unknown>) => ({
            returning: vi.fn(),
            where: async (where: SQL) => applyUpdate(rows, values, where),
          }),
        }),
      };
      const woken: string[] = [];

      await expect(
        makeEngine(db, woken).resumeWaitingByEvent('evt.ready', {}, { tenantId: 'tenant-1' }),
      ).rejects.toThrow(
        label === 'throws'
          ? 'reconciliation query failed'
          : 'Could not determine which waiting flows were resumed',
      );
      expect(selects).toBe(2);
      expect(woken).toEqual([]);
      expect(rows.map((r) => r.status)).toEqual([FlowStatus.Cancelled, FlowStatus.Created]);
    });

    it.each([
      ['.set() without .returning()', false],
      ['lazy .where() without .returning()', true],
    ])('wakes rows already committed one by one before a later row fails: %s', async (_label, lazy) => {
      const rows = [makeRow('exec-1'), makeRow('exec-2'), makeRow('exec-3')];
      const db = {
        select: () => ({
          from: () => ({ where: async () => rows.map((r) => ({ ...r })) }),
        }),
        update: () => ({
          set: (values: Record<string, unknown>) => {
            const run = async (where: SQL) => {
              if (dialect.sqlToQuery(where).params.includes('exec-2')) {
                throw new Error('DB connection lost on row 2');
              }
              return applyUpdate(rows, values, where);
            };
            if (!lazy) return { where: run };
            return {
              returning: vi.fn(),
              where: (where: SQL) => ({
                then: (res: (v: unknown) => void, rej: (e: unknown) => void) =>
                  run(where).then(res, rej),
              }),
            };
          },
        }),
      };
      const woken: string[] = [];
      let wokenAtRejection: string[] | undefined;

      await expect(
        makeEngine(db, woken)
          .resumeWaitingByEvent('evt.ready', {}, { tenantId: 'tenant-1' })
          .catch((err: unknown) => {
            wokenAtRejection = [...woken];
            throw err;
          }),
      ).rejects.toThrow('DB connection lost on row 2');
      expect(wokenAtRejection).toEqual(['exec-1']);
      expect(rows.map((r) => r.status)).toEqual([
        FlowStatus.Created,
        FlowStatus.Waiting,
        FlowStatus.Waiting,
      ]);
    });
  });
});
