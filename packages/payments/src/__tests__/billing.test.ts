// The platform billing its own customers for plans: catalog, subscribe, plan
// changes, seats, usage meters, one-off purchases, entitlements, the portal,
// and the AI usage bridge.

import type { AICostRecord } from '@plumbus/core';
import { ErrorCode, executeCapability, PlumbusError } from '@plumbus/core';
import type { MockEventService } from '@plumbus/core/testing';
import { describe, expect, it, vi } from 'vitest';
import { PaymentEventName } from '../events/index.js';
import { aiCostRecordIdOf } from '../runtime/apply-state.js';
import { createPayments } from '../runtime/create-payments.js';
import { liveUsageBridgeCaches, notifyUsageBridgeCaches } from '../runtime/runtime.js';
import {
  createFakePaymentProvider,
  createPaymentsTestContext,
  deliverTestWebhook,
  withAuth,
} from '../testing/index.js';
import type { BillingConfig, PaymentsConfig } from '../types/config.js';
import { onboardedSeller, urls } from './helpers.js';

const plans: BillingConfig = {
  customer: 'tenant',
  plans: {
    starter: {
      name: 'Starter',
      features: ['projects'],
      prices: { monthly: { amount: 900, currency: 'usd', interval: 'month' } },
    },
    team: {
      name: 'Team',
      features: ['projects', 'ai'],
      prices: {
        monthly: { amount: 1500, currency: 'usd', interval: 'month', perSeat: true },
        yearly: { amount: 15_000, currency: 'usd', interval: 'year', perSeat: true },
      },
      meters: ['aiTokens'],
    },
  },
  meters: {
    aiTokens: { name: 'AI tokens', eventName: 'ai_tokens', unitAmount: '0.002', currency: 'usd' },
  },
  features: { ai: { name: 'AI assistant' } },
};

function billingEnv(overrides: Partial<PaymentsConfig> = {}) {
  const fake = createFakePaymentProvider();
  const payments = createPayments({
    provider: fake,
    billing: plans,
    access: { billing: { roles: ['admin'] } },
    urls,
    appId: 'myapp',
    ...overrides,
  });
  const ctx = createPaymentsTestContext(payments, {
    auth: { userId: 'admin-1', tenantId: 'tenant-a', roles: ['admin'] },
  });
  const run = async <T = any>(name: string, input: unknown, context = ctx): Promise<T> => {
    const capability = (payments.capabilities as Record<string, any>)[name];
    const result = await executeCapability(capability, context, input);
    if (!result.success) throw result.error;
    return result.data as T;
  };
  const tryRun = (name: string, input: unknown, context = ctx) =>
    executeCapability((payments.capabilities as Record<string, any>)[name], context, input);
  const events = ctx.events as MockEventService;
  const emitted = (name: string) =>
    events.emitted.filter((e) => e.eventName === name).map((e) => e.payload as any);
  const deliver = (type: Parameters<typeof fake.event>[0], id: string) =>
    deliverTestWebhook(payments, ctx, fake.event(type, id));
  const data = ctx.data as any;
  return { fake, payments, ctx, run, tryRun, events, emitted, deliver, data };
}

/** With the opt-in entitlement cache on. */
const cachedBillingEnv = () => billingEnv({ billing: { ...plans, entitlementCacheMs: 5_000 } });

/** Sync the catalog and subscribe the tenant to a plan through checkout. */
async function subscribed(env: ReturnType<typeof billingEnv>, plan = 'starter', quantity?: number) {
  await env.payments.syncCatalog();
  const { subscription } = await env.run<any>('subscribeToPlan', {
    plan,
    price: 'monthly',
    ...(quantity ? { quantity } : {}),
  });
  const checkout = [...env.fake.subscriptionCheckouts.values()].at(-1);
  if (!checkout) throw new Error('no checkout');
  const sub = env.fake.completeSubscriptionCheckout(checkout.id);
  await env.deliver('subscription_checkout', checkout.id);
  await env.deliver('entitlements', sub.customerId);
  return { subscription, sub, checkout };
}

describe('billing config', () => {
  it('runs without sellers: only billing and internal capabilities', () => {
    const env = billingEnv();
    expect(Object.keys(env.payments.capabilities).sort()).toEqual([
      'applyProviderState',
      'cancelPlanSubscription',
      'changePlan',
      'getEntitlements',
      'getPlanSubscription',
      'listPlans',
      'openBillingPortal',
      'processProviderEvent',
      'recordProviderEvent',
      'resumePlanSubscription',
      'subscribeToPlan',
    ]);
  });

  it('asks who may change a tenant plan, and for the billing urls', () => {
    const fake = createFakePaymentProvider();
    expect(() => createPayments({ provider: fake, billing: plans, access: {}, urls })).toThrow(
      'access.billing is required',
    );
    const { billingSuccess: _s, ...noSuccess } = urls;
    expect(() =>
      createPayments({
        provider: fake,
        billing: plans,
        access: { billing: { roles: ['admin'] } },
        urls: noSuccess,
      }),
    ).toThrow('urls.billingSuccess is required');
  });

  it('refuses a plan billing a meter that does not exist', () => {
    const fake = createFakePaymentProvider();
    expect(() =>
      createPayments({
        provider: fake,
        billing: {
          ...plans,
          plans: {
            x: {
              name: 'X',
              prices: { m: { amount: 1, currency: 'usd', interval: 'month' } },
              meters: ['nope'],
            },
          },
        },
        access: { billing: { roles: ['admin'] } },
        urls,
      }),
    ).toThrow('which billing.meters does not define');
  });

  it('refuses a config with neither sellers nor billing', () => {
    expect(() =>
      createPayments({ provider: createFakePaymentProvider(), access: {}, urls }),
    ).toThrow('Configure seller');
  });
});

describe('catalog', () => {
  it('derives lookup keys from config and syncs them idempotently', async () => {
    const env = billingEnv();
    expect(
      env.payments.catalog?.plans.map((p) => p.prices.map((price) => price.lookupKey)),
    ).toEqual([
      ['plumbus:myapp:starter:monthly'],
      ['plumbus:myapp:team:monthly', 'plumbus:myapp:team:yearly'],
    ]);
    expect(env.payments.catalog?.meters[0]).toMatchObject({
      lookupKey: 'plumbus:myapp:meter:aiTokens',
      unitAmountDecimal: '0.002',
    });
    expect(env.payments.catalog?.features).toEqual([
      { key: 'ai', name: 'AI assistant' },
      { key: 'projects', name: 'projects' },
    ]);
    expect((await env.payments.checkCatalog()).changes).toHaveLength(4);
    const first = await env.payments.syncCatalog();
    expect(first.changes).toHaveLength(4);
    const second = await env.payments.syncCatalog();
    expect(second.changes).toEqual([]);
    expect(await env.payments.checkCatalog()).toEqual({ prices: first.prices, changes: [] });
  });

  it('refuses a catalog sync or check without billing', async () => {
    const env = await onboardedSeller();
    await expect(env.payments.syncCatalog()).rejects.toThrow('Configure billing to sync a catalog');
    await expect(env.payments.checkCatalog()).rejects.toThrow(
      'Configure billing to check a catalog',
    );
  });

  it('lists plans for a pricing page', async () => {
    const env = billingEnv();
    const { plans: listed } = await env.run<any>('listPlans', {});
    expect(listed.map((p: any) => p.key)).toEqual(['starter', 'team']);
    expect(listed[1]).toMatchObject({
      features: [
        { key: 'projects', name: 'projects' },
        { key: 'ai', name: 'AI assistant' },
      ],
      prices: [
        expect.objectContaining({ key: 'monthly', perSeat: true }),
        expect.objectContaining({ key: 'yearly', interval: 'year' }),
      ],
    });
  });
});

