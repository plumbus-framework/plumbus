// ── Platform billing runtime ──
// The platform billing its own customers (tenants, users, or sellers) for the
// plans in `billing.plans`. The catalog (products, prices, entitlement features,
// usage meters) is derived from config and created at the provider with
// `plumbus payments catalog sync`; prices are found by lookup key
// (`plumbus:<appId>:<plan>:<price>`), so a price change in config makes a new
// provider price while existing subscribers keep theirs.

import { randomUUID } from 'node:crypto';
import type { AICostRecord, ExecutionContext } from '@plumbus/core';
import { ErrorCode, isPlumbusError, PlumbusError, sql } from '@plumbus/core';
import { z } from '@plumbus/core/zod';
import type { CatalogInput } from '../types/provider.js';
import type { PaymentBillingCustomerRow, PaymentSubscriptionRow } from '../types/records.js';
import { AI_USAGE_IDENTIFIER_PREFIX, AI_USAGE_RESUBMIT_PREFIX } from './apply-state.js';
import type { PlatformHelpers } from './platform.js';
import {
  billingCustomers,
  entitlements,
  findOne,
  listAllEntitlements,
  merchantAccounts,
  stableUuid,
  subscriptions,
} from './repos.js';
import {
  type BillingOwner,
  type CachedEntitlementSet,
  canMemoizeEntitlements,
  type EntitlementCacheEntry,
  entitlementCacheState,
  notifyUsageBridgeCaches,
  type Owner,
  ownerMetadata,
  type PaymentsRuntime,
  PLATFORM_ROUTING,
  resolveBillingOwner,
  type UsageBridgeCacheHandle,
} from './runtime.js';
import { changeSubscriptionRow, providerItems } from './subscription-engine.js';

const LIVE: ReadonlySet<PaymentSubscriptionRow['status']> = new Set([
  'trialing',
  'active',
  'past_due',
  'unpaid',
  'paused',
]);

export const namespaceOf = (runtime: PaymentsRuntime) => runtime.config.appId ?? 'app';
export const planLookupKey = (namespace: string, plan: string, price: string) =>
  `plumbus:${namespace}:${plan}:${price}`;
export const meterLookupKey = (namespace: string, meter: string) =>
  `plumbus:${namespace}:meter:${meter}`;

/** The provider catalog `billing` describes, or null without billing. */
export function catalogFor(runtime: PaymentsRuntime): CatalogInput | null {
  const billing = runtime.config.billing;
  if (!billing) return null;
  const namespace = namespaceOf(runtime);
  const featureKeys = new Set<string>();
  const plans = Object.entries(billing.plans).map(([key, plan]) => {
    for (const feature of plan.features ?? []) featureKeys.add(feature);
    return {
      key,
      name: plan.name,
      ...(plan.description ? { description: plan.description } : {}),
      features: plan.features ?? [],
      prices: Object.entries(plan.prices).map(([priceKey, price]) => ({
        key: priceKey,
        lookupKey: planLookupKey(namespace, key, priceKey),
        amount: price.amount,
        currency: price.currency,
        interval: price.interval,
        intervalCount: price.intervalCount ?? 1,
        perSeat: price.perSeat ?? false,
      })),
    };
  });
  const meters = Object.entries(billing.meters).map(([key, meter]) => ({
    key,
    lookupKey: meterLookupKey(namespace, key),
    name: meter.name,
    eventName: meter.eventName,
    aggregation: meter.aggregation ?? 'sum',
    unitAmountDecimal: String(meter.unitAmount),
    currency: meter.currency,
    interval: meter.interval ?? 'month',
  }));
  return {
    namespace,
    plans,
    meters,
    features: [...featureKeys].sort().map((feature) => ({
      key: feature,
      name: billing.features[feature]?.name ?? feature,
    })),
  };
}

export async function findBillingCustomer(
  ctx: ExecutionContext,
  runtime: PaymentsRuntime,
  owner: BillingOwner,
): Promise<PaymentBillingCustomerRow | null> {
  return findOne(billingCustomers(ctx), {
    tenantId: owner.tenantId,
    ownerType: owner.ownerType,
    ownerId: owner.ownerId,
    provider: runtime.provider.id,
    livemode: await runtime.provider.resolveLivemode(),
  });
}

/**
 * Notify every AI usage bridge cache in this runtime about a billing customer creation,
 * discovery, or replacement. Inside a transaction, defers notification until commit so
 * uncommitted or rolled-back rows are never published to the bridge cache.
 */
function publishBillingCustomerToBridges(
  ctx: ExecutionContext,
  runtime: PaymentsRuntime,
  owner: BillingOwner,
  row: PaymentBillingCustomerRow,
  previousProviderCustomerId: string | null,
): void {
  const publish = () => {
    notifyUsageBridgeCaches(runtime, (cache) =>
      cache.onCustomerReplaced({
        owner,
        livemode: row.livemode,
        previousProviderCustomerId,
        providerCustomerId: row.providerCustomerId,
      }),
    );
  };
  const deferredPostCommit = ctx.__runtime?.deferredPostCommit;
  if (Array.isArray(deferredPostCommit)) {
    deferredPostCommit.push(async () => {
      publish();
    });
    return;
  }
  // Inside a transaction scope without commit callbacks (e.g. older core), never publish
  // an uncommitted customer id into the process-wide bridge cache.
  if (ctx.__runtime?.transactionScope) {
    return;
  }
  publish();
}

/** The caller's billing customer, created at the provider on first use. */
export async function ensureBillingCustomer(
  ctx: ExecutionContext,
  runtime: PaymentsRuntime,
  owner: BillingOwner,
  email?: string,
): Promise<PaymentBillingCustomerRow> {
  const existing = await findBillingCustomer(ctx, runtime, owner);
  if (existing) {
    // Another process may have created this customer while this process held a
    // negative cache entry; evict matching bridge entries (post-commit when transactional).
    publishBillingCustomerToBridges(ctx, runtime, owner, existing, null);
    return existing;
  }
  const { provider } = runtime;
  if (!provider.createBillingCustomer) {
    throw new PlumbusError(
      ErrorCode.Validation,
      `${provider.displayName} does not support billing`,
      {
        reason: 'payments_provider_feature_unsupported',
      },
    );
  }
  const livemode = await provider.resolveLivemode();
  // One id per owner, so concurrent first calls create one customer.
  const id = stableUuid(
    `plumbus-billing-customer:${owner.tenantId}:${owner.ownerType}:${owner.ownerId}:${livemode}`,
  );
  const created = await provider.createBillingCustomer({
    ...(email ? { email } : {}),
    metadata: ownerMetadata(runtime, owner, { plumbus_billing_customer_id: id }),
    idempotencyKey: `plumbus-billing-customer:${id}`,
  });
  let row: PaymentBillingCustomerRow;
  try {
    row = await billingCustomers(ctx).create({
      id,
      tenantId: owner.tenantId,
      ownerType: owner.ownerType,
      ownerId: owner.ownerId,
      provider: provider.id,
      providerCustomerId: created.customerId,
      email: email ?? null,
      livemode,
    });
  } catch (err) {
    const winner = await billingCustomers(ctx).findById(id);
    if (!winner) throw err;
    row = winner;
  }
  // Evict matching entries from every AI usage bridge cache (post-commit when inside
  // a transaction) so a cached miss for this newly-upgraded owner starts metering immediately.
  publishBillingCustomerToBridges(ctx, runtime, owner, row, null);
  return row;
}

/**
 * The provider no longer has a saved customer: the app moved to another
 * provider account in the same mode, or a test account was reset. Providers
 * report it with this reason (see `PaymentProvider`).
 */
export const PROVIDER_CUSTOMER_MISSING = 'payments_provider_customer_missing';

/**
 * The AI usage bridge could not meter a call because the provider lost the
 * customer. Carried as `metadata.usageReason` next to the provider's
 * `reason: 'payments_provider_customer_missing'`, which stays as it was.
 */
export const USAGE_CUSTOMER_MISSING = 'payments_usage_customer_missing';

export function isMissingProviderCustomer(err: unknown): boolean {
  return isPlumbusError(err) && err.metadata?.reason === PROVIDER_CUSTOMER_MISSING;
}

/**
 * Make a new provider customer for a billing customer whose provider customer
 * is gone, and keep the same row (its subscriptions and charges stay linked).
 * Keyed by the id it replaces, so concurrent replacements make one customer.
 */
export async function replaceBillingCustomer(
  ctx: ExecutionContext,
  runtime: PaymentsRuntime,
  owner: BillingOwner,
  customer: PaymentBillingCustomerRow,
  email?: string,
): Promise<PaymentBillingCustomerRow> {
  const { provider } = runtime;
  if (!provider.createBillingCustomer)
    throw new PlumbusError(
      ErrorCode.Validation,
      `${provider.displayName} does not support billing`,
      { reason: 'payments_provider_feature_unsupported' },
    );
  const address = email ?? customer.email ?? undefined;
  const created = await provider.createBillingCustomer({
    ...(address ? { email: address } : {}),
    metadata: ownerMetadata(runtime, owner, { plumbus_billing_customer_id: customer.id }),
    idempotencyKey: `plumbus-billing-customer:${customer.id}:replaces:${customer.providerCustomerId}`,
  });
  const updated = await billingCustomers(ctx).update(customer.id, {
    providerCustomerId: created.customerId,
    ...(email ? { email } : {}),
  });
  // Evict matching entries from every AI usage bridge cache
  // (deferred until commit when inside a transaction) so the next call re-reads the new id.
  publishBillingCustomerToBridges(ctx, runtime, owner, updated, customer.providerCustomerId);
  return updated;
}

/**
 * Run a provider call with the owner's billing customer. When the provider no
 * longer has that customer, replace it once and run the call again (the calls
 * that use this remove their own row on failure, so the retry starts clean).
 */
export async function withBillingCustomer<T>(
  ctx: ExecutionContext,
  runtime: PaymentsRuntime,
  owner: BillingOwner,
  customer: PaymentBillingCustomerRow,
  email: string | undefined,
  call: (customer: PaymentBillingCustomerRow) => Promise<T>,
): Promise<T> {
  try {
    return await call(customer);
  } catch (err) {
    if (!isMissingProviderCustomer(err)) throw err;
    return call(await replaceBillingCustomer(ctx, runtime, owner, customer, email));
  }
}

/** A customer's live plan subscription, else their most recent one. */
export async function currentPlanSubscription(
  ctx: ExecutionContext,
  customer: PaymentBillingCustomerRow,
): Promise<PaymentSubscriptionRow | null> {
  const rows = await subscriptions(ctx).findMany(
    { tenantId: customer.tenantId, payee: 'platform', billingCustomerId: customer.id },
    { orderBy: 'createdAt', orderDir: 'desc', limit: 20 },
  );
  return rows.find((row) => LIVE.has(row.status)) ?? rows[0] ?? null;
}

