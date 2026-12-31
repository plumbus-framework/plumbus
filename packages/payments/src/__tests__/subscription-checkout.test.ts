import { getMaskedFields } from '@plumbus/core/sdk';
import { describe, expect, it, vi } from 'vitest';
import { paymentSubscriptionEntity } from '../entities/index.js';
import { deliverTestWebhook } from '../testing/index.js';
import { onboardedSeller } from './helpers.js';

const seller = {
  client: { reference: 'student-1' },
  currency: 'usd',
  items: [{ name: 'Lessons', unitAmount: 8000, interval: 'month' }],
  requestId: 'checkout-1',
};
const billing = { plan: 'team', price: 'monthly', requestId: seller.requestId };

async function setupCheckout() {
  const env = await onboardedSeller({
    subscriptions: { enabled: true },
    access: { sellers: { roles: ['seller'] }, billing: { roles: ['seller'] } },
    billing: {
      customer: 'tenant',
      plans: {
        team: {
          name: 'Team',
          prices: { monthly: { amount: 900, currency: 'usd', interval: 'month' } },
        },
      },
    },
    checkout: { ui: 'embedded' },
  });
  await env.payments.syncCatalog();
  const repo = (env.ctx.data as any).PaymentSubscription;
  return { ...env, repo };
}

describe('subscription checkout', () => {
  it('returns direct account mount data on creation and replay and clears it on completion', async () => {
    const env = await setupCheckout();
    expect(getMaskedFields(paymentSubscriptionEntity)).toContain('clientSecret');
    const first = await env.run('createSubscription', seller);
    const checkoutId = env.fake.subscriptionCheckouts.keys().next().value as string;
    expect(first.subscription).toMatchObject({
      checkoutUrl: null,
      checkout: {
        clientSecret: `${checkoutId}_secret`,
        publishableKey: 'pk_fake',
        accountId: env.accountId,
      },
    });
    expect(await env.run('createSubscription', seller)).toEqual({ ...first, created: false });
    expect(env.fake.subscriptionCheckouts.size).toBe(1);
    const list = await env.run('listSubscriptions', {});
    expect(list.subscriptions[0]).not.toHaveProperty('checkout');

    env.fake.completeSubscriptionCheckout(checkoutId);
    await deliverTestWebhook(
      env.payments,
      env.ctx,
      env.fake.event('subscription_checkout', checkoutId),
    );
    const replay = await env.run('createSubscription', seller);
    expect(replay.subscription).toMatchObject({ status: 'active', checkout: null });
    expect((await env.repo.findById(first.subscription.id)).clientSecret).toBeNull();
  });

  it('uses the platform account for destination subscriptions and hides expired credentials before the webhook', async () => {
    const env = await onboardedSeller({
      dashboards: { express: true },
      subscriptions: { enabled: true },
    });
    const input = { ...seller, ui: 'embedded' };
    const { subscription } = await env.run('createSubscription', input);
    expect(subscription.checkout).toMatchObject({
      accountId: null,
      clientSecret: expect.any(String),
    });
    const later = new Date(env.ctx.time.now().getTime() + 48 * 60 * 60_000);
    const retry = await env.run('createSubscription', input, {
      ...env.ctx,
      time: { now: () => later },
    });
    expect(retry.subscription.checkout).toBeNull();
    expect(env.fake.subscriptionCheckouts.size).toBe(1);
  });

  it('keeps billing credentials out of entitlement reads and removes them on expiry', async () => {
    const env = await setupCheckout();
    const input = { ...billing, ui: 'embedded' };
    const first = await env.run('subscribeToPlan', input);
    const checkoutId = env.fake.subscriptionCheckouts.keys().next().value as string;
    expect(first.subscription).toMatchObject({
      checkoutUrl: null,
      checkout: {
        clientSecret: `${checkoutId}_secret`,
        publishableKey: 'pk_fake',
        accountId: null,
      },
    });
    expect(await env.run('subscribeToPlan', input)).toEqual({ ...first, created: false });
    const member = env.as('member', 'tenant-a', ['member']);
    const read = await env.run('getPlanSubscription', {}, member);
    expect(read.subscription.id).toBe(first.subscription.id);
    expect(read.subscription).not.toHaveProperty('checkout');
    expect((await env.tryRun('subscribeToPlan', input, member)).success).toBe(false);

    env.fake.expireSubscriptionCheckout(checkoutId);
    await deliverTestWebhook(
      env.payments,
      env.ctx,
      env.fake.event('subscription_checkout', checkoutId),
    );
    const replay = await env.run('subscribeToPlan', input);
    expect(replay.subscription).toMatchObject({ status: 'incomplete_expired', checkout: null });
    expect((await env.repo.findById(first.subscription.id)).clientSecret).toBeNull();
  });

  it('scopes keys to the party, preserves hosted checkout and lets unkeyed calls create fresh pages', async () => {
    const env = await setupCheckout();
    const first = await env.run('createSubscription', { ...seller, ui: 'hosted' });
    expect(first.subscription).toMatchObject({
      checkoutUrl: expect.stringMatching(/^https:/),
      checkout: null,
    });
    const second = await env.run('subscribeToPlan', billing);
    expect(second.subscription.id).not.toBe(first.subscription.id);
    await env.run('createSubscription', { ...seller, requestId: undefined });
    await env.run('createSubscription', { ...seller, requestId: undefined });
    expect(env.fake.subscriptionCheckouts.size).toBe(4);
  });

  it('requires reconciliation for pre-upgrade subscriptions without an input fingerprint', async () => {
    const env = await setupCheckout();
    const input = { ...seller, ui: 'hosted' };
    const { subscription } = await env.run('createSubscription', {
      ...input,
      requestId: undefined,
    });
    await env.repo.update(subscription.id, { requestId: seller.requestId });
    await expect(env.run('createSubscription', input)).rejects.toMatchObject({
      metadata: { reason: 'payments_reconciliation_required' },
    });
    expect(env.fake.subscriptionCheckouts.size).toBe(1);
  });

  it('rejects a different client or terms before returning an embedded session', async () => {
    const env = await setupCheckout();
    await env.run('createSubscription', seller);
    for (const change of [
      { client: { reference: 'student-2' } },
      { items: [{ ...seller.items[0], unitAmount: 500 }] },
      { trialDays: 14 },
      { options: { allowPromotionCodes: true } },
      { ui: 'hosted' },
      { metadata: { order: 'different' } },
    ]) {
      await expect(env.run('createSubscription', { ...seller, ...change })).rejects.toMatchObject({
        metadata: { reason: 'payments_request_id_reused' },
      });
    }
    expect(env.fake.customers.size).toBe(1);
    await env.run('subscribeToPlan', billing);
    await expect(
      env.run('subscribeToPlan', { ...billing, email: 'other@example.test' }),
    ).rejects.toMatchObject({
      metadata: { reason: 'payments_request_id_reused' },
    });
    expect(env.fake.subscriptionCheckouts.size).toBe(2);
  });

  it('checks the competing insert winner before exposing its checkout', async () => {
    const env = await setupCheckout();
    const first = await env.run('createSubscription', seller);
    // Hide the already committed winner just for the initial lookup, as if
    // another caller inserted it between this read and the attempted insert.
    vi.spyOn(env.repo, 'findMany').mockResolvedValueOnce([]);
    vi.spyOn(env.repo, 'create').mockRejectedValueOnce(
      env.ctx.errors.conflict('Duplicate primary key'),
    );
    await expect(
      env.run('createSubscription', { ...seller, client: { reference: 'other' } }),
    ).rejects.toMatchObject({
      metadata: { reason: 'payments_request_id_reused' },
    });
    expect(env.repo.create).toHaveBeenCalledOnce();
    expect(env.fake.subscriptionCheckouts.size).toBe(1);
    expect(await env.run('createSubscription', seller)).toEqual({ ...first, created: false });
  });

  it.each([
    ['createSubscription', seller],
    ['subscribeToPlan', billing],
  ] as const)('recovers %s after losing the accepted response using the exact original parameters', async (name, input) => {
    const env = await setupCheckout();
    const create = env.fake.createSubscriptionCheckout;
    if (!create) throw env.ctx.errors.internal('Missing fake checkout');
    const expiry = vi.fn((requested: Date) => new Date(requested.getTime() - 60_000));
    env.fake.checkoutExpiry = expiry;
    const send = vi
      .spyOn(env.fake, 'createSubscriptionCheckout')
      .mockImplementationOnce(async (args) => {
        await create(args);
        throw env.ctx.errors.internal('Lost response');
      });
    await expect(env.run(name, input)).rejects.toThrow('Lost response');
    const [pending] = await env.repo.findMany();
    expect(pending).toMatchObject({ status: 'incomplete', providerCheckoutId: null });
    const time = { now: () => new Date(env.ctx.time.now().getTime() + 90_000) };
    const recovered = await env.run(name, input, { ...env.ctx, time });
    expect(recovered).toMatchObject({
      created: false,
      subscription: { id: pending.id, checkout: { clientSecret: expect.any(String) } },
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(expiry).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      expiryPrepared: true,
      expiresAt: pending.checkoutExpiresAt,
    });
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
    expect(env.fake.subscriptionCheckouts.size).toBe(1);
  });

  it('recovers a definite rejection after interrupted cleanup without returning a phantom checkout', async () => {
    const env = await setupCheckout();
    const send = vi
      .spyOn(env.fake, 'createSubscriptionCheckout')
      .mockRejectedValueOnce(env.ctx.errors.validation('Rejected checkout'));
    vi.spyOn(env.repo, 'delete').mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(env.run('createSubscription', seller)).rejects.toThrow();
    const [row] = await env.repo.findMany();
    expect(row).toBeDefined();
    await expect(env.run('createSubscription', { ...seller, currency: 'eur' })).rejects.toThrow();
    const retried = await env.run('createSubscription', seller);
    expect(retried.subscription.id).toBe(row.id);
    expect(retried.subscription.checkout.clientSecret).toBeTruthy();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0].idempotencyKey).toBe(send.mock.calls[0]?.[0].idempotencyKey);
  });

  it('releases the sender claim outside a failed transaction and preserves the rejection', async () => {
    const env = await setupCheckout();
    const rejected = env.ctx.errors.validation('Rejected checkout');
    const send = vi.spyOn(env.fake, 'createSubscriptionCheckout').mockRejectedValueOnce(rejected);
    const updateWhere = vi
      .fn()
      .mockResolvedValueOnce({ matched: true })
      .mockRejectedValue(new Error('transaction aborted'));
    const remove = vi.fn().mockRejectedValue(new Error('delete failed'));
    // The marker is visible only inside the failed transaction. Rollback leaves
    // the original sender claim on the outer repository.
    const ctx = {
      ...env.ctx,
      __runtime: {
        ...env.ctx.__runtime,
        withTransaction: async <T>(fn: (scope: any) => Promise<T>) =>
          fn({
            data: { ...env.ctx.data, PaymentSubscription: { updateWhere, delete: remove } },
            events: env.ctx.events,
          }),
      },
    };
    await expect(env.run('createSubscription', seller, ctx)).rejects.toThrow('Rejected checkout');
    expect(remove).toHaveBeenCalledOnce();
    expect(updateWhere).toHaveBeenCalledOnce();
    const retry = await env.run('createSubscription', seller);
    expect(retry.subscription.checkout.clientSecret).toBeTruthy();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('renews only definitively rejected checkouts and persists the new expiry before sending', async () => {
    const env = await setupCheckout();
    const create = env.fake.createSubscriptionCheckout;
    if (!create) throw env.ctx.errors.internal('Missing fake checkout');
    const send = vi
      .spyOn(env.fake, 'createSubscriptionCheckout')
      .mockRejectedValueOnce(env.ctx.errors.validation('Rejected checkout'))
      .mockImplementationOnce(async (input) => {
        const [pending] = await env.repo.findMany();
        expect(pending.checkoutExpiresAt).toEqual(input.expiresAt);
        await create(input);
        throw env.ctx.errors.internal('Response lost after renewal');
      });
    vi.spyOn(env.repo, 'delete').mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(env.run('createSubscription', seller)).rejects.toThrow('Rejected checkout');
    const [row] = await env.repo.findMany();
    const now = new Date(row.checkoutExpiresAt.getTime() + 60_000);
    const later = { ...env.ctx, time: { now: () => now } };
    await expect(env.run('createSubscription', seller, later)).rejects.toThrow(
      'Response lost after renewal',
    );
    expect(send.mock.calls[1]?.[0].expiresAt.getTime()).toBeGreaterThan(now.getTime());
    const retry = await env.run('createSubscription', seller, later);
    expect(retry.subscription.id).toBe(row.id);
    expect(send.mock.calls[2]).toEqual(send.mock.calls[1]);
    expect(env.fake.subscriptionCheckouts.size).toBe(1);
  });

  it('reclaims an orphaned rejection but does not compete with a live cleanup', async () => {
    const env = await setupCheckout();
    const send = vi
      .spyOn(env.fake, 'createSubscriptionCheckout')
      .mockRejectedValueOnce(env.ctx.errors.internal('timeout'));
    await expect(env.run('createSubscription', seller)).rejects.toThrow('timeout');
    const [row] = await env.repo.findMany();
    const until = env.ctx.time.now().getTime() + 60_000;
    await env.repo.update(row.id, { providerSubscriptionId: `rejected:${row.id}:::${until}` });
    await expect(env.run('createSubscription', seller)).rejects.toMatchObject({
      metadata: { reason: 'payments_request_in_progress' },
    });
    expect(send).toHaveBeenCalledTimes(1);
    await env.repo.update(row.id, { providerSubscriptionId: `rejected:${row.id}` });
    const recovered = await env.run('createSubscription', seller);
    expect(recovered.subscription.checkout.clientSecret).toBeTruthy();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('cleans up a definite first rejection but keeps a later rejection following an uncertain attempt', async () => {
    const env = await setupCheckout();
    const rejection = env.ctx.errors.validation('Rejected checkout');
    const send = vi
      .spyOn(env.fake, 'createSubscriptionCheckout')
      .mockRejectedValueOnce(rejection)
      .mockRejectedValueOnce(env.ctx.errors.internal('Timed out'))
      .mockRejectedValueOnce(rejection);
    await expect(env.run('createSubscription', seller)).rejects.toThrow('Rejected checkout');
    expect(await env.repo.findMany()).toHaveLength(0);
    await expect(env.run('createSubscription', seller)).rejects.toThrow('Timed out');
    await expect(env.run('createSubscription', seller)).rejects.toThrow('Rejected checkout');
    expect(await env.repo.findMany()).toHaveLength(1);
    const time = { now: () => new Date(env.ctx.time.now().getTime() + 23 * 3600_000) };
    await expect(env.run('createSubscription', seller, { ...env.ctx, time })).rejects.toMatchObject(
      {
        metadata: { reason: 'payments_reconciliation_required' },
      },
    );
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('does not replace the billing customer when recovery cannot confirm the original checkout', async () => {
    const env = await setupCheckout();
    const send = vi
      .spyOn(env.fake, 'createSubscriptionCheckout')
      .mockRejectedValueOnce(env.ctx.errors.internal('Timed out'))
      .mockRejectedValueOnce(
        env.ctx.errors.validation('Missing customer', {
          reason: 'payments_provider_customer_missing',
        }),
      );
    await expect(env.run('subscribeToPlan', billing)).rejects.toThrow('Timed out');
    await expect(env.run('subscribeToPlan', billing)).rejects.toMatchObject({
      metadata: { reason: 'payments_reconciliation_required' },
    });
    expect(await env.repo.findMany()).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(2);
    expect(env.fake.customers.size).toBe(1);
  });

  it('keeps an earlier webhook transition even if the provider then reports rejection', async () => {
    const env = await setupCheckout();
    const create = env.fake.createSubscriptionCheckout;
    if (!create) throw env.ctx.errors.internal('Missing fake checkout');
    vi.spyOn(env.fake, 'createSubscriptionCheckout').mockImplementationOnce(async (input) => {
      const page = await create(input);
      env.fake.completeSubscriptionCheckout(page.id);
      await deliverTestWebhook(
        env.payments,
        env.ctx,
        env.fake.event('subscription_checkout', page.id),
      );
      throw env.ctx.errors.validation('Late rejection');
    });
    await expect(env.run('createSubscription', seller)).rejects.toThrow('Late rejection');
    expect(await env.run('createSubscription', seller)).toMatchObject({
      created: false,
      subscription: { status: 'active', checkout: null },
    });
    expect(env.fake.subscriptionCheckouts.size).toBe(1);
  });

  it('reports a pending checkout and never restores a secret after a racing webhook', async () => {
    const env = await setupCheckout();
    const create = env.fake.createSubscriptionCheckout;
    if (!create) throw env.ctx.errors.internal('Missing fake checkout');
    vi.spyOn(env.fake, 'createSubscriptionCheckout').mockImplementationOnce(async (input) => {
      const page = await create(input);
      const retry = await env.tryRun('createSubscription', seller);
      expect(retry).toMatchObject({
        success: false,
        error: { metadata: { reason: 'payments_subscription_checkout_pending', retryable: true } },
      });
      env.fake.completeSubscriptionCheckout(page.id);
      await deliverTestWebhook(
        env.payments,
        env.ctx,
        env.fake.event('subscription_checkout', page.id),
      );
      return page;
    });
    const { subscription } = await env.run('createSubscription', seller);
    expect(subscription).toMatchObject({ status: 'active', checkout: null });
    expect((await env.repo.findById(subscription.id)).clientSecret).toBeNull();
    expect(env.fake.subscriptionCheckouts.size).toBe(1);
  });

  it.each([
    ['createSubscription', seller],
    ['subscribeToPlan', billing],
  ] as const)('reserves a single checkout across concurrent %s requests', async (name, input) => {
    const env = await setupCheckout();
    // The in-memory repository overwrites duplicate primary keys. Model the
    // database rejection when both callers have missed the initial lookup.
    const create = env.repo.create.bind(env.repo);
    const inserted = new Set<string>();
    vi.spyOn(env.repo, 'create').mockImplementation(async (row: any) => {
      if (inserted.has(row.id)) throw env.ctx.errors.conflict('Duplicate primary key');
      inserted.add(row.id);
      return create(row);
    });
    const results = await Promise.all([env.tryRun(name, input), env.tryRun(name, input)]);
    expect(env.fake.subscriptionCheckouts.size).toBe(1);
    expect(env.repo.create).toHaveBeenCalledTimes(2);
    expect(await env.repo.findMany()).toHaveLength(1);
    expect(env.fake.calls.filter((c) => c.method === 'createSubscriptionCheckout')).toHaveLength(1);
    const created = results.filter((r) => r.success && (r.data as any).created);
    expect(created).toHaveLength(1);
    for (const result of results) {
      if (!result.success) {
        expect(result.error.metadata).toMatchObject({
          reason: 'payments_subscription_checkout_pending',
          retryable: true,
        });
      }
    }
    const replay = await env.run(name, input);
    expect(replay).toEqual({ ...(created[0] as any).data, created: false });
  });
});
