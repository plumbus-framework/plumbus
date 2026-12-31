import { executeCapability } from '@plumbus/core';
import type { TestContextOptions } from '@plumbus/core/testing';
import { createPayments, type PaymentProvider } from '@plumbus/payments';
import { createPaymentsTestContext } from '@plumbus/payments/testing';
import type { StripeHttpStub } from '../testing/index.js';

export function tutorApp(
  stub: StripeHttpStub,
  provider: PaymentProvider,
  time?: TestContextOptions['time'],
) {
  stub.on('POST /v2/core/account_links', () => ({
    object: 'v2.core.account_link',
    account: 'acct_seller',
    url: 'https://connect.stripe.com/setup/e/acct_seller/x',
    expires_at: '2030-01-01T00:00:00.000Z',
    created: '2029-12-31T23:55:00.000Z',
    livemode: false,
    use_case: { type: 'account_onboarding' },
  }));
  const payments = createPayments({
    provider,
    seller: { owner: 'user' },
    access: { sellers: { roles: ['tutor'] } },
    dashboards: { full: true },
    countries: { default: 'US' },
    platformFee: { percent: 5 },
    urls: {
      onboardingReturn: 'https://app.test/payments/return',
      onboardingRefresh: 'https://app.test/payments/refresh',
      checkoutSuccess: 'https://app.test/paid/{chargeId}',
      checkoutCancel: 'https://app.test/cancelled/{chargeId}',
    },
  });
  const ctx = createPaymentsTestContext(payments, {
    time,
    auth: { userId: 'tutor-1', tenantId: 'school-1', roles: ['tutor'] },
  });
  const run = async (name: keyof typeof payments.capabilities, input: unknown) => {
    const result = await executeCapability(payments.capabilities[name] as any, ctx, input);
    if (!result.success) throw result.error;
    return result.data as any;
  };
  return { payments, ctx, run };
}