export function isLive(row: PaymentSubscriptionRow | null): row is PaymentSubscriptionRow {
  return row !== null && LIVE.has(row.status);
}

const EMPTY_ENTITLEMENTS: CachedEntitlementSet = Object.freeze({
  features: new Set<string>(),
  sorted: Object.freeze([]),
});

type EntitlementIdentitySnapshot =
  | {
      readonly kind: 'explicit' | 'tenant' | 'user';
      readonly tenantId: string;
      readonly cacheOwnerType: BillingOwner['ownerType'];
      readonly cacheOwnerId: string;
      readonly owner: BillingOwner;
    }
  | {
      readonly kind: 'seller:tenant' | 'seller:user';
      readonly tenantId: string;
      readonly cacheOwnerType: Owner['ownerType'];
      readonly cacheOwnerId: string;
      readonly merchantOwner: Owner;
    };

function captureEntitlementIdentity(
  ctx: ExecutionContext,
  runtime: PaymentsRuntime,
  explicit?: Omit<BillingOwner, 'tenantId'>,
): EntitlementIdentitySnapshot {
  const tenantId = ctx.auth.tenantId;
  if (!tenantId) {
    throw ctx.errors.forbidden('Payments need a tenant context (auth.tenantId)', {
      reason: 'payments_tenant_required',
    });
  }
  if (explicit) {
    const owner: BillingOwner = {
      tenantId,
      ownerType: explicit.ownerType,
      ownerId: explicit.ownerId,
    };
    return {
      kind: 'explicit',
      tenantId,
      cacheOwnerType: owner.ownerType,
      cacheOwnerId: owner.ownerId,
      owner,
    };
  }
  const kind = runtime.config.billing?.customer ?? 'tenant';
  if (kind === 'tenant') {
    const owner: BillingOwner = { tenantId, ownerType: 'tenant', ownerId: tenantId };
    return {
      kind: 'tenant',
      tenantId,
      cacheOwnerType: 'tenant',
      cacheOwnerId: tenantId,
      owner,
    };
  }
  if (kind === 'user') {
    const userId = ctx.auth.userId;
    if (!userId) {
      throw ctx.errors.forbidden('Payments need a signed-in user', {
        reason: 'payments_user_required',
      });
    }
    const owner: BillingOwner = { tenantId, ownerType: 'user', ownerId: userId };
    return {
      kind: 'user',
      tenantId,
      cacheOwnerType: 'user',
      cacheOwnerId: userId,
      owner,
    };
  }
  if (runtime.config.seller?.owner === 'tenant') {
    const merchantOwner: Owner = { tenantId, ownerType: 'tenant', ownerId: tenantId };
    return {
      kind: 'seller:tenant',
      tenantId,
      cacheOwnerType: 'tenant',
      cacheOwnerId: tenantId,
      merchantOwner,
    };
  }
  const userId = ctx.auth.userId;
  if (!userId) {
    throw ctx.errors.forbidden('Payments need a signed-in user', {
      reason: 'payments_user_required',
    });
  }
  const merchantOwner: Owner = { tenantId, ownerType: 'user', ownerId: userId };
  return {
    kind: 'seller:user',
    tenantId,
    cacheOwnerType: 'user',
    cacheOwnerId: userId,
    merchantOwner,
  };
}

/** Read the entitlement set of `identity` through `ctx.data`, without the cache. */
async function readEntitlements(
  ctx: ExecutionContext,
  identity: EntitlementIdentitySnapshot,
  providerId: string,
  livemode: boolean,
): Promise<CachedEntitlementSet> {
  let owner: BillingOwner;
  if ('merchantOwner' in identity) {
    const merchant = await findOne(merchantAccounts(ctx), {
      tenantId: identity.merchantOwner.tenantId,
      ownerType: identity.merchantOwner.ownerType,
      ownerId: identity.merchantOwner.ownerId,
      provider: providerId,
      livemode,
    });
    if (!merchant) {
      throw ctx.errors.notFound('No payment account is connected yet', {
        reason: 'payments_no_merchant_account',
      });
    }
    owner = {
      tenantId: identity.merchantOwner.tenantId,
      ownerType: 'seller',
      ownerId: merchant.id,
    };
  } else {
    owner = identity.owner;
  }
  const customer = await findOne(billingCustomers(ctx), {
    tenantId: owner.tenantId,
    ownerType: owner.ownerType,
    ownerId: owner.ownerId,
    provider: providerId,
    livemode,
  });
  if (!customer) return EMPTY_ENTITLEMENTS;
  const rows = await listAllEntitlements(entitlements(ctx), {
    tenantId: customer.tenantId,
    billingCustomerId: customer.id,
  });
  const sorted = rows.map((row) => row.feature).sort();
  return { features: new Set(sorted), sorted };
}

/**
 * Load all entitlements for the caller (or explicit owner). With `billing.entitlementCacheMs`
 * they are memoized within `ctx`; without it every call reads the database.
 *
 * Scoped strictly to `(runtime, ctx, ctx.data, provider, livemode, tenantId, owner)`
 * using a single immutable identity snapshot captured before `resolveLivemode()`,
 * so distinct requests, tenants, users, and owners never share entries. `ctx.data`
 * is pinned at the same point: every lookup of one load reads the data source the
 * entry is stored under, even if `ctx.data` is replaced while the load is running.
 *
 * Entries expire after `billing.entitlementCacheMs` to bound
 * staleness on long-lived contexts and across processes, and are invalidated
 * immediately plus on transaction commit/rollback by `applyEntitlements()`.
 * Inside a transaction that cannot report a rollback (core 0.8.3-0.8.7) the cache is
 * bypassed: every call reads the database.
 * Reads paginate through `listAllEntitlements()` in 100-row pages. Errors are never cached.
 */
export async function loadEntitlementsForContext(
  ctx: ExecutionContext,
  runtime: PaymentsRuntime,
  explicit?: Omit<BillingOwner, 'tenantId'>,
): Promise<CachedEntitlementSet> {
  // Everything the load depends on is captured before the first await.
  const identity = captureEntitlementIdentity(ctx, runtime, explicit);
  const dataRef = ctx.data;
  const pinned: ExecutionContext = { ...ctx, data: dataRef };
  const ttlMs = runtime.config.billing?.entitlementCacheMs ?? 0;
  const memoize = ttlMs > 0 && canMemoizeEntitlements(ctx);
  const livemode = await runtime.provider.resolveLivemode();
  const providerId = runtime.provider.id;
  if (!memoize) return readEntitlements(pinned, identity, providerId, livemode);
  // Length-prefixed segments prevent delimiter collisions across arbitrary ids.
  const key = `${providerId.length}:${providerId}|${livemode ? '1' : '0'}|${identity.kind}|${identity.tenantId.length}:${identity.tenantId}|${identity.cacheOwnerType}|${identity.cacheOwnerId.length}:${identity.cacheOwnerId}`;
  const state = entitlementCacheState(runtime);
  const now = ctx.time?.now().getTime() ?? Date.now();
  let ctxMap = state.byCtx.get(ctx);
  const existing = ctxMap?.get(key);
  if (
    existing &&
    existing.version === state.version &&
    existing.dataRef === dataRef &&
    now >= existing.loadedAt &&
    now < existing.expiresAt
  ) {
    return existing.promise;
  }
  if (!ctxMap) {
    ctxMap = new Map();
    state.byCtx.set(ctx, ctxMap);
  }
  const startVersion = state.version;
  const promise = readEntitlements(pinned, identity, providerId, livemode);

  const entry: EntitlementCacheEntry = {
    version: startVersion,
    dataRef,
    loadedAt: now,
    expiresAt: now + ttlMs,
    promise,
  };
  ctxMap.set(key, entry);

  try {
    const result = await promise;
    if (state.version !== startVersion && ctxMap.get(key) === entry) {
      ctxMap.delete(key);
    }
    return result;
  } catch (err) {
    if (ctxMap.get(key) === entry) {
      ctxMap.delete(key);
    }
    throw err;
  }
}

export interface UsageInput {
  /** Key of `billing.meters`. */
  meter: string;
  value: number;
  /** Dedupe key: the provider counts one event per identifier. */
  identifier?: string;
  timestamp?: Date;
  /** Bill another owner than the caller (background jobs). */
  owner?: Omit<BillingOwner, 'tenantId'>;
}

