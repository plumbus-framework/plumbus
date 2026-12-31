// ── Typed repository accessors ──
// ctx.data is keyed by entity name. These accessors give the payments code
// typed rows without depending on the app's generated registry.

import { createHash } from 'node:crypto';
import type { ExecutionContext, QueryOptions } from '@plumbus/core';
import { PaymentEntityName } from '../entities/index.js';
import type {
  PaymentBillingCustomerRow,
  PaymentChargeRow,
  PaymentClientRow,
  PaymentDisputeRow,
  PaymentEntitlementRow,
  PaymentInvoiceRow,
  PaymentLinkRow,
  PaymentMerchantAccountRow,
  PaymentMethodRow,
  PaymentPayoutRow,
  PaymentProviderEventRow,
  PaymentRefundRow,
  PaymentSubscriptionRow,
  PaymentTransferRow,
} from '../types/records.js';

export interface TypedRepo<T> {
  findById(id: string): Promise<T | null>;
  findMany(query?: Partial<T>, options?: QueryOptions): Promise<T[]>;
  create(data: Partial<T>): Promise<T>;
  /** Bulk-create records in a single DB round-trip (framework repositories always provide it). */
  createMany?(records: Partial<T>[]): Promise<T[]>;
  update(id: string, updates: Partial<T>): Promise<T>;
  /** Compare-and-set update (framework repositories always provide it). */
  updateWhere?(
    id: string,
    predicate: Partial<T>,
    updates: Partial<T>,
  ): Promise<{ matched: boolean; row: T | null }>;
  delete(id: string): Promise<void>;
}

/** Max concurrent single-row repository writes when a bulk method is unavailable. */
export const BATCH_CONCURRENCY = 8;

/**
 * Run `fn` across `items` with bounded concurrency. Stops launching new work on
 * the first failure, waits for all already-in-flight operations to settle so no
 * unhandled rejections leak, and re-throws the first error.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let firstError: unknown;
  let hasError = false;

  const workers = Array.from({ length: limit }, async () => {
    while (!hasError) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      try {
        results[index] = await fn(items[index] as T, index);
      } catch (err) {
        if (!hasError) {
          hasError = true;
          firstError = err;
        }
        return;
      }
    }
  });

  await Promise.all(workers);
  if (hasError) throw firstError;
  return results;
}

/**
 * Insert multiple rows using `createMany` when available, falling back to
 * bounded concurrent `create` calls for minimal custom repositories.
 */
export async function createRows<T>(target: TypedRepo<T>, records: Partial<T>[]): Promise<T[]> {
  if (records.length === 0) return [];
  if (records.length === 1) {
    const [first] = records;
    return first ? [await target.create(first)] : [];
  }
  if (typeof target.createMany === 'function') {
    return target.createMany(records);
  }
  return mapWithConcurrency(records, BATCH_CONCURRENCY, (record) => target.create(record));
}

/**
 * Delete multiple rows with bounded concurrency.
 */
export async function deleteRows<T>(target: TypedRepo<T>, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  if (ids.length === 1) {
    const [first] = ids;
    if (first !== undefined) await target.delete(first);
    return;
  }
  await mapWithConcurrency(ids, BATCH_CONCURRENCY, (id) => target.delete(id));
}

function repo<T>(ctx: ExecutionContext, name: string): TypedRepo<T> {
  const found = (ctx.data as Record<string, unknown>)[name];
  if (!found) {
    throw ctx.errors.internal(
      `Entity "${name}" is not registered. Re-export the @plumbus/payments entities from app/entities.`,
      { entity: name },
    );
  }
  return found as TypedRepo<T>;
}

export const merchantAccounts = (ctx: ExecutionContext) =>
  repo<PaymentMerchantAccountRow>(ctx, PaymentEntityName.MerchantAccount);
export const clients = (ctx: ExecutionContext) =>
  repo<PaymentClientRow>(ctx, PaymentEntityName.Client);
export const charges = (ctx: ExecutionContext) =>
  repo<PaymentChargeRow>(ctx, PaymentEntityName.Charge);
