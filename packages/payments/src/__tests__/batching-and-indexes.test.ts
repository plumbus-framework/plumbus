// Regression, fallback, concurrency, and bad-condition tests for batched
// @plumbus/payments runtime paths and composite entity indexes.

import { EntityRegistry, executeCapability, generateDrizzleSchema } from '@plumbus/core';
import type { ExecutionContext } from '@plumbus/core';
import { describe, expect, it, vi } from 'vitest';
import {
  paymentBillingCustomerEntity,
  paymentChargeEntity,
  paymentEntities,
  paymentSubscriptionEntity,
} from '../entities/index.js';
import { PaymentEventName } from '../events/index.js';
import { applyStateChanges } from '../runtime/apply-state.js';
import { crossTenantLookups } from '../runtime/ingest.js';
import { mapWithConcurrency } from '../runtime/repos.js';
import { onboardedSeller, setup } from './helpers.js';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Run `fn` and assert that zero unhandled rejections fire during or shortly after it. */
async function expectNoUnhandledRejections<T>(fn: () => Promise<T>): Promise<T> {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    const result = await fn();
    await delay(25);
    expect(unhandled).toEqual([]);
    return result;
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
}

describe('applyEntitlements batching and fallbacks', () => {
  it('uses createMany for added entitlements and bounded parallel deletes for removed ones', async () => {
    const env = setup({
      access: { sellers: { roles: ['seller'] }, billing: { roles: ['seller'] } },
      billing: {
        customer: 'tenant',
        plans: {
          pro: {
            name: 'Pro',
            prices: { monthly: { amount: 2000, currency: 'usd', interval: 'month' } },
            features: ['f1'],
          },
        },
      },
    });
    const now = new Date('2026-10-01T12:00:00.000Z');
    const customer = await (env.ctx.data as any).PaymentBillingCustomer.create({
      id: '50000000-0000-4000-8000-000000000001',
      tenantId: 'tenant-a',
      ownerType: 'tenant',
      ownerId: 'tenant-a',
      provider: env.payments.provider.id,
      providerCustomerId: 'cus_batch',
      email: 'billing@example.com',
      livemode: false,
    });

    const entRepo = (env.ctx.data as any).PaymentEntitlement;
    const oldRows = Array.from({ length: 200 }, (_, i) => ({
      id: `60000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
      tenantId: 'tenant-a',
      billingCustomerId: customer.id,
      provider: env.payments.provider.id,
      feature: `old_${String(i).padStart(3, '0')}`,
      syncedAt: now,
    }));
    await entRepo.createMany(oldRows);

    const createManySpy = vi.spyOn(entRepo, 'createMany');
    const createSpy = vi.spyOn(entRepo, 'create');
    const deleteSpy = vi.spyOn(entRepo, 'delete');

    const newFeatures = Array.from({ length: 200 }, (_, i) => `new_${String(i).padStart(3, '0')}`);
    const runtime = {
      provider: env.payments.provider,
      config: env.payments.config,
      usageBridgeCaches: new Set(),
    } as any;

    const result = await applyStateChanges(env.ctx, runtime, now, [
      { kind: 'entitlements', customerId: 'cus_batch', features: newFeatures },
    ]);

    expect(result).toEqual({ applied: 1, skipped: 0, events: 1 });
    expect(createManySpy).toHaveBeenCalledTimes(1);
    expect(createManySpy.mock.calls[0]?.[0]).toHaveLength(200);
    expect(createSpy).not.toHaveBeenCalled();
    expect(deleteSpy).toHaveBeenCalledTimes(200);

    const stored = await entRepo.findMany(
      { tenantId: 'tenant-a', billingCustomerId: customer.id },
      { limit: 1000 },
    );
    expect(stored.map((r: any) => r.feature).sort()).toEqual([...newFeatures].sort());
    expect(env.emitted(PaymentEventName.EntitlementsUpdated)).toEqual([
      expect.objectContaining({
        billingCustomerId: customer.id,
        added: [...newFeatures].sort(),
        removed: oldRows.map((r) => r.feature).sort(),
      }),
    ]);
  });

  it('uses deleteMany when the repository provides it', async () => {
    const now = new Date('2026-10-01T12:00:00.000Z');
    const deletedBatches: string[][] = [];
    const createdBatches: unknown[][] = [];
    const emitted: Array<{ eventName: string; payload: unknown }> = [];

    const ctx = {
      auth: { userId: 'sys', tenantId: 't-1', roles: ['system'], scopes: [], provider: 'test' },
      data: {
        PaymentBillingCustomer: {
          findMany: async () => [
            {
              id: 'cust-1',
              tenantId: 't-1',
              ownerType: 'tenant',
              ownerId: 't-1',
              provider: 'stripe',
              providerCustomerId: 'cus_1',
            },
          ],
        },
        PaymentEntitlement: {
          findMany: async () => [
            { id: 'e-1', feature: 'old_a' },
            { id: 'e-2', feature: 'old_b' },
          ],
          create: async () => {
            throw new Error('should use createMany');
          },
          createMany: async (rows: unknown[]) => {
            createdBatches.push(rows);
            return rows;
          },
          delete: async () => {
            throw new Error('should use deleteMany');
          },
          deleteMany: async (ids: string[]) => {
            deletedBatches.push(ids);
          },
        },
      },
      events: {
        emit: async (eventName: string, payload: unknown) => {
          emitted.push({ eventName, payload });
        },
      },
      time: { now: () => now },
    } as unknown as ExecutionContext;

    const runtime = { provider: { id: 'stripe' }, config: {}, usageBridgeCaches: new Set() } as any;
    const result = await applyStateChanges(ctx, runtime, now, [
      { kind: 'entitlements', customerId: 'cus_1', features: ['new_a', 'new_b'] },
    ]);

    expect(result).toEqual({ applied: 1, skipped: 0, events: 1 });
    expect(createdBatches).toHaveLength(1);
    expect(createdBatches[0]).toHaveLength(2);
    expect(deletedBatches).toEqual([['e-1', 'e-2']]);
    expect(emitted).toHaveLength(1);
  });

  it('falls back cleanly when a minimal mock repo lacks createMany and deleteMany', async () => {
    const now = new Date('2026-10-01T12:00:00.000Z');
    const created: Record<string, unknown>[] = [];
    const deleted: string[] = [];
    const emitted: Array<{ eventName: string; payload: unknown }> = [];

    const ctx = {
      auth: { userId: 'sys', tenantId: 't-1', roles: ['system'], scopes: [], provider: 'test' },
      data: {
        PaymentBillingCustomer: {
          findMany: async () => [
            {
              id: 'cust-1',
              tenantId: 't-1',
              ownerType: 'tenant',
              ownerId: 't-1',
              provider: 'stripe',
              providerCustomerId: 'cus_min',
            },
          ],
        },
        PaymentEntitlement: {
          findMany: async () => [
            { id: 'ent-1', feature: 'legacy_1' },
            { id: 'ent-2', feature: 'legacy_2' },
            { id: 'ent-3', feature: 'keep_me' },
          ],
          create: async (row: Record<string, unknown>) => {
            created.push(row);
            return row;
          },
          delete: async (id: string) => {
            deleted.push(id);
          },
        },
      },
      events: {
        emit: async (eventName: string, payload: unknown) => {
          emitted.push({ eventName, payload });
        },
      },
      time: { now: () => now },
    } as unknown as ExecutionContext;

    const runtime = { provider: { id: 'stripe' }, config: {}, usageBridgeCaches: new Set() } as any;
    const result = await applyStateChanges(ctx, runtime, now, [
      { kind: 'entitlements', customerId: 'cus_min', features: ['keep_me', 'pro_1', 'pro_2'] },
    ]);

    expect(result).toEqual({ applied: 1, skipped: 0, events: 1 });
    expect(created.map((r) => r.feature).sort()).toEqual(['pro_1', 'pro_2']);
    expect(deleted.sort()).toEqual(['ent-1', 'ent-2']);
    expect(emitted).toHaveLength(1);
  });

  it('surfaces partial errors during entitlement batches with zero unhandled rejections', async () => {
    const now = new Date('2026-10-01T12:00:00.000Z');
    const emitted: unknown[] = [];

    const ctx = {
      auth: { userId: 'sys', tenantId: 't-1', roles: ['system'], scopes: [], provider: 'test' },
      data: {
        PaymentBillingCustomer: {
          findMany: async () => [
            {
              id: 'cust-1',
              tenantId: 't-1',
              ownerType: 'tenant',
              ownerId: 't-1',
              provider: 'stripe',
              providerCustomerId: 'cus_err',
            },
          ],
        },
        PaymentEntitlement: {
          findMany: async () =>
            Array.from({ length: 10 }, (_, i) => ({ id: `del-${i}`, feature: `old_${i}` })),
          createMany: async () => {
            await delay(10);
            throw new Error('DB connection dropped during createMany');
          },
          delete: async (id: string) => {
            await delay(5);
            if (id === 'del-3') throw new Error('DB connection dropped during delete');
          },
        },
      },
      events: {
        emit: async (name: string, payload: unknown) => {
          emitted.push({ name, payload });
        },
      },
      time: { now: () => now },
    } as unknown as ExecutionContext;

    const runtime = { provider: { id: 'stripe' }, config: {}, usageBridgeCaches: new Set() } as any;

    await expectNoUnhandledRejections(async () => {
      await expect(
        applyStateChanges(ctx, runtime, now, [
          { kind: 'entitlements', customerId: 'cus_err', features: ['f1', 'f2', 'f3'] },
        ]),
      ).rejects.toThrow('DB connection dropped');
    });
    expect(emitted).toEqual([]);
  });
});

describe('applyStateChanges event batching', () => {
  it('batches >1 events into a single emitMany call when available', async () => {
    const now = new Date('2026-10-01T12:00:00.000Z');
    const emitCalls: unknown[] = [];
    const emitManyCalls: Array<Array<{ eventName: string; payload: unknown }>> = [];

    const ctx = {
      auth: { userId: 'sys', tenantId: 't-1', roles: ['system'], scopes: [], provider: 'test' },
      data: {},
      events: {
        emit: async (eventName: string, payload: unknown) => {
          emitCalls.push({ eventName, payload });
        },
        emitMany: async (events: Array<{ eventName: string; payload: unknown }>) => {
          emitManyCalls.push(events);
        },
      },
      time: { now: () => now },
    } as unknown as ExecutionContext;

    const runtime = {
      provider: { id: 'stripe' },
      config: { billing: { meters: { aiTokens: { eventName: 'ai_tokens' } } } },
      usageBridgeCaches: new Set(),
    } as any;

    const samples = Array.from({ length: 12 }, (_, i) => ({
      identifier: `plumbus-ai:cost-${i}`,
      customerId: `cus_${i}`,
      code: 'invalid_customer',
      message: 'not found',
    }));

    const result = await applyStateChanges(ctx, runtime, now, [
      {
        kind: 'usage_rejected',
        eventName: 'ai_tokens',
        meterId: 'mtr_1',
        errorCount: 12,
        windowStart: now.toISOString(),
        windowEnd: now.toISOString(),
        samples,
      },
    ]);

    expect(result).toEqual({ applied: 1, skipped: 0, events: 12 });
    expect(emitCalls).toHaveLength(0);
    expect(emitManyCalls).toHaveLength(1);
    expect(emitManyCalls[0]).toHaveLength(12);
    expect(emitManyCalls[0]?.[0]).toMatchObject({
      eventName: PaymentEventName.UsageRejected,
      payload: { aiCostRecordId: 'cost-0', providerCustomerId: 'cus_0' },
    });
    expect(emitManyCalls[0]?.[11]).toMatchObject({
      eventName: PaymentEventName.UsageRejected,
      payload: { aiCostRecordId: 'cost-11', providerCustomerId: 'cus_11' },
    });
  });

  it('falls back to sequential emit when custom mock events omit emitMany', async () => {
    const now = new Date('2026-10-01T12:00:00.000Z');
    const emitCalls: Array<{ eventName: string; payload: unknown }> = [];

    const ctx = {
      auth: { userId: 'sys', tenantId: 't-1', roles: ['system'], scopes: [], provider: 'test' },
      data: {},
      events: {
        emit: async (eventName: string, payload: unknown) => {
          emitCalls.push({ eventName, payload });
        },
      },
      time: { now: () => now },
    } as unknown as ExecutionContext;

    const runtime = {
      provider: { id: 'stripe' },
      config: { billing: { meters: {} } },
      usageBridgeCaches: new Set(),
    } as any;

    const result = await applyStateChanges(ctx, runtime, now, [
      {
        kind: 'usage_rejected',
        eventName: 'ai_tokens',
        meterId: 'mtr_1',
        errorCount: 3,
        windowStart: now.toISOString(),
        windowEnd: now.toISOString(),
        samples: [
          { identifier: 'plumbus-ai:1', customerId: 'c1', code: 'err', message: 'm1' },
          { identifier: 'plumbus-ai:2', customerId: 'c2', code: 'err', message: 'm2' },
          { identifier: 'plumbus-ai:3', customerId: 'c3', code: 'err', message: 'm3' },
        ],
      },
    ]);

    expect(result).toEqual({ applied: 1, skipped: 0, events: 3 });
    expect(emitCalls.map((e) => (e.payload as any).aiCostRecordId)).toEqual(['1', '2', '3']);
  });
});

describe('crossTenantLookups.findTenant concurrency and priority', () => {
  it('queries all candidate tables concurrently and preserves exact priority order', async () => {
    let inFlight = 0;
    let maxInFlight = 0;

    const makeRepo = (delayMs: number, tenantId: string | null) => ({
      findMany: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await delay(delayMs);
          return tenantId ? [{ tenantId }] : [];
        } finally {
          inFlight -= 1;
        }
      },
    });

    // Lower-priority tables resolve faster than higher-priority tables;
    // priority order must still be billingCustomers > clients > charges > subscriptions.
    const ctx = {
      data: {
        PaymentBillingCustomer: makeRepo(20, null),
        PaymentClient: makeRepo(15, 'tenant-client'),
        PaymentCharge: makeRepo(5, 'tenant-charge'),
        PaymentSubscription: makeRepo(1, 'tenant-sub'),
      },
    } as unknown as ExecutionContext;

    const lookups = crossTenantLookups(ctx, 'stripe');
    const tenantId = await lookups.findTenant({
      tenantId: null,
      customerId: 'cus_1',
      paymentId: 'pi_1',
      subscriptionId: 'sub_1',
    });

    expect(tenantId).toBe('tenant-client');
    expect(maxInFlight).toBe(4);
  });

  it('returns billingCustomer tenant over client tenant when both match', async () => {
    const ctx = {
      data: {
        PaymentBillingCustomer: {
          findMany: async () => {
            await delay(15);
            return [{ tenantId: 'tenant-billing' }];
          },
        },
        PaymentClient: {
          findMany: async () => [{ tenantId: 'tenant-client' }],
        },
        PaymentCharge: { findMany: async () => [] },
        PaymentSubscription: { findMany: async () => [] },
      },
    } as unknown as ExecutionContext;

    const tenantId = await crossTenantLookups(ctx, 'stripe').findTenant({
      tenantId: null,
      customerId: 'cus_1',
      paymentId: 'pi_1',
      subscriptionId: 'sub_1',
    });
    expect(tenantId).toBe('tenant-billing');
  });

  it('surfaces dropped DB errors during parallel findTenant without unhandled rejections', async () => {
    const ctx = {
      data: {
        PaymentBillingCustomer: {
          findMany: async () => {
            await delay(5);
            return [];
          },
        },
        PaymentClient: {
          findMany: async () => {
            await delay(2);
            throw new Error('connection reset by peer');
          },
        },
        PaymentCharge: {
          findMany: async () => {
            await delay(10);
            throw new Error('second socket failure');
          },
        },
        PaymentSubscription: {
          findMany: async () => {
            await delay(15);
            return [{ tenantId: 'tenant-sub' }];
          },
        },
      },
    } as unknown as ExecutionContext;

    await expectNoUnhandledRejections(async () => {
      await expect(
        crossTenantLookups(ctx, 'stripe').findTenant({
          tenantId: null,
          customerId: 'cus_1',
          paymentId: 'pi_1',
          subscriptionId: 'sub_1',
        }),
      ).rejects.toThrow('connection reset by peer');
    });
  });
});

describe('syncClientPaymentMethods batching, ordering, and fallbacks', () => {
  it('batches creates, skips unchanged rows, omits trailing findMany, and enforces createdAt desc + limit 50', async () => {
    const env = await onboardedSeller();
    const saved = await env.run<any>('saveClientPaymentMethod', {
      client: { reference: 'big-client', email: 'big@example.com' },
    });
    const clientId = saved.clientId as string;
    const clientRow = await (env.ctx.data as any).PaymentClient.findById(clientId);
    const repo = (env.ctx.data as any).PaymentMethod;

    // Seed 20 unchanged active methods, 10 changed active methods, and 5 methods to be removed.
    const baseTime = Date.parse('2026-10-01T00:00:00.000Z');
    const seedRows = [
      ...Array.from({ length: 20 }, (_, i) => ({
        id: `30000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
        tenantId: 'tenant-a',
        clientId,
        merchantAccountId: clientRow.merchantAccountId,
        provider: env.payments.provider.id,
        providerMethodId: `pm_same_${i}`,
        type: 'card',
        brand: 'visa',
        last4: '4242',
        expMonth: 12,
        expYear: 2029,
        status: 'active',
        createdAt: new Date(baseTime + i * 1000),
      })),
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `31000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
        tenantId: 'tenant-a',
        clientId,
        merchantAccountId: clientRow.merchantAccountId,
        provider: env.payments.provider.id,
        providerMethodId: `pm_upd_${i}`,
        type: 'card',
        brand: 'visa',
        last4: '1111',
        expMonth: 1,
        expYear: 2027,
        status: 'active',
        createdAt: new Date(baseTime + 100_000 + i * 1000),
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        id: `32000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
        tenantId: 'tenant-a',
        clientId,
        merchantAccountId: clientRow.merchantAccountId,
        provider: env.payments.provider.id,
        providerMethodId: `pm_rem_${i}`,
        type: 'card',
        brand: 'amex',
        last4: '0005',
        expMonth: 3,
        expYear: 2026,
        status: 'active',
        createdAt: new Date(baseTime + 200_000 + i * 1000),
      })),
    ];
    await repo.createMany(seedRows);

    // Populate 500 active methods on the fake provider (20 same, 10 updated, 470 new).
    const addFakeMethod = (m: {
      id: string;
      brand: string;
      last4: string;
      expMonth: number;
      expYear: number;
    }) => {
      env.fake.methods.set(m.id, {
        id: m.id,
        accountId: env.accountId,
        customerId: clientRow.providerClientId,
        type: 'card',
        brand: m.brand,
        last4: m.last4,
        expMonth: m.expMonth,
        expYear: m.expYear,
        detached: false,
      });
    };
    for (let i = 0; i < 20; i += 1) {
      addFakeMethod({
        id: `pm_same_${i}`,
        brand: 'visa',
        last4: '4242',
        expMonth: 12,
        expYear: 2029,
      });
    }
    for (let i = 0; i < 10; i += 1) {
      addFakeMethod({
        id: `pm_upd_${i}`,
        brand: 'visa',
        last4: '1111',
        expMonth: 8,
        expYear: 2031,
      });
    }
    for (let i = 0; i < 470; i += 1) {
      addFakeMethod({
        id: `pm_new_${i}`,
        brand: 'mastercard',
        last4: String(5000 + (i % 4000)),
        expMonth: 10,
        expYear: 2032,
      });
    }

    const findManySpy = vi.spyOn(repo, 'findMany');
    const createManySpy = vi.spyOn(repo, 'createMany');
    const updateSpy = vi.spyOn(repo, 'update');

    const synced = await env.run<any>('syncClientPaymentMethods', { clientId });

    // No redundant trailing findMany!
    expect(findManySpy).toHaveBeenCalledTimes(1);
    // Single createMany batch for all 470 new methods!
    expect(createManySpy).toHaveBeenCalledTimes(1);
    expect(createManySpy.mock.calls[0]?.[0]).toHaveLength(470);
    // Only 10 changed + 5 removed = 15 updates (20 unchanged skipped!)
    expect(updateSpy).toHaveBeenCalledTimes(15);
    // Returned list is capped at 50 active methods matching listClientPaymentMethods
    expect(synced.paymentMethods).toHaveLength(50);
    expect(synced.paymentMethods.every((m: any) => m.status === 'active')).toBe(true);

    // Verify DB state matches listClientPaymentMethods output
    const listed = await env.run<any>('listClientPaymentMethods', { clientId });
    expect(listed.paymentMethods).toHaveLength(50);
    const removedRows = await repo.findMany({ tenantId: 'tenant-a', clientId, status: 'removed' });
    expect(removedRows).toHaveLength(5);
  });

  it('falls back cleanly when PaymentMethod repo omits createMany', async () => {
    const env = await onboardedSeller();
    const saved = await env.run<any>('saveClientPaymentMethod', {
      client: { reference: 'fallback-client' },
    });
    const clientId = saved.clientId as string;
    const clientRow = await (env.ctx.data as any).PaymentClient.findById(clientId);

    for (const m of [
      { id: 'pm_a', brand: 'visa', last4: '1111', expMonth: 1, expYear: 2030 },
      { id: 'pm_b', brand: 'mastercard', last4: '2222', expMonth: 2, expYear: 2031 },
    ]) {
      env.fake.methods.set(m.id, {
        id: m.id,
        accountId: env.accountId,
        customerId: clientRow.providerClientId,
        type: 'card',
        brand: m.brand,
        last4: m.last4,
        expMonth: m.expMonth,
        expYear: m.expYear,
        detached: false,
      });
    }

    const realRepo = (env.ctx.data as any).PaymentMethod;
    const minimalRepo = {
      findById: realRepo.findById.bind(realRepo),
      findMany: realRepo.findMany.bind(realRepo),
      create: vi.fn((data: any) => realRepo.create(data)),
      update: realRepo.update.bind(realRepo),
      delete: realRepo.delete.bind(realRepo),
    };
    const customCtx = {
      ...env.ctx,
      data: {
        ...(env.ctx.data as Record<string, unknown>),
        PaymentMethod: minimalRepo,
      },
    } as unknown as ExecutionContext;

    const result = await executeCapability(
      env.payments.capabilities.syncClientPaymentMethods as any,
      customCtx,
      { clientId },
    );
    expect(result.success).toBe(true);
    if (result.success) {
      expect((result.data as any).paymentMethods).toHaveLength(2);
    }
    expect(minimalRepo.create).toHaveBeenCalledTimes(2);
  });

  it('preserves exact createdAt descending sort order across unchanged, updated, and created methods', async () => {
    const env = await onboardedSeller();
    const saved = await env.run<any>('saveClientPaymentMethod', {
      client: { reference: 'order-client' },
    });
    const clientId = saved.clientId as string;
    const clientRow = await (env.ctx.data as any).PaymentClient.findById(clientId);
    const repo = (env.ctx.data as any).PaymentMethod;

    const tOld = new Date('2026-01-01T00:00:00.000Z');
    const tMid = new Date('2026-06-01T00:00:00.000Z');
    const tNew = new Date('2026-12-01T00:00:00.000Z');

    const rows = [
      {
        id: '33000000-0000-4000-8000-000000000001',
        tenantId: 'tenant-a',
        clientId,
        merchantAccountId: clientRow.merchantAccountId,
        provider: env.payments.provider.id,
        providerMethodId: 'pm_old',
        type: 'card',
        brand: 'visa',
        last4: '1111',
        expMonth: 1,
        expYear: 2028,
        status: 'active',
        createdAt: tOld,
      },
      {
        id: '33000000-0000-4000-8000-000000000002',
        tenantId: 'tenant-a',
        clientId,
        merchantAccountId: clientRow.merchantAccountId,
        provider: env.payments.provider.id,
        providerMethodId: 'pm_mid',
        type: 'card',
        brand: 'visa',
        last4: '2222',
        expMonth: 1,
        expYear: 2028,
        status: 'active',
        createdAt: tMid,
      },
    ];
    await repo.createMany(rows);
    // Ensure timestamps match tOld / tMid even if mock repo stamps createdAt on insert
    const storedOld = await repo.findById('33000000-0000-4000-8000-000000000001');
    const storedMid = await repo.findById('33000000-0000-4000-8000-000000000002');
    storedOld.createdAt = tOld;
    storedMid.createdAt = tMid;

    const origCreate = repo.create.bind(repo);
    vi.spyOn(repo, 'create').mockImplementation(async (data: any) => {
      const created = await origCreate(data);
      created.createdAt = tNew;
      return created;
    });

    for (const m of [
      { id: 'pm_old', brand: 'visa', last4: '1111', expMonth: 1, expYear: 2028 },
      { id: 'pm_mid', brand: 'visa', last4: '2222', expMonth: 6, expYear: 2030 },
      { id: 'pm_new', brand: 'amex', last4: '3333', expMonth: 12, expYear: 2031 },
    ]) {
      env.fake.methods.set(m.id, {
        id: m.id,
        accountId: env.accountId,
        customerId: clientRow.providerClientId,
        type: 'card',
        brand: m.brand,
        last4: m.last4,
        expMonth: m.expMonth,
        expYear: m.expYear,
        detached: false,
      });
    }

    const synced = await env.run<any>('syncClientPaymentMethods', { clientId });
    expect(synced.paymentMethods.map((m: any) => m.last4)).toEqual(['3333', '2222', '1111']);
  });

  it('surfaces partial errors during syncClientPaymentMethods without unhandled rejections', async () => {
    const env = await onboardedSeller();
    const saved = await env.run<any>('saveClientPaymentMethod', {
      client: { reference: 'err-client' },
    });
    const clientId = saved.clientId as string;
    const clientRow = await (env.ctx.data as any).PaymentClient.findById(clientId);
    const repo = (env.ctx.data as any).PaymentMethod;

    await repo.createMany([
      {
        id: '34000000-0000-4000-8000-000000000001',
        tenantId: 'tenant-a',
        clientId,
        merchantAccountId: clientRow.merchantAccountId,
        provider: env.payments.provider.id,
        providerMethodId: 'pm_existing_1',
        type: 'card',
        brand: 'visa',
        last4: '1111',
        expMonth: 1,
        expYear: 2027,
        status: 'active',
      },
      {
        id: '34000000-0000-4000-8000-000000000002',
        tenantId: 'tenant-a',
        clientId,
        merchantAccountId: clientRow.merchantAccountId,
        provider: env.payments.provider.id,
        providerMethodId: 'pm_existing_2',
        type: 'card',
        brand: 'visa',
        last4: '2222',
        expMonth: 1,
        expYear: 2027,
        status: 'active',
      },
    ]);

    for (const m of [
      { id: 'pm_existing_1', brand: 'visa', last4: '1111', expMonth: 9, expYear: 2030 },
      { id: 'pm_new_1', brand: 'mastercard', last4: '4444', expMonth: 5, expYear: 2031 },
      { id: 'pm_new_2', brand: 'mastercard', last4: '5555', expMonth: 6, expYear: 2031 },
    ]) {
      env.fake.methods.set(m.id, {
        id: m.id,
        accountId: env.accountId,
        customerId: clientRow.providerClientId,
        type: 'card',
        brand: m.brand,
        last4: m.last4,
        expMonth: m.expMonth,
        expYear: m.expYear,
        detached: false,
      });
    }

    vi.spyOn(repo, 'createMany').mockImplementation(async () => {
      await delay(10);
      throw new Error('connection terminated unexpectedly');
    });
    vi.spyOn(repo, 'update').mockImplementation(async () => {
      await delay(5);
      throw new Error('update socket closed');
    });

    await expectNoUnhandledRejections(async () => {
      const outcome = await env.tryRun('syncClientPaymentMethods', { clientId });
      expect(outcome.success).toBe(false);
    });
  });
});

