import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineCapability } from '../../define/defineCapability.js';
import { defineEntity } from '../../define/defineEntity.js';
import { field } from '../../fields/index.js';
import type { CapabilityContract } from '../../types/capability.js';
import type { EntityDefinition } from '../../types/entity.js';
import {
  createInMemoryRepository,
  createTestAuth,
  createTestContext,
  createTestData,
  fixedTime,
  mockAI,
  mockAudit,
  mockEvents,
  mockFlows,
  mockLogger,
} from '../context.js';
import { runCapability } from '../run-capability.js';

// ── createTestAuth ──

describe('createTestAuth', () => {
  it('returns default auth values when called without options', () => {
    const auth = createTestAuth();
    expect(auth.userId).toBe('test-user');
    expect(auth.roles).toEqual(['user']);
    expect(auth.scopes).toEqual([]);
    expect(auth.tenantId).toBe('test-tenant');
    expect(auth.provider).toBe('test');
    expect(auth.sessionId).toBeUndefined();
  });

  it('overrides individual fields', () => {
    const auth = createTestAuth({ userId: 'custom-user', roles: ['admin'], tenantId: 't-1' });
    expect(auth.userId).toBe('custom-user');
    expect(auth.roles).toEqual(['admin']);
    expect(auth.tenantId).toBe('t-1');
    expect(auth.provider).toBe('test'); // default preserved
  });

  it('supports empty roles for unauthenticated scenarios', () => {
    const auth = createTestAuth({ roles: [] });
    expect(auth.roles).toEqual([]);
  });

  it('supports undefined userId for anonymous access', () => {
    const auth = createTestAuth({ userId: undefined });
    expect(auth.userId).toBeUndefined();
  });

  it('allows sessionId override', () => {
    const auth = createTestAuth({ sessionId: 'sess-123' });
    expect(auth.sessionId).toBe('sess-123');
  });
});

// ── mockAudit ──

describe('mockAudit', () => {
  it('records audit events', async () => {
    const audit = mockAudit();
    await audit.record('user.login', { ip: '1.2.3.4' });
    await audit.record('user.logout');
    expect(audit.records).toHaveLength(2);
    expect(audit.records[0]).toEqual({ eventType: 'user.login', metadata: { ip: '1.2.3.4' } });
    expect(audit.records[1]).toEqual({ eventType: 'user.logout', metadata: undefined });
  });

  it('clears recorded events', async () => {
    const audit = mockAudit();
    await audit.record('a');
    await audit.record('b');
    audit.clear();
    expect(audit.records).toHaveLength(0);
  });

  it('starts with empty records', () => {
    const audit = mockAudit();
    expect(audit.records).toEqual([]);
  });
});

// ── mockEvents ──

describe('mockEvents', () => {
  it('captures emitted events', async () => {
    const events = mockEvents();
    await events.emit('order.created', { orderId: '123' });
    expect(events.emitted).toHaveLength(1);
    expect(events.emitted[0]).toEqual({ eventName: 'order.created', payload: { orderId: '123' } });
  });

  it('clears emitted events', async () => {
    const events = mockEvents();
    await events.emit('a', {});
    events.clear();
    expect(events.emitted).toHaveLength(0);
  });

  it('captures multiple events in order', async () => {
    const events = mockEvents();
    await events.emit('first', 1);
    await events.emit('second', 2);
    await events.emit('third', 3);
    expect(events.emitted.map((e) => e.eventName)).toEqual(['first', 'second', 'third']);
  });
});

// ── mockFlows ──

describe('mockFlows', () => {
  it('tracks started flows', async () => {
    const flows = mockFlows();
    const exec = await flows.start('order-flow', { orderId: '1' });
    expect(exec.id).toMatch(/^flow-exec-/);
    expect(exec.flowName).toBe('order-flow');
    expect(exec.status).toBe('running');
    expect(flows.started).toHaveLength(1);
    expect(flows.started[0]).toEqual({ flowName: 'order-flow', input: { orderId: '1' } });
  });

  it('generates unique execution ids', async () => {
    const flows = mockFlows();
    const exec1 = await flows.start('a', {});
    const exec2 = await flows.start('b', {});
    expect(exec1.id).not.toBe(exec2.id);
  });

  it('provides noop resume and cancel', async () => {
    const flows = mockFlows();
    await expect(flows.resume('x')).resolves.toBeUndefined();
    await expect(flows.cancel('x')).resolves.toBeUndefined();
  });

  it('records wakes and answers scripted wake results', async () => {
    const flows = mockFlows({
      wakes: {
        finished: {
          executionId: 'finished',
          woken: false,
          reason: 'finished',
          status: 'completed',
        },
      },
    });
    expect(await flows.wake('sleeping')).toEqual({
      executionId: 'sleeping',
      woken: true,
      status: 'waiting',
    });
    expect(await flows.wake('finished')).toMatchObject({ woken: false, reason: 'finished' });
    expect(flows.woken).toEqual(['sleeping', 'finished']);
    flows.clear();
    expect(flows.woken).toHaveLength(0);
  });

  it('returns status for any execution id', async () => {
    const flows = mockFlows();
    const status = await flows.status('arbitrary-id');
    expect(status.id).toBe('arbitrary-id');
  });

  it('clears started flows', async () => {
    const flows = mockFlows();
    await flows.start('a', {});
    flows.clear();
    expect(flows.started).toHaveLength(0);
  });
});

