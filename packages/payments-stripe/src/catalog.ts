// ── The platform's billing catalog on Stripe ──
// `billing.plans` and `billing.meters` become Stripe objects found again by
// stable handles, so sync is idempotent and a check can say what is missing:
//  • one Product per plan and per meter, with an id derived from the namespace
//  • one Price per plan price and per meter, by lookup key; a changed amount
//    makes a new price that takes over the lookup key (existing subscribers keep
//    the old one), and the old price is archived
//  • one entitlement Feature per feature key (`plumbus:<namespace>:feature:<key>`),
//    attached to the products of the plans that grant it
//  • one billing Meter per meter, by event name

import { createHash } from 'node:crypto';
import { ErrorCode, PlumbusError } from '@plumbus/core';
import type { CatalogInput, CatalogResult } from '@plumbus/payments';
import Stripe from 'stripe';
import { idOf } from './mapping.js';

/** Stripe filters prices by at most 10 lookup keys per request. */
const LOOKUP_KEYS_PER_REQUEST = 10;

/** Bounded parallelism for Stripe catalog & price lookups (safely below Stripe rate limits). */
export const STRIPE_CATALOG_CONCURRENCY = 10;

/**
 * Run `fn` over `items` with at most `concurrency` invocations in flight.
 * Preserves input order in the returned array, stops launching new items on
 * the first error, and settles all in-flight promises before re-throwing so
 * no unhandled rejections can escape.
 */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let firstError: { value: unknown } | undefined;

  const worker = async (): Promise<void> => {
    while (firstError === undefined) {
      const index = nextIndex++;
      if (index >= items.length) return;
      try {
        results[index] = await fn(items[index] as T, index);
      } catch (err) {
        firstError ??= { value: err };
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, () => worker()));
  if (firstError !== undefined) throw firstError.value;
  return results;
}

export function featureLookupKey(namespace: string, feature: string): string {
  return `plumbus:${namespace}:feature:${feature}`;
}

/** Feature keys of this namespace's lookup keys; other keys are ignored. */
export function featureKeysOf(lookupKeys: readonly string[], namespace?: string): string[] {
  const keys: string[] = [];
  for (const lookupKey of lookupKeys) {
    const parts = lookupKey.split(':');
    if (parts.length < 4 || parts[0] !== 'plumbus' || parts[2] !== 'feature') continue;
    if (namespace !== undefined && parts[1] !== namespace) continue;
    keys.push(parts.slice(3).join(':'));
  }
  return keys;
}

/** Product id for a plan or meter: stable per namespace and key, valid as a Stripe id. */
export function catalogProductId(namespace: string, kind: 'plan' | 'meter', key: string): string {
  const digest = createHash('sha256').update(`${namespace}\u0000${kind}\u0000${key}`).digest('hex');
  return `plumbus_${kind}_${digest.slice(0, 24)}`;
}

export async function findPricesByLookupKey(
  stripe: Stripe,
  lookupKeys: readonly string[],
  options: Stripe.RequestOptions = {},
): Promise<Map<string, Stripe.Price>> {
  const found = new Map<string, Stripe.Price>();
  const unique = [...new Set(lookupKeys)];
  if (unique.length === 0) return found;
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += LOOKUP_KEYS_PER_REQUEST) {
    chunks.push(unique.slice(i, i + LOOKUP_KEYS_PER_REQUEST));
  }
  const pages = await mapWithConcurrency(chunks, STRIPE_CATALOG_CONCURRENCY, (chunk) =>
    stripe.prices.list({ lookup_keys: chunk, limit: LOOKUP_KEYS_PER_REQUEST }, options),
  );
  for (const page of pages) {
    for (const price of page.data) {
      if (price.lookup_key) found.set(price.lookup_key, price);
    }
  }
  return found;
}

function isMissing(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { statusCode?: number }).statusCode === 404 &&
    (err as { code?: string }).code === 'resource_missing'
  );
}

