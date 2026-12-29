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
import { BATCH_CONCURRENCY, mapWithConcurrency } from '../runtime/repos.js';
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

  it('paginates existing entitlements when the repository enforces core 100-row limit cap', async () => {
    const now = new Date('2026-10-01T12:00:00.000Z');
    const store = new Map<string, { id: string; feature: string }>();
    for (let i = 0; i < 250; i += 1) {
      const id = `70000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`;
      store.set(id, { id, feature: `old_${String(i).padStart(3, '0')}` });
    }
    const findManyCalls: Array<{ limit?: number; offset?: number; orderBy?: unknown }> = [];
    const emitted: Array<{ eventName: string; payload: unknown }> = [];

    const ctx = {
      auth: { userId: 'sys', tenantId: 't-1', roles: ['system'], scopes: [], provider: 'test' },
      data: {
        PaymentBillingCustomer: {
          findMany: async () => [
            {
              id: 'cust-cap',
              tenantId: 't-1',
              ownerType: 'tenant',
              ownerId: 't-1',
              provider: 'stripe',
              providerCustomerId: 'cus_cap',
            },
          ],
        },
        PaymentEntitlement: {
          // Mirrors @plumbus/core repository.ts: clamps limit to [1, 100].
          findMany: async (
            _query: unknown,
            options?: { limit?: number; offset?: number; orderBy?: unknown },
          ) => {
            findManyCalls.push({
              limit: options?.limit,
              offset: options?.offset,
              orderBy: options?.orderBy,
            });
            const rows = [...store.values()].sort((a, b) => a.feature.localeCompare(b.feature));
            const offset = Math.max(0, options?.offset ?? 0);
            const limit =
              options?.limit != null ? Math.max(1, Math.min(100, options.limit)) : rows.length;
            return rows.slice(offset, offset + limit);
          },
          create: async (row: { id: string; feature: string }) => {
            store.set(row.id, row);
            return row;
          },
          createMany: async (rows: Array<{ id: string; feature: string }>) => {
            for (const row of rows) store.set(row.id, row);
            return rows;
          },
          delete: async (id: string) => {
            store.delete(id);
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
    const keepFeatures = ['old_005', 'old_150', 'old_249'];
    const wantedFeatures = [...keepFeatures, 'new_alpha', 'new_beta'];

    const result = await applyStateChanges(ctx, runtime, now, [
      { kind: 'entitlements', customerId: 'cus_cap', features: wantedFeatures },
    ]);

    expect(result).toEqual({ applied: 1, skipped: 0, events: 1 });
    // 250 rows require 3 pages: offset 0 (100), offset 100 (100), offset 200 (50 < 100).
    expect(findManyCalls).toEqual([
      { limit: 100, offset: 0, orderBy: 'feature' },
      { limit: 100, offset: 100, orderBy: 'feature' },
      { limit: 100, offset: 200, orderBy: 'feature' },
    ]);
    expect([...store.values()].map((r) => r.feature).sort()).toEqual([...wantedFeatures].sort());
    expect(emitted).toHaveLength(1);
    expect((emitted[0]?.payload as any).removed).toHaveLength(247);
    expect((emitted[0]?.payload as any).added).toEqual(['new_alpha', 'new_beta']);
  });

  it('runs entitlement creates strictly before deletes and never starts deletes on create failure', async () => {
    const now = new Date('2026-10-01T12:00:00.000Z');
    const order: string[] = [];
    const deleteCalls: string[] = [];

    const makeCtx = (failCreate: boolean) =>
      ({
        auth: { userId: 'sys', tenantId: 't-1', roles: ['system'], scopes: [], provider: 'test' },
        data: {
          PaymentBillingCustomer: {
            findMany: async () => [
              {
                id: 'cust-seq',
                tenantId: 't-1',
                ownerType: 'tenant',
                ownerId: 't-1',
                provider: 'stripe',
                providerCustomerId: 'cus_seq',
              },
            ],
          },
          PaymentEntitlement: {
            findMany: async () => [
              { id: 'e-1', feature: 'old_a' },
              { id: 'e-2', feature: 'old_b' },
            ],
            create: async (row: unknown) => row,
            createMany: async (rows: unknown[]) => {
              order.push('create:start');
              await delay(10);
              if (failCreate) throw new Error('insert failed inside tx');
              order.push('create:end');
              return rows;
            },
            delete: async (id: string) => {
              order.push(`delete:${id}`);
              deleteCalls.push(id);
            },
          },
        },
        events: { emit: async () => {} },
        time: { now: () => now },
      }) as unknown as ExecutionContext;

    const runtime = { provider: { id: 'stripe' }, config: {}, usageBridgeCaches: new Set() } as any;

    await applyStateChanges(makeCtx(false), runtime, now, [
      { kind: 'entitlements', customerId: 'cus_seq', features: ['new_a', 'new_b'] },
    ]);
    expect(order[0]).toBe('create:start');
    expect(order[1]).toBe('create:end');
    expect(order.slice(2).sort()).toEqual(['delete:e-1', 'delete:e-2']);

    deleteCalls.length = 0;
    await expectNoUnhandledRejections(async () => {
      await expect(
        applyStateChanges(makeCtx(true), runtime, now, [
          { kind: 'entitlements', customerId: 'cus_seq', features: ['new_a', 'new_b'] },
        ]),
      ).rejects.toThrow('insert failed inside tx');
    });
    expect(deleteCalls).toEqual([]);
  });

  it('falls back cleanly when a minimal mock repo lacks createMany', async () => {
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

describe('applyStateChanges immediate per-event emission', () => {
  it('emits each event immediately via ctx.events.emit without buffering or calling emitMany', async () => {
    const now = new Date('2026-10-01T12:00:00.000Z');
    const emitCalls: Array<{ eventName: string; payload: unknown }> = [];
    const emitManySpy = vi.fn(async () => {});

    const ctx = {
      auth: { userId: 'sys', tenantId: 't-1', roles: ['system'], scopes: [], provider: 'test' },
      data: {},
      events: {
        emit: async (eventName: string, payload: unknown) => {
          emitCalls.push({ eventName, payload });
        },
        emitMany: emitManySpy,
      },
      time: { now: () => now },
    } as unknown as ExecutionContext;

    const runtime = {
      provider: { id: 'stripe' },
      config: { billing: { meters: { aiTokens: { eventName: 'ai_tokens' } } } },
      usageBridgeCaches: new Set(),
    } as any;

    const samples = Array.from({ length: 4 }, (_, i) => ({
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
        errorCount: 4,
        windowStart: now.toISOString(),
        windowEnd: now.toISOString(),
        samples,
      },
    ]);

    expect(result).toEqual({ applied: 1, skipped: 0, events: 4 });
    expect(emitManySpy).not.toHaveBeenCalled();
    expect(emitCalls.map((e) => (e.payload as any).aiCostRecordId)).toEqual([
      'cost-0',
      'cost-1',
      'cost-2',
      'cost-3',
    ]);
  });

  it('already emits payments.charge.paid for change #1 when change #2 fails without a transaction (transactionalOutbox: false)', async () => {
    const env = await onboardedSeller();
    const { charge } = await env.run<any>('createCharge', {
      amount: 5000,
      currency: 'usd',
      description: 'First charge',
    });
    const chargeRow = await (env.ctx.data as any).PaymentCharge.findById(charge.id);
    const now = new Date('2026-10-01T12:00:00.000Z');

    // Inject a failure when the second state change tries to query refunds.
    vi.spyOn((env.ctx.data as any).PaymentRefund, 'findMany').mockRejectedValueOnce(
      new Error('simulated DB failure on second state change'),
    );

    const runtime = {
      provider: env.payments.provider,
      config: env.payments.config,
      usageBridgeCaches: new Set(),
    } as any;

    // Running applyStateChanges directly mirrors transactionalOutbox: false (no outer DB tx).
    await expect(
      applyStateChanges(env.ctx, runtime, now, [
        {
          kind: 'charge',
          accountId: env.accountId,
          charge: {
            id: chargeRow.providerChargeId,
            paymentId: 'pi_paid_1',
            reference: chargeRow.id,
            status: 'paid',
            currency: 'usd',
            amountSubtotal: 5000,
            amountTotal: 5000,
            amountDiscount: 0,
            amountTax: 0,
            amountRefunded: 0,
            amountCapturable: 0,
            captureBefore: null,
            platformFeeAmount: 0,
            url: null,
            clientSecret: null,
            expiresAt: null,
            paidAt: now.toISOString(),
            customerId: null,
            clientEmail: null,
            failureCode: null,
            linkId: null,
            savedMethod: null,
            livemode: false,
          },
        },
        {
          kind: 'refund',
          accountId: env.accountId,
          chargeReference: chargeRow.id,
          refund: {
            id: 're_boom',
            paymentId: 'pi_paid_1',
            reference: null,
            amount: 1000,
            currency: 'usd',
            status: 'failed',
            reason: null,
            failureReason: 'expired_or_canceled_card',
          },
        },
      ]),
    ).rejects.toThrow('simulated DB failure on second state change');

    // Change #1 was already persisted AND its payments.charge.paid event was already emitted!
    const updatedCharge = await (env.ctx.data as any).PaymentCharge.findById(charge.id);
    expect(updatedCharge.status).toBe('paid');
    expect(env.emitted(PaymentEventName.ChargePaid)).toEqual([
      expect.objectContaining({ chargeId: charge.id, amountTotal: 5000 }),
    ]);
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

  it('returns priority-1 tenant when priority-1 succeeds and priority-2 rejects (no 500)', async () => {
    const ctx = {
      data: {
        PaymentBillingCustomer: {
          findMany: async () => {
            await delay(10);
            return [{ tenantId: 'tenant-billing' }];
          },
        },
        PaymentClient: {
          findMany: async () => {
            await delay(2);
            throw new Error('transient client table failure');
          },
        },
        PaymentCharge: { findMany: async () => [] },
        PaymentSubscription: { findMany: async () => [] },
      },
    } as unknown as ExecutionContext;

    await expectNoUnhandledRejections(async () => {
      const tenantId = await crossTenantLookups(ctx, 'stripe').findTenant({
        tenantId: null,
        customerId: 'cus_1',
        paymentId: 'pi_1',
        subscriptionId: 'sub_1',
      });
      expect(tenantId).toBe('tenant-billing');
    });
  });

  it('throws priority-1 error when priority-1 rejects and priority-2 succeeds', async () => {
    const ctx = {
      data: {
        PaymentBillingCustomer: {
          findMany: async () => {
            await delay(10);
            throw new Error('billing customer lookup failed');
          },
        },
        PaymentClient: {
          findMany: async () => {
            await delay(2);
            return [{ tenantId: 'tenant-client' }];
          },
        },
        PaymentCharge: { findMany: async () => [] },
        PaymentSubscription: { findMany: async () => [] },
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
      ).rejects.toThrow('billing customer lookup failed');
    });
  });

  it('surfaces dropped DB errors before any match during parallel findTenant without unhandled rejections', async () => {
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
    const env = await onboardedSeller(
      {},
      { time: { now: () => new Date('2026-10-02T00:00:00.000Z') } },
    );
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

  it('assigns strictly monotonic createdAt on batch-created methods so chargeSavedMethod deterministically picks the last one', async () => {
    const env = await onboardedSeller();
    const saved = await env.run<any>('saveClientPaymentMethod', {
      client: { reference: 'mono-client', email: 'mono@example.com' },
    });
    const clientId = saved.clientId as string;
    const clientRow = await (env.ctx.data as any).PaymentClient.findById(clientId);

    for (const m of [
      { id: 'pm_first', brand: 'visa', last4: '1111', expMonth: 1, expYear: 2029 },
      { id: 'pm_second', brand: 'mastercard', last4: '2222', expMonth: 2, expYear: 2030 },
      { id: 'pm_third', brand: 'amex', last4: '3333', expMonth: 3, expYear: 2031 },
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

    const repo = (env.ctx.data as any).PaymentMethod;
    const stored = await repo.findMany({ tenantId: 'tenant-a', clientId, status: 'active' });
    const byProvider = new Map(stored.map((r: any) => [r.providerMethodId, r]));
    const t1 = new Date((byProvider.get('pm_first') as any).createdAt).getTime();
    const t2 = new Date((byProvider.get('pm_second') as any).createdAt).getTime();
    const t3 = new Date((byProvider.get('pm_third') as any).createdAt).getTime();
    expect(t2).toBeGreaterThan(t1);
    expect(t3).toBeGreaterThan(t2);

    // Charging without paymentMethodId must deterministically select pm_third (most recently saved).
    const { charge } = await env.run<any>('chargeSavedMethod', {
      clientId,
      amount: 2500,
      currency: 'usd',
      description: 'Default saved method charge',
    });
    expect(charge.status).toBe('paid');
    const providerCall = [...env.fake.calls]
      .reverse()
      .find((c) => c.method === 'chargeSavedMethod');
    expect((providerCall?.input as any)?.methodId).toBe('pm_third');
  });

  it('never assigns future createdAt timestamps so a card synced 50 ms after a 100-card batch is charged first', async () => {
    let nowMs = 1000;
    const env = await onboardedSeller({}, { time: { now: () => new Date(nowMs) } });
    const saved = await env.run<any>('saveClientPaymentMethod', {
      client: { reference: 'future-ts-client', email: 'future-ts@example.com' },
    });
    const clientId = saved.clientId as string;
    const clientRow = await (env.ctx.data as any).PaymentClient.findById(clientId);

    const addMethod = (num: number) => {
      const id = `pm_card_${String(num).padStart(3, '0')}`;
      env.fake.methods.set(id, {
        id,
        accountId: env.accountId,
        customerId: clientRow.providerClientId,
        type: 'card',
        brand: 'visa',
        last4: String(1000 + num),
        expMonth: 12,
        expYear: 2030,
        detached: false,
      });
    };

    // Sync 100 cards at t = 1000ms.
    for (let i = 1; i <= 100; i += 1) {
      addMethod(i);
    }
    await env.run<any>('syncClientPaymentMethods', { clientId });

    const repo = (env.ctx.data as any).PaymentMethod;
    const afterFirstSync = await repo.findMany(
      { tenantId: 'tenant-a', clientId, status: 'active' },
      { limit: 200 },
    );
    expect(afterFirstSync).toHaveLength(100);
    const byId = new Map<string, any>(afterFirstSync.map((r: any) => [r.providerMethodId, r]));
    // All timestamps from batch 1 must be <= 1000ms (never in the future), ending at 1000ms.
    for (const row of afterFirstSync) {
      expect(new Date(row.createdAt).getTime()).toBeLessThanOrEqual(1000);
    }
    expect(new Date(byId.get('pm_card_001').createdAt).getTime()).toBe(901);
    expect(new Date(byId.get('pm_card_100').createdAt).getTime()).toBe(1000);

    // Advance clock 50 ms to t = 1050ms, add card 101, and sync again.
    nowMs = 1050;
    addMethod(101);
    await env.run<any>('syncClientPaymentMethods', { clientId });

    const afterSecondSync = await repo.findMany(
      { tenantId: 'tenant-a', clientId, status: 'active' },
      { limit: 200 },
    );
    const card101 = afterSecondSync.find((r: any) => r.providerMethodId === 'pm_card_101');
    expect(new Date(card101.createdAt).getTime()).toBe(1050);

    // Calling chargeSavedMethod without paymentMethodId must charge card 101, not card 100.
    const { charge } = await env.run<any>('chargeSavedMethod', {
      clientId,
      amount: 1500,
      currency: 'usd',
      description: 'Charge newest card after large batch',
    });
    expect(charge.status).toBe('paid');
    const providerCall = [...env.fake.calls]
      .reverse()
      .find((c) => c.method === 'chargeSavedMethod');
    expect((providerCall?.input as any)?.methodId).toBe('pm_card_101');
  });

  it('clamps multi-card second-batch timestamps above prior batch so removals never fall back to older batch (A@1000, B/C/D@1001)', async () => {
    let nowMs = 1000;
    const env = await onboardedSeller({}, { time: { now: () => new Date(nowMs) } });
    const saved = await env.run<any>('saveClientPaymentMethod', {
      client: { reference: 'overlap-client', email: 'overlap@example.com' },
    });
    const clientId = saved.clientId as string;
    const clientRow = await (env.ctx.data as any).PaymentClient.findById(clientId);
    const repo = (env.ctx.data as any).PaymentMethod;

    const addMethod = (id: string, last4: string) => {
      env.fake.methods.set(id, {
        id,
        accountId: env.accountId,
        customerId: clientRow.providerClientId,
        type: 'card',
        brand: 'visa',
        last4,
        expMonth: 12,
        expYear: 2030,
        detached: false,
      });
    };

    // Batch 1 at t = 1000ms: sync A.
    addMethod('pm_a', '1001');
    await env.run<any>('syncClientPaymentMethods', { clientId });

    // Batch 2 at t = 1001ms: sync B, C, D alongside A.
    nowMs = 1001;
    addMethod('pm_b', '2002');
    addMethod('pm_c', '3003');
    addMethod('pm_d', '4004');
    const synced2 = await env.run<any>('syncClientPaymentMethods', { clientId });

    const stored = await repo.findMany({ tenantId: 'tenant-a', clientId, status: 'active' });
    const byProvider = new Map<string, any>(stored.map((r: any) => [r.providerMethodId, r]));
    const tsA = new Date(byProvider.get('pm_a').createdAt).getTime();
    const tsB = new Date(byProvider.get('pm_b').createdAt).getTime();
    const tsC = new Date(byProvider.get('pm_c').createdAt).getTime();
    const tsD = new Date(byProvider.get('pm_d').createdAt).getTime();

    // Every card in batch 2 must be strictly > A (1000) and <= nowMs (1001).
    expect(tsA).toBe(1000);
    expect(tsB).toBe(1001);
    expect(tsC).toBe(1001);
    expect(tsD).toBe(1001);

    // Before any removals: sync, list, and chargeSavedMethod all agree deterministically
    // via (createdAt DESC, id DESC), and never select A.
    const listedBefore = await env.run<any>('listClientPaymentMethods', { clientId });
    expect(synced2.paymentMethods.map((m: any) => m.id)).toEqual(
      listedBefore.paymentMethods.map((m: any) => m.id),
    );
    expect(listedBefore.paymentMethods[3]?.last4).toBe('1001');
    expect(listedBefore.paymentMethods[0]?.last4).not.toBe('1001');

    const expectedTopProviderId = stored.find(
      (r: any) => r.id === listedBefore.paymentMethods[0].id,
    ).providerMethodId;
    await env.run<any>('chargeSavedMethod', {
      clientId,
      amount: 1000,
      currency: 'usd',
      description: 'Charge before removing C and D',
    });
    const callBeforeRemoval = [...env.fake.calls]
      .reverse()
      .find((c) => c.method === 'chargeSavedMethod');
    expect((callBeforeRemoval?.input as any)?.methodId).toBe(expectedTopProviderId);
    expect((callBeforeRemoval?.input as any)?.methodId).not.toBe('pm_a');

    // Remove C and D; B must strictly beat A.
    await env.run<any>('removeClientPaymentMethod', { paymentMethodId: byProvider.get('pm_c').id });
    await env.run<any>('removeClientPaymentMethod', { paymentMethodId: byProvider.get('pm_d').id });

    const listedAfter = await env.run<any>('listClientPaymentMethods', { clientId });
    expect(listedAfter.paymentMethods.map((m: any) => m.last4)).toEqual(['2002', '1001']);

    await env.run<any>('chargeSavedMethod', {
      clientId,
      amount: 1200,
      currency: 'usd',
      description: 'Charge after removing C and D',
    });
    const callAfterRemoval = [...env.fake.calls]
      .reverse()
      .find((c) => c.method === 'chargeSavedMethod');
    expect((callAfterRemoval?.input as any)?.methodId).toBe('pm_b');
  });

  it('keeps latest card strictly newest in a multi-card second batch with partial gap (A@1000, B/C/D@1002)', async () => {
    let nowMs = 1000;
    const env = await onboardedSeller({}, { time: { now: () => new Date(nowMs) } });
    const saved = await env.run<any>('saveClientPaymentMethod', {
      client: { reference: 'partial-gap-client', email: 'partial-gap@example.com' },
    });
    const clientId = saved.clientId as string;
    const clientRow = await (env.ctx.data as any).PaymentClient.findById(clientId);
    const repo = (env.ctx.data as any).PaymentMethod;

    const addMethod = (id: string, last4: string) => {
      env.fake.methods.set(id, {
        id,
        accountId: env.accountId,
        customerId: clientRow.providerClientId,
        type: 'card',
        brand: 'visa',
        last4,
        expMonth: 12,
        expYear: 2030,
        detached: false,
      });
    };

    addMethod('pm_a', '1001');
    await env.run<any>('syncClientPaymentMethods', { clientId });

    nowMs = 1002;
    addMethod('pm_b', '2002');
    addMethod('pm_c', '3003');
    addMethod('pm_d', '4004');
    await env.run<any>('syncClientPaymentMethods', { clientId });

    const stored = await repo.findMany({ tenantId: 'tenant-a', clientId, status: 'active' });
    const byProvider = new Map<string, any>(stored.map((r: any) => [r.providerMethodId, r]));
    expect(new Date(byProvider.get('pm_a').createdAt).getTime()).toBe(1000);
    expect(new Date(byProvider.get('pm_b').createdAt).getTime()).toBe(1001);
    expect(new Date(byProvider.get('pm_c').createdAt).getTime()).toBe(1001);
    expect(new Date(byProvider.get('pm_d').createdAt).getTime()).toBe(1002);

    // Without removals, D (1002) is strictly newest and selected by chargeSavedMethod.
    await env.run<any>('chargeSavedMethod', {
      clientId,
      amount: 1000,
      currency: 'usd',
      description: 'Charge D without removals',
    });
    const firstCall = [...env.fake.calls].reverse().find((c) => c.method === 'chargeSavedMethod');
    expect((firstCall?.input as any)?.methodId).toBe('pm_d');

    // After removing C and D, B (1001) still strictly beats A (1000).
    await env.run<any>('removeClientPaymentMethod', { paymentMethodId: byProvider.get('pm_c').id });
    await env.run<any>('removeClientPaymentMethod', { paymentMethodId: byProvider.get('pm_d').id });
    await env.run<any>('chargeSavedMethod', {
      clientId,
      amount: 1100,
      currency: 'usd',
      description: 'Charge B after removing C and D',
    });
    const secondCall = [...env.fake.calls].reverse().find((c) => c.method === 'chargeSavedMethod');
    expect((secondCall?.input as any)?.methodId).toBe('pm_b');
  });

  it('assigns 998/999/1000 on a multi-card first sync at 1000ms and selects the latest card', async () => {
    const env = await onboardedSeller({}, { time: { now: () => new Date(1000) } });
    const saved = await env.run<any>('saveClientPaymentMethod', {
      client: { reference: 'first-sync-client', email: 'first-sync@example.com' },
    });
    const clientId = saved.clientId as string;
    const clientRow = await (env.ctx.data as any).PaymentClient.findById(clientId);
    const repo = (env.ctx.data as any).PaymentMethod;

    for (const [id, last4] of [
      ['pm_1', '1111'],
      ['pm_2', '2222'],
      ['pm_3', '3333'],
    ] as const) {
      env.fake.methods.set(id, {
        id,
        accountId: env.accountId,
        customerId: clientRow.providerClientId,
        type: 'card',
        brand: 'visa',
        last4,
        expMonth: 12,
        expYear: 2030,
        detached: false,
      });
    }

    const synced = await env.run<any>('syncClientPaymentMethods', { clientId });
    expect(synced.paymentMethods.map((m: any) => m.last4)).toEqual(['3333', '2222', '1111']);

    const stored = await repo.findMany({ tenantId: 'tenant-a', clientId, status: 'active' });
    const byProvider = new Map<string, any>(stored.map((r: any) => [r.providerMethodId, r]));
    expect(new Date(byProvider.get('pm_1').createdAt).getTime()).toBe(998);
    expect(new Date(byProvider.get('pm_2').createdAt).getTime()).toBe(999);
    expect(new Date(byProvider.get('pm_3').createdAt).getTime()).toBe(1000);

    await env.run<any>('chargeSavedMethod', {
      clientId,
      amount: 900,
      currency: 'usd',
      description: 'Charge latest from first sync',
    });
    const call = [...env.fake.calls].reverse().find((c) => c.method === 'chargeSavedMethod');
    expect((call?.input as any)?.methodId).toBe('pm_3');
  });

  it('never backdates below existing rows on same-millisecond back-to-back syncs and tie-breaks deterministically', async () => {
    const env = await onboardedSeller({}, { time: { now: () => new Date(1000) } });
    const saved = await env.run<any>('saveClientPaymentMethod', {
      client: { reference: 'same-ms-client', email: 'same-ms@example.com' },
    });
    const clientId = saved.clientId as string;
    const clientRow = await (env.ctx.data as any).PaymentClient.findById(clientId);
    const repo = (env.ctx.data as any).PaymentMethod;

    const addMethod = (id: string, last4: string) => {
      env.fake.methods.set(id, {
        id,
        accountId: env.accountId,
        customerId: clientRow.providerClientId,
        type: 'card',
        brand: 'visa',
        last4,
        expMonth: 12,
        expYear: 2030,
        detached: false,
      });
    };

    // Sync 1 at t = 1000ms.
    addMethod('pm_same_a', '1001');
    await env.run<any>('syncClientPaymentMethods', { clientId });

    // Sync 2 at the exact same millisecond t = 1000ms with 3 additional cards.
    addMethod('pm_same_b', '2002');
    addMethod('pm_same_c', '3003');
    addMethod('pm_same_d', '4004');
    const synced2 = await env.run<any>('syncClientPaymentMethods', { clientId });

    const stored = await repo.findMany({ tenantId: 'tenant-a', clientId, status: 'active' });
    expect(stored).toHaveLength(4);
    for (const row of stored) {
      expect(new Date(row.createdAt).getTime()).toBe(1000);
    }

    // syncClientPaymentMethods, listClientPaymentMethods, and chargeSavedMethod
    // must all agree on the exact same deterministic (createdAt DESC, id DESC) order.
    const listed = await env.run<any>('listClientPaymentMethods', { clientId });
    const expectedIds = [...stored]
      .sort((a: any, b: any) => (b.id > a.id ? 1 : b.id < a.id ? -1 : 0))
      .map((r: any) => r.id);
    expect(synced2.paymentMethods.map((m: any) => m.id)).toEqual(expectedIds);
    expect(listed.paymentMethods.map((m: any) => m.id)).toEqual(expectedIds);

    await env.run<any>('chargeSavedMethod', {
      clientId,
      amount: 1000,
      currency: 'usd',
      description: 'Charge on same-ms tie',
    });
    const call = [...env.fake.calls].reverse().find((c) => c.method === 'chargeSavedMethod');
    const expectedTopProviderId = stored.find((r: any) => r.id === expectedIds[0]).providerMethodId;
    expect((call?.input as any)?.methodId).toBe(expectedTopProviderId);
  });

  it('falls back to ordered DB read on sub-millisecond timestamp ties so sync matches list and charge, while skipping the extra read when no tie exists', async () => {
    const env = await onboardedSeller(
      {},
      { time: { now: () => new Date('2026-10-01T12:00:05.000Z') } },
    );
    const saved = await env.run<any>('saveClientPaymentMethod', {
      client: { reference: 'subms-client', email: 'subms@example.com' },
    });
    const clientId = saved.clientId as string;
    const clientRow = await (env.ctx.data as any).PaymentClient.findById(clientId);
    const repo = (env.ctx.data as any).PaymentMethod;

    // Simulate two webhook-created rows whose PostgreSQL timestamps retain
    // microsecond precision (.123100 vs .123900) but collapse to the same
    // millisecond (.123) when Drizzle hydrates JavaScript Dates. The older row
    // intentionally has the lexicographically larger UUID so in-memory sorting
    // by (createdAtMs DESC, id DESC) would pick the wrong card.
    const olderId = '35000000-0000-4000-8000-000000000009';
    const newerId = '35000000-0000-4000-8000-000000000001';
    const truncatedMsDate = new Date('2026-10-01T12:00:00.123Z');
    const baseMicros = BigInt(truncatedMsDate.getTime()) * 1000n;
    const dbMicrosById = new Map<string, bigint>([
      [olderId, baseMicros + 100n], // .123100 (older, larger UUID)
      [newerId, baseMicros + 900n], // .123900 (newer, smaller UUID)
    ]);

    await repo.createMany([
      {
        id: olderId,
        tenantId: 'tenant-a',
        clientId,
        merchantAccountId: clientRow.merchantAccountId,
        provider: env.payments.provider.id,
        providerMethodId: 'pm_subms_older',
        type: 'card',
        brand: 'visa',
        last4: '1111',
        expMonth: 12,
        expYear: 2029,
        status: 'active',
        createdAt: truncatedMsDate,
      },
      {
        id: newerId,
        tenantId: 'tenant-a',
        clientId,
        merchantAccountId: clientRow.merchantAccountId,
        provider: env.payments.provider.id,
        providerMethodId: 'pm_subms_newer',
        type: 'card',
        brand: 'mastercard',
        last4: '9999',
        expMonth: 12,
        expYear: 2030,
        status: 'active',
        createdAt: truncatedMsDate,
      },
    ]);
    // Ensure both hydrated JS Dates match the exact collapsed .123 millisecond.
    const seededOlder = await repo.findById(olderId);
    const seededNewer = await repo.findById(newerId);
    seededOlder.createdAt = new Date(truncatedMsDate.getTime());
    seededNewer.createdAt = new Date(truncatedMsDate.getTime());

    for (const [id, brand, last4, expYear] of [
      ['pm_subms_older', 'visa', '1111', 2029],
      ['pm_subms_newer', 'mastercard', '9999', 2030],
    ] as const) {
      env.fake.methods.set(id, {
        id,
        accountId: env.accountId,
        customerId: clientRow.providerClientId,
        type: 'card',
        brand,
        last4,
        expMonth: 12,
        expYear,
        detached: false,
      });
    }

    // Wrap findMany to mirror PostgreSQL's microsecond ORDER BY created_at DESC, id DESC
    // while still returning millisecond-truncated JS Date objects on hydrated rows.
    const origFindMany = repo.findMany.bind(repo);
    const findManySpy = vi
      .spyOn(repo, 'findMany')
      .mockImplementation(async (query?: any, options?: any) => {
        const rows = await origFindMany(query, { ...options, limit: undefined });
        if (options?.orderBy) {
          rows.sort((a: any, b: any) => {
            const aUs = dbMicrosById.get(a.id) ?? BigInt(new Date(a.createdAt).getTime()) * 1000n;
            const bUs = dbMicrosById.get(b.id) ?? BigInt(new Date(b.createdAt).getTime()) * 1000n;
            if (bUs !== aUs) return bUs > aUs ? 1 : -1;
            if (b.id > a.id) return 1;
            if (b.id < a.id) return -1;
            return 0;
          });
        }
        return options?.limit != null ? rows.slice(0, options.limit) : rows;
      });

    // 1. With a millisecond tie (.123100 vs .123900), sync must fall back to the
    //    ordered DB read and return the exact SQL order matching list & charge.
    const synced = await env.run<any>('syncClientPaymentMethods', { clientId });
    expect(findManySpy).toHaveBeenCalledTimes(2);
    expect(findManySpy).toHaveBeenNthCalledWith(
      2,
      { tenantId: 'tenant-a', clientId, status: 'active' },
      {
        orderBy: [
          { column: 'createdAt', dir: 'desc' },
          { column: 'id', dir: 'desc' },
        ],
        limit: 50,
      },
    );
    expect(synced.paymentMethods.map((m: any) => m.id)).toEqual([newerId, olderId]);
    expect(synced.paymentMethods.map((m: any) => m.last4)).toEqual(['9999', '1111']);

    const listed = await env.run<any>('listClientPaymentMethods', { clientId });
    expect(listed.paymentMethods.map((m: any) => m.id)).toEqual([newerId, olderId]);

    await env.run<any>('chargeSavedMethod', {
      clientId,
      amount: 2000,
      currency: 'usd',
      description: 'Charge newest card by sub-millisecond DB timestamp',
    });
    const chargeCall = [...env.fake.calls].reverse().find((c) => c.method === 'chargeSavedMethod');
    expect((chargeCall?.input as any)?.methodId).toBe('pm_subms_newer');

    // 2. Remove the older card from the provider so the remaining active rows have
    //    distinct millisecond timestamps: sync must NOT execute a second findMany.
    env.fake.methods.delete('pm_subms_older');
    env.fake.methods.set('pm_distinct_later', {
      id: 'pm_distinct_later',
      accountId: env.accountId,
      customerId: clientRow.providerClientId,
      type: 'card',
      brand: 'amex',
      last4: '5555',
      expMonth: 6,
      expYear: 2031,
      detached: false,
    });
    findManySpy.mockClear();

    const syncedNoTie = await env.run<any>('syncClientPaymentMethods', { clientId });
    expect(findManySpy).toHaveBeenCalledTimes(1);
    expect(syncedNoTie.paymentMethods.map((m: any) => m.last4)).toEqual(['5555', '9999']);
  });

  it('executes creates -> updates -> removals sequentially and never removes existing rows when createMany fails', async () => {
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

    vi.spyOn(repo, 'createMany').mockImplementationOnce(async () => {
      await delay(10);
      throw new Error('connection terminated unexpectedly');
    });
    const updateSpy = vi.spyOn(repo, 'update');

    await expectNoUnhandledRejections(async () => {
      const outcome = await env.tryRun('syncClientPaymentMethods', { clientId });
      expect(outcome.success).toBe(false);
    });

    // Neither updates nor destructive removals ran after createMany failed!
    expect(updateSpy).not.toHaveBeenCalled();
    const row1 = await repo.findById('34000000-0000-4000-8000-000000000001');
    const row2 = await repo.findById('34000000-0000-4000-8000-000000000002');
    expect(row1.status).toBe('active');
    expect(row1.expYear).toBe(2027);
    expect(row2.status).toBe('active');
  });
});

describe('mapWithConcurrency error safety and pool bound', () => {
  it('caps BATCH_CONCURRENCY at 8 to avoid monopolizing Postgres connection pools', () => {
    expect(BATCH_CONCURRENCY).toBe(8);
  });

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
    expect(chargeIndexes).not.toContainEqual(['merchantAccountId', 'status']);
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
