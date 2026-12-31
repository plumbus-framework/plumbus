# Changelog

## Unreleased

- Retry pending charges, transfers and subscription checkouts with the same request ID. If releasing a claim fails, callers receive the original error and can retry after the 15-minute lease expires.
- Upgrade the runtime and provider together. Generate and apply the migration for the new nullable subscription checkout fields before enabling retries.
- Billing operations keep the authenticated tenant when an explicit owner is supplied.

## 0.3.4 — 2026-12-30

### Performance

- **AI usage bridge singleflight coalescing and opt-in caching of owners without a customer (`aiUsageBridge`).** The new `missingCustomerCacheTtlMs` (default `0`, off) remembers owners without a billing customer in a bounded LRU map separate from paid owners (at most `min(customerCacheTtlMs, 30_000)` ms). It saves a query per AI call, but usage right after another process creates the customer is not metered until the next change check. The bridge also scopes all cache, singleflight, and cross-process change-check state per database handle, coalesces concurrent cold lookups per `(db, owner)` with independent retry on leader failure, validates lookup and change-check responses strictly, guards asynchronous cache updates with per-owner epochs (plus a pruned-epoch floor so detached async writers can never resurrect stale entries), and evicts matching owner entries post-commit on in-process customer creation, discovery, or replacement so each database handle reads its own current customer id without cross-database contamination.
- **Opt-in per-context entitlement memoization (`billing.entitlementCacheMs`, default `0`, off) with post-commit invalidation.** When set, `payments.billing.hasFeature()`, `payments.billing.features()`, and `getEntitlements` memoize a billing customer's entitlement set per `(runtime, ctx, ctx.data, provider, livemode, tenantId, owner)` for that long, deduplicating repeated or concurrent checks in the same request into a single paginated load. Single-check vs. multi-check trade-off: a single `hasFeature()` call now loads the customer's entitlement set via paginated `listAllEntitlements` rather than a 1-row lookup (still one query for customers with ≤ 100 features), while subsequent checks in the same context hit memory with zero extra queries. `applyEntitlements` invalidates immediately (for read-after-write inside the same transaction) and registers post-commit and post-rollback invalidation via `deferredPostCommit` / `deferredRollback` so concurrent readers never stay stale after commit or rollback; long-lived contexts and cross-process updates are bounded by it. `ctx.data` is pinned for the whole load, so replacing it mid-read cannot store one data source's features under another. Rollback callbacks need core 0.8.8: on core 0.8.3–0.8.7, checks inside a transaction skip the cache and read the database, so a rolled-back transaction cannot leave stale entitlements. The `>=0.8.3 <0.9.0` peer range is unchanged.
- **Full entitlement pagination across all readers.** Shared `listAllEntitlements` paginates `PaymentEntitlement` in 100-row pages (matching `@plumbus/core`'s repository limit cap) across `applyEntitlements`, `hasFeature()`, `features()`, `getEntitlements`, and `getPlanSubscription`, preventing silent truncation for customers with more than 100 features.
- **Parallel `getPlanSubscription` lookups.** `getPlanSubscription` fetches the current plan subscription and paginated entitlements concurrently via `Promise.allSettled` (draining both sibling reads before rethrowing errors in deterministic subscription-first order, including when the entities are not registered) before reading invoices.
- **Batched entitlement reconciliation with full pagination.** `applyEntitlements` now paginates existing `PaymentEntitlement` reads in 100-row pages (matching `@plumbus/core`'s repository limit cap), batch-inserts added features via `createMany`, and deletes removed rows after creates with bounded concurrency (`8`).
- **Faster, deterministic saved payment-method sync.** `syncClientPaymentMethods` skips unchanged active rows, batch-inserts new methods via `createMany` with non-future `createdAt` timestamps ending at `now` and clamped above existing rows' `createdAt` whenever the clock has advanced (stepping back 1 ms per earlier card in the batch only down to that floor), omits the trailing `findMany` when active rows have distinct millisecond timestamps while falling back to an ordered database read (`createdAt DESC, id DESC`) on millisecond ties so PostgreSQL sub-millisecond timestamps match `listClientPaymentMethods` and `chargeSavedMethod` exactly, and runs creates → updates → removals in strict sequential phases so an insert failure never leaves existing active methods removed.
- **Parallel priority-ordered webhook tenant lookup.** `crossTenantLookups().findTenant()` queries candidate local tables concurrently and resolves results strictly in priority order (`PaymentBillingCustomer` → `PaymentClient` → `PaymentCharge` → `PaymentSubscription`), returning the first match without failing on lower-priority lookup errors.
- **Composite indexes for hot queries.** Added indexes on `PaymentBillingCustomer(provider, ownerType, updatedAt)`, `PaymentCharge(merchantAccountId, createdAt)`, `PaymentCharge(merchantAccountId, status, createdAt)` (replacing the covered prefix `(merchantAccountId, status)`), `PaymentCharge(clientId)`, `PaymentSubscription(merchantAccountId, createdAt)`, `PaymentSubscription(billingCustomerId, createdAt)`, `PaymentDispute(merchantAccountId, createdAt)`, `PaymentDispute(merchantAccountId, status, createdAt)`, `PaymentPayout(merchantAccountId, createdAt)`, `PaymentTransfer(merchantAccountId, createdAt)`, and `PaymentInvoice(subscriptionId, createdAt)` (replacing the covered standalone `PaymentInvoice(subscriptionId)` index).
  - **Migration note:** run `plumbus migrate generate` and apply the migration to create the new indexes and drop the superseded `PaymentCharge(merchantAccountId, status)` and `PaymentInvoice(subscriptionId)` indexes. On large or high-traffic PostgreSQL tables, standard `CREATE INDEX` acquires a `SHARE` lock that blocks concurrent writes while building; create the new indexes with `CREATE INDEX CONCURRENTLY` outside a transaction block before applying the migration if zero-downtime writes are required.

## 0.3.3 — 2026-12-13

No required configuration, setup, or migration. Existing `aiUsageBridge` options and error handling keep working.

### Fixed

- **AI usage bridge follows replaced billing customers.** `replaceBillingCustomer` now writes the new provider customer id through every `aiUsageBridge` cache in the process. When the provider answers a meter event with `payments_provider_customer_missing`, the bridge drops the entry, re-reads the billing customer row, and retries once if the row names a different customer. Otherwise the hook throws the provider's error as before (same `code`, `reason: 'payments_provider_customer_missing'`, provider metadata, message starting with the provider's message) with extra fields: `usageReason: 'payments_usage_customer_missing'`, `aiCostRecordId`, `tenantId`, `meter`, `retried`.
- **Shorter, checked bridge cache.** `customerCacheTtlMs` now defaults to 30 seconds (was 5 minutes). The new `customerRevalidateMs` option (default 5 seconds; `0` turns it off) adds a cross-process check: one query per interval reads billing customers whose `updated_at` changed since the previous check and patches cached ids that differ. A failed or malformed check, or more than 500 changed rows, drops the whole cache; it never fails metering. No migration is needed.
- **Bridge options never throw.** Values 0.3.2 accepted keep their meaning: negative means `0`, a fractional `customerCacheMaxEntries` is rounded down, `Infinity` is kept. `NaN` now uses the default instead of an unbounded, never-expiring cache. Each fixed-up value logs one warning.
- Bridge caches are held weakly by the runtime, so a bridge created per call (not recommended, but it worked in 0.3.2) does not accumulate.

### Added

- **`payments.usage.rejected`** (platform-level, no tenant): the provider rejected usage it had accepted. The event carries `identifier`, `aiCostRecordId`, `providerCustomerId`, `code`, `meter`, and the report window. A new `usage_rejected` provider state change drops the reported customer from bridge caches in the worker's process. `ProviderEventRouting.platformWide` lets a provider mark such an event so ingest records it without a tenant instead of ignoring it.
- **`aiUsageBridge(...).resubmit(record, db, { rejectedCustomerId })`** meters a rejected AI call again onto the owner's current provider customer, with the identifier `plumbus-ai-resubmit:<customer>:<aiCostRecordId>` (deduplicated by the provider). It refuses while the billing customer still names the rejected customer.
- `PaymentProvider.diagnose` and `setupWebhooks` receive `meters: true|false` (whether `billing.meters` is configured), so a provider can offer usage error reports. Providers that ignore it are unaffected. Bridge types (`AiUsageBridge`, `AiUsageBridgeDb`, `AiUsageBridgeOptions`, `AiUsageResubmitResult`) and the default constants are exported.
- The fake provider accepts usage for unknown customers and rejects it later through `meterErrorReport()`, as Stripe does (`rejectedUsage` lists what was rejected).

## 0.3.2 — 2026-12-11

Query throughput and caching improvements. No required database migration and no peer range changes.

### Added

- **Optional additive secondary indexes** on `PaymentClient.userId`, `PaymentSubscription.requestId`, and `PaymentSubscription.providerCheckoutId`. Safe without migrating first; emitted as non-unique indexes on the next `plumbus migrate generate`.

### Fixed

- **Reduced redundant queries** with `limit: 1` lookup in `hasFeature()` and a bounded LRU+TTL billing-customer cache in `aiUsageBridge`.

## 0.3.1 — 2026-11-02

- **Requires `@plumbus/core` 0.8.3 or later** (peer `">=0.8.3 <0.9.0"`, was `0.8.x`): this release imports `@plumbus/core/sdk`, which core 0.8.2 does not have. Upgrade core together with this package.
- Add `@plumbus/payments/entities` for schema/classification imports without payment services; entity definitions use the core SDK.

## 0.3.0 — Stabilization compatibility family

- Upgrade the framework test toolchain to **Vitest 5.0.4** and require Node 22.12+ on the 22.x line, Node 24.x, or Node 26+.

Requires the coordinated core 0.8 family. Follow the [stabilization upgrade guide](../../docs/upgrading-stabilization.md) and the installed `node_modules/@plumbus/core/instructions/stabilization.md`; update installed Plumbus packages together.

- Update Plumbus peers to `@plumbus/core` `0.8.x`. This minor line makes the compatibility change an explicit upgrade.
- Refresh package instructions and compatibility guidance for core 0.8 and agent wiring v21. Runtime APIs in this add-on are unchanged.

## 0.2.2 — 2026-10-08

### Changed

- The README now uses the standard Plumbus package format (badges, Why?, What you get, When to use this vs alternatives, Status, How requests flow, Public API, Key gotchas, Links), keeping all of its earlier content. Runtime behavior and peer dependencies are unchanged from 0.2.1.

## 0.2.1 — 2026-09-27

### Changed

- A purchase or plan checkout whose saved billing customer the provider no longer has (another provider account in the same mode, or a reset test account) no longer fails every time: the provider reports it with `reason: 'payments_provider_customer_missing'` (now part of the provider contract, and what the fake provider does), and the package makes a new provider customer for the same `PaymentBillingCustomer` row and retries once.
- The provider's `diagnose` and `setupWebhooks` receive `sellers` (whether the config has `seller`), so a provider can leave out what only a marketplace needs (with `@plumbus/payments-stripe` 0.2.1: no Connect and one webhook destination for a platform without sellers). The field is optional for providers.
- `billing.plans` is optional: a platform that only sells one-off purchases configures `billing: { customer }` and charges with `payments.billing.purchase` (a platform charge on a payment page, with `metadata` and an idempotent `requestId`). `urls.billingSuccess` and `urls.billingCancel` are required only when plans exist. Previously billing needed at least one subscription plan, so a purchase-only app could not configure the package without inventing a plan the catalog would create at the provider.

## 0.2.0 — 2026-09-27

### Added

- First release, in the core 0.7.x family. Sellers (users or tenants) connect their own payment-provider account and charge their clients; the platform can take a cut.
- `createPayments()` with a Zod-validated config: seller owner, access policies, dashboards (full / express / none) with fees and losses responsibilities, onboarding modes, countries, currencies, platform fee (rule or function), refund fee policy, checkout lifetime, embedded-component permissions, redirect URLs, webhook route settings, `appId`. Provider rules fail at startup; advice is returned as findings.
- Capabilities `startMerchantOnboarding`, `createMerchantSession`, `getMerchantAccount`, `syncMerchantAccount`, `openMerchantDashboard`, `createCharge`, `listCharges`, `getCharge`, `refundCharge`, and system-only `recordProviderEvent`, `processProviderEvent`, `applyProviderState`.
- Tenant-scoped entities for seller accounts, clients, charges, refunds, disputes (amounts as 64-bit `field.bigint()`), and a webhook ledger; `payments.*` domain events.
- `registerPaymentRoutes()`: raw-body webhook route in its own Fastify plugin, signature verification, live/test mode guard, dedupe, and worker processing that re-reads the provider (duplicates and out-of-order deliveries are harmless).
- Race-safe creation: charges and refunds are saved before the provider call, so webhooks that arrive before the call returns update the same row (no duplicates, no lost state); a rejected provider call leaves no row. Provider references that are not local ids never reach uuid lookups.
- Retries and races (covered by `edge-cases.test.ts`): a redelivered event whose processing failed is queued again; state transitions are compare-and-set writes, so concurrent workers emit each event once; rows are stamped when the provider call starts, and `syncMerchantAccount` keeps newer webhook state; reusing a `requestId` for a different request is a `conflict`, and a retry finishes a charge or refund an earlier attempt saved but never sent; a refund's id derives from its `requestId`, so a retry after a lost response repeats the same provider request; a refund still unconfirmed 15 minutes after a crash is looked up at the provider by the next `refundCharge` and kept or removed (new optional provider method `findRefund`).
- Money and identity: a provider session is applied only to its own charge with the same amount and currency, and refunds/disputes must match the charge's payment; refunded amounts follow the provider (a refund failing after success lowers them) and pending refunds are counted once; clients sharing an email stay apart when the app passes `reference`, and concurrent first charges for a client create one; fee percentages are exact for any decimal; requirement order is not a seller change.
- Provider contract: `ProviderCharge.platformFeeAmount` and `amountRefunded` may be `null` (not in this read; the stored value is kept); `resolveEvent` lists a charge before its refunds and disputes.
- Charge types: `chargeType` per dashboard (`direct`, or `destination` — the charge on the platform, paid on to the seller; default for Express and no-dashboard sellers), `destination.onBehalfOf`, and `refunds.reverseTransfer`. Sellers ask for card payments, transfers, or both, as their charge type needs (`transfersEnabled` on the merchant account and in `payments.merchant.updated`). Events from the platform's own account are routed to their tenant by the `plumbus_tenant_id` metadata stamped on every provider object, or by the local row of their customer, payment, or subscription (`unknown_platform_object` when neither).
- Payment pages: line `items`, `customAmount` (the client chooses), page options (`checkout.ui` hosted or embedded, `locale`, `allowPromotionCodes`, `automaticTax`, `billingAddress`, `phone`, `shippingCountries`, `submitType`, `statementDescriptorSuffix`) as config defaults with per-charge `options`; charges record `amountDiscount`, `amountTax`, `amountTotal`, and embedded pages return `checkout: { clientSecret, publishableKey, accountId }`.
- Collections and holds: `collection: 'invoice'` (`invoices.daysUntilDue`), `capture: 'manual'` with `captureCharge` (fee recomputed on the captured amount) and `cancelCharge`; charge statuses `authorized`, `requires_action`, `canceled`.
- Saved cards and the client portal: `saveMethod`, `saveClientPaymentMethod`, `listClientPaymentMethods`, `syncClientPaymentMethods`, `removeClientPaymentMethod`, `chargeSavedMethod` (a bank that wants the client gets a payment page for the same charge), `createClientPortalSession`, `listClients`.
- Payment links (`createPaymentLink`, `listPaymentLinks`, `setPaymentLinkActive`; every payment through a link becomes its own charge), seller subscriptions (`subscriptions.enabled`, `subscriptions.platformFeePercent`; `createSubscription`, `cancelSubscription`, `resumeSubscription`, …), disputes (`listDisputes`, `respondToDispute`, `acceptDispute`, `access.disputes`), payouts (`payouts.schedule`, `sellersMayChangeSchedule`, `instant`; `listPayouts`, `getPayoutSettings`, `updatePayoutSchedule`, `createInstantPayout`), and transfers (`transfers.enabled`, `listTransfers`).
- Platform money: `payments.platform` (`createCharge`, `refundCharge`, `captureCharge`, `cancelCharge`, `transferToSeller`, `reverseTransfer`, `getCharge`) for platform charges and marketplace splits, with `payments.effects.platform` to spread into capability effects.
- Billing your own customers: `billing` (customer tenant, user, or seller; plans with prices, per-seat prices, meters, features, trials; meters; promotion codes, tax, proration) with `access.billing` and `access.entitlements`; capabilities `listPlans`, `subscribeToPlan`, `getPlanSubscription`, `changePlan`, `cancelPlanSubscription`, `resumePlanSubscription`, `openBillingPortal`, `getEntitlements`; helpers `payments.billing.hasFeature`, `features`, `setSeats`, `recordUsage`, `purchase`, and `aiUsageBridge` (an `onAICostRecorded` hook metering AI tokens or cost); `payments.catalog`, `syncCatalog()`, `checkCatalog()` for `plumbus payments catalog sync|check`.
- Entities `PaymentMethod`, `PaymentSubscription`, `PaymentInvoice`, `PaymentLink`, `PaymentTransfer`, `PaymentPayout`, `PaymentBillingCustomer`, `PaymentEntitlement`, and events `payments.charge.authorized/actionRequired/canceled`, `payments.paymentMethod.saved`, `payments.subscription.started/updated/ended`, `payments.invoice.paid/paymentFailed`, `payments.transfer.created/reversed`, `payments.payout.paid/failed`, `payments.entitlements.updated`. Apps register them all with `paymentEntities`, `paymentEvents`, and `payments.capabilities` (one export each).
- `seller` is optional: an app can use `billing` alone. Features a config turns on must be implemented by the provider (startup error naming the missing methods), and features that need a URL fail at startup (or with `payments_url_missing`) without it.
- `@plumbus/payments/testing`: fake provider, `createPaymentsTestContext`, `deliverTestWebhook`, `withAuth`.
- Agent instructions and `docs/payments/` (every option documented, a test enforces it; use cases and billing guides).

Requires `@plumbus/core` 0.7.7+ and a provider package such as `@plumbus/payments-stripe`. Verified end to end on the real runtime by `examples/payments-connect-app` (28 scenarios).
