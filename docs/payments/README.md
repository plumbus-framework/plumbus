# Payments

`@plumbus/payments` moves money for your app in two ways, separately or together:

- **Sellers** — the people who use your app **charge their own clients** (tutors charging students, clinics charging patients, shops charging customers), with your app as the platform in between: payment pages, invoices, saved cards, holds, payment links, subscriptions, payouts, disputes, and marketplace splits, with an optional cut for you.
- **Billing** — your app **bills its own customers** for plans: per-seat and usage-based prices (e.g. AI tokens), entitlements that switch features on, and a billing portal.

`@plumbus/payments-stripe` connects it to **Stripe** (Connect for sellers, Billing for your plans) on Stripe's newest APIs.

| Doc | Read when |
|---|---|
| [getting-started.md](./getting-started.md) | Adding payments to an app, step by step |
| [options.md](./options.md) | Choosing every option — who covers losses, dashboards, charge type, fees, payment pages, payouts, plans — and what is not offered |
| [use-cases.md](./use-cases.md) | Which features to combine for your kind of app, with complete configs |
| [billing.md](./billing.md) | Your app's own plans: catalog, seats, usage meters, entitlements, the AI usage bridge |
| [stripe.md](./stripe.md) | Stripe specifics: Accounts v2, API version, keys, what each call does |
| [webhooks.md](./webhooks.md) | How webhooks are received, verified, routed to a tenant, deduplicated, and applied |
| [testing.md](./testing.md) | Fake provider, signed Stripe events, HTTP stub, smoke app, end-to-end app |
| [security.md](./security.md) | Threat model and the rules the packages enforce |

## How it fits Plumbus

| Concern | Where |
|---|---|
| Money movement | Capabilities (`payments.createCharge`, `payments.refundCharge`, `payments.subscribeToPlan`, …) — access policies, audit, idempotency — and server-side helpers for your own capabilities (`payments.platform.*`, `payments.billing.*`) |
| State | Entities (`PaymentMerchantAccount`, `PaymentCharge`, `PaymentSubscription`, …) mirroring the provider, tenant-scoped |
| Reactions | Events (`payments.charge.paid`, `payments.entitlements.updated`, …) handled by your `eventHandler` capabilities |
| Webhooks | `registerPaymentRoutes()` in `app/server.ts` + the worker (`payments.processProviderEvent`) |
| Operations | `plumbus payments doctor`, `plumbus payments webhooks setup`, `plumbus payments catalog sync` / `check` |
| Amounts | `field.bigint()` columns (core 0.7.7+), integers in minor units |

There is no `ctx.payments`: app code calls the payments capabilities (browser via the generated client, server via `ctx.capabilities.invoke`), uses the helpers on the `payments` object, and reads the entities through `ctx.data`.

## Packages

| Package | Contents |
|---|---|
| `@plumbus/payments` | `createPayments`, capabilities, entities, events, helpers, webhook route, provider contract, `/testing` (fake provider, `deliverTestWebhook`) |
| `@plumbus/payments-stripe` | `stripeProvider()`, Stripe rules, webhook verification (snapshot + thin), billing catalog sync, `/testing` (signed events, HTTP stub) |

Agent recipes ship in `node_modules/@plumbus/payments/instructions/` and `node_modules/@plumbus/payments-stripe/instructions/`.

## Test app

[`examples/payments-connect-app`](../../examples/payments-connect-app/) is a tutoring marketplace built on these packages: tutors on the full dashboard (direct charges) and on Express (destination charges), a school platform that sells group classes and splits them between tutors, and school plans with seats, an AI-usage meter, and a feature gate. `node scripts/e2e.mjs` runs it on the real Plumbus runtime (Postgres, migrations, API + worker, outbox) against a local Stripe simulator through 28 scenarios, one or more per feature. `node scripts/dev.mjs --stripe` runs it against Stripe test mode.

## Schema-only imports

