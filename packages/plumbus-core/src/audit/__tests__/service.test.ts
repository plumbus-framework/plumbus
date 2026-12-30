import { describe, expect, it, vi } from 'vitest';
import { PlumbusError } from '../../errors/index.js';
import { ErrorCode } from '../../types/enums.js';
import { bindAuditServiceToTransaction, createAuditService, holdAuditSuccess } from '../service.js';
import { createBatchedAuditWriter } from '../writer.js';

function makeMockDb() {
  const inserted: unknown[] = [];
  return {
    inserted,
    insert: vi.fn().mockReturnValue({
      values: vi.fn().mockImplementation((row: unknown) => {
        inserted.push(row);
        return { onConflictDoNothing: () => Promise.resolve() };
      }),
    }),
  };
}

describe('createAuditService', () => {
  it('records an audit event with correct fields', async () => {
    const db = makeMockDb();
    const service = createAuditService({
      db: db as any,
      auth: {
        userId: 'user-1',
        tenantId: 'tenant-1',
        roles: ['admin'],
        scopes: [],
        provider: 'test',
      },
      component: 'orders',
    });

    await service.record('order.created', { orderId: '123', outcome: 'success' });

    expect(db.insert).toHaveBeenCalledTimes(1);
    expect(db.inserted[0]).toMatchObject({
      actor: 'user-1',
      tenantId: 'tenant-1',
      component: 'orders',
      action: 'order.created',
      outcome: 'success',
    });
  });

  it('defaults actor to anonymous when userId is undefined', async () => {
    const db = makeMockDb();
    const service = createAuditService({
      db: db as any,
      auth: { userId: undefined, roles: [], scopes: [], provider: 'anonymous' },
    });

    await service.record('system.ping');

    expect(db.inserted[0]).toMatchObject({
      actor: 'anonymous',
      component: 'system',
    });
  });

  it('defaults outcome to success when not provided', async () => {
    const db = makeMockDb();
    const service = createAuditService({
      db: db as any,
      auth: { userId: 'u1', roles: [], scopes: [], provider: 'test' },
    });

    await service.record('check');

    expect(db.inserted[0]).toMatchObject({ outcome: 'success' });
  });

  it('strips _maskedFields from stored metadata', async () => {
    const db = makeMockDb();
    const service = createAuditService({
      db: db as any,
      auth: { userId: 'u1', roles: [], scopes: [], provider: 'test' },
    });

    await service.record('sensitive.op', {
      email: '***MASKED***',
      _maskedFields: ['email'],
    });

    const row = db.inserted[0] as Record<string, unknown>;
    expect(row.maskedFields).toEqual(['email']);
    const meta = row.metadata as Record<string, unknown>;
    expect(meta).not.toHaveProperty('_maskedFields');
    expect(meta).toHaveProperty('email', '***MASKED***');
  });

  it('records null metadata when none provided', async () => {
    const db = makeMockDb();
    const service = createAuditService({
      db: db as any,
      auth: { userId: 'u1', roles: [], scopes: [], provider: 'test' },
    });

    await service.record('simple.event');

    const row = db.inserted[0] as Record<string, unknown>;
    expect(row.metadata).toBeNull();
  });

  it('names a NUL byte in metadata instead of persisting it — jsonb refuses the escape', async () => {
    const db = makeMockDb();
    const service = createAuditService({
      db: db as any,
      auth: { userId: 'u1', roles: [], scopes: [], provider: 'test' },
    });

    await service.record('probe.event', {
      outcome: 'failure',
      message: 'echo: bad\u0000raw',
      nested: { deep: 'still\u0000here' },
      list: ['a\u0000b', 'clean'],
    });

    const row = db.inserted[0] as { metadata?: Record<string, unknown> };
    const metadata = row.metadata as Record<string, unknown>;
    expect(metadata.message).toBe('echo: bad<NUL>raw');
    expect((metadata.nested as Record<string, unknown>).deep).toBe('still<NUL>here');
    expect(metadata.list).toEqual(['a<NUL>b', 'clean']);
    expect(JSON.stringify(metadata)).not.toContain('\\u0000');
  });

  it('preserves Date values and avoids mutating caller metadata during NUL sanitization', async () => {
    const db = makeMockDb();
    const service = createAuditService({
      db: db as any,
      auth: { userId: 'u1', roles: [], scopes: [], provider: 'test' },
    });
    const when = new Date('2026-01-02T03:04:05.000Z');
    const nested = { deep: 'bad\u0000text' };
    const clean = { ok: true, when };
    await service.record('probe.clean', clean);
    await service.record('probe.dirty', { nested, when });

    const cleanRow = db.inserted[0] as { metadata?: Record<string, unknown> };
    expect(cleanRow.metadata?.when).toBe(when);
    const dirtyRow = db.inserted[1] as { metadata?: Record<string, unknown> };
    expect((dirtyRow.metadata?.nested as Record<string, unknown>).deep).toBe('bad<NUL>text');
    expect(nested.deep).toBe('bad\u0000text');
    expect(dirtyRow.metadata?.when).toBe(when);
  });

  it('passes tenantId as null when not in auth', async () => {
    const db = makeMockDb();
    const service = createAuditService({
      db: db as any,
      auth: { userId: 'u1', roles: [], scopes: [], provider: 'test' },
    });

    await service.record('event');

    const row = db.inserted[0] as Record<string, unknown>;
    expect(row.tenantId).toBeNull();
  });

  it('uses injected AuditWriter instead of direct db insert', async () => {
    const db = makeMockDb();
    const writer = {
      write: vi.fn().mockResolvedValue(undefined),
    };
    const service = createAuditService({
      db: db as any,
      auth: {
        userId: 'user-1',
        tenantId: 'tenant-1',
        roles: ['admin'],
        scopes: [],
        provider: 'test',
      },
      component: 'orders',
      writer,
    });

    await service.record('order.created', { orderId: '123', outcome: 'success' });

    expect(writer.write).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: 'user-1',
        tenantId: 'tenant-1',
        component: 'orders',
        action: 'order.created',
        outcome: 'success',
        metadata: { orderId: '123', outcome: 'success' },
      }),
    );
    expect(db.insert).not.toHaveBeenCalled();
  });
});

