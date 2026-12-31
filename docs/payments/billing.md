# Billing your own customers

**Previous:** [use-cases.md](./use-cases.md) · **Next:** [stripe.md](./stripe.md)

`billing` in `createPayments()` is your app charging **its own** customers — organizations, users, or your sellers — for plans. It is independent of sellers' charges: a seller's clients never see your plans, and an app can have billing without any sellers. Options: [options.md § billing](./options.md#billing).

## The catalog

Plans, prices, features, and meters are declared in config and created at the provider by the CLI:

```bash
plumbus payments catalog sync    # create or update; prints price ids; safe on every deploy
plumbus payments catalog check   # read-only; exit 1 when the provider differs (CI)
```

| Config | At Stripe |
|---|---|
| A plan | A product (id derived from the plan key and `appId`) |
| A plan price | A price with lookup key `plumbus:<appId>:<plan>:<price>` |
| A feature key | An entitlement feature with lookup key `plumbus:<appId>:feature:<key>`, attached to the products of the plans that list it |
| A meter | A billing meter (by `eventName`), a product, and a metered price with lookup key `plumbus:<appId>:meter:<meter>` |

Changing a price's amount, currency, or interval makes a **new** price that takes over the lookup key; the old one is archived. Existing subscribers keep paying the old price until they change plan (`changePlan` moves them to the current one). Renaming a plan key makes a new plan. A meter's aggregation cannot change at Stripe — `catalog sync` checks every configured meter's aggregation upfront before Phase 2 product and meter writes (after Phase 1 entitlement features) and refuses if any differs; use a new `eventName`.

With `@plumbus/payments-stripe`, `catalog sync` and `catalog check` run with bounded parallelism (at most 5 concurrent requests), shared request-rate pacing (at most 20 requests/second across all phases, staying below Stripe's 25 req/s sandbox and per-endpoint limits), and bounded HTTP `429` retries with exponential backoff and jitter (honoring `Retry-After`, and propagating the 429 immediately if `Retry-After` exceeds the 10 s backoff cap rather than retrying early). Feature detach/attach mutations are serialized per product in revoke-before-grant order (preventing `lock_timeout` conflicts while still processing distinct products in parallel). Re-running `reconcileCatalog` after a partial failure is idempotent for features, products, meters, and lookup keys — it reconciles the remaining items without duplicating objects; one pre-existing caveat is a price replacement where archiving the old price fails after the lookup key has already transferred, which leaves the old price active and requires manual archival in Stripe.

`plumbus payments doctor --live` also reports an out-of-date catalog.

## Who pays

| `billing.customer` | Billing customer | Who may change the plan |
|---|---|---|
| `'tenant'` | The tenant (`auth.tenantId`) | `access.billing` (required) |
| `'user'` | Each user (`auth.userId`) | Default: the user, for themselves |
| `'seller'` | Each connected seller (your sellers pay you, e.g. for premium tools) | Default: `access.sellers` |

An explicit billing owner selects an owner type and ID within the authenticated tenant. A `tenantId` supplied on the owner cannot change that tenant.

A billing customer is created at the provider the first time it subscribes or buys (`PaymentBillingCustomer`), with the tenant in its metadata so webhooks find it. One is kept per test and live mode. If the provider no longer has the saved customer (the app moved to another provider account in the same mode, or a test account was reset), the next purchase or plan checkout makes a new one for the same row and tries once more; the provider reports this with `reason: 'payments_provider_customer_missing'`.

## The subscription lifecycle

1. **Pricing page:** `listPlans` → plans with names, descriptions, features, and prices.
2. **Subscribe:** `subscribeToPlan({ plan, price, quantity?, email?, requestId?, ui? })` returns `subscription.checkoutUrl` for a hosted page. For `ui: 'embedded'`, mount the page with `subscription.checkout` and use `urls.billingSuccess` as the return location. See [checkout credentials and retries](./options.md#subscription-checkout-and-retries). The subscription is `incomplete` until the customer pays; `payments.subscription.started` follows. A customer with a live plan must use `changePlan` instead.
3. **Entitlements:** when the plan starts or changes, the provider sends the customer's active features; they are stored in `PaymentEntitlement` and announced with `payments.entitlements.updated` (`added`, `removed`). Gate your capabilities with `payments.billing.hasFeature(ctx, 'ai')` — not with the plan name, so plans can be regrouped without code changes. Browsers read `getEntitlements`.
   - **Freshness and per-context memoization:** `hasFeature()`, `features()`, and `getEntitlements` paginate through all entitlement rows in 100-row pages and memoize the result per `ExecutionContext` (scoped to runtime, `ctx`, `ctx.data`, provider, livemode, tenant, and owner) with a **5-second TTL**. Repeated or concurrent `hasFeature()` checks in the same request share one load. In-process webhook updates (`applyEntitlements`) invalidate immediately for read-after-write inside the same transaction and again on transaction commit or rollback (`deferredPostCommit` / `deferredRollback`). Core reports rollbacks from 0.8.8 on; with core 0.8.3–0.8.7 (or a custom transaction runner without a `rollback` queue), checks made inside a transaction skip the cache and read the database each time, so a rolled-back grant is never remembered. Checks outside a transaction are cached on every supported core version. On long-lived contexts (such as voice sessions reusing one `ctx` across turns) or when webhooks are applied in a separate worker process, a grant or revocation is observed after at most 5 seconds.
4. **Renewals:** `payments.invoice.paid` each period; a failed payment gives `payments.invoice.paymentFailed` and the subscription becomes `past_due` (`payments.subscription.updated`) while the provider retries.
5. **Changes:** `changePlan({ plan, price, quantity? })`, prorated unless `billing.prorate: false`. Seats: `payments.billing.setSeats(ctx, { quantity })` from your own code, e.g. when a member joins.
6. **Self-service:** `openBillingPortal` → the provider's portal (payment method, invoices, cancel).
7. **Cancel:** `cancelPlanSubscription()` at the period end (or `{ atPeriodEnd: false }` now); `resumePlanSubscription` undoes a pending cancel. `payments.subscription.ended` when it ends.

`getPlanSubscription` returns the current subscription, its invoices, and features in one call for a billing settings page.

## Usage meters

A plan can bill usage per unit at the end of each period, on the same invoice:

```ts
meters: { aiTokens: { name: 'AI tokens', eventName: 'ai_tokens', unitAmount: '0.002', currency: 'usd' } },
plans: { pro: { …, meters: ['aiTokens'] } },
```

Record usage from your code:

```ts
await payments.billing.recordUsage(ctx, { meter: 'aiTokens', value: 1200, identifier: `ai-session:${sessionId}` });
```

The provider counts one event per `identifier`, so retries of the same unit of work are safe. Usage for a customer without a billing account (no plan yet) is refused with `payments_no_billing_customer`. Declare `...payments.effects.billing` in the capability's `effects`.

### The AI usage bridge

Plumbus records the tokens and cost of every AI call. `aiUsageBridge` turns that into metered usage without touching your AI code:

```ts
// app/server.ts
import { payments } from './payments/index.js';

export const onAICostRecorded = payments.billing.aiUsageBridge({
  meter: 'aiTokens',
  value: 'tokens',           // or 'costMicros' (cost in millionths of a dollar), or (record) => number
});
```

It meters each call onto the tenant's (or, with `billing.customer: 'user'`, the acting user's) billing customer, with the AI record id as the identifier. Calls without a billing customer are skipped, and a failure never reaches the AI call. It is not for `billing.customer: 'seller'`.

The bridge caches each owner's provider customer id (and, when `missingCustomerCacheTtlMs` is set, owners without a customer) in separate bounded LRU maps scoped per database handle, and coalesces concurrent cold lookups for the same `(db, owner)` into one query. Create it once at startup: each bridge registers its cache with the payments runtime (held weakly, so a bridge created per call is still garbage-collected as in 0.3.2, it just caches nothing useful).

| Option | Default | Effect |
|--------|---------|--------|
| `customerCacheMaxEntries` | 1000 | Most cached paid owners (and separately, most cached owners without a customer; least recently used is dropped, so free-tier traffic cannot evict paying owners). `0` turns the cache off. |
| `customerCacheTtlMs` | 30 seconds | Lifetime of a cached customer id. `0` turns the cache off. |
| `missingCustomerCacheTtlMs` | 0 (off) | Opt-in: how long to remember that an owner has no billing customer (at most `min(customerCacheTtlMs, 30s)`). Saves a query on every AI call of owners without a plan. When another process creates the customer, usage until the next change check (`customerRevalidateMs`) or expiry is **not metered**. |
| `customerRevalidateMs` | 5 seconds | How often, at most, the bridge checks for billing customers created or replaced by another process. `0` turns the check off (TTL only). |

No value throws, so options that worked in 0.3.2 keep working. A negative value (including `-Infinity`) means `0`, as in 0.3.2, and a fractional `customerCacheMaxEntries` is rounded down. `NaN` uses the default (0.3.2 read it as an unbounded, never-expiring cache). `Infinity` is kept as an explicit "no bound" for paid ids (owners without a customer are still looked up again within 30 seconds). Each fixed-up value logs one warning.

How a created or replaced provider customer reaches the cache:

- **Same process.** When Plumbus creates or discovers a billing customer (`ensureBillingCustomer`), it evicts any cached miss and any in-flight lookup for that owner across bridge caches (deferred until commit inside a transaction). When `replaceBillingCustomer` replaces a lost provider customer, it evicts the owner's cached entry (positive, negative, and in-flight) across bridge caches so the next AI call re-reads the current customer id from its own database cleanly — guaranteeing the stale id is never metered again and preventing cross-database contamination when multiple database handles share a runtime.
- **Another process.** At most once per `customerRevalidateMs`, and only while something is cached or a lookup is in flight, the bridge runs one query for the billing customers whose `updated_at` changed since its previous check (with a 60-second overlap for clock skew and slow commits), advances the per-owner invalidation epoch for every returned row, evicts matching pending lookups, and patches cached entries (including cached misses for newly upgraded owners). If an in-process write or invalidation occurred for that same owner while the check query was in flight, the bridge evicts differing positive entries and negative entries instead of overwriting with a potentially older snapshot (unrelated owners' invalidations do not suppress updates). This is one query per interval for the whole cache, not one per AI call. It needs no migration: `updated_at` is a framework column. If the check fails, returns malformed rows, or finds more than 500 changed rows, the bridge drops its whole cache and falls back to lookups. A customer created or replaced in another process can therefore stay unseen for up to `customerRevalidateMs` (and never longer than `min(customerCacheTtlMs, 30s)` for misses or `customerCacheTtlMs` for replacements). Malformed DB responses and transient lookup errors are never negative-cached; if a shared in-flight lookup fails or receives a malformed response, joined waiters retry independently.
- **Synchronous provider error & repeated invalidation.** If the provider answers a meter event with `payments_provider_customer_missing`, the bridge drops the entry, reads the billing customer row again, and retries once, only when the row names a different customer. If metering still fails, the hook throws the provider's error as 0.3.2 did: the same `code`, `reason: 'payments_provider_customer_missing'` and provider metadata, and a message that starts with the provider's message. It adds `usageReason: 'payments_usage_customer_missing'`, `aiCostRecordId`, `tenantId`, `meter`, and `retried`, and the message ends with the AI record id. If the owner's billing customer is repeatedly replaced during lookup or retry (exhausting the bounded 4-attempt re-resolution budget), the hook and `resubmit()` fail closed instead of dispatching a known-stale customer id by throwing a `Conflict` `PlumbusError` with `reason: 'payments_usage_customer_invalidated'`, `aiCostRecordId`, `tenantId`, and `meter`. Core logs that error's message (`[plumbus:ai] onAICostRecorded hook threw: …`), and the AI call is not affected. Alert on that log line, because the call was not billed. The change check above never throws into metering: a failed or malformed check only empties the cache.

### Usage the provider rejects later

Stripe validates meter events after accepting them. `meterEvents.create` succeeds for a customer Stripe no longer has, and the failure arrives later in a `v1.billing.meter.error_report_triggered` event. So no synchronous check can catch every lost call. That event is how you find them:

1. Optional: run `plumbus payments webhooks setup` again. When `billing.meters` is configured, it subscribes to that event. With sellers, the event is added to the existing thin destination `plumbus-payments-accounts`, which keeps its signing secret, so nothing else changes. A platform without sellers has no thin destination, so setup creates `plumbus-payments-meters`; add its signing secret to `STRIPE_WEBHOOK_SECRETS`. Until you do this, usage Stripe rejects later stays unreported, as before; `doctor --live` mentions it as `info` (`stripe_meter_error_reports_off`), never as an error.
2. The report is recorded without a tenant (it covers many customers) and processed by the worker. Plumbus drops the reported provider customer from every bridge cache in the worker's process (all entries when Stripe's sample does not name the customer). It then emits one platform-level `payments.usage.rejected` per reported sample: `meter`, `meterEventName`, `providerMeterId`, `identifier`, `aiCostRecordId` (from `plumbus-ai:<id>` identifiers, otherwise null), `providerCustomerId` (when Stripe's sample names a `cus_…` id), `code` (for example `meter_event_customer_not_found`), `message`, `errorCount`, `windowStart`, and `windowEnd`. Stripe reports a sample of errors, so `errorCount` can be larger than the number of events you receive. For the rest, compare your stored AI cost records with Stripe's meter event summaries for the window.
3. Reconcile. The usage value is not in the report, so resubmission starts from the AI cost record your app stored in `onAICostRecorded`. `bridge.resubmit(record, db, { rejectedCustomerId })` reads the owner's current billing customer and meters the record onto it with the identifier `plumbus-ai-resubmit:<customer>:<aiCostRecordId>`. Stripe deduplicates on that identifier, so a redelivered report or a retried resubmit to the same customer is billed once. Pass the event's `providerCustomerId` as `rejectedCustomerId`. If the billing customer still names that customer (it is replaced on the next checkout or purchase), `resubmit` throws (`reason: 'payments_provider_customer_missing'`, `usageReason: 'payments_usage_customer_missing'`) and sends nothing, so retry later. Records without a tenant, an owner, a positive value, or a billing customer return `{ status: 'skipped' }`. Stripe accepts timestamps up to 35 days old, so reconcile within that window.

```ts
// app/server.ts — keep the bridge, and your own AI cost store, in one place
export const aiUsage = payments.billing.aiUsageBridge({ meter: 'aiTokens', value: 'tokens' });
export const onAICostRecorded = async (
  record: AICostRecord,
  costContext: unknown,
  db: AiUsageBridgeDb, // the database handle core passes
) => {
  await saveAICostRecord(db, record); // your table
  await aiUsage(record, costContext, db);
};

// Server-side reconciliation with the same `db` handle, for each
// payments.usage.rejected your handler queued:
const record = await loadAICostRecord(db, rejection.aiCostRecordId);
if (record) await aiUsage.resubmit(record, db, { rejectedCustomerId: rejection.providerCustomerId });
```

The `payments.usage.rejected` handler runs without a tenant. It cannot read tenant-scoped entities, so queue the rejection (for example in a non-tenant-scoped entity) and resubmit from server-side code that holds the database handle core passes to `onAICostRecorded`.

## One-off purchases

`payments.billing.purchase(ctx, { amount | items, currency, description, email?, metadata?, requestId? })` bills the caller's billing customer once (credits, an add-on, a product bought per order) through a platform charge on a payment page (`urls.checkoutSuccess` / `urls.checkoutCancel`); `payments.charge.paid` (with `billingCustomerId`) tells you when to grant it. Put your own reference in `metadata` (read it back from the `PaymentCharge` row in your `payments.charge.paid` handler) and pass a stable `requestId` so a retried request returns the same charge.

An app that sells only one-off purchases configures billing without plans (payments 0.2.1+):

```ts
billing: { customer: 'user' },          // no plans: nothing to subscribe to, nothing in the catalog
urls: {
  checkoutSuccess: 'https://app.example/orders/{chargeId}/paid',
  checkoutCancel: 'https://app.example/orders/{chargeId}',
},
```

## Tenant safety

Billing customers, subscriptions, invoices, and entitlements are tenant-scoped rows. Webhooks about them come from your platform's own Stripe account, so the route finds their tenant from the metadata stamped on each Stripe object (or the local row of their customer or subscription); an event naming an unknown object is recorded as ignored (`unknown_platform_object`).
