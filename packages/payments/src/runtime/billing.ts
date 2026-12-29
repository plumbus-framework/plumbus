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
  ENTITLEMENT_CACHE_TTL_MS,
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

/** The caller's billing customer, created at the provider on first use. */
export async function ensureBillingCustomer(
  ctx: ExecutionContext,
  runtime: PaymentsRuntime,
  owner: BillingOwner,
  email?: string,
): Promise<PaymentBillingCustomerRow> {
  const existing = await findBillingCustomer(ctx, runtime, owner);
  if (existing) return existing;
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
  // Write through every AI usage bridge cache so a cached miss for this
  // newly-upgraded owner starts metering immediately.
  notifyUsageBridgeCaches(runtime, (cache) =>
    cache.onCustomerReplaced({
      owner,
      livemode: row.livemode,
      previousProviderCustomerId: null,
      providerCustomerId: row.providerCustomerId,
    }),
  );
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
  // Write the new provider customer id through every AI usage bridge cache.
  const change = {
    owner,
    livemode: updated.livemode,
    previousProviderCustomerId: customer.providerCustomerId,
    providerCustomerId: updated.providerCustomerId,
  };
  notifyUsageBridgeCaches(runtime, (cache) => cache.onCustomerReplaced(change));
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
 * Load and memoize all entitlements for the caller (or explicit owner) within `ctx`.
 *
 * Scoped strictly to `(runtime, ctx, ctx.data, provider, livemode, tenantId, owner)`
 * using a single immutable identity snapshot captured before `resolveLivemode()`,
 * so distinct requests, tenants, users, and owners never share entries. `ctx.data`
 * is pinned at the same point: every lookup of one load reads the data source the
 * entry is stored under, even if `ctx.data` is replaced while the load is running.
 *
 * Entries expire after a short TTL (`ENTITLEMENT_CACHE_TTL_MS`, 5 seconds) to bound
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
  const memoize = canMemoizeEntitlements(ctx);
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
    expiresAt: now + ENTITLEMENT_CACHE_TTL_MS,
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
      requireBilling();
      const loaded = await loadEntitlementsForContext(ctx, runtime, owner);
      return loaded.features.has(feature);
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

const nonNegative = z.number().min(0);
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

function rowsOf<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  return ((result as { rows?: T[] } | null)?.rows ?? []) as T[];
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
  const revalidateMs = bridgeOption(
    'customerRevalidateMs',
    options.customerRevalidateMs,
    AI_USAGE_CUSTOMER_REVALIDATE_MS,
  );
  const customerCache = new Map<string, { customerId: string | null; expiresAt: number }>();
  const inFlightLookups = new Map<string, Promise<string | undefined>>();
  // Bumped on every invalidation/write-through so an in-flight lookup that
  // started before a customer creation/replacement cannot write stale data.
  let cacheVersion = 0;
  const cacheKeyOf = (tenantId: string, ownerId: string, livemode: boolean) =>
    `${tenantId}\0${ownerType}\0${ownerId}\0${livemode ? '1' : '0'}`;

  const getCachedCustomerId = (key: string, now: number): string | null | undefined => {
    const entry = customerCache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      customerCache.delete(key);
      return undefined;
    }
    // Refresh LRU order
    customerCache.delete(key);
    customerCache.set(key, entry);
    return entry.customerId;
  };

  const setCachedCustomerId = (key: string, customerId: string | null, now: number): void => {
    if (cacheMax <= 0 || cacheTtlMs <= 0) return;
    customerCache.delete(key);
    if (customerCache.size >= cacheMax) {
      const oldest = customerCache.keys().next().value;
      if (oldest !== undefined) customerCache.delete(oldest);
    }
    customerCache.set(key, { customerId, expiresAt: now + cacheTtlMs });
  };

  // Write-through: a creation or replacement in this process updates the cache
  // at once, so a newly upgraded owner is metered immediately and metering
  // never targets a replaced provider customer. When the provider rejected
  // usage it had accepted, never meter onto that customer from the cache again
  // (unknown customer: drop everything). The runtime holds this handle weakly;
  // the bridge below keeps it alive.
  const cacheHandle: UsageBridgeCacheHandle = {
    onCustomerReplaced(change) {
      if (change.owner.ownerType !== ownerType) return;
      cacheVersion++;
      const key = cacheKeyOf(change.owner.tenantId, change.owner.ownerId, change.livemode);
      if (!customerCache.has(key)) return;
      setCachedCustomerId(key, change.providerCustomerId, Date.now());
    },
    onUsageRejected(customerId) {
      cacheVersion++;
      if (customerId === null) {
        customerCache.clear();
        return;
      }
      for (const [key, entry] of customerCache) {
        if (entry.customerId === customerId) customerCache.delete(key);
      }
    },
  };
  runtime.usageBridgeCaches.add(new WeakRef(cacheHandle));

  const lookupCustomerId = async (
    db: AiUsageBridgeDb,
    tenantId: string,
    ownerId: string,
    livemode: boolean,
  ): Promise<string | undefined> => {
    const rows = rowsOf<{ provider_customer_id: string }>(
      await db.execute(sql`
        select provider_customer_id from payment_billing_customer
        where tenant_id = ${tenantId} and owner_type = ${ownerType}
          and owner_id = ${ownerId} and provider = ${provider.id}
          and livemode = ${livemode}
        limit 1`),
    );
    return rows[0]?.provider_customer_id;
  };

  // Coalesce concurrent cold lookups for the same key into a single DB query.
  // Genuine misses are negative-cached (`null`); transient DB errors are never
  // cached and always clear the in-flight entry in `finally`.
  const coalescedLookupCustomerId = (
    db: AiUsageBridgeDb,
    cacheKey: string,
    tenantId: string,
    ownerId: string,
    livemode: boolean,
  ): Promise<string | undefined> => {
    const existing = inFlightLookups.get(cacheKey);
    if (existing) return existing;
    const lookupVersion = cacheVersion;
    const promise = lookupCustomerId(db, tenantId, ownerId, livemode)
      .then((found) => {
        if (cacheVersion === lookupVersion) {
          setCachedCustomerId(cacheKey, found || null, Date.now());
        }
        return found;
      })
      .finally(() => {
        if (inFlightLookups.get(cacheKey) === promise) {
          inFlightLookups.delete(cacheKey);
        }
      });
    inFlightLookups.set(cacheKey, promise);
    return promise;
  };

  // Cross-process staleness check: another process may create or replace a
  // provider customer. At most once per `revalidateMs`, read the billing
  // customers changed since the previous check (one query for the whole cache,
  // not one per call) and patch the entries that now differ (including cached
  // negative entries for newly-upgraded owners).
  let checkedAt: number | null = null;
  let checking: Promise<void> | null = null;
  const runChangeCheck = async (db: AiUsageBridgeDb, now: number): Promise<void> => {
    // Never throws: metering must not fail because a cache check did.
    try {
      const since = new Date((checkedAt ?? now) - CHANGE_CHECK_OVERLAP_MS);
      checkedAt = now;
      const rows = rowsOf<{
        tenant_id: string;
        owner_id: string;
        livemode: boolean;
        provider_customer_id: string;
      }>(
        await db.execute(sql`
          select tenant_id, owner_id, livemode, provider_customer_id
          from payment_billing_customer
          where provider = ${provider.id} and owner_type = ${ownerType}
            and updated_at > cast(${since.toISOString()} as timestamptz)
          order by updated_at desc
          limit ${CHANGE_CHECK_LIMIT + 1}`),
      );
      if (rows.length > CHANGE_CHECK_LIMIT) {
        cacheVersion++;
        customerCache.clear();
        return;
      }
      for (const row of rows) {
        const key = cacheKeyOf(row.tenant_id, row.owner_id, row.livemode === true);
        const entry = customerCache.get(key);
        if (entry && entry.customerId !== row.provider_customer_id) {
          cacheVersion++;
          customerCache.set(key, {
            customerId: row.provider_customer_id,
            expiresAt: entry.customerId === null ? now + cacheTtlMs : entry.expiresAt,
          });
        }
      }
    } catch (err) {
      // Cannot tell what changed: fall back to fresh lookups.
      cacheVersion++;
      customerCache.clear();
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[plumbus:payments] billing customer change check failed: ${msg}`);
    }
  };
  const revalidate = async (db: AiUsageBridgeDb, now: number): Promise<void> => {
    if (revalidateMs <= 0) return;
    if (checking) return checking;
    if (customerCache.size === 0) {
      // Nothing cached: entries filled from now on are fresh.
      checkedAt = now;
      return;
    }
    if (checkedAt !== null && now - checkedAt < revalidateMs) return;
    checking = runChangeCheck(db, now).finally(() => {
      checking = null;
    });
    return checking;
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
    await revalidate(db, Date.now());
    const now = Date.now();
    const cached = getCachedCustomerId(cacheKey, now);
    if (cached === null) return;
    let customerId = cached;
    if (customerId === undefined) {
      customerId = await coalescedLookupCustomerId(db, cacheKey, tenantId, ownerId, livemode);
      if (!customerId) return;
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
    // have replaced it. Drop the entry, read the row again, and retry once.
    cacheVersion++;
    customerCache.delete(cacheKey);
    const fresh = await lookupCustomerId(db, tenantId, ownerId, livemode).catch(() => undefined);
    const retried = Boolean(fresh && fresh !== customerId);
    if (fresh && fresh !== customerId) {
      try {
        await send(fresh);
        setCachedCustomerId(cacheKey, fresh, Date.now());
        return;
      } catch (err) {
        if (!isMissingProviderCustomer(err)) throw err;
        lastError = err;
      }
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
    cacheVersion++;
    customerCache.delete(cacheKey);
    const current = await lookupCustomerId(db, tenantId, ownerId, livemode);
    if (!current) return skipped;
    const rejected = resubmitOptions.rejectedCustomerId ?? null;
    if (rejected !== null && current === rejected) {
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
      throw new PlumbusError(
        ErrorCode.Validation,
        `AI usage ${record.id} cannot be resubmitted: its identifier would exceed ${MAX_USAGE_IDENTIFIER_LENGTH} characters`,
        { reason: 'payments_usage_identifier_too_long', aiCostRecordId: record.id },
      );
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
    setCachedCustomerId(cacheKey, current, Date.now());
    return { status: 'resubmitted', customerId: current, identifier };
  };

  const result: AiUsageBridge = Object.assign(bridge, { resubmit });
  // The runtime holds the cache handle weakly; the bridge keeps it alive.
  bridgeCacheHandles.set(result, cacheHandle);
  return result;
}

/** Keeps each bridge's cache handle alive exactly as long as the bridge. */
const bridgeCacheHandles = new WeakMap<AiUsageBridge, UsageBridgeCacheHandle>();
