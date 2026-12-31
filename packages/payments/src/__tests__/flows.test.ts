// Money flows: destination charges (the platform charges, the seller is paid at
// once), platform charges the app keeps or transfers later, and webhooks from
// the platform account finding their tenant.

import { describe, expect, it } from 'vitest';
import { PaymentEventName } from '../events/index.js';
import { deliverTestWebhook } from '../testing/index.js';
import type { PaymentsConfig } from '../types/config.js';
import { onboardedSeller, setup } from './helpers.js';

function only<T>(map: Map<string, T>): T {
  const values = [...map.values()];
  if (values.length !== 1) throw new Error(`expected one entry, found ${values.length}`);
  return values[0] as T;
}

async function destinationSeller(overrides: Partial<PaymentsConfig> = {}) {
  const env = await onboardedSeller({
    dashboards: { express: true },
    platformFee: { percent: 10 },
    ...overrides,
  });
  const data = env.ctx.data as any;
  const deliver = (type: Parameters<typeof env.fake.event>[0], id: string) =>
    deliverTestWebhook(env.payments, env.ctx, env.fake.event(type, id));
  return { ...env, data, deliver };
}

describe('destination charges', () => {
  it('asks the provider for transfers and turns the seller active when transfers are on', async () => {
    const env = setup({ dashboards: { express: true } });
    const { merchantAccount } = await env.run<any>('startMerchantOnboarding', {});
    expect(merchantAccount).toMatchObject({ chargeType: 'destination', status: 'onboarding' });
    const input = env.fake.calls.find((c) => c.method === 'createMerchantAccount')?.input as any;
    expect(input.capabilities).toEqual({ cardPayments: false, transfers: true });

    const accountId = env.fake.accounts.keys().next().value as string;
    env.fake.completeOnboarding(accountId);
    const synced = await env.run<any>('syncMerchantAccount', {});
    expect(synced.merchantAccount).toMatchObject({
      status: 'active',
      transfersEnabled: true,
      chargesEnabled: false,
    });
  });

  it('with onBehalfOf, needs card payments too', async () => {
    const env = setup({ dashboards: { express: true }, destination: { onBehalfOf: true } });
    await env.run('startMerchantOnboarding', {});
    const input = env.fake.calls.find((c) => c.method === 'createMerchantAccount')?.input as any;
    expect(input.capabilities).toEqual({ cardPayments: true, transfers: true });
  });

  it('charges on the platform, pays the seller, and applies the platform webhook by tenant', async () => {
    const env = await destinationSeller();
    const { charge } = await env.run<any>('createCharge', {
      amount: 3000,
      currency: 'usd',
      description: 'Physics',
      client: { email: 'kid@example.com' },
    });
    expect(charge).toMatchObject({ flow: 'destination', platformFeeAmount: 300 });
    const input = env.fake.calls.find((c) => c.method === 'createCharge')?.input as any;
    expect(input).toMatchObject({ flow: 'destination', sellerAccountId: env.accountId });

    // The client's provider customer lives on the platform for destination charges.
    const client = await env.data.PaymentClient.findById(charge.clientId);
    expect(client.onPlatform).toBe(true);
    expect(env.fake.customers.get(client.providerClientId)?.accountId).toBeNull();

    const providerCharge = only(env.fake.charges);
    expect(providerCharge.accountId).toBeNull();
    env.fake.payCharge(providerCharge.id);
    const result = await env.deliver('charge', providerCharge.id);
    expect(result.status).toBe('received');
    expect((await env.data.PaymentCharge.findById(charge.id)).status).toBe('paid');
    expect(env.emitted(PaymentEventName.ChargePaid)).toEqual([
      expect.objectContaining({ chargeId: charge.id, flow: 'destination', ownerId: 'seller-1' }),
    ]);
  });

  it("refunds on the platform and takes the refund back from the seller's transfer", async () => {
    const env = await destinationSeller();
    const { charge } = await env.run<any>('createCharge', {
      amount: 3000,
      currency: 'usd',
      description: 'Physics',
    });
    const providerCharge = only(env.fake.charges);
    env.fake.payCharge(providerCharge.id);
    await env.deliver('charge', providerCharge.id);

    await env.run('refundCharge', { chargeId: charge.id, amount: 1000 });
    const input = env.fake.calls.find((c) => c.method === 'createRefund')?.input as any;
    expect(input).toMatchObject({
      routing: { flow: 'destination', sellerAccountId: env.accountId },
      reverseTransfer: true,
    });
  });

  it("ignores a seller's own payment that claims a destination charge", async () => {
    const env = await destinationSeller();
    const { charge } = await env.run<any>('createCharge', {
      amount: 3000,
      currency: 'usd',
      description: 'Physics',
    });
    const providerCharge = only(env.fake.charges);
    // Same reference, same amount, but made on the seller's own account.
    env.fake.charges.set('cs_seller_own', {
      ...providerCharge,
      id: 'cs_seller_own',
      accountId: env.accountId,
      status: 'paid',
      paymentId: 'pi_seller_own',
      paidAt: new Date(),
    });
    await env.deliver('charge', 'cs_seller_own');
    expect((await env.data.PaymentCharge.findById(charge.id)).status).toBe('open');
    expect(env.emitted(PaymentEventName.ChargePaid)).toHaveLength(0);
  });

  it('refuses charges while the seller cannot receive transfers', async () => {
    const env = setup({ dashboards: { express: true } });
    await env.run('startMerchantOnboarding', {});
    const result = await env.tryRun('createCharge', {
      amount: 1000,
      currency: 'usd',
      description: 'Too early',
    });
    expect(result.success).toBe(false);
  });
});