it('retries transient writer failures with the same event identity and propagates permanent failures', async () => {
  const write = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
  const service = createAuditService({
    db: {} as never,
    auth: { userId: 'actor', roles: [], scopes: [], provider: 'test' },
    writer: { write },
  });
  await service.record('event');
  expect(write).toHaveBeenCalledTimes(2);
  expect(write.mock.calls[0]?.[0].id).toBe(write.mock.calls[1]?.[0].id);
  write.mockReset().mockRejectedValue(new Error('offline'));
  await expect(service.record('event')).rejects.toThrow('Audit persistence failed');
  expect(write).toHaveBeenCalledTimes(3);
});

it('surfaces a writer refusal as thrown, without retrying or relabelling it', async () => {
  const refusal = new PlumbusError(
    ErrorCode.Validation,
    'audit payload rejected at "metadata.recipient"',
    {
      path: 'metadata.recipient',
    },
  );
  const write = vi.fn().mockRejectedValue(refusal);
  const service = createAuditService({
    db: {} as never,
    auth: { userId: 'actor', roles: [], scopes: [], provider: 'test' },
    writer: { write },
  });
  await expect(service.record('event', { recipient: 'dean@college.test' })).rejects.toBe(refusal);
  expect(write).toHaveBeenCalledTimes(1);
});

it('rejects unsupported audit outcomes before writing', async () => {
  const write = vi.fn();
  const service = createAuditService({
    db: {} as never,
    auth: { roles: [], scopes: [], provider: 'test' },
    writer: { write },
  });
  for (const invalid of ['forged', '', 123, {}]) {
    await expect(service.record('event', { outcome: invalid })).rejects.toThrow(
      'Invalid audit outcome',
    );
  }
  expect(write).not.toHaveBeenCalled();

  for (const valid of ['success', 'failure', 'denied'] as const) {
    await service.record('event', { outcome: valid });
  }
  expect(write).toHaveBeenCalledTimes(3);
});