// ── mockAI ──

describe('mockAI', () => {
  it('returns default responses when no config given', async () => {
    const ai = mockAI();
    const gen = await ai.generate({ prompt: 'test', input: {} });
    expect(gen).toEqual({ text: 'mock-ai-response' });
    const ext = await ai.extract({ schema: {} as any, text: 'data' });
    expect(ext).toEqual({});
    const cls = await ai.classify({ labels: ['a'], text: 'item' });
    expect(cls).toEqual(['default']);
    const ret = await ai.retrieve({ query: 'query' });
    expect(ret).toEqual([]);
  });

  it('returns configured responses', async () => {
    const ai = mockAI({
      generate: { text: 'custom' },
      extract: { name: 'test' },
      classify: ['A', 'B'],
      retrieve: [{ content: 'doc', source: 'test', score: 1.0, metadata: {} }],
    });
    expect(await ai.generate({ prompt: 'p', input: {} })).toEqual({ text: 'custom' });
    expect(await ai.extract({ schema: {} as any, text: 'd' })).toEqual({ name: 'test' });
    expect(await ai.classify({ labels: [], text: 'i' })).toEqual(['A', 'B']);
    expect(await ai.retrieve({ query: 'q' })).toEqual([
      { content: 'doc', source: 'test', score: 1.0, metadata: {} },
    ]);
  });

  it('allows partial configuration', async () => {
    const ai = mockAI({ generate: 'hello' });
    expect(await ai.generate({ prompt: 'p', input: {} })).toBe('hello');
    // Other methods still return defaults
    expect(await ai.extract({ schema: {} as any, text: 'd' })).toEqual({});
  });
});

// ── mockLogger ──

describe('mockLogger', () => {
  it('captures log entries by level', () => {
    const logger = mockLogger();
    logger.info('info message', { key: 'val' });
    logger.warn('warn message');
    logger.error('error message', { err: true });
    expect(logger.logs).toHaveLength(3);
    expect(logger.logs[0]).toEqual({
      level: 'info',
      message: 'info message',
      metadata: { key: 'val' },
    });
    expect(logger.logs[1]).toEqual({ level: 'warn', message: 'warn message', metadata: undefined });
    expect(logger.logs[2]).toEqual({
      level: 'error',
      message: 'error message',
      metadata: { err: true },
    });
  });

  it('clears logs', () => {
    const logger = mockLogger();
    logger.info('a');
    logger.clear();
    expect(logger.logs).toHaveLength(0);
  });
});

// ── createInMemoryRepository ──

