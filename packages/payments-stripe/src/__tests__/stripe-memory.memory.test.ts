import { assertBoundedHeapGrowth, describe, expect, it } from '@plumbus/core/testing';
import { stripeProvider } from '../provider.js';
import { createStripeHttpStub } from '../testing/index.js';
import { list } from './fixtures.js';

describe('@plumbus/payments-stripe Tier 2 memory & GC regressions', () => {
  it('bounds heap growth across 400 distinct seller portalConfiguration cache churn cycles', async () => {
    const stub = createStripeHttpStub();
    stub.on('GET /v1/billing_portal/configurations', () => list([{ id: 'bpc_default' }]));
    stub.on('POST /v1/billing_portal/sessions', () => ({
      url: 'https://billing.stripe.com/p/session/1',
    }));

    const provider = stripeProvider({
      secretKey: 'sk_test_123',
      webhookSecrets: ['whsec_test'],
      httpClient: stub.httpClient,
      portalConfigurationCache: { maxEntries: 32, ttlMs: 60_000 },
    });

    await assertBoundedHeapGrowth({
      label: 'Stripe portalConfigurations seller churn',
      warmup: 40,
      iterations: 400,
      maxBytesPerIteration: 8 * 1024,
      fn: async (i) => {
        // Keep stub request log from growing unboundedly during the soak itself.
        stub.requests.length = 0;
        const session = await provider.createPortalSession?.({
          sellerAccountId: `acct_seller_${i}`,
          clientId: `cus_${i}`,
          returnUrl: 'https://app.test/account',
        });
        expect(session?.url).toBe('https://billing.stripe.com/p/session/1');
      },
    });
  });
});
