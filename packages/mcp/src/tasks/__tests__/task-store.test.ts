import { type ExecutionContext, generateDrizzleSchema } from '@plumbus/core';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { mcpTaskEntity, mcpTaskEntityWithSessionBinding } from '../mcp-task-entity.js';
import {
  clearSessionBinding,
  findLiveTaskIds,
  type McpTaskRow,
  markStatus,
} from '../task-store.js';

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

function asCtx(repo: Record<string, unknown>): ExecutionContext {
  return { auth: {}, data: { McpTask: repo } } as unknown as ExecutionContext;
}

describe('mcpTaskEntity & mcpTaskEntityWithSessionBinding indexes', () => {
  it('compiles default mcpTaskEntity with composite userId/status index and all names <= 63 bytes', () => {
    const table = generateDrizzleSchema(mcpTaskEntity);
    const config = getTableConfig(table);
    const indexNames = config.indexes.map((i) => i.config.name);

    expect(config.columns.map((c) => c.name)).not.toContain('session_binding');
    expect(indexNames).toContain('mcp_task_tenant_id_idx');
    expect(indexNames).toContain('mcp_task_user_id_status_idx');
    expect(indexNames).not.toContain('mcp_task_user_id_created_at_idx');
    expect(indexNames.some((n) => n.includes('session_binding'))).toBe(false);
    expect(new Set(indexNames).size).toBe(indexNames.length);
    for (const name of indexNames) {
      expect(Buffer.byteLength(name, 'utf8')).toBeLessThanOrEqual(63);
    }
  });

  it('compiles mcpTaskEntityWithSessionBinding with userId/status and userId/sessionBinding indexes and all names <= 63 bytes', () => {
    const table = generateDrizzleSchema(mcpTaskEntityWithSessionBinding);
    const config = getTableConfig(table);
    const indexNames = config.indexes.map((i) => i.config.name);

    expect(config.columns.map((c) => c.name)).toContain('session_binding');
    expect(indexNames).toContain('mcp_task_tenant_id_idx');
    expect(indexNames).toContain('mcp_task_user_id_status_idx');
    expect(indexNames).toContain('mcp_task_user_id_session_binding_idx');
    expect(indexNames).not.toContain('mcp_task_user_id_created_at_idx');
    expect(indexNames).not.toContain('mcp_task_session_binding_idx');
    expect(new Set(indexNames).size).toBe(indexNames.length);
    for (const name of indexNames) {
      expect(Buffer.byteLength(name, 'utf8')).toBeLessThanOrEqual(63);
    }
  });
});