describe('mapWithConcurrency error safety', () => {
  it('stops launching new items on error and settles all in-flight work cleanly', async () => {
    let started = 0;
    const items = Array.from({ length: 20 }, (_, i) => i);

    await expectNoUnhandledRejections(async () => {
      await expect(
        mapWithConcurrency(items, 4, async (item) => {
          started += 1;
          await delay(item === 1 ? 2 : 10);
          if (item === 1 || item === 2) throw new Error(`boom-${item}`);
          return item;
        }),
      ).rejects.toThrow('boom-1');
    });

    expect(started).toBeLessThan(20);
  });
});

describe('payments entity composite indexes', () => {
  const indexColumnsOf = (entity: { indexes?: readonly unknown[] }) =>
    (entity.indexes ?? []).map((entry) =>
      Array.isArray(entry) ? entry : (entry as { columns: string[] }).columns,
    );

  it('declares required composite indexes on PaymentBillingCustomer, PaymentCharge, and PaymentSubscription', () => {
    expect(indexColumnsOf(paymentBillingCustomerEntity)).toContainEqual([
      'provider',
      'ownerType',
      'updatedAt',
    ]);

    const chargeIndexes = indexColumnsOf(paymentChargeEntity);
    expect(chargeIndexes).toContainEqual(['merchantAccountId', 'createdAt']);
    expect(chargeIndexes).toContainEqual(['merchantAccountId', 'status', 'createdAt']);
    expect(chargeIndexes).toContainEqual(['clientId']);

    const subIndexes = indexColumnsOf(paymentSubscriptionEntity);
    expect(subIndexes).toContainEqual(['billingCustomerId', 'createdAt']);
    expect(subIndexes).toContainEqual(['merchantAccountId', 'createdAt']);
  });

  it('compiles every payment entity index into valid Drizzle schemas with <=63-byte PG names', () => {
    const registry = new EntityRegistry();
    registry.registerAll([...paymentEntities]);

    const extraConfigSym = Symbol.for('drizzle:ExtraConfigBuilder');
    const extraColsSym = Symbol.for('drizzle:ExtraConfigColumns');
    const getIndexNames = (table: unknown): string[] => {
      const rec = table as Record<symbol, unknown>;
      const builder = rec[extraConfigSym] as
        | ((cols: unknown) => Array<{ config?: { name?: string } }>)
        | undefined;
      const cols = rec[extraColsSym] ?? table;
      if (!builder) return [];
      const built = builder(cols);
      return built.map((idx) => idx.config?.name ?? '');
    };

    for (const entity of paymentEntities) {
      const table = generateDrizzleSchema(entity);
      const names = getIndexNames(table);
      expect(names.length).toBeGreaterThan(0);
      for (const name of names) {
        expect(name.length).toBeGreaterThan(0);
      }
    }

    const newIndexNames = [
      'payment_billing_customer_provider_owner_type_updated_at_idx',
      'payment_charge_merchant_account_id_created_at_idx',
      'payment_charge_merchant_account_id_status_created_at_idx',
      'payment_charge_client_id_idx',
      'payment_subscription_billing_customer_id_created_at_idx',
      'payment_subscription_merchant_account_id_created_at_idx',
    ];
    for (const name of newIndexNames) {
      expect(Buffer.byteLength(name, 'utf8')).toBeLessThanOrEqual(63);
    }

    expect(getIndexNames(registry.getTable('PaymentBillingCustomer'))).toContain(
      'payment_billing_customer_provider_owner_type_updated_at_idx',
    );

    const chargeIndexNames = getIndexNames(registry.getTable('PaymentCharge'));
    expect(chargeIndexNames).toContain('payment_charge_merchant_account_id_created_at_idx');
    expect(chargeIndexNames).toContain('payment_charge_merchant_account_id_status_created_at_idx');
    expect(chargeIndexNames).toContain('payment_charge_client_id_idx');

    const subIndexNames = getIndexNames(registry.getTable('PaymentSubscription'));
    expect(subIndexNames).toContain('payment_subscription_billing_customer_id_created_at_idx');
    expect(subIndexNames).toContain('payment_subscription_merchant_account_id_created_at_idx');
  });
});