describe('createInMemoryRepository', () => {
  it('creates from initial data', async () => {
    const repo = createInMemoryRepository([
      { id: '1', name: 'Alice' },
      { id: '2', name: 'Bob' },
    ]);
    const alice = await repo.findById('1');
    expect(alice).toEqual({ id: '1', name: 'Alice' });
  });

  it('generates ids for records without id', async () => {
    const repo = createInMemoryRepository([{ name: 'noId' }]);
    const all = await repo.findMany();
    expect(all).toHaveLength(1);
    expect((all[0] as any).id).toBeDefined();
    expect((all[0] as any).name).toBe('noId');
  });

  it('CRUD operations work correctly', async () => {
    const repo = createInMemoryRepository<{ id: string; name: string }>();

    // Create
    const created = await repo.create({ id: '1', name: 'Test' });
    expect(created).toEqual({ id: '1', name: 'Test' });

    // Read
    const found = await repo.findById('1');
    expect(found).toEqual({ id: '1', name: 'Test' });

    // Update
    const updated = await repo.update('1', { name: 'Updated' });
    expect(updated).toEqual({ id: '1', name: 'Updated' });

    // Delete
    await repo.delete('1');
    const deleted = await repo.findById('1');
    expect(deleted).toBeNull();
  });

  it('returns null for non-existent ID', async () => {
    const repo = createInMemoryRepository();
    expect(await repo.findById('missing')).toBeNull();
  });

  it('throws on update of non-existent record', async () => {
    const repo = createInMemoryRepository();
    await expect(repo.update('missing', { name: 'x' })).rejects.toThrow('Record not found');
  });

  it('findMany filters by query fields', async () => {
    const repo = createInMemoryRepository([
      { id: '1', status: 'active', team: 'A' },
      { id: '2', status: 'active', team: 'B' },
      { id: '3', status: 'inactive', team: 'A' },
    ]);
    const activeTeamA = await repo.findMany({ status: 'active', team: 'A' });
    expect(activeTeamA).toHaveLength(1);
    expect((activeTeamA[0] as any).id).toBe('1');
  });

  it('findMany returns all records without query', async () => {
    const repo = createInMemoryRepository([{ id: '1' }, { id: '2' }]);
    const all = await repo.findMany();
    expect(all).toHaveLength(2);
  });

  it('notEq excludes rows whose column is null (matches SQL <>)', async () => {
    const repo = createInMemoryRepository([
      { id: '1', status: 'active' },
      { id: '2', status: 'archived' },
      { id: '3', status: null },
    ]);
    const rows = await repo.findMany({}, { notEq: { status: 'archived' } });
    expect(rows.map((r) => (r as any).id)).toEqual(['1']);
  });

  it('array orderBy falls back to top-level orderDir when a spec omits dir', async () => {
    const repo = createInMemoryRepository([
      { id: 'a', rank: 1 },
      { id: 'b', rank: 3 },
      { id: 'c', rank: 2 },
    ]);
    const rows = await repo.findMany({}, { orderBy: [{ column: 'rank' }], orderDir: 'asc' });
    expect(rows.map((r) => (r as any).rank)).toEqual([1, 2, 3]);
  });

  it('search matches the term literally (LIKE metacharacters are not wildcards)', async () => {
    const repo = createInMemoryRepository([
      { id: '1', label: '50% off' },
      { id: '2', label: '5000 units' },
    ]);
    const rows = await repo.findMany({}, { search: { columns: ['label'], term: '50%' } });
    expect(rows.map((r) => (r as any).id)).toEqual(['1']);
  });

  it('in coerces string/number like SQL IN and excludes null fields', async () => {
    const repo = createInMemoryRepository([
      { id: '1', priority: 5 },
      { id: '2', priority: 10 },
      { id: '3', priority: null },
    ]);
    // Query value is a string (as it would arrive from an HTTP query param) while the
    // stored column is numeric — Postgres IN would match, so the in-memory double must too.
    const rows = await repo.findMany({}, { in: { priority: ['5'] } });
    expect(rows.map((r) => (r as any).id)).toEqual(['1']);
  });

  it('count applies search/notEq the same as findMany', async () => {
    const repo = createInMemoryRepository([
      { id: '1', status: 'active', label: 'alpha' },
      { id: '2', status: 'archived', label: 'alpha' },
      { id: '3', status: 'active', label: 'beta' },
    ]);
    const total = await repo.count(
      {},
      { search: { columns: ['label'], term: 'alpha' }, notEq: { status: 'archived' } },
    );
    expect(total).toBe(1);
  });

  // ── aggregate() ──

  const ledger = () =>
    createInMemoryRepository([
      { id: '1', projectId: 'p1', provider: 'openai', cost: 1.5 },
      { id: '2', projectId: 'p1', provider: 'openai', cost: 2.5 },
      { id: '3', projectId: 'p2', provider: 'anthropic', cost: 4 },
      { id: '4', projectId: 'p2', provider: 'openai', cost: 0.25 },
    ]);

  it('aggregate: grand-total SUM + COUNT over all rows (single row, no groupBy)', async () => {
    const rows = await ledger().aggregate({}, { sum: 'cost', count: true });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sum_cost: 8.25, count: 4 });
  });

  it('aggregate: respects the query + filter scope (SUM only for one provider)', async () => {
    const rows = await ledger().aggregate({ provider: 'openai' }, { sum: 'cost', count: true });
    expect(rows[0]).toMatchObject({ sum_cost: 4.25, count: 3 });
  });

  it('aggregate: GROUP BY returns one row per group with per-group SUM/COUNT', async () => {
    const rows = await ledger().aggregate(
      {},
      { groupBy: 'projectId', sum: 'cost', count: true, orderBy: 'projectId', orderDir: 'asc' },
    );
    expect(rows).toEqual([
      { projectId: 'p1', sum_cost: 4, count: 2 },
      { projectId: 'p2', sum_cost: 4.25, count: 2 },
    ]);
  });

  it('aggregate: orders groups by an aggregate alias and applies limit', async () => {
    const rows = await ledger().aggregate(
      {},
      { groupBy: 'provider', sum: 'cost', orderBy: 'sum_cost', orderDir: 'desc', limit: 1 },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ provider: 'openai', sum_cost: 4.25 });
  });

  it('aggregate: countDistinct, min, max, avg', async () => {
    const rows = await ledger().aggregate(
      {},
      { countDistinct: 'provider', min: 'cost', max: 'cost', avg: 'cost' },
    );
    expect(rows[0]).toMatchObject({
      countDistinct_provider: 2,
      min_cost: 0.25,
      max_cost: 4,
      avg_cost: 8.25 / 4,
    });
  });

  it('aggregate: empty scope yields one grand-total row (SUM 0, COUNT 0)', async () => {
    const rows = await ledger().aggregate(
      { provider: 'nonexistent' },
      { sum: 'cost', count: true },
    );
    expect(rows).toEqual([{ sum_cost: 0, count: 0 }]);
  });

  it('aggregate: throws when neither a group column nor an aggregate is requested', async () => {
    await expect(ledger().aggregate({}, {})).rejects.toThrow(/at least one/);
  });
});

// ── createTestData ──