describe('clearSessionBinding', () => {
  it('only releases the exact tenantless owner even with unscoped reads', async () => {
    const cleared: string[] = [];
    const repo = {
      async findMany() {
        return [
          { id: 'own', userId: 'u1', tenantId: null, sessionBinding: 'binding' },
          { id: 'other-tenant', userId: 'u1', tenantId: 't1', sessionBinding: 'binding' },
          { id: 'other-user', userId: 'u2', tenantId: null, sessionBinding: 'binding' },
        ];
      },
      async update(id: string) {
        cleared.push(id);
      },
    };
    await clearSessionBinding(asCtx(repo), 'u1', 'binding');
    expect(cleared).toEqual(['own']);
  });

  it('clears a huge session (500 bound tasks) across pages with bounded concurrency <= 4', async () => {
    const rows = new Map<string, { id: string; userId: string; sessionBinding: string | null }>();
    for (let i = 0; i < 500; i++) {
      rows.set(`t-${i}`, { id: `t-${i}`, userId: 'u1', sessionBinding: 'sha256:target' });
    }
    // Decoys that must stay untouched
    rows.set('other-session', {
      id: 'other-session',
      userId: 'u1',
      sessionBinding: 'sha256:other',
    });
    rows.set('other-user', { id: 'other-user', userId: 'u2', sessionBinding: 'sha256:target' });

    let inFlight = 0;
    let peakConcurrency = 0;
    let findManyCalls = 0;
    let updateCalls = 0;

    // Minimal mock repo lacking updateWhere / updateMany
    const minimalRepo = {
      async create() {
        return {};
      },
      async findById() {
        return null;
      },
      async findMany(q?: Record<string, unknown>, opts?: { limit?: number }) {
        findManyCalls++;
        const out = [];
        for (const r of rows.values()) {
          if (r.userId === q?.userId && r.sessionBinding === q?.sessionBinding) {
            out.push({ ...r });
            if (out.length >= (opts?.limit ?? 100)) break;
          }
        }
        return out;
      },
      async update(id: string, upd: Record<string, unknown>) {
        updateCalls++;
        inFlight++;
        if (inFlight > peakConcurrency) peakConcurrency = inFlight;
        try {
          await delay(1);
          const r = rows.get(id);
          if (r) Object.assign(r, upd);
          return r ? { ...r } : null;
        } finally {
          inFlight--;
        }
      },
    };

    await clearSessionBinding(asCtx(minimalRepo), 'u1', 'sha256:target');

    expect(updateCalls).toBe(500);
    expect(findManyCalls).toBe(6); // 5 full pages of 100 + 1 empty trailing page
    expect(peakConcurrency).toBeGreaterThan(1);
    expect(peakConcurrency).toBeLessThanOrEqual(4);
    for (let i = 0; i < 500; i++) {
      expect(rows.get(`t-${i}`)?.sessionBinding).toBeNull();
    }
    expect(rows.get('other-session')?.sessionBinding).toBe('sha256:other');
    expect(rows.get('other-user')?.sessionBinding).toBe('sha256:target');
  });

  it('caps total concurrent updates at 4 process-wide even when multiple sessions close together', async () => {
    const rows = new Map<string, { id: string; userId: string; sessionBinding: string | null }>();
    for (let s = 0; s < 5; s++) {
      for (let i = 0; i < 20; i++) {
        rows.set(`s${s}-t${i}`, {
          id: `s${s}-t${i}`,
          userId: `u${s}`,
          sessionBinding: `sha256:sess-${s}`,
        });
      }
    }

    let inFlight = 0;
    let peakConcurrency = 0;
    const repo = {
      async create() {
        return {};
      },
      async findById() {
        return null;
      },
      async findMany(q?: Record<string, unknown>, opts?: { limit?: number }) {
        return [...rows.values()]
          .filter((r) => r.userId === q?.userId && r.sessionBinding === q?.sessionBinding)
          .slice(0, opts?.limit ?? 100);
      },
      async update(id: string, upd: Record<string, unknown>) {
        inFlight++;
        if (inFlight > peakConcurrency) peakConcurrency = inFlight;
        try {
          await delay(3);
          const r = rows.get(id);
          if (r) Object.assign(r, upd);
          return r ? { ...r } : null;
        } finally {
          inFlight--;
        }
      },
    };

    await Promise.all(
      Array.from({ length: 5 }, (_, s) =>
        clearSessionBinding(asCtx(repo), `u${s}`, `sha256:sess-${s}`),
      ),
    );

    expect(peakConcurrency).toBeLessThanOrEqual(4);
    for (const r of rows.values()) {
      expect(r.sessionBinding).toBeNull();
    }

    // Deterministic staggered microtask-only check: when 4 session A updates complete in the
    // same turn while session B waiters are queued and session C arrives immediately,
    // direct slot handoff must never let in-flight updates exceed 4.
    let microInFlight = 0;
    let microPeak = 0;
    const sessionAGates: Array<() => void> = [];
    const sessionCRows = new Map<
      string,
      { id: string; userId: string; sessionBinding: string | null }
    >();
    for (const sess of ['a', 'b', 'c']) {
      for (let i = 0; i < 6; i++) {
        sessionCRows.set(`${sess}-${i}`, {
          id: `${sess}-${i}`,
          userId: `u-${sess}`,
          sessionBinding: `sha256:${sess}`,
        });
      }
    }
    let releaseSessionCLookup!: () => void;
    const sessionCLookupGate = new Promise<void>((resolve) => {
      releaseSessionCLookup = resolve;
    });
    const microRepo = {
      async create() {
        return {};
      },
      async findById() {
        return null;
      },
      async findMany(q?: Record<string, unknown>, opts?: { limit?: number }) {
        if (q?.sessionBinding === 'sha256:c') {
          await sessionCLookupGate;
        }
        return [...sessionCRows.values()]
          .filter((r) => r.userId === q?.userId && r.sessionBinding === q?.sessionBinding)
          .slice(0, opts?.limit ?? 100);
      },
      async update(id: string, upd: Record<string, unknown>) {
        microInFlight++;
        if (microInFlight > microPeak) microPeak = microInFlight;
        try {
          if (id.startsWith('a-') && sessionAGates.length < 4) {
            await new Promise<void>((resolve) => {
              sessionAGates.push(resolve);
            });
          } else {
            await Promise.resolve();
          }
          const r = sessionCRows.get(id);
          if (r) Object.assign(r, upd);
          return r ? { ...r } : null;
        } finally {
          microInFlight--;
        }
      },
    };

    const pA = clearSessionBinding(asCtx(microRepo), 'u-a', 'sha256:a');
    const pB = clearSessionBinding(asCtx(microRepo), 'u-b', 'sha256:b');
    const pC = clearSessionBinding(asCtx(microRepo), 'u-c', 'sha256:c');
    await Promise.resolve();
    await Promise.resolve();
    for (const release of sessionAGates) release();
    releaseSessionCLookup();
    await Promise.all([pA, pB, pC]);

    expect(microPeak).toBeLessThanOrEqual(4);
    for (const r of sessionCRows.values()) {
      expect(r.sessionBinding).toBeNull();
    }
  });

  it('ignores speculative updateMany and still enforces maxRows via bounded per-row updates', async () => {
    const rows = new Map<string, { id: string; userId: string; sessionBinding: string | null }>([
      ['t-1', { id: 't-1', userId: 'u1', sessionBinding: 'sha256:strict' }],
      ['t-2', { id: 't-2', userId: 'u1', sessionBinding: 'sha256:strict' }],
      ['t-3', { id: 't-3', userId: 'u1', sessionBinding: 'sha256:strict' }],
    ]);
    let updateManyCalled = false;
    const repo = {
      async create() {
        return {};
      },
      async findById() {
        return null;
      },
      async findMany(q?: Record<string, unknown>, opts?: { limit?: number }) {
        return [...rows.values()]
          .filter((r) => r.userId === q?.userId && r.sessionBinding === q?.sessionBinding)
          .slice(0, opts?.limit ?? 100);
      },
      async update(id: string, upd: Record<string, unknown>) {
        const r = rows.get(id);
        if (r) Object.assign(r, upd);
        return r;
      },
      async updateMany() {
        updateManyCalled = true;
        return 3;
      },
    };

    await clearSessionBinding(asCtx(repo), 'u1', 'sha256:strict', 1);

    expect(updateManyCalled).toBe(false);
    const remaining = [...rows.values()].filter((r) => r.sessionBinding !== null).length;
    expect(remaining).toBe(2);
  });

  it('does not misuse Plumbus single-row updateWhere as a bulk update', async () => {
    const rows = new Map([
      ['t-1', { id: 't-1', userId: 'u1', sessionBinding: 'sha256:cas' as string | null }],
    ]);
    let updateWhereCalled = false;
    const repo = {
      async create() {
        return {};
      },
      async findById() {
        return null;
      },
      async findMany(q?: Record<string, unknown>) {
        return [...rows.values()].filter(
          (r) => r.userId === q?.userId && r.sessionBinding === q?.sessionBinding,
        );
      },
      async update(id: string, upd: Record<string, unknown>) {
        const r = rows.get(id);
        if (r) Object.assign(r, upd);
        return r;
      },
      async updateWhere(id: string) {
        updateWhereCalled = true;
        if (typeof id !== 'string') throw new Error('updateWhere requires string id');
        return { matched: false, row: null };
      },
    };

    await clearSessionBinding(asCtx(repo), 'u1', 'sha256:cas');

    expect(updateWhereCalled).toBe(false);
    expect(rows.get('t-1')?.sessionBinding).toBeNull();
  });

  it('respects maxRows cap including partial pages and non-positive maxRows', async () => {
    const rows = new Map<string, { id: string; userId: string; sessionBinding: string | null }>();
    for (let i = 0; i < 200; i++) {
      rows.set(`t-${i}`, { id: `t-${i}`, userId: 'u1', sessionBinding: 'sha256:cap' });
    }
    let updates = 0;
    const repo = {
      async create() {
        return {};
      },
      async findById() {
        return null;
      },
      async findMany(q?: Record<string, unknown>, opts?: { limit?: number }) {
        return [...rows.values()]
          .filter((r) => r.userId === q?.userId && r.sessionBinding === q?.sessionBinding)
          .slice(0, opts?.limit ?? 100);
      },
      async update(id: string, upd: Record<string, unknown>) {
        updates++;
        const r = rows.get(id);
        if (r) Object.assign(r, upd);
        return r;
      },
    };

    await clearSessionBinding(asCtx(repo), 'u1', 'sha256:cap', 0);
    expect(updates).toBe(0);

    await clearSessionBinding(asCtx(repo), 'u1', 'sha256:cap', 135);
    expect(updates).toBe(135);
    const remaining = [...rows.values()].filter((r) => r.sessionBinding !== null).length;
    expect(remaining).toBe(65);
  });

  it('propagates DB errors cleanly on dropped connection with 0 unhandled rejections and settles in-flight updates', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    let inFlight = 0;
    let startedUpdates = 0;
    const rows = Array.from({ length: 100 }, (_, i) => ({
      id: `t-${i}`,
      userId: 'u1',
      sessionBinding: 'sha256:drop',
    }));

    const repo = {
      async create() {
        return {};
      },
      async findById() {
        return null;
      },
      async findMany() {
        return rows;
      },
      async update(id: string) {
        startedUpdates++;
        inFlight++;
        const idx = Number(id.slice(2));
        try {
          if (idx === 1) {
            await delay(2);
            throw new Error('DB connection dropped');
          }
          if (idx >= 2 && idx < 6) {
            // Secondary concurrent rejections arriving after the first failure
            await delay(8);
            throw new Error(`Secondary failure on ${id}`);
          }
          await delay(6);
          return {};
        } finally {
          inFlight--;
        }
      },
    };

    try {
      await expect(clearSessionBinding(asCtx(repo), 'u1', 'sha256:drop')).rejects.toThrow(
        'DB connection dropped',
      );
      // Every in-flight promise must already be settled when clearSessionBinding rejects
      expect(inFlight).toBe(0);
      // Should have stopped scheduling remaining rows out of 100
      expect(startedUpdates).toBeLessThan(20);
      await delay(20);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('findLiveTaskIds', () => {
  it('returns empty set without querying when ids is empty', async () => {
    let called = false;
    const repo = {
      async findMany() {
        called = true;
        return [];
      },
    };
    const res = await findLiveTaskIds(asCtx(repo), 'u1', []);
    expect(res.size).toBe(0);
    expect(called).toBe(false);
  });

  it('queries 1,000 IDs across 10 chunks with bounded concurrency <= 8 and filters accurately', async () => {
    const ids = Array.from({ length: 1000 }, (_, i) => `task-${i}`);
    let inFlight = 0;
    let peakConcurrency = 0;
    let queries = 0;

    const repo = {
      async findMany(_q?: Record<string, unknown>, opts?: { in?: Record<string, string[]> }) {
        queries++;
        inFlight++;
        if (inFlight > peakConcurrency) peakConcurrency = inFlight;
        try {
          await delay(2);
          const chunkIds = opts?.in?.id ?? [];
          const out: Array<{ id: string; status: McpTaskRow['status'] }> = [];
          for (const id of chunkIds) {
            const n = Number(id.slice(5));
            if (n % 5 === 0) out.push({ id, status: 'working' });
            else if (n % 11 === 0) out.push({ id, status: 'input_required' });
            else if (n % 13 === 0) out.push({ id, status: 'completed' }); // should be ignored
          }
          // Out-of-chunk bogus row should be ignored
          out.push({ id: 'unrelated-task', status: 'working' });
          return out;
        } finally {
          inFlight--;
        }
      },
    };

    const live = await findLiveTaskIds(asCtx(repo), 'u1', ids);
    const expected = ids.filter((_, i) => i % 5 === 0 || i % 11 === 0);

    expect(queries).toBe(10);
    expect(peakConcurrency).toBeGreaterThan(1);
    expect(peakConcurrency).toBeLessThanOrEqual(8);
    expect(live.size).toBe(expected.length);
    for (const id of expected) expect(live.has(id)).toBe(true);
    expect(live.has('unrelated-task')).toBe(false);
  });

  it('propagates DB errors cleanly mid-findLiveTaskIds with 0 unhandled rejections and settles in-flight chunks', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    const ids = Array.from({ length: 1000 }, (_, i) => `task-${i}`);
    let inFlight = 0;
    let startedChunks = 0;

    const repo = {
      async findMany() {
        const chunkNo = startedChunks++;
        inFlight++;
        try {
          if (chunkNo === 2) {
            await delay(2);
            throw new Error('DB read connection reset');
          }
          if (chunkNo >= 3 && chunkNo < 8) {
            await delay(8);
            throw new Error(`Secondary chunk error ${chunkNo}`);
          }
          await delay(6);
          return [];
        } finally {
          inFlight--;
        }
      },
    };

    try {
      await expect(findLiveTaskIds(asCtx(repo), 'u1', ids)).rejects.toThrow(
        'DB read connection reset',
      );
      expect(inFlight).toBe(0);
      // Should not have scheduled chunks beyond the initial wave once chunk 2 failed
      expect(startedChunks).toBeLessThanOrEqual(8);
      await delay(20);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('markStatus', () => {
  it('returns the row from the atomic transition of a working tenantless task', async () => {
    const repo = {
      async updateWhere(id: string, predicate: unknown, updates: Partial<McpTaskRow>) {
        expect(predicate).toEqual({ status: 'working', tenantId: null });
        return { matched: true, row: { id, ...updates } };
      },
    };
    const result = await markStatus(asCtx(repo), 't-1', 'cancelled');
    expect(result).toMatchObject({ matched: true, row: { id: 't-1', status: 'cancelled' } });
  });

  it('preserves a lost claim so cancellation can read the winning outcome', async () => {
    const repo = {
      async updateWhere() {
        return { matched: false, row: null };
      },
    };
    const result = await markStatus(asCtx(repo), 't-1', 'cancelled');
    expect(result).toEqual({ matched: false, row: null });
  });
});
