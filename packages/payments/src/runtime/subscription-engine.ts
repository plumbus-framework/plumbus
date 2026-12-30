// ── Subscription engine ──
// Subscriptions a seller's client starts (paid to the seller) and the
// platform's own plans (paid to the platform) share one lifecycle: a row saved
// before the provider's checkout page opens, filled in when checkout completes
// (by webhook), then changed, canceled, or resumed through the provider.

import { randomUUID } from 'node:crypto';
import type { ExecutionContext } from '@plumbus/core';
import { ErrorCode, isPlumbusError, PlumbusError } from '@plumbus/core';
import { serializeSubscription } from '../capabilities/schemas.js';
import type {
  ChargeRouting,
  CheckoutOptions,
  CheckoutUi,
  CreateSubscriptionCheckoutInput,
  ProviderSubscription,
  SubscriptionItemInput,
  UpdateSubscriptionInput,
} from '../types/provider.js';
import type {
  PaymentClientRow,
  PaymentSubscriptionRow,
  SubscriptionItemView,
} from '../types/records.js';
import { expireSubscriptionCheckout, recordSubscription } from './apply-state.js';
import { checkoutDeadline, completeCreation } from './charge-engine.js';
import { creationPending, fingerprint, runPendingCreation } from './pending-creation.js';
import {
  findOne,
  isPendingProviderId,
  PENDING_PROVIDER_ID,
  stableUuid,
  subscriptions,
} from './repos.js';
import {
  fillUrl,
  objectAccount,
  type PaymentsRuntime,
  subscriptionView,
  withAppMetadata,
} from './runtime.js';

export interface SubscriptionParty {
  tenantId: string;
  payee: 'seller' | 'platform';
  merchantAccountId: string | null;
  billingCustomerId: string | null;
  owner: { tenantId: string; ownerType: string; ownerId: string };
  routing: ChargeRouting;
}

export interface SubscriptionSpec {
  /** The subscriber: a seller's client, or the platform's billing customer. */
  client: Pick<PaymentClientRow, 'id' | 'providerClientId'> | null;
  providerCustomerId: string;
  currency: string;
  items: SubscriptionItemInput[];
  /** Item views stored before checkout completes (names, prices). */
  preview: SubscriptionItemView[];
  plan: string | null;
  planPrice: string | null;
  quantity: number;
  trialDays: number | null;
  applicationFeePercent: number | null;
  ui: CheckoutUi;
  urls: { success: string; cancel: string; return: string };
  options: CheckoutOptions;
  metadata: Record<string, string> | null;
  providerMetadata: Record<string, string>;
  createdBy: string | null;
}

function unsupported(runtime: PaymentsRuntime, feature: string): PlumbusError {
  return new PlumbusError(
    ErrorCode.Validation,
    `${runtime.provider.displayName} does not support ${feature}`,
    { reason: 'payments_provider_feature_unsupported', feature },
  );
}

function checkoutResult(
  ctx: ExecutionContext,
  runtime: PaymentsRuntime,
  party: SubscriptionParty,
  row: PaymentSubscriptionRow,
  created: boolean,
) {
  const pending = row.status === 'incomplete' && isPendingProviderId(row.providerSubscriptionId);
  const open = pending && (!row.checkoutExpiresAt || row.checkoutExpiresAt > ctx.time.now());
  return {
    subscription: {
      ...subscriptionView(row),
      checkout:
        open && row.clientSecret
          ? {
              clientSecret: row.clientSecret,
              publishableKey: runtime.provider.publishableKey ?? null,
              accountId: row.flow === 'direct' ? party.routing.sellerAccountId : null,
            }
          : null,
    },
    created,
  };
}

interface CheckoutRequest {
  requestId: string | null;
  hash: string | null;
  existing: PaymentSubscriptionRow | null;
}

function reconcileCheckout(ctx: ExecutionContext) {
  return ctx.errors.conflict(
    'Reconcile the subscription checkout with the provider before retrying',
    {
      reason: 'payments_reconciliation_required',
    },
  );
}