describe('plan subscriptions', () => {
  it('subscribes the tenant through checkout and grants the plan features', async () => {
    const env = billingEnv();
    await env.payments.syncCatalog();
    const { subscription } = await env.run<any>('subscribeToPlan', {
      plan: 'team',
      price: 'monthly',
      quantity: 3,
      email: 'owner@acme.test',
    });
    expect(subscription).toMatchObject({ status: 'incomplete', plan: 'team', quantity: 3 });
    const input = [...env.fake.calls]
      .reverse()
      .find((c) => c.method === 'createSubscriptionCheckout')?.input as any;
    expect(input).toMatchObject({
      flow: 'platform',
      sellerAccountId: null,
      successUrl: 'https://app.test/billing/welcome',
      items: [
        { lookupKey: 'plumbus:myapp:team:monthly', quantity: 3 },
        { lookupKey: 'plumbus:myapp:meter:aiTokens' },
      ],
    });
    const customer = (await env.data.PaymentBillingCustomer.findMany({}))[0];
    expect(customer).toMatchObject({
      ownerType: 'tenant',
      ownerId: 'tenant-a',
      email: 'owner@acme.test',
    });

    const checkout = [...env.fake.subscriptionCheckouts.values()][0];
    if (!checkout) throw new Error('no checkout');
    const sub = env.fake.completeSubscriptionCheckout(checkout.id);
    await env.deliver('subscription_checkout', checkout.id);
    await env.deliver('entitlements', sub.customerId);

    const current = await env.run<any>('getPlanSubscription', {});
    expect(current.subscription).toMatchObject({
      status: 'active',
      plan: 'team',
      planPrice: 'monthly',
      quantity: 3,
    });
    expect(current.features).toEqual(['ai', 'projects']);
    expect(await env.payments.billing.hasFeature(env.ctx, 'ai')).toBe(true);
    expect(env.emitted(PaymentEventName.SubscriptionStarted)).toEqual([
      expect.objectContaining({
        payee: 'platform',
        billingOwnerType: 'tenant',
        billingOwnerId: 'tenant-a',
        plan: 'team',
      }),
    ]);
    expect(env.emitted(PaymentEventName.EntitlementsUpdated)).toEqual([
      expect.objectContaining({ added: ['ai', 'projects'], removed: [] }),
    ]);
  });

  it('refuses a second subscription, unknown plans, and seats on flat plans', async () => {
    const env = billingEnv();
    await subscribed(env);
    const again = await env.tryRun('subscribeToPlan', { plan: 'team', price: 'monthly' });
    expect(again.success ? null : again.error.metadata?.reason).toBe('payments_already_subscribed');
    const unknown = await env.tryRun('subscribeToPlan', { plan: 'gold', price: 'monthly' });
    expect(unknown.success).toBe(false);
    const seats = await env.tryRun('changePlan', {
      plan: 'starter',
      price: 'monthly',
      quantity: 2,
    });
    expect(seats.success ? null : seats.error.metadata?.reason).toBe('payments_plan_not_per_seat');
  });

  it('changes plan: swaps the plan item, adds the new plan meters, updates features', async () => {
    const env = billingEnv();
    const { sub } = await subscribed(env);
    const { subscription } = await env.run<any>('changePlan', {
      plan: 'team',
      price: 'monthly',
      quantity: 2,
    });
    expect(subscription).toMatchObject({ plan: 'team', planPrice: 'monthly', quantity: 2 });
    const items = env.fake.subscriptions.get(sub.id)?.items ?? [];
    expect(items.map((item) => item.lookupKey).sort()).toEqual([
      'plumbus:myapp:meter:aiTokens',
      'plumbus:myapp:team:monthly',
    ]);
    await env.deliver('entitlements', sub.customerId);
    expect(await env.payments.billing.features(env.ctx)).toEqual(['ai', 'projects']);
    expect(env.emitted(PaymentEventName.SubscriptionUpdated)).toEqual([
      expect.objectContaining({ plan: 'team', quantity: 2 }),
    ]);

    // And back: the meter goes with the team plan.
    await env.run('changePlan', { plan: 'starter', price: 'monthly' });
    const after = env.fake.subscriptions.get(sub.id)?.items ?? [];
    expect(after.map((item) => item.lookupKey)).toEqual(['plumbus:myapp:starter:monthly']);
  });

  it('sets seats server-side on per-seat plans', async () => {
    const env = billingEnv();
    await subscribed(env, 'team', 2);
    const row = await env.payments.billing.setSeats(env.ctx, { quantity: 5 });
    expect(row.quantity).toBe(5);
    const flat = billingEnv();
    await subscribed(flat, 'starter');
    await expect(flat.payments.billing.setSeats(flat.ctx, { quantity: 2 })).rejects.toMatchObject({
      metadata: { reason: 'payments_plan_not_per_seat' },
    });
  });

  it('cancels at the end of the period, resumes, and clears features when it ends', async () => {
    const env = billingEnv();
    const { sub } = await subscribed(env);
    const later = await env.run<any>('cancelPlanSubscription', {});
    expect(later.subscription.cancelAtPeriodEnd).toBe(true);
    const resumed = await env.run<any>('resumePlanSubscription', {});
    expect(resumed.subscription.cancelAtPeriodEnd).toBe(false);
    const ended = await env.run<any>('cancelPlanSubscription', { atPeriodEnd: false });
    expect(ended.subscription.status).toBe('canceled');
    await env.deliver('entitlements', sub.customerId);
    expect(await env.payments.billing.hasFeature(env.ctx, 'projects')).toBe(false);
    expect(env.emitted(PaymentEventName.SubscriptionEnded)).toHaveLength(1);
  });

  it('opens the billing portal once a customer exists', async () => {
    const env = billingEnv();
    const none = await env.tryRun('openBillingPortal', {});
    expect(none.success ? null : none.error.metadata?.reason).toBe('payments_no_billing_customer');
    await subscribed(env);
    const { url } = await env.run<any>('openBillingPortal', {});
    expect(url).toMatch(/^https:\/\/portal\.fake\.test\//);
  });

  it('keeps members without the billing role out of plan changes but lets them read features', async () => {
    const env = billingEnv();
    await subscribed(env);
    const member = withAuth(env.ctx, {
      userId: 'member-1',
      tenantId: 'tenant-a',
      roles: ['member'],
      scopes: [],
      provider: 'test',
    });
    expect((await env.tryRun('cancelPlanSubscription', {}, member)).success).toBe(false);
    expect((await env.run<any>('getEntitlements', {}, member)).features).toEqual(['projects']);
  });
});

describe('usage and purchases', () => {
  it('records usage on a meter once per identifier', async () => {
    const env = billingEnv();
    await subscribed(env, 'team', 1);
    await env.payments.billing.recordUsage(env.ctx, {
      meter: 'aiTokens',
      value: 1200,
      identifier: 'call-1',
    });
    await env.payments.billing.recordUsage(env.ctx, {
      meter: 'aiTokens',
      value: 1200,
      identifier: 'call-1',
    });
    expect(env.fake.usage).toEqual([
      expect.objectContaining({ eventName: 'ai_tokens', value: 1200, identifier: 'call-1' }),
    ]);
    await expect(
      env.payments.billing.recordUsage(env.ctx, { meter: 'nope', value: 1 }),
    ).rejects.toMatchObject({ metadata: { reason: 'payments_unknown_meter' } });
  });

  it('refuses usage for a customer that never subscribed', async () => {
    const env = billingEnv();
    await expect(
      env.payments.billing.recordUsage(env.ctx, { meter: 'aiTokens', value: 5 }),
    ).rejects.toMatchObject({ metadata: { reason: 'payments_no_billing_customer' } });
  });

  it('meters AI calls through the onAICostRecorded bridge', async () => {
    const env = billingEnv();
    await subscribed(env, 'team', 1);
    const customer = (await env.data.PaymentBillingCustomer.findMany({}))[0];
    const hook = env.payments.billing.aiUsageBridge({ meter: 'aiTokens', value: 'tokens' });
    const queries: unknown[] = [];
    const db = {
      async execute(query: unknown) {
        queries.push(query);
        return [{ provider_customer_id: customer.providerCustomerId }];
      },
    };
    const record = {
      id: 'ai-1',
      timestamp: new Date(),
      model: 'm',
      provider: 'p',
      operation: 'generate',
      usage: { inputTokens: 700, outputTokens: 300, totalTokens: 1000 },
      cost: 0.01,
      latencyMs: 5,
      tenantId: 'tenant-a',
      status: 'success',
    } as AICostRecord;
    await hook(record, undefined, db);
    expect(queries).toHaveLength(1);
    expect(env.fake.usage).toEqual([
      expect.objectContaining({
        value: 1000,
        identifier: 'plumbus-ai:ai-1',
        eventName: 'ai_tokens',
      }),
    ]);
    // No tenant: nothing to bill.
    await hook({ ...record, id: 'ai-2', tenantId: undefined }, undefined, db);
    expect(env.fake.usage).toHaveLength(1);
  });

  it('caches providerCustomerId in aiUsageBridge with bounded LRU eviction', async () => {
    const env = billingEnv();
    const hook = env.payments.billing.aiUsageBridge({
      meter: 'aiTokens',
      value: 'tokens',
      customerCacheMaxEntries: 2,
      customerCacheTtlMs: 60_000,
    });
    let dbQueries = 0;
    const db = {
      async execute() {
        dbQueries++;
        return [{ provider_customer_id: `cus_${dbQueries}` }];
      },
    };
    const makeRecord = (id: string, tenantId: string) =>
      ({
        id,
        timestamp: new Date(),
        model: 'm',
        provider: 'p',
        operation: 'generate',
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        cost: 0.001,
        latencyMs: 5,
        tenantId,
        status: 'success',
      }) as AICostRecord;

    await hook(makeRecord('ai-1', 't-1'), undefined, db);
    await hook(makeRecord('ai-2', 't-1'), undefined, db);
    await hook(makeRecord('ai-3', 't-1'), undefined, db);
    expect(dbQueries).toBe(1);

    await hook(makeRecord('ai-4', 't-2'), undefined, db);
    await hook(makeRecord('ai-5', 't-3'), undefined, db);
    expect(dbQueries).toBe(3);

    // t-1 was evicted by LRU (max=2), so it queries DB again; t-3 stays cached.
    await hook(makeRecord('ai-6', 't-3'), undefined, db);
    expect(dbQueries).toBe(3);
    await hook(makeRecord('ai-7', 't-1'), undefined, db);
    expect(dbQueries).toBe(4);
  });

  describe('aiUsageBridge after a provider customer is replaced', () => {
    const aiRecord = (id: string) =>
      ({
        id,
        timestamp: new Date(),
        model: 'm',
        provider: 'p',
        operation: 'generate',
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        cost: 0.001,
        latencyMs: 5,
        tenantId: 'tenant-a',
        status: 'success',
      }) as AICostRecord;

    /** The bridge's db: reads the billing customer row as stored now. */
    function rowDb(env: ReturnType<typeof billingEnv>) {
      const db = {
        queries: 0,
        async execute() {
          db.queries++;
          const rows = await env.data.PaymentBillingCustomer.findMany({});
          return rows.map((row: any) => ({
            tenant_id: row.tenantId,
            owner_id: row.ownerId,
            livemode: row.livemode,
            provider_customer_id: row.providerCustomerId,
          }));
        },
      };
      return db;
    }

    /** Like Stripe: metering a customer the provider does not have fails with the contract reason. */
    function strictMetering(env: ReturnType<typeof billingEnv>) {
      const original = env.fake.recordUsage?.bind(env.fake);
      if (!original) throw new Error('fake provider does not meter usage');
      return vi.spyOn(env.fake, 'recordUsage').mockImplementation(async (input) => {
        if (!env.fake.customers.has(input.customerId)) {
          throw new PlumbusError(ErrorCode.Validation, `No such customer ${input.customerId}`, {
            reason: 'payments_provider_customer_missing',
          });
        }
        return original(input);
      });
    }

    const lose = async (env: ReturnType<typeof billingEnv>) => {
      const [saved] = await env.data.PaymentBillingCustomer.findMany({});
      env.fake.customers.delete(saved.providerCustomerId);
      return saved.providerCustomerId as string;
    };

    const purchase = (env: ReturnType<typeof billingEnv>, requestId: string) =>
      env.payments.billing.purchase(env.ctx, {
        description: 'Credits',
        currency: 'usd',
        amount: 500,
        requestId,
      });

    it('evicts the replaced provider customer from the cache during its TTL so the stale id is never metered again', async () => {
      const env = billingEnv();
      await subscribed(env, 'team', 1);
      const hook = env.payments.billing.aiUsageBridge({ meter: 'aiTokens', value: 'tokens' });
      const db = rowDb(env);
      await hook(aiRecord('ai-1'), undefined, db);
      const old = await lose(env);
      expect(env.fake.usage.at(-1)?.customerId).toBe(old);

      // Replacing happens in this process (a purchase finds the customer gone).
      await purchase(env, 'buy-1');
      const [row] = await env.data.PaymentBillingCustomer.findMany({});
      expect(row.providerCustomerId).not.toBe(old);

      await hook(aiRecord('ai-2'), undefined, db);
      expect(env.fake.usage.at(-1)).toMatchObject({
        customerId: row.providerCustomerId,
        identifier: 'plumbus-ai:ai-2',
      });
      // Cache invalidated on replacement: next call re-reads its own DB, and the stale id was never metered again.
      expect(db.queries).toBe(2);
      expect(env.fake.usage.filter((u) => u.customerId === old)).toHaveLength(1);
    });

    it('re-resolves and retries once when another process replaced the customer', async () => {
      const env = billingEnv();
      await subscribed(env, 'team', 1);
      const hook = env.payments.billing.aiUsageBridge({ meter: 'aiTokens', value: 'tokens' });
      const db = rowDb(env);
      await hook(aiRecord('ai-1'), undefined, db);
      const old = await lose(env);
      // Another process replaced it: the row changed, this bridge never heard.
      const [row] = await env.data.PaymentBillingCustomer.findMany({});
      const created = await env.fake.createBillingCustomer?.({
        metadata: {},
        idempotencyKey: 'elsewhere',
      });
      if (!created) throw new Error('fake cannot create billing customers');
      await env.data.PaymentBillingCustomer.update(row.id, {
        providerCustomerId: created.customerId,
      });
      const metering = strictMetering(env);

      await hook(aiRecord('ai-2'), undefined, db);
      expect(metering.mock.calls.map(([input]) => input.customerId)).toEqual([
        old,
        created.customerId,
      ]);
      expect(env.fake.usage.at(-1)).toMatchObject({
        customerId: created.customerId,
        identifier: 'plumbus-ai:ai-2',
      });
      expect(db.queries).toBe(2);
      // The fresh id is cached again.
      await hook(aiRecord('ai-3'), undefined, db);
      expect(db.queries).toBe(2);
      expect(metering).toHaveBeenCalledTimes(3);
    });

    it('fails with a structured error, without retrying, when the row still names the lost customer', async () => {
      const env = billingEnv();
      await subscribed(env, 'team', 1);
      const hook = env.payments.billing.aiUsageBridge({ meter: 'aiTokens', value: 'tokens' });
      const db = rowDb(env);
      await hook(aiRecord('ai-1'), undefined, db);
      await lose(env);
      const metering = strictMetering(env);

      const failure = await hook(aiRecord('ai-2'), undefined, db).catch((err: unknown) => err);
      // The 0.3.2 shape stays: the provider's code, reason and message (first),
      // so handlers matching it keep working; the usage details are extra fields.
      expect(failure).toMatchObject({
        code: ErrorCode.Validation,
        message: expect.stringMatching(/^No such customer .*ai-2/u),
        metadata: {
          reason: 'payments_provider_customer_missing',
          usageReason: 'payments_usage_customer_missing',
          aiCostRecordId: 'ai-2',
          meter: 'aiTokens',
          retried: false,
        },
      });
      expect(metering).toHaveBeenCalledTimes(1);
      expect(db.queries).toBe(2);
      // The stale entry was dropped: the next call looks the row up again.
      await expect(hook(aiRecord('ai-3'), undefined, db)).rejects.toBeDefined();
      expect(db.queries).toBe(4);
    });

    it('retries at most once when the re-resolved customer is missing too', async () => {
      const env = billingEnv();
      await subscribed(env, 'team', 1);
      const hook = env.payments.billing.aiUsageBridge({ meter: 'aiTokens', value: 'tokens' });
      let n = 0;
      const db = {
        async execute() {
          n++;
          return [{ provider_customer_id: `cus_gone_${n}` }];
        },
      };
      const metering = strictMetering(env);
      await expect(hook(aiRecord('ai-1'), undefined, db)).rejects.toMatchObject({
        metadata: {
          reason: 'payments_provider_customer_missing',
          usageReason: 'payments_usage_customer_missing',
          retried: true,
        },
      });
      expect(metering).toHaveBeenCalledTimes(2);
      expect(n).toBe(2);
    });

    /** Another process replaces the provider customer: the row changes, this bridge is not told. */
    async function replacedElsewhere(env: ReturnType<typeof billingEnv>) {
      const old = await lose(env);
      const [row] = await env.data.PaymentBillingCustomer.findMany({});
      const created = await env.fake.createBillingCustomer?.({
        metadata: {},
        idempotencyKey: `elsewhere-${old}`,
      });
      if (!created) throw new Error('fake cannot create billing customers');
      await env.data.PaymentBillingCustomer.update(row.id, {
        providerCustomerId: created.customerId,
      });
      return { old, fresh: created.customerId };
    }

    it('expires cached customers after 30 seconds by default', async () => {
      const env = billingEnv();
      await subscribed(env, 'team', 1);
      const hook = env.payments.billing.aiUsageBridge({
        meter: 'aiTokens',
        value: 'tokens',
        customerRevalidateMs: 0,
      });
      const db = rowDb(env);
      const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
      try {
        await hook(aiRecord('ai-1'), undefined, db);
        clock.mockReturnValue(1_000_000 + 29_999);
        await hook(aiRecord('ai-2'), undefined, db);
        expect(db.queries).toBe(1);
        clock.mockReturnValue(1_000_000 + 30_000);
        await hook(aiRecord('ai-3'), undefined, db);
        expect(db.queries).toBe(2);
      } finally {
        clock.mockRestore();
      }
    });

    it('accepts every cache option 0.3.2 accepted, fixing up bad values with one warning', async () => {
      const env = billingEnv();
      await subscribed(env, 'team', 1);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        for (const options of [
          { customerCacheTtlMs: -1 },
          { customerCacheTtlMs: Number.NaN },
          { customerCacheTtlMs: Number.POSITIVE_INFINITY },
          { customerCacheMaxEntries: -5 },
          { customerCacheMaxEntries: 1.5 },
          { customerCacheMaxEntries: Number.NaN },
          { customerCacheMaxEntries: Number.POSITIVE_INFINITY },
          { customerRevalidateMs: Number.NEGATIVE_INFINITY },
          { customerRevalidateMs: Number.POSITIVE_INFINITY },
        ]) {
          const hook = env.payments.billing.aiUsageBridge({
            meter: 'aiTokens',
            value: 'tokens',
            ...options,
          });
          await expect(hook(aiRecord('ai-opt'), undefined, rowDb(env))).resolves.toBeUndefined();
        }
        // Negative and NaN values warn (once per distinct value); valid ones do not.
        const messages = warn.mock.calls.map((call) => String(call[0]));
        expect(messages.filter((m) => m.includes('customerCacheTtlMs=-1'))).toHaveLength(1);
        expect(messages.some((m) => m.includes('customerCacheTtlMs=NaN'))).toBe(true);
        expect(messages.some((m) => m.includes('customerCacheMaxEntries=-5'))).toBe(true);
        expect(messages.some((m) => m.includes('customerRevalidateMs=-Infinity'))).toBe(true);
        expect(messages.some((m) => m.includes('customerCacheMaxEntries=1.5'))).toBe(false);
        env.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          customerCacheTtlMs: -1,
        });
        expect(
          warn.mock.calls.filter((call) => String(call[0]).includes('customerCacheTtlMs=-1')),
        ).toHaveLength(1);
      } finally {
        warn.mockRestore();
      }
    });

    it('keeps 0.3.2 meanings: a negative TTL turns the cache off, NaN uses the bounded default', async () => {
      const env = billingEnv();
      await subscribed(env, 'team', 1);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const clock = vi.spyOn(Date, 'now').mockReturnValue(5_000_000);
      try {
        const off = env.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          customerCacheTtlMs: -10,
        });
        const offDb = rowDb(env);
        await off(aiRecord('ai-1'), undefined, offDb);
        await off(aiRecord('ai-2'), undefined, offDb);
        expect(offDb.queries).toBe(2);

        // 0.3.2 read NaN as "never expires"; now it is the 30 s default.
        const nan = env.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          customerCacheTtlMs: Number.NaN,
          customerRevalidateMs: 0,
        });
        const nanDb = rowDb(env);
        await nan(aiRecord('ai-3'), undefined, nanDb);
        clock.mockReturnValue(5_000_000 + 30_000);
        await nan(aiRecord('ai-4'), undefined, nanDb);
        expect(nanDb.queries).toBe(2);
      } finally {
        clock.mockRestore();
        warn.mockRestore();
      }
    });

    it('never fails metering because the change check failed or returned junk', async () => {
      const env = billingEnv();
      await subscribed(env, 'team', 1);
      const hook = env.payments.billing.aiUsageBridge({ meter: 'aiTokens', value: 'tokens' });
      const db = rowDb(env);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const clock = vi.spyOn(Date, 'now').mockReturnValue(6_000_000);
      try {
        await hook(aiRecord('ai-1'), undefined, db);
        const execute = db.execute;
        let calls = 0;
        db.execute = vi.fn(async () => {
          calls++;
          db.queries++;
          if (calls === 1) throw new Error('change check timed out');
          return execute.call(db);
        });
        clock.mockReturnValue(6_000_000 + 5_000);
        await expect(hook(aiRecord('ai-2'), undefined, db)).resolves.toBeUndefined();
        expect(env.fake.usage.at(-1)).toMatchObject({ identifier: 'plumbus-ai:ai-2' });

        db.execute = vi.fn(async () => {
          db.queries++;
          return db.queries % 2 === 0 ? (undefined as unknown) : execute.call(db);
        }) as typeof db.execute;
        clock.mockReturnValue(6_000_000 + 10_000);
        await expect(hook(aiRecord('ai-3'), undefined, db)).resolves.toBeUndefined();
      } finally {
        clock.mockRestore();
        warn.mockRestore();
      }
    });

    it('does not keep bridges created per call alive (weakly held caches)', () => {
      const handle = { onCustomerReplaced: vi.fn(), onUsageRejected: vi.fn() };
      const collected = { deref: () => undefined } as unknown as WeakRef<typeof handle>;
      const runtime = { usageBridgeCaches: new Set([collected, new WeakRef(handle)]) };
      const live = liveUsageBridgeCaches(runtime as any);
      expect(live).toEqual([handle]);
      expect(runtime.usageBridgeCaches.size).toBe(1);
      // A failing cache never fails the caller.
      handle.onUsageRejected.mockImplementation(() => {
        throw new Error('broken cache');
      });
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      expect(() =>
        notifyUsageBridgeCaches(runtime as any, (cache) => cache.onUsageRejected(null)),
      ).not.toThrow();
      expect(error).toHaveBeenCalledWith(expect.stringContaining('broken cache'));
      error.mockRestore();
    });

    it('picks up a customer replaced by another process at the next change check', async () => {
      const env = billingEnv();
      await subscribed(env, 'team', 1);
      const hook = env.payments.billing.aiUsageBridge({ meter: 'aiTokens', value: 'tokens' });
      const db = rowDb(env);
      const clock = vi.spyOn(Date, 'now').mockReturnValue(2_000_000);
      try {
        await hook(aiRecord('ai-1'), undefined, db);
        expect(db.queries).toBe(1);
        const { old, fresh } = await replacedElsewhere(env);

        // Inside the check interval the cache still names the old customer:
        // the provider accepts it now and rejects it later (see the report tests).
        clock.mockReturnValue(2_000_000 + 4_999);
        await hook(aiRecord('ai-2'), undefined, db);
        expect(env.fake.usage.at(-1)).toMatchObject({ customerId: old });
        expect(db.queries).toBe(1);

        // One change check for the whole cache; the entry is patched, no lookup.
        clock.mockReturnValue(2_000_000 + 5_000);
        await hook(aiRecord('ai-3'), undefined, db);
        expect(db.queries).toBe(2);
        expect(env.fake.usage.at(-1)).toMatchObject({ customerId: fresh });
        await hook(aiRecord('ai-4'), undefined, db);
        expect(db.queries).toBe(2);
        expect(env.fake.usage.at(-1)).toMatchObject({ customerId: fresh });
      } finally {
        clock.mockRestore();
      }
    });

    it('drops the cache when the change check fails or finds too many changes', async () => {
      const env = billingEnv();
      await subscribed(env, 'team', 1);
      const hook = env.payments.billing.aiUsageBridge({ meter: 'aiTokens', value: 'tokens' });
      const db = rowDb(env);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const clock = vi.spyOn(Date, 'now').mockReturnValue(3_000_000);
      try {
        await hook(aiRecord('ai-1'), undefined, db);
        expect(db.queries).toBe(1);

        const execute = db.execute;
        db.execute = vi.fn(async () => {
          db.queries++;
          throw new Error('db down');
        });
        clock.mockReturnValue(3_000_000 + 5_000);
        await expect(hook(aiRecord('ai-2'), undefined, db)).rejects.toThrow('db down');
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('change check failed'));
        db.execute = execute;
        // The failed check (2) emptied the cache, so the lookup (3) ran and failed too.
        expect(db.queries).toBe(3);
        await hook(aiRecord('ai-3'), undefined, db);
        expect(db.queries).toBe(4);

        const many = Array.from({ length: 501 }, (_, i) => ({
          tenant_id: `t-${i}`,
          owner_id: `t-${i}`,
          livemode: false,
          provider_customer_id: `cus_${i}`,
        }));
        db.execute = vi.fn(async () => {
          db.queries++;
          return many;
        });
        clock.mockReturnValue(3_000_000 + 10_000);
        await hook(aiRecord('ai-4'), undefined, db);
        // Check (too many rows → cache dropped) and then a lookup.
        expect(db.queries).toBe(6);
      } finally {
        clock.mockRestore();
      }
    });

    describe('usage the provider rejects after accepting it', () => {
      it('maps bridge identifiers back to AI cost record ids', () => {
        expect(aiCostRecordIdOf('plumbus-ai:rec-1')).toBe('rec-1');
        expect(aiCostRecordIdOf('plumbus-ai-resubmit:cus_9:rec-1')).toBe('rec-1');
        expect(aiCostRecordIdOf('plumbus-ai-resubmit:cus_9')).toBeNull();
        expect(aiCostRecordIdOf('plumbus-ai:')).toBeNull();
        expect(aiCostRecordIdOf('call-1')).toBeNull();
      });

      it('reports it as payments.usage.rejected without a tenant and drops the cached customer', async () => {
        const env = billingEnv();
        await subscribed(env, 'team', 1);
        const hook = env.payments.billing.aiUsageBridge({ meter: 'aiTokens', value: 'tokens' });
        const db = rowDb(env);
        await hook(aiRecord('ai-1'), undefined, db);
        const old = await lose(env);
        // Accepted now (no error), rejected later: like Stripe meter events.
        await hook(aiRecord('ai-2'), undefined, db);
        expect(env.fake.usage.at(-1)).toMatchObject({
          customerId: old,
          identifier: 'plumbus-ai:ai-2',
        });
        expect(db.queries).toBe(1);

        const delivery = env.fake.meterErrorReport();
        if (!delivery) throw new Error('expected a report');
        const outcome = await deliverTestWebhook(env.payments, env.ctx, delivery);
        expect(outcome).toMatchObject({ status: 'received', ignoredReason: null });
        const [ledger] = await env.data.PaymentProviderEvent.findMany({
          type: 'billing.meter.error_report_triggered',
        });
        expect(ledger).toMatchObject({ tenantId: null, status: 'processed' });
        expect(env.fake.rejectedUsage.map((u) => u.identifier)).toEqual([
          'plumbus-ai:ai-1',
          'plumbus-ai:ai-2',
        ]);
        expect(env.emitted(PaymentEventName.UsageRejected)).toEqual([
          expect.objectContaining({
            meter: 'aiTokens',
            meterEventName: 'ai_tokens',
            identifier: 'plumbus-ai:ai-1',
            aiCostRecordId: 'ai-1',
            providerCustomerId: old,
            code: 'meter_event_customer_not_found',
            errorCount: 2,
          }),
          expect.objectContaining({ aiCostRecordId: 'ai-2', providerCustomerId: old }),
        ]);

        // The rejected customer is no longer served from the cache.
        await hook(aiRecord('ai-3'), undefined, db);
        expect(db.queries).toBe(2);
      });

      it('clears the whole cache when the report does not name the customer', async () => {
        const env = billingEnv();
        await subscribed(env, 'team', 1);
        const hook = env.payments.billing.aiUsageBridge({ meter: 'aiTokens', value: 'tokens' });
        const db = rowDb(env);
        await hook(aiRecord('ai-1'), undefined, db);
        await lose(env);
        const delivery = env.fake.meterErrorReport({ customerInSample: false });
        if (!delivery) throw new Error('expected a report');
        await deliverTestWebhook(env.payments, env.ctx, delivery);
        expect(env.emitted(PaymentEventName.UsageRejected)).toEqual([
          expect.objectContaining({ aiCostRecordId: 'ai-1', providerCustomerId: null }),
        ]);
        await hook(aiRecord('ai-2'), undefined, db);
        expect(db.queries).toBe(2);
      });

      it('resubmits rejected usage to the replacement customer once', async () => {
        const env = billingEnv();
        await subscribed(env, 'team', 1);
        const hook = env.payments.billing.aiUsageBridge({ meter: 'aiTokens', value: 'tokens' });
        const db = rowDb(env);
        await hook(aiRecord('ai-1'), undefined, db);
        const old = await lose(env);
        const record = aiRecord('ai-2');
        await hook(record, undefined, db);
        const delivery = env.fake.meterErrorReport();
        if (!delivery) throw new Error('expected a report');
        await deliverTestWebhook(env.payments, env.ctx, delivery);
        const [rejection] = env
          .emitted(PaymentEventName.UsageRejected)
          .filter((event) => event.aiCostRecordId === 'ai-2');

        // Not replaced yet: resubmitting to the lost customer is refused, nothing is sent.
        const before = env.fake.usage.length;
        await expect(
          hook.resubmit(record, db, { rejectedCustomerId: rejection.providerCustomerId }),
        ).rejects.toMatchObject({
          metadata: {
            reason: 'payments_provider_customer_missing',
            usageReason: 'payments_usage_customer_missing',
            aiCostRecordId: 'ai-2',
          },
        });
        expect(env.fake.usage).toHaveLength(before);

        await purchase(env, 'buy-1');
        const [row] = await env.data.PaymentBillingCustomer.findMany({});
        expect(row.providerCustomerId).not.toBe(old);
        const result = await hook.resubmit(record, db, {
          rejectedCustomerId: rejection.providerCustomerId,
        });
        expect(result).toEqual({
          status: 'resubmitted',
          customerId: row.providerCustomerId,
          identifier: `plumbus-ai-resubmit:${row.providerCustomerId}:ai-2`,
        });
        expect(env.fake.usage.at(-1)).toMatchObject({
          customerId: row.providerCustomerId,
          value: 20,
          identifier: result.identifier,
        });
        // A repeated resubmit (a redelivered report) is deduplicated by identifier.
        await hook.resubmit(record, db, { rejectedCustomerId: rejection.providerCustomerId });
        expect(env.fake.usage.filter((u) => u.identifier === result.identifier)).toHaveLength(1);
        // Nothing is rejected on the next check.
        expect(env.fake.meterErrorReport()).toBeNull();
      });

      it('skips records without a billing customer and fails when the provider lost the new one too', async () => {
        const env = billingEnv();
        const hook = env.payments.billing.aiUsageBridge({ meter: 'aiTokens', value: 'tokens' });
        const empty = { execute: async () => [] };
        await expect(hook.resubmit(aiRecord('ai-1'), empty)).resolves.toEqual({
          status: 'skipped',
          customerId: null,
          identifier: null,
        });
        await expect(
          hook.resubmit({ ...aiRecord('ai-2'), tenantId: undefined }, empty),
        ).resolves.toMatchObject({ status: 'skipped' });

        await subscribed(env, 'team', 1);
        const db = rowDb(env);
        await lose(env);
        strictMetering(env);
        await expect(hook.resubmit(aiRecord('ai-3'), db)).rejects.toMatchObject({
          metadata: {
            reason: 'payments_provider_customer_missing',
            usageReason: 'payments_usage_customer_missing',
            retried: true,
          },
        });
      });
    });

    it('passes other provider errors through without retrying', async () => {
      const env = billingEnv();
      await subscribed(env, 'team', 1);
      const hook = env.payments.billing.aiUsageBridge({ meter: 'aiTokens', value: 'tokens' });
      const db = rowDb(env);
      const failing = vi
        .spyOn(env.fake, 'recordUsage')
        .mockRejectedValue(new PlumbusError(ErrorCode.Internal, 'provider down'));
      await expect(hook(aiRecord('ai-1'), undefined, db)).rejects.toMatchObject({
        message: 'provider down',
      });
      expect(failing).toHaveBeenCalledTimes(1);
      expect(db.queries).toBe(1);
    });
  });

  describe('aiUsageBridge negative caching and singleflight coalescing', () => {
    const makeRecord = (id: string, tenantId = 'tenant-a') =>
      ({
        id,
        timestamp: new Date(),
        model: 'm',
        provider: 'p',
        operation: 'generate',
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        cost: 0.001,
        latencyMs: 5,
        tenantId,
        status: 'success',
      }) as AICostRecord;

    function sqlTextOf(query: unknown): string {
      const chunks = (query as { queryChunks?: unknown[] } | null)?.queryChunks ?? [];
      return chunks
        .map((c) =>
          typeof c === 'string'
            ? c
            : Array.isArray((c as { value?: unknown[] })?.value)
              ? ((c as { value: unknown[] }).value as string[]).join('')
              : '',
        )
        .join('');
    }

    it('negative-caches unsubscribed free-tier tenants until TTL expiry and respects cache-off', async () => {
      const env = billingEnv();
      const hook = env.payments.billing.aiUsageBridge({
        meter: 'aiTokens',
        value: 'tokens',
        missingCustomerCacheTtlMs: 30_000,
        customerRevalidateMs: 0,
      });
      let lookups = 0;
      const db = {
        async execute() {
          lookups++;
          return [];
        },
      };
      const clock = vi.spyOn(Date, 'now').mockReturnValue(10_000_000);
      try {
        for (let i = 0; i < 5; i++) {
          await hook(makeRecord(`free-${i}`), undefined, db);
        }
        expect(lookups).toBe(1);
        expect(env.fake.usage).toHaveLength(0);

        clock.mockReturnValue(10_000_000 + 29_999);
        await hook(makeRecord('free-still-cached'), undefined, db);
        expect(lookups).toBe(1);

        clock.mockReturnValue(10_000_000 + 30_000);
        await hook(makeRecord('free-expired'), undefined, db);
        expect(lookups).toBe(2);

        // Turning cache off (TTL=0) disables negative caching as well.
        const off = env.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          missingCustomerCacheTtlMs: 30_000,
          customerCacheTtlMs: 0,
        });
        let offLookups = 0;
        const offDb = {
          async execute() {
            offLookups++;
            return [];
          },
        };
        await off(makeRecord('off-1'), undefined, offDb);
        await off(makeRecord('off-2'), undefined, offDb);
        expect(offLookups).toBe(2);
      } finally {
        clock.mockRestore();
      }
    });

    it('immediately invalidates a negative cache entry when a free-tier tenant upgrades in-process', async () => {
      const env = billingEnv();
      const hook = env.payments.billing.aiUsageBridge({
        meter: 'aiTokens',
        value: 'tokens',
        missingCustomerCacheTtlMs: 30_000,
        customerRevalidateMs: 60_000,
      });
      let lookups = 0;
      const db = {
        async execute() {
          lookups++;
          const rows = await env.data.PaymentBillingCustomer.findMany({});
          return rows.map((row: any) => ({
            tenant_id: row.tenantId,
            owner_id: row.ownerId,
            livemode: row.livemode,
            provider_customer_id: row.providerCustomerId,
          }));
        },
      };

      // Free-tier tenant hits DB once, then serves from negative cache.
      await hook(makeRecord('free-1'), undefined, db);
      await hook(makeRecord('free-2'), undefined, db);
      expect(lookups).toBe(1);
      expect(env.fake.usage).toHaveLength(0);

      // Tenant upgrades in-process: ensureBillingCustomer writes through to bridge caches.
      await subscribed(env, 'team', 1);
      const [customer] = await env.data.PaymentBillingCustomer.findMany({});

      // Immediately evicts the negative entry so the next call reads DB and meters immediately.
      await hook(makeRecord('paid-1'), undefined, db);
      expect(lookups).toBe(2);
      expect(env.fake.usage).toHaveLength(1);
      expect(env.fake.usage[0]).toMatchObject({
        customerId: customer.providerCustomerId,
        identifier: 'plumbus-ai:paid-1',
      });
    });

    it('meters the first call after another process creates the customer, by default', async () => {
      const env = billingEnv();
      const hook = env.payments.billing.aiUsageBridge({ meter: 'aiTokens', value: 'tokens' });
      let customerId: string | undefined;
      const db = {
        async execute(query: unknown) {
          if (sqlTextOf(query).includes('updated_at >')) return [];
          return customerId ? [{ provider_customer_id: customerId }] : [];
        },
      };
      await hook(makeRecord('free-1'), undefined, db);
      expect(env.fake.usage).toHaveLength(0);
      customerId = 'cus_other_process';
      await hook(makeRecord('paid-1'), undefined, db);
      expect(env.fake.usage).toHaveLength(1);
      expect(env.fake.usage[0]).toMatchObject({
        customerId: 'cus_other_process',
        identifier: 'plumbus-ai:paid-1',
      });
    });

    it('patches a negative cache entry when another process upgrades the tenant at the next change check', async () => {
      const env = billingEnv();
      const hook = env.payments.billing.aiUsageBridge({
        meter: 'aiTokens',
        value: 'tokens',
        missingCustomerCacheTtlMs: 30_000,
      });
      const table = new Map<string, string>();
      const changed: Array<{
        tenant_id: string;
        owner_id: string;
        livemode: boolean;
        provider_customer_id: string;
      }> = [];
      let lookupQueries = 0;
      let changeCheckQueries = 0;
      const db = {
        async execute(query: unknown) {
          const text = sqlTextOf(query);
          if (text.includes('updated_at >')) {
            changeCheckQueries++;
            return [...changed];
          }
          lookupQueries++;
          const chunks = (query as { queryChunks?: unknown[] } | null)?.queryChunks ?? [];
          const tenantId = chunks.find(
            (c): c is string => typeof c === 'string' && c === 'tenant-a',
          );
          const cus = tenantId ? table.get(tenantId) : undefined;
          return cus ? [{ provider_customer_id: cus }] : [];
        },
      };

      const clock = vi.spyOn(Date, 'now').mockReturnValue(20_000_000);
      try {
        await hook(makeRecord('free-1'), undefined, db);
        expect(lookupQueries).toBe(1);
        expect(changeCheckQueries).toBe(0);
        expect(env.fake.usage).toHaveLength(0);

        // Another process creates the billing customer row without notifying this process.
        table.set('tenant-a', 'cus_cross_proc');
        changed.push({
          tenant_id: 'tenant-a',
          owner_id: 'tenant-a',
          livemode: false,
          provider_customer_id: 'cus_cross_proc',
        });

        // Before revalidateMs, negative cache hit serves without hitting DB.
        clock.mockReturnValue(20_000_000 + 4_999);
        await hook(makeRecord('free-2'), undefined, db);
        expect(lookupQueries).toBe(1);
        expect(changeCheckQueries).toBe(0);
        expect(env.fake.usage).toHaveLength(0);

        // At revalidateMs, one change check patches the negative entry and meters immediately.
        clock.mockReturnValue(20_000_000 + 5_000);
        await hook(makeRecord('paid-1'), undefined, db);
        expect(changeCheckQueries).toBe(1);
        expect(lookupQueries).toBe(1);
        expect(env.fake.usage).toHaveLength(1);
        expect(env.fake.usage[0]).toMatchObject({
          customerId: 'cus_cross_proc',
          identifier: 'plumbus-ai:paid-1',
        });

        // Subsequent call uses the patched positive cache entry with no extra queries.
        clock.mockReturnValue(20_000_000 + 5_001);
        await hook(makeRecord('paid-2'), undefined, db);
        expect(changeCheckQueries).toBe(1);
        expect(lookupQueries).toBe(1);
        expect(env.fake.usage).toHaveLength(2);
      } finally {
        clock.mockRestore();
      }
    });

    it('never negative-caches transient DB errors during lookupCustomerId', async () => {
      const env = billingEnv();
      const hook = env.payments.billing.aiUsageBridge({
        meter: 'aiTokens',
        value: 'tokens',
        customerRevalidateMs: 0,
      });
      let attempts = 0;
      const db = {
        async execute() {
          attempts++;
          if (attempts === 1) throw new Error('transient connection reset');
          return [{ provider_customer_id: 'cus_recovered' }];
        },
      };

      await expect(hook(makeRecord('err-1'), undefined, db)).rejects.toThrow(
        'transient connection reset',
      );
      expect(attempts).toBe(1);
      expect(env.fake.usage).toHaveLength(0);

      // Next call retries DB cleanly and succeeds (error was not cached).
      await hook(makeRecord('ok-1'), undefined, db);
      expect(attempts).toBe(2);
      expect(env.fake.usage).toHaveLength(1);
      expect(env.fake.usage[0]).toMatchObject({
        customerId: 'cus_recovered',
        identifier: 'plumbus-ai:ok-1',
      });

      // Subsequent call hits positive cache.
      await hook(makeRecord('ok-2'), undefined, db);
      expect(attempts).toBe(2);
      expect(env.fake.usage).toHaveLength(2);
    });

    it('coalesces 50 concurrent cold-miss lookups into a single DB query for free and paid tenants', async () => {
      const env = billingEnv();
      const hook = env.payments.billing.aiUsageBridge({
        meter: 'aiTokens',
        value: 'tokens',
        missingCustomerCacheTtlMs: 30_000,
        customerRevalidateMs: 0,
      });
      let freeLookups = 0;
      let paidLookups = 0;
      const db = {
        async execute(query: unknown) {
          const chunks = (query as { queryChunks?: unknown[] } | null)?.queryChunks ?? [];
          const isPaid = chunks.includes('tenant-paid');
          await new Promise((resolve) => setTimeout(resolve, 10));
          if (isPaid) {
            paidLookups++;
            return [{ provider_customer_id: 'cus_paid_stampede' }];
          }
          freeLookups++;
          return [];
        },
      };

      // 50 concurrent cold calls for 1 free tenant -> exactly 1 DB query, 0 usage events.
      await Promise.all(
        Array.from({ length: 50 }, (_, i) =>
          hook(makeRecord(`free-${i}`, 'tenant-free'), undefined, db),
        ),
      );
      expect(freeLookups).toBe(1);
      expect(env.fake.usage).toHaveLength(0);

      // Follow-up call hits negative cache -> still 1 DB query.
      await hook(makeRecord('free-after', 'tenant-free'), undefined, db);
      expect(freeLookups).toBe(1);

      // 50 concurrent cold calls for 1 paid tenant -> exactly 1 DB query, 50 usage events.
      await Promise.all(
        Array.from({ length: 50 }, (_, i) =>
          hook(makeRecord(`paid-${i}`, 'tenant-paid'), undefined, db),
        ),
      );
      expect(paidLookups).toBe(1);
      expect(env.fake.usage).toHaveLength(50);
      expect(env.fake.usage.every((u) => u.customerId === 'cus_paid_stampede')).toBe(true);

      // Follow-up call hits positive cache -> still 1 DB query.
      await hook(makeRecord('paid-after', 'tenant-paid'), undefined, db);
      expect(paidLookups).toBe(1);
      expect(env.fake.usage).toHaveLength(51);
    });

    it('does not let a stale in-flight miss lookup poison the cache after a concurrent in-process upgrade', async () => {
      const env = billingEnv();
      const hook = env.payments.billing.aiUsageBridge({
        meter: 'aiTokens',
        value: 'tokens',
        customerRevalidateMs: 0,
      });

      let releaseFirstLookup!: () => void;
      const firstLookupPaused = new Promise<void>((resolve) => {
        releaseFirstLookup = resolve;
      });
      let lookups = 0;
      const db = {
        async execute() {
          lookups++;
          if (lookups === 1) {
            await firstLookupPaused;
            return [];
          }
          const rows = await env.data.PaymentBillingCustomer.findMany({});
          return rows.map((row: any) => ({
            tenant_id: row.tenantId,
            owner_id: row.ownerId,
            livemode: row.livemode,
            provider_customer_id: row.providerCustomerId,
          }));
        },
      };

      // Start cold lookup before upgrade; pause while DB query is in flight.
      const firstCall = hook(makeRecord('race-1'), undefined, db);
      // Let firstCall enter db.execute.
      await Promise.resolve();
      await Promise.resolve();

      // Upgrade completes in-process while firstCall's DB snapshot is still in flight.
      await subscribed(env, 'team', 1);
      const [customer] = await env.data.PaymentBillingCustomer.findMany({});

      // Stale in-flight lookup finishes with empty result; must not cache null.
      releaseFirstLookup();
      await firstCall;
      expect(lookups).toBe(1);
      expect(env.fake.usage).toHaveLength(0);

      // Next call sees no poisoned negative entry, reads the new customer, and meters usage.
      await hook(makeRecord('race-2'), undefined, db);
      expect(lookups).toBe(2);
      expect(env.fake.usage).toHaveLength(1);
      expect(env.fake.usage[0]).toMatchObject({
        customerId: customer.providerCustomerId,
        identifier: 'plumbus-ai:race-2',
      });
    });

    it('enforces customerCacheMaxEntries under a 5,000-tenant negative-cache flood', async () => {
      const env = billingEnv();
      const maxEntries = 100;
      const hook = env.payments.billing.aiUsageBridge({
        meter: 'aiTokens',
        value: 'tokens',
        missingCustomerCacheTtlMs: 30_000,
        customerCacheMaxEntries: maxEntries,
        customerCacheTtlMs: 60_000,
        customerRevalidateMs: 0,
      });
      let lookups = 0;
      const db = {
        async execute() {
          lookups++;
          return [];
        },
      };

      for (let i = 0; i < 5_000; i++) {
        await hook(makeRecord(`flood-${i}`, `tenant-free-${i}`), undefined, db);
      }
      expect(lookups).toBe(5_000);

      // The 100 most recent tenants remain cached (0 extra DB queries).
      for (let i = 4_900; i < 5_000; i++) {
        await hook(makeRecord(`hot-${i}`, `tenant-free-${i}`), undefined, db);
      }
      expect(lookups).toBe(5_000);

      // The earliest tenant was evicted by the bounded LRU cap -> triggers a fresh DB query.
      await hook(makeRecord('evicted-0', 'tenant-free-0'), undefined, db);
      expect(lookups).toBe(5_001);
    });

    it('isolates cache and singleflight lookups strictly per database handle', async () => {
      const env = billingEnv();
      const hook = env.payments.billing.aiUsageBridge({
        meter: 'aiTokens',
        value: 'tokens',
        customerCacheTtlMs: 0, // even with caching disabled, singleflight must not cross DB handles
        customerRevalidateMs: 0,
      });

      let releaseA!: () => void;
      const gateA = new Promise<void>((resolve) => {
        releaseA = resolve;
      });
      let lookupsA = 0;
      let lookupsB = 0;
      const dbA = {
        async execute() {
          lookupsA++;
          await gateA;
          return [{ provider_customer_id: 'cus_db_a' }];
        },
      };
      const dbB = {
        async execute() {
          lookupsB++;
          return [{ provider_customer_id: 'cus_db_b' }];
        },
      };

      const callA = hook(makeRecord('iso-a', 'tenant-shared'), undefined, dbA);
      await Promise.resolve();
      await Promise.resolve();
      const callB = hook(makeRecord('iso-b', 'tenant-shared'), undefined, dbB);
      await callB;
      releaseA();
      await callA;

      expect(lookupsA).toBe(1);
      expect(lookupsB).toBe(1);
      expect(env.fake.usage).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ customerId: 'cus_db_a', identifier: 'plumbus-ai:iso-a' }),
          expect.objectContaining({ customerId: 'cus_db_b', identifier: 'plumbus-ai:iso-b' }),
        ]),
      );
    });

    it('evicts in-flight miss lookup on in-process upgrade so calls started after upgrade never join stale misses', async () => {
      const env = billingEnv();
      const hook = env.payments.billing.aiUsageBridge({
        meter: 'aiTokens',
        value: 'tokens',
        customerRevalidateMs: 0,
      });

      let releaseStale!: () => void;
      const staleGate = new Promise<void>((resolve) => {
        releaseStale = resolve;
      });
      let lookups = 0;
      const db = {
        async execute() {
          lookups++;
          if (lookups === 1) {
            await staleGate;
            return [];
          }
          const rows = await env.data.PaymentBillingCustomer.findMany({});
          return rows.map((row: any) => ({
            provider_customer_id: row.providerCustomerId,
          }));
        },
      };

      const preUpgrade = hook(makeRecord('pre-1'), undefined, db);
      await Promise.resolve();
      await Promise.resolve();

      await subscribed(env, 'team', 1);
      const [customer] = await env.data.PaymentBillingCustomer.findMany({});

      // Started AFTER upgrade while preUpgrade's stale lookup is still in flight:
      // must NOT join preUpgrade's stale promise; must start a fresh lookup and meter.
      const postUpgrade = hook(makeRecord('post-1'), undefined, db);
      await postUpgrade;
      releaseStale();
      await preUpgrade;

      expect(lookups).toBe(2);
      expect(env.fake.usage).toEqual([
        expect.objectContaining({
          customerId: customer.providerCustomerId,
          identifier: 'plumbus-ai:post-1',
        }),
      ]);
    });

    it('defers bridge cache publication until transaction commit so rolled-back purchases never pollute the cache', async () => {
      const env = billingEnv();
      const hook = env.payments.billing.aiUsageBridge({
        meter: 'aiTokens',
        value: 'tokens',
        customerRevalidateMs: 0,
      });
      const db = {
        async execute() {
          return [];
        },
      };

      // Seed negative cache entry.
      await hook(makeRecord('tx-miss-1'), undefined, db);
      expect(env.fake.usage).toHaveLength(0);

      // Run purchase inside a simulated transaction with deferredPostCommit.
      const deferredPostCommit: Array<() => Promise<void>> = [];
      let committed = false;
      const txDb = {
        async execute() {
          if (!committed) return [];
          const rows = await env.data.PaymentBillingCustomer.findMany({});
          return rows.map((row: any) => ({ provider_customer_id: row.providerCustomerId }));
        },
      };
      await hook(makeRecord('tx-miss-2'), undefined, txDb);
      const txCtx = {
        ...env.ctx,
        __runtime: {
          ...env.ctx.__runtime,
          transactionScope: {
            data: env.data,
            events: env.ctx.events,
            deferred: deferredPostCommit,
          },
          deferredPostCommit,
        },
      } as any;
      await env.payments.billing.purchase(txCtx, {
        description: 'Credits',
        currency: 'usd',
        amount: 500,
      });

      // Before commit (or on rollback when deferredPostCommit never runs), bridge must NOT meter.
      await hook(makeRecord('tx-uncommitted'), undefined, txDb);
      expect(env.fake.usage).toHaveLength(0);

      // Once committed, deferredPostCommit evicts the negative entry and metering starts immediately.
      committed = true;
      for (const fn of deferredPostCommit) await fn();
      await hook(makeRecord('tx-committed'), undefined, txDb);
      expect(env.fake.usage).toHaveLength(1);
      expect(env.fake.usage[0]?.identifier).toBe('plumbus-ai:tx-committed');
    });

    it('clears negative cache when local purchase discovers a cross-process customer, caps negative TTL under Infinity, and never caches malformed DB responses', async () => {
      const env = billingEnv();
      const hook = env.payments.billing.aiUsageBridge({
        meter: 'aiTokens',
        value: 'tokens',
        missingCustomerCacheTtlMs: Number.POSITIVE_INFINITY,
        customerCacheTtlMs: Number.POSITIVE_INFINITY,
        customerRevalidateMs: 0,
      });
      let lookups = 0;
      let nextResult: unknown = [];
      const db = {
        async execute() {
          lookups++;
          return nextResult;
        },
      };

      const clock = vi.spyOn(Date, 'now').mockReturnValue(30_000_000);
      try {
        // 1. Malformed lookup result must never be negative-cached.
        nextResult = { unexpected: true };
        await hook(makeRecord('malformed-1', 'tenant-malformed'), undefined, db);
        nextResult = [{ provider_customer_id: 'cus_after_malformed' }];
        await hook(makeRecord('after-malformed', 'tenant-malformed'), undefined, db);
        expect(lookups).toBe(2);
        expect(env.fake.usage).toHaveLength(1);

        // 2. Negative TTL is capped at 30s even when customerCacheTtlMs is Infinity.
        nextResult = [];
        await hook(makeRecord('inf-miss-1', 'tenant-inf'), undefined, db);
        expect(lookups).toBe(3);
        clock.mockReturnValue(30_000_000 + 29_999);
        await hook(makeRecord('inf-miss-2', 'tenant-inf'), undefined, db);
        expect(lookups).toBe(3);
        clock.mockReturnValue(30_000_000 + 30_000);
        nextResult = [{ provider_customer_id: 'cus_inf_upgraded' }];
        await hook(makeRecord('inf-upgraded', 'tenant-inf'), undefined, db);
        expect(lookups).toBe(4);
        expect(env.fake.usage).toHaveLength(2);

        // 3. Another process creates customer directly in DB while local process holds negative cache;
        //    local purchase() discovers existing row via ensureBillingCustomer and clears negative cache.
        nextResult = [];
        await hook(makeRecord('xproc-miss', 'tenant-a'), undefined, db);
        await env.data.PaymentBillingCustomer.create({
          id: '00000000-0000-4000-8000-000000000099',
          tenantId: 'tenant-a',
          ownerType: 'tenant',
          ownerId: 'tenant-a',
          provider: env.fake.id,
          providerCustomerId: 'cus_from_other_process',
          email: null,
          livemode: false,
        });
        env.fake.customers.set('cus_from_other_process', {
          id: 'cus_from_other_process',
          accountId: null,
          email: null,
          name: null,
          metadata: {},
        });
        await env.payments.billing.purchase(env.ctx, {
          description: 'Credits',
          currency: 'usd',
          amount: 500,
        });
        nextResult = [{ provider_customer_id: 'cus_from_other_process' }];
        await hook(makeRecord('xproc-metered', 'tenant-a'), undefined, db);
        expect(
          env.fake.usage.some(
            (u) =>
              u.customerId === 'cus_from_other_process' &&
              u.identifier === 'plumbus-ai:xproc-metered',
          ),
        ).toBe(true);
      } finally {
        clock.mockRestore();
      }
    });

    it('isolates paid-customer LRU from free-tier floods and lets joined waiters retry on transient leader failure', async () => {
      const env = billingEnv();
      const hook = env.payments.billing.aiUsageBridge({
        meter: 'aiTokens',
        value: 'tokens',
        customerCacheMaxEntries: 10,
        customerRevalidateMs: 0,
      });

      // 1. Free-tier flood cannot evict paid customers from positive cache.
      let paidLookups = 0;
      const floodDb = {
        async execute(query: unknown) {
          const chunks = (query as { queryChunks?: unknown[] } | null)?.queryChunks ?? [];
          if (chunks.includes('tenant-paid-vip')) {
            paidLookups++;
            return [{ provider_customer_id: 'cus_vip' }];
          }
          return [];
        },
      };
      await hook(makeRecord('vip-1', 'tenant-paid-vip'), undefined, floodDb);
      expect(paidLookups).toBe(1);
      for (let i = 0; i < 50; i++) {
        await hook(makeRecord(`noise-${i}`, `tenant-noise-${i}`), undefined, floodDb);
      }
      await hook(makeRecord('vip-2', 'tenant-paid-vip'), undefined, floodDb);
      expect(paidLookups).toBe(1);
      expect(env.fake.usage.filter((u) => u.customerId === 'cus_vip')).toHaveLength(2);

      // 2. When the singleflight leader rejects transiently, joined waiters retry independently.
      let attempts = 0;
      let rejectLeader!: (err: Error) => void;
      const leaderGate = new Promise<never>((_resolve, reject) => {
        rejectLeader = reject;
      });
      const flakyDb = {
        async execute() {
          attempts++;
          if (attempts === 1) return leaderGate;
          return [{ provider_customer_id: 'cus_flaky_ok' }];
        },
      };
      const leader = hook(makeRecord('flaky-leader', 'tenant-flaky'), undefined, flakyDb);
      await Promise.resolve();
      await Promise.resolve();
      const waiter = hook(makeRecord('flaky-waiter', 'tenant-flaky'), undefined, flakyDb);
      await Promise.resolve();
      rejectLeader(new Error('transient leader failure'));
      await expect(leader).rejects.toThrow('transient leader failure');
      await waiter;
      expect(env.fake.usage.some((u) => u.identifier === 'plumbus-ai:flaky-waiter')).toBe(true);
    });

    it('prevents cross-DB purchase contamination, evicts pending lookups on change check, rejects malformed change-check rows, and guards delayed callbacks against overwriting newer ids', async () => {
      const env = billingEnv();
      const hook = env.payments.billing.aiUsageBridge({
        meter: 'aiTokens',
        value: 'tokens',
        customerRevalidateMs: 5_000,
      });

      // 1. Cross-DB isolation: DB B caches a miss (and separately cus_B); purchase on DB A must NOT bill DB A's customer on DB B
      const dbBEmpty = {
        async execute() {
          return [];
        },
      };
      const dbBPaid = {
        async execute() {
          return [{ provider_customer_id: 'cus_db_b_only' }];
        },
      };
      await hook(makeRecord('db-b-miss', 'tenant-a'), undefined, dbBEmpty);
      await hook(makeRecord('db-b-paid-1', 'tenant-a'), undefined, dbBPaid);

      await env.payments.billing.purchase(env.ctx, {
        description: 'DB A credits',
        currency: 'usd',
        amount: 500,
      });

      // DB B empty still sees empty and bills nothing; DB B paid still bills cus_db_b_only
      const usageBefore = env.fake.usage.length;
      await hook(makeRecord('db-b-still-empty', 'tenant-a'), undefined, dbBEmpty);
      expect(env.fake.usage.length).toBe(usageBefore);
      await hook(makeRecord('db-b-paid-2', 'tenant-a'), undefined, dbBPaid);
      expect(env.fake.usage.at(-1)).toMatchObject({
        customerId: 'cus_db_b_only',
        identifier: 'plumbus-ai:db-b-paid-2',
      });

      // 2. Delayed deferred existing-customer callback never overwrites a newer customer id
      const deferredPostCommit: Array<() => Promise<void>> = [];
      const txCtx = {
        ...env.ctx,
        __runtime: {
          ...env.ctx.__runtime,
          transactionScope: {
            data: env.data,
            events: env.ctx.events,
            deferred: deferredPostCommit,
          },
          deferredPostCommit,
        },
      } as any;
      await env.payments.billing.purchase(txCtx, {
        description: 'Delayed tx purchase',
        currency: 'usd',
        amount: 500,
      });
      const dbNewer = {
        async execute() {
          return [{ provider_customer_id: 'cus_newer' }];
        },
      };
      await hook(makeRecord('newer-1', 'tenant-a'), undefined, dbNewer);
      for (const fn of deferredPostCommit) await fn();
      await hook(makeRecord('newer-2', 'tenant-a'), undefined, dbNewer);
      expect(env.fake.usage.at(-1)).toMatchObject({
        customerId: 'cus_newer',
        identifier: 'plumbus-ai:newer-2',
      });

      // 3. Malformed change-check row (empty provider_customer_id) drops cache instead of poisoning
      const clock = vi.spyOn(Date, 'now').mockReturnValue(50_000_000);
      try {
        let lookupCount = 0;
        const dbMalformed = {
          async execute(query: unknown) {
            const text = sqlTextOf(query);
            if (text.includes('updated_at >')) {
              return [
                {
                  tenant_id: 'tenant-mal',
                  owner_id: 'tenant-mal',
                  livemode: false,
                  provider_customer_id: '',
                },
              ];
            }
            lookupCount++;
            return [];
          },
        };
        await hook(makeRecord('mal-1', 'tenant-mal'), undefined, dbMalformed);
        expect(lookupCount).toBe(1);
        clock.mockReturnValue(50_000_000 + 5_000);
        await hook(makeRecord('mal-2', 'tenant-mal'), undefined, dbMalformed);
        expect(lookupCount).toBe(2);
        expect(env.fake.usage.every((u) => u.customerId.length > 0)).toBe(true);
      } finally {
        clock.mockRestore();
      }
    });

    it('isolates multi-DB replacements, evicts mismatched local replacements, uses per-key change-check versions, evicts gated pending lookups, and guards delayed resubmit/retry writes', async () => {
      // 1. Multi-DB replacement with matching previousProviderCustomerId (Astra R3 #1):
      //    DB A and DB B both cache the exact same old id; replacing DB A's customer must
      //    evict (never write DB A's new id into DB B).
      {
        const env = billingEnv();
        await subscribed(env, 'team', 1);
        const hook = env.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          customerRevalidateMs: 0,
        });
        const dbA = {
          async execute() {
            const rows = await env.data.PaymentBillingCustomer.findMany({});
            return rows.map((r: any) => ({ provider_customer_id: r.providerCustomerId }));
          },
        };
        const [initialRow] = await env.data.PaymentBillingCustomer.findMany({});
        const sharedOldId = initialRow.providerCustomerId as string;
        let dbBLookups = 0;
        const dbB = {
          async execute() {
            dbBLookups++;
            return [{ provider_customer_id: sharedOldId }];
          },
        };
        await hook(makeRecord('mdb-a-1', 'tenant-a'), undefined, dbA);
        await hook(makeRecord('mdb-b-1', 'tenant-a'), undefined, dbB);
        expect(dbBLookups).toBe(1);

        // Lose and replace customer in DB A
        env.fake.customers.delete(sharedOldId);
        await env.payments.billing.purchase(env.ctx, {
          description: 'Replace on A',
          currency: 'usd',
          amount: 500,
        });
        const [replacedRow] = await env.data.PaymentBillingCustomer.findMany({});
        expect(replacedRow.providerCustomerId).not.toBe(sharedOldId);

        // DB B was evicted rather than overwritten with A's new id, so DB B re-reads its own DB
        await hook(makeRecord('mdb-b-2', 'tenant-a'), undefined, dbB);
        expect(dbBLookups).toBe(2);
        expect(env.fake.usage.at(-1)).toMatchObject({
          customerId: sharedOldId,
          identifier: 'plumbus-ai:mdb-b-2',
        });
      }

      // 2. Local replacement when cache holds A, another process rotated DB to B, and this process replaces B->C (Opus R3 #2)
      {
        const env = billingEnv();
        await subscribed(env, 'team', 1);
        const hook = env.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          customerRevalidateMs: 0,
        });
        const db = {
          async execute() {
            const rows = await env.data.PaymentBillingCustomer.findMany({});
            return rows.map((r: any) => ({ provider_customer_id: r.providerCustomerId }));
          },
        };
        await hook(makeRecord('rot-1', 'tenant-a'), undefined, db);
        const [rowA] = await env.data.PaymentBillingCustomer.findMany({});
        const idA = rowA.providerCustomerId as string;

        // Another process rotates DB row to B (cache still holds A)
        const idB = 'cus_external_b';
        await env.data.PaymentBillingCustomer.update(rowA.id, { providerCustomerId: idB });

        // This process replaces B (absent at provider) -> C
        await env.payments.billing.purchase(env.ctx, {
          description: 'Replace B->C',
          currency: 'usd',
          amount: 500,
        });
        const [rowC] = await env.data.PaymentBillingCustomer.findMany({});
        const idC = rowC.providerCustomerId as string;
        expect(idC).not.toBe(idA);
        expect(idC).not.toBe(idB);

        // Cache held mismatched A so it was evicted -> next call reads C
        await hook(makeRecord('rot-2', 'tenant-a'), undefined, db);
        expect(env.fake.usage.at(-1)).toMatchObject({
          customerId: idC,
          identifier: 'plumbus-ai:rot-2',
        });
      }

      // 3. Per-key change-check versions: unrelated tenant A purchase during check does NOT suppress
      //    tenant B's replacement, while an intervening change on tenant B evicts differing entries (Astra R3 #2 & Opus R3 #1)
      {
        const env = billingEnv();
        const hook = env.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          customerCacheTtlMs: Number.POSITIVE_INFINITY,
          customerRevalidateMs: 5_000,
        });
        const clock = vi.spyOn(Date, 'now').mockReturnValue(60_000_000);
        try {
          let currentTenantB = 'cus_b_old';
          let releaseCheck!: () => void;
          let checkStarted!: () => void;
          let gateCheck = false;
          const db = {
            async execute(query: unknown) {
              const text = sqlTextOf(query);
              if (text.includes('updated_at >')) {
                if (gateCheck) {
                  checkStarted();
                  await new Promise<void>((r) => {
                    releaseCheck = r;
                  });
                }
                return [
                  {
                    tenant_id: 'tenant-b',
                    owner_id: 'tenant-b',
                    livemode: false,
                    provider_customer_id: currentTenantB,
                  },
                ];
              }
              return [{ provider_customer_id: currentTenantB }];
            },
          };

          await hook(makeRecord('cc-b-1', 'tenant-b'), undefined, db);
          expect(env.fake.usage.at(-1)?.customerId).toBe('cus_b_old');

          // Advance 5 minutes and simulate another process replacing tenant-b -> cus_b_new
          currentTenantB = 'cus_b_new';
          clock.mockReturnValue(60_000_000 + 300_000);
          gateCheck = true;
          const startedPromise = new Promise<void>((r) => {
            checkStarted = r;
          });
          const pendingCheckCall = hook(makeRecord('cc-b-2', 'tenant-b'), undefined, db);
          await startedPromise;

          // Unrelated tenant-a purchases while tenant-b's change check is in flight
          await env.payments.billing.purchase(env.ctx, {
            description: 'Unrelated tenant A purchase',
            currency: 'usd',
            amount: 500,
          });
          releaseCheck();
          await pendingCheckCall;

          expect(env.fake.usage.at(-1)).toMatchObject({
            customerId: 'cus_b_new',
            identifier: 'plumbus-ai:cc-b-2',
          });
        } finally {
          clock.mockRestore();
        }
      }

      // 4. Gated pending-lookup eviction on runChangeCheck: caller arriving after change check
      //    does not join an older still-pending miss (Astra R3 #4 & Opus R3 #3)
      {
        const env = billingEnv();
        const hook = env.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          customerRevalidateMs: 5_000,
        });
        const clock = vi.spyOn(Date, 'now').mockReturnValue(70_000_000);
        try {
          let releaseOldLeader!: (rows: unknown[]) => void;
          let oldLeaderStarted!: () => void;
          let pendingCalls = 0;
          const db = {
            async execute(query: unknown) {
              const text = sqlTextOf(query);
              if (text.includes('updated_at >')) {
                return [
                  {
                    tenant_id: 'tenant-pending',
                    owner_id: 'tenant-pending',
                    livemode: false,
                    provider_customer_id: 'cus_pending_upgraded',
                  },
                ];
              }
              const chunks = (query as { queryChunks?: unknown[] } | null)?.queryChunks ?? [];
              if (chunks.includes('tenant-seed')) {
                return [{ provider_customer_id: 'cus_seed' }];
              }
              pendingCalls++;
              if (pendingCalls === 1) {
                oldLeaderStarted();
                return new Promise<unknown[]>((r) => {
                  releaseOldLeader = r;
                });
              }
              return [{ provider_customer_id: 'cus_pending_upgraded' }];
            },
          };

          // Seed cache so revalidate() triggers runChangeCheck on the next interval
          await hook(makeRecord('seed-1', 'tenant-seed'), undefined, db);

          // Start a cold lookup for tenant-pending and hold it in flight
          const leaderStarted = new Promise<void>((r) => {
            oldLeaderStarted = r;
          });
          const oldCall = hook(makeRecord('pend-old', 'tenant-pending'), undefined, db);
          await leaderStarted;

          // Advance past revalidateMs so another call triggers runChangeCheck while oldCall is STILL pending
          clock.mockReturnValue(70_000_000 + 5_000);
          await hook(makeRecord('pend-new', 'tenant-pending'), undefined, db);
          expect(env.fake.usage.at(-1)).toMatchObject({
            customerId: 'cus_pending_upgraded',
            identifier: 'plumbus-ai:pend-new',
          });
          // Now let the old leader resolve as a miss; it must NOT overwrite the newer cached positive entry
          releaseOldLeader([]);
          await oldCall;

          const lookupsBefore = pendingCalls;
          await hook(makeRecord('pend-verify', 'tenant-pending'), undefined, db);
          expect(pendingCalls).toBe(lookupsBefore);
          expect(env.fake.usage.at(-1)).toMatchObject({
            customerId: 'cus_pending_upgraded',
            identifier: 'plumbus-ai:pend-verify',
          });
        } finally {
          clock.mockRestore();
        }
      }

      // 5. Delayed resubmit and delayed waiter retry never overwrite a newer ordinary cache fill (Astra R3 #3)
      {
        const env = billingEnv();
        const hook = env.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          customerRevalidateMs: 0,
        });

        let releaseResubmitSend!: () => void;
        let resubmitSendStarted!: () => void;
        let blockFirstResubmit = true;
        const rawRecordUsage = env.fake.recordUsage;
        if (!rawRecordUsage) throw new Error('fake provider missing recordUsage');
        const originalRecordUsage = rawRecordUsage.bind(env.fake);
        const recordSpy = vi.spyOn(env.fake, 'recordUsage').mockImplementation(async (input) => {
          if (blockFirstResubmit && input.identifier.startsWith('plumbus-ai-resubmit:')) {
            blockFirstResubmit = false;
            resubmitSendStarted();
            await new Promise<void>((r) => {
              releaseResubmitSend = r;
            });
          }
          return originalRecordUsage(input);
        });
        try {
          let dbCustomer = 'cus_old_resubmit';
          let lookups = 0;
          const db = {
            async execute() {
              lookups++;
              return [{ provider_customer_id: dbCustomer }];
            },
          };

          const resubmitStarted = new Promise<void>((r) => {
            resubmitSendStarted = r;
          });
          const resubmitPromise = hook.resubmit(makeRecord('resub-1', 'tenant-r'), db);
          await resubmitStarted;

          // While resubmit is awaiting recordUsage, DB rotates and an ordinary bridge call populates the cache
          dbCustomer = 'cus_fresh_after_resubmit';
          await hook(makeRecord('fresh-1', 'tenant-r'), undefined, db);
          expect(env.fake.usage.at(-1)?.customerId).toBe('cus_fresh_after_resubmit');

          // Resubmit now finishes with the older id — must NOT overwrite cus_fresh_after_resubmit
          releaseResubmitSend();
          await resubmitPromise;

          const lookupsBefore = lookups;
          await hook(makeRecord('fresh-2', 'tenant-r'), undefined, db);
          expect(lookups).toBe(lookupsBefore);
          expect(env.fake.usage.at(-1)).toMatchObject({
            customerId: 'cus_fresh_after_resubmit',
            identifier: 'plumbus-ai:fresh-2',
          });
        } finally {
          recordSpy.mockRestore();
        }
      }

      // 6. Cross-DB isolation even when ONLY DB B has ever used the bridge (Astra R4 #1)
      {
        const env = billingEnv();
        await subscribed(env, 'team', 1);
        const hook = env.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          customerRevalidateMs: 0,
        });
        const [initialRow] = await env.data.PaymentBillingCustomer.findMany({});
        const sharedOldId = initialRow.providerCustomerId as string;
        let dbBLookups = 0;
        const dbBOnly = {
          async execute() {
            dbBLookups++;
            return [{ provider_customer_id: sharedOldId }];
          },
        };
        // Only DB B uses the bridge (DB A never calls hook)
        await hook(makeRecord('only-b-1', 'tenant-a'), undefined, dbBOnly);
        expect(dbBLookups).toBe(1);

        // DB A replaces its lost customer -> must evict (never write DB A's new id into DB B)
        env.fake.customers.delete(sharedOldId);
        await env.payments.billing.purchase(env.ctx, {
          description: 'Replace on unseen DB A',
          currency: 'usd',
          amount: 500,
        });
        await hook(makeRecord('only-b-2', 'tenant-a'), undefined, dbBOnly);
        expect(dbBLookups).toBe(2);
        expect(env.fake.usage.at(-1)).toMatchObject({
          customerId: sharedOldId,
          identifier: 'plumbus-ai:only-b-2',
        });
      }

      // 7. Change check advances epoch even for uncached owners so delayed resubmit cannot restore old id (Astra R4 #2)
      {
        const env = billingEnv();
        const hook = env.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          customerRevalidateMs: 5_000,
        });
        const clock = vi.spyOn(Date, 'now').mockReturnValue(80_000_000);
        let releaseResubmit!: () => void;
        let resubmitStarted!: () => void;
        let blockResubmit = true;
        const rawRecordUsage = env.fake.recordUsage;
        if (!rawRecordUsage) throw new Error('fake provider missing recordUsage');
        const origRecord = rawRecordUsage.bind(env.fake);
        const spy = vi.spyOn(env.fake, 'recordUsage').mockImplementation(async (input) => {
          if (blockResubmit && input.identifier.startsWith('plumbus-ai-resubmit:')) {
            blockResubmit = false;
            resubmitStarted();
            await new Promise<void>((r) => {
              releaseResubmit = r;
            });
          }
          return origRecord(input);
        });
        try {
          let currentUncached = 'cus_uncached_old';
          const db = {
            async execute(query: unknown) {
              const text = sqlTextOf(query);
              if (text.includes('updated_at >')) {
                return [
                  {
                    tenant_id: 'tenant-u',
                    owner_id: 'tenant-u',
                    livemode: false,
                    provider_customer_id: 'cus_uncached_new',
                  },
                ];
              }
              const chunks = (query as { queryChunks?: unknown[] } | null)?.queryChunks ?? [];
              if (chunks.includes('tenant-seed-u')) {
                return [{ provider_customer_id: 'cus_seed_u' }];
              }
              return [{ provider_customer_id: currentUncached }];
            },
          };
          // Seed another tenant so revalidate() runs change checks
          await hook(makeRecord('seed-u', 'tenant-seed-u'), undefined, db);

          const started = new Promise<void>((r) => {
            resubmitStarted = r;
          });
          const resubmitPromise = hook.resubmit(makeRecord('resub-u', 'tenant-u'), db);
          await started;

          // Change check runs for uncached tenant-u while resubmit is in flight
          currentUncached = 'cus_uncached_new';
          clock.mockReturnValue(80_000_000 + 5_000);
          await hook(makeRecord('seed-u-2', 'tenant-seed-u'), undefined, db);

          // Now delayed resubmit finishes with old id — must NOT cache cus_uncached_old
          releaseResubmit();
          await resubmitPromise;

          await hook(makeRecord('verify-u', 'tenant-u'), undefined, db);
          expect(env.fake.usage.at(-1)).toMatchObject({
            customerId: 'cus_uncached_new',
            identifier: 'plumbus-ai:verify-u',
          });
        } finally {
          spy.mockRestore();
          clock.mockRestore();
        }
      }

      // 8. Epoch pruning raises prunedFloor so 1,050 unrelated misses cannot resurrect an invalidated lookup (Astra R4 #3 & Opus R4 #2)
      {
        const env = billingEnv();
        const hook = env.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          customerCacheMaxEntries: 1,
          customerRevalidateMs: 0,
        });
        let releaseOldMiss!: (rows: unknown[]) => void;
        let oldMissStarted!: () => void;
        let tenantALookups = 0;
        const db = {
          async execute(query: unknown) {
            const chunks = (query as { queryChunks?: unknown[] } | null)?.queryChunks ?? [];
            if (chunks.includes('tenant-a')) {
              tenantALookups++;
              if (tenantALookups === 1) {
                oldMissStarted();
                return new Promise<unknown[]>((r) => {
                  releaseOldMiss = r;
                });
              }
              const rows = await env.data.PaymentBillingCustomer.findMany({});
              return rows.map((r: any) => ({ provider_customer_id: r.providerCustomerId }));
            }
            return [];
          },
        };
        const missGate = new Promise<void>((r) => {
          oldMissStarted = r;
        });
        const oldMissCall = hook(makeRecord('prune-old', 'tenant-a'), undefined, db);
        await missGate;

        // Purchase upgrades tenant-a in-process
        await env.payments.billing.purchase(env.ctx, {
          description: 'Upgrade tenant-a',
          currency: 'usd',
          amount: 500,
        });
        // Process >1,024 unrelated misses to trigger keyEpoch pruning
        for (let i = 0; i < 1_050; i++) {
          await hook(makeRecord(`prune-noise-${i}`, `tenant-noise-${i}`), undefined, db);
        }
        // Release the invalidated initial miss — prunedFloor must reject caching it
        releaseOldMiss([]);
        await oldMissCall;

        await hook(makeRecord('prune-paid', 'tenant-a'), undefined, db);
        const [saved] = await env.data.PaymentBillingCustomer.findMany({});
        expect(env.fake.usage.at(-1)).toMatchObject({
          customerId: saved.providerCustomerId,
          identifier: 'plumbus-ai:prune-paid',
        });
      }

      // 9. Pending cold lookup is included in revalidation eligibility so cross-process upgrades are not delayed (Astra R5 #1)
      {
        const env = billingEnv();
        const hook = env.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          customerRevalidateMs: 5_000,
        });
        const clock = vi.spyOn(Date, 'now').mockReturnValue(90_000_000);
        try {
          let releaseColdMiss!: (rows: unknown[]) => void;
          let coldMissStarted!: () => void;
          let upgraded = false;
          let coldQueries = 0;
          const db = {
            async execute(query: unknown) {
              const text = sqlTextOf(query);
              if (text.includes('updated_at >')) {
                return upgraded
                  ? [
                      {
                        tenant_id: 'tenant-pend',
                        owner_id: 'tenant-pend',
                        livemode: false,
                        provider_customer_id: 'cus_pend_upgraded',
                      },
                    ]
                  : [];
              }
              coldQueries++;
              if (coldQueries === 1) {
                coldMissStarted();
                return new Promise<unknown[]>((r) => {
                  releaseColdMiss = r;
                });
              }
              return upgraded ? [{ provider_customer_id: 'cus_pend_upgraded' }] : [];
            },
          };

          const started = new Promise<void>((r) => {
            coldMissStarted = r;
          });
          const p1 = hook(makeRecord('pend-1', 'tenant-pend'), undefined, db);
          await started;

          // Another process upgrades tenant-pend while cold miss is still pending
          upgraded = true;
          clock.mockReturnValue(90_000_000 + 6_000);
          const p2 = hook(makeRecord('pend-2', 'tenant-pend'), undefined, db);
          releaseColdMiss([]);
          await Promise.all([p1, p2]);

          clock.mockReturnValue(90_000_000 + 9_500);
          await hook(makeRecord('pend-3', 'tenant-pend'), undefined, db);

          expect(
            env.fake.usage.some(
              (u) => u.customerId === 'cus_pend_upgraded' && u.identifier === 'plumbus-ai:pend-2',
            ),
          ).toBe(true);
          expect(
            env.fake.usage.some(
              (u) => u.customerId === 'cus_pend_upgraded' && u.identifier === 'plumbus-ai:pend-3',
            ),
          ).toBe(true);
        } finally {
          clock.mockRestore();
        }
      }

      // 10. Coalesced callers re-resolve when their in-flight positive lookup is invalidated by replacement (Astra R5 #2)
      {
        const env = billingEnv();
        await subscribed(env, 'team', 1);
        const hook = env.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          customerRevalidateMs: 0,
        });
        const [initialRow] = await env.data.PaymentBillingCustomer.findMany({});
        const oldId = initialRow.providerCustomerId as string;

        let releaseLeader!: (rows: unknown[]) => void;
        let leaderStarted!: () => void;
        let lookups = 0;
        const db = {
          async execute() {
            lookups++;
            if (lookups === 1) {
              leaderStarted();
              return new Promise<unknown[]>((r) => {
                releaseLeader = r;
              });
            }
            const rows = await env.data.PaymentBillingCustomer.findMany({});
            return rows.map((r: any) => ({ provider_customer_id: r.providerCustomerId }));
          },
        };

        const started = new Promise<void>((r) => {
          leaderStarted = r;
        });
        const p1 = hook(makeRecord('coal-inv-1', 'tenant-a'), undefined, db);
        await started;
        const p2 = hook(makeRecord('coal-inv-2', 'tenant-a'), undefined, db);
        const p3 = hook(makeRecord('coal-inv-3', 'tenant-a'), undefined, db);
        const p4 = hook(makeRecord('coal-inv-4', 'tenant-a'), undefined, db);
        await Promise.resolve();

        // Replace lost customer while all 4 callers are waiting on the old lookup
        env.fake.customers.delete(oldId);
        await env.payments.billing.purchase(env.ctx, {
          description: 'Replace while coalesced',
          currency: 'usd',
          amount: 500,
        });
        const [replacedRow] = await env.data.PaymentBillingCustomer.findMany({});
        const newId = replacedRow.providerCustomerId as string;
        expect(newId).not.toBe(oldId);

        // Release old lookup returning obsolete id -> all 4 callers must re-resolve to newId
        releaseLeader([{ provider_customer_id: oldId }]);
        await Promise.all([p1, p2, p3, p4]);

        for (const n of [1, 2, 3, 4]) {
          expect(
            env.fake.usage.some(
              (u) => u.customerId === newId && u.identifier === `plumbus-ai:coal-inv-${n}`,
            ),
          ).toBe(true);
        }
        expect(env.fake.usage.some((u) => u.customerId === oldId)).toBe(false);
      }

      // 11. Malformed leader response lets joined waiters retry independently (Astra R5 #3)
      {
        const env = billingEnv();
        const hook = env.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          customerRevalidateMs: 0,
        });
        let releaseMalformed!: (res: unknown) => void;
        let malformedStarted!: () => void;
        let calls = 0;
        const db = {
          async execute() {
            calls++;
            if (calls === 1) {
              malformedStarted();
              return new Promise<unknown>((r) => {
                releaseMalformed = r;
              });
            }
            return [{ provider_customer_id: 'cus_valid_after_malformed' }];
          },
        };

        const started = new Promise<void>((r) => {
          malformedStarted = r;
        });
        const leader = hook(makeRecord('malf-0', 'tenant-malf'), undefined, db);
        await started;
        const waiters = Array.from({ length: 9 }, (_, i) =>
          hook(makeRecord(`malf-${i + 1}`, 'tenant-malf'), undefined, db),
        );
        await Promise.resolve();
        releaseMalformed({ badShape: true });
        await Promise.all([leader, ...waiters]);

        expect(
          env.fake.usage.filter((u) => u.customerId === 'cus_valid_after_malformed'),
        ).toHaveLength(9);
      }

      // 12. Independent retry re-resolves when invalidated mid-retry, tracks pending retries for
      //     revalidation, and successful cache-off lookups never invalidate their own waiters (Astra R6 #1–#3 & Opus R6 #1)
      {
        // 12a. Cache-off: 50 concurrent paid calls issue exactly 1 DB query (waiters not self-invalidated)
        const envOff = billingEnv();
        const hookOff = envOff.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          customerCacheTtlMs: 0,
          customerRevalidateMs: 0,
        });
        let releasePaid!: (rows: unknown[]) => void;
        let paidStarted!: () => void;
        let offQueries = 0;
        const offDb = {
          async execute() {
            offQueries++;
            if (offQueries === 1) {
              paidStarted();
              return new Promise<unknown[]>((r) => {
                releasePaid = r;
              });
            }
            throw new Error('unexpected second query when first succeeded');
          },
        };
        const pStarted = new Promise<void>((r) => {
          paidStarted = r;
        });
        const burst = Array.from({ length: 50 }, (_, i) =>
          hookOff(makeRecord(`off-burst-${i}`, 'tenant-off-burst'), undefined, offDb),
        );
        await pStarted;
        releasePaid([{ provider_customer_id: 'cus_off_burst' }]);
        await Promise.all(burst);
        expect(offQueries).toBe(1);
        expect(envOff.fake.usage.filter((u) => u.customerId === 'cus_off_burst')).toHaveLength(50);

        // 12b. Independent waiter retry invalidated mid-flight re-resolves to the new id
        const envRetry = billingEnv();
        await subscribed(envRetry, 'team', 1);
        const hookRetry = envRetry.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          customerRevalidateMs: 0,
        });
        const [origRow] = await envRetry.data.PaymentBillingCustomer.findMany({});
        const origId = origRow.providerCustomerId as string;

        let releaseMalformedLeader!: (res: unknown) => void;
        let malformedLeaderStarted!: () => void;
        let releaseRetryQuery!: (rows: unknown[]) => void;
        let retryQueryStarted!: () => void;
        let retryCallCount = 0;
        const retryDb = {
          async execute() {
            retryCallCount++;
            if (retryCallCount === 1) {
              malformedLeaderStarted();
              return new Promise<unknown>((r) => {
                releaseMalformedLeader = r;
              });
            }
            if (retryCallCount === 2) {
              retryQueryStarted();
              return new Promise<unknown[]>((r) => {
                releaseRetryQuery = r;
              });
            }
            const rows = await envRetry.data.PaymentBillingCustomer.findMany({});
            return rows.map((r: any) => ({ provider_customer_id: r.providerCustomerId }));
          },
        };
        const mStart = new Promise<void>((r) => {
          malformedLeaderStarted = r;
        });
        const rStart = new Promise<void>((r) => {
          retryQueryStarted = r;
        });
        const leadCall = hookRetry(makeRecord('r6-lead', 'tenant-a'), undefined, retryDb);
        await mStart;
        const waitCall = hookRetry(makeRecord('r6-wait', 'tenant-a'), undefined, retryDb);
        await Promise.resolve();
        releaseMalformedLeader({ bad: true });
        await rStart;

        // Replace customer while waiter's independent retry is still in flight
        envRetry.fake.customers.delete(origId);
        await envRetry.payments.billing.purchase(envRetry.ctx, {
          description: 'Replace during retry',
          currency: 'usd',
          amount: 500,
        });
        const [newRow] = await envRetry.data.PaymentBillingCustomer.findMany({});
        const newId = newRow.providerCustomerId as string;
        releaseRetryQuery([{ provider_customer_id: origId }]);
        await Promise.all([leadCall, waitCall]);

        expect(envRetry.fake.usage.some((u) => u.customerId === origId)).toBe(false);
        expect(
          envRetry.fake.usage.some(
            (u) => u.customerId === newId && u.identifier === 'plumbus-ai:r6-wait',
          ),
        ).toBe(true);

        // 12c. Pending independent retry counts for revalidation eligibility (checkedAt not reset)
        const envPend = billingEnv();
        const hookPend = envPend.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          customerRevalidateMs: 5_000,
        });
        const clock = vi.spyOn(Date, 'now').mockReturnValue(95_000_000);
        try {
          let releaseBadLead!: (res: unknown) => void;
          let badLeadStarted!: () => void;
          let releaseDelayedRetry!: (rows: unknown[]) => void;
          let delayedRetryStarted!: () => void;
          let upgraded = false;
          let pendQueries = 0;
          const pendDb = {
            async execute(query: unknown) {
              const text = sqlTextOf(query);
              if (text.includes('updated_at >')) {
                return upgraded
                  ? [
                      {
                        tenant_id: 'tenant-rp',
                        owner_id: 'tenant-rp',
                        livemode: false,
                        provider_customer_id: 'cus_rp_new',
                      },
                    ]
                  : [];
              }
              const chunks = (query as { queryChunks?: unknown[] } | null)?.queryChunks ?? [];
              if (chunks.includes('tenant-other')) return [];
              pendQueries++;
              if (pendQueries === 1) {
                badLeadStarted();
                return new Promise<unknown>((r) => {
                  releaseBadLead = r;
                });
              }
              if (pendQueries === 2) {
                delayedRetryStarted();
                return new Promise<unknown[]>((r) => {
                  releaseDelayedRetry = r;
                });
              }
              return upgraded ? [{ provider_customer_id: 'cus_rp_new' }] : [];
            },
          };
          const blStart = new Promise<void>((r) => {
            badLeadStarted = r;
          });
          const drStart = new Promise<void>((r) => {
            delayedRetryStarted = r;
          });
          const pLead = hookPend(makeRecord('rp-0', 'tenant-rp'), undefined, pendDb);
          await blStart;
          const pWait = hookPend(makeRecord('rp-1', 'tenant-rp'), undefined, pendDb);
          await Promise.resolve();
          releaseBadLead({ bad: true });
          await drStart;

          // Cross-process upgrade happens while independent retry is still pending
          upgraded = true;
          clock.mockReturnValue(95_000_000 + 6_000);
          // Unrelated call triggers revalidation because pendingLookups > 0
          await hookPend(makeRecord('rp-other', 'tenant-other'), undefined, pendDb);
          releaseDelayedRetry([]);
          await Promise.all([pLead, pWait]);

          clock.mockReturnValue(95_000_000 + 9_500);
          await hookPend(makeRecord('rp-2', 'tenant-rp'), undefined, pendDb);
          expect(
            envPend.fake.usage.some(
              (u) => u.customerId === 'cus_rp_new' && u.identifier === 'plumbus-ai:rp-2',
            ),
          ).toBe(true);
        } finally {
          clock.mockRestore();
        }
      }

      // 13. Cache-off sibling retries do not self-invalidate, leader checks epoch after await,
      //     and pending provider-error retry / resubmit count toward revalidation (Astra R7 #1-#2 & Opus R7 #1)
      {
        // 13a. Cache-off: 50 concurrent calls with malformed leader issue exactly 50 queries (1 + 49 retries),
        //      and every waiter meters cleanly even if any extra query throws.
        const envOffRetry = billingEnv();
        const hookOffRetry = envOffRetry.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          customerCacheTtlMs: 0,
          customerRevalidateMs: 0,
        });
        let releaseMalformed!: (res: unknown) => void;
        let malformedStarted!: () => void;
        let queries = 0;
        const offRetryDb = {
          async execute() {
            queries++;
            if (queries === 1) {
              malformedStarted();
              return new Promise<unknown>((r) => {
                releaseMalformed = r;
              });
            }
            if (queries > 50) {
              throw new Error(`unexpected extra query #${queries}`);
            }
            return [{ provider_customer_id: 'cus_off_retry' }];
          },
        };
        const mGate = new Promise<void>((r) => {
          malformedStarted = r;
        });
        const burst = Array.from({ length: 50 }, (_, i) =>
          hookOffRetry(makeRecord(`off-r-${i}`, 'tenant-off-r'), undefined, offRetryDb),
        );
        await mGate;
        releaseMalformed({ bad: true });
        await Promise.all(burst);
        expect(queries).toBe(50);
        expect(envOffRetry.fake.usage.filter((u) => u.customerId === 'cus_off_retry')).toHaveLength(
          49,
        );

        // 13b. Leader re-resolves when a change check completes between cache fill and dispatch
        //      (both 1-microtask and 5-microtask gaps, covering Astra R7 #1, Opus R8 #1, and Astra R8 #1)
        for (const delayTicks of [1, 5]) {
          const envLead = billingEnv();
          const hookLead = envLead.payments.billing.aiUsageBridge({
            meter: 'aiTokens',
            value: 'tokens',
            customerRevalidateMs: 5_000,
          });
          const leadClock = vi.spyOn(Date, 'now').mockReturnValue(98_000_000);
          try {
            let releaseLeadLookup!: (rows: unknown[]) => void;
            let leadLookupStarted!: () => void;
            let releaseChangeCheck!: (rows: unknown[]) => void;
            let changeCheckStarted!: () => void;
            let targetLookups = 0;
            const leadDb = {
              async execute(query: unknown) {
                const text = sqlTextOf(query);
                if (text.includes('updated_at >')) {
                  changeCheckStarted();
                  return new Promise<unknown[]>((r) => {
                    releaseChangeCheck = r;
                  });
                }
                const chunks = (query as { queryChunks?: unknown[] } | null)?.queryChunks ?? [];
                if (chunks.includes('tenant-lead-seed')) {
                  return [{ provider_customer_id: 'cus_lead_seed' }];
                }
                targetLookups++;
                if (targetLookups === 1) {
                  leadLookupStarted();
                  return new Promise<unknown[]>((r) => {
                    releaseLeadLookup = r;
                  });
                }
                return [{ provider_customer_id: 'cus_lead_new' }];
              },
            };
            await hookLead(makeRecord('lead-seed', 'tenant-lead-seed'), undefined, leadDb);
            const ls = new Promise<void>((r) => {
              leadLookupStarted = r;
            });
            const leadCall = hookLead(
              makeRecord(`lead-${delayTicks}`, 'tenant-lead'),
              undefined,
              leadDb,
            );
            await ls;

            // Trigger a change check while leadCall's lookup is in flight
            const cs = new Promise<void>((r) => {
              changeCheckStarted = r;
            });
            leadClock.mockReturnValue(98_000_000 + 5_000);
            const checkCaller = hookLead(
              makeRecord('lead-seed-2', 'tenant-lead-seed'),
              undefined,
              leadDb,
            );
            await cs;

            // Release leader lookup first, then wait `delayTicks` microtasks before completing
            // the change check so it lands after cache fill (1 tick) and across the async return
            // boundary (5 ticks).
            releaseLeadLookup([{ provider_customer_id: 'cus_lead_old' }]);
            for (let t = 0; t < delayTicks; t++) {
              await Promise.resolve();
            }
            releaseChangeCheck([
              {
                tenant_id: 'tenant-lead',
                owner_id: 'tenant-lead',
                livemode: false,
                provider_customer_id: 'cus_lead_new',
              },
            ]);
            await Promise.all([leadCall, checkCaller]);

            expect(envLead.fake.usage.some((u) => u.customerId === 'cus_lead_old')).toBe(false);
            expect(
              envLead.fake.usage.some(
                (u) =>
                  u.customerId === 'cus_lead_new' &&
                  u.identifier === `plumbus-ai:lead-${delayTicks}`,
              ),
            ).toBe(true);
          } finally {
            leadClock.mockRestore();
          }
        }

        // 13c. Pending resubmit keeps revalidation eligible so unrelated call does not reset checkedAt
        const envResub = billingEnv();
        const hookResub = envResub.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          customerRevalidateMs: 5_000,
        });
        const resubClock = vi.spyOn(Date, 'now').mockReturnValue(99_000_000);
        let releaseResubSend!: () => void;
        let resubSendStarted!: () => void;
        const rawRecordUsage = envResub.fake.recordUsage;
        if (!rawRecordUsage) throw new Error('fake provider missing recordUsage');
        const origRecord = rawRecordUsage.bind(envResub.fake);
        let interceptResub = true;
        const resubSpy = vi
          .spyOn(envResub.fake, 'recordUsage')
          .mockImplementation(async (input) => {
            if (interceptResub && input.identifier.startsWith('plumbus-ai-resubmit:')) {
              interceptResub = false;
              resubSendStarted();
              await new Promise<void>((r) => {
                releaseResubSend = r;
              });
            }
            return origRecord(input);
          });
        try {
          let currentId = 'cus_resub_old';
          const resubDb = {
            async execute(query: unknown) {
              const text = sqlTextOf(query);
              if (text.includes('updated_at >')) {
                return [
                  {
                    tenant_id: 'tenant-resub-pend',
                    owner_id: 'tenant-resub-pend',
                    livemode: false,
                    provider_customer_id: 'cus_resub_new',
                  },
                ];
              }
              const chunks = (query as { queryChunks?: unknown[] } | null)?.queryChunks ?? [];
              if (chunks.includes('tenant-unrelated')) return [];
              return [{ provider_customer_id: currentId }];
            },
          };
          const rs = new Promise<void>((r) => {
            resubSendStarted = r;
          });
          const resubCall = hookResub.resubmit(
            makeRecord('resub-pend-1', 'tenant-resub-pend'),
            resubDb,
          );
          await rs;

          // Unrelated call after revalidateMs must run change check (NOT reset checkedAt)
          currentId = 'cus_resub_new';
          resubClock.mockReturnValue(99_000_000 + 6_000);
          await hookResub(makeRecord('resub-unrel', 'tenant-unrelated'), undefined, resubDb);

          // Delayed resubmit finishes — its obsolete id must NOT overwrite/populate the cache
          releaseResubSend();
          await resubCall;

          await hookResub(makeRecord('resub-verify', 'tenant-resub-pend'), undefined, resubDb);
          expect(envResub.fake.usage.at(-1)).toMatchObject({
            customerId: 'cus_resub_new',
            identifier: 'plumbus-ai:resub-verify',
          });
        } finally {
          resubSpy.mockRestore();
          resubClock.mockRestore();
        }

        // 13d. Resubmit re-resolves invalidated lookup BEFORE dispatching recordUsage (Astra R8 #2)
        {
          const envResubInv = billingEnv();
          const hookResubInv = envResubInv.payments.billing.aiUsageBridge({
            meter: 'aiTokens',
            value: 'tokens',
            customerRevalidateMs: 5_000,
          });
          const invClock = vi.spyOn(Date, 'now').mockReturnValue(101_000_000);
          try {
            let releaseLookup!: (rows: unknown[]) => void;
            let lookupStarted!: () => void;
            let lookups = 0;
            const invDb = {
              async execute(query: unknown) {
                const text = sqlTextOf(query);
                if (text.includes('updated_at >')) {
                  return [
                    {
                      tenant_id: 'tenant-resub-inv',
                      owner_id: 'tenant-resub-inv',
                      livemode: false,
                      provider_customer_id: 'cus_resub_inv_new',
                    },
                  ];
                }
                const chunks = (query as { queryChunks?: unknown[] } | null)?.queryChunks ?? [];
                if (chunks.includes('tenant-resub-other')) return [];
                lookups++;
                if (lookups === 1) {
                  lookupStarted();
                  return new Promise<unknown[]>((r) => {
                    releaseLookup = r;
                  });
                }
                return [{ provider_customer_id: 'cus_resub_inv_new' }];
              },
            };
            const gate = new Promise<void>((r) => {
              lookupStarted = r;
            });
            const call = hookResubInv.resubmit(
              makeRecord('resub-inv-1', 'tenant-resub-inv'),
              invDb,
            );
            await gate;

            invClock.mockReturnValue(101_000_000 + 6_000);
            await hookResubInv(
              makeRecord('resub-inv-other', 'tenant-resub-other'),
              undefined,
              invDb,
            );

            releaseLookup([{ provider_customer_id: 'cus_resub_inv_old' }]);
            const out = await call;
            expect(out.customerId).toBe('cus_resub_inv_new');
            expect(envResubInv.fake.usage.some((u) => u.customerId === 'cus_resub_inv_old')).toBe(
              false,
            );
            expect(
              envResubInv.fake.usage.some(
                (u) =>
                  u.customerId === 'cus_resub_inv_new' &&
                  u.identifier === 'plumbus-ai-resubmit:cus_resub_inv_new:resub-inv-1',
              ),
            ).toBe(true);
          } finally {
            invClock.mockRestore();
          }
        }

        // 13e. Pending provider-error retry keeps revalidation eligible AND re-resolves before
        //      dispatching send() (Astra R8 #2 & Opus R8 #2)
        {
          const envErr = billingEnv();
          const hookErr = envErr.payments.billing.aiUsageBridge({
            meter: 'aiTokens',
            value: 'tokens',
            customerRevalidateMs: 5_000,
          });
          const errClock = vi.spyOn(Date, 'now').mockReturnValue(102_000_000);
          const rawErrRecord = envErr.fake.recordUsage;
          if (!rawErrRecord) throw new Error('fake provider missing recordUsage');
          const origErrRecord = rawErrRecord.bind(envErr.fake);
          let failMissingOnce = true;
          const errSpy = vi.spyOn(envErr.fake, 'recordUsage').mockImplementation(async (input) => {
            if (failMissingOnce && input.customerId === 'cus_missing_initial') {
              failMissingOnce = false;
              throw new PlumbusError(ErrorCode.Conflict, 'No such customer', {
                reason: 'payments_provider_customer_missing',
              });
            }
            return origErrRecord(input);
          });
          try {
            let releaseRetryLookup!: (rows: unknown[]) => void;
            let retryLookupStarted!: () => void;
            let errLookups = 0;
            const errDb = {
              async execute(query: unknown) {
                const text = sqlTextOf(query);
                if (text.includes('updated_at >')) {
                  return [
                    {
                      tenant_id: 'tenant-err-retry',
                      owner_id: 'tenant-err-retry',
                      livemode: false,
                      provider_customer_id: 'cus_err_newest',
                    },
                  ];
                }
                const chunks = (query as { queryChunks?: unknown[] } | null)?.queryChunks ?? [];
                if (chunks.includes('tenant-err-other')) return [];
                errLookups++;
                if (errLookups === 1) {
                  return [{ provider_customer_id: 'cus_missing_initial' }];
                }
                if (errLookups === 2) {
                  retryLookupStarted();
                  return new Promise<unknown[]>((r) => {
                    releaseRetryLookup = r;
                  });
                }
                return [{ provider_customer_id: 'cus_err_newest' }];
              },
            };
            const rls = new Promise<void>((r) => {
              retryLookupStarted = r;
            });
            const errCall = hookErr(
              makeRecord('err-retry-1', 'tenant-err-retry'),
              undefined,
              errDb,
            );
            await rls;

            // Unrelated call after revalidateMs runs change check because pendingLookups > 0
            errClock.mockReturnValue(102_000_000 + 6_000);
            await hookErr(makeRecord('err-other', 'tenant-err-other'), undefined, errDb);

            // Release stale retry lookup -> must re-resolve to cus_err_newest BEFORE send()
            releaseRetryLookup([{ provider_customer_id: 'cus_err_stale' }]);
            await errCall;

            expect(envErr.fake.usage.some((u) => u.customerId === 'cus_err_stale')).toBe(false);
            expect(
              envErr.fake.usage.some(
                (u) =>
                  u.customerId === 'cus_err_newest' && u.identifier === 'plumbus-ai:err-retry-1',
              ),
            ).toBe(true);
          } finally {
            errSpy.mockRestore();
            errClock.mockRestore();
          }
        }
        // 14a. Concurrent cold lookup caching stale old id (or miss) during resubmit/retry
        //      must NOT override the fresh DB row read by resubmit/retry (Opus R9 #1)
        for (const staleKind of ['old-id', 'miss'] as const) {
          const envResubRace = billingEnv();
          const hookResubRace = envResubRace.payments.billing.aiUsageBridge({
            meter: 'aiTokens',
            value: 'tokens',
            customerRevalidateMs: 0,
          });
          let releaseResubRead!: (rows: unknown[]) => void;
          let resubReadStarted!: () => void;
          let releaseColdRead!: (rows: unknown[]) => void;
          let coldReadStarted!: () => void;
          let calls = 0;
          const raceDb = {
            async execute() {
              calls++;
              if (calls === 1) {
                resubReadStarted();
                return new Promise<unknown[]>((r) => {
                  releaseResubRead = r;
                });
              }
              if (calls === 2) {
                coldReadStarted();
                return new Promise<unknown[]>((r) => {
                  releaseColdRead = r;
                });
              }
              return [{ provider_customer_id: 'cus_fresh_db_row' }];
            },
          };
          const r1 = new Promise<void>((r) => {
            resubReadStarted = r;
          });
          const r2 = new Promise<void>((r) => {
            coldReadStarted = r;
          });
          const resubPromise = hookResubRace.resubmit(
            makeRecord(`race-resub-${staleKind}`, 'tenant-race'),
            raceDb,
            { rejectedCustomerId: 'cus_rejected_old' },
          );
          await r1;
          const coldPromise = hookResubRace(
            makeRecord(`race-cold-${staleKind}`, 'tenant-race'),
            undefined,
            raceDb,
          );
          await r2;

          releaseColdRead(
            staleKind === 'old-id' ? [{ provider_customer_id: 'cus_rejected_old' }] : [],
          );
          await coldPromise;
          releaseResubRead([{ provider_customer_id: 'cus_fresh_db_row' }]);
          const out = await resubPromise;
          expect(out).toMatchObject({
            status: 'resubmitted',
            customerId: 'cus_fresh_db_row',
          });
        }

        // Provider-error retry with stale concurrent cache fill
        {
          const envRetryRace = billingEnv();
          const hookRetryRace = envRetryRace.payments.billing.aiUsageBridge({
            meter: 'aiTokens',
            value: 'tokens',
            customerRevalidateMs: 0,
          });
          const rawRec = envRetryRace.fake.recordUsage;
          if (!rawRec) throw new Error('fake provider missing recordUsage');
          const origRec = rawRec.bind(envRetryRace.fake);
          let failOnce = true;
          const spy = vi
            .spyOn(envRetryRace.fake, 'recordUsage')
            .mockImplementation(async (inpt) => {
              if (failOnce && inpt.customerId === 'cus_gone') {
                failOnce = false;
                throw new PlumbusError(ErrorCode.Conflict, 'No such customer', {
                  reason: 'payments_provider_customer_missing',
                });
              }
              return origRec(inpt);
            });
          try {
            let releaseRetryRead!: (rows: unknown[]) => void;
            let retryReadStarted!: () => void;
            let releaseCold!: (rows: unknown[]) => void;
            let coldStarted!: () => void;
            let q = 0;
            const raceDb = {
              async execute() {
                q++;
                if (q === 1) return [{ provider_customer_id: 'cus_gone' }];
                if (q === 2) {
                  retryReadStarted();
                  return new Promise<unknown[]>((r) => {
                    releaseRetryRead = r;
                  });
                }
                if (q === 3) {
                  coldStarted();
                  return new Promise<unknown[]>((r) => {
                    releaseCold = r;
                  });
                }
                return [{ provider_customer_id: 'cus_retry_fresh' }];
              },
            };
            const g1 = new Promise<void>((r) => {
              retryReadStarted = r;
            });
            const g2 = new Promise<void>((r) => {
              coldStarted = r;
            });
            const retryCall = hookRetryRace(
              makeRecord('retry-race-1', 'tenant-retry-race'),
              undefined,
              raceDb,
            );
            await g1;
            const coldCall = hookRetryRace(
              makeRecord('retry-race-cold', 'tenant-retry-race'),
              undefined,
              raceDb,
            );
            await g2;
            releaseCold([{ provider_customer_id: 'cus_gone' }]);
            await coldCall.catch(() => {});
            releaseRetryRead([{ provider_customer_id: 'cus_retry_fresh' }]);
            await retryCall;
            expect(
              envRetryRace.fake.usage.some(
                (u) =>
                  u.customerId === 'cus_retry_fresh' && u.identifier === 'plumbus-ai:retry-race-1',
              ),
            ).toBe(true);
          } finally {
            spy.mockRestore();
          }
        }

        // 14b. Fallback lookup invalidated by replacement re-resolves cleanly across
        //      leader, and exhausting all bounded attempts fails closed with
        //      `payments_usage_customer_invalidated` instead of sending a stale id (Astra R9 #1)
        {
          const envMulti = billingEnv();
          await subscribed(envMulti, 'team', 1);
          const hookMulti = envMulti.payments.billing.aiUsageBridge({
            meter: 'aiTokens',
            value: 'tokens',
            customerRevalidateMs: 0,
          });
          const [row0] = await envMulti.data.PaymentBillingCustomer.findMany({});
          const id0 = row0.providerCustomerId as string;

          let releaseAttempt!: (rows: unknown[]) => void;
          let attemptStarted!: () => void;
          let attemptCount = 0;
          const multiDb = {
            async execute() {
              attemptCount++;
              if (attemptCount <= 2) {
                attemptStarted();
                return new Promise<unknown[]>((r) => {
                  releaseAttempt = r;
                });
              }
              const rows = await envMulti.data.PaymentBillingCustomer.findMany({});
              return rows.map((r: any) => ({ provider_customer_id: r.providerCustomerId }));
            },
          };

          let gate = new Promise<void>((r) => {
            attemptStarted = r;
          });
          const call = hookMulti(makeRecord('multi-inv-1', 'tenant-a'), undefined, multiDb);
          await gate;
          // Invalidation #1 (actual customer replacement #1 while lookup #1 is pending)
          envMulti.fake.customers.delete(id0);
          await envMulti.payments.billing.purchase(envMulti.ctx, {
            description: 'First replacement during lookup',
            currency: 'usd',
            amount: 100,
          });
          const [row1] = await envMulti.data.PaymentBillingCustomer.findMany({});
          const id1 = row1.providerCustomerId as string;
          expect(id1).not.toBe(id0);
          gate = new Promise<void>((r) => {
            attemptStarted = r;
          });
          releaseAttempt([{ provider_customer_id: id0 }]);
          await gate;
          // Invalidation #2 (actual replacement #2 while fallback lookup #2 is pending)
          envMulti.fake.customers.delete(id1);
          await envMulti.payments.billing.purchase(envMulti.ctx, {
            description: 'Actual replacement during fallback',
            currency: 'usd',
            amount: 200,
          });
          const [rowNew] = await envMulti.data.PaymentBillingCustomer.findMany({});
          const idNew = rowNew.providerCustomerId as string;
          expect(idNew).not.toBe(id1);
          // Release fallback #2 with stale id0 -> must re-resolve to idNew (attempt #3)
          releaseAttempt([{ provider_customer_id: id0 }]);
          await call;
          expect(envMulti.fake.usage.some((u) => u.customerId === id0)).toBe(false);
          expect(
            envMulti.fake.usage.some(
              (u) => u.customerId === idNew && u.identifier === 'plumbus-ai:multi-inv-1',
            ),
          ).toBe(true);

          // Exhausting all bounded attempts via repeated actual replacements fails closed
          let releaseEx!: (rows: unknown[]) => void;
          let exStarted!: () => void;
          const exDb = {
            async execute() {
              exStarted();
              return new Promise<unknown[]>((r) => {
                releaseEx = r;
              });
            },
          };
          let exGate = new Promise<void>((r) => {
            exStarted = r;
          });
          const exCall = hookMulti(makeRecord('multi-ex-1', 'tenant-a'), undefined, exDb);
          for (let i = 0; i < 4; i++) {
            await exGate;
            const [curRow] = await envMulti.data.PaymentBillingCustomer.findMany({});
            if (curRow?.providerCustomerId) {
              envMulti.fake.customers.delete(curRow.providerCustomerId as string);
            }
            await envMulti.payments.billing.purchase(envMulti.ctx, {
              description: `Invalidate #${i}`,
              currency: 'usd',
              amount: 100,
            });
            if (i < 3) {
              exGate = new Promise<void>((r) => {
                exStarted = r;
              });
            }
            releaseEx([{ provider_customer_id: 'cus_always_stale' }]);
          }
          await expect(exCall).rejects.toMatchObject({
            metadata: { reason: 'payments_usage_customer_invalidated' },
          });
          expect(envMulti.fake.usage.some((u) => u.customerId === 'cus_always_stale')).toBe(false);
        }

        // 14c. 50 concurrent calls with stale cached ID and staggered provider-missing errors
        //      never invalidate each other — all 50/50 are metered to the replacement (Opus R10 #1)
        {
          const envBurst = billingEnv();
          const hookBurst = envBurst.payments.billing.aiUsageBridge({
            meter: 'aiTokens',
            value: 'tokens',
            customerRevalidateMs: 0,
          });
          const rawRec = envBurst.fake.recordUsage;
          if (!rawRec) throw new Error('fake provider missing recordUsage');
          const origRec = rawRec.bind(envBurst.fake);
          let failStale = false;
          const spy = vi.spyOn(envBurst.fake, 'recordUsage').mockImplementation(async (input) => {
            if (failStale && input.customerId === 'cus_stale_burst') {
              await new Promise((r) => setTimeout(r, Math.floor(Math.random() * 6)));
              throw new PlumbusError(ErrorCode.Conflict, 'No such customer', {
                reason: 'payments_provider_customer_missing',
              });
            }
            return origRec(input);
          });
          try {
            let dbId = 'cus_stale_burst';
            const db = {
              async execute() {
                await new Promise((r) => setTimeout(r, 2));
                return [{ provider_customer_id: dbId }];
              },
            };
            await hookBurst(makeRecord('burst-warm', 'tenant-b50'), undefined, db);
            dbId = 'cus_new_burst';
            failStale = true;
            await Promise.all(
              Array.from({ length: 50 }, (_, i) =>
                hookBurst(makeRecord(`burst-call-${i}`, 'tenant-b50'), undefined, db),
              ),
            );
            expect(
              envBurst.fake.usage.filter((u) => u.customerId === 'cus_new_burst'),
            ).toHaveLength(50);
          } finally {
            spy.mockRestore();
          }
        }

        // 14d. Delayed cold lookup returning old id or miss while retry/resubmit is awaiting
        //      provider dispatch is fenced so cus_new is cached for the next ordinary call (Astra R10 #1)
        for (const coldResult of ['old-id', 'miss'] as const) {
          // Resubmit path
          {
            const envFence = billingEnv();
            const hookFence = envFence.payments.billing.aiUsageBridge({
              meter: 'aiTokens',
              value: 'tokens',
              customerRevalidateMs: 0,
            });
            const rawRec = envFence.fake.recordUsage;
            if (!rawRec) throw new Error('fake provider missing recordUsage');
            const origRec = rawRec.bind(envFence.fake);
            let releaseSend!: () => void;
            let sendStarted!: () => void;
            let gateSend = true;
            const spy = vi.spyOn(envFence.fake, 'recordUsage').mockImplementation(async (input) => {
              if (gateSend && input.customerId === 'cus_fence_new') {
                gateSend = false;
                sendStarted();
                await new Promise<void>((r) => {
                  releaseSend = r;
                });
              }
              return origRec(input);
            });
            try {
              let releaseCold!: (rows: unknown[]) => void;
              let coldStarted!: () => void;
              let releaseDirect!: (rows: unknown[]) => void;
              let directStarted!: () => void;
              let q = 0;
              const fenceDb = {
                async execute() {
                  q++;
                  if (coldResult === 'old-id') {
                    // Stale cold read starts BEFORE the newer resubmit read
                    if (q === 1) {
                      coldStarted();
                      return new Promise<unknown[]>((r) => {
                        releaseCold = r;
                      });
                    }
                    if (q === 2) {
                      directStarted();
                      return new Promise<unknown[]>((r) => {
                        releaseDirect = r;
                      });
                    }
                  } else {
                    if (q === 1) {
                      directStarted();
                      return new Promise<unknown[]>((r) => {
                        releaseDirect = r;
                      });
                    }
                    if (q === 2) {
                      coldStarted();
                      return new Promise<unknown[]>((r) => {
                        releaseCold = r;
                      });
                    }
                  }
                  return [{ provider_customer_id: 'cus_fence_new' }];
                },
              };
              const dGate = new Promise<void>((r) => {
                directStarted = r;
              });
              const cGate = new Promise<void>((r) => {
                coldStarted = r;
              });
              const sGate = new Promise<void>((r) => {
                sendStarted = r;
              });
              let resubP: Promise<unknown>;
              let coldP: Promise<unknown>;
              if (coldResult === 'old-id') {
                coldP = hookFence(
                  makeRecord(`fence-cold-${coldResult}`, 'tenant-fence'),
                  undefined,
                  fenceDb,
                );
                await cGate;
                resubP = hookFence.resubmit(
                  makeRecord(`fence-resub-${coldResult}`, 'tenant-fence'),
                  fenceDb,
                );
                await dGate;
              } else {
                resubP = hookFence.resubmit(
                  makeRecord(`fence-resub-${coldResult}`, 'tenant-fence'),
                  fenceDb,
                );
                await dGate;
                coldP = hookFence(
                  makeRecord(`fence-cold-${coldResult}`, 'tenant-fence'),
                  undefined,
                  fenceDb,
                );
                await cGate;
              }
              releaseDirect([{ provider_customer_id: 'cus_fence_new' }]);
              await sGate;
              releaseCold(
                coldResult === 'old-id' ? [{ provider_customer_id: 'cus_fence_old' }] : [],
              );
              await coldP;
              releaseSend();
              await resubP;

              const queriesBefore = q;
              await hookFence(
                makeRecord(`fence-next-${coldResult}`, 'tenant-fence'),
                undefined,
                fenceDb,
              );
              expect(q).toBe(queriesBefore);
              expect(envFence.fake.usage.at(-1)).toMatchObject({
                customerId: 'cus_fence_new',
                identifier: `plumbus-ai:fence-next-${coldResult}`,
              });
            } finally {
              spy.mockRestore();
            }
          }

          // Provider-error retry path
          {
            const envFenceErr = billingEnv();
            const hookFenceErr = envFenceErr.payments.billing.aiUsageBridge({
              meter: 'aiTokens',
              value: 'tokens',
              customerRevalidateMs: 0,
            });
            const rawRec = envFenceErr.fake.recordUsage;
            if (!rawRec) throw new Error('fake provider missing recordUsage');
            const origRec = rawRec.bind(envFenceErr.fake);
            let releaseRetrySend!: () => void;
            let retrySendStarted!: () => void;
            let gateRetrySend = true;
            const spy = vi
              .spyOn(envFenceErr.fake, 'recordUsage')
              .mockImplementation(async (input) => {
                if (input.customerId === 'cus_fence_gone') {
                  throw new PlumbusError(ErrorCode.Conflict, 'No such customer', {
                    reason: 'payments_provider_customer_missing',
                  });
                }
                if (gateRetrySend && input.customerId === 'cus_fence_retry_new') {
                  gateRetrySend = false;
                  retrySendStarted();
                  await new Promise<void>((r) => {
                    releaseRetrySend = r;
                  });
                }
                return origRec(input);
              });
            try {
              let releaseDirect!: (rows: unknown[]) => void;
              let directStarted!: () => void;
              let releaseCold!: (rows: unknown[]) => void;
              let coldStarted!: () => void;
              let q = 0;
              const fenceDb = {
                async execute() {
                  q++;
                  if (q === 1) return [{ provider_customer_id: 'cus_fence_gone' }];
                  if (coldResult === 'old-id') {
                    // Wait for cold lookup to start BEFORE the newer provider-error retry read
                    if (q === 2) {
                      coldStarted();
                      return new Promise<unknown[]>((r) => {
                        releaseCold = r;
                      });
                    }
                    if (q === 3) {
                      directStarted();
                      return new Promise<unknown[]>((r) => {
                        releaseDirect = r;
                      });
                    }
                  } else {
                    if (q === 2) {
                      directStarted();
                      return new Promise<unknown[]>((r) => {
                        releaseDirect = r;
                      });
                    }
                    if (q === 3) {
                      coldStarted();
                      return new Promise<unknown[]>((r) => {
                        releaseCold = r;
                      });
                    }
                  }
                  return [{ provider_customer_id: 'cus_fence_retry_new' }];
                },
              };
              const dGate = new Promise<void>((r) => {
                directStarted = r;
              });
              const cGate = new Promise<void>((r) => {
                coldStarted = r;
              });
              const sGate = new Promise<void>((r) => {
                retrySendStarted = r;
              });
              let retryP: Promise<unknown>;
              let coldP: Promise<unknown>;
              if (coldResult === 'old-id') {
                // Start the stale cold read first (older readSeq) while retryP starts a newer
                // direct read after its initial provider failure, ensuring newer retry wins.
                let releaseGoneErr!: () => void;
                let goneStarted!: () => void;
                const gGate = new Promise<void>((r) => {
                  goneStarted = r;
                });
                spy.mockImplementationOnce(async () => {
                  goneStarted();
                  await new Promise<void>((r) => {
                    releaseGoneErr = r;
                  });
                  throw new PlumbusError(ErrorCode.Conflict, 'No such customer', {
                    reason: 'payments_provider_customer_missing',
                  });
                });
                retryP = hookFenceErr(
                  makeRecord(`fence-err-${coldResult}`, 'tenant-fence-e'),
                  undefined,
                  fenceDb,
                );
                await gGate;
                releaseGoneErr();
                await cGate;
                releaseCold([{ provider_customer_id: 'cus_fence_retry_new' }]);
                await sGate;
                releaseRetrySend();
                await retryP;
              } else {
                retryP = hookFenceErr(
                  makeRecord(`fence-err-${coldResult}`, 'tenant-fence-e'),
                  undefined,
                  fenceDb,
                );
                await dGate;
                coldP = hookFenceErr(
                  makeRecord(`fence-err-cold-${coldResult}`, 'tenant-fence-e'),
                  undefined,
                  fenceDb,
                );
                await cGate;
                releaseDirect([{ provider_customer_id: 'cus_fence_retry_new' }]);
                await sGate;
                releaseCold([]);
                await coldP;
                releaseRetrySend();
                await retryP;
              }

              const queriesBefore = q;
              await hookFenceErr(
                makeRecord(`fence-err-next-${coldResult}`, 'tenant-fence-e'),
                undefined,
                fenceDb,
              );
              expect(q).toBe(queriesBefore);
              expect(envFenceErr.fake.usage.at(-1)).toMatchObject({
                customerId: 'cus_fence_retry_new',
                identifier: `plumbus-ai:fence-err-next-${coldResult}`,
              });
            } finally {
              spy.mockRestore();
            }
          }
        }
      }
    });

    it('guards delayed retry/resubmit/cold races, isolates unrelated usage rejections, and deduplicates unchanged change-check rows', async () => {
      const makeRecord = (id: string, tenantId: string) => ({
        id,
        tenantId,
        actor: 'u-1',
        provider: 'openai',
        model: 'gpt-4o',
        operation: 'generate' as const,
        usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
        cost: 0.001,
        latencyMs: 10,
        status: 'success' as const,
        timestamp: new Date('2026-06-01T00:00:00Z'),
      });
      // 15a. Delayed retry and delayed resubmit reading an old customer id cannot overwrite
      //      a newer ordinary cache fill of `cus_new` (Astra R11 #1).
      {
        // Delayed resubmit vs newer ordinary cache fill
        const envSub = billingEnv();
        const hookSub = envSub.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          customerRevalidateMs: 0,
        });
        let releaseSubRead!: (rows: unknown[]) => void;
        let subReadStarted!: () => void;
        let q = 0;
        const dbSub = {
          async execute() {
            q++;
            if (q === 1) {
              subReadStarted();
              return new Promise<unknown[]>((r) => {
                releaseSubRead = r;
              });
            }
            return [{ provider_customer_id: 'cus_15a_new' }];
          },
        };
        const subGate = new Promise<void>((r) => {
          subReadStarted = r;
        });
        const subP = hookSub.resubmit(makeRecord('15a-sub', 'tenant-15a'), dbSub);
        await subGate;
        // Ordinary cold lookup completes and populates cache with `cus_15a_new`
        await hookSub(makeRecord('15a-cold', 'tenant-15a'), undefined, dbSub);
        // Delayed resubmit read finishes with stale `cus_15a_old`: must detect newer
        // confirmed `cus_15a_new` and never overwrite cache or meter `cus_15a_old`.
        releaseSubRead([{ provider_customer_id: 'cus_15a_old' }]);
        const subOut = await subP;
        expect(subOut).toMatchObject({ status: 'resubmitted', customerId: 'cus_15a_new' });
        await hookSub(makeRecord('15a-after', 'tenant-15a'), undefined, dbSub);
        expect(envSub.fake.usage.map((u) => u.customerId)).toEqual([
          'cus_15a_new',
          'cus_15a_new',
          'cus_15a_new',
        ]);

        // Delayed provider-error retry vs newer ordinary cache fill
        const envRet = billingEnv();
        const hookRet = envRet.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          customerRevalidateMs: 0,
        });
        const rawRec = envRet.fake.recordUsage;
        if (!rawRec) throw new Error('fake provider missing recordUsage');
        const origRec = rawRec.bind(envRet.fake);
        let failInitial = true;
        const spy = vi.spyOn(envRet.fake, 'recordUsage').mockImplementation(async (inpt) => {
          if (failInitial && inpt.customerId === 'cus_15a_gone') {
            failInitial = false;
            throw new PlumbusError(ErrorCode.Conflict, 'No such customer', {
              reason: 'payments_provider_customer_missing',
            });
          }
          return origRec(inpt);
        });
        try {
          let releaseRetRead!: (rows: unknown[]) => void;
          let retReadStarted!: () => void;
          let qr = 0;
          const dbRet = {
            async execute() {
              qr++;
              if (qr === 1) return [{ provider_customer_id: 'cus_15a_gone' }];
              if (qr === 2) {
                retReadStarted();
                return new Promise<unknown[]>((r) => {
                  releaseRetRead = r;
                });
              }
              return [{ provider_customer_id: 'cus_15a_ret_new' }];
            },
          };
          const retGate = new Promise<void>((r) => {
            retReadStarted = r;
          });
          const retP = hookRet(makeRecord('15a-ret', 'tenant-15a-r'), undefined, dbRet);
          await retGate;
          await hookRet(makeRecord('15a-ret-cold', 'tenant-15a-r'), undefined, dbRet);
          releaseRetRead([{ provider_customer_id: 'cus_15a_ret_old' }]);
          await retP;
          await hookRet(makeRecord('15a-ret-after', 'tenant-15a-r'), undefined, dbRet);
          expect(envRet.fake.usage.map((u) => u.customerId)).toEqual([
            'cus_15a_ret_new',
            'cus_15a_ret_new',
            'cus_15a_ret_new',
          ]);
        } finally {
          spy.mockRestore();
        }
      }

      // 15b. Delayed cold lookup returning `cus_old` after `resubmit()` accepted/metered
      //      `cus_new` must NOT dispatch `cus_old` (Astra R11 #2).
      {
        const envCold = billingEnv();
        const hookCold = envCold.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          customerRevalidateMs: 0,
        });
        let releaseCold!: (rows: unknown[]) => void;
        let coldStarted!: () => void;
        let q = 0;
        const dbCold = {
          async execute() {
            q++;
            if (q === 1) {
              coldStarted();
              return new Promise<unknown[]>((r) => {
                releaseCold = r;
              });
            }
            return [{ provider_customer_id: 'cus_15b_new' }];
          },
        };
        const cGate = new Promise<void>((r) => {
          coldStarted = r;
        });
        const coldP = hookCold(makeRecord('15b-cold', 'tenant-15b'), undefined, dbCold);
        await cGate;
        const resubOut = await hookCold.resubmit(makeRecord('15b-resub', 'tenant-15b'), dbCold);
        expect(resubOut).toMatchObject({ status: 'resubmitted', customerId: 'cus_15b_new' });
        releaseCold([{ provider_customer_id: 'cus_15b_old' }]);
        await coldP;
        expect(envCold.fake.usage.some((u) => u.customerId === 'cus_15b_old')).toBe(false);
        expect(envCold.fake.usage.map((u) => u.customerId)).toEqual(['cus_15b_new', 'cus_15b_new']);
      }

      // 15c. Concurrent purchases discovering the same unchanged customer never exhaust
      //      lookup retries or drop metering (Astra R11 #3).
      {
        const envConc = billingEnv();
        await envConc.payments.syncCatalog();
        const { sub } = await subscribed(envConc, 'team');
        const customerId = sub.customerId;
        const hookConc = envConc.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          customerRevalidateMs: 0,
        });
        let releaseRead!: (rows: unknown[]) => void;
        let readStarted!: () => void;
        const dbConc = {
          async execute() {
            readStarted();
            return new Promise<unknown[]>((r) => {
              releaseRead = r;
            });
          },
        };
        const gate = new Promise<void>((r) => {
          readStarted = r;
        });
        const usageP = hookConc(makeRecord('15c-usage', 'tenant-a'), undefined, dbConc);
        await gate;
        // 6 concurrent purchases discovering the same existing customer (previousProviderCustomerId === null)
        await Promise.all(
          Array.from({ length: 6 }, (_, i) =>
            envConc.payments.billing.purchase(envConc.ctx, {
              description: `credits-${i}`,
              currency: 'usd',
              amount: 1000,
              email: 'owner@acme.test',
            }),
          ),
        );
        releaseRead([{ provider_customer_id: customerId }]);
        await usageP;
        expect(envConc.fake.usage).toHaveLength(1);
        expect(envConc.fake.usage[0]?.customerId).toBe(customerId);
      }

      // 15d. Usage rejections for an unrelated customer (via meter error report webhook)
      //      never invalidate in-flight lookups for other tenants (Opus R11 #1).
      {
        const envRej = billingEnv();
        const hookRej = envRej.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          customerRevalidateMs: 0,
        });
        let releaseTenantA!: (rows: unknown[]) => void;
        let tenantAStarted!: () => void;
        const dbRej = {
          async execute(query: unknown) {
            const rawSql = JSON.stringify(query);
            if (rawSql.includes('tenant-a')) {
              tenantAStarted();
              return new Promise<unknown[]>((r) => {
                releaseTenantA = r;
              });
            }
            return [{ provider_customer_id: 'cus_unrelated' }];
          },
        };
        const aGate = new Promise<void>((r) => {
          tenantAStarted = r;
        });
        const aPromise = hookRej(makeRecord('15d-a', 'tenant-a'), undefined, dbRej);
        await aGate;
        // Fire 6 meter-error-report webhooks for unrelated `cus_unrelated` while tenant-a
        // lookup is in flight: none should raise `globalWriteEpoch` or `globalOverflowEpoch` or invalidate tenant-a.
        for (let i = 0; i < 6; i++) {
          await hookRej(makeRecord(`15d-b-${i}`, 'tenant-b'), undefined, dbRej);
          const report = envRej.fake.meterErrorReport();
          if (report) {
            await deliverTestWebhook(envRej.payments, envRej.ctx, report);
          }
        }
        releaseTenantA([{ provider_customer_id: 'cus_tenant_a' }]);
        await aPromise;
        expect(
          envRej.fake.usage.some(
            (u) => u.customerId === 'cus_tenant_a' && u.identifier === 'plumbus-ai:15d-a',
          ),
        ).toBe(true);
      }

      // 15e. Short `customerRevalidateMs` re-reading the same unchanged row in the overlap
      //      window during slow cold lookups never exhausts retries or drops metering (Opus R11 #2).
      {
        const envShort = billingEnv();
        const hookShort = envShort.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          customerRevalidateMs: 1,
        });
        let now = 500_000_000;
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
        try {
          let releaseSlow!: (rows: unknown[]) => void;
          let slowStarted!: () => void;
          let slowCount = 0;
          const dbShort = {
            async execute(query: unknown) {
              const rawSql = JSON.stringify(query);
              if (rawSql.includes('updated_at')) {
                return [
                  {
                    tenant_id: 'tenant-15e',
                    owner_id: 'tenant-15e',
                    livemode: false,
                    provider_customer_id: 'cus_15e_same',
                  },
                ];
              }
              if (rawSql.includes('tenant-trigger')) return [];
              slowCount++;
              if (slowCount === 1) {
                slowStarted();
                return new Promise<unknown[]>((r) => {
                  releaseSlow = r;
                });
              }
              return [{ provider_customer_id: 'cus_15e_same' }];
            },
          };
          const sGate = new Promise<void>((r) => {
            slowStarted = r;
          });
          const slowP = hookShort(makeRecord('15e-1', 'tenant-15e'), undefined, dbShort);
          await sGate;
          // Trigger 6 change-check polls returning the same unchanged customer row
          for (let i = 0; i < 6; i++) {
            now += 10;
            await hookShort(makeRecord(`15e-trig-${i}`, 'tenant-trigger'), undefined, dbShort);
          }
          releaseSlow([{ provider_customer_id: 'cus_15e_same' }]);
          await slowP;
          expect(envShort.fake.usage).toHaveLength(1);
          expect(envShort.fake.usage[0]?.customerId).toBe('cus_15e_same');
        } finally {
          clock.mockRestore();
        }
      }
    });

    it('orders confirmations by readSeq across cache-off, webhook rejections, churn, and 501-row change-check overflows', async () => {
      const makeRecord = (id: string, tenantId: string) => ({
        id,
        tenantId,
        actor: 'u-1',
        provider: 'openai',
        model: 'gpt-4o',
        operation: 'generate' as const,
        usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
        cost: 0.001,
        latencyMs: 10,
        status: 'success' as const,
        timestamp: new Date('2026-06-01T00:00:00Z'),
      });

      // 16a. With cache turned off (`customerCacheTtlMs: 0` or `customerCacheMaxEntries: 0`),
      //      a cross-process replacement after `resubmit()` or missing-customer retry still
      //      bills subsequent sequential calls cleanly without `payments_usage_customer_invalidated`
      //      (Opus R12 #1).
      for (const offOpt of [{ customerCacheTtlMs: 0 }, { customerCacheMaxEntries: 0 }] as const) {
        for (const via of ['resubmit', 'retry'] as const) {
          const envOff = billingEnv();
          const hookOff = envOff.payments.billing.aiUsageBridge({
            meter: 'aiTokens',
            value: 'tokens',
            missingCustomerCacheTtlMs: 30_000,
            customerRevalidateMs: 0,
            ...offOpt,
          });
          const rawRec = envOff.fake.recordUsage;
          if (!rawRec) throw new Error('fake provider missing recordUsage');
          const origRec = rawRec.bind(envOff.fake);
          let failMissingOnce = via === 'retry';
          const spy = vi.spyOn(envOff.fake, 'recordUsage').mockImplementation(async (inpt) => {
            if (failMissingOnce && inpt.customerId === 'cus_off_gone') {
              failMissingOnce = false;
              throw new PlumbusError(ErrorCode.Conflict, 'No such customer', {
                reason: 'payments_provider_customer_missing',
              });
            }
            return origRec(inpt);
          });
          try {
            let currentId = via === 'retry' ? 'cus_off_gone' : 'cus_off_A';
            let callCount = 0;
            const dbOff = {
              async execute() {
                callCount++;
                if (via === 'retry' && callCount === 2) {
                  currentId = 'cus_off_A';
                }
                return [{ provider_customer_id: currentId }];
              },
            };
            if (via === 'resubmit') {
              await hookOff.resubmit(makeRecord('16a-init', 'tenant-16a'), dbOff);
            } else {
              await hookOff(makeRecord('16a-init', 'tenant-16a'), undefined, dbOff);
            }
            currentId = 'cus_off_B';
            for (let i = 0; i < 5; i++) {
              await hookOff(makeRecord(`16a-seq-${i}`, 'tenant-16a'), undefined, dbOff);
            }
            expect(envOff.fake.usage.filter((u) => u.customerId === 'cus_off_B')).toHaveLength(5);
          } finally {
            spy.mockRestore();
          }
        }
      }

      // 16b. A newer cold read starting after an older resubmit read and returning `cus_new`
      //      is never lost to the older resubmit's cached `cus_old` (Opus R12 #2).
      {
        const envOrder = billingEnv();
        const hookOrder = envOrder.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          missingCustomerCacheTtlMs: 30_000,
          customerRevalidateMs: 0,
        });
        let releaseResub!: (rows: unknown[]) => void;
        let resubStarted!: () => void;
        let releaseCold!: (rows: unknown[]) => void;
        let coldStarted!: () => void;
        let q = 0;
        const dbOrder = {
          async execute() {
            q++;
            if (q === 1) {
              resubStarted();
              return new Promise<unknown[]>((r) => {
                releaseResub = r;
              });
            }
            if (q === 2) {
              coldStarted();
              return new Promise<unknown[]>((r) => {
                releaseCold = r;
              });
            }
            return [{ provider_customer_id: 'cus_16b_new' }];
          },
        };
        const rGate = new Promise<void>((r) => {
          resubStarted = r;
        });
        const cGate = new Promise<void>((r) => {
          coldStarted = r;
        });
        const resubP = hookOrder.resubmit(makeRecord('16b-resub', 'tenant-16b'), dbOrder);
        await rGate;
        const coldP = hookOrder(makeRecord('16b-cold', 'tenant-16b'), undefined, dbOrder);
        await cGate;
        releaseResub([{ provider_customer_id: 'cus_16b_old' }]);
        await resubP;
        releaseCold([{ provider_customer_id: 'cus_16b_new' }]);
        await coldP;
        expect(
          envOrder.fake.usage.some(
            (u) => u.customerId === 'cus_16b_new' && u.identifier === 'plumbus-ai:16b-cold',
          ),
        ).toBe(true);
        // R13 Astra #1 & Opus #2: follow-up call MUST hit cache with `cus_16b_new` (NOT `cus_16b_old`)
        const queriesBeforeNext = q;
        await hookOrder(makeRecord('16b-next', 'tenant-16b'), undefined, dbOrder);
        expect(q).toBe(queriesBeforeNext);
        expect(envOrder.fake.usage.at(-1)).toMatchObject({
          customerId: 'cus_16b_new',
          identifier: 'plumbus-ai:16b-next',
        });
      }

      // 17a. Change check paused while `onUsageRejected('cus_bad')` arrives never confirms or
      //      caches `cus_bad` over either a positive or negative entry (Astra R13 #2).
      for (const seedMode of ['positive', 'negative'] as const) {
        const envCcRej = billingEnv();
        const hookCcRej = envCcRej.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          missingCustomerCacheTtlMs: 30_000,
          customerRevalidateMs: 1,
        });
        let now = 700_000_000;
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
        try {
          let releaseChangeCheck!: (rows: unknown[]) => void;
          let changeCheckStarted!: () => void;
          let currentDbId: string | null = seedMode === 'positive' ? 'cus_17a_bad' : null;
          const dbCcRej = {
            async execute(query: unknown) {
              const rawSql = JSON.stringify(query);
              if (rawSql.includes('updated_at')) {
                changeCheckStarted();
                return new Promise<unknown[]>((r) => {
                  releaseChangeCheck = r;
                });
              }
              return currentDbId ? [{ provider_customer_id: currentDbId }] : [];
            },
          };
          await hookCcRej(makeRecord('17a-seed', 'tenant-17a'), undefined, dbCcRej);
          now += 10;
          const ccGate = new Promise<void>((r) => {
            changeCheckStarted = r;
          });
          const trigP = hookCcRej(makeRecord('17a-trig', 'tenant-17a-other'), undefined, dbCcRej);
          await ccGate;
          // Deliver webhook rejecting `cus_17a_bad` while change check is paused, and update DB to `cus_17a_good`
          currentDbId = 'cus_17a_good';
          await envCcRej.fake.recordUsage?.({
            customerId: 'cus_17a_bad',
            eventName: 'ai_tokens',
            value: 1,
            identifier: 'plumbus-ai:17a-rej-seed',
            timestamp: new Date('2026-06-01T00:00:00Z'),
          });
          envCcRej.fake.customers.delete('cus_17a_bad');
          const report = envCcRej.fake.meterErrorReport();
          if (report) {
            await deliverTestWebhook(envCcRej.payments, envCcRej.ctx, report);
          }
          releaseChangeCheck([
            {
              tenant_id: 'tenant-17a',
              owner_id: 'tenant-17a',
              livemode: false,
              provider_customer_id: 'cus_17a_bad',
            },
          ]);
          await trigP;
          await hookCcRej(makeRecord('17a-after', 'tenant-17a'), undefined, dbCcRej);
          expect(envCcRej.fake.usage.at(-1)).toMatchObject({
            customerId: 'cus_17a_good',
            identifier: 'plumbus-ai:17a-after',
          });
        } finally {
          clock.mockRestore();
        }
      }

      // 17b. 501-row change-check overflow invalidates an in-flight pre-overflow lookup so it
      //      re-reads `cus_new` instead of metering or caching `cus_old` (Astra R13 #3).
      {
        const envOvStale = billingEnv();
        const hookOvStale = envOvStale.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          missingCustomerCacheTtlMs: 30_000,
          customerRevalidateMs: 1,
        });
        let now = 750_000_000;
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
        try {
          const overflowRows = Array.from({ length: 501 }, (_, i) => ({
            tenant_id: `tenant-ov2-${i}`,
            owner_id: `tenant-ov2-${i}`,
            livemode: false,
            provider_customer_id: `cus_ov2_${i}`,
          }));
          let releaseOld!: (rows: unknown[]) => void;
          let oldStarted!: () => void;
          let q = 0;
          const dbOvStale = {
            async execute(query: unknown) {
              const rawSql = JSON.stringify(query);
              if (rawSql.includes('updated_at')) return overflowRows;
              if (rawSql.includes('tenant-ov2-trig')) return [];
              q++;
              if (q === 1) {
                oldStarted();
                return new Promise<unknown[]>((r) => {
                  releaseOld = r;
                });
              }
              return [{ provider_customer_id: 'cus_ov2_new' }];
            },
          };
          const oldGate = new Promise<void>((r) => {
            oldStarted = r;
          });
          const oldP = hookOvStale(makeRecord('17b-1', 'tenant-ov2-target'), undefined, dbOvStale);
          await oldGate;
          now += 10;
          await hookOvStale(makeRecord('17b-trig', 'tenant-ov2-trig'), undefined, dbOvStale);
          releaseOld([{ provider_customer_id: 'cus_ov2_old' }]);
          await oldP;
          expect(envOvStale.fake.usage.some((u) => u.customerId === 'cus_ov2_old')).toBe(false);
          expect(envOvStale.fake.usage).toEqual([
            expect.objectContaining({
              customerId: 'cus_ov2_new',
              identifier: 'plumbus-ai:17b-1',
            }),
          ]);
        } finally {
          clock.mockRestore();
        }
      }

      // 17c. 50 concurrent waiters invalidated by a customer replacement coalesce onto ONE
      //      replacement DB lookup (2 total queries, not 51) (Astra R13 & Opus R13 #3).
      {
        const envCoal = billingEnv();
        const hookCoal = envCoal.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          missingCustomerCacheTtlMs: 30_000,
          customerRevalidateMs: 0,
        });
        let releaseFirst!: (rows: unknown[]) => void;
        let firstStarted!: () => void;
        let releaseSecond!: (rows: unknown[]) => void;
        let secondStarted!: () => void;
        let q = 0;
        const dbCoal = {
          async execute() {
            q++;
            if (q === 1) {
              firstStarted();
              return new Promise<unknown[]>((r) => {
                releaseFirst = r;
              });
            }
            if (q === 2) {
              secondStarted();
              return new Promise<unknown[]>((r) => {
                releaseSecond = r;
              });
            }
            return [{ provider_customer_id: 'cus_coal_new' }];
          },
        };
        const g1 = new Promise<void>((r) => {
          firstStarted = r;
        });
        const g2 = new Promise<void>((r) => {
          secondStarted = r;
        });
        const waiters = Array.from({ length: 50 }, (_, i) =>
          hookCoal(makeRecord(`17c-${i}`, 'tenant-17c'), undefined, dbCoal),
        );
        await g1;
        // Replace customer while all 50 callers are coalesced on lookup #1
        await envCoal.payments.billing.purchase(
          withAuth(envCoal.ctx, { ...envCoal.ctx.auth, tenantId: 'tenant-17c' }),
          {
            description: 'seed',
            currency: 'usd',
            amount: 500,
            email: 'c@example.test',
            requestId: '17c-seed-1',
          },
        );
        const [savedC] = await envCoal.data.PaymentBillingCustomer.findMany({
          tenantId: 'tenant-17c',
        });
        envCoal.fake.customers.delete(savedC.providerCustomerId);
        await envCoal.payments.billing.purchase(
          withAuth(envCoal.ctx, { ...envCoal.ctx.auth, tenantId: 'tenant-17c' }),
          {
            description: 'replace',
            currency: 'usd',
            amount: 500,
            email: 'c@example.test',
            requestId: '17c-seed-2',
          },
        );
        releaseFirst([{ provider_customer_id: 'cus_coal_old' }]);
        await g2;
        releaseSecond([{ provider_customer_id: 'cus_coal_new' }]);
        await Promise.all(waiters);
        expect(q).toBe(2);
        expect(envCoal.fake.usage.filter((u) => u.customerId === 'cus_coal_new')).toHaveLength(50);
      }

      // 18a. Rejected change-check row B evicts older cached A so subsequent call reads C (Astra R14 #1 & Opus R14 #3)
      {
        const envAbc = billingEnv();
        const hookAbc = envAbc.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          missingCustomerCacheTtlMs: 30_000,
          customerRevalidateMs: 1,
        });
        let now = 800_000_000;
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
        try {
          let releaseCc!: (rows: unknown[]) => void;
          let ccStarted!: () => void;
          let dbId = 'cus_18a_A';
          const dbAbc = {
            async execute(query: unknown) {
              const rawSql = JSON.stringify(query);
              if (rawSql.includes('updated_at')) {
                ccStarted();
                return new Promise<unknown[]>((r) => {
                  releaseCc = r;
                });
              }
              return [{ provider_customer_id: dbId }];
            },
          };
          await hookAbc(makeRecord('18a-seed', 'tenant-18a'), undefined, dbAbc);
          // Register A with the fake provider so `meterErrorReport()` only rejects B, not A.
          envAbc.fake.customers.set('cus_18a_A', {
            id: 'cus_18a_A',
            accountId: null,
            email: 'a@test.local',
            name: null,
            metadata: {},
          });
          now += 10;
          const ccGate = new Promise<void>((r) => {
            ccStarted = r;
          });
          const trigP = hookAbc(makeRecord('18a-trig', 'tenant-18a-other'), undefined, dbAbc);
          await ccGate;
          dbId = 'cus_18a_C';
          await envAbc.fake.recordUsage?.({
            customerId: 'cus_18a_B',
            eventName: 'ai_tokens',
            value: 1,
            identifier: 'plumbus-ai:18a-rej-b',
            timestamp: new Date('2026-06-01T00:00:00Z'),
          });
          envAbc.fake.customers.delete('cus_18a_B');
          const report = envAbc.fake.meterErrorReport();
          if (report) {
            await deliverTestWebhook(envAbc.payments, envAbc.ctx, report);
          }
          releaseCc([
            {
              tenant_id: 'tenant-18a',
              owner_id: 'tenant-18a',
              livemode: false,
              provider_customer_id: 'cus_18a_B',
            },
          ]);
          await trigP;
          await hookAbc(makeRecord('18a-after', 'tenant-18a'), undefined, dbAbc);
          expect(envAbc.fake.usage.at(-1)).toMatchObject({
            customerId: 'cus_18a_C',
            identifier: 'plumbus-ai:18a-after',
          });
        } finally {
          clock.mockRestore();
        }
      }

      // 18b. Over 1,024 unrelated rejections while a change check is paused still reject B via
      //      `rejectedPrunedFloor` without growing rejection history unbounded (Astra R14 #2 & #4)
      {
        const envRejFloor = billingEnv();
        const hookRejFloor = envRejFloor.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          missingCustomerCacheTtlMs: 30_000,
          customerRevalidateMs: 1,
        });
        let now = 820_000_000;
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
        try {
          let releaseCc!: (rows: unknown[]) => void;
          let ccStarted!: () => void;
          let dbId = 'cus_18b_A';
          const dbRejFloor = {
            async execute(query: unknown) {
              const rawSql = JSON.stringify(query);
              if (rawSql.includes('updated_at')) {
                ccStarted();
                return new Promise<unknown[]>((r) => {
                  releaseCc = r;
                });
              }
              return [{ provider_customer_id: dbId }];
            },
          };
          await hookRejFloor(makeRecord('18b-seed', 'tenant-18b'), undefined, dbRejFloor);
          // Register A with the fake provider so `meterErrorReport()` only rejects B, not A.
          envRejFloor.fake.customers.set('cus_18b_A', {
            id: 'cus_18b_A',
            accountId: null,
            email: 'a@test.local',
            name: null,
            metadata: {},
          });
          now += 10;
          const ccGate = new Promise<void>((r) => {
            ccStarted = r;
          });
          const trigP = hookRejFloor(
            makeRecord('18b-trig', 'tenant-18b-other'),
            undefined,
            dbRejFloor,
          );
          await ccGate;
          dbId = 'cus_18b_C';
          await envRejFloor.fake.recordUsage?.({
            customerId: 'cus_18b_B',
            eventName: 'ai_tokens',
            value: 1,
            identifier: 'plumbus-ai:18b-rej-b',
            timestamp: new Date('2026-06-01T00:00:00Z'),
          });
          envRejFloor.fake.customers.delete('cus_18b_B');
          const bReport = envRejFloor.fake.meterErrorReport();
          if (bReport) {
            await deliverTestWebhook(envRejFloor.payments, envRejFloor.ctx, bReport);
          }
          // Fire 1,050 unrelated rejections in small webhook batches to exercise `rejectedPrunedFloor`
          for (let batch = 0; batch < 21; batch++) {
            for (let j = 0; j < 50; j++) {
              const i = batch * 50 + j;
              const uid = `cus_18b_unrel_${i}`;
              await envRejFloor.fake.recordUsage?.({
                customerId: uid,
                eventName: 'ai_tokens',
                value: 1,
                identifier: `plumbus-ai:18b-u-${i}`,
                timestamp: new Date('2026-06-01T00:00:00Z'),
              });
              envRejFloor.fake.customers.delete(uid);
            }
            const bulkReport = envRejFloor.fake.meterErrorReport();
            if (bulkReport) {
              await deliverTestWebhook(envRejFloor.payments, envRejFloor.ctx, bulkReport);
            }
          }
          releaseCc([
            {
              tenant_id: 'tenant-18b',
              owner_id: 'tenant-18b',
              livemode: false,
              provider_customer_id: 'cus_18b_B',
            },
          ]);
          await trigP;
          await hookRejFloor(makeRecord('18b-after', 'tenant-18b'), undefined, dbRejFloor);
          expect(envRejFloor.fake.usage.at(-1)).toMatchObject({
            customerId: 'cus_18b_C',
            identifier: 'plumbus-ai:18b-after',
          });
        } finally {
          clock.mockRestore();
        }
      }

      // 18c. Repeated 501-row change-check overflows occurring during EVERY lookup attempt never
      //      drop valid usage for an unchanged owner (Astra R14 #3 & Opus R14 #1)
      {
        const envRepOv = billingEnv();
        const hookRepOv = envRepOv.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          missingCustomerCacheTtlMs: 30_000,
          customerRevalidateMs: 1,
        });
        let now = 840_000_000;
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
        try {
          const overflowRows = Array.from({ length: 501 }, (_, i) => ({
            tenant_id: `tenant-rov-${i}`,
            owner_id: `tenant-rov-${i}`,
            livemode: false,
            provider_customer_id: `cus_rov_${i}`,
          }));
          let attemptStarted!: () => void;
          let releaseAttempt!: (rows: unknown[]) => void;
          const dbRepOv = {
            async execute(query: unknown) {
              const rawSql = JSON.stringify(query);
              if (rawSql.includes('updated_at')) return overflowRows;
              if (rawSql.includes('tenant-rov-trig')) return [];
              attemptStarted();
              return new Promise<unknown[]>((r) => {
                releaseAttempt = r;
              });
            },
          };
          let gate = new Promise<void>((r) => {
            attemptStarted = r;
          });
          const callP = hookRepOv(makeRecord('18c-1', 'tenant-rov-target'), undefined, dbRepOv);
          for (let a = 0; a < 4; a++) {
            await gate;
            now += 10;
            // Trigger a 501-row overflow during EVERY attempt!
            await hookRepOv(makeRecord(`18c-trig-${a}`, 'tenant-rov-trig'), undefined, dbRepOv);
            if (a < 3) {
              gate = new Promise<void>((r) => {
                attemptStarted = r;
              });
            }
            releaseAttempt([{ provider_customer_id: 'cus_rov_same' }]);
          }
          await callP;
          expect(envRepOv.fake.usage).toEqual([
            expect.objectContaining({
              customerId: 'cus_rov_same',
              identifier: 'plumbus-ai:18c-1',
            }),
          ]);
        } finally {
          clock.mockRestore();
        }
      }

      // 18d. Repeated 501-row overflows where the 4th overflow batch itself reports a replacement
      //      customer B for the target owner must NEVER accept stale A on the final attempt (Astra R15 #1)
      {
        const envOvReplace = billingEnv();
        const hookOvReplace = envOvReplace.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          missingCustomerCacheTtlMs: 30_000,
          customerRevalidateMs: 1,
        });
        let now = 860_000_000;
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
        try {
          const baseOverflow = Array.from({ length: 501 }, (_, i) => ({
            tenant_id: `tenant-ovr-${i}`,
            owner_id: `tenant-ovr-${i}`,
            livemode: false,
            provider_customer_id: `cus_ovr_${i}`,
          }));
          let overflowCount = 0;
          let attemptStarted!: () => void;
          let releaseAttempt!: (rows: unknown[]) => void;
          const dbOvReplace = {
            async execute(query: unknown) {
              const rawSql = JSON.stringify(query);
              if (rawSql.includes('updated_at')) {
                overflowCount++;
                if (overflowCount === 4) {
                  return [
                    {
                      tenant_id: 'tenant-ovr-target',
                      owner_id: 'tenant-ovr-target',
                      livemode: false,
                      provider_customer_id: 'cus_ovr_B',
                    },
                    ...baseOverflow.slice(0, 500),
                  ];
                }
                return baseOverflow;
              }
              if (rawSql.includes('tenant-ovr-trig')) return [];
              attemptStarted();
              return new Promise<unknown[]>((r) => {
                releaseAttempt = r;
              });
            },
          };
          let gate = new Promise<void>((r) => {
            attemptStarted = r;
          });
          const callP = hookOvReplace(
            makeRecord('18d-1', 'tenant-ovr-target'),
            undefined,
            dbOvReplace,
          );
          for (let a = 0; a < 4; a++) {
            await gate;
            now += 10;
            await hookOvReplace(
              makeRecord(`18d-trig-${a}`, 'tenant-ovr-trig'),
              undefined,
              dbOvReplace,
            );
            if (a < 3) {
              gate = new Promise<void>((r) => {
                attemptStarted = r;
              });
            }
            releaseAttempt([{ provider_customer_id: 'cus_ovr_A' }]);
          }
          await expect(callP).rejects.toThrow(/changed repeatedly/);
          expect(envOvReplace.fake.usage.some((u) => u.customerId === 'cus_ovr_A')).toBe(false);
        } finally {
          clock.mockRestore();
        }
      }

      // 18e. Delayed 4th overflow batch returning old A started BEFORE a concurrent `resubmit()`
      //      confirmed new B must NOT overwrite B's confirmation or allow the 4th lookup to meter A (R16 Astra & Opus)
      {
        const envOvDelay = billingEnv();
        const hookOvDelay = envOvDelay.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          missingCustomerCacheTtlMs: 30_000,
          customerRevalidateMs: 1,
        });
        let now = 880_000_000;
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
        try {
          const baseOverflow = Array.from({ length: 500 }, (_, i) => ({
            tenant_id: `tenant-ovd-${i}`,
            owner_id: `tenant-ovd-${i}`,
            livemode: false,
            provider_customer_id: `cus_ovd_${i}`,
          }));
          let ovCount = 0;
          let attemptStarted!: () => void;
          let releaseAttempt!: (rows: unknown[]) => void;
          let fourthOvStarted!: () => void;
          let releaseFourthOv!: (rows: unknown[]) => void;
          const dbOvDelay = {
            async execute(query: unknown) {
              const rawSql = JSON.stringify(query);
              if (rawSql.includes('updated_at')) {
                ovCount++;
                if (ovCount === 4) {
                  fourthOvStarted();
                  return new Promise<unknown[]>((r) => {
                    releaseFourthOv = r;
                  });
                }
                return [
                  {
                    tenant_id: 'tenant-ovd-target',
                    owner_id: 'tenant-ovd-target',
                    livemode: false,
                    provider_customer_id: 'cus_ovd_A',
                  },
                  ...baseOverflow,
                ];
              }
              if (rawSql.includes('tenant-ovd-trig')) return [];
              if (rawSql.includes('tenant-ovd-target')) {
                if (ovCount === 4) {
                  // Concurrent resubmit reads fresh B
                  return [{ provider_customer_id: 'cus_ovd_B' }];
                }
                attemptStarted();
                return new Promise<unknown[]>((r) => {
                  releaseAttempt = r;
                });
              }
              return [];
            },
          };
          let gate = new Promise<void>((r) => {
            attemptStarted = r;
          });
          const callP = hookOvDelay(makeRecord('18e-1', 'tenant-ovd-target'), undefined, dbOvDelay);
          for (let a = 0; a < 3; a++) {
            await gate;
            now += 10;
            await hookOvDelay(makeRecord(`18e-trig-${a}`, 'tenant-ovd-trig'), undefined, dbOvDelay);
            gate = new Promise<void>((r) => {
              attemptStarted = r;
            });
            releaseAttempt([{ provider_customer_id: 'cus_ovd_A' }]);
          }
          // 4th attempt starts against A
          await gate;
          // 4th overflow check starts and pauses (having captured pre-replacement A)
          const ov4Gate = new Promise<void>((r) => {
            fourthOvStarted = r;
          });
          now += 10;
          const trig4P = hookOvDelay(
            makeRecord('18e-trig-3', 'tenant-ovd-trig'),
            undefined,
            dbOvDelay,
          );
          await ov4Gate;
          // Concurrent resubmit confirms and meters B while 4th overflow is paused
          await hookOvDelay.resubmit(makeRecord('18e-resub', 'tenant-ovd-target'), dbOvDelay);
          // Delayed 4th overflow returns stale A
          releaseFourthOv([
            {
              tenant_id: 'tenant-ovd-target',
              owner_id: 'tenant-ovd-target',
              livemode: false,
              provider_customer_id: 'cus_ovd_A',
            },
            ...baseOverflow,
          ]);
          await trig4P;
          // Release 4th lookup returning A — must NOT meter A!
          releaseAttempt([{ provider_customer_id: 'cus_ovd_A' }]);
          await expect(callP).rejects.toThrow(/changed repeatedly/);
          expect(envOvDelay.fake.usage.some((u) => u.customerId === 'cus_ovd_A')).toBe(false);
          expect(envOvDelay.fake.usage.some((u) => u.customerId === 'cus_ovd_B')).toBe(true);
        } finally {
          clock.mockRestore();
        }
      }

      // 18f. Rejected `resubmit()` reading B fences an older delayed cold lookup of A
      //      so A can never be cached or metered after the DB moves on to C (Astra R17 #1).
      {
        const envRejFence = billingEnv();
        envRejFence.fake.customers.set('cus_rf_A', {
          id: 'cus_rf_A',
          accountId: null,
          email: null,
          name: null,
          metadata: {},
        });
        envRejFence.fake.customers.set('cus_rf_B', {
          id: 'cus_rf_B',
          accountId: null,
          email: null,
          name: null,
          metadata: {},
        });
        envRejFence.fake.customers.set('cus_rf_C', {
          id: 'cus_rf_C',
          accountId: null,
          email: null,
          name: null,
          metadata: {},
        });
        const hookRejFence = envRejFence.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          missingCustomerCacheTtlMs: 30_000,
        });
        let releaseColdA!: (rows: unknown[]) => void;
        let coldAStarted!: () => void;
        let dbState: 'A' | 'B' | 'C' = 'A';
        let firstCold = true;
        const dbRejFence = {
          async execute(query: unknown) {
            const rawSql = JSON.stringify(query);
            if (rawSql.includes('updated_at')) return [];
            if (firstCold) {
              firstCold = false;
              coldAStarted();
              return new Promise<unknown[]>((r) => {
                releaseColdA = r;
              });
            }
            return [{ provider_customer_id: `cus_rf_${dbState}` }];
          },
        };
        const coldAGate = new Promise<void>((r) => {
          coldAStarted = r;
        });
        const coldP = hookRejFence(makeRecord('18f-cold', 'tenant-rf'), undefined, dbRejFence);
        await coldAGate;
        // Concurrent resubmit reads B, matches rejectedCustomerId, and throws
        dbState = 'B';
        await expect(
          hookRejFence.resubmit(makeRecord('18f-resub', 'tenant-rf'), dbRejFence, {
            rejectedCustomerId: 'cus_rf_B',
          }),
        ).rejects.toThrow(/rejected provider customer cus_rf_B/);
        // DB advances to C, then delayed cold lookup returns obsolete A
        dbState = 'C';
        releaseColdA([{ provider_customer_id: 'cus_rf_A' }]);
        await coldP;
        // Follow-up call must NOT receive cached A
        await hookRejFence(makeRecord('18f-next', 'tenant-rf'), undefined, dbRejFence);
        expect(envRejFence.fake.usage.some((u) => u.customerId === 'cus_rf_A')).toBe(false);
        expect(envRejFence.fake.usage.some((u) => u.customerId === 'cus_rf_C')).toBe(true);
      }

      // 18g. Repeated 501-row overflows (containing only unrelated rows) + newer resubmit
      //      observing B (forced to retry by overflow) must still prevent an older 4th
      //      lookup from dispatching stale A (Astra R17 #2).
      {
        let now = 50_000;
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
        try {
          const envOvNewer = billingEnv();
          envOvNewer.fake.customers.set('cus_ovn_A', {
            id: 'cus_ovn_A',
            accountId: null,
            email: null,
            name: null,
            metadata: {},
          });
          envOvNewer.fake.customers.set('cus_ovn_B', {
            id: 'cus_ovn_B',
            accountId: null,
            email: null,
            name: null,
            metadata: {},
          });
          const hookOvNewer = envOvNewer.payments.billing.aiUsageBridge({
            meter: 'aiTokens',
            value: 'tokens',
            missingCustomerCacheTtlMs: 30_000,
            customerRevalidateMs: 5,
          });
          const unrelatedOverflow = Array.from({ length: 501 }, (_, idx) => ({
            tenant_id: `other-ovn-${idx}`,
            owner_id: `other-ovn-${idx}`,
            livemode: false,
            provider_customer_id: `cus_other_ovn_${idx}`,
          }));
          let releaseTarget4!: (rows: unknown[]) => void;
          let targetStarted!: () => void;
          let releaseResub1!: (rows: unknown[]) => void;
          let resub1Started!: () => void;
          let releaseResub2!: (rows: unknown[]) => void;
          let resub2Started!: () => void;
          let targetCalls = 0;
          let resubPhase = false;
          let resubAttempt = 0;
          const dbOvNewer = {
            async execute(query: unknown) {
              const rawSql = JSON.stringify(query);
              if (rawSql.includes('updated_at')) return unrelatedOverflow;
              if (rawSql.includes('tenant-ovn-trig')) return [];
              if (rawSql.includes('tenant-ovn-target')) {
                if (resubPhase) {
                  resubAttempt++;
                  if (resubAttempt === 1) {
                    resub1Started();
                    return new Promise<unknown[]>((r) => {
                      releaseResub1 = r;
                    });
                  }
                  resub2Started();
                  return new Promise<unknown[]>((r) => {
                    releaseResub2 = r;
                  });
                }
                targetCalls++;
                targetStarted();
                return new Promise<unknown[]>((r) => {
                  releaseTarget4 = r;
                });
              }
              return [];
            },
          };
          let gate = new Promise<void>((r) => {
            targetStarted = r;
          });
          const victimP = hookOvNewer(
            makeRecord('18g-victim', 'tenant-ovn-target'),
            undefined,
            dbOvNewer,
          );
          for (let a = 0; a < 3; a++) {
            await gate;
            now += 10;
            await hookOvNewer(makeRecord(`18g-trig-${a}`, 'tenant-ovn-trig'), undefined, dbOvNewer);
            gate = new Promise<void>((r) => {
              targetStarted = r;
            });
            releaseTarget4([{ provider_customer_id: 'cus_ovn_A' }]);
          }
          // 4th attempt starts against A
          await gate;
          // Newer resubmit starts against B before 4th overflow completes
          resubPhase = true;
          const resub1Gate = new Promise<void>((r) => {
            resub1Started = r;
          });
          const resub2Gate = new Promise<void>((r) => {
            resub2Started = r;
          });
          const resubP = hookOvNewer.resubmit(
            makeRecord('18g-resub', 'tenant-ovn-target'),
            dbOvNewer,
          );
          await resub1Gate;
          // 4th overflow completes with ONLY unrelated rows
          now += 10;
          await hookOvNewer(makeRecord('18g-trig-3', 'tenant-ovn-trig'), undefined, dbOvNewer);
          // Resubmit attempt 1 returns B (forced to retry by overflow — pauses on attempt 2)
          releaseResub1([{ provider_customer_id: 'cus_ovn_B' }]);
          await resub2Gate;
          // Now release 4th victim lookup returning A — must NOT meter A!
          releaseTarget4([{ provider_customer_id: 'cus_ovn_A' }]);
          await expect(victimP).rejects.toThrow(/changed repeatedly/);
          releaseResub2([{ provider_customer_id: 'cus_ovn_B' }]);
          await resubP;
          expect(targetCalls).toBe(4);
          expect(envOvNewer.fake.usage.some((u) => u.customerId === 'cus_ovn_A')).toBe(false);
          expect(envOvNewer.fake.usage.some((u) => u.customerId === 'cus_ovn_B')).toBe(true);
        } finally {
          clock.mockRestore();
        }
      }

      // 18h. Webhook rejection of B during a newer resubmit of B fences an older delayed
      //      cold lookup of A so A can never be cached or metered (Astra R18 #1 & Opus R18 #1).
      {
        const envWhFence = billingEnv();
        envWhFence.fake.customers.set('cus_whf_A', {
          id: 'cus_whf_A',
          accountId: null,
          email: null,
          name: null,
          metadata: {},
        });
        envWhFence.fake.customers.set('cus_whf_C', {
          id: 'cus_whf_C',
          accountId: null,
          email: null,
          name: null,
          metadata: {},
        });
        const hookWhFence = envWhFence.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          missingCustomerCacheTtlMs: 30_000,
        });
        let releaseColdA!: (rows: unknown[]) => void;
        let coldAStarted!: () => void;
        let releaseResub1!: (rows: unknown[]) => void;
        let resub1Started!: () => void;
        let releaseResub2!: (rows: unknown[]) => void;
        let resub2Started!: () => void;
        let phase: 'coldA' | 'resub' | 'C' = 'coldA';
        let resubCalls = 0;
        const dbWhFence = {
          async execute(query: unknown) {
            const rawSql = JSON.stringify(query);
            if (rawSql.includes('updated_at')) return [];
            if (phase === 'coldA') {
              phase = 'resub';
              coldAStarted();
              return new Promise<unknown[]>((r) => {
                releaseColdA = r;
              });
            }
            if (phase === 'resub') {
              resubCalls++;
              if (resubCalls === 1) {
                resub1Started();
                return new Promise<unknown[]>((r) => {
                  releaseResub1 = r;
                });
              }
              phase = 'C';
              resub2Started();
              return new Promise<unknown[]>((r) => {
                releaseResub2 = r;
              });
            }
            return [{ provider_customer_id: 'cus_whf_C' }];
          },
        };
        const coldAGate = new Promise<void>((r) => {
          coldAStarted = r;
        });
        const coldP = hookWhFence(makeRecord('18h-cold', 'tenant-whf'), undefined, dbWhFence);
        await coldAGate;
        const resub1Gate = new Promise<void>((r) => {
          resub1Started = r;
        });
        const resub2Gate = new Promise<void>((r) => {
          resub2Started = r;
        });
        const resubP = hookWhFence.resubmit(makeRecord('18h-resub', 'tenant-whf'), dbWhFence);
        await resub1Gate;
        // Trigger a real webhook rejecting `cus_whf_B` (not registered in fake.customers -> missing)
        await hookWhFence(makeRecord('18h-trig-b', 'tenant-whf-other'), undefined, {
          async execute() {
            return [{ provider_customer_id: 'cus_whf_B' }];
          },
        }).catch(() => {});
        const rejEvent = envWhFence.fake.meterErrorReport();
        if (rejEvent) {
          await deliverTestWebhook(envWhFence.payments, envWhFence.ctx, rejEvent);
        }
        // Resubmit attempt 1 sees rejected B and pauses on retry attempt 2
        releaseResub1([{ provider_customer_id: 'cus_whf_B' }]);
        await resub2Gate;
        // Now release delayed older cold lookup A — must NOT meter or cache A!
        releaseColdA([{ provider_customer_id: 'cus_whf_A' }]);
        await coldP;
        releaseResub2([{ provider_customer_id: 'cus_whf_C' }]);
        await resubP;
        await hookWhFence(makeRecord('18h-after', 'tenant-whf'), undefined, dbWhFence);
        expect(envWhFence.fake.usage.some((u) => u.customerId === 'cus_whf_A')).toBe(false);
        expect(envWhFence.fake.usage.some((u) => u.customerId === 'cus_whf_C')).toBe(true);
      }

      // 18i. Identifier-too-long rejection on `resubmit()` still fences an older delayed
      //      cold lookup of A (Astra R18 #2).
      {
        const envIdLen = billingEnv();
        const longB = `cus_${'b'.repeat(60)}`;
        envIdLen.fake.customers.set('cus_idl_A', {
          id: 'cus_idl_A',
          accountId: null,
          email: null,
          name: null,
          metadata: {},
        });
        envIdLen.fake.customers.set('cus_idl_C', {
          id: 'cus_idl_C',
          accountId: null,
          email: null,
          name: null,
          metadata: {},
        });
        const hookIdLen = envIdLen.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          missingCustomerCacheTtlMs: 30_000,
        });
        let releaseColdA!: (rows: unknown[]) => void;
        let coldAStarted!: () => void;
        let step = 0;
        const dbIdLen = {
          async execute(query: unknown) {
            const rawSql = JSON.stringify(query);
            if (rawSql.includes('updated_at')) return [];
            step++;
            if (step === 1) {
              coldAStarted();
              return new Promise<unknown[]>((r) => {
                releaseColdA = r;
              });
            }
            if (step === 2) return [{ provider_customer_id: longB }];
            return [{ provider_customer_id: 'cus_idl_C' }];
          },
        };
        const coldAGate = new Promise<void>((r) => {
          coldAStarted = r;
        });
        const coldP = hookIdLen(makeRecord('18i-cold', 'tenant-idl'), undefined, dbIdLen);
        await coldAGate;
        const uuidId = '00000000-0000-4000-8000-000000000001';
        await expect(hookIdLen.resubmit(makeRecord(uuidId, 'tenant-idl'), dbIdLen)).rejects.toThrow(
          /identifier would exceed/,
        );
        releaseColdA([{ provider_customer_id: 'cus_idl_A' }]);
        await coldP;
        expect(envIdLen.fake.usage.some((u) => u.customerId === 'cus_idl_A')).toBe(false);
        expect(envIdLen.fake.usage.some((u) => u.customerId === 'cus_idl_C')).toBe(true);
      }

      // 18j. Concurrent rejected resubmits for an unchanged customer never invalidate each
      //      other or sibling resubmits with a different `rejectedCustomerId` (Astra R18 #3 & Opus R18).
      {
        const envParRej = billingEnv();
        envParRej.fake.customers.set('cus_pr_B', {
          id: 'cus_pr_B',
          accountId: null,
          email: null,
          name: null,
          metadata: {},
        });
        const hookParRej = envParRej.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          missingCustomerCacheTtlMs: 30_000,
        });
        let queries = 0;
        const dbParRej = {
          async execute(query: unknown) {
            const rawSql = JSON.stringify(query);
            if (rawSql.includes('updated_at')) return [];
            queries++;
            await new Promise((r) => setTimeout(r, 1));
            return [{ provider_customer_id: 'cus_pr_B' }];
          },
        };
        const rejBPromises = Array.from({ length: 20 }, (_, i) =>
          hookParRej
            .resubmit(makeRecord(`18j-b-${i}`, 'tenant-pr'), dbParRej, {
              rejectedCustomerId: 'cus_pr_B',
            })
            .then(
              () => 'ok',
              (e: unknown) => (e as { metadata?: { reason?: string } })?.metadata?.reason ?? 'err',
            ),
        );
        const rejAPromises = Array.from({ length: 10 }, (_, i) =>
          hookParRej
            .resubmit(makeRecord(`18j-a-${i}`, 'tenant-pr'), dbParRej, {
              rejectedCustomerId: 'cus_pr_A',
            })
            .then(
              (r) => (r.status === 'resubmitted' ? 'metered' : 'skipped'),
              () => 'err',
            ),
        );
        const [rejBResults, rejAResults] = await Promise.all([
          Promise.all(rejBPromises),
          Promise.all(rejAPromises),
        ]);
        expect(rejBResults.every((r) => r === 'payments_provider_customer_missing')).toBe(true);
        expect(rejAResults.every((r) => r === 'metered')).toBe(true);
        expect(queries).toBe(30);
      }

      // 18k. Newer hook lookup seeing webhook-rejected B synchronously records B and fences
      //      an older paused resubmit reading A so A is never metered or cached (Astra R19 #1 & Opus R19).
      {
        const envHookRej = billingEnv();
        envHookRej.fake.customers.set('cus_hr_A', {
          id: 'cus_hr_A',
          accountId: null,
          email: null,
          name: null,
          metadata: {},
        });
        envHookRej.fake.customers.set('cus_hr_C', {
          id: 'cus_hr_C',
          accountId: null,
          email: null,
          name: null,
          metadata: {},
        });
        const hookRej = envHookRej.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          missingCustomerCacheTtlMs: 30_000,
        });
        let releaseOldResub!: (rows: unknown[]) => void;
        let oldResubStarted!: () => void;
        let releaseHookB!: (rows: unknown[]) => void;
        let hookBStarted!: () => void;
        let releaseHookRetry!: (rows: unknown[]) => void;
        let hookRetryStarted!: () => void;
        let q = 0;
        const dbHookRej = {
          async execute(query: unknown) {
            const rawSql = JSON.stringify(query);
            if (rawSql.includes('updated_at')) return [];
            q++;
            if (q === 1) {
              oldResubStarted();
              return new Promise<unknown[]>((r) => {
                releaseOldResub = r;
              });
            }
            if (q === 2) {
              hookBStarted();
              return new Promise<unknown[]>((r) => {
                releaseHookB = r;
              });
            }
            if (q === 3) {
              hookRetryStarted();
              return new Promise<unknown[]>((r) => {
                releaseHookRetry = r;
              });
            }
            return [{ provider_customer_id: 'cus_hr_C' }];
          },
        };
        const oldGate = new Promise<void>((r) => {
          oldResubStarted = r;
        });
        const oldP = hookRej.resubmit(makeRecord('18k-old', 'tenant-hr'), dbHookRej);
        await oldGate;
        const hookBGate = new Promise<void>((r) => {
          hookBStarted = r;
        });
        const hookRetryGate = new Promise<void>((r) => {
          hookRetryStarted = r;
        });
        const hookP = hookRej(makeRecord('18k-hook', 'tenant-hr'), undefined, dbHookRej);
        await hookBGate;
        // Reject cus_hr_B via signed webhook before hookB finishes
        await hookRej(makeRecord('18k-rej-trig', 'tenant-hr-other'), undefined, {
          async execute() {
            return [{ provider_customer_id: 'cus_hr_B' }];
          },
        }).catch(() => {});
        const rejEv = envHookRej.fake.meterErrorReport();
        if (rejEv) {
          await deliverTestWebhook(envHookRej.payments, envHookRej.ctx, rejEv);
        }
        // Hook lookup returns rejected B and pauses on its retry
        releaseHookB([{ provider_customer_id: 'cus_hr_B' }]);
        await hookRetryGate;
        // Release older resubmit returning obsolete A — must NOT meter or cache A!
        releaseOldResub([{ provider_customer_id: 'cus_hr_A' }]);
        await oldP;
        releaseHookRetry([{ provider_customer_id: 'cus_hr_C' }]);
        await hookP;
        await hookRej(makeRecord('18k-third', 'tenant-hr'), undefined, dbHookRej);
        expect(envHookRej.fake.usage.some((u) => u.customerId === 'cus_hr_A')).toBe(false);
        expect(envHookRej.fake.usage.some((u) => u.customerId === 'cus_hr_C')).toBe(true);
      }

      // 18l. Newer hook lookup returning B after 4 unrelated overflows synchronously records
      //      B in the `.then()` handler so releasing an older 4th resubmit lookup of A after
      //      only two microtasks still refuses A (Astra R19 #2).
      {
        let now = 80_000;
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
        try {
          const envOvSync = billingEnv();
          envOvSync.fake.customers.set('cus_ovs_A', {
            id: 'cus_ovs_A',
            accountId: null,
            email: null,
            name: null,
            metadata: {},
          });
          envOvSync.fake.customers.set('cus_ovs_B', {
            id: 'cus_ovs_B',
            accountId: null,
            email: null,
            name: null,
            metadata: {},
          });
          const hookOvSync = envOvSync.payments.billing.aiUsageBridge({
            meter: 'aiTokens',
            value: 'tokens',
            missingCustomerCacheTtlMs: 30_000,
            customerRevalidateMs: 5,
          });
          const unrelatedOverflow = Array.from({ length: 501 }, (_, idx) => ({
            tenant_id: `other-ovs-${idx}`,
            owner_id: `other-ovs-${idx}`,
            livemode: false,
            provider_customer_id: `cus_other_ovs_${idx}`,
          }));
          let releaseResub!: (rows: unknown[]) => void;
          let resubStarted!: () => void;
          let releaseHookB!: (rows: unknown[]) => void;
          let hookBStarted!: () => void;
          let hookPhase = false;
          let hookCalls = 0;
          const dbOvSync = {
            async execute(query: unknown) {
              const rawSql = JSON.stringify(query);
              if (rawSql.includes('updated_at')) return unrelatedOverflow;
              if (rawSql.includes('tenant-ovs-trig')) return [];
              if (rawSql.includes('tenant-ovs-target')) {
                if (hookPhase) {
                  hookCalls++;
                  if (hookCalls === 1) {
                    hookBStarted();
                    return new Promise<unknown[]>((r) => {
                      releaseHookB = r;
                    });
                  }
                  return [{ provider_customer_id: 'cus_ovs_B' }];
                }
                resubStarted();
                return new Promise<unknown[]>((r) => {
                  releaseResub = r;
                });
              }
              return [];
            },
          };
          let gate = new Promise<void>((r) => {
            resubStarted = r;
          });
          const resubP = hookOvSync.resubmit(
            makeRecord('18l-resub', 'tenant-ovs-target'),
            dbOvSync,
          );
          for (let a = 0; a < 3; a++) {
            await gate;
            now += 10;
            await hookOvSync(makeRecord(`18l-trig-${a}`, 'tenant-ovs-trig'), undefined, dbOvSync);
            gate = new Promise<void>((r) => {
              resubStarted = r;
            });
            releaseResub([{ provider_customer_id: 'cus_ovs_A' }]);
          }
          // 4th attempt of resubmit starts against A
          await gate;
          // Newer hook lookup starts against B
          hookPhase = true;
          const hookBGate = new Promise<void>((r) => {
            hookBStarted = r;
          });
          const hookP = hookOvSync(
            makeRecord('18l-hook', 'tenant-ovs-target'),
            undefined,
            dbOvSync,
          );
          await hookBGate;
          // 4th unrelated overflow completes
          now += 10;
          await hookOvSync(makeRecord('18l-trig-3', 'tenant-ovs-trig'), undefined, dbOvSync);
          // Resolve hook lookup B, yield just two microtasks, then immediately release resubmit A
          releaseHookB([{ provider_customer_id: 'cus_ovs_B' }]);
          await Promise.resolve();
          await Promise.resolve();
          releaseResub([{ provider_customer_id: 'cus_ovs_A' }]);
          await expect(resubP).rejects.toThrow(/changed repeatedly/);
          await hookP;
          expect(envOvSync.fake.usage.some((u) => u.customerId === 'cus_ovs_A')).toBe(false);
          expect(envOvSync.fake.usage.some((u) => u.customerId === 'cus_ovs_B')).toBe(true);
        } finally {
          clock.mockRestore();
        }
      }

      // 18m. Unnamed webhook rejection (`onUsageRejected(null)`) prevents an older resubmit
      //      or provider-error retry from caching stale customer A (Astra R20 #1 & Opus R20 #1).
      {
        const envNullRej = billingEnv();
        envNullRej.fake.customers.set('cus_nr_A', {
          id: 'cus_nr_A',
          accountId: null,
          email: null,
          name: null,
          metadata: {},
        });
        envNullRej.fake.customers.set('cus_nr_B', {
          id: 'cus_nr_B',
          accountId: null,
          email: null,
          name: null,
          metadata: {},
        });
        const hookNullRej = envNullRej.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          missingCustomerCacheTtlMs: 30_000,
          customerRevalidateMs: 0,
        });
        let releaseResubA!: (rows: unknown[]) => void;
        let resubAStarted!: () => void;
        let targetQueries = 0;
        const dbNullRej = {
          async execute() {
            targetQueries++;
            if (targetQueries === 1) {
              resubAStarted();
              return new Promise<unknown[]>((r) => {
                releaseResubA = r;
              });
            }
            return [{ provider_customer_id: 'cus_nr_B' }];
          },
        };
        const resubGate = new Promise<void>((r) => {
          resubAStarted = r;
        });
        const resubP = hookNullRej.resubmit(makeRecord('18m-resub', 'tenant-nr'), dbNullRej);
        await resubGate;
        // Deliver an unnamed usage rejection webhook (`customerInSample: false` -> onUsageRejected(null))
        await hookNullRej(makeRecord('18m-rej-trig', 'tenant-nr-other'), undefined, {
          async execute() {
            return [{ provider_customer_id: 'cus_nr_unknown' }];
          },
        }).catch(() => {});
        const nullRejEv = envNullRej.fake.meterErrorReport({ customerInSample: false });
        expect(nullRejEv).not.toBeNull();
        if (nullRejEv) {
          await deliverTestWebhook(envNullRej.payments, envNullRej.ctx, nullRejEv);
        }
        // Older resubmit A resolves after the unnamed rejection -> must NOT cache A
        releaseResubA([{ provider_customer_id: 'cus_nr_A' }]);
        await resubP;
        // Subsequent hook must query DB fresh (not serve cached A) and meter B
        await hookNullRej(makeRecord('18m-next', 'tenant-nr'), undefined, dbNullRej);
        expect(targetQueries).toBe(2);
        const sentIds = envNullRej.fake.usage
          .filter((u) => u.identifier.includes('18m-next'))
          .map((u) => u.customerId);
        expect(sentIds).toEqual(['cus_nr_B']);
      }

      // 18n. Provider-error retry resolving B in the same synchronous turn right before an
      //      older paused resubmit reading A synchronously records B and refuses A (Astra R20 #2).
      {
        const envSim = billingEnv();
        const rawSimRecord = envSim.fake.recordUsage;
        if (!rawSimRecord) throw new Error('fake provider does not meter usage');
        const origSimRecord = rawSimRecord.bind(envSim.fake);
        let releaseGoneSend!: () => void;
        let goneSendStarted!: () => void;
        const goneSendGate = new Promise<void>((r) => {
          goneSendStarted = r;
        });
        vi.spyOn(envSim.fake, 'recordUsage').mockImplementation(async (input) => {
          if (!envSim.fake.customers.has(input.customerId)) {
            goneSendStarted();
            await new Promise<void>((r) => {
              releaseGoneSend = r;
            });
            throw new PlumbusError(ErrorCode.Validation, `No such customer ${input.customerId}`, {
              reason: 'payments_provider_customer_missing',
            });
          }
          return origSimRecord(input);
        });
        envSim.fake.customers.set('cus_s2_A', {
          id: 'cus_s2_A',
          accountId: null,
          email: null,
          name: null,
          metadata: {},
        });
        envSim.fake.customers.set('cus_s2_B', {
          id: 'cus_s2_B',
          accountId: null,
          email: null,
          name: null,
          metadata: {},
        });
        const hookSim = envSim.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          missingCustomerCacheTtlMs: 30_000,
          customerRevalidateMs: 0,
        });
        let s2q = 0;
        let relOldA!: (rows: unknown[]) => void;
        let oldAStarted!: () => void;
        let relNewB!: (rows: unknown[]) => void;
        let newBStarted!: () => void;
        const dbSim = {
          execute(): Promise<unknown[]> {
            s2q++;
            if (s2q === 1) {
              // Hook initial lookup gets missing customer -> pauses during first send
              return Promise.resolve([{ provider_customer_id: 'cus_s2_gone' }]);
            }
            if (s2q === 2) {
              oldAStarted();
              return new Promise<unknown[]>((r) => {
                relOldA = r;
              });
            }
            if (s2q === 3) {
              newBStarted();
              return new Promise<unknown[]>((r) => {
                relNewB = r;
              });
            }
            return Promise.resolve([{ provider_customer_id: 'cus_s2_B' }]);
          },
        };
        const retryHookP = hookSim(makeRecord('18n-retry', 'tenant-s2'), undefined, dbSim);
        await goneSendGate;
        // Start older resubmit reading A while hook's initial send is still in flight
        const oldAGate = new Promise<void>((r) => {
          oldAStarted = r;
        });
        const oldResubP = hookSim.resubmit(makeRecord('18n-old', 'tenant-s2'), dbSim);
        await oldAGate;
        // Fail the hook's initial send so provider-error retry starts reading B (newer readSeq)
        const newBGate = new Promise<void>((r) => {
          newBStarted = r;
        });
        releaseGoneSend();
        await newBGate;
        // Resolve newer provider retry B and older resubmit A in the exact same turn
        relNewB([{ provider_customer_id: 'cus_s2_B' }]);
        relOldA([{ provider_customer_id: 'cus_s2_A' }]);
        await Promise.all([oldResubP, retryHookP]);
        expect(envSim.fake.usage.some((u) => u.customerId === 'cus_s2_A')).toBe(false);
        expect(envSim.fake.usage.some((u) => u.customerId === 'cus_s2_B')).toBe(true);
      }

      // 18o. Older change check completing mid-read of newer customer B records B and
      //      evicts older cached A so subsequent hooks do not serve stale A while B's
      //      retry is pending (Opus R20 #2).
      {
        let now = 90_000;
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
        try {
          const envSup = billingEnv();
          envSup.fake.customers.set('cus_s2o_A', {
            id: 'cus_s2o_A',
            accountId: null,
            email: null,
            name: null,
            metadata: {},
          });
          envSup.fake.customers.set('cus_s2o_B', {
            id: 'cus_s2o_B',
            accountId: null,
            email: null,
            name: null,
            metadata: {},
          });
          const hookSup = envSup.payments.billing.aiUsageBridge({
            meter: 'aiTokens',
            value: 'tokens',
            missingCustomerCacheTtlMs: 30_000,
            customerRevalidateMs: 5,
          });
          let relCC!: (rows: unknown[]) => void;
          let ccStarted!: () => void;
          let relResubA!: (rows: unknown[]) => void;
          let resubAStarted!: () => void;
          let relReadB!: (rows: unknown[]) => void;
          let readBStarted!: () => void;
          let relRetryB!: (rows: unknown[]) => void;
          let retryBStarted!: () => void;
          let targetQ = 0;
          let ccCount = 0;
          const dbSup = {
            async execute(query: unknown) {
              const rawSql = JSON.stringify(query);
              if (rawSql.includes('updated_at')) {
                ccCount++;
                if (ccCount === 1) {
                  ccStarted();
                  return new Promise<unknown[]>((r) => {
                    relCC = r;
                  });
                }
                return [];
              }
              if (rawSql.includes('tenant-s2o-trig')) return [];
              targetQ++;
              if (targetQ === 1) {
                resubAStarted();
                return new Promise<unknown[]>((r) => {
                  relResubA = r;
                });
              }
              if (targetQ === 2) {
                readBStarted();
                return new Promise<unknown[]>((r) => {
                  relReadB = r;
                });
              }
              if (targetQ === 3) {
                retryBStarted();
                return new Promise<unknown[]>((r) => {
                  relRetryB = r;
                });
              }
              return [{ provider_customer_id: 'cus_s2o_B' }];
            },
          };
          // Initialize checkedAt
          await hookSup(makeRecord('18o-init', 'tenant-s2o-trig'), undefined, dbSup);
          // 1. Start change check that observes A
          now += 10;
          const ccGate = new Promise<void>((r) => {
            ccStarted = r;
          });
          const ccP = hookSup(makeRecord('18o-cc', 'tenant-s2o-trig'), undefined, dbSup);
          await ccGate;
          // 2. Older resubmit starts reading A, then newer hook starts reading B
          const resubAGate = new Promise<void>((r) => {
            resubAStarted = r;
          });
          const resubAP = hookSup.resubmit(makeRecord('18o-resubA', 'tenant-s2o'), dbSup);
          await resubAGate;
          const readBGate = new Promise<void>((r) => {
            readBStarted = r;
          });
          const resubBP = hookSup.resubmit(makeRecord('18o-readB', 'tenant-s2o'), dbSup);
          await readBGate;
          // 3. Resubmit A finishes and caches A (at older readSeq), then change check finishes reporting A
          relResubA([{ provider_customer_id: 'cus_s2o_A' }]);
          await resubAP;
          relCC([
            {
              tenant_id: 'tenant-s2o',
              owner_id: 'tenant-s2o',
              livemode: false,
              provider_customer_id: 'cus_s2o_A',
            },
          ]);
          await ccP;
          // 4. Read B finishes -> superseded by change check, but MUST record B and evict cached A
          const retryBGate = new Promise<void>((r) => {
            retryBStarted = r;
          });
          relReadB([{ provider_customer_id: 'cus_s2o_B' }]);
          await retryBGate;
          // 5. While B's retry is pending, another hook arrives -> must NOT serve cached A!
          const thirdP = hookSup(makeRecord('18o-third', 'tenant-s2o'), undefined, dbSup);
          relRetryB([{ provider_customer_id: 'cus_s2o_B' }]);
          await Promise.all([resubBP, thirdP]);
          const thirdIds = envSup.fake.usage
            .filter((u) => u.identifier.includes('18o-third'))
            .map((u) => u.customerId);
          expect(thirdIds).toEqual(['cus_s2o_B']);
        } finally {
          clock.mockRestore();
        }
      }

      // 18p. Per-owner pending protection stays active across the entire hook resolution
      //      loop so 1,025 concurrent unrelated pending resubmits cannot prune newer
      //      confirmation of B before an older lookup of A finishes validating (Astra R21/R22).
      for (const maxEntries of [0, 1]) {
        const envPrune = billingEnv();
        const rawPruneRecord = envPrune.fake.recordUsage;
        if (!rawPruneRecord) throw new Error('fake provider does not meter usage');
        const origPruneRecord = rawPruneRecord.bind(envPrune.fake);
        const unrelatedSendReleases: Array<() => void> = [];
        let unrelatedHeld = 0;
        let allUnrelatedHeld!: () => void;
        const allUnrelatedHeldGate = new Promise<void>((r) => {
          allUnrelatedHeld = r;
        });
        vi.spyOn(envPrune.fake, 'recordUsage').mockImplementation(async (input) => {
          if (input.customerId.startsWith('cus_prn_u_')) {
            unrelatedHeld++;
            if (unrelatedHeld === 1_025) allUnrelatedHeld();
            await new Promise<void>((r) => {
              unrelatedSendReleases.push(r);
            });
          }
          return origPruneRecord(input);
        });
        for (const cid of ['cus_prn_A', 'cus_prn_B', 'cus_prn_C']) {
          envPrune.fake.customers.set(cid, {
            id: cid,
            accountId: null,
            email: null,
            name: null,
            metadata: {},
          });
        }
        for (let i = 0; i < 1_025; i++) {
          envPrune.fake.customers.set(`cus_prn_u_${i}`, {
            id: `cus_prn_u_${i}`,
            accountId: null,
            email: null,
            name: null,
            metadata: {},
          });
        }
        const hookPrune = envPrune.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          missingCustomerCacheTtlMs: 30_000,
          customerCacheMaxEntries: maxEntries,
          customerRevalidateMs: 0,
        });
        let releaseHookA!: (rows: unknown[]) => void;
        let hookAStarted!: () => void;
        let releaseResubB!: (rows: unknown[]) => void;
        let resubBStarted!: () => void;
        let targetQ = 0;
        const dbPrune = {
          execute(query: unknown): Promise<unknown[]> {
            const rawSql = JSON.stringify(query);
            const match = rawSql.match(/tenant-prn-u-(\d+)/);
            if (match) {
              return Promise.resolve([{ provider_customer_id: `cus_prn_u_${match[1]}` }]);
            }
            targetQ++;
            if (targetQ === 1) {
              hookAStarted();
              return new Promise<unknown[]>((r) => {
                releaseHookA = r;
              });
            }
            if (targetQ === 2) {
              resubBStarted();
              return new Promise<unknown[]>((r) => {
                releaseResubB = r;
              });
            }
            return Promise.resolve([{ provider_customer_id: 'cus_prn_C' }]);
          },
        };
        // 1. Hold 1,025 unrelated resubmits inside provider dispatch so their confirmations
        //    fill confirmedByKey (> 1,024) and remain protected by pendingLookupKeys.
        const unrelatedPs = Array.from({ length: 1_025 }, (_, i) =>
          hookPrune.resubmit(makeRecord(`18p-u-${i}`, `tenant-prn-u-${i}`), dbPrune),
        );
        await allUnrelatedHeldGate;
        // 2. Start hook A, then resubmit B with rejectedCustomerId: 'cus_prn_B'.
        const hookAGate = new Promise<void>((r) => {
          hookAStarted = r;
        });
        const hookAP = hookPrune(makeRecord('18p-hookA', 'tenant-prn-target'), undefined, dbPrune);
        await hookAGate;
        const resubBGate = new Promise<void>((r) => {
          resubBStarted = r;
        });
        const resubBP = hookPrune
          .resubmit(makeRecord('18p-resubB', 'tenant-prn-target'), dbPrune, {
            rejectedCustomerId: 'cus_prn_B',
          })
          .catch(() => {});
        await resubBGate;
        // 3. Resolve direct DB promises A then B in the same synchronous turn.
        releaseHookA([{ provider_customer_id: 'cus_prn_A' }]);
        releaseResubB([{ provider_customer_id: 'cus_prn_B' }]);
        await Promise.all([hookAP, resubBP]);
        for (const rel of unrelatedSendReleases) rel();
        await Promise.all(unrelatedPs);
        // 4. Hook must never meter stale A; it must re-read and meter only C.
        const targetUsage = envPrune.fake.usage
          .filter((u) => u.identifier.includes('18p-hookA'))
          .map((u) => u.customerId);
        expect(targetUsage).toEqual(['cus_prn_C']);
      }

      // 16c. Webhook `onUsageRejected(cus_bad)` arriving while an outstanding lookup returning
      //      `cus_bad` is in flight invalidates `cus_bad` and re-resolves the replacement (Astra R12 #3).
      {
        const envRejSelf = billingEnv();
        const hookRejSelf = envRejSelf.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          missingCustomerCacheTtlMs: 30_000,
          customerRevalidateMs: 0,
        });
        let releaseFirst!: (rows: unknown[]) => void;
        let firstStarted!: () => void;
        let q = 0;
        const dbRejSelf = {
          async execute() {
            q++;
            if (q === 1) {
              firstStarted();
              return new Promise<unknown[]>((r) => {
                releaseFirst = r;
              });
            }
            return [{ provider_customer_id: 'cus_16c_good' }];
          },
        };
        const fGate = new Promise<void>((r) => {
          firstStarted = r;
        });
        const callP = hookRejSelf(makeRecord('16c-1', 'tenant-16c'), undefined, dbRejSelf);
        await fGate;
        await envRejSelf.fake.recordUsage?.({
          customerId: 'cus_16c_bad',
          eventName: 'ai_tokens',
          value: 1,
          identifier: 'plumbus-ai:16c-seed',
          timestamp: new Date('2026-06-01T00:00:00Z'),
        });
        envRejSelf.fake.customers.delete('cus_16c_bad');
        const report = envRejSelf.fake.meterErrorReport();
        if (report) {
          await deliverTestWebhook(envRejSelf.payments, envRejSelf.ctx, report);
        }
        releaseFirst([{ provider_customer_id: 'cus_16c_bad' }]);
        await callP;
        expect(
          envRejSelf.fake.usage.some(
            (u) => u.customerId === 'cus_16c_bad' && u.identifier === 'plumbus-ai:16c-1',
          ),
        ).toBe(false);
        expect(
          envRejSelf.fake.usage.some(
            (u) => u.customerId === 'cus_16c_good' && u.identifier === 'plumbus-ai:16c-1',
          ),
        ).toBe(true);
      }

      // 16d. 1,025 unrelated paid fills with `customerCacheMaxEntries: 1` while an owner lookup
      //      is pending never evict that owner's confirmation (Astra R12 #4).
      {
        const envChurn = billingEnv();
        const hookChurn = envChurn.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          missingCustomerCacheTtlMs: 30_000,
          customerCacheMaxEntries: 1,
          customerRevalidateMs: 0,
        });
        let releaseSlowCold!: (rows: unknown[]) => void;
        let slowColdStarted!: () => void;
        let targetCalls = 0;
        const dbChurn = {
          async execute(query: unknown) {
            const rawSql = JSON.stringify(query);
            if (rawSql.includes('tenant-target')) {
              targetCalls++;
              if (targetCalls === 1) {
                slowColdStarted();
                return new Promise<unknown[]>((r) => {
                  releaseSlowCold = r;
                });
              }
              return [{ provider_customer_id: 'cus_target_new' }];
            }
            return [{ provider_customer_id: 'cus_other_churn' }];
          },
        };
        const tGate = new Promise<void>((r) => {
          slowColdStarted = r;
        });
        const slowP = hookChurn(makeRecord('16d-slow', 'tenant-target'), undefined, dbChurn);
        await tGate;
        await hookChurn.resubmit(makeRecord('16d-resub', 'tenant-target'), dbChurn);
        for (let i = 0; i < 1_025; i++) {
          await hookChurn(makeRecord(`16d-fill-${i}`, `tenant-fill-${i}`), undefined, dbChurn);
        }
        releaseSlowCold([{ provider_customer_id: 'cus_target_old' }]);
        await slowP;
        expect(envChurn.fake.usage.some((u) => u.customerId === 'cus_target_old')).toBe(false);
        expect(
          envChurn.fake.usage.some(
            (u) => u.customerId === 'cus_target_new' && u.identifier === 'plumbus-ai:16d-slow',
          ),
        ).toBe(true);
      }

      // 16e. Repeated 501-row change-check overflows (`dropAll()`) never drop metering for an
      //      unchanged customer (Astra R12 #5).
      {
        const envDrop = billingEnv();
        const hookDrop = envDrop.payments.billing.aiUsageBridge({
          meter: 'aiTokens',
          value: 'tokens',
          missingCustomerCacheTtlMs: 30_000,
          customerRevalidateMs: 1,
        });
        let now = 600_000_000;
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
        try {
          const overflowRows = Array.from({ length: 501 }, (_, i) => ({
            tenant_id: `tenant-ov-${i}`,
            owner_id: `tenant-ov-${i}`,
            livemode: false,
            provider_customer_id: `cus_ov_${i}`,
          }));
          let releaseSlow!: (rows: unknown[]) => void;
          let slowStarted!: () => void;
          let q = 0;
          const dbDrop = {
            async execute(query: unknown) {
              const rawSql = JSON.stringify(query);
              if (rawSql.includes('updated_at')) return overflowRows;
              if (rawSql.includes('tenant-ov-trig')) return [];
              q++;
              if (q === 1) {
                slowStarted();
                return new Promise<unknown[]>((r) => {
                  releaseSlow = r;
                });
              }
              return [{ provider_customer_id: 'cus_ov_target' }];
            },
          };
          const ovGate = new Promise<void>((r) => {
            slowStarted = r;
          });
          const ovP = hookDrop(makeRecord('16e-1', 'tenant-ov-target'), undefined, dbDrop);
          await ovGate;
          for (let i = 0; i < 6; i++) {
            now += 10;
            await hookDrop(makeRecord(`16e-trig-${i}`, 'tenant-ov-trig'), undefined, dbDrop);
          }
          releaseSlow([{ provider_customer_id: 'cus_ov_target' }]);
          await ovP;
          expect(envDrop.fake.usage).toHaveLength(1);
          expect(envDrop.fake.usage[0]?.customerId).toBe('cus_ov_target');
        } finally {
          clock.mockRestore();
        }
      }
    });
  });

  it('sees a feature another process grants in the same context at once, by default', async () => {
    const env = billingEnv();
    await subscribed(env, 'team', 1);
    expect(await env.payments.billing.hasFeature(env.ctx, 'sso')).toBe(false);
    const [granted] = await env.data.PaymentEntitlement.findMany({});
    const { id: _id, createdAt: _createdAt, updatedAt: _updatedAt, ...rest } = granted;
    await env.data.PaymentEntitlement.create({ ...rest, feature: 'sso' });
    expect(await env.payments.billing.hasFeature(env.ctx, 'sso')).toBe(true);
  });

  it('memoizes owner entitlements per ExecutionContext across repeated and distinct feature checks', async () => {
    const env = cachedBillingEnv();
    await subscribed(env, 'team', 1);
    const customerSpy = vi.spyOn(env.data.PaymentBillingCustomer, 'findMany');
    const entitlementSpy = vi.spyOn(env.data.PaymentEntitlement, 'findMany');

    expect(await env.payments.billing.hasFeature(env.ctx, 'ai')).toBe(true);
    expect(await env.payments.billing.hasFeature(env.ctx, 'ai')).toBe(true);
    expect(await env.payments.billing.hasFeature(env.ctx, 'projects')).toBe(true);
    expect(await env.payments.billing.hasFeature(env.ctx, 'sso')).toBe(false);
    expect(await env.payments.billing.features(env.ctx)).toEqual(['ai', 'projects']);

    expect(customerSpy).toHaveBeenCalledTimes(1);
    expect(entitlementSpy).toHaveBeenCalledTimes(1);
    expect(entitlementSpy).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant-a' }), {
      orderBy: 'feature',
      orderDir: 'asc',
      limit: 100,
      offset: 0,
    });
  });

  describe('hasFeature per-context memoization and isolation', () => {
    it('coalesces concurrent Promise.all hasFeature checks into one DB load', async () => {
      const env = cachedBillingEnv();
      await subscribed(env, 'team', 1);
      const customerSpy = vi.spyOn(env.data.PaymentBillingCustomer, 'findMany');
      const entitlementSpy = vi.spyOn(env.data.PaymentEntitlement, 'findMany');

      const results = await Promise.all([
        env.payments.billing.hasFeature(env.ctx, 'ai'),
        env.payments.billing.hasFeature(env.ctx, 'projects'),
        env.payments.billing.hasFeature(env.ctx, 'sso'),
      ]);
      expect(results).toEqual([true, true, false]);
      expect(customerSpy).toHaveBeenCalledTimes(1);
      expect(entitlementSpy).toHaveBeenCalledTimes(1);
    });

    it('memoizes seller-owned billing lookups including merchant account resolution', async () => {
      const env = await onboardedSeller({
        billing: { ...plans, entitlementCacheMs: 5_000, customer: 'seller' },
        appId: 'myapp',
      });
      await env.payments.syncCatalog();
      await env.run('subscribeToPlan', { plan: 'team', price: 'monthly', quantity: 1 });
      const checkout = [...env.fake.subscriptionCheckouts.values()].at(-1);
      if (!checkout) throw new Error('no checkout');
      const sub = env.fake.completeSubscriptionCheckout(checkout.id);
      await deliverTestWebhook(
        env.payments,
        env.ctx,
        env.fake.event('subscription_checkout', checkout.id),
      );
      await deliverTestWebhook(
        env.payments,
        env.ctx,
        env.fake.event('entitlements', sub.customerId),
      );

      const data = env.ctx.data as any;
      const merchantSpy = vi.spyOn(data.PaymentMerchantAccount, 'findMany');
      const customerSpy = vi.spyOn(data.PaymentBillingCustomer, 'findMany');
      const entitlementSpy = vi.spyOn(data.PaymentEntitlement, 'findMany');

      expect(await env.payments.billing.hasFeature(env.ctx, 'ai')).toBe(true);
      expect(await env.payments.billing.hasFeature(env.ctx, 'projects')).toBe(true);
      expect(await env.payments.billing.hasFeature(env.ctx, 'sso')).toBe(false);
      expect(merchantSpy).toHaveBeenCalledTimes(1);
      expect(customerSpy).toHaveBeenCalledTimes(1);
      expect(entitlementSpy).toHaveBeenCalledTimes(1);
    });

    it('isolates cached entries across distinct contexts, tenants, users, and explicit owners', async () => {
      const env = cachedBillingEnv();
      await subscribed(env, 'team', 1);

      // Warm cache on env.ctx (tenant-a)
      expect(await env.payments.billing.hasFeature(env.ctx, 'ai')).toBe(true);

      // 1. Distinct ctx for the same tenant queries DB independently (no cross-request staleness)
      const secondCtxSameTenant = withAuth(env.ctx, { ...env.ctx.auth });
      const entitlementSpy = vi.spyOn(env.data.PaymentEntitlement, 'findMany');
      expect(await env.payments.billing.hasFeature(secondCtxSameTenant, 'ai')).toBe(true);
      expect(entitlementSpy).toHaveBeenCalledTimes(1);

      // 2. Different tenant ctx never sees tenant-a's entitlements
      const tenantBCtx = withAuth(env.ctx, {
        userId: 'admin-2',
        tenantId: 'tenant-b',
        roles: ['admin'],
        scopes: [],
        provider: 'test',
      });
      expect(await env.payments.billing.hasFeature(tenantBCtx, 'ai')).toBe(false);

      // 3. In-place auth mutation on the same ctx never leaks tenant-a's entitlements to tenant-b
      const mutableCtx = withAuth(env.ctx, { ...env.ctx.auth });
      expect(await env.payments.billing.hasFeature(mutableCtx, 'ai')).toBe(true);
      (mutableCtx as any).auth = { ...mutableCtx.auth, tenantId: 'tenant-b' };
      expect(await env.payments.billing.hasFeature(mutableCtx, 'ai')).toBe(false);

      // 4. Explicit owner override is isolated from implicit owner on the same ctx
      expect(
        await env.payments.billing.hasFeature(env.ctx, 'ai', {
          ownerType: 'user',
          ownerId: 'other-user',
        }),
      ).toBe(false);
      expect(await env.payments.billing.hasFeature(env.ctx, 'ai')).toBe(true);
    });

    it('invalidates cached entitlements after applyEntitlements() via webhook or same ctx', async () => {
      const env = cachedBillingEnv();
      const { sub } = await subscribed(env, 'starter');

      // Warm cache on env.ctx
      expect(await env.payments.billing.hasFeature(env.ctx, 'projects')).toBe(true);
      expect(await env.payments.billing.hasFeature(env.ctx, 'ai')).toBe(false);

      // Upgrade plan and deliver entitlements webhook (runs in workerCtx)
      await env.run('changePlan', { plan: 'team', price: 'monthly', quantity: 1 });
      await env.deliver('entitlements', sub.customerId);

      // Original env.ctx must immediately observe the updated entitlements
      expect(await env.payments.billing.hasFeature(env.ctx, 'ai')).toBe(true);
      expect(await env.payments.billing.features(env.ctx)).toEqual(['ai', 'projects']);

      // Direct applyProviderState call in the same ctx also invalidates immediately
      const customer = (await env.data.PaymentBillingCustomer.findMany({}))[0];
      const ledger = (await env.data.PaymentProviderEvent.findMany({}))[0];
      const serviceCtx = withAuth(env.ctx, {
        userId: 'payments-webhook',
        tenantId: 'tenant-a',
        roles: ['system'],
        scopes: [],
        provider: 'test',
      });
      expect(await env.payments.billing.hasFeature(serviceCtx, 'ai')).toBe(true);
      await env.run(
        'applyProviderState',
        {
          ledgerId: ledger.id,
          observedAt: new Date().toISOString(),
          changes: [
            {
              kind: 'entitlements',
              customerId: customer.providerCustomerId,
              features: [],
            },
          ],
        },
        serviceCtx,
      );
      expect(await env.payments.billing.hasFeature(serviceCtx, 'ai')).toBe(false);
      expect(await env.payments.billing.hasFeature(env.ctx, 'ai')).toBe(false);
    });

    it('does not cache stale values when applyEntitlements() runs while a read is in-flight', async () => {
      const env = cachedBillingEnv();
      const { sub } = await subscribed(env, 'starter');
      const customer = (await env.data.PaymentBillingCustomer.findMany({}))[0];

      const origFindMany = env.data.PaymentEntitlement.findMany.bind(env.data.PaymentEntitlement);
      const gate = { release: () => {} };
      const firstReadStarted = new Promise<void>((resolve) => {
        vi.spyOn(env.data.PaymentEntitlement, 'findMany').mockImplementationOnce(
          async (q, opts) => {
            const rows = await origFindMany(q, opts);
            resolve();
            await new Promise<void>((r) => {
              gate.release = r;
            });
            return rows;
          },
        );
      });

      const inFlight = env.payments.billing.hasFeature(env.ctx, 'ai');
      await firstReadStarted;

      // While first read is paused, apply new entitlements granting 'ai'
      await env.run('changePlan', { plan: 'team', price: 'monthly', quantity: 1 });
      await env.deliver('entitlements', sub.customerId);
      expect(customer).toBeDefined();

      // Release the paused initial read; it returns its snapshot (false) but must NOT poison cache
      gate.release();
      expect(await inFlight).toBe(false);

      // Next call on the same ctx must re-query and see the newly granted 'ai' feature
      expect(await env.payments.billing.hasFeature(env.ctx, 'ai')).toBe(true);
    });

    it('does not poison the cache when a DB lookup fails transiently', async () => {
      const env = cachedBillingEnv();
      await subscribed(env, 'team', 1);

      const spy = vi
        .spyOn(env.data.PaymentEntitlement, 'findMany')
        .mockRejectedValueOnce(new Error('transient db timeout'));

      await expect(env.payments.billing.hasFeature(env.ctx, 'ai')).rejects.toThrow(
        'transient db timeout',
      );
      // Subsequent call on the exact same ctx retries and succeeds
      expect(await env.payments.billing.hasFeature(env.ctx, 'ai')).toBe(true);
      expect(spy).toHaveBeenCalledTimes(2);
    });

    it('returns a fresh copy from features() so caller mutations cannot corrupt the cache', async () => {
      const env = cachedBillingEnv();
      await subscribed(env, 'team', 1);

      const first = await env.payments.billing.features(env.ctx);
      first.push('tampered-feature');
      expect(await env.payments.billing.features(env.ctx)).toEqual(['ai', 'projects']);
      expect(await env.payments.billing.hasFeature(env.ctx, 'tampered-feature')).toBe(false);
    });

    it('paginates beyond core 100-row findMany clamp in hasFeature(), features(), and getPlanSubscription', async () => {
      const env = cachedBillingEnv();
      await subscribed(env, 'starter');
      const [customer] = await env.data.PaymentBillingCustomer.findMany({});

      // Replace existing entitlements with 250 features (`feature-001` .. `feature-250`)
      const existingRows = await env.data.PaymentEntitlement.findMany({});
      for (const row of existingRows) {
        await env.data.PaymentEntitlement.delete(row.id);
      }
      const allFeatures = Array.from(
        { length: 250 },
        (_, i) => `feature-${String(i + 1).padStart(3, '0')}`,
      );
      await env.data.PaymentEntitlement.createMany(
        allFeatures.map((feature, idx) => ({
          id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
          tenantId: 'tenant-a',
          billingCustomerId: customer.id,
          provider: env.fake.id,
          feature,
          syncedAt: new Date(),
        })),
      );

      // Wrap findMany to enforce production core's 100-row limit clamp
      const origFindMany = env.data.PaymentEntitlement.findMany.bind(env.data.PaymentEntitlement);
      const findManySpy = vi
        .spyOn(env.data.PaymentEntitlement, 'findMany')
        .mockImplementation(async (query: any, opts?: any) => {
          const allMatching = await origFindMany(query, {});
          const sorted = [...allMatching].sort((a: any, b: any) =>
            opts?.orderDir === 'desc'
              ? String(b.feature).localeCompare(String(a.feature))
              : String(a.feature).localeCompare(String(b.feature)),
          );
          const clampedLimit = Math.min(opts?.limit ?? 100, 100);
          const offset = opts?.offset ?? 0;
          return sorted.slice(offset, offset + clampedLimit);
        });

      const freshCtx = withAuth(env.ctx, { ...env.ctx.auth });
      expect(await env.payments.billing.hasFeature(freshCtx, 'feature-001')).toBe(true);
      expect(await env.payments.billing.hasFeature(freshCtx, 'feature-150')).toBe(true);
      expect(await env.payments.billing.hasFeature(freshCtx, 'feature-250')).toBe(true);
      expect(await env.payments.billing.hasFeature(freshCtx, 'feature-251')).toBe(false);
      expect(await env.payments.billing.features(freshCtx)).toEqual(allFeatures);
      // 250 rows across 100-row pages = 3 pages (100, 100, 50) loaded once and memoized on freshCtx
      expect(findManySpy).toHaveBeenCalledTimes(3);

      const subView = await env.run<any>('getPlanSubscription', {}, freshCtx);
      expect(subView.features).toEqual(allFeatures);
    });

    it('expires cached entitlements after the 5-second TTL on a long-lived context', async () => {
      let nowMs = Date.parse('2026-12-29T12:00:00.000Z');
      const fake = createFakePaymentProvider();
      const payments = createPayments({
        provider: fake,
        billing: { ...plans, entitlementCacheMs: 5_000 },
        access: { billing: { roles: ['admin'] } },
        urls,
        appId: 'myapp',
      });
      const ctx = createPaymentsTestContext(payments, {
        auth: { userId: 'admin-1', tenantId: 'tenant-a', roles: ['admin'] },
        time: { now: () => new Date(nowMs) },
      });
      const run = async <T = any>(name: string, input: unknown): Promise<T> => {
        const result = await executeCapability(
          (payments.capabilities as Record<string, any>)[name],
          ctx,
          input,
        );
        if (!result.success) throw result.error;
        return result.data as T;
      };
      await payments.syncCatalog();
      await run('subscribeToPlan', { plan: 'team', price: 'monthly', quantity: 1 });
      const checkout = [...fake.subscriptionCheckouts.values()].at(-1);
      if (!checkout) throw new Error('no checkout');
      const sub = fake.completeSubscriptionCheckout(checkout.id);
      await deliverTestWebhook(payments, ctx, fake.event('subscription_checkout', checkout.id));
      await deliverTestWebhook(payments, ctx, fake.event('entitlements', sub.customerId));

      const data = ctx.data as any;
      const entitlementSpy = vi.spyOn(data.PaymentEntitlement, 'findMany');

      // Warm cache on long-lived context
      expect(await payments.billing.hasFeature(ctx, 'ai')).toBe(true);
      expect(entitlementSpy).toHaveBeenCalledTimes(1);

      // Simulate another process revoking 'ai' directly in DB (no in-process invalidation)
      const rows = await data.PaymentEntitlement.findMany({});
      const aiRow = rows.find((r: any) => r.feature === 'ai');
      expect(aiRow).toBeDefined();
      await data.PaymentEntitlement.delete(aiRow.id);
      entitlementSpy.mockClear();

      // Still within 5s TTL -> returns cached value without querying DB
      nowMs += 4_999;
      expect(await payments.billing.hasFeature(ctx, 'ai')).toBe(true);
      expect(entitlementSpy).not.toHaveBeenCalled();

      // At 5s TTL boundary -> cache expires, re-queries DB, and denies revoked feature
      nowMs += 1;
      expect(await payments.billing.hasFeature(ctx, 'ai')).toBe(false);
      expect(entitlementSpy).toHaveBeenCalledTimes(1);
    });

    it('invalidates concurrent readers on post-commit even when they read between in-tx write and commit', async () => {
      const env = cachedBillingEnv();
      await subscribed(env, 'team', 1);
      const [customer] = await env.data.PaymentBillingCustomer.findMany({});
      const [ledger] = await env.data.PaymentProviderEvent.findMany({});

      const readerCtx = withAuth(env.ctx, { ...env.ctx.auth });
      // Snapshot the committed rows before the transaction runs
      const committedRows = await env.data.PaymentEntitlement.findMany({
        tenantId: 'tenant-a',
        billingCustomerId: customer.id,
      });

      // Set up a transaction wrapper where writes stay isolated in a pending queue until commit
      const pendingDeletes: string[] = [];
      let committed = false;
      const txEntitlementRepo = {
        ...env.data.PaymentEntitlement,
        findMany: env.data.PaymentEntitlement.findMany.bind(env.data.PaymentEntitlement),
        createMany: env.data.PaymentEntitlement.createMany.bind(env.data.PaymentEntitlement),
        create: env.data.PaymentEntitlement.create.bind(env.data.PaymentEntitlement),
        delete: async (id: string) => {
          pendingDeletes.push(id);
        },
      };

      const origFindMany = env.data.PaymentEntitlement.findMany.bind(env.data.PaymentEntitlement);
      vi.spyOn(env.data.PaymentEntitlement, 'findMany').mockImplementation(async (q, opts) => {
        if (!committed) return committedRows;
        return origFindMany(q, opts);
      });

      let allowCommit!: () => void;
      const beforeCommitReached = new Promise<void>((resolve) => {
        const allowCommitPromise = new Promise<void>((r) => {
          allowCommit = r;
        });
        const txCtx = {
          ...withAuth(env.ctx, {
            userId: 'payments-webhook',
            tenantId: 'tenant-a',
            roles: ['system'],
            scopes: [],
            provider: 'test',
          }),
          __runtime: {
            ...env.ctx.__runtime,
            withTransaction: async <T>(fn: (scope: any) => Promise<T>): Promise<T> => {
              const deferred: Array<() => Promise<void>> = [];
              const rollback: Array<() => Promise<void>> = [];
              const scope = {
                data: {
                  ...env.ctx.data,
                  PaymentEntitlement: txEntitlementRepo,
                },
                events: env.ctx.events,
                deferred,
                rollback,
              };
              const out = await fn(scope);
              // Pause after handler finishes (immediate in-tx invalidation already ran)
              // but BEFORE commit becomes visible
              resolve();
              await allowCommitPromise;
              // Commit pending deletes to underlying store
              for (const id of pendingDeletes) {
                await env.data.PaymentEntitlement.delete(id);
              }
              committed = true;
              for (const cb of deferred) await cb();
              return out;
            },
          },
        };

        void env.run(
          'applyProviderState',
          {
            ledgerId: ledger.id,
            observedAt: new Date().toISOString(),
            changes: [
              {
                kind: 'entitlements',
                customerId: customer.providerCustomerId,
                features: ['projects'], // revokes 'ai'
              },
            ],
          },
          txCtx as any,
        );
      });

      // Wait until applyEntitlements wrote inside the tx (immediate invalidation fired) but before commit
      await beforeCommitReached;

      // Concurrent reader reads OLD committed rows (still has 'ai') and caches them under the post-write version
      expect(await env.payments.billing.hasFeature(readerCtx, 'ai')).toBe(true);

      // Now commit the transaction (fires deferredPostCommit invalidation)
      allowCommit();
      // Let commit + deferredPostCommit callbacks flush
      await new Promise((r) => setTimeout(r, 10));

      // Concurrent reader must NOT stay stale — post-commit invalidation forces reload and denies 'ai'
      expect(await env.payments.billing.hasFeature(readerCtx, 'ai')).toBe(false);
    });

    it('invalidates cached uncommitted reads when an entitlement transaction rolls back', async () => {
      const env = cachedBillingEnv();
      await subscribed(env, 'starter'); // only 'projects', no 'ai'
      const [customer] = await env.data.PaymentBillingCustomer.findMany({});
      const [ledger] = await env.data.PaymentProviderEvent.findMany({});

      const uncommittedRows: any[] = [];
      let txHandlerCtx!: any;
      const origFindMany = env.data.PaymentEntitlement.findMany.bind(env.data.PaymentEntitlement);
      const txEntitlementRepo = {
        ...env.data.PaymentEntitlement,
        findMany: async (q: any, opts: any) => [
          ...(await origFindMany(q, opts)),
          ...uncommittedRows,
        ],
        create: async (row: any) => {
          uncommittedRows.push(row);
          return row;
        },
        createMany: async (rows: any[]) => {
          uncommittedRows.push(...rows);
          return rows;
        },
        delete: async () => {},
      };

      const txCtx = {
        ...withAuth(env.ctx, {
          userId: 'payments-webhook',
          tenantId: 'tenant-a',
          roles: ['system'],
          scopes: [],
          provider: 'test',
        }),
        __runtime: {
          ...env.ctx.__runtime,
          withTransaction: async <T>(fn: (scope: any) => Promise<T>): Promise<T> => {
            const deferred: Array<() => Promise<void>> = [];
            const rollback: Array<() => Promise<void>> = [];
            const scope = {
              data: {
                ...env.ctx.data,
                PaymentEntitlement: txEntitlementRepo,
              },
              events: env.ctx.events,
              deferred,
              rollback,
            };
            try {
              await fn(scope);
              // Simulate an in-tx reader caching the uncommitted 'ai' grant on a reused ctx
              txHandlerCtx = {
                ...env.ctx,
                data: scope.data,
              };
              expect(await env.payments.billing.hasFeature(txHandlerCtx, 'ai')).toBe(true);
              // Abort commit (rollback!)
              throw new Error('simulated commit failure');
            } catch (err) {
              uncommittedRows.length = 0;
              for (const cb of rollback) await cb();
              throw err;
            }
          },
        },
      };

      const failed = await env.tryRun(
        'applyProviderState',
        {
          ledgerId: ledger.id,
          observedAt: new Date().toISOString(),
          changes: [
            {
              kind: 'entitlements',
              customerId: customer.providerCustomerId,
              features: ['projects', 'ai'],
            },
          ],
        },
        txCtx as any,
      );
      expect(failed.success).toBe(false);

      // After rollback, neither txHandlerCtx nor env.ctx retains the rolled-back uncommitted 'ai' feature
      expect(await env.payments.billing.hasFeature(txHandlerCtx, 'ai')).toBe(false);
      expect(await env.payments.billing.hasFeature(env.ctx, 'ai')).toBe(false);
    });

    it('snapshots owner identity before awaiting resolveLivemode() so mid-await auth mutation cannot cross-contaminate cache', async () => {
      const env = billingEnv({
        billing: { ...plans, entitlementCacheMs: 5_000, customer: 'user' },
        access: {},
      });
      await env.payments.syncCatalog();

      // Subscribe user-1 to 'team' (has 'ai')
      const user1Ctx = withAuth(env.ctx, {
        userId: 'user-1',
        tenantId: 'tenant-a',
        roles: ['user'],
        scopes: [],
        provider: 'test',
      });
      await env.run('subscribeToPlan', { plan: 'team', price: 'monthly', quantity: 1 }, user1Ctx);
      const checkout = [...env.fake.subscriptionCheckouts.values()].at(-1);
      if (!checkout) throw new Error('no checkout');
      const sub = env.fake.completeSubscriptionCheckout(checkout.id);
      await env.deliver('subscription_checkout', checkout.id);
      await env.deliver('entitlements', sub.customerId);

      // Wrap resolveLivemode to pause on demand
      const origResolveLivemode = env.fake.resolveLivemode.bind(env.fake);
      const livemodeGate: { release: (() => void) | null; waiting: (() => void) | null } = {
        release: null,
        waiting: null,
      };
      vi.spyOn(env.fake, 'resolveLivemode').mockImplementation(async () => {
        if (livemodeGate.waiting) {
          const notify = livemodeGate.waiting;
          livemodeGate.waiting = null;
          notify();
          await new Promise<void>((resolve) => {
            livemodeGate.release = resolve;
          });
        }
        return origResolveLivemode();
      });

      // Direction 1: start as user-1 (has 'ai'), mutate ctx.auth to user-2 (no 'ai') mid-await
      const mutableCtx = withAuth(env.ctx, {
        userId: 'user-1',
        tenantId: 'tenant-a',
        roles: ['user'],
        scopes: [],
        provider: 'test',
      });
      const paused1 = new Promise<void>((r) => {
        livemodeGate.waiting = r;
      });
      const call1 = env.payments.billing.hasFeature(mutableCtx, 'ai');
      await paused1;
      (mutableCtx as any).auth = { ...mutableCtx.auth, userId: 'user-2' };
      livemodeGate.release?.();

      // call1 must resolve using the snapshotted user-1 identity (true) and cache under user-1
      expect(await call1).toBe(true);
      // Subsequent call as user-2 must NOT see user-1's cached 'ai' entitlement
      expect(await env.payments.billing.hasFeature(mutableCtx, 'ai')).toBe(false);
      // Switching back to user-1 must still see user-1's true entitlement
      (mutableCtx as any).auth = { ...mutableCtx.auth, userId: 'user-1' };
      expect(await env.payments.billing.hasFeature(mutableCtx, 'ai')).toBe(true);

      // Direction 2: fresh ctx starts as user-2 (no 'ai'), mutates to user-1 (has 'ai') mid-await
      const mutableCtx2 = withAuth(env.ctx, {
        userId: 'user-2',
        tenantId: 'tenant-a',
        roles: ['user'],
        scopes: [],
        provider: 'test',
      });
      const paused2 = new Promise<void>((r) => {
        livemodeGate.waiting = r;
      });
      const call2 = env.payments.billing.hasFeature(mutableCtx2, 'ai');
      await paused2;
      (mutableCtx2 as any).auth = { ...mutableCtx2.auth, userId: 'user-1' };
      livemodeGate.release?.();

      // call2 must resolve using snapshotted user-2 (false), never querying user-1 and storing true under user-2
      expect(await call2).toBe(false);
      // Subsequent call as user-1 must resolve true
      expect(await env.payments.billing.hasFeature(mutableCtx2, 'ai')).toBe(true);
      // Switching back to user-2 must still be false (not poisoned with user-1's true)
      (mutableCtx2 as any).auth = { ...mutableCtx2.auth, userId: 'user-2' };
      expect(await env.payments.billing.hasFeature(mutableCtx2, 'ai')).toBe(false);
    });

    it('reads and caches from one data source when ctx.data is swapped mid-read', async () => {
      const env = cachedBillingEnv();
      await subscribed(env, 'starter'); // data source A grants 'projects', not 'ai'
      const dataA = env.data;
      const [customer] = await dataA.PaymentBillingCustomer.findMany({});
      const findInB = vi.fn(async () => [
        { id: 'ent-b', tenantId: 'tenant-a', billingCustomerId: customer.id, feature: 'ai' },
      ]);
      const dataB = {
        ...dataA,
        PaymentBillingCustomer: { findMany: async () => [customer] },
        PaymentEntitlement: { findMany: findInB },
      };

      // Swap while the customer is being resolved.
      const ctx = withAuth(env.ctx, { ...env.ctx.auth }) as any;
      const findCustomers = dataA.PaymentBillingCustomer.findMany.bind(
        dataA.PaymentBillingCustomer,
      );
      const customerSpy = vi
        .spyOn(dataA.PaymentBillingCustomer, 'findMany')
        .mockImplementationOnce(async (q: any, opts: any) => {
          const rows = await findCustomers(q, opts);
          ctx.data = dataB;
          return rows;
        });
      expect(await env.payments.billing.features(ctx)).toEqual(['projects']);
      expect(ctx.data).toBe(dataB);
      expect(findInB).not.toHaveBeenCalled();

      // A's entry is A's, and is still served from memory.
      ctx.data = dataA;
      expect(await env.payments.billing.features(ctx)).toEqual(['projects']);
      expect(customerSpy).toHaveBeenCalledTimes(1);
      // B gets its own load.
      ctx.data = dataB;
      expect(await env.payments.billing.features(ctx)).toEqual(['ai']);

      // Swap while the livemode is being resolved, before any repository lookup.
      const early = withAuth(env.ctx, { ...env.ctx.auth }) as any;
      findInB.mockClear();
      const resolveLivemode = env.fake.resolveLivemode.bind(env.fake);
      vi.spyOn(env.fake, 'resolveLivemode').mockImplementationOnce(async () => {
        early.data = dataB;
        return resolveLivemode();
      });
      expect(await env.payments.billing.features(early)).toEqual(['projects']);
      expect(findInB).not.toHaveBeenCalled();
      expect(await env.payments.billing.features(early)).toEqual(['ai']);
    });

    /** A tenant without 'ai', and a transaction view of its data with an uncommitted 'ai' grant. */
    async function uncommittedGrant() {
      const env = cachedBillingEnv();
      await subscribed(env, 'starter');
      const uncommitted: any[] = [];
      const base = env.data.PaymentEntitlement;
      const findMany = vi.fn(async (q: any, opts: any) => [
        ...(await base.findMany(q, opts)),
        ...uncommitted,
      ]);
      const create = async (row: any) => {
        uncommitted.push(row);
        return row;
      };
      const data = {
        ...env.data,
        PaymentEntitlement: { findMany, create, delete: async () => {} },
      };
      return { env, uncommitted, findMany, data };
    }

    it('never memoizes inside a transaction without rollback callbacks (core 0.8.3-0.8.7)', async () => {
      const { env, uncommitted, findMany, data } = await uncommittedGrant();
      const [customer] = await env.data.PaymentBillingCustomer.findMany({});
      const deferred: Array<() => Promise<void>> = [];
      // The handler context core 0.8.3-0.8.7 builds: a scope and post-commit queue, no rollback.
      const scope = { data, events: env.ctx.events, deferred };
      const txCtx = {
        ...withAuth(env.ctx, { ...env.ctx.auth }),
        data,
        __runtime: {
          ...env.ctx.__runtime,
          transactionScope: scope,
          deferredPostCommit: deferred,
        },
      } as any;
      expect(await env.payments.billing.hasFeature(txCtx, 'ai')).toBe(false);

      const [ledger] = await env.data.PaymentProviderEvent.findMany({});
      const systemAuth = {
        userId: 'payments-webhook',
        tenantId: 'tenant-a',
        roles: ['system'],
        scopes: [],
        provider: 'test',
      };
      await env.run(
        'applyProviderState',
        {
          ledgerId: ledger.id,
          observedAt: new Date().toISOString(),
          changes: [
            {
              kind: 'entitlements',
              customerId: customer.providerCustomerId,
              features: ['projects', 'ai'],
            },
          ],
        },
        { ...txCtx, auth: systemAuth },
      );
      expect(uncommitted.map((row) => row.feature)).toEqual(['ai']);
      // Invalidation after commit is still registered.
      expect(deferred.length).toBeGreaterThan(0);

      // Read-after-write works, and each check reads the database.
      findMany.mockClear();
      expect(await env.payments.billing.hasFeature(txCtx, 'ai')).toBe(true);
      expect(await env.payments.billing.hasFeature(txCtx, 'ai')).toBe(true);
      expect(findMany).toHaveBeenCalledTimes(2);

      // Roll back: old core runs no callback, yet no context remembers the grant.
      uncommitted.length = 0;
      expect(await env.payments.billing.hasFeature(txCtx, 'ai')).toBe(false);
      expect(await env.payments.billing.hasFeature(env.ctx, 'ai')).toBe(false);
    });

    it('memoizes inside a transaction that provides rollback callbacks (core 0.8.8+)', async () => {
      const { env, findMany, data } = await uncommittedGrant();
      const deferred: Array<() => Promise<void>> = [];
      const rollback: Array<() => Promise<void>> = [];
      const txCtx = {
        ...withAuth(env.ctx, { ...env.ctx.auth }),
        data,
        __runtime: {
          ...env.ctx.__runtime,
          transactionScope: { data, events: env.ctx.events, deferred, rollback },
          deferredPostCommit: deferred,
          deferredRollback: rollback,
        },
      } as any;
      expect(await env.payments.billing.hasFeature(txCtx, 'projects')).toBe(true);
      expect(await env.payments.billing.hasFeature(txCtx, 'ai')).toBe(false);
      expect(findMany).toHaveBeenCalledTimes(1);
    });
  });

  describe('getPlanSubscription parallelization', () => {
    it('surfaces the subscription error without unhandled rejections when both entities are missing', async () => {
      const env = cachedBillingEnv();
      await subscribed(env, 'team', 1);
      const { PaymentSubscription: _s, PaymentEntitlement: _e, ...data } = env.data;
      const ctx = { ...withAuth(env.ctx, { ...env.ctx.auth }), data } as any;

      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);
      try {
        const result = await env.tryRun('getPlanSubscription', {}, ctx);
        await new Promise((r) => setTimeout(r, 25));
        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.error.message).toContain('Entity "PaymentSubscription" is not registered');
        }
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    it('fetches subscription and entitlements concurrently and returns exact shape', async () => {
      const env = cachedBillingEnv();
      await subscribed(env, 'team', 2);

      let inFlight = 0;
      let maxConcurrent = 0;
      const origSubFindMany = env.data.PaymentSubscription.findMany.bind(
        env.data.PaymentSubscription,
      );
      const origEntFindMany = env.data.PaymentEntitlement.findMany.bind(
        env.data.PaymentEntitlement,
      );

      let releaseBoth: (() => void) | null = null;
      const bothStarted = new Promise<void>((resolve) => {
        const enter = async () => {
          inFlight++;
          if (inFlight > maxConcurrent) maxConcurrent = inFlight;
          if (inFlight === 2) resolve();
          await new Promise<void>((r) => {
            const check = () => {
              if (releaseBoth) r();
              else setTimeout(check, 1);
            };
            check();
          });
        };
        vi.spyOn(env.data.PaymentSubscription, 'findMany').mockImplementation(async (q, opts) => {
          await enter();
          try {
            return await origSubFindMany(q, opts);
          } finally {
            inFlight--;
          }
        });
        vi.spyOn(env.data.PaymentEntitlement, 'findMany').mockImplementation(async (q, opts) => {
          await enter();
          try {
            return await origEntFindMany(q, opts);
          } finally {
            inFlight--;
          }
        });
      });

      const call = env.run<any>('getPlanSubscription', {});
      await bothStarted;
      releaseBoth = () => {};
      const result = await call;

      expect(maxConcurrent).toBe(2);
      expect(result.subscription).toMatchObject({
        status: 'active',
        plan: 'team',
        planPrice: 'monthly',
        quantity: 2,
      });
      expect(result.features).toEqual(['ai', 'projects']);
      expect(Array.isArray(result.invoices)).toBe(true);
    });

    it('skips invoice lookup when customer exists without any subscription', async () => {
      const env = cachedBillingEnv();
      await env.payments.billing.purchase(env.ctx, {
        description: 'One-off credits',
        currency: 'usd',
        amount: 500,
      });
      const invoiceSpy = vi.spyOn(env.data.PaymentInvoice, 'findMany');

      const result = await env.run<any>('getPlanSubscription', {});
      expect(result).toEqual({ subscription: null, invoices: [], features: [] });
      expect(invoiceSpy).not.toHaveBeenCalled();
    });

    it('propagates errors cleanly without querying invoices when subscription lookup fails', async () => {
      const env = cachedBillingEnv();
      await subscribed(env, 'team', 1);

      vi.spyOn(env.data.PaymentSubscription, 'findMany').mockRejectedValueOnce(
        new PlumbusError(ErrorCode.Internal, 'subscription query failed'),
      );
      const invoiceSpy = vi.spyOn(env.data.PaymentInvoice, 'findMany');

      const result = await env.tryRun('getPlanSubscription', {});
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.code).toBe(ErrorCode.Internal);
        expect(result.error.message).toContain('subscription query failed');
      }
      expect(invoiceSpy).not.toHaveBeenCalled();
    });

    it('propagates errors cleanly without querying invoices when entitlement lookup fails', async () => {
      const env = cachedBillingEnv();
      await subscribed(env, 'team', 1);

      vi.spyOn(env.data.PaymentEntitlement, 'findMany').mockRejectedValueOnce(
        new PlumbusError(ErrorCode.Internal, 'entitlement query failed'),
      );
      const invoiceSpy = vi.spyOn(env.data.PaymentInvoice, 'findMany');

      const result = await env.tryRun('getPlanSubscription', {});
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.code).toBe(ErrorCode.Internal);
        expect(result.error.message).toContain('entitlement query failed');
      }
      expect(invoiceSpy).not.toHaveBeenCalled();
    });

    it('drains both parallel lookups and preserves deterministic subscription-first error precedence on simultaneous failure', async () => {
      const env = cachedBillingEnv();
      await subscribed(env, 'team', 1);

      let rejectSubscription!: (err: Error) => void;
      let subscriptionSettled = false;
      vi.spyOn(env.data.PaymentSubscription, 'findMany').mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectSubscription = (err) => {
              subscriptionSettled = true;
              reject(err);
            };
          }),
      );
      // Entitlements fails immediately, before subscription settles
      vi.spyOn(env.data.PaymentEntitlement, 'findMany').mockRejectedValueOnce(
        new PlumbusError(ErrorCode.Internal, 'entitlement query failed'),
      );
      const invoiceSpy = vi.spyOn(env.data.PaymentInvoice, 'findMany');

      let settled = false;
      const runPromise = env.tryRun('getPlanSubscription', {}).then((res) => {
        settled = true;
        return res;
      });

      // Wait a turn to confirm getPlanSubscription waits for subscription to settle (draining both)
      await new Promise((r) => setTimeout(r, 10));
      expect(settled).toBe(false);

      rejectSubscription(new PlumbusError(ErrorCode.Internal, 'subscription query failed'));
      const result = await runPromise;

      expect(subscriptionSettled).toBe(true);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.code).toBe(ErrorCode.Internal);
        expect(result.error.message).toContain('subscription query failed');
      }
      expect(invoiceSpy).not.toHaveBeenCalled();
    });
  });

  it('sells one-off purchases billed to the caller’s billing customer', async () => {
    const env = cachedBillingEnv();
    const { charge } = await env.payments.billing.purchase(env.ctx, {
      description: '1,000 credits',
      currency: 'usd',
      amount: 1000,
      email: 'owner@acme.test',
    });
    const customer = (await env.data.PaymentBillingCustomer.findMany({}))[0];
    expect(charge).toMatchObject({ flow: 'platform', billingCustomerId: customer.id });
    const input = [...env.fake.calls].reverse().find((c) => c.method === 'createCharge')
      ?.input as any;
    expect(input).toMatchObject({ flow: 'platform', clientId: customer.providerCustomerId });

    const page = [...env.fake.charges.values()][0];
    if (!page) throw new Error('no page');
    env.fake.payCharge(page.id);
    await env.deliver('charge', page.id);
    expect(env.emitted(PaymentEventName.ChargePaid)).toEqual([
      expect.objectContaining({ billingCustomerId: customer.id, flow: 'platform' }),
    ]);
  });
});