describe('createTestData', () => {
  it('creates repositories from entity map', async () => {
    const data = createTestData({
      users: [{ id: '1', name: 'Alice' }],
      orders: [{ id: 'o1', total: 100 }],
    });
    const user = await data.users?.findById('1');
    expect((user as any).name).toBe('Alice');
    const order = await data.orders?.findById('o1');
    expect((order as any).total).toBe(100);
  });

  it('auto-creates repositories on access via proxy', async () => {
    const data = createTestData();
    // Access a non-existent entity — should auto-create
    const newRepo = data.widgets;
    expect(newRepo).toBeDefined();
    const all = await newRepo?.findMany();
    expect(all).toEqual([]);
  });

  it('returns same repository on repeated access', () => {
    const data = createTestData();
    const repo1 = data.things;
    const repo2 = data.things;
    expect(repo1).toBe(repo2);
  });
});

// ── fixedTime ──

describe('fixedTime', () => {
  it('returns default date (2025-01-01)', () => {
    const time = fixedTime();
    expect(time.now()).toEqual(new Date('2025-01-01T00:00:00Z'));
  });

  it('returns a custom fixed date', () => {
    const custom = new Date('2024-06-15T12:00:00Z');
    const time = fixedTime(custom);
    expect(time.now()).toEqual(custom);
  });

  it('always returns the same date', () => {
    const time = fixedTime();
    const t1 = time.now();
    const t2 = time.now();
    expect(t1).toBe(t2); // same object reference
  });
});

// ── createTestContext ──

describe('createTestContext', () => {
  it('creates a valid execution context with defaults', () => {
    const ctx = createTestContext();
    expect(ctx.auth).toBeDefined();
    expect(ctx.auth.userId).toBe('test-user');
    expect(ctx.data).toBeDefined();
    expect(ctx.events).toBeDefined();
    expect(ctx.flows).toBeDefined();
    expect(ctx.ai).toBeDefined();
    expect(ctx.audit).toBeDefined();
    expect(ctx.logger).toBeDefined();
    expect(ctx.time).toBeDefined();
  });

  it('overrides auth via options', () => {
    const ctx = createTestContext({ auth: { userId: 'custom', roles: ['admin'] } });
    expect(ctx.auth.userId).toBe('custom');
    expect(ctx.auth.roles).toEqual(['admin']);
  });

  it('uses custom data', async () => {
    const ctx = createTestContext({
      data: { users: [{ id: '1', name: 'Alice' }] },
    });
    const user = await ctx.data.users?.findById('1');
    expect((user as any).name).toBe('Alice');
  });

  it('accepts AIResponse shorthand', async () => {
    const ctx = createTestContext({
      ai: { generate: { text: 'custom-ai' } },
    });
    const result = await ctx.ai.generate({ prompt: 'p', input: {} });
    expect(result).toEqual({ text: 'custom-ai' });
  });

  it('accepts a full AIService', async () => {
    const ai = mockAI({ generate: 'full-service' });
    const ctx = createTestContext({ ai });
    const result = await ctx.ai.generate({ prompt: 'p', input: {} });
    expect(result).toBe('full-service');
  });

  it('accepts a Date for time', () => {
    const date = new Date('2030-01-01T00:00:00Z');
    const ctx = createTestContext({ time: date });
    expect(ctx.time.now()).toEqual(date);
  });

  it('accepts a TimeService for time', () => {
    const time = fixedTime(new Date('2020-01-01T00:00:00Z'));
    const ctx = createTestContext({ time });
    expect(ctx.time.now()).toEqual(new Date('2020-01-01T00:00:00Z'));
  });

  it('accepts config overrides', () => {
    const ctx = createTestContext({ config: { featureFlag: true } });
    expect(ctx.config).toEqual({ featureFlag: true });
  });

  it('provides custom event service', async () => {
    const events = mockEvents();
    const ctx = createTestContext({ events });
    await ctx.events.emit('test', {});
    expect(events.emitted).toHaveLength(1);
  });

  it('provides custom audit service', async () => {
    const audit = mockAudit();
    const ctx = createTestContext({ audit });
    await ctx.audit.record('test');
    expect(audit.records).toHaveLength(1);
  });
});

describe('createInMemoryRepository updateWhere', () => {
  it('in-memory updateWhere matches SQL CAS semantics (equality + null)', async () => {
    const repo = createInMemoryRepository<{
      id: string;
      revision: number;
      leaseToken: string | null;
    }>([{ id: 's1', revision: 0, leaseToken: null }]);

    const win = await repo.updateWhere('s1', { revision: 0 }, { revision: 1 });
    expect(win).toEqual({ matched: true, row: { id: 's1', revision: 1, leaseToken: null } });

    const lose = await repo.updateWhere('s1', { revision: 0 }, { revision: 2 });
    expect(lose).toEqual({ matched: false, row: null });

    await repo.updateWhere('s1', { revision: 1 }, { leaseToken: 'tok' });
    const nullMatch = await repo.updateWhere('s1', { leaseToken: null }, { leaseToken: 'new' });
    expect(nullMatch.matched).toBe(false);

    await repo.updateWhere('s1', { leaseToken: 'tok' }, { leaseToken: null });
    const nullWin = await repo.updateWhere('s1', { leaseToken: null }, { leaseToken: 'held' });
    expect(nullWin.matched).toBe(true);
    expect(nullWin.row?.leaseToken).toBe('held');
  });
});