export function createBillingHelpers(runtime: PaymentsRuntime, platform: PlatformHelpers) {
  const { config, provider } = runtime;

  function requireBilling() {
    if (!config.billing) {
      throw new PlumbusError(ErrorCode.Validation, 'Configure billing in createPayments() first', {
        reason: 'payments_billing_disabled',
      });
    }
    return config.billing;
  }

  async function ownerOf(
    ctx: ExecutionContext,
    explicit?: Omit<BillingOwner, 'tenantId'>,
  ): Promise<BillingOwner> {
    if (!explicit) return resolveBillingOwner(ctx, runtime);
    const tenantId = ctx.auth.tenantId;
    if (!tenantId) {
      throw ctx.errors.forbidden('Payments need a tenant context (auth.tenantId)', {
        reason: 'payments_tenant_required',
      });
    }
    return { tenantId, ...explicit };
  }

  /** Features the caller's plan grants right now. */
  async function features(
    ctx: ExecutionContext,
    owner?: Omit<BillingOwner, 'tenantId'>,
  ): Promise<string[]> {
    requireBilling();
    const loaded = await loadEntitlementsForContext(ctx, runtime, owner);
    return [...loaded.sorted];
  }

  return {
    /** Features of the caller's plan (from entitlement webhooks). */
    features,

    /** Whether the caller's plan grants a feature. Use it to gate your own capabilities. */
    async hasFeature(
      ctx: ExecutionContext,
      feature: string,
      owner?: Omit<BillingOwner, 'tenantId'>,
    ): Promise<boolean> {
      if ((requireBilling().entitlementCacheMs ?? 0) > 0) {
        const loaded = await loadEntitlementsForContext(ctx, runtime, owner);
        return loaded.features.has(feature);
      }
      const customer = await findBillingCustomer(ctx, runtime, await ownerOf(ctx, owner));
      if (!customer) return false;
      const rows = await entitlements(ctx).findMany(
        { tenantId: customer.tenantId, billingCustomerId: customer.id, feature },
        { limit: 1 },
      );
      return rows.length > 0;
    },

    /** Set the seat count of the caller's per-seat plan (e.g. the tenant's member count). */
    async setSeats(
      ctx: ExecutionContext,
      input: { quantity: number; owner?: Omit<BillingOwner, 'tenantId'> },
    ): Promise<PaymentSubscriptionRow> {
      const billing = requireBilling();
      if (!Number.isSafeInteger(input.quantity) || input.quantity < 1) {
        throw ctx.errors.validation('quantity must be a whole number of at least 1', {
          reason: 'payments_invalid_quantity',
        });
      }
      const customer = await findBillingCustomer(ctx, runtime, await ownerOf(ctx, input.owner));
      const row = customer ? await currentPlanSubscription(ctx, customer) : null;
      if (!isLive(row) || !row.plan || !row.planPrice) {
        throw ctx.errors.conflict('There is no live plan subscription to set seats on', {
          reason: 'payments_no_plan_subscription',
        });
      }
      const price = billing.plans[row.plan]?.prices[row.planPrice];
      if (!price?.perSeat) {
        throw ctx.errors.conflict(`The ${row.plan} plan is not priced per seat`, {
          reason: 'payments_plan_not_per_seat',
        });
      }
      if (row.quantity === input.quantity) return row;
      const lookupKey = planLookupKey(namespaceOf(runtime), row.plan, row.planPrice);
      const item = (await providerItems(ctx, runtime, row, PLATFORM_ROUTING)).find(
        (candidate) => candidate.lookupKey === lookupKey,
      );
      if (!item) {
        throw ctx.errors.conflict('The plan item is missing from the subscription', {
          reason: 'payments_plan_item_missing',
        });
      }
      return changeSubscriptionRow(
        ctx,
        runtime,
        row,
        PLATFORM_ROUTING,
        [{ itemId: item.id, quantity: input.quantity }],
        billing.prorate,
      );
    },

    /** Record usage on a meter for the caller (or `owner`). */
    async recordUsage(ctx: ExecutionContext, input: UsageInput): Promise<void> {
      const billing = requireBilling();
      const meter = billing.meters[input.meter];
      if (!meter) {
        throw ctx.errors.validation(`Unknown meter "${input.meter}"`, {
          reason: 'payments_unknown_meter',
        });
      }
      if (!Number.isFinite(input.value) || input.value < 0) {
        throw ctx.errors.validation('Usage values are non-negative numbers', {
          reason: 'payments_invalid_usage',
        });
      }
      if (!provider.recordUsage) {
        throw new PlumbusError(
          ErrorCode.Validation,
          `${provider.displayName} does not meter usage`,
          {
            reason: 'payments_provider_feature_unsupported',
          },
        );
      }
      const customer = await findBillingCustomer(ctx, runtime, await ownerOf(ctx, input.owner));
      if (!customer) {
        throw ctx.errors.conflict('This customer has no billing account yet (no plan)', {
          reason: 'payments_no_billing_customer',
        });
      }
      await provider.recordUsage({
        customerId: customer.providerCustomerId,
        eventName: meter.eventName,
        value: input.value,
        identifier: input.identifier ?? randomUUID(),
        timestamp: input.timestamp ?? ctx.time.now(),
      });
    },

    /** A one-off purchase from the platform, billed to the caller's billing customer. */
    async purchase(
      ctx: ExecutionContext,
      input: Omit<Parameters<PlatformHelpers['createCharge']>[1], 'client' | 'billingCustomer'> & {
        email?: string;
      },
    ) {
      requireBilling();
      const { email, ...charge } = input;
      const owner = await ownerOf(ctx);
      const customer = await ensureBillingCustomer(ctx, runtime, owner, email);
      return withBillingCustomer(ctx, runtime, owner, customer, email, (current) =>
        platform.createCharge(ctx, {
          ...charge,
          billingCustomer: { id: current.id, providerCustomerId: current.providerCustomerId },
        }),
      );
    },

    /**
     * An `onAICostRecorded` hook (app/server.ts) that meters every AI call of a
     * tenant or user onto `meter`: tokens, or cost in millionths of a dollar.
     * Calls without a billing customer are skipped; errors never reach the AI call.
     * `resubmit(record, db)` meters a call again after the provider rejected it
     * (`payments.usage.rejected`).
     */
    aiUsageBridge(options: AiUsageBridgeOptions): AiUsageBridge {
      const billing = requireBilling();
      const meter = billing.meters[options.meter];
      if (!meter) throw new PlumbusError(ErrorCode.Validation, `Unknown meter "${options.meter}"`);
      if (billing.customer === 'seller') {
        throw new PlumbusError(
          ErrorCode.Validation,
          'aiUsageBridge meters tenants or users; billing.customer is "seller"',
        );
      }
      return createAiUsageBridge(runtime, billing.customer, meter.eventName, options);
    },
  };
}

export type BillingHelpers = ReturnType<typeof createBillingHelpers>;

/** Default lifetime of a cached provider customer id in the AI usage bridge. */
export const AI_USAGE_CUSTOMER_CACHE_TTL_MS = 30_000;
/** Default interval between the bridge's cross-process checks for replaced customers. */
export const AI_USAGE_CUSTOMER_REVALIDATE_MS = 5_000;
/** Rows changed this long before the previous check are read again (clock skew, slow commits). */
const CHANGE_CHECK_OVERLAP_MS = 60_000;
/** More changed rows than this in one check: drop the whole cache instead of patching it. */
const CHANGE_CHECK_LIMIT = 500;
/** Longest identifier providers accept for a usage event (Stripe: 100 characters). */
const MAX_USAGE_IDENTIFIER_LENGTH = 100;

export interface AiUsageBridgeOptions {
  meter: string;
  value: 'tokens' | 'costMicros' | ((record: AICostRecord) => number | null);
  /**
   * Max cached billing customer ids (default: 1000; 0 turns the cache off).
   * Negative values mean 0 and fractions are rounded down, as before.
   */
  customerCacheMaxEntries?: number;
  /**
   * Lifetime of a cached billing customer id in ms (default: 30 seconds; 0
   * turns the cache off). Negative values mean 0, as before.
   */
  customerCacheTtlMs?: number;
  /**
   * How often, at most, the bridge reads the billing customers changed since
   * its last check, so a customer replaced by another process is picked up
   * before the cache entry expires (default: 5 seconds; 0 turns the check off).
   */
  customerRevalidateMs?: number;
  /**
   * Opt-in: how long, in ms, the bridge remembers that an owner has no billing customer
   * (default: 0, look it up on every AI call; at most 30 seconds and `customerCacheTtlMs`).
   * Saves a query per AI call of an owner without a plan. The cost: when another process
   * creates that owner's customer, usage before the next change check
   * (`customerRevalidateMs`) or expiry is not metered.
   */
  missingCustomerCacheTtlMs?: number;
}

/** The `execute` of the database handle core passes to `onAICostRecorded`. */
export interface AiUsageBridgeDb {
  execute(query: unknown): Promise<unknown>;
}

export interface AiUsageResubmitResult {
  status: 'resubmitted' | 'skipped';
  /** The provider customer the usage went to, or null when skipped. */
  customerId: string | null;
  /** The identifier the usage was sent with, or null when skipped. */
  identifier: string | null;
}

export interface AiUsageBridge {
  (record: AICostRecord, costContext: unknown, db: AiUsageBridgeDb): Promise<void>;
  /**
   * Meter `record` again onto the owner's current provider customer, after
   * the provider rejected the first attempt (`payments.usage.rejected`). The
   * identifier is `plumbus-ai-resubmit:<customer>:<aiCostRecordId>`, so a
   * repeated resubmit to the same customer is deduplicated by the provider.
   * Throws `reason: 'payments_provider_customer_missing'` with
   * `usageReason: 'payments_usage_customer_missing'` when the billing customer still
   * names `rejectedCustomerId` (it is replaced on the next checkout or
   * purchase), or when the provider no longer has the current one either.
   */
  resubmit(
    record: AICostRecord,
    db: AiUsageBridgeDb,
    options?: { rejectedCustomerId?: string | null },
  ): Promise<AiUsageResubmitResult>;
}

// zod 4's `z.number()` refuses `Infinity`, which these options accept as "no bound".
const nonNegative = z.union([z.number().min(0), z.literal(Number.POSITIVE_INFINITY)]);
const warnedBridgeOptions = new Set<string>();

/**
 * Resolve one numeric bridge option without throwing (values 0.3.2 accepted
 * keep working). Negative values, including `-Infinity`, mean 0 as before.
 * `NaN` uses the default: 0.3.2 read it as "no bound, never expires".
 * `Infinity` is kept (an explicit "no bound"). Each fix-up warns once.
 */
function bridgeOption(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (nonNegative.safeParse(value).success) return value;
  const fixed = Number.isNaN(value) ? fallback : 0;
  const message = `aiUsageBridge: ${name}=${value} is not a number of 0 or more; using ${fixed}.`;
  if (!warnedBridgeOptions.has(message)) {
    warnedBridgeOptions.add(message);
    console.warn(`[plumbus:payments] ${message}`);
  }
  return fixed;
}

/** Hard upper bound on negative-cache entry lifetime even when `customerCacheTtlMs` is `Infinity`. */
const AI_USAGE_NEGATIVE_CACHE_MAX_TTL_MS = AI_USAGE_CUSTOMER_CACHE_TTL_MS;

/** Bounded re-resolution attempts when concurrent invalidations occur during customer lookups. */
const MAX_INVALIDATION_RESOLVE_ATTEMPTS = 4;

type CustomerLookupResult =
  | { readonly status: 'found'; readonly customerId: string }
  | { readonly status: 'missing' }
  | { readonly status: 'malformed' };

interface CoalescedLookupOutcome {
  readonly res: CustomerLookupResult;
  readonly invalidated: boolean;
  readonly overflowInvalidated: boolean;
  readonly readSeq: number;
  readonly changeEpoch: number;
}

interface InFlightCustomerLookup {
  readonly promise: Promise<CoalescedLookupOutcome>;
}