describe('billing without plans', () => {
  // A platform that only sells one-off purchases (a fixed product per order)
  // configures billing for its customers but defines no subscription plans.
  const { billingSuccess: _s, billingCancel: _c, billingPortalReturn: _p, ...checkoutUrls } = urls;

  function purchaseOnlyEnv() {
    const fake = createFakePaymentProvider();
    const payments = createPayments({
      provider: fake,
      billing: { customer: 'user' },
      access: {},
      urls: checkoutUrls,
      appId: 'myapp',
    });
    const ctx = createPaymentsTestContext(payments, {
      auth: { userId: 'user-1', tenantId: 'tenant-a', roles: ['user'] },
    });
    return { fake, payments, ctx, data: ctx.data as any };
  }

  it('accepts billing with no plans and no plan-checkout urls', () => {
    const { payments } = purchaseOnlyEnv();
    expect(payments.config.billing?.plans).toEqual({});
    expect(payments.findings.filter((f) => f.level === 'error')).toEqual([]);
  });

  it('still asks for the plan-checkout urls once plans exist', () => {
    const fake = createFakePaymentProvider();
    expect(() =>
      createPayments({
        provider: fake,
        billing: { ...plans, entitlementCacheMs: 5_000, customer: 'user' },
        access: {},
        urls: checkoutUrls,
      }),
    ).toThrow('urls.billingSuccess is required with billing plans');
  });

  it('lists no plans and has an empty catalog', async () => {
    const { payments, ctx } = purchaseOnlyEnv();
    const result = await executeCapability((payments.capabilities as any).listPlans, ctx, {});
    expect(result.success).toBe(true);
    expect((result as any).data.plans).toEqual([]);
    const sync = await payments.syncCatalog();
    expect(sync.changes).toEqual([]);
  });

  it('sells a one-off purchase with the caller’s request id and metadata', async () => {
    const { fake, payments, ctx, data } = purchaseOnlyEnv();
    const first = await payments.billing.purchase(ctx, {
      description: 'Memoir',
      currency: 'usd',
      amount: 4900,
      email: 'buyer@example.test',
      metadata: { orderId: 'order-1' },
      requestId: 'order-1:1',
    });
    const retry = await payments.billing.purchase(ctx, {
      description: 'Memoir',
      currency: 'usd',
      amount: 4900,
      email: 'buyer@example.test',
      metadata: { orderId: 'order-1' },
      requestId: 'order-1:1',
    });
    expect(retry.charge.id).toBe(first.charge.id);
    const row = await data.PaymentCharge.findById(first.charge.id);
    expect(row).toMatchObject({ flow: 'platform', requestId: 'order-1:1' });
    expect(row.metadata).toMatchObject({ orderId: 'order-1' });
    const customer = (await data.PaymentBillingCustomer.findMany({}))[0];
    expect(customer).toMatchObject({ ownerType: 'user', ownerId: 'user-1' });
    expect([...fake.charges.values()]).toHaveLength(1);
  });

  it('makes a new provider customer when the provider no longer has the saved one', async () => {
    const { fake, payments, ctx, data } = purchaseOnlyEnv();
    const order = (n: number) => ({
      description: 'Memoir',
      currency: 'usd',
      amount: 4900,
      email: 'buyer@example.test',
      requestId: `order-${n}:1`,
    });
    await payments.billing.purchase(ctx, order(1));
    const [saved] = await data.PaymentBillingCustomer.findMany({});
    // The app moved to another provider account in the same mode, or a test account was reset.
    fake.customers.delete(saved.providerCustomerId);

    const second = await payments.billing.purchase(ctx, order(2));
    const rows = await data.PaymentBillingCustomer.findMany({});
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(saved.id);
    expect(rows[0].providerCustomerId).not.toBe(saved.providerCustomerId);
    expect(fake.customers.has(rows[0].providerCustomerId)).toBe(true);
    expect(await data.PaymentCharge.findById(second.charge.id)).toMatchObject({
      requestId: 'order-2:1',
      billingCustomerId: saved.id,
    });
    // The attempt that failed left no charge behind.
    expect(await data.PaymentCharge.findMany({ requestId: 'order-2:1' })).toHaveLength(1);
  });
});