async function retrieveProduct(stripe: Stripe, id: string): Promise<Stripe.Product | null> {
  try {
    return await stripe.products.retrieve(id);
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}

interface ProductWanted {
  id: string;
  name: string;
  description: string | null;
  metadata: Record<string, string>;
}

type FeatureMutation =
  | { kind: 'delete'; productId: string; attachmentId: string }
  | { kind: 'create'; productId: string; featureId: string };

interface PlanPhaseResult {
  exists: boolean;
  changes: string[];
  mutations: FeatureMutation[];
}

interface MeterPhaseResult {
  meterId: string | undefined;
  changes: string[];
}

interface MeterProductPhaseResult {
  exists: boolean;
  changes: string[];
}

function meterAggregationMismatchMessage(
  meter: CatalogInput['meters'][number],
  found: Stripe.Billing.Meter,
): string {
  return `Meter ${meter.key} (event ${meter.eventName}) aggregates by ${found.default_aggregation.formula} at Stripe, not ${meter.aggregation}; Stripe cannot change a meter's aggregation, so use a new eventName`;
}

/**
 * Bring the catalog to `input` (apply) or report what differs (check). The two
 * share one walk so a check lists exactly what a sync would do.
 */
export async function reconcileCatalog(
  stripe: Stripe,
  input: CatalogInput,
  apply: boolean,
): Promise<CatalogResult> {
  const changes: string[] = [];
  const prices: Record<string, string> = {};
  const ns = input.namespace;

  // Phase 1: Entitlement features.
  const featureResults = await mapWithConcurrency(
    input.features,
    STRIPE_CATALOG_CONCURRENCY,
    async (feature) => {
      const localChanges: string[] = [];
      const lookupKey = featureLookupKey(ns, feature.key);
      const [found] = (await stripe.entitlements.features.list({ lookup_key: lookupKey, limit: 1 }))
        .data;
      if (!found) {
        localChanges.push(`create feature ${feature.key}`);
        if (apply) {
          const created = await stripe.entitlements.features.create({
            lookup_key: lookupKey,
            name: feature.name,
            metadata: { plumbus_catalog: ns, plumbus_feature: feature.key },
          });
          return { key: feature.key, id: created.id, changes: localChanges };
        }
        return { key: feature.key, id: undefined, changes: localChanges };
      }
      if (found.name !== feature.name || !found.active) {
        localChanges.push(`update feature ${feature.key}`);
        if (apply) {
          await stripe.entitlements.features.update(found.id, {
            name: feature.name,
            active: true,
          });
        }
      }
      return { key: feature.key, id: found.id, changes: localChanges };
    },
  );

  const featureIds = new Map<string, string>();
  for (const result of featureResults) {
    if (result.id) featureIds.set(result.key, result.id);
    changes.push(...result.changes);
  }

  const ensureProduct = async (
    wanted: ProductWanted,
    label: string,
    localChanges: string[],
  ): Promise<boolean> => {
    const product = await retrieveProduct(stripe, wanted.id);
    if (!product) {
      localChanges.push(`create product ${label}`);
      if (apply) {
        await stripe.products.create({
          id: wanted.id,
          name: wanted.name,
          ...(wanted.description ? { description: wanted.description } : {}),
          metadata: wanted.metadata,
        });
      }
      return apply;
    }
    if (
      product.name !== wanted.name ||
      (product.description ?? null) !== wanted.description ||
      !product.active
    ) {
      localChanges.push(`update product ${label}`);
      if (apply) {
        await stripe.products.update(wanted.id, {
          name: wanted.name,
          description: wanted.description ?? '',
          active: true,
        });
      }
    }
    return true;
  };

  // Phase 2: Plan products & features + meters & meter products.
  const meters = new Map<string, Stripe.Billing.Meter>();
  if (input.meters.length > 0) {
    for (const meter of (await stripe.billing.meters.list({ status: 'active', limit: 100 })).data) {
      meters.set(meter.event_name, meter);
    }
    if (apply) {
      for (const meter of input.meters) {
        const found = meters.get(meter.eventName);
        if (found && found.default_aggregation.formula !== meter.aggregation) {
          throw new PlumbusError(
            ErrorCode.Validation,
            meterAggregationMismatchMessage(meter, found),
            {
              reason: 'stripe_meter_aggregation_mismatch',
              meter: meter.key,
            },
          );
        }
      }
    }
  }

  const planResults = new Array<PlanPhaseResult>(input.plans.length);
  const meterResults = new Array<MeterPhaseResult>(input.meters.length);
  const meterProductResults = new Array<MeterProductPhaseResult>(input.meters.length);

  type Phase2Task =
    | { kind: 'plan'; index: number; plan: CatalogInput['plans'][number] }
    | { kind: 'meter'; index: number; meter: CatalogInput['meters'][number] }
    | { kind: 'meter-product'; index: number; meter: CatalogInput['meters'][number] };

  const phase2Tasks: Phase2Task[] = [
    ...input.plans.map((plan, index) => ({ kind: 'plan' as const, index, plan })),
    ...input.meters.map((meter, index) => ({ kind: 'meter' as const, index, meter })),
    ...input.meters.map((meter, index) => ({ kind: 'meter-product' as const, index, meter })),
  ];

  await mapWithConcurrency(phase2Tasks, STRIPE_CATALOG_CONCURRENCY, async (task) => {
    if (task.kind === 'plan') {
      const { plan, index } = task;
      const localChanges: string[] = [];
      const mutations: FeatureMutation[] = [];
      const productId = catalogProductId(ns, 'plan', plan.key);
      const exists = await ensureProduct(
        {
          id: productId,
          name: plan.name,
          description: plan.description ?? null,
          metadata: { plumbus_catalog: ns, plumbus_plan: plan.key },
        },
        `plan ${plan.key}`,
        localChanges,
      );
      if (!exists) {
        for (const feature of plan.features) {
          localChanges.push(`grant ${feature} with plan ${plan.key}`);
        }
      } else {
        const attached = (await stripe.products.listFeatures(productId, { limit: 100 })).data;
        const wanted = new Set(plan.features);
        for (const attachment of attached) {
          const key = featureKeysOf([attachment.entitlement_feature.lookup_key], ns)[0];
          if (key === undefined || wanted.has(key)) continue;
          localChanges.push(`stop granting ${key} with plan ${plan.key}`);
          if (apply) {
            mutations.push({ kind: 'delete', productId, attachmentId: attachment.id });
          }
        }
        const have = new Set(
          attached.flatMap((a) => featureKeysOf([a.entitlement_feature.lookup_key], ns)),
        );
        for (const key of plan.features) {
          if (have.has(key)) continue;
          localChanges.push(`grant ${key} with plan ${plan.key}`);
          const featureId = featureIds.get(key);
          if (apply && featureId) {
            mutations.push({ kind: 'create', productId, featureId });
          }
        }
      }
      planResults[index] = { exists, changes: localChanges, mutations };
      return;
    }

    if (task.kind === 'meter') {
      const { meter, index } = task;
      const localChanges: string[] = [];
      const found = meters.get(meter.eventName);
      let meterId: string | undefined;
      if (!found) {
        localChanges.push(`create meter ${meter.key} (event ${meter.eventName})`);
        if (apply) {
          const created = await stripe.billing.meters.create({
            display_name: meter.name,
            event_name: meter.eventName,
            default_aggregation: { formula: meter.aggregation },
            customer_mapping: { type: 'by_id', event_payload_key: 'stripe_customer_id' },
            value_settings: { event_payload_key: 'value' },
          });
          meterId = created.id;
        }
      } else {
        meterId = found.id;
        if (found.default_aggregation.formula !== meter.aggregation) {
          localChanges.push(meterAggregationMismatchMessage(meter, found));
        }
        if (found.display_name !== meter.name) {
          localChanges.push(`rename meter ${meter.key}`);
          if (apply) {
            await stripe.billing.meters.update(found.id, { display_name: meter.name });
          }
        }
      }
      meterResults[index] = { meterId, changes: localChanges };
      return;
    }

    const { meter, index } = task;
    const localChanges: string[] = [];
    const exists = await ensureProduct(
      {
        id: catalogProductId(ns, 'meter', meter.key),
        name: meter.name,
        description: null,
        metadata: { plumbus_catalog: ns, plumbus_meter: meter.key },
      },
      `meter ${meter.key}`,
      localChanges,
    );
    meterProductResults[index] = { exists, changes: localChanges };
  });

  const planProducts = new Map<string, boolean>();
  const featureMutations: FeatureMutation[] = [];
  for (let i = 0; i < input.plans.length; i++) {
    const plan = input.plans[i] as CatalogInput['plans'][number];
    const result = planResults[i] as PlanPhaseResult;
    planProducts.set(plan.key, result.exists);
    changes.push(...result.changes);
    featureMutations.push(...result.mutations);
  }

  if (featureMutations.length > 0) {
    await mapWithConcurrency(featureMutations, STRIPE_CATALOG_CONCURRENCY, async (mutation) => {
      if (mutation.kind === 'delete') {
        await stripe.products.deleteFeature(mutation.productId, mutation.attachmentId);
      } else {
        await stripe.products.createFeature(mutation.productId, {
          entitlement_feature: mutation.featureId,
        });
      }
    });
  }

  const meterIds = new Map<string, string>();
  const meterProducts = new Map<string, boolean>();
  for (let i = 0; i < input.meters.length; i++) {
    const meter = input.meters[i] as CatalogInput['meters'][number];
    const meterRes = meterResults[i] as MeterPhaseResult;
    const prodRes = meterProductResults[i] as MeterProductPhaseResult;
    if (meterRes.meterId) meterIds.set(meter.key, meterRes.meterId);
    meterProducts.set(meter.key, prodRes.exists);
    changes.push(...meterRes.changes, ...prodRes.changes);
  }

  // Phase 3: Prices, by lookup key.
  const existing = await findPricesByLookupKey(stripe, [
    ...input.plans.flatMap((plan) => plan.prices.map((price) => price.lookupKey)),
    ...input.meters.map((meter) => meter.lookupKey),
  ]);

  type PriceTask =
    | { kind: 'missing-parent'; label: string }
    | {
        kind: 'ensure';
        lookupKey: string;
        matches: (price: Stripe.Price) => boolean;
        create: Stripe.PriceCreateParams;
        label: string;
      };

  const priceTasks: PriceTask[] = [];
  for (const plan of input.plans) {
    const productId = catalogProductId(ns, 'plan', plan.key);
    const productExists = planProducts.get(plan.key);
    for (const price of plan.prices) {
      const label = `${price.lookupKey} (${price.amount} ${price.currency} every ${price.intervalCount} ${price.interval})`;
      if (!productExists) {
        priceTasks.push({ kind: 'missing-parent', label });
        continue;
      }
      priceTasks.push({
        kind: 'ensure',
        lookupKey: price.lookupKey,
        matches: (found) =>
          found.unit_amount === price.amount &&
          found.currency === price.currency &&
          found.recurring?.interval === price.interval &&
          (found.recurring?.interval_count ?? 1) === price.intervalCount &&
          found.recurring?.usage_type !== 'metered' &&
          idOf(found.product) === productId,
        create: {
          currency: price.currency,
          unit_amount: price.amount,
          recurring: { interval: price.interval, interval_count: price.intervalCount },
          product: productId,
          metadata: { plumbus_catalog: ns, plumbus_plan: plan.key, plumbus_price: price.key },
        },
        label,
      });
    }
  }

  for (const meter of input.meters) {
    const productId = catalogProductId(ns, 'meter', meter.key);
    const meterId = meterIds.get(meter.key);
    const label = `${meter.lookupKey} (${meter.unitAmountDecimal} ${meter.currency} per unit, every ${meter.interval})`;
    if (!meterId || !meterProducts.get(meter.key)) {
      priceTasks.push({ kind: 'missing-parent', label });
      continue;
    }
    priceTasks.push({
      kind: 'ensure',
      lookupKey: meter.lookupKey,
      matches: (found) =>
        found.unit_amount_decimal != null &&
        Stripe.Decimal.from(String(found.unit_amount_decimal)).eq(
          Stripe.Decimal.from(meter.unitAmountDecimal),
        ) &&
        found.currency === meter.currency &&
        found.recurring?.interval === meter.interval &&
        found.recurring?.usage_type === 'metered' &&
        found.recurring?.meter === meterId &&
        idOf(found.product) === productId,
      create: {
        currency: meter.currency,
        unit_amount_decimal: Stripe.Decimal.from(meter.unitAmountDecimal),
        recurring: { interval: meter.interval, usage_type: 'metered', meter: meterId },
        product: productId,
        metadata: { plumbus_catalog: ns, plumbus_meter: meter.key },
      },
      label,
    });
  }

  const priceResults = await mapWithConcurrency(
    priceTasks,
    STRIPE_CATALOG_CONCURRENCY,
    async (task): Promise<{ lookupKey?: string; priceId?: string; change?: string }> => {
      if (task.kind === 'missing-parent') {
        return { change: `create price ${task.label}` };
      }
      const found = existing.get(task.lookupKey);
      if (found?.active && task.matches(found)) {
        return { lookupKey: task.lookupKey, priceId: found.id };
      }
      const change = found ? `replace price ${task.label}` : `create price ${task.label}`;
      if (!apply) {
        return found ? { lookupKey: task.lookupKey, priceId: found.id, change } : { change };
      }
      const created = await stripe.prices.create({
        ...task.create,
        lookup_key: task.lookupKey,
        ...(found ? { transfer_lookup_key: true } : {}),
      });
      // New subscriptions take the new price; existing subscribers keep the old one.
      if (found?.active) await stripe.prices.update(found.id, { active: false });
      return { lookupKey: task.lookupKey, priceId: created.id, change };
    },
  );

  for (const result of priceResults) {
    if (result.change) changes.push(result.change);
    if (result.lookupKey && result.priceId) prices[result.lookupKey] = result.priceId;
  }

  return { prices, changes };
}