interface DbBridgeState {
  positiveCache: Map<string, { customerId: string; expiresAt: number }>;
  negativeCache: Map<string, { expiresAt: number }>;
  inFlightLookups: Map<string, InFlightCustomerLookup>;
  pendingLookups: number;
  pendingLookupKeys: Map<string, number>;
  seq: number;
  globalWriteEpoch: number;
  globalOverflowEpoch: number;
  prunedFloor: number;
  keyEpoch: Map<string, number>;
  changePrunedFloor: number;
  changeEpoch: Map<string, number>;
  /** Last provider customer id observed per key by `runChangeCheck` (prevents re-bumping unchanged rows in the overlap window). */
  seenChangeCustomerIds: Map<string, string>;
  /** Latest confirmed customer id per key ordered by DB read start sequence (`readSeq`). */
  confirmedByKey: Map<string, { customerId: string; readSeq: number }>;
  /** DB read start sequence (`readSeq`) of the latest positive/negative cache write per key. */
  latestCacheWriteReadSeq: Map<string, number>;
  /** Highest sequence number of any pruned rejection entry so paused reads never lose rejection visibility. */
  rejectedPrunedFloor: number;
  /** Sequence number at which a specific provider customer id was reported rejected via webhook. */
  rejectedCustomerSeqs: Map<string, number>;
  checkedAt: number | null;
  checking: Promise<void> | null;
}