describe('billing customers', () => {
  it('bills each seller for their own subscription', async () => {
    const env = await onboardedSeller({
      billing: { ...plans, entitlementCacheMs: 5_000, customer: 'seller' },
      appId: 'myapp',
    });
    await env.payments.syncCatalog();
    const { subscription } = await env.run<any>('subscribeToPlan', {
      plan: 'starter',
      price: 'monthly',
    });
    const merchant = (await env.run<any>('getMerchantAccount', {})).merchantAccount;
    const customer = (await (env.ctx.data as any).PaymentBillingCustomer.findMany({}))[0];
    expect(customer).toMatchObject({ ownerType: 'seller', ownerId: merchant.id });
    expect(subscription.billingCustomerId).toBe(customer.id);
  });

  it('replaces a provider customer the provider lost before opening a plan checkout', async () => {
    const env = billingEnv({
      billing: { ...plans, entitlementCacheMs: 5_000, customer: 'user' },
      access: {},
    });
    await env.payments.syncCatalog();
    await env.run('subscribeToPlan', { plan: 'starter', price: 'monthly', requestId: 'first' });
    const [saved] = await env.data.PaymentBillingCustomer.findMany({});
    env.fake.customers.delete(saved.providerCustomerId);

    const { subscription } = await env.run<any>('subscribeToPlan', {
      plan: 'starter',
      price: 'monthly',
      requestId: 'second',
    });
    const [customer] = await env.data.PaymentBillingCustomer.findMany({});
    expect(customer.id).toBe(saved.id);
    expect(customer.providerCustomerId).not.toBe(saved.providerCustomerId);
    expect(subscription.billingCustomerId).toBe(saved.id);
  });

  it('bills each signed-in user, who may manage their own plan', async () => {
    const env = billingEnv({
      billing: { ...plans, entitlementCacheMs: 5_000, customer: 'user' },
      access: {},
    });
    await env.payments.syncCatalog();
    await env.run('subscribeToPlan', { plan: 'starter', price: 'monthly' });
    const customer = (await env.data.PaymentBillingCustomer.findMany({}))[0];
    expect(customer).toMatchObject({ ownerType: 'user', ownerId: 'admin-1' });
  });
});