describe('recordMany failures', () => {
  const auth = { userId: 'u1', roles: [], scopes: [], provider: 'test' };
  const entries = ['a', 'b', 'c', 'd'].map((eventType) => ({ eventType }));

  it('retries a batch from the first record the writer did not confirm', async () => {
    const calls: string[][] = [];
    const service = createAuditService({
      db: {} as never,
      auth,
      writer: {
        write: vi.fn(),
        writeMany: async (events) => {
          calls.push(events.map((event) => event.action));
          if (calls.length === 1) {
            throw Object.assign(new Error('chunk 2 failed'), { persistedCount: 2 });
          }
        },
      },
    });
    await service.recordMany?.(entries);
    expect(calls).toEqual([
      ['a', 'b', 'c', 'd'],
      ['c', 'd'],
    ]);
  });

  it('writes every record through a writer without writeMany and names those that failed', async () => {
    const written: string[] = [];
    const service = createAuditService({
      db: {} as never,
      auth,
      writer: {
        write: async (event) => {
          if (event.action === 'b') throw new Error('store hiccup');
          written.push(event.action);
        },
      },
    });
    await expect(service.recordMany?.(entries)).rejects.toMatchObject({
      message: 'Audit persistence failed',
      metadata: { failedIndices: [1], alreadyRetriedIndividually: true },
    });
    expect(written).toEqual(['a', 'c', 'd']);
  });

  it("names failed records by the caller's positions while successes are held", async () => {
    const service = createAuditService({
      db: {} as never,
      auth,
      writer: { write: vi.fn(), writeMany: vi.fn().mockRejectedValue(new Error('down')) },
    });
    const hold = holdAuditSuccess(service);
    expect(hold).toBeDefined();
    await expect(
      service.recordMany?.([
        { eventType: 'ok' },
        { eventType: 'bad', metadata: { outcome: 'failure' } },
        { eventType: 'refused', metadata: { outcome: 'denied' } },
      ]),
    ).rejects.toMatchObject({ metadata: { failedIndices: [1, 2] } });
  });
});