describe('platform charges and transfers', () => {
  async function marketplace() {
    const env = await destinationSeller({ transfers: { enabled: true } });
    return env;
  }

  it('replays a platform checkout with the original expiry after losing its response', async () => {
    const env = await marketplace();
    const input = { amount: 1500, currency: 'usd', description: 'Cart', requestId: 'order-1' };
    const create = env.fake.createCharge.bind(env.fake);
    env.fake.createCharge = async (request) => {
      env.fake.createCharge = create;
      await create(request);
      throw env.ctx.errors.internal('response lost');
    };
    const charge = (changes = {}) =>
      env.payments.platform.createCharge(env.ctx, { ...input, ...changes });
    await expect(charge()).rejects.toThrow('response lost');
    const [pending] = await env.data.PaymentCharge.findMany({});
    expect(pending?.providerChargeId).toMatch(/^pending:/);
    await expect(charge({ amount: 1400 })).rejects.toMatchObject({ code: 'conflict' });
    const result = await charge();
    expect(result).toMatchObject({
      created: false,
      charge: { id: pending.id, url: only(env.fake.charges).url },
    });
    const calls = env.fake.calls.filter((c) => c.method === 'createCharge');
    expect(calls).toHaveLength(2);
    expect(calls[1]?.input).toEqual(calls[0]?.input);
    expect(env.emitted(PaymentEventName.ChargeCreated)).toHaveLength(1);
  });

  it('finishes an unsent platform charge with its original reference', async () => {
    const env = await marketplace();
    const input = { amount: 1500, currency: 'usd', description: 'Cart', requestId: 'order-1' };
    const repo = env.data.PaymentCharge;
    const update = repo.updateWhere;
    repo.updateWhere = async () => {
      repo.updateWhere = update;
      throw env.ctx.errors.internal('crash before sending');
    };
    await expect(env.payments.platform.createCharge(env.ctx, input)).rejects.toThrow(
      'crash before sending',
    );
    const [pending] = await repo.findMany({});
    expect(env.fake.charges.size).toBe(0);
    await expect(
      env.payments.platform.createCharge(env.ctx, {
        ...input,
        options: { phone: true },
      }),
    ).rejects.toMatchObject({ metadata: { reason: 'payments_request_id_reused' } });
    await repo.update(pending.id, { livemode: true });
    await expect(env.payments.platform.createCharge(env.ctx, input)).rejects.toMatchObject({
      metadata: { reason: 'payments_reconciliation_required' },
    });
    await repo.update(pending.id, { livemode: false });
    const result = await env.payments.platform.createCharge(env.ctx, input);
    expect(result.created).toBe(false);
    expect(result.charge.url).toBeTruthy();
    expect(only(env.fake.charges).reference).toBe(pending.id);
    expect(env.fake.calls.find((c) => c.method === 'createCharge')?.input).toMatchObject({
      idempotencyKey: `plumbus-charge:${pending.id}`,
    });
  });

  it.each([
    'unsent',
    'accepted',
  ])('recovers an %s source transfer without reserving its amount twice', async (state) => {
    const env = await marketplace();
    const { charge } = await env.payments.platform.createCharge(env.ctx, {
      amount: 1500,
      currency: 'usd',
      description: 'Cart',
      transferGroup: 'cart',
    });
    const page = only(env.fake.charges);
    env.fake.payCharge(page.id);
    await env.deliver('charge', page.id);
    const merchant = (await env.run('getMerchantAccount', {})).merchantAccount;
    const input = {
      merchantAccountId: merchant.id,
      chargeId: charge.id,
      amount: 1500,
      currency: 'usd',
      requestId: 'share-1',
    };
    const transfer = (changes = {}) =>
      env.payments.platform.transferToSeller(env.ctx, { ...input, ...changes });
    const create = env.fake.createTransfer?.bind(env.fake);
    if (!create) throw env.ctx.errors.internal('Missing transfer support');
    const repo = env.data.PaymentTransfer;
    if (state === 'unsent') {
      const update = repo.updateWhere;
      repo.updateWhere = async () => {
        repo.updateWhere = update;
        throw env.ctx.errors.internal('interrupted');
      };
    } else {
      env.fake.createTransfer = async (request) => {
        env.fake.createTransfer = create;
        await create(request);
        throw env.ctx.errors.internal('interrupted');
      };
    }
    await expect(transfer()).rejects.toThrow('interrupted');
    const [pending] = await repo.findMany({});
    expect(pending?.providerTransferId).toMatch(/^pending:/);
    await expect(transfer({ amount: 1 })).rejects.toMatchObject({ code: 'conflict' });
    await expect(transfer({ requestId: 'share-2' })).rejects.toMatchObject({
      metadata: { reason: 'payments_transfer_exceeds_charge' },
    });
    const result = await transfer();
    expect(result).toMatchObject({ created: false, transfer: { id: pending.id, amount: 1500 } });
    expect((await repo.findById(pending.id)).providerTransferId).toEqual(
      only(env.fake.transfers).id,
    );
    const calls = env.fake.calls.filter((c) => c.method === 'createTransfer');
    expect(calls).toHaveLength(state === 'unsent' ? 1 : 2);
    expect(calls.at(-1)?.input).toEqual(calls[0]?.input);
    expect(calls[0]?.input).toMatchObject({
      reference: pending.id,
      idempotencyKey: `plumbus-transfer:${pending.id}`,
      transferGroup: 'cart',
      sourcePaymentId: page.paymentId,
    });
    expect(env.emitted(PaymentEventName.TransferCreated)).toHaveLength(1);
  });

  it('preserves a reversal that arrives while a transfer is in flight', async () => {
    const env = await marketplace();
    const merchant = (await env.run('getMerchantAccount', {})).merchantAccount;
    const input = {
      merchantAccountId: merchant.id,
      amount: 800,
      currency: 'usd',
      requestId: 'transfer',
    };
    const create = env.fake.createTransfer?.bind(env.fake);
    if (!create) throw env.ctx.errors.internal('Missing transfer support');
    env.fake.createTransfer = async (request) => {
      env.fake.createTransfer = create;
      await expect(env.payments.platform.transferToSeller(env.ctx, input)).rejects.toMatchObject({
        metadata: { reason: 'payments_request_in_progress' },
      });
      const result = await create(request);
      only(env.fake.transfers).amountReversed = 300;
      await env.deliver('transfer', result.id);
      return { ...result, amountReversed: 0 };
    };
    const result = await env.payments.platform.transferToSeller(env.ctx, input);
    expect(result.transfer.amountReversed).toBe(300);
    expect(env.emitted(PaymentEventName.TransferReversed)).toHaveLength(1);
    expect(env.fake.calls.filter((c) => c.method === 'createTransfer')).toHaveLength(1);
  });

  it('refuses a late checkout response while another sender holds the replacement lease', async () => {
    const env = await marketplace();
    let now = env.ctx.time.now().getTime();
    const ctx = { ...env.ctx, time: { now: () => new Date(now) } };
    const input = { amount: 1500, currency: 'usd', description: 'Cart', requestId: 'order-1' };
    const charge = () => env.payments.platform.createCharge(ctx, input);
    const create = env.fake.createCharge.bind(env.fake);
    function gate() {
      let open = () => {};
      const wait = new Promise<void>((resolve) => {
        open = resolve;
      });
      return { open, wait };
    }
    const firstStarted = gate();
    const secondStarted = gate();
    const finishSecond = gate();
    let count = 0;
    env.fake.createCharge = async (request) => {
      const page = await create(request);
      if (++count === 1) {
        firstStarted.open();
        await secondStarted.wait;
      } else {
        secondStarted.open();
        await finishSecond.wait;
      }
      return page;
    };
    const first = charge();
    await firstStarted.wait;
    now += 16 * 60_000;
    const second = charge();
    try {
      await expect(first).rejects.toMatchObject({
        metadata: { reason: 'payments_request_in_progress', retryable: true },
      });
      const [row] = await env.data.PaymentCharge.findMany({});
      expect(row.url).toBeNull();
      expect(env.emitted(PaymentEventName.ChargeCreated)).toHaveLength(0);
    } finally {
      finishSecond.open();
    }
    expect((await second).charge.url).toBe(only(env.fake.charges).url);
    expect(env.emitted(PaymentEventName.ChargeCreated)).toHaveLength(1);
  });

  it('recovers an abandoned claim but stops replay when the provider key may expire', async () => {
    const env = await marketplace();
    let now = env.ctx.time.now().getTime();
    const ctx = { ...env.ctx, time: { now: () => new Date(now) } };
    const input = { amount: 1500, currency: 'usd', description: 'Cart', requestId: 'order-1' };
    const charge = () => env.payments.platform.createCharge(ctx, input);
    const repo = env.data.PaymentCharge;
    const update = repo.updateWhere;
    const create = env.fake.createCharge.bind(env.fake);
    env.fake.createCharge = async (request) => {
      env.fake.createCharge = create;
      await create(request);
      // A crashed sender cannot even release its lease.
      repo.updateWhere = async () => {
        throw env.ctx.errors.internal('connection lost');
      };
      throw env.ctx.errors.internal('timeout');
    };
    await expect(charge()).rejects.toThrow('timeout');
    repo.updateWhere = update;
    await expect(charge()).rejects.toMatchObject({
      metadata: { reason: 'payments_request_in_progress' },
    });
    now += 16 * 60_000;
    env.fake.failNext('createCharge', new Error('provider unavailable'));
    await expect(charge()).rejects.toThrow('provider unavailable');
    now += 23 * 60 * 60_000;
    await expect(charge()).rejects.toMatchObject({
      metadata: { reason: 'payments_reconciliation_required' },
    });
    expect(env.fake.calls.filter((c) => c.method === 'createCharge')).toHaveLength(2);
    const page = only(env.fake.charges);
    env.fake.payCharge(page.id);
    await env.deliver('charge', page.id);
    expect((await charge()).charge.status).toBe('paid');
  });

  it('charges a client on the platform, then sends part of it to the seller', async () => {
    const env = await marketplace();
    const { charge } = await env.payments.platform.createCharge(env.ctx, {
      description: 'Cart',
      currency: 'usd',
      items: [
        { name: 'Guitar lesson', unitAmount: 4000, quantity: 1 },
        { name: 'Sheet music', unitAmount: 1000, quantity: 2 },
      ],
      client: { email: 'buyer@example.com' },
      transferGroup: 'order-7',
    });
    expect(charge).toMatchObject({ flow: 'platform', amount: 6000, merchantAccountId: null });
    const providerCharge = only(env.fake.charges);
    expect(providerCharge.accountId).toBeNull();

    env.fake.payCharge(providerCharge.id);
    const delivered = await env.deliver('charge', providerCharge.id);
    expect(delivered.status).toBe('received');
    expect((await env.data.PaymentCharge.findById(charge.id)).status).toBe('paid');

    const merchant = (await env.run<any>('getMerchantAccount', {})).merchantAccount;
    const { transfer } = await env.payments.platform.transferToSeller(env.ctx, {
      merchantAccountId: merchant.id,
      chargeId: charge.id,
      amount: 4500,
      currency: 'usd',
      requestId: 'order-7-seller-1',
    });
    expect(transfer).toMatchObject({ amount: 4500, chargeId: charge.id, transferGroup: 'order-7' });
    const sent = only(env.fake.transfers);
    expect(sent).toMatchObject({
      destinationAccountId: env.accountId,
      sourcePaymentId: providerCharge.paymentId,
    });
    expect(env.emitted(PaymentEventName.TransferCreated)).toHaveLength(1);

    // The same requestId returns the same transfer.
    const again = await env.payments.platform.transferToSeller(env.ctx, {
      merchantAccountId: merchant.id,
      chargeId: charge.id,
      amount: 4500,
      currency: 'usd',
      requestId: 'order-7-seller-1',
    });
    expect(again.created).toBe(false);

    await expect(
      env.payments.platform.transferToSeller(env.ctx, {
        merchantAccountId: merchant.id,
        chargeId: charge.id,
        amount: 2000,
        currency: 'usd',
      }),
    ).rejects.toMatchObject({ metadata: { reason: 'payments_transfer_exceeds_charge' } });

    const reversed = await env.payments.platform.reverseTransfer(env.ctx, {
      transferId: transfer.id,
      amount: 500,
    });
    expect(reversed.transfer.amountReversed).toBe(500);
    expect(env.emitted(PaymentEventName.TransferReversed)).toHaveLength(1);

    const listed = await env.run<any>('listTransfers', {});
    expect(listed.transfers).toHaveLength(1);
  });

  it('refuses transfers unless transfers are enabled', async () => {
    const env = await destinationSeller();
    const merchant = (await env.run<any>('getMerchantAccount', {})).merchantAccount;
    await expect(
      env.payments.platform.transferToSeller(env.ctx, {
        merchantAccountId: merchant.id,
        amount: 100,
        currency: 'usd',
      }),
    ).rejects.toMatchObject({ metadata: { reason: 'payments_transfers_disabled' } });
  });

  it('a transfer reversal made at the provider reaches the app', async () => {
    const env = await marketplace();
    const merchant = (await env.run<any>('getMerchantAccount', {})).merchantAccount;
    const { transfer } = await env.payments.platform.transferToSeller(env.ctx, {
      merchantAccountId: merchant.id,
      amount: 800,
      currency: 'usd',
    });
    const sent = only(env.fake.transfers);
    sent.amountReversed = 300;
    // Transfer events carry no seller account: the tenant comes from the transfer's metadata.
    const result = await deliverTestWebhook(
      env.payments,
      env.ctx,
      env.fake.event('transfer', sent.id),
    );
    expect(result.status).toBe('received');
    expect((await env.data.PaymentTransfer.findById(transfer.id)).amountReversed).toBe(300);
    expect(env.emitted(PaymentEventName.TransferReversed)).toEqual([
      expect.objectContaining({ transferId: transfer.id, amountReversed: 300 }),
    ]);
  });
});