function createAiUsageBridge(
  runtime: PaymentsRuntime,
  ownerType: 'tenant' | 'user',
  eventName: string,
  options: AiUsageBridgeOptions,
): AiUsageBridge {
  const { provider } = runtime;
  const cacheMax = Math.floor(
    bridgeOption('customerCacheMaxEntries', options.customerCacheMaxEntries, 1_000),
  );
  const cacheTtlMs = bridgeOption(
    'customerCacheTtlMs',
    options.customerCacheTtlMs,
    AI_USAGE_CUSTOMER_CACHE_TTL_MS,
  );
  const negativeCacheTtlMs = Math.min(
    bridgeOption('missingCustomerCacheTtlMs', options.missingCustomerCacheTtlMs, 0),
    cacheTtlMs,
    AI_USAGE_NEGATIVE_CACHE_MAX_TTL_MS,
  );
  const revalidateMs = bridgeOption(
    'customerRevalidateMs',
    options.customerRevalidateMs,
    AI_USAGE_CUSTOMER_REVALIDATE_MS,
  );

  // Scope cache, singleflight coalescing, and cross-process change checks strictly per
  // database handle so distinct DBs never share lookups or cached customer ids.
  const dbStates = new WeakMap<AiUsageBridgeDb, DbBridgeState>();
  const activeDbStates = new Set<WeakRef<DbBridgeState>>();

  const getDbState = (db: AiUsageBridgeDb): DbBridgeState => {
    let state = dbStates.get(db);
    if (!state) {
      state = {
        positiveCache: new Map(),
        negativeCache: new Map(),
        inFlightLookups: new Map(),
        pendingLookups: 0,
        pendingLookupKeys: new Map(),
        seq: 0,
        globalWriteEpoch: 0,
        globalOverflowEpoch: 0,
        prunedFloor: 0,
        keyEpoch: new Map(),
        changePrunedFloor: 0,
        changeEpoch: new Map(),
        seenChangeCustomerIds: new Map(),
        confirmedByKey: new Map(),
        latestCacheWriteReadSeq: new Map(),
        rejectedPrunedFloor: 0,
        rejectedCustomerSeqs: new Map(),
        checkedAt: null,
        checking: null,
      };
      dbStates.set(db, state);
      activeDbStates.add(new WeakRef(state));
    }
    return state;
  };

  const versionOf = (state: DbBridgeState, key: string): number => {
    const k = state.keyEpoch.get(key) ?? 0;
    const floor =
      state.globalWriteEpoch > state.prunedFloor ? state.globalWriteEpoch : state.prunedFloor;
    return k > floor ? k : floor;
  };

  const changeVersionOf = (state: DbBridgeState, key: string): number => {
    const k = state.changeEpoch.get(key) ?? 0;
    return k > state.changePrunedFloor ? k : state.changePrunedFloor;
  };

  const prunePerKeyMetadata = (state: DbBridgeState, protectedKey?: string): void => {
    const limit = Math.max(cacheMax * 4, 1_024);
    if (state.confirmedByKey.size > limit) {
      for (const existingKey of state.confirmedByKey.keys()) {
        if (
          existingKey !== protectedKey &&
          !state.pendingLookupKeys.has(existingKey) &&
          !state.positiveCache.has(existingKey) &&
          !state.negativeCache.has(existingKey) &&
          !state.inFlightLookups.has(existingKey)
        ) {
          state.confirmedByKey.delete(existingKey);
          if (state.confirmedByKey.size <= limit) break;
        }
      }
    }
    if (state.latestCacheWriteReadSeq.size > limit) {
      for (const existingKey of state.latestCacheWriteReadSeq.keys()) {
        if (
          existingKey !== protectedKey &&
          !state.pendingLookupKeys.has(existingKey) &&
          !state.positiveCache.has(existingKey) &&
          !state.negativeCache.has(existingKey) &&
          !state.inFlightLookups.has(existingKey)
        ) {
          state.latestCacheWriteReadSeq.delete(existingKey);
          if (state.latestCacheWriteReadSeq.size <= limit) break;
        }
      }
    }
    if (state.rejectedCustomerSeqs.size > 1_024) {
      for (const [rejectedId, rejSeq] of state.rejectedCustomerSeqs) {
        if (rejSeq > state.rejectedPrunedFloor) {
          state.rejectedPrunedFloor = rejSeq;
        }
        state.rejectedCustomerSeqs.delete(rejectedId);
        if (state.rejectedCustomerSeqs.size <= 1_024) break;
      }
    }
  };

  const enterPendingLookup = (state: DbBridgeState, key: string): void => {
    state.pendingLookups++;
    state.pendingLookupKeys.set(key, (state.pendingLookupKeys.get(key) ?? 0) + 1);
  };

  const leavePendingLookup = (state: DbBridgeState, key: string): void => {
    state.pendingLookups--;
    const remaining = (state.pendingLookupKeys.get(key) ?? 1) - 1;
    if (remaining <= 0) {
      state.pendingLookupKeys.delete(key);
    } else {
      state.pendingLookupKeys.set(key, remaining);
    }
    prunePerKeyMetadata(state);
  };

  const recordConfirmedCustomer = (
    state: DbBridgeState,
    key: string,
    customerId: string,
    readSeq: number,
  ): void => {
    const existing = state.confirmedByKey.get(key);
    if (existing && readSeq < existing.readSeq) {
      return;
    }
    state.confirmedByKey.delete(key);
    state.confirmedByKey.set(key, { customerId, readSeq });
    prunePerKeyMetadata(state, key);
  };

  const evictOlderDifferentCacheEntry = (
    state: DbBridgeState,
    key: string,
    customerId: string,
    readSeq: number,
  ): void => {
    const pos = state.positiveCache.get(key);
    if (
      pos &&
      pos.customerId !== customerId &&
      (state.latestCacheWriteReadSeq.get(key) ?? 0) <= readSeq
    ) {
      state.positiveCache.delete(key);
    }
  };

  const recordCacheWriteReadSeq = (state: DbBridgeState, key: string, readSeq: number): void => {
    const existing = state.latestCacheWriteReadSeq.get(key) ?? 0;
    if (readSeq < existing) return;
    state.latestCacheWriteReadSeq.delete(key);
    state.latestCacheWriteReadSeq.set(key, readSeq);
    prunePerKeyMetadata(state, key);
  };

  const recordRejectedCustomer = (state: DbBridgeState, customerId: string): number => {
    const next = ++state.seq;
    state.rejectedCustomerSeqs.delete(customerId);
    state.rejectedCustomerSeqs.set(customerId, next);
    // Bound rejection history continuously even under sustained traffic. When evicting
    // an older entry, advance `rejectedPrunedFloor` so any paused lookup/change check
    // started before that rejection still treats unindexed candidates as invalidated.
    if (state.rejectedCustomerSeqs.size > 1_024) {
      for (const [oldestId, oldestSeq] of state.rejectedCustomerSeqs) {
        if (oldestId === customerId) continue;
        if (oldestSeq > state.rejectedPrunedFloor) {
          state.rejectedPrunedFloor = oldestSeq;
        }
        state.rejectedCustomerSeqs.delete(oldestId);
        if (state.rejectedCustomerSeqs.size <= 1_024) break;
      }
    }
    return next;
  };

  const isCustomerRejectedAfter = (
    state: DbBridgeState,
    customerId: string,
    readSeq: number,
  ): boolean => {
    const rejSeq = state.rejectedCustomerSeqs.get(customerId);
    if (rejSeq !== undefined) return rejSeq > readSeq;
    return state.rejectedPrunedFloor > readSeq;
  };

  const recordSeenChangeCustomer = (
    state: DbBridgeState,
    key: string,
    customerId: string,
  ): void => {
    state.seenChangeCustomerIds.delete(key);
    const limit = Math.max(cacheMax * 4, 1_024);
    if (state.seenChangeCustomerIds.size >= limit) {
      const oldest = state.seenChangeCustomerIds.keys().next().value;
      if (oldest !== undefined) state.seenChangeCustomerIds.delete(oldest);
    }
    state.seenChangeCustomerIds.set(key, customerId);
  };

  const hasNewerDifferentCustomer = (
    state: DbBridgeState,
    key: string,
    customerId: string,
    readSeq: number,
  ): boolean => {
    const confirmed = state.confirmedByKey.get(key);
    if (confirmed && confirmed.readSeq > readSeq && confirmed.customerId !== customerId) {
      return true;
    }
    const pos = state.positiveCache.get(key);
    const writeReadSeq = state.latestCacheWriteReadSeq.get(key) ?? 0;
    if (pos && writeReadSeq > readSeq && pos.customerId !== customerId) {
      return true;
    }
    return false;
  };

  const bumpKey = (state: DbBridgeState, key: string): number => {
    const next = ++state.seq;
    state.keyEpoch.set(key, next);
    const epochLimit = Math.max(cacheMax * 4, 1_024);
    if (state.keyEpoch.size > epochLimit) {
      for (const [existingKey, existingEpoch] of state.keyEpoch) {
        if (
          existingKey !== key &&
          !state.positiveCache.has(existingKey) &&
          !state.negativeCache.has(existingKey) &&
          !state.inFlightLookups.has(existingKey)
        ) {
          // Raise prunedFloor to the pruned epoch so an older detached async writer
          // whose capturedSeq < existingEpoch can never resurrect a stale miss/id.
          if (existingEpoch > state.prunedFloor) {
            state.prunedFloor = existingEpoch;
          }
          state.keyEpoch.delete(existingKey);
          if (state.keyEpoch.size <= epochLimit) break;
        }
      }
    }
    return next;
  };

  // Records a real customer change (in-process replacement or cross-process change check)
  // separately from cache-write ordering (`bumpKey`), so concurrent retries, resubmits,
  // and cache fills for the same owner never invalidate each other's fresh DB reads.
  const bumpChange = (state: DbBridgeState, key: string): number => {
    const next = bumpKey(state, key);
    state.changeEpoch.set(key, next);
    const epochLimit = Math.max(cacheMax * 4, 1_024);
    if (state.changeEpoch.size > epochLimit) {
      for (const [existingKey, existingEpoch] of state.changeEpoch) {
        if (
          existingKey !== key &&
          !state.positiveCache.has(existingKey) &&
          !state.negativeCache.has(existingKey) &&
          !state.inFlightLookups.has(existingKey)
        ) {
          if (existingEpoch > state.changePrunedFloor) {
            state.changePrunedFloor = existingEpoch;
          }
          state.changeEpoch.delete(existingKey);
          if (state.changeEpoch.size <= epochLimit) break;
        }
      }
    }
    return next;
  };

  // Fences cache writes globally without bumping per-key change epochs (for unspecified rejections).
  const bumpWriteAll = (state: DbBridgeState): number => {
    const next = ++state.seq;
    state.globalWriteEpoch = next;
    state.keyEpoch.clear();
    return next;
  };

  // Records a 501-row change-check overflow or check failure separately from per-key
  // customer replacements so pre-overflow lookups always re-read and never cache stale
  // ids, while repeated overflows during every attempt never drop an unchanged customer.
  const bumpOverflowAll = (state: DbBridgeState): number => {
    const next = ++state.seq;
    state.globalWriteEpoch = next;
    state.globalOverflowEpoch = next;
    state.keyEpoch.clear();
    return next;
  };

  const forEachLiveDbState = (fn: (state: DbBridgeState) => void): void => {
    for (const ref of activeDbStates) {
      const state = ref.deref();
      if (!state) {
        activeDbStates.delete(ref);
      } else {
        fn(state);
      }
    }
  };

  const cacheKeyOf = (tenantId: string, ownerId: string, livemode: boolean) =>
    `${tenantId}\0${ownerType}\0${ownerId}\0${livemode ? '1' : '0'}`;

  const getCachedCustomerId = (
    state: DbBridgeState,
    key: string,
    now: number,
  ): string | null | undefined => {
    const pos = state.positiveCache.get(key);
    if (pos) {
      if (pos.expiresAt <= now) {
        state.positiveCache.delete(key);
      } else {
        // Refresh LRU order
        state.positiveCache.delete(key);
        state.positiveCache.set(key, pos);
        return pos.customerId;
      }
    }
    const neg = state.negativeCache.get(key);
    if (neg) {
      if (neg.expiresAt <= now) {
        state.negativeCache.delete(key);
      } else {
        state.negativeCache.delete(key);
        state.negativeCache.set(key, neg);
        return null;
      }
    }
    return undefined;
  };

  const setCachedPositive = (
    state: DbBridgeState,
    key: string,
    customerId: string,
    now: number,
    readSeq: number,
  ): void => {
    // Always record confirmation ordered by readSeq even when caching is disabled, so
    // delayed retries/resubmits still see newer confirmed customer ids in cache-off mode.
    recordConfirmedCustomer(state, key, customerId, readSeq);
    state.negativeCache.delete(key);
    if (cacheMax <= 0 || cacheTtlMs <= 0) return;
    if (readSeq < (state.latestCacheWriteReadSeq.get(key) ?? 0)) return;
    bumpKey(state, key);
    recordCacheWriteReadSeq(state, key, readSeq);
    state.positiveCache.delete(key);
    if (state.positiveCache.size >= cacheMax) {
      const oldest = state.positiveCache.keys().next().value;
      if (oldest !== undefined) state.positiveCache.delete(oldest);
    }
    state.positiveCache.set(key, { customerId, expiresAt: now + cacheTtlMs });
  };

  const setCachedNegative = (
    state: DbBridgeState,
    key: string,
    now: number,
    readSeq: number,
  ): void => {
    if (cacheMax <= 0 || negativeCacheTtlMs <= 0) return;
    if (readSeq < (state.latestCacheWriteReadSeq.get(key) ?? 0)) return;
    bumpKey(state, key);
    recordCacheWriteReadSeq(state, key, readSeq);
    state.positiveCache.delete(key);
    state.negativeCache.delete(key);
    if (state.negativeCache.size >= cacheMax) {
      const oldest = state.negativeCache.keys().next().value;
      if (oldest !== undefined) state.negativeCache.delete(oldest);
    }
    state.negativeCache.set(key, { expiresAt: now + negativeCacheTtlMs });
  };

  // Eviction-only in-process invalidation:
  // Because `onCustomerReplaced` receives no database handle identity, writing a provider
  // customer id directly into bridge caches could contaminate another database handle that
  // happens to cache the same owner/previous id. Evicting matching owner entries (and bumping
  // the per-key epoch) ensures every database handle re-reads its own current customer id on
  // the next call without cross-database leakage, stale replacements, or delayed overwrites.
  const cacheHandle: UsageBridgeCacheHandle = {
    onCustomerReplaced(change) {
      if (change.owner.ownerType !== ownerType) return;
      const key = cacheKeyOf(change.owner.tenantId, change.owner.ownerId, change.livemode);
      forEachLiveDbState((state) => {
        if (change.previousProviderCustomerId !== null) {
          bumpChange(state, key);
          state.seenChangeCustomerIds.delete(key);
          state.confirmedByKey.delete(key);
          state.inFlightLookups.delete(key);
          state.negativeCache.delete(key);
          state.positiveCache.delete(key);
        } else {
          // First-time customer creation or concurrent discovery of an existing unchanged
          // customer: fence stale negative-cache writes and evict cached misses without
          // bumping `changeEpoch`, so concurrent purchases never exhaust lookup retries.
          bumpKey(state, key);
          state.inFlightLookups.delete(key);
          state.negativeCache.delete(key);
        }
      });
    },
    onUsageRejected(customerId) {
      forEachLiveDbState((state) => {
        if (customerId === null) {
          bumpWriteAll(state);
          state.inFlightLookups.clear();
          state.positiveCache.clear();
          state.negativeCache.clear();
          return;
        }
        // Record the exact rejected customer id with a monotonic sequence without raising
        // global write/change epochs: outstanding lookups returning this rejected id are
        // invalidated before caching or dispatch, while unrelated owners are undisturbed.
        recordRejectedCustomer(state, customerId);
        for (const [key, entry] of state.positiveCache) {
          if (entry.customerId === customerId) {
            state.positiveCache.delete(key);
            state.inFlightLookups.delete(key);
          }
        }
      });
    },
  };
  runtime.usageBridgeCaches.add(new WeakRef(cacheHandle));

  const lookupCustomerId = async (
    db: AiUsageBridgeDb,
    tenantId: string,
    ownerId: string,
    livemode: boolean,
  ): Promise<CustomerLookupResult> => {
    const raw = await db.execute(sql`
      select provider_customer_id from payment_billing_customer
      where tenant_id = ${tenantId} and owner_type = ${ownerType}
        and owner_id = ${ownerId} and provider = ${provider.id}
        and livemode = ${livemode}
      limit 1`);
    let rows: Array<{ provider_customer_id?: unknown }>;
    if (Array.isArray(raw)) {
      rows = raw as Array<{ provider_customer_id?: unknown }>;
    } else if (
      raw !== null &&
      typeof raw === 'object' &&
      Array.isArray((raw as { rows?: unknown }).rows)
    ) {
      rows = (raw as { rows: Array<{ provider_customer_id?: unknown }> }).rows;
    } else {
      return { status: 'malformed' };
    }
    if (rows.length === 0) return { status: 'missing' };
    const id = rows[0]?.provider_customer_id;
    if (typeof id === 'string' && id.length > 0) {
      return { status: 'found', customerId: id };
    }
    return { status: 'malformed' };
  };

  // Coalesce concurrent cold lookups for the same (db, key) into a single DB query.
  // Genuine misses are negative-cached (bounded TTL and separate LRU from paid owners);
  // malformed responses and transient DB errors are never cached. If a shared leader
  // rejects or returns a malformed response, joined waiters fall back to their own
  // independent lookup rather than all failing/dropping together. Always preserves the
  // lookup's original epoch when invalidated so callers can re-validate synchronously
  // before dispatch and never meter an obsolete customer id.
  const coalescedLookupCustomerId = async (
    db: AiUsageBridgeDb,
    state: DbBridgeState,
    cacheKey: string,
    tenantId: string,
    ownerId: string,
    livemode: boolean,
  ): Promise<
    | {
        customerId: string;
        readSeq: number;
        changeEpoch: number;
        invalidated: boolean;
        overflowInvalidated: boolean;
        inFlightPromise?: Promise<CoalescedLookupOutcome>;
      }
    | undefined
  > => {
    const retryIndependentLookup = async (): Promise<
      | {
          customerId: string;
          readSeq: number;
          changeEpoch: number;
          invalidated: boolean;
          overflowInvalidated: boolean;
          inFlightPromise?: Promise<CoalescedLookupOutcome>;
        }
      | undefined
    > => {
      const retrySeq = ++state.seq;
      enterPendingLookup(state, cacheKey);
      let retry: CustomerLookupResult;
      try {
        retry = await lookupCustomerId(db, tenantId, ownerId, livemode);
      } finally {
        leavePendingLookup(state, cacheKey);
      }
      const rejectedAfter =
        retry.status === 'found' && isCustomerRejectedAfter(state, retry.customerId, retrySeq);
      const staleAgainstConfirmed =
        retry.status === 'found' &&
        hasNewerDifferentCustomer(state, cacheKey, retry.customerId, retrySeq);
      const overflowInvalidated = state.globalOverflowEpoch > retrySeq;
      const writeInvalidated =
        versionOf(state, cacheKey) > retrySeq ||
        overflowInvalidated ||
        rejectedAfter ||
        staleAgainstConfirmed;
      const superseded = changeVersionOf(state, cacheKey) > retrySeq || staleAgainstConfirmed;
      const changeInvalidated = superseded || rejectedAfter;
      const canWritePositive =
        retry.status === 'found' &&
        !changeInvalidated &&
        !overflowInvalidated &&
        retrySeq >= (state.latestCacheWriteReadSeq.get(cacheKey) ?? 0) &&
        state.globalWriteEpoch <= retrySeq;
      // Record customer evidence synchronously whenever no newer different customer is
      // confirmed (even if an older change check completed mid-read, or the read was
      // webhook-rejected or overflow-invalidated) and evict any older differing cached id.
      if (retry.status === 'found' && !staleAgainstConfirmed) {
        recordConfirmedCustomer(state, cacheKey, retry.customerId, retrySeq);
        evictOlderDifferentCacheEntry(state, cacheKey, retry.customerId, retrySeq);
        if (rejectedAfter) {
          bumpKey(state, cacheKey);
          state.positiveCache.delete(cacheKey);
          state.negativeCache.delete(cacheKey);
        }
      }
      if (retry.status === 'found') {
        if (canWritePositive) {
          setCachedPositive(state, cacheKey, retry.customerId, Date.now(), retrySeq);
        }
      } else if (retry.status === 'missing' && !writeInvalidated) {
        setCachedNegative(state, cacheKey, Date.now(), retrySeq);
      }
      if (retry.status !== 'found') return undefined;
      return {
        customerId: retry.customerId,
        readSeq: retrySeq,
        changeEpoch: changeInvalidated ? retrySeq : changeVersionOf(state, cacheKey),
        invalidated: changeInvalidated,
        overflowInvalidated,
      };
    };

    const existing = state.inFlightLookups.get(cacheKey);
    if (existing) {
      let outcome: CoalescedLookupOutcome;
      try {
        outcome = await existing.promise;
      } catch {
        // Leader failed: retry independently once so one transient failure does not
        // drop every concurrent waiter for this owner.
        return retryIndependentLookup();
      }
      if (outcome.res.status === 'malformed') {
        // Leader received a malformed response: retry independently once so one
        // bad response does not silently drop every joined waiter.
        return retryIndependentLookup();
      }
      if (outcome.res.status !== 'found') return undefined;
      return {
        customerId: outcome.res.customerId,
        readSeq: outcome.readSeq,
        changeEpoch: outcome.changeEpoch,
        invalidated:
          outcome.invalidated ||
          changeVersionOf(state, cacheKey) > outcome.changeEpoch ||
          hasNewerDifferentCustomer(state, cacheKey, outcome.res.customerId, outcome.readSeq) ||
          isCustomerRejectedAfter(state, outcome.res.customerId, outcome.readSeq),
        overflowInvalidated:
          outcome.overflowInvalidated || state.globalOverflowEpoch > outcome.readSeq,
        inFlightPromise: existing.promise,
      };
    }
    const lookupSeq = ++state.seq;
    enterPendingLookup(state, cacheKey);
    const promise = lookupCustomerId(db, tenantId, ownerId, livemode)
      .then((res): CoalescedLookupOutcome => {
        const rejectedAfter =
          res.status === 'found' && isCustomerRejectedAfter(state, res.customerId, lookupSeq);
        const staleAgainstConfirmed =
          res.status === 'found' &&
          hasNewerDifferentCustomer(state, cacheKey, res.customerId, lookupSeq);
        const overflowInvalidated = state.globalOverflowEpoch > lookupSeq;
        const writeInvalidated =
          versionOf(state, cacheKey) > lookupSeq ||
          overflowInvalidated ||
          rejectedAfter ||
          staleAgainstConfirmed;
        const superseded = changeVersionOf(state, cacheKey) > lookupSeq || staleAgainstConfirmed;
        const changeInvalidated = superseded || rejectedAfter;
        const canWritePositive =
          res.status === 'found' &&
          !changeInvalidated &&
          !overflowInvalidated &&
          lookupSeq >= (state.latestCacheWriteReadSeq.get(cacheKey) ?? 0) &&
          state.globalWriteEpoch <= lookupSeq;
        // Record customer evidence synchronously whenever no newer different customer is
        // confirmed (even if an older change check completed mid-read, or the read was
        // webhook-rejected or overflow-invalidated) and evict any older differing cached id.
        if (res.status === 'found' && !staleAgainstConfirmed) {
          recordConfirmedCustomer(state, cacheKey, res.customerId, lookupSeq);
          evictOlderDifferentCacheEntry(state, cacheKey, res.customerId, lookupSeq);
          if (rejectedAfter) {
            bumpKey(state, cacheKey);
            state.positiveCache.delete(cacheKey);
            state.negativeCache.delete(cacheKey);
          }
        }
        if (res.status === 'found') {
          if (canWritePositive) {
            setCachedPositive(state, cacheKey, res.customerId, Date.now(), lookupSeq);
          }
        } else if (res.status === 'missing' && !writeInvalidated) {
          setCachedNegative(state, cacheKey, Date.now(), lookupSeq);
        }
        return {
          res,
          invalidated: changeInvalidated,
          overflowInvalidated,
          readSeq: lookupSeq,
          changeEpoch: changeInvalidated ? lookupSeq : changeVersionOf(state, cacheKey),
        };
      })
      .finally(() => {
        if (state.inFlightLookups.get(cacheKey)?.promise === promise) {
          state.inFlightLookups.delete(cacheKey);
        }
        leavePendingLookup(state, cacheKey);
      });
    state.inFlightLookups.set(cacheKey, { promise });
    const outcome = await promise;
    if (outcome.res.status !== 'found') return undefined;
    return {
      customerId: outcome.res.customerId,
      readSeq: outcome.readSeq,
      changeEpoch: outcome.changeEpoch,
      invalidated:
        outcome.invalidated ||
        changeVersionOf(state, cacheKey) > outcome.changeEpoch ||
        hasNewerDifferentCustomer(state, cacheKey, outcome.res.customerId, outcome.readSeq) ||
        isCustomerRejectedAfter(state, outcome.res.customerId, outcome.readSeq),
      overflowInvalidated:
        outcome.overflowInvalidated || state.globalOverflowEpoch > outcome.readSeq,
      inFlightPromise: promise,
    };
  };

  // Cross-process staleness check: another process may create or replace a
  // provider customer. At most once per `revalidateMs`, read the billing
  // customers changed since the previous check (one query for the whole cache,
  // not one per call) and patch the entries that now differ (including cached
  // negative entries for newly-upgraded owners).
  const runChangeCheck = async (
    db: AiUsageBridgeDb,
    state: DbBridgeState,
    now: number,
  ): Promise<void> => {
    // Never throws: metering must not fail because a cache check did.
    // On overflow (>500 rows) or transient check errors, invalidate both cached entries
    // and any in-flight lookups started before the overflow so pre-overflow snapshots can
    // never dispatch or restore a replaced customer id.
    const dropAll = () => {
      bumpOverflowAll(state);
      state.positiveCache.clear();
      state.negativeCache.clear();
      state.inFlightLookups.clear();
      state.seenChangeCustomerIds.clear();
    };
    try {
      const since = new Date((state.checkedAt ?? now) - CHANGE_CHECK_OVERLAP_MS);
      const seqBefore = ++state.seq;
      state.checkedAt = now;
      const raw = await db.execute(sql`
          select tenant_id, owner_id, livemode, provider_customer_id
          from payment_billing_customer
          where provider = ${provider.id} and owner_type = ${ownerType}
            and updated_at > cast(${since.toISOString()} as timestamptz)
          order by updated_at desc
          limit ${CHANGE_CHECK_LIMIT + 1}`);
      let rawRows: unknown[];
      if (Array.isArray(raw)) {
        rawRows = raw;
      } else if (
        raw !== null &&
        typeof raw === 'object' &&
        Array.isArray((raw as { rows?: unknown }).rows)
      ) {
        rawRows = (raw as { rows: unknown[] }).rows;
      } else {
        dropAll();
        return;
      }
      if (rawRows.length > CHANGE_CHECK_LIMIT) {
        // Before discarding the overflowed batch, preserve any valid per-owner evidence
        // observed in these rows so repeated overflows can never accept a known-stale
        // customer id when the overflow batch itself already reported its replacement.
        bumpOverflowAll(state);
        for (const item of rawRows) {
          if (item === null || typeof item !== 'object') continue;
          const r = item as Record<string, unknown>;
          if (
            typeof r.tenant_id !== 'string' ||
            r.tenant_id.length === 0 ||
            typeof r.owner_id !== 'string' ||
            r.owner_id.length === 0 ||
            typeof r.livemode !== 'boolean' ||
            typeof r.provider_customer_id !== 'string' ||
            r.provider_customer_id.length === 0
          ) {
            continue;
          }
          const key = cacheKeyOf(r.tenant_id, r.owner_id, r.livemode);
          if (isCustomerRejectedAfter(state, r.provider_customer_id, seqBefore)) {
            bumpChange(state, key);
            state.confirmedByKey.delete(key);
            continue;
          }
          if (hasNewerDifferentCustomer(state, key, r.provider_customer_id, seqBefore)) {
            bumpChange(state, key);
            continue;
          }
          // Record overflow confirmation at `seqBefore` (when the snapshot query started)
          // rather than `overflowSeq` so any lookup that started AFTER `seqBefore` is
          // never treated as older than this overflow snapshot.
          const prior = state.confirmedByKey.get(key);
          if (
            changeVersionOf(state, key) <= seqBefore &&
            (!prior || prior.readSeq <= seqBefore || prior.customerId === r.provider_customer_id)
          ) {
            recordConfirmedCustomer(state, key, r.provider_customer_id, seqBefore);
          }
        }
        state.positiveCache.clear();
        state.negativeCache.clear();
        state.inFlightLookups.clear();
        state.seenChangeCustomerIds.clear();
        return;
      }
      // Validate every row before mutating cache state so malformed change-check
      // responses can never poison positive entries.
      const validated: Array<{
        tenantId: string;
        ownerId: string;
        livemode: boolean;
        providerCustomerId: string;
      }> = [];
      for (const item of rawRows) {
        if (item === null || typeof item !== 'object') {
          dropAll();
          return;
        }
        const r = item as Record<string, unknown>;
        if (
          typeof r.tenant_id !== 'string' ||
          r.tenant_id.length === 0 ||
          typeof r.owner_id !== 'string' ||
          r.owner_id.length === 0 ||
          typeof r.livemode !== 'boolean' ||
          typeof r.provider_customer_id !== 'string' ||
          r.provider_customer_id.length === 0
        ) {
          dropAll();
          return;
        }
        validated.push({
          tenantId: r.tenant_id,
          ownerId: r.owner_id,
          livemode: r.livemode,
          providerCustomerId: r.provider_customer_id,
        });
      }
      for (const row of validated) {
        const key = cacheKeyOf(row.tenantId, row.ownerId, row.livemode);
        const pos = state.positiveCache.get(key);
        const neg = state.negativeCache.get(key);
        // If `onUsageRejected(customerId)` arrived while this change check was in flight,
        // the DB had already moved to the now-rejected customer id, so any older cached
        // customer (e.g., A before B -> C) or pending lookup for this owner is obsolete:
        // invalidate this owner's cache and pending reads without confirming or caching B.
        if (isCustomerRejectedAfter(state, row.providerCustomerId, seqBefore)) {
          bumpChange(state, key);
          state.seenChangeCustomerIds.delete(key);
          state.confirmedByKey.delete(key);
          state.inFlightLookups.delete(key);
          state.positiveCache.delete(key);
          state.negativeCache.delete(key);
          continue;
        }
        const hadInterveningWriteForKey = versionOf(state, key) > seqBefore;
        const hadInterveningRealChangeForKey = changeVersionOf(state, key) > seqBefore;
        const prevSeen = state.seenChangeCustomerIds.get(key);
        // Unchanged row re-read from the 60-second overlap window: skip bumping
        // `changeEpoch` when this exact customer id was already observed and nothing
        // in cache contradicts it (even if a non-replacement purchase bumped `keyEpoch`),
        // so short `customerRevalidateMs` intervals + concurrent purchases never exhaust retries.
        if (
          !hadInterveningRealChangeForKey &&
          prevSeen === row.providerCustomerId &&
          (!pos || pos.customerId === row.providerCustomerId) &&
          !neg
        ) {
          continue;
        }
        recordSeenChangeCustomer(state, key, row.providerCustomerId);
        // Bump this owner's change epoch (even when currently uncached) and evict any
        // matching pending lookup so delayed async writers (`resubmit`, retries, misses)
        // started before this replacement can never restore an obsolete id.
        bumpChange(state, key);
        state.inFlightLookups.delete(key);
        if (hadInterveningWriteForKey) {
          // An in-process write/invalidation occurred for THIS owner while the check query
          // was in flight: never overwrite with a potentially older snapshot, and evict any
          // differing entry so the next call re-reads the database cleanly.
          if (pos && pos.customerId !== row.providerCustomerId) {
            state.positiveCache.delete(key);
          }
          if (neg) {
            state.negativeCache.delete(key);
          }
          continue;
        }
        recordConfirmedCustomer(state, key, row.providerCustomerId, seqBefore);
        if (pos && pos.customerId !== row.providerCustomerId) {
          recordCacheWriteReadSeq(state, key, seqBefore);
          state.positiveCache.set(key, {
            customerId: row.providerCustomerId,
            expiresAt: pos.expiresAt,
          });
        } else if (neg) {
          setCachedPositive(state, key, row.providerCustomerId, now, seqBefore);
        }
      }
    } catch (err) {
      // Cannot tell what changed: fall back to fresh lookups.
      dropAll();
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[plumbus:payments] billing customer change check failed: ${msg}`);
    }
  };
  const revalidate = async (
    db: AiUsageBridgeDb,
    state: DbBridgeState,
    now: number,
  ): Promise<void> => {
    if (revalidateMs <= 0) return;
    if (state.checking) return state.checking;
    if (
      state.positiveCache.size === 0 &&
      state.negativeCache.size === 0 &&
      state.inFlightLookups.size === 0 &&
      state.pendingLookups === 0
    ) {
      // Nothing cached or in flight: entries filled from now on are fresh.
      state.checkedAt = now;
      return;
    }
    if (state.checkedAt !== null && now - state.checkedAt < revalidateMs) return;
    state.checking = runChangeCheck(db, state, now).finally(() => {
      state.checking = null;
    });
    return state.checking;
  };

  const measure = (record: AICostRecord): number | null => {
    if (typeof options.value === 'function') return options.value(record);
    if (options.value === 'tokens') return record.usage.totalTokens;
    return record.cost === null ? null : Math.round(record.cost * 1_000_000);
  };

  const target = (record: AICostRecord) => {
    const value = measure(record);
    const tenantId = record.tenantId;
    const ownerId = ownerType === 'tenant' ? tenantId : record.actor;
    const recordUsage = provider.recordUsage;
    if (!value || value <= 0 || !tenantId || !ownerId || !recordUsage) return null;
    return { value, tenantId, ownerId, recordUsage };
  };

  /**
   * The error for usage that could not be metered because the provider lost
   * the customer. It keeps the provider's error as it was in 0.3.2 (code,
   * `reason: 'payments_provider_customer_missing'` and the provider's metadata;
   * the message starts with the provider's message), so existing handlers keep
   * matching, and adds `usageReason: 'payments_usage_customer_missing'`,
   * `aiCostRecordId`, `tenantId`, `meter` and `retried`.
   */
  const notMetered = (
    providerError: unknown,
    record: AICostRecord,
    tenantId: string,
    retried: boolean,
    why: string,
  ) => {
    const base = isPlumbusError(providerError) ? providerError : null;
    return new PlumbusError(
      base?.code ?? ErrorCode.Conflict,
      `${base ? `${base.message} — ` : ''}AI usage ${record.id} was not metered on "${options.meter}": ${why}`,
      {
        ...(base?.metadata ?? {}),
        reason: PROVIDER_CUSTOMER_MISSING,
        usageReason: USAGE_CUSTOMER_MISSING,
        aiCostRecordId: record.id,
        tenantId,
        meter: options.meter,
        retried,
      },
    );
  };

  const staleLookupExhausted = (record: AICostRecord, tenantId: string) =>
    new PlumbusError(
      ErrorCode.Conflict,
      `AI usage ${record.id} was not metered on "${options.meter}": billing customer changed repeatedly during lookup`,
      {
        reason: 'payments_usage_customer_invalidated',
        aiCostRecordId: record.id,
        tenantId,
        meter: options.meter,
      },
    );

  const bridge = async (
    record: AICostRecord,
    _costContext: unknown,
    db: AiUsageBridgeDb,
  ): Promise<void> => {
    const resolved = target(record);
    if (!resolved) return;
    const { value, tenantId, ownerId, recordUsage } = resolved;
    const livemode = await provider.resolveLivemode();
    const cacheKey = cacheKeyOf(tenantId, ownerId, livemode);
    const state = getDbState(db);
    await revalidate(db, state, Date.now());
    let customerId: string | undefined;
    let forceDbRead = false;
    let lastOverflowCustomerId: string | undefined;
    enterPendingLookup(state, cacheKey);
    try {
      for (let attempt = 0; attempt < MAX_INVALIDATION_RESOLVE_ATTEMPTS; attempt++) {
        if (!forceDbRead) {
          const cached = getCachedCustomerId(state, cacheKey, Date.now());
          if (cached === null) return;
          if (cached !== undefined) {
            customerId = cached;
            break;
          }
        }
        const lookedUp = await coalescedLookupCustomerId(
          db,
          state,
          cacheKey,
          tenantId,
          ownerId,
          livemode,
        );
        if (!lookedUp) return;
        const rejectedAfterRead = isCustomerRejectedAfter(
          state,
          lookedUp.customerId,
          lookedUp.readSeq,
        );
        const realInvalidated =
          lookedUp.invalidated ||
          changeVersionOf(state, cacheKey) > lookedUp.changeEpoch ||
          hasNewerDifferentCustomer(state, cacheKey, lookedUp.customerId, lookedUp.readSeq) ||
          rejectedAfterRead;
        const overflowOnly =
          !realInvalidated &&
          (lookedUp.overflowInvalidated || state.globalOverflowEpoch > lookedUp.readSeq);
        // Accept immediately when neither a real change nor an overflow intervened.
        // If repeated 501-row overflows occur on every attempt with no per-key change or
        // rejection and the final re-read confirms the exact same customer id, accept it
        // rather than dropping valid usage for an unchanged owner.
        if (
          !realInvalidated &&
          (!overflowOnly ||
            (attempt === MAX_INVALIDATION_RESOLVE_ATTEMPTS - 1 &&
              lastOverflowCustomerId === lookedUp.customerId))
        ) {
          customerId = lookedUp.customerId;
          break;
        }
        if (!hasNewerDifferentCustomer(state, cacheKey, lookedUp.customerId, lookedUp.readSeq)) {
          // Preserve newer customer evidence before retrying (whether forced by an older
          // change check completing mid-read, overflow, or webhook rejection of this
          // candidate) and evict any older differing cached entry.
          recordConfirmedCustomer(state, cacheKey, lookedUp.customerId, lookedUp.readSeq);
          evictOlderDifferentCacheEntry(state, cacheKey, lookedUp.customerId, lookedUp.readSeq);
          if (rejectedAfterRead) {
            bumpKey(state, cacheKey);
            state.positiveCache.delete(cacheKey);
            state.negativeCache.delete(cacheKey);
          }
        }
        lastOverflowCustomerId = overflowOnly ? lookedUp.customerId : undefined;
        // On an invalidated attempt, read the DB directly on the next iteration rather than
        // trusting a potentially older conflicting cache entry (Opus R12 #2). Only remove
        // `inFlightLookups` if it still points to the invalidated lookup so concurrent
        // invalidated waiters coalesce onto one fresh replacement query instead of N queries.
        forceDbRead = true;
        if (
          lookedUp.inFlightPromise &&
          state.inFlightLookups.get(cacheKey)?.promise === lookedUp.inFlightPromise
        ) {
          state.inFlightLookups.delete(cacheKey);
        }
      }
      if (!customerId) {
        // Cache may have been filled on the final invalidation; re-check synchronously once
        // before failing closed instead of sending a known-stale customer id.
        const finalCached = getCachedCustomerId(state, cacheKey, Date.now());
        if (finalCached === null) return;
        if (finalCached !== undefined) {
          customerId = finalCached;
        } else {
          throw staleLookupExhausted(record, tenantId);
        }
      }
    } finally {
      leavePendingLookup(state, cacheKey);
    }
    const send = (customer: string) =>
      recordUsage({
        customerId: customer,
        eventName,
        value,
        identifier: `${AI_USAGE_IDENTIFIER_PREFIX}${record.id}`,
        timestamp: record.timestamp,
      });
    let lastError: unknown;
    try {
      await send(customerId);
      return;
    } catch (err) {
      if (!isMissingProviderCustomer(err)) throw err;
      lastError = err;
    }
    // The provider no longer has the cached customer: another process may
    // have replaced it. Drop the entry, read the row directly (never trusting a
    // potentially older concurrent cache fill), re-read only on real customer
    // changes (so concurrent retries never invalidate each other), fence any
    // concurrent cold lookup before dispatch, and retry once against the provider.
    bumpKey(state, cacheKey);
    state.positiveCache.delete(cacheKey);
    state.negativeCache.delete(cacheKey);
    state.inFlightLookups.delete(cacheKey);
    let retried = false;
    enterPendingLookup(state, cacheKey);
    try {
      let fresh: string | undefined;
      let freshReadSeq = state.seq;
      let retryExhausted = false;
      let lastRetryOverflowId: string | undefined;
      for (let attempt = 0; attempt < MAX_INVALIDATION_RESOLVE_ATTEMPTS; attempt++) {
        const readSeq = ++state.seq;
        let freshRes: CustomerLookupResult;
        try {
          freshRes = await lookupCustomerId(db, tenantId, ownerId, livemode);
        } catch {
          freshRes = { status: 'malformed' };
        }
        if (freshRes.status !== 'found') {
          fresh = undefined;
          break;
        }
        const rejectedAfterRead = isCustomerRejectedAfter(state, freshRes.customerId, readSeq);
        const realInvalidated =
          changeVersionOf(state, cacheKey) > readSeq ||
          hasNewerDifferentCustomer(state, cacheKey, freshRes.customerId, readSeq) ||
          rejectedAfterRead;
        const overflowOnly = !realInvalidated && state.globalOverflowEpoch > readSeq;
        if (
          !realInvalidated &&
          (!overflowOnly ||
            (attempt === MAX_INVALIDATION_RESOLVE_ATTEMPTS - 1 &&
              lastRetryOverflowId === freshRes.customerId))
        ) {
          fresh = freshRes.customerId;
          freshReadSeq = readSeq;
          break;
        }
        if (!hasNewerDifferentCustomer(state, cacheKey, freshRes.customerId, readSeq)) {
          recordConfirmedCustomer(state, cacheKey, freshRes.customerId, readSeq);
          evictOlderDifferentCacheEntry(state, cacheKey, freshRes.customerId, readSeq);
          if (rejectedAfterRead) {
            bumpKey(state, cacheKey);
            state.positiveCache.delete(cacheKey);
            state.negativeCache.delete(cacheKey);
            state.inFlightLookups.delete(cacheKey);
          }
        }
        lastRetryOverflowId = overflowOnly ? freshRes.customerId : undefined;
        if (attempt === MAX_INVALIDATION_RESOLVE_ATTEMPTS - 1) {
          retryExhausted = true;
        }
      }
      if (retryExhausted) {
        throw staleLookupExhausted(record, tenantId);
      }
      retried = Boolean(fresh && fresh !== customerId);
      if (fresh && fresh !== customerId) {
        // Always record confirmation ordered by `freshReadSeq` and evict stale negative or
        // conflicting older positive cache entries before provider dispatch so delayed cold
        // reads cannot dispatch an obsolete id and concurrent callers are not served a stale id.
        recordConfirmedCustomer(state, cacheKey, fresh, freshReadSeq);
        state.negativeCache.delete(cacheKey);
        const prevWriteReadSeq = state.latestCacheWriteReadSeq.get(cacheKey) ?? 0;
        const canFenceAndCache = freshReadSeq >= prevWriteReadSeq;
        let retryWriteVersion = versionOf(state, cacheKey);
        if (canFenceAndCache) {
          const existingPos = state.positiveCache.get(cacheKey);
          if (existingPos && existingPos.customerId !== fresh) {
            state.positiveCache.delete(cacheKey);
          }
          retryWriteVersion = bumpKey(state, cacheKey);
          recordCacheWriteReadSeq(state, cacheKey, freshReadSeq);
          state.inFlightLookups.delete(cacheKey);
        }
        try {
          await send(fresh);
          if (
            canFenceAndCache &&
            versionOf(state, cacheKey) <= retryWriteVersion &&
            changeVersionOf(state, cacheKey) <= freshReadSeq &&
            state.globalWriteEpoch <= freshReadSeq &&
            !hasNewerDifferentCustomer(state, cacheKey, fresh, freshReadSeq) &&
            !isCustomerRejectedAfter(state, fresh, freshReadSeq)
          ) {
            setCachedPositive(state, cacheKey, fresh, Date.now(), freshReadSeq);
          } else {
            // Even if caching is skipped, never leave a stale negative miss behind after
            // a provider-confirmed paid customer succeeded.
            state.negativeCache.delete(cacheKey);
          }
          return;
        } catch (err) {
          if (!isMissingProviderCustomer(err)) throw err;
          lastError = err;
        }
      }
    } finally {
      leavePendingLookup(state, cacheKey);
    }
    // Core swallows hook errors and logs the message, so it names the record.
    throw notMetered(
      lastError,
      record,
      tenantId,
      retried,
      `the provider has no billing customer for this ${ownerType}`,
    );
  };

  const resubmit: AiUsageBridge['resubmit'] = async (record, db, resubmitOptions = {}) => {
    const resolved = target(record);
    const skipped = { status: 'skipped', customerId: null, identifier: null } as const;
    if (!resolved) return skipped;
    const { value, tenantId, ownerId, recordUsage } = resolved;
    const livemode = await provider.resolveLivemode();
    const cacheKey = cacheKeyOf(tenantId, ownerId, livemode);
    const state = getDbState(db);
    bumpKey(state, cacheKey);
    state.positiveCache.delete(cacheKey);
    state.negativeCache.delete(cacheKey);
    state.inFlightLookups.delete(cacheKey);
    if (state.checkedAt === null) {
      state.checkedAt = Date.now();
    }
    enterPendingLookup(state, cacheKey);
    try {
      let current: string | undefined;
      let currentReadSeq = state.seq;
      let resubmitExhausted = false;
      let lastResubOverflowId: string | undefined;
      for (let attempt = 0; attempt < MAX_INVALIDATION_RESOLVE_ATTEMPTS; attempt++) {
        const readSeq = ++state.seq;
        const currentRes = await lookupCustomerId(db, tenantId, ownerId, livemode);
        if (currentRes.status !== 'found') return skipped;
        const rejectedAfterRead = isCustomerRejectedAfter(state, currentRes.customerId, readSeq);
        const realInvalidated =
          changeVersionOf(state, cacheKey) > readSeq ||
          hasNewerDifferentCustomer(state, cacheKey, currentRes.customerId, readSeq) ||
          rejectedAfterRead;
        const overflowOnly = !realInvalidated && state.globalOverflowEpoch > readSeq;
        if (
          !realInvalidated &&
          (!overflowOnly ||
            (attempt === MAX_INVALIDATION_RESOLVE_ATTEMPTS - 1 &&
              lastResubOverflowId === currentRes.customerId))
        ) {
          current = currentRes.customerId;
          currentReadSeq = readSeq;
          break;
        }
        if (!hasNewerDifferentCustomer(state, cacheKey, currentRes.customerId, readSeq)) {
          recordConfirmedCustomer(state, cacheKey, currentRes.customerId, readSeq);
          evictOlderDifferentCacheEntry(state, cacheKey, currentRes.customerId, readSeq);
          if (rejectedAfterRead) {
            bumpKey(state, cacheKey);
            state.positiveCache.delete(cacheKey);
            state.negativeCache.delete(cacheKey);
            state.inFlightLookups.delete(cacheKey);
          }
        }
        lastResubOverflowId = overflowOnly ? currentRes.customerId : undefined;
        if (attempt === MAX_INVALIDATION_RESOLVE_ATTEMPTS - 1) {
          resubmitExhausted = true;
        }
      }
      if (resubmitExhausted || !current) {
        throw staleLookupExhausted(record, tenantId);
      }
      // Always record confirmation ordered by `currentReadSeq` and fence older conflicting
      // cache/in-flight reads BEFORE validating `rejectedCustomerId` or identifier length,
      // using `bumpKey` (NOT `bumpChange`) so concurrent resubmits against the same customer
      // never invalidate one another.
      recordConfirmedCustomer(state, cacheKey, current, currentReadSeq);
      state.negativeCache.delete(cacheKey);
      const prevWriteReadSeq = state.latestCacheWriteReadSeq.get(cacheKey) ?? 0;
      const canFenceAndCache = currentReadSeq >= prevWriteReadSeq;
      const existingCached = state.positiveCache.get(cacheKey);
      if (canFenceAndCache && existingCached && existingCached.customerId !== current) {
        state.positiveCache.delete(cacheKey);
      }
      const rejected = resubmitOptions.rejectedCustomerId ?? null;
      if (rejected !== null && current === rejected) {
        bumpKey(state, cacheKey);
        state.positiveCache.delete(cacheKey);
        state.inFlightLookups.delete(cacheKey);
        throw notMetered(
          null,
          record,
          tenantId,
          false,
          `the billing customer still names the rejected provider customer ${rejected}; it is replaced on the next checkout or purchase`,
        );
      }
      const identifier = `${AI_USAGE_RESUBMIT_PREFIX}${current}:${record.id}`;
      if (identifier.length > MAX_USAGE_IDENTIFIER_LENGTH) {
        bumpKey(state, cacheKey);
        state.inFlightLookups.delete(cacheKey);
        throw new PlumbusError(
          ErrorCode.Validation,
          `AI usage ${record.id} cannot be resubmitted: its identifier would exceed ${MAX_USAGE_IDENTIFIER_LENGTH} characters`,
          { reason: 'payments_usage_identifier_too_long', aiCostRecordId: record.id },
        );
      }
      let resubmitWriteVersion = versionOf(state, cacheKey);
      if (canFenceAndCache) {
        const existingPos = state.positiveCache.get(cacheKey);
        if (existingPos && existingPos.customerId !== current) {
          state.positiveCache.delete(cacheKey);
        }
        resubmitWriteVersion = bumpKey(state, cacheKey);
        recordCacheWriteReadSeq(state, cacheKey, currentReadSeq);
        state.inFlightLookups.delete(cacheKey);
      }
      try {
        await recordUsage({
          customerId: current,
          eventName,
          value,
          identifier,
          timestamp: record.timestamp,
        });
      } catch (err) {
        if (!isMissingProviderCustomer(err)) throw err;
        throw notMetered(
          err,
          record,
          tenantId,
          true,
          `the provider has no customer ${current} either`,
        );
      }
      if (
        canFenceAndCache &&
        versionOf(state, cacheKey) <= resubmitWriteVersion &&
        changeVersionOf(state, cacheKey) <= currentReadSeq &&
        state.globalWriteEpoch <= currentReadSeq &&
        !hasNewerDifferentCustomer(state, cacheKey, current, currentReadSeq) &&
        !isCustomerRejectedAfter(state, current, currentReadSeq)
      ) {
        setCachedPositive(state, cacheKey, current, Date.now(), currentReadSeq);
      } else {
        state.negativeCache.delete(cacheKey);
      }
      return { status: 'resubmitted', customerId: current, identifier };
    } finally {
      leavePendingLookup(state, cacheKey);
    }
  };

  const result: AiUsageBridge = Object.assign(bridge, { resubmit });
  // The runtime holds the cache handle weakly; the bridge keeps it alive.
  bridgeCacheHandles.set(result, cacheHandle);
  return result;
}

/** Keeps each bridge's cache handle alive exactly as long as the bridge. */
const bridgeCacheHandles = new WeakMap<AiUsageBridge, UsageBridgeCacheHandle>();