`@plumbus/payments/entities` exports the same payment entity definitions as the main
package without importing payment operations. It is useful for worker data/security
registries. See [voice worker footprint](../voice/worker-footprint.md).

## Performance & database indexes

- **Per-context entitlement memoization & full pagination:** `payments.billing.hasFeature()`, `payments.billing.features()`, and `getEntitlements` read the database on every call. Set `billing.entitlementCacheMs` to memoize a billing customer's entitlement set per `(runtime, ctx, ctx.data, provider, livemode, tenantId, owner)` for that long. `applyEntitlements` invalidates immediately (for read-after-write inside the same transaction) and schedules post-commit and post-rollback invalidation via `deferredPostCommit` / `deferredRollback`; long-lived contexts and cross-process webhook workers then see a change after at most that time. All entitlement readers (`applyEntitlements`, `hasFeature`, `features`, `getEntitlements`, and `getPlanSubscription`) paginate `PaymentEntitlement` in 100-row pages (matching `@plumbus/core`'s repository limit cap) so customers with > 100 features are never truncated.
- **Parallel `getPlanSubscription`:** fetches the customer's current plan subscription and paginated entitlements concurrently via `Promise.allSettled` (draining both reads before propagating failures in deterministic subscription-first order) before reading invoices.
- **Entitlement reconciliation:** `applyEntitlements` reads existing rows in 100-row pages (matching `@plumbus/core`'s repository limit cap), batch-inserts new features via `createMany`, and deletes stale rows after creates with bounded concurrency (`8`).
- **Saved payment-method sync:** `syncClientPaymentMethods` skips unchanged active rows, batch-inserts new methods with non-future `createdAt` timestamps ending at `now` and clamped above prior rows' `createdAt` whenever the clock has advanced (stepping back 1 ms per earlier card in the batch only down to that floor), sorts active rows in memory when millisecond timestamps are distinct (avoiding a trailing `findMany`), falls back to an ordered database read (`createdAt DESC, id DESC`) whenever active rows share a millisecond so PostgreSQL sub-millisecond timestamps preserve exact SQL ordering across `syncClientPaymentMethods`, `listClientPaymentMethods`, and `chargeSavedMethod`, and executes creates → updates → removals in sequential phases so an insert failure never leaves existing active methods removed.
- **Webhook tenant lookup:** platform webhook ingestion queries candidate local tables (`PaymentBillingCustomer`, `PaymentClient`, `PaymentCharge`, `PaymentSubscription`) in parallel and resolves results strictly in priority order (a lower-priority lookup failure never overrides a higher-priority tenant match).
- **Composite indexes:** hot read paths are indexed on `PaymentBillingCustomer(provider, ownerType, updatedAt)`, `PaymentCharge(merchantAccountId, createdAt)`, `PaymentCharge(merchantAccountId, status, createdAt)` (replacing the covered prefix `(merchantAccountId, status)`), `PaymentCharge(clientId)`, `PaymentSubscription(merchantAccountId, createdAt)`, `PaymentSubscription(billingCustomerId, createdAt)`, `PaymentDispute(merchantAccountId, createdAt)`, `PaymentDispute(merchantAccountId, status, createdAt)`, `PaymentPayout(merchantAccountId, createdAt)`, `PaymentTransfer(merchantAccountId, createdAt)`, and `PaymentInvoice(subscriptionId, createdAt)` (replacing the covered prefix `(subscriptionId)`).
  - Run `plumbus migrate generate` and apply the migration to create the new indexes and drop the superseded `PaymentCharge(merchantAccountId, status)` and `PaymentInvoice(subscriptionId)` indexes.
  - **Large tables:** standard `CREATE INDEX` statements acquire a `SHARE` lock that blocks concurrent writes while the index builds. On high-traffic or large production tables, consider creating the new indexes with `CREATE INDEX CONCURRENTLY` (outside a transaction block) during a maintenance window before running the generated migration.