describe('mockAI and test doubles with images', () => {
  it('mockAI accepts valid images and refuses a mismatched media type like the real service', async () => {
    const { mockAI } = await import('../context.js');
    const { blankPng } = await import('../mock-providers.js');
    const ai = mockAI({ extract: { title: 'x' } });
    expect(ai.features?.imageInput).toBe(true);
    const image = { mediaType: 'image/png' as const, data: blankPng(3, 3) };
    const { z } = await import('zod');
    await expect(
      ai.extract({ schema: z.object({ title: z.string() }), text: '', images: [image] }),
    ).resolves.toEqual({ title: 'x' });
    await expect(
      ai.generate({
        prompt: 'p',
        input: {},
        images: [{ mediaType: 'image/webp', data: image.data }],
      }),
    ).rejects.toMatchObject({ name: 'AIInvalidRequestError', reason: 'image_media_type_mismatch' });
    // Usage is not inflated by image bytes.
    const big = { mediaType: 'image/png' as const, data: blankPng(800, 800) };
    const result = await ai.generateWithUsage({ prompt: 'p', input: {}, images: [big] });
    expect(result.usage.inputTokens).toBeLessThan(100);
  });
});

describe('test harness WeakMap cache safety & cross-test isolation', () => {
  it('detects mutated entities arrays (push, pop, replace) without returning stale metadata', async () => {
    const entityA = defineEntity({
      name: 'OrderA',
      tenantScoped: true,
      fields: { id: field.id(), total: field.decimal({ precision: 10, scale: 2 }) },
    });
    const entityB = defineEntity({
      name: 'OrderB',
      tenantScoped: false,
      fields: { id: field.id(), label: field.string() },
    });
    const entityC = defineEntity({
      name: 'OrderC',
      tenantScoped: true,
      fields: { id: field.id(), label: field.string() },
    });

    const entities: EntityDefinition[] = [entityA];
    const ctx1 = createTestContext({
      auth: { tenantId: 't-1' },
      entities,
      enforceTenantScope: true,
      data: { OrderA: [{ id: '1', tenantId: 't-1', total: '12.50' }] },
    });
    expect(await ctx1.data.OrderA?.findMany()).toHaveLength(1);
    await expect(ctx1.data.OrderB?.findMany()).rejects.toThrow(/"OrderB" is not in entities/);

    // Mutate array in-place: push entityB
    entities.push(entityB);
    const ctx2 = createTestContext({
      auth: { tenantId: 't-1' },
      entities,
      enforceTenantScope: true,
      data: { OrderB: [{ id: '2', label: 'shared' }] },
    });
    expect(await ctx2.data.OrderB?.findMany()).toHaveLength(1);

    // Mutate array in-place: replace index 0 with entityC
    entities[0] = entityC;
    const ctx3 = createTestContext({
      auth: { tenantId: 't-1' },
      entities,
      enforceTenantScope: true,
      data: { OrderC: [{ id: '3', tenantId: 't-1', label: 'c' }] },
    });
    expect(await ctx3.data.OrderC?.findMany()).toHaveLength(1);
    await expect(ctx3.data.OrderA?.findMany()).rejects.toThrow(/"OrderA" is not in entities/);
  });

  it('detects in-place mutations on non-frozen entity definitions and field maps', async () => {
    const mutableEntity: EntityDefinition = {
      name: 'Ledger',
      tenantScoped: false,
      fields: { id: field.id(), amount: field.string() },
    };
    const entities = [mutableEntity];

    const ctx1 = createTestContext({
      auth: { tenantId: 't-1' },
      entities,
      enforceTenantScope: true,
      data: { Ledger: [{ id: '1', amount: 'not-a-decimal' }] },
    });
    expect(await ctx1.data.Ledger?.findMany()).toHaveLength(1);

    // Mutate tenantScoped and fields in-place on the non-frozen entity
    mutableEntity.tenantScoped = true;
    mutableEntity.fields.amount = field.decimal({ precision: 6, scale: 2 });

    expect(() =>
      createTestContext({
        auth: { tenantId: 't-1' },
        entities,
        enforceTenantScope: true,
        data: { Ledger: [{ id: '1', amount: '10.00' }] },
      }),
    ).toThrow(/without tenantId/);

    const ctx2 = createTestContext({
      auth: { tenantId: 't-1' },
      entities,
      enforceTenantScope: true,
      data: { Ledger: [{ id: '1', tenantId: 't-1', amount: '10.5' }] },
    });
    const row = await ctx2.data.Ledger?.findById('1');
    expect(row?.amount).toBe('10.50');
  });

  it('detects mutated capabilities arrays and non-frozen capability renames', async () => {
    const makeCap = (name: string, result: string): CapabilityContract => ({
      name,
      kind: 'query',
      domain: 'shop',
      input: z.object({}),
      output: z.object({ value: z.string() }),
      effects: { data: [], events: [], external: [], ai: false },
      access: { roles: ['user'] },
      handler: async () => ({ value: result }),
    });

    const caller = defineCapability({
      name: 'caller',
      kind: 'query',
      domain: 'shop',
      input: z.object({ target: z.string() }),
      output: z.object({ value: z.string() }),
      effects: {
        data: [],
        events: [],
        external: [],
        capabilities: ['shop.first', 'shop.second', 'shop.renamed'],
        ai: false,
      },
      access: { roles: ['user'] },
      handler: async (ctx, input) =>
        (await ctx.capabilities.invoke(input.target as any, {})) as { value: string },
    });

    const first = makeCap('first', 'v1');
    const caps: CapabilityContract[] = [first];

    const res1 = await runCapability(caller, { target: 'shop.first' }, { capabilities: caps });
    expect(res1).toEqual({ success: true, data: { value: 'v1' } });

    // Push a second capability onto the same array reference
    caps.push(makeCap('second', 'v2'));
    const res2 = await runCapability(caller, { target: 'shop.second' }, { capabilities: caps });
    expect(res2).toEqual({ success: true, data: { value: 'v2' } });

    // Rename a non-frozen capability in-place
    (first as { name: string }).name = 'renamed';
    const res3 = await runCapability(caller, { target: 'shop.renamed' }, { capabilities: caps });
    expect(res3).toEqual({ success: true, data: { value: 'v1' } });

    // Duplicate registration must still throw every time (never cached on failure)
    const dupCaps = [makeCap('dup', 'a'), makeCap('dup', 'b')];
    expect(() => createTestContext({ capabilities: dupCaps })).toThrow(/already registered/);
    expect(() => createTestContext({ capabilities: dupCaps })).toThrow(/already registered/);
  });

  it('maintains strict cross-test isolation when sharing frozen entities and capabilities', async () => {
    const orderEntity = defineEntity({
      name: 'Order',
      tenantScoped: true,
      fields: { id: field.id(), status: field.string() },
    });
    const entities = Object.freeze([orderEntity]) as unknown as EntityDefinition[];
    const cap = defineCapability({
      name: 'noop',
      kind: 'query',
      domain: 'orders',
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      effects: { data: [], events: [], external: [], ai: false },
      access: { roles: ['user'] },
      handler: async () => ({ ok: true }),
    });
    const capabilities = Object.freeze([cap]) as unknown as CapabilityContract[];
    const seed = { Order: [{ id: 'o-1', tenantId: 't-1', status: 'open' }] };

    const ctx1 = createTestContext({
      auth: { tenantId: 't-1' },
      data: seed,
      entities,
      capabilities,
      enforceTenantScope: true,
    });
    const ctx2 = createTestContext({
      auth: { tenantId: 't-1' },
      data: seed,
      entities,
      capabilities,
      enforceTenantScope: true,
    });

    await ctx1.data.Order?.create({ id: 'o-2', status: 'paid' });
    await ctx1.data.Order?.update('o-1', { status: 'cancelled' });
    await ctx1.events.emit('order.updated', { id: 'o-1' });

    const rows1 = await ctx1.data.Order?.findMany();
    const rows2 = await ctx2.data.Order?.findMany();
    expect(rows1).toHaveLength(2);
    expect(rows2).toEqual([{ id: 'o-1', tenantId: 't-1', status: 'open' }]);
  });

  it('evaluates compound filterRows predicates, exactDecimals, dates, NULL exclusions, and count/findMany parity', async () => {
    const repo = createInMemoryRepository(
      [
        {
          id: '1',
          tenantId: 't-1',
          status: 'open',
          category: 'alpha',
          amount: '10.50',
          title: 'Urgent Billing Issue',
          createdAt: new Date('2026-06-15T00:00:00Z'),
        },
        {
          id: '2',
          tenantId: 't-1',
          status: 'open',
          category: 'beta',
          amount: '2.25',
          title: 'Regular billing question',
          createdAt: '2026-06-20T00:00:00Z',
        },
        {
          id: '3',
          tenantId: 't-1',
          status: 'open',
          category: null,
          amount: '100.00',
          title: 'Billing missing category',
          createdAt: new Date('2026-06-18T00:00:00Z'),
        },
        {
          id: '4',
          tenantId: 't-2',
          status: 'open',
          category: 'alpha',
          amount: '15.00',
          title: 'Other tenant billing',
          createdAt: new Date('2026-06-15T00:00:00Z'),
        },
        {
          id: '5',
          tenantId: 't-1',
          status: 'open',
          category: 'alpha',
          amount: '5.00',
          title: 'Too early billing',
          createdAt: new Date('2026-01-01T00:00:00Z'),
        },
      ],
      {
        entityName: 'Ticket',
        tenantScope: { tenantId: 't-1' },
        exactDecimals: new Map([['amount', { precision: 10, scale: 2 }]]),
      },
    );

    const opts = {
      dateFilters: {
        createdAt: { gte: new Date('2026-06-01T00:00:00Z'), lte: '2026-06-30T00:00:00Z' },
        amount: { gte: '2.00', lte: '20.00' },
      },
      in: { category: ['alpha', 'beta'] },
      notEq: { category: 'gamma' },
      search: { term: 'BILLING', columns: ['title'] },
      orderBy: 'amount',
      orderDir: 'asc' as const,
    };

    const rows = await repo.findMany({ status: 'open' }, opts);
    const total = await repo.count({ status: 'open' }, opts);
    expect(total).toBe(2);
    expect(rows.map((r) => r.id)).toEqual(['2', '1']);

    // `notIn` and `contains` join the same single pass, with SQL's NULL rules.
    const narrowed = { ...opts, notIn: { category: ['beta'] } };
    expect((await repo.findMany({ status: 'open' }, narrowed)).map((r) => r.id)).toEqual(['1']);
    expect(await repo.count({ status: 'open' }, narrowed)).toBe(1);
    expect(await repo.count({}, { notIn: { category: ['beta'] } })).toBe(2);
    expect(await repo.count({}, { contains: { title: 'Too early billing' } })).toBe(1);
    expect(await repo.exists?.({ status: 'open' }, { in: { category: [] } })).toBe(false);
  });
});