export const refunds = (ctx: ExecutionContext) =>
  repo<PaymentRefundRow>(ctx, PaymentEntityName.Refund);
export const disputes = (ctx: ExecutionContext) =>
  repo<PaymentDisputeRow>(ctx, PaymentEntityName.Dispute);
export const paymentMethods = (ctx: ExecutionContext) =>
  repo<PaymentMethodRow>(ctx, PaymentEntityName.Method);
export const subscriptions = (ctx: ExecutionContext) =>
  repo<PaymentSubscriptionRow>(ctx, PaymentEntityName.Subscription);
export const invoices = (ctx: ExecutionContext) =>
  repo<PaymentInvoiceRow>(ctx, PaymentEntityName.Invoice);
export const links = (ctx: ExecutionContext) => repo<PaymentLinkRow>(ctx, PaymentEntityName.Link);
export const transfers = (ctx: ExecutionContext) =>
  repo<PaymentTransferRow>(ctx, PaymentEntityName.Transfer);
export const payouts = (ctx: ExecutionContext) =>
  repo<PaymentPayoutRow>(ctx, PaymentEntityName.Payout);
export const billingCustomers = (ctx: ExecutionContext) =>
  repo<PaymentBillingCustomerRow>(ctx, PaymentEntityName.BillingCustomer);
export const entitlements = (ctx: ExecutionContext) =>
  repo<PaymentEntitlementRow>(ctx, PaymentEntityName.Entitlement);
export const providerEvents = (ctx: ExecutionContext) =>
  repo<PaymentProviderEventRow>(ctx, PaymentEntityName.ProviderEvent);

/** Provider id stored on rows saved before the provider call returns. */
export const PENDING_PROVIDER_ID = 'pending:';

export function isPendingProviderId(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    (value.startsWith(PENDING_PROVIDER_ID) || value.startsWith('rejected:'))
  );
}

/**
 * Write `updates` only while the row still holds `basis` (the values a decision
 * was made from). Returns false when another writer got there first.
 */
export async function writeIfUnchanged<T extends { id: string }>(
  target: TypedRepo<T>,
  id: string,
  basis: Partial<T>,
  updates: Partial<T>,
): Promise<boolean> {
  if (!target.updateWhere) {
    await target.update(id, updates);
    return true;
  }
  return (await target.updateWhere(id, basis, updates)).matched;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Ids are uuid columns; anything else can never match and must not reach SQL. */
export function isUuid(value: string | null | undefined): value is string {
  return typeof value === 'string' && UUID.test(value);
}

/**
 * A uuid derived from `name`: the same name always gives the same id, so a
 * retried request writes the same row and sends the provider the same request.
 */
export function stableUuid(name: string): string {
  const bytes = createHash('sha256').update(name).digest().subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function findOne<T>(target: TypedRepo<T>, query: Partial<T>): Promise<T | null> {
  const rows = await target.findMany(query, { limit: 1 });
  return rows[0] ?? null;
}

/** Page size matching `@plumbus/core`'s 100-row repository `findMany` limit cap. */
export const ENTITLEMENT_PAGE_SIZE = 100;

/**
 * Read every entitlement row for a billing customer in pages matching core's
 * 100-row repository limit cap, ordered by the `(billingCustomerId, feature)` index.
 */
export async function listAllEntitlements(
  repo: TypedRepo<PaymentEntitlementRow>,
  query: { tenantId?: string | undefined; billingCustomerId: string },
): Promise<PaymentEntitlementRow[]> {
  const all: PaymentEntitlementRow[] = [];
  const seenIds = new Set<string>();
  for (let offset = 0; ; ) {
    const page = await repo.findMany(query, {
      orderBy: 'feature',
      orderDir: 'asc',
      limit: ENTITLEMENT_PAGE_SIZE,
      offset,
    });
    let added = 0;
    for (const row of page) {
      if (!seenIds.has(row.id)) {
        seenIds.add(row.id);
        all.push(row);
        added += 1;
      }
    }
    if (page.length < ENTITLEMENT_PAGE_SIZE || added === 0) break;
    offset += page.length;
  }
  return all;
}