describe('platform events find their tenant', () => {
  it('by the metadata stamped on the object, else by the local customer or payment', async () => {
    const env = await destinationSeller();
    const { charge } = await env.run<any>('createCharge', {
      amount: 3000,
      currency: 'usd',
      description: 'Physics',
    });
    const providerCharge = only(env.fake.charges);
    expect(providerCharge.metadata.plumbus_tenant_id).toBe('tenant-a');
    env.fake.payCharge(providerCharge.id);

    // Strip the metadata: the payment id still leads to the local charge's tenant.
    providerCharge.metadata = {};
    const first = await env.deliver('charge', providerCharge.id);
    expect(first.status).toBe('ignored');
    const paymentRow = await env.data.PaymentCharge.findById(charge.id);
    await env.data.PaymentCharge.update(charge.id, {
      providerPaymentId: providerCharge.paymentId,
    });
    const second = await env.deliver('charge', providerCharge.id);
    expect(second.status).toBe('received');
    expect(paymentRow.status).toBe('open');
    expect((await env.data.PaymentCharge.findById(charge.id)).status).toBe('paid');
  });

  it('ignores platform objects that are not the app’s', async () => {
    const env = await destinationSeller();
    env.fake.charges.set('cs_other_app', {
      ...{
        id: 'cs_other_app',
        reference: null,
        paymentId: 'pi_other_app',
        linkId: null,
        status: 'paid',
        currency: 'usd',
        amountSubtotal: 100,
        amountTotal: 100,
        amountDiscount: 0,
        amountTax: 0,
        platformFeeAmount: 0,
        amountRefunded: 0,
        amountCapturable: null,
        captureBefore: null,
        url: null,
        clientSecret: null,
        expiresAt: null,
        paidAt: new Date(),
        clientEmail: null,
        customerId: null,
        savedMethod: null,
        failureCode: null,
        livemode: false,
      },
      accountId: null,
      sellerAccountId: null,
      kind: 'checkout',
      items: [],
      customAmount: null,
      capture: 'automatic',
      saveMethod: false,
      metadata: {},
    });
    const result = await env.deliver('charge', 'cs_other_app');
    expect(result).toMatchObject({ status: 'ignored', ignoredReason: 'unknown_platform_object' });
  });
});