/** Compare the original user input before returning credentials or contacting a provider. */
async function findCheckout(
  ctx: ExecutionContext,
  runtime: PaymentsRuntime,
  party: SubscriptionParty,
  requestId: string,
  hash: string,
) {
  const row = await findOne(subscriptions(ctx), {
    tenantId: party.tenantId,
    payee: party.payee,
    ...(party.payee === 'seller'
      ? { merchantAccountId: party.merchantAccountId }
      : { billingCustomerId: party.billingCustomerId }),
    requestId,
  });
  if (!row) return null;
  if (
    !row.checkoutRequestHash ||
    row.provider !== runtime.provider.id ||
    row.livemode !== (await runtime.provider.resolveLivemode())
  )
    throw reconcileCheckout(ctx);
  if (row.checkoutRequestHash !== hash) {
    throw ctx.errors.conflict('requestId was already used for a different subscription checkout', {
      reason: 'payments_request_id_reused',
    });
  }
  return row;
}

function needsCheckout(ctx: ExecutionContext, row: PaymentSubscriptionRow) {
  return (
    creationPending(ctx, row.providerSubscriptionId) &&
    row.status === 'incomplete' &&
    !row.providerCheckoutId
  );
}

/** Fingerprint the entire validated input, including client, terms and effective UI. */
export async function subscriptionForRequest<Input extends { requestId?: string; ui?: CheckoutUi }>(
  ctx: ExecutionContext,
  runtime: PaymentsRuntime,
  party: SubscriptionParty,
  input: Input,
) {
  const requestId = input.requestId ?? null;
  const hash = requestId
    ? fingerprint({ ...input, ui: input.ui ?? runtime.config.checkout.ui })
    : null;
  const existing =
    requestId && hash ? await findCheckout(ctx, runtime, party, requestId, hash) : null;
  const result =
    existing && !needsCheckout(ctx, existing)
      ? checkoutResult(ctx, runtime, party, existing, false)
      : null;
  return { requestId, hash, existing, result };
}