describe('bindAuditServiceToTransaction', () => {
  const auth = { userId: 'user-1', roles: [], scopes: [], provider: 'test' } as const;

  /** A transaction handle whose writes can be made to fail (an aborted transaction). */
  function makeTx(options: { fail?: boolean } = {}) {
    const inserted: Array<{ id: string; action: string; outcome: string }> = [];
    return {
      inserted,
      insert: vi.fn().mockReturnValue({
        values: vi
          .fn()
          .mockImplementation((row: { id: string; action: string; outcome: string }) => ({
            onConflictDoNothing: () => {
              if (options.fail) return Promise.reject(new Error('current transaction is aborted'));
              inserted.push(row);
              return Promise.resolve();
            },
          })),
      }),
    };
  }

  it('returns undefined for an audit service with a custom writer', () => {
    const service = createAuditService({
      db: makeMockDb() as any,
      auth,
      writer: { write: vi.fn() },
    });
    expect(bindAuditServiceToTransaction(service, makeTx() as any)).toBeUndefined();
    expect(bindAuditServiceToTransaction({ record: vi.fn() }, makeTx() as any)).toBeUndefined();
  });

  it('writes through the transaction while it is open, not the outer database', async () => {
    const outer = makeMockDb();
    const tx = makeTx();
    const binding = bindAuditServiceToTransaction(
      createAuditService({ db: outer as any, auth, component: 'orders' }),
      tx as any,
    );
    await binding?.audit.record('order.created');
    expect(tx.inserted).toHaveLength(1);
    expect(tx.inserted[0]).toMatchObject({ action: 'order.created', component: 'orders' });
    expect(outer.inserted).toHaveLength(0);
    await binding?.committed();
    expect(outer.inserted).toHaveLength(0);
  });

  it('replays failure and denied records (same ids) after a rollback and drops success', async () => {
    const outer = makeMockDb();
    const tx = makeTx();
    const binding = bindAuditServiceToTransaction(
      createAuditService({ db: outer as any, auth }),
      tx as any,
    );
    await binding?.audit.record('step.ok');
    await binding?.audit.record('step.failed', { outcome: 'failure' });
    await binding?.audit.record('step.refused', { outcome: 'denied' });
    await binding?.rolledBack();

    const replayed = outer.inserted.flat() as Array<{ id: string; action: string }>;
    expect(outer.insert).toHaveBeenCalledTimes(1);
    expect(replayed.map((row) => row.action)).toEqual(['step.failed', 'step.refused']);
    expect(replayed.map((row) => row.id)).toEqual(
      tx.inserted.filter((row) => row.outcome !== 'success').map((row) => row.id),
    );
  });

  it('routes writes to the outer writer after the transaction ended', async () => {
    const outer = makeMockDb();
    const tx = makeTx();
    const binding = bindAuditServiceToTransaction(
      createAuditService({ db: outer as any, auth }),
      tx as any,
    );
    await binding?.committed();
    await binding?.audit.record('late.success');
    expect(tx.inserted).toHaveLength(0);
    expect(outer.inserted).toMatchObject([{ action: 'late.success' }]);
  });

  it('keeps a failure the transaction refused and writes it once the transaction ends', async () => {
    const outer = makeMockDb();
    const binding = bindAuditServiceToTransaction(
      createAuditService({ db: outer as any, auth }),
      makeTx({ fail: true }) as any,
    );
    await expect(binding?.audit.record('step.failed', { outcome: 'failure' })).resolves.toBe(
      undefined,
    );
    await expect(binding?.audit.record('step.ok')).rejects.toMatchObject({
      message: 'Audit persistence failed',
    });
    await binding?.committed();
    expect(outer.inserted).toMatchObject([{ action: 'step.failed', outcome: 'failure' }]);
  });
});

