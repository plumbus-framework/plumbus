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

    it('writes the new provider customer through the cache during its TTL', async () => {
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
      // Written through: no new lookup, and the stale id was never metered again.
      expect(db.queries).toBe(1);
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

      // Immediately meters usage without waiting for TTL or revalidateMs, and with 0 extra DB lookups.
      await hook(makeRecord('paid-1'), undefined, db);
      expect(lookups).toBe(1);
      expect(env.fake.usage).toHaveLength(1);
      expect(env.fake.usage[0]).toMatchObject({
        customerId: customer.providerCustomerId,
        identifier: 'plumbus-ai:paid-1',
      });
    });

    it('patches a negative cache entry when another process upgrades the tenant at the next change check', async () => {
      const env = billingEnv();
      const hook = env.payments.billing.aiUsageBridge({ meter: 'aiTokens', value: 'tokens' });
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
  });

  it('uses an indexed limit:1 point lookup in hasFeature instead of listing all entitlements', async () => {
    const env = billingEnv();
    await subscribed(env, 'team', 1);
    const findManySpy = vi.spyOn(env.data.PaymentEntitlement, 'findMany');

    const granted = await env.payments.billing.hasFeature(env.ctx, 'sso');
    expect(typeof granted).toBe('boolean');
    expect(findManySpy).toHaveBeenCalledWith(expect.objectContaining({ feature: 'sso' }), {
      limit: 1,
    });
  });

  it('sells one-off purchases billed to the caller’s billing customer', async () => {
    const env = billingEnv();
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
        billing: { ...plans, customer: 'user' },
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
      billing: { ...plans, customer: 'seller' },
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
    const env = billingEnv({ billing: { ...plans, customer: 'user' }, access: {} });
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
    const env = billingEnv({ billing: { ...plans, customer: 'user' }, access: {} });
    await env.payments.syncCatalog();
    await env.run('subscribeToPlan', { plan: 'starter', price: 'monthly' });
    const customer = (await env.data.PaymentBillingCustomer.findMany({}))[0];
    expect(customer).toMatchObject({ ownerType: 'user', ownerId: 'admin-1' });
  });
});