/** Save a subscription and open its checkout page, or recover the original attempt. */
export async function startSubscription(
  ctx: ExecutionContext,
  runtime: PaymentsRuntime,
  party: SubscriptionParty,
  request: CheckoutRequest,
  spec: SubscriptionSpec,
) {
  const { provider } = runtime;
  const create = provider.createSubscriptionCheckout?.bind(provider);
  if (!create) throw unsupported(runtime, 'subscriptions');
  const repo = subscriptions(ctx);
  // Reserve keyed checkouts with the existing primary key. A composite unique
  // index on both party columns would always contain a NULL and allow retries.
  const partyId = party.merchantAccountId ?? party.billingCustomerId;
  const { existing, requestId, hash } = request;
  const id =
    existing?.id ??
    (requestId
      ? stableUuid(
          `plumbus-subscription:${JSON.stringify([party.tenantId, party.payee, partyId, requestId])}`,
        )
      : randomUUID());
  const now = ctx.time.now();
  const previousExpiry = existing?.checkoutExpiresAt;
  const renew =
    existing?.providerSubscriptionId.startsWith('rejected:') &&
    previousExpiry &&
    previousExpiry <= now;
  if (existing && !renew && (!previousExpiry || previousExpiry <= now))
    throw reconcileCheckout(ctx);
  const expiresAt = !previousExpiry || renew ? checkoutDeadline(runtime, now) : previousExpiry;
  const row: PaymentSubscriptionRow = existing ?? {
    id,
    tenantId: party.tenantId,
    payee: party.payee,
    merchantAccountId: party.merchantAccountId,
    clientId: spec.client?.id ?? null,
    billingCustomerId: party.billingCustomerId,
    flow: party.routing.flow,
    provider: provider.id,
    providerSubscriptionId: `${PENDING_PROVIDER_ID}${id}`,
    providerCheckoutId: null,
    requestId,
    checkoutRequestHash: hash,
    plan: spec.plan,
    planPrice: spec.planPrice,
    status: 'incomplete',
    currency: spec.currency,
    items: spec.preview,
    quantity: spec.quantity,
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    canceledAt: null,
    endedAt: null,
    trialEnd: null,
    applicationFeePercent: spec.applicationFeePercent,
    checkoutUrl: null,
    checkoutExpiresAt: expiresAt,
    latestInvoiceId: null,
    createdBy: spec.createdBy,
    metadata: spec.metadata,
    livemode: await provider.resolveLivemode(),
    syncedAt: null,
  };
  const values = { subscriptionId: id, chargeId: id };
  const input: CreateSubscriptionCheckoutInput = {
    ...(provider.checkoutExpiry ? { expiryPrepared: true } : {}),
    ...party.routing,
    reference: id,
    clientId: spec.providerCustomerId,
    currency: spec.currency,
    items: spec.items,
    ...(spec.trialDays ? { trialDays: spec.trialDays } : {}),
    ...(spec.applicationFeePercent ? { applicationFeePercent: spec.applicationFeePercent } : {}),
    ui: spec.ui,
    successUrl: fillUrl(spec.urls.success, values),
    cancelUrl: fillUrl(spec.urls.cancel, values),
    returnUrl: fillUrl(spec.urls.return, values),
    expiresAt,
    options: spec.options,
    metadata: withAppMetadata(
      { ...spec.providerMetadata, plumbus_subscription_id: id },
      spec.metadata,
    ),
    idempotencyKey: `plumbus-subscription:${id}`,
  };
  try {
    const current = await runPendingCreation(ctx, subscriptions, row, {
      kind: 'checkout',
      provider,
      insert: !existing,
      placeholder: row.providerSubscriptionId,
      renewal: renew
        ? {
            previousInput: { ...input, expiresAt: previousExpiry },
            updates: { checkoutExpiresAt: expiresAt },
          }
        : undefined,
      // Expiry changes status without replacing the placeholder. Include both
      // in the claim so neither completion nor rejection can undo that webhook.
      setId: (providerSubscriptionId) => ({
        providerSubscriptionId,
        status: 'incomplete' as const,
        providerCheckoutId: null,
      }),
      input,
      send: () => create(input),
      complete: async (page, basis) => {
        const saved = await completeCreation(
          repo,
          id,
          basis,
          {
            providerSubscriptionId: `${PENDING_PROVIDER_ID}${id}`,
            providerCheckoutId: page.id,
            checkoutUrl: page.url,
            clientSecret: spec.ui === 'embedded' ? page.clientSecret : null,
            checkoutExpiresAt: page.expiresAt ?? expiresAt,
          },
          { providerCheckoutId: page.id },
        );
        return saved.row;
      },
    });
    return checkoutResult(ctx, runtime, party, current, !existing);
  } catch (err) {
    // Replacing a missing billing customer is only safe after a definitive
    // first rejection. A recovery might be replaying an already accepted page.
    if (
      existing &&
      isPlumbusError(err) &&
      err.metadata?.reason === 'payments_provider_customer_missing'
    ) {
      throw reconcileCheckout(ctx);
    }
    if (
      isPlumbusError(err) &&
      err.metadata?.reason === 'payments_request_in_progress' &&
      requestId &&
      hash
    ) {
      const winner = await findCheckout(ctx, runtime, party, requestId, hash);
      if (winner && !needsCheckout(ctx, winner))
        return checkoutResult(ctx, runtime, party, winner, false);
      throw ctx.errors.conflict('The subscription checkout is still being created', {
        reason: 'payments_subscription_checkout_pending',
        retryable: true,
      });
    }
    throw err;
  }
}

/** Write what the provider answered and emit the transition. */
async function record(
  ctx: ExecutionContext,
  runtime: PaymentsRuntime,
  row: PaymentSubscriptionRow,
  subscription: ProviderSubscription,
  observedAt: Date,
): Promise<PaymentSubscriptionRow> {
  const outcome = await recordSubscription(
    ctx,
    runtime,
    row,
    serializeSubscription(subscription),
    observedAt,
  );
  // A webhook got there first: its row is at least as fresh.
  return outcome.written ? outcome.row : ((await subscriptions(ctx).findById(row.id)) ?? row);
}

function requireStarted(ctx: ExecutionContext, row: PaymentSubscriptionRow): string {
  if (isPendingProviderId(row.providerSubscriptionId)) {
    throw ctx.errors.conflict('The subscription has not started yet (checkout is not complete)', {
      reason: 'payments_subscription_not_started',
    });
  }
  return row.providerSubscriptionId;
}