describe('in-memory textSearch', () => {
  const searchVectors = {
    content: {
      config: 'english' as const,
      columns: [{ field: 'title', weight: 'A' as const }, 'body'],
    },
  };

  const makeArticleRepo = () =>
    createInMemoryRepository(
      [
        {
          id: 'a1',
          category: 'tech',
          views: 10,
          title: 'Postgres Full Text',
          body: 'Learn search indexing and ranking.',
        },
        {
          id: 'a2',
          category: 'tech',
          views: 25,
          title: 'Intro to Databases',
          body: 'Postgres supports full text search out of the box.',
        },
        {
          id: 'a3',
          category: 'news',
          views: 5,
          title: 'Quick Brown',
          body: 'Fox jumps over the lazy dog while running fast.',
        },
        {
          id: 'a4',
          category: 'news',
          views: 15,
          title: 'Another Postgres Note',
          body: 'No deprecation warnings here.',
        },
      ],
      { searchVectors, entityName: 'Article' },
    );

  it('websearch: supports implicit AND, OR grouping, negation, quoted phrases, unterminated quote, and negation-only', async () => {
    const repo = makeArticleRepo();

    // Implicit AND
    const both = await repo.findMany(
      {},
      { textSearch: { vector: 'content', query: 'postgres ranking' } },
    );
    expect(both.map((r) => r.id)).toEqual(['a1']);

    // OR grouping
    const either = await repo.findMany(
      {},
      { textSearch: { vector: 'content', query: 'ranking OR fox' } },
    );
    expect(either.map((r) => r.id).sort()).toEqual(['a1', 'a3']);

    // Negation
    const negated = await repo.findMany(
      {},
      { textSearch: { vector: 'content', query: 'postgres -ranking' } },
    );
    expect(negated.map((r) => r.id).sort()).toEqual(['a2', 'a4']);

    // Quoted phrase spanning title -> body boundary ("quick brown fox")
    const phrase = await repo.findMany(
      {},
      { textSearch: { vector: 'content', query: '"brown fox"' } },
    );
    expect(phrase.map((r) => r.id)).toEqual(['a3']);

    // Unterminated quote runs to end of input
    const unterminated = await repo.findMany(
      {},
      { textSearch: { vector: 'content', query: '"lazy dog' } },
    );
    expect(unterminated.map((r) => r.id)).toEqual(['a3']);

    // Negation-only matches rows lacking the term
    const onlyNeg = await repo.findMany(
      {},
      { textSearch: { vector: 'content', query: '-postgres' } },
    );
    expect(onlyNeg.map((r) => r.id)).toEqual(['a3']);
  });

  it('supports plain and phrase modes', async () => {
    const repo = makeArticleRepo();

    // plain treats "OR" as a literal required word, not operator
    const plain = await repo.findMany(
      {},
      { textSearch: { vector: 'content', query: 'postgres search', mode: 'plain' } },
    );
    expect(plain.map((r) => r.id).sort()).toEqual(['a1', 'a2']);

    // phrase requires consecutive words
    const phraseHit = await repo.findMany(
      {},
      { textSearch: { vector: 'content', query: 'full text search', mode: 'phrase' } },
    );
    expect(phraseHit.map((r) => r.id)).toEqual(['a2']);

    const phraseMiss = await repo.findMany(
      {},
      { textSearch: { vector: 'content', query: 'postgres ranking', mode: 'phrase' } },
    );
    expect(phraseMiss).toEqual([]);
  });

  it('ranks higher-weight matches first, tie-breaks by id ASC, and respects explicit orderBy', async () => {
    const repo = makeArticleRepo();

    // a1 & a4 have "postgres" in A-weighted title (1.0), a2 has it only in D-weighted body (0.1).
    // Tie between a1 and a4 breaks by id ASC -> a1, a4, a2.
    const ranked = await repo.findMany(
      {},
      { textSearch: { vector: 'content', query: 'postgres' } },
    );
    expect(ranked.map((r) => r.id)).toEqual(['a1', 'a4', 'a2']);

    // Explicit orderBy overrides relevance ranking
    const byViews = await repo.findMany(
      {},
      {
        textSearch: { vector: 'content', query: 'postgres' },
        orderBy: 'views',
        orderDir: 'desc',
      },
    );
    expect(byViews.map((r) => r.id)).toEqual(['a2', 'a4', 'a1']);
  });

  it('handles empty query (no-op), zero-token query (empty), and validation errors', async () => {
    const repo = makeArticleRepo();

    expect(
      await repo.findMany({}, { textSearch: { vector: 'content', query: '   ' } }),
    ).toHaveLength(4);
    expect(
      await repo.findMany({}, { textSearch: { vector: 'content', query: '!!! ---' } }),
    ).toEqual([]);

    await expect(
      repo.findMany({}, { textSearch: { vector: 'missing', query: 'postgres' } }),
    ).rejects.toMatchObject({ code: 'validation' });
    await expect(
      repo.findMany(
        {},
        { textSearch: { vector: 'content', query: 'postgres', mode: 'raw' as any } },
      ),
    ).rejects.toMatchObject({ code: 'validation' });
    await expect(
      repo.findMany({}, { textSearch: { vector: 'content', query: 'x'.repeat(1025) } }),
    ).rejects.toMatchObject({ code: 'validation' });
    await expect(
      repo.findMany({}, { textSearch: { vector: 'content', query: 'bad\u0000byte' } }),
    ).rejects.toMatchObject({ code: 'validation' });
  });

  it('honors textSearch in count, aggregate, and findManyFields', async () => {
    const repo = makeArticleRepo();
    const filter = { textSearch: { vector: 'content', query: 'postgres' } };

    expect(await repo.count({}, filter)).toBe(3);
    expect(await repo.aggregate({}, { ...filter, sum: 'views', count: true })).toEqual([
      { sum_views: 50, count: 3 },
    ]);
    const projected = await repo.findManyFields?.({}, ['id', 'title'], filter);
    expect(projected?.map((r) => r.id)).toEqual(['a1', 'a4', 'a2']);
  });

  it('uses simple tokenization without stemming (pinned: running does not match run)', async () => {
    const repo = makeArticleRepo();
    const hits = await repo.findMany({}, { textSearch: { vector: 'content', query: 'run' } });
    expect(hits).toEqual([]);
    const exact = await repo.findMany({}, { textSearch: { vector: 'content', query: 'running' } });
    expect(exact.map((r) => r.id)).toEqual(['a3']);
  });

  it('wires entity searchVectors automatically through createTestContext({ entities })', async () => {
    const Article = {
      name: 'Article',
      fields: {
        id: { type: 'id' as const, options: {} },
        title: { type: 'string' as const, options: {} },
      },
      searchVectors: { content: { config: 'simple' as const, columns: ['title'] } },
    };
    const ctx = createTestContext({
      entities: [Article],
      data: {
        Article: [
          { id: '1', title: 'Hello Plumbus' },
          { id: '2', title: 'Goodbye World' },
        ],
      },
    });
    const rows = await ctx.data.Article?.findMany(
      {},
      { textSearch: { vector: 'content', query: 'plumbus' } },
    );
    expect(rows).toEqual([{ id: '1', title: 'Hello Plumbus' }]);
    expect(
      await ctx.data.Article?.count({}, { textSearch: { vector: 'content', query: 'plumbus' } }),
    ).toBe(1);
    expect(
      await ctx.data.Article?.aggregate(
        {},
        { textSearch: { vector: 'content', query: 'plumbus' }, count: true },
      ),
    ).toEqual([{ count: 1 }]);
  });

  it('filters exists, findPage and set-based writes, which refuse a blank query', async () => {
    const repo = createInMemoryRepository<{ id: string; title: string }>(
      [
        { id: 'a', title: 'Database one' },
        { id: 'b', title: 'Gardening' },
        { id: 'c', title: 'Database two' },
      ],
      { searchVectors: { content: { config: 'simple', columns: ['title'] } } },
    );
    const search = (query: string) => ({ textSearch: { vector: 'content', query } });

    expect(await repo.exists?.({}, search('cooking'))).toBe(false);
    const page = await repo.findPage?.({}, { limit: 1, ...search('database') });
    expect(page?.rows.map((row) => row.id)).toEqual(['a']);
    expect(page?.nextCursor).not.toBeNull();

    await expect(repo.deleteMany?.({}, { limit: 9, ...search(' ') })).rejects.toThrow(
      /must not be blank/,
    );
    await expect(
      repo.updateMany?.({}, { title: 'x' }, { limit: 9, ...search('') }),
    ).rejects.toThrow(/must not be blank/);
    expect((await repo.deleteMany?.({}, { limit: 9, ...search('database') }))?.ids).toEqual([
      'a',
      'c',
    ]);
    expect(await repo.count()).toBe(1);
  });
});