describe('createBatchedAuditWriter', () => {
  it('batches multiple writes into a single multi-row insert on flush and close', async () => {
    const db = makeMockDb();
    const writer = createBatchedAuditWriter(db as any, {
      flushIntervalMs: 60_000,
      maxBatchSize: 10,
    });
    const service = createAuditService({
      db: db as any,
      auth: { userId: 'u1', tenantId: 't1', roles: ['admin'], scopes: [], provider: 'test' },
      component: 'orders',
      writer,
    });

    await service.record('order.viewed');
    await service.record('order.exported');
    expect(writer.pendingCount).toBe(2);
    expect(db.insert).not.toHaveBeenCalled();

    await writer.flush();
    expect(writer.pendingCount).toBe(0);
    expect(db.insert).toHaveBeenCalledTimes(1);
    expect(Array.isArray(db.inserted[0])).toBe(true);
    expect(db.inserted[0]).toHaveLength(2);

    await service.record('order.archived');
    await writer.close();
    expect(db.insert).toHaveBeenCalledTimes(2);
    expect(db.inserted[1]).toHaveLength(1);
  });

  it('auto-flushes when maxBatchSize is reached and falls back to direct writes after close', async () => {
    const db = makeMockDb();
    const writer = createBatchedAuditWriter(db as any, {
      flushIntervalMs: 60_000,
      maxBatchSize: 2,
    });

    await writer.write({ component: 'a', action: 'x', outcome: 'success' });
    expect(db.insert).not.toHaveBeenCalled();
    await writer.write({ component: 'a', action: 'y', outcome: 'success' });
    await writer.flush();
    expect(db.insert).toHaveBeenCalledTimes(1);
    expect(db.inserted[0]).toHaveLength(2);

    await writer.close();
    await writer.write({ component: 'a', action: 'after-close', outcome: 'success' });
    expect(db.insert).toHaveBeenCalledTimes(2);
  });

  it('caps in-memory queue at maxQueueSize and notifies onError on overflow or flush failure', async () => {
    const onError = vi.fn();
    const failingDb = {
      insert: vi.fn().mockReturnValue({
        values: vi.fn().mockReturnValue({
          onConflictDoNothing: () => Promise.reject(new Error('db down')),
        }),
      }),
    };
    const writer = createBatchedAuditWriter(failingDb as any, {
      flushIntervalMs: 60_000,
      maxBatchSize: 20,
      maxQueueSize: 20,
      onError,
    });

    // Trigger queue overflow without hitting maxBatchSize auto-flush by using a smaller maxQueueSize
    const cappedWriter = createBatchedAuditWriter(failingDb as any, {
      flushIntervalMs: 60_000,
      maxBatchSize: 5,
      maxQueueSize: 5,
      onError,
    });
    // Test explicit flush rejection when DB is down
    await writer.write({ component: 'a', action: 'ev-1', outcome: 'success' });
    await expect(writer.flush()).rejects.toThrow('db down');
    expect(onError).toHaveBeenCalledWith(expect.any(Error), 1);
    await writer.close();

    // Test overflow eviction + onError when writes outpace flush
    onError.mockClear();
    let releaseInsert!: () => void;
    const blockingDb = {
      insert: vi.fn().mockReturnValue({
        values: vi.fn().mockReturnValue({
          onConflictDoNothing: () =>
            new Promise<void>((resolve) => {
              releaseInsert = resolve;
            }),
        }),
      }),
    };
    const slowWriter = createBatchedAuditWriter(blockingDb as any, {
      flushIntervalMs: 60_000,
      maxBatchSize: 2,
      maxQueueSize: 3,
      onError,
    });
    // First 2 trigger an in-flight flush (blocking); next 4 fill queue past maxQueueSize=3
    await slowWriter.write({ component: 'a', action: 'ev-0', outcome: 'success' });
    await slowWriter.write({ component: 'a', action: 'ev-1', outcome: 'success' });
    await slowWriter.write({ component: 'a', action: 'ev-2', outcome: 'success' });
    await slowWriter.write({ component: 'a', action: 'ev-3', outcome: 'success' });
    await slowWriter.write({ component: 'a', action: 'ev-4', outcome: 'success' });
    await slowWriter.write({ component: 'a', action: 'ev-5', outcome: 'success' });
    expect(slowWriter.pendingCount).toBeLessThanOrEqual(3);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    expect((onError.mock.calls[0]?.[0] as Error).message).toMatch(/overflow/i);
    expect(onError.mock.calls[0]?.[1]).toBe(1);
    releaseInsert();
    // Resolve any follow-up batch insert
    blockingDb.insert.mockReturnValue({
      values: vi.fn().mockReturnValue({
        onConflictDoNothing: () => Promise.resolve(),
      }),
    });
    await slowWriter.close();
    await cappedWriter.close();
  });

  it('drains remaining batches during close() even if an earlier batch fails', async () => {
    const onError = vi.fn();
    const persistedBatches: unknown[][] = [];
    let callCount = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const partialFailDb = {
      insert: vi.fn().mockReturnValue({
        values: vi.fn().mockImplementation((rows: unknown[]) => ({
          onConflictDoNothing: async () => {
            callCount++;
            if (callCount === 1) {
              await firstGate;
              persistedBatches.push(rows);
              return;
            }
            if ((rows as Array<{ action: string }>).some((row) => /^r[34]$/.test(row.action))) {
              throw new Error('second batch failed');
            }
            persistedBatches.push(rows);
          },
        })),
      }),
    };

    const writer = createBatchedAuditWriter(partialFailDb as any, {
      flushIntervalMs: 60_000,
      maxBatchSize: 2,
      maxQueueSize: 10,
      onError,
    });

    // Batch 1 starts and pauses on firstGate
    await writer.write({ component: 'a', action: 'r1', outcome: 'success' });
    await writer.write({ component: 'a', action: 'r2', outcome: 'success' });
    await Promise.resolve();
    // Queue 4 more rows while batch 1 is in flight (2 more batches for drain)
    await writer.write({ component: 'a', action: 'r3', outcome: 'success' });
    await writer.write({ component: 'a', action: 'r4', outcome: 'success' });
    await writer.write({ component: 'a', action: 'r5', outcome: 'success' });
    await writer.write({ component: 'a', action: 'r6', outcome: 'success' });

    const closePromise = writer.close();
    releaseFirst();
    await closePromise.catch(() => {});

    // The rejected batch is tried once whole and once per record.
    expect(callCount).toBe(5);
    expect(persistedBatches).toHaveLength(2);
    expect(persistedBatches[0]).toHaveLength(2);
    expect(persistedBatches[1]).toHaveLength(2);
    expect(writer.pendingCount).toBe(0);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.any(Error), 2);
  });

  it('recordMany persists multiple entries in one multi-row INSERT via database writer', async () => {
    const insertedBatches: unknown[] = [];
    const mockDb = {
      insert: vi.fn().mockReturnValue({
        values: vi.fn().mockImplementation((rows: unknown) => {
          insertedBatches.push(rows);
          return { onConflictDoNothing: vi.fn().mockResolvedValue(undefined) };
        }),
      }),
    } as any;

    const audit = createAuditService({
      db: mockDb,
      auth: { userId: 'system-worker', roles: ['system'], scopes: [], provider: 'worker' },
      component: 'event-worker',
    });

    await audit.recordMany?.([
      { eventType: 'event.dispatch.attempt', metadata: { eventId: 'e1' } },
      { eventType: 'event.dispatch.dispatched', metadata: { eventId: 'e1', outcome: 'success' } },
    ]);

    expect(mockDb.insert).toHaveBeenCalledTimes(1);
    expect(insertedBatches).toHaveLength(1);
    expect(Array.isArray(insertedBatches[0])).toBe(true);
    expect(insertedBatches[0]).toHaveLength(2);
  });

  it('recordMany awaits all custom-writer promises via Promise.allSettled before rethrowing', async () => {
    let secondSettled = false;
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });

    const write = vi.fn().mockImplementation(async (event: { action: string }) => {
      if (event.action === 'first.fail') {
        throw new Error('first failed immediately');
      }
      await secondGate;
      secondSettled = true;
      throw new Error('second failed later');
    });

    const audit = createAuditService({
      db: {} as never,
      auth: { userId: 'u1', roles: [], scopes: [], provider: 'test' },
      writer: { write },
    });

    const recordPromise = audit.recordMany?.([
      { eventType: 'first.fail' },
      { eventType: 'second.slow' },
    ]);
    expect(recordPromise).toBeDefined();

    let rejected = false;
    const observed = recordPromise?.catch((err) => {
      rejected = true;
      return err;
    });

    // Give first.fail time to exhaust all 3 retries while second.slow is still pending.
    await new Promise((r) => setTimeout(r, 20));
    expect(rejected).toBe(false);
    expect(secondSettled).toBe(false);

    // Release second.slow; both settle cleanly before recordMany rejects.
    releaseSecond();
    const err = await observed;
    expect(secondSettled).toBe(true);
    expect(rejected).toBe(true);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('Audit persistence failed');
  });

  it('reuses stable caller-supplied IDs across recordMany and record for ON CONFLICT deduplication', async () => {
    const db = makeMockDb();
    const audit = createAuditService({
      db: db as any,
      auth: { userId: 'u1', roles: [], scopes: [], provider: 'test' },
    });

    await audit.recordMany?.([
      { id: 'stable-id-1', eventType: 'event.a', metadata: { n: 1 } },
      { id: 'stable-id-2', eventType: 'event.b', metadata: { n: 2 } },
    ]);
    await audit.record('event.b', { n: 2 }, { id: 'stable-id-2' });

    const batchRows = db.inserted[0] as Array<{ id: string }>;
    const singleRow = db.inserted[1] as { id: string };
    expect(batchRows.map((r) => r.id)).toEqual(['stable-id-1', 'stable-id-2']);
    expect(singleRow.id).toBe('stable-id-2');
  });
});