/** Cancel now, at the end of the period, or — before checkout completes — withdraw it. */
export async function cancelSubscriptionRow(
  ctx: ExecutionContext,
  runtime: PaymentsRuntime,
  row: PaymentSubscriptionRow,
  routing: ChargeRouting,
  atPeriodEnd: boolean,
): Promise<PaymentSubscriptionRow> {
  const { provider } = runtime;
  if (row.status === 'canceled' || row.status === 'incomplete_expired') return row;
  if (isPendingProviderId(row.providerSubscriptionId)) {
    // Checkout never completed: withdraw its page; the subscription ends unstarted.
    if (row.providerCheckoutId && provider.cancelCharge) {
      await provider.cancelCharge({
        routing,
        collection: 'checkout',
        chargeId: row.providerCheckoutId,
        paymentId: null,
      });
    }
    const outcome = await expireSubscriptionCheckout(ctx, runtime, row, ctx.time.now());
    return outcome.written ? outcome.row : ((await subscriptions(ctx).findById(row.id)) ?? row);
  }
  if (!provider.cancelSubscription) throw unsupported(runtime, 'subscriptions');
  const startedAt = ctx.time.now();
  const result = await provider.cancelSubscription({
    sellerAccountId: objectAccount(routing),
    subscriptionId: requireStarted(ctx, row),
    atPeriodEnd,
    // Each cancel is its own request: a fixed key would replay an older answer after a resume.
    idempotencyKey: `plumbus-subscription-cancel:${row.id}:${randomUUID()}`,
  });
  return record(ctx, runtime, row, result, startedAt);
}

/** Undo a cancellation scheduled for the end of the period. */
export async function resumeSubscriptionRow(
  ctx: ExecutionContext,
  runtime: PaymentsRuntime,
  row: PaymentSubscriptionRow,
  routing: ChargeRouting,
): Promise<PaymentSubscriptionRow> {
  const { provider } = runtime;
  if (!provider.updateSubscription) throw unsupported(runtime, 'subscriptions');
  if (!row.cancelAtPeriodEnd) return row;
  const startedAt = ctx.time.now();
  const result = await provider.updateSubscription({
    sellerAccountId: objectAccount(routing),
    subscriptionId: requireStarted(ctx, row),
    cancelAtPeriodEnd: false,
    prorate: false,
    idempotencyKey: `plumbus-subscription-resume:${row.id}:${randomUUID()}`,
  });
  return record(ctx, runtime, row, result, startedAt);
}

/** Change a live subscription's items (plan, price, seats). */
export async function changeSubscriptionRow(
  ctx: ExecutionContext,
  runtime: PaymentsRuntime,
  row: PaymentSubscriptionRow,
  routing: ChargeRouting,
  items: NonNullable<UpdateSubscriptionInput['items']>,
  prorate: boolean,
): Promise<PaymentSubscriptionRow> {
  const { provider } = runtime;
  if (!provider.updateSubscription) throw unsupported(runtime, 'subscriptions');
  const startedAt = ctx.time.now();
  const result = await provider.updateSubscription({
    sellerAccountId: objectAccount(routing),
    subscriptionId: requireStarted(ctx, row),
    items,
    prorate,
    idempotencyKey: `plumbus-subscription-change:${row.id}:${randomUUID()}`,
  });
  return record(ctx, runtime, row, result, startedAt);
}

/** Pull the subscription from the provider now. */
export async function syncSubscriptionRow(
  ctx: ExecutionContext,
  runtime: PaymentsRuntime,
  row: PaymentSubscriptionRow,
  routing: ChargeRouting,
): Promise<PaymentSubscriptionRow> {
  const { provider } = runtime;
  if (!provider.retrieveSubscription) throw unsupported(runtime, 'subscriptions');
  if (isPendingProviderId(row.providerSubscriptionId)) return row;
  const startedAt = ctx.time.now();
  const result = await provider.retrieveSubscription({
    sellerAccountId: objectAccount(routing),
    subscriptionId: row.providerSubscriptionId,
  });
  return record(ctx, runtime, row, result, startedAt);
}

/** The provider item ids of a subscription, from its latest read. */
export async function providerItems(
  ctx: ExecutionContext,
  runtime: PaymentsRuntime,
  row: PaymentSubscriptionRow,
  routing: ChargeRouting,
): Promise<ProviderSubscription['items']> {
  const { provider } = runtime;
  if (!provider.retrieveSubscription) throw unsupported(runtime, 'subscriptions');
  const current = await provider.retrieveSubscription({
    sellerAccountId: objectAccount(routing),
    subscriptionId: requireStarted(ctx, row),
  });
  return current.items;
}
