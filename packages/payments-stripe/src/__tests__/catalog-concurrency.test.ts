// Bounded-concurrency guarantees for catalog sync/check and price lookup:
// concurrency cap enforcement, deterministic ordering under jittered/inverted
// latency, partial drift parity, and clean error settlement without unhandled
// rejections.

import { setTimeout as delay } from 'node:timers/promises';
import type { CatalogInput } from '@plumbus/payments';
import Stripe from 'stripe';
import { describe, expect, it } from 'vitest';
import { findPricesByLookupKey, reconcileCatalog, STRIPE_CATALOG_CONCURRENCY } from '../catalog.js';
import { createStripeHttpStub, type RecordedStripeRequest } from '../testing/index.js';
import { list } from './fixtures.js';

type Row = Record<string, unknown> & { id: string };

interface FakeStripeOptions {
  delayMs?: (req: RecordedStripeRequest, callNumber: number) => number;
  failOn?: (
    req: RecordedStripeRequest,
    callNumber: number,
  ) => Error | { status: number; body: unknown } | null;
}

function buildCatalog(
  numFeatures: number,
  numPlans: number,
  pricesPerPlan: number,
  numMeters: number,
): CatalogInput {
  const features = Array.from({ length: numFeatures }, (_, i) => ({
    key: `feat_${i}`,
    name: `Feature ${i}`,
  }));
  const plans = Array.from({ length: numPlans }, (_, i) => ({
    key: `plan_${i}`,
    name: `Plan ${i}`,
    description: `Description ${i}`,
    features: features.slice(0, Math.min(4, numFeatures)).map((f) => f.key),
    prices: Array.from({ length: pricesPerPlan }, (_, j) => ({
      key: `p_${j}`,
      lookupKey: `plumbus:app:plan_${i}:p_${j}`,
      amount: (i + 1) * 1000 + j * 100,
      currency: 'usd',
      interval: (j % 2 === 0 ? 'month' : 'year') as 'month' | 'year',
      intervalCount: 1,
      perSeat: false,
    })),
  }));
  const meters = Array.from({ length: numMeters }, (_, i) => ({
    key: `meter_${i}`,
    lookupKey: `plumbus:app:meter:meter_${i}`,
    name: `Meter ${i}`,
    eventName: `evt_meter_${i}`,
    aggregation: 'sum' as const,
    unitAmountDecimal: '0.005',
    currency: 'usd',
    interval: 'month' as const,
  }));
  return { namespace: 'app', features, plans, meters };
}

function createFakeCatalogStripe(opts: FakeStripeOptions = {}) {
  const stub = createStripeHttpStub();
  const products = new Map<string, Row>();
  const features = new Map<string, Row>();
  const attachments = new Map<string, Row[]>();
  const meters = new Map<string, Row>();
  const prices = new Map<string, Row>();
  let seq = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  let calls = 0;

  const idIn = (path: string, index: number) => path.split('/')[index] as string;
  const keysIn = (query: URLSearchParams) =>
    [...query.entries()].filter(([k]) => k.startsWith('lookup_keys')).map(([, v]) => v);
  const missing = (what: string) => ({
    status: 404,
    body: {
      error: {
        type: 'invalid_request_error',
        code: 'resource_missing',
        message: `No such ${what}`,
      },
    },
  });

  const wrap =
    (handler: (req: RecordedStripeRequest) => unknown) => async (req: RecordedStripeRequest) => {
      calls += 1;
      const callNumber = calls;
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      try {
        const wait = opts.delayMs ? opts.delayMs(req, callNumber) : 0;
        if (wait > 0) await delay(wait);
        if (opts.failOn) {
          const failure = opts.failOn(req, callNumber);
          if (failure instanceof Error) throw failure;
          if (failure) return failure;
        }
        return handler(req);
      } finally {
        inFlight -= 1;
      }
    };

  stub
    .on(
      'GET /v1/entitlements/features',
      wrap((r) =>
        list([...features.values()].filter((f) => f.lookup_key === r.query.get('lookup_key'))),
      ),
    )
    .on(
      'POST /v1/entitlements/features',
      wrap((r) => {
        const feature: Row = {
          id: `feat_${++seq}`,
          object: 'entitlements.feature',
          active: true,
          lookup_key: r.body.lookup_key,
          name: r.body.name,
        };
        features.set(feature.id, feature);
        return feature;
      }),
    )
    .on(
      'POST /v1/entitlements/features/*',
      wrap((r) => {
        const feature = features.get(idIn(r.path, 4)) as Row;
        Object.assign(feature, { name: r.body.name, active: r.body.active === 'true' });
        return feature;
      }),
    )
    .on(
      'GET /v1/products/*/features',
      wrap((r) => list(attachments.get(idIn(r.path, 3)) ?? [])),
    )
    .on(
      'POST /v1/products/*/features',
      wrap((r) => {
        const productId = idIn(r.path, 3);
        const attachment: Row = {
          id: `pf_${++seq}`,
          object: 'product_feature',
          entitlement_feature: features.get(String(r.body.entitlement_feature)),
        };
        attachments.set(productId, [...(attachments.get(productId) ?? []), attachment]);
        return attachment;
      }),
    )
    .on(
      'DELETE /v1/products/*/features/*',
      wrap((r) => {
        const productId = idIn(r.path, 3);
        const attachmentId = idIn(r.path, 5);
        attachments.set(
          productId,
          (attachments.get(productId) ?? []).filter((a) => a.id !== attachmentId),
        );
        return { id: attachmentId, deleted: true };
      }),
    )
    .on(
      'GET /v1/products/*',
      wrap((r) => products.get(idIn(r.path, 3)) ?? missing('product')),
    )
    .on(
      'POST /v1/products',
      wrap((r) => {
        const product: Row = {
          id: String(r.body.id),
          object: 'product',
          name: r.body.name,
          description: r.body.description ?? null,
          active: true,
        };
        products.set(product.id, product);
        return product;
      }),
    )
    .on(
      'POST /v1/products/*',
      wrap((r) => {
        const product = products.get(idIn(r.path, 3)) as Row;
        Object.assign(product, {
          name: r.body.name,
          description: r.body.description || null,
          active: true,
        });
        return product;
      }),
    )
    .on(
      'GET /v1/billing/meters',
      wrap(() => list([...meters.values()])),
    )
    .on(
      'POST /v1/billing/meters',
      wrap((r) => {
        const meter: Row = {
          id: `mtr_${++seq}`,
          object: 'billing.meter',
          display_name: r.body.display_name,
          event_name: r.body.event_name,
          default_aggregation: { formula: r.body['default_aggregation[formula]'] },
          status: 'active',
        };
        meters.set(meter.id, meter);
        return meter;
      }),
    )
    .on(
      'POST /v1/billing/meters/*',
      wrap((r) => {
        const meter = meters.get(idIn(r.path, 4)) as Row;
        meter.display_name = r.body.display_name;
        return meter;
      }),
    )
    .on(
      'GET /v1/prices',
      wrap((r) => {
        const wanted = keysIn(r.query);
        return list([...prices.values()].filter((p) => wanted.includes(String(p.lookup_key))));
      }),
    )
    .on(
      'POST /v1/prices',
      wrap((r) => {
        const key = r.body.lookup_key;
        if (r.body.transfer_lookup_key === 'true') {
          for (const p of prices.values()) if (p.lookup_key === key) p.lookup_key = null;
        }
        const price: Row = {
          id: `price_${++seq}`,
          object: 'price',
          active: true,
          currency: r.body.currency,
          lookup_key: key,
          unit_amount: r.body.unit_amount ? Number(r.body.unit_amount) : null,
          unit_amount_decimal: r.body.unit_amount_decimal ?? r.body.unit_amount,
          product: r.body.product,
          recurring: {
            interval: r.body['recurring[interval]'],
            interval_count: Number(r.body['recurring[interval_count]'] ?? 1),
            usage_type: r.body['recurring[usage_type]'] ?? 'licensed',
            meter: r.body['recurring[meter]'] ?? null,
          },
        };
        prices.set(price.id, price);
        return price;
      }),
    )
    .on(
      'POST /v1/prices/*',
      wrap((r) => {
        const price = prices.get(idIn(r.path, 3)) as Row;
        price.active = r.body.active === 'true';
        return price;
      }),
    );

  const stripe = new Stripe('sk_test_concurrency', {
    apiVersion: Stripe.API_VERSION,
    maxNetworkRetries: 0,
    httpClient: stub.httpClient,
  });

  return {
    stripe,
    stub,
    state: { products, features, attachments, meters, prices },
    resetMetrics() {
      maxInFlight = 0;
      calls = 0;
      stub.requests.length = 0;
    },
    metrics: () => ({ inFlight, maxInFlight, calls, requests: stub.requests.length }),
  };
}

describe('findPricesByLookupKey bounded concurrency', () => {
  it('returns an empty map with zero requests for empty input', async () => {
    const env = createFakeCatalogStripe();
    const result = await findPricesByLookupKey(env.stripe, []);
    expect(result.size).toBe(0);
    expect(env.metrics().requests).toBe(0);
  });

  it('caps in-flight chunks at STRIPE_CATALOG_CONCURRENCY and merges in deterministic order', async () => {
    // 140 unique keys => 14 chunks of 10 (> STRIPE_CATALOG_CONCURRENCY = 10).
    // Earlier chunks intentionally finish slower than later chunks.
    const env = createFakeCatalogStripe({
      delayMs: (_req, callNumber) => Math.max(1, 20 - callNumber),
    });
    const keys = Array.from({ length: 140 }, (_, i) => `plumbus:app:plan:p_${i}`);
    for (let i = 0; i < keys.length; i++) {
      env.state.prices.set(`price_${i}`, {
        id: `price_${i}`,
        object: 'price',
        active: true,
        lookup_key: keys[i],
      });
    }

    // Pass duplicate keys as well to confirm deduplication.
    const found = await findPricesByLookupKey(env.stripe, [...keys, ...keys.slice(0, 15)]);
    expect(env.metrics().requests).toBe(14);
    expect(env.metrics().maxInFlight).toBe(STRIPE_CATALOG_CONCURRENCY);
    expect([...found.keys()]).toEqual(keys);
  });

  it('stops launching chunks and settles in-flight calls cleanly on failure', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const env = createFakeCatalogStripe({
        delayMs: (_req, n) => (n === 3 ? 2 : 10),
        failOn: (_req, n) =>
          n === 3 ? { status: 500, body: { error: { type: 'api_error', message: 'Boom' } } } : null,
      });
      const keys = Array.from({ length: 250 }, (_, i) => `k_${i}`); // 25 chunks

      await expect(findPricesByLookupKey(env.stripe, keys)).rejects.toThrow('Boom');
      await delay(25);
      expect(env.metrics().inFlight).toBe(0);
      expect(env.metrics().maxInFlight).toBeLessThanOrEqual(STRIPE_CATALOG_CONCURRENCY);
      expect(env.metrics().requests).toBeLessThan(25);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('reconcileCatalog bounded concurrency', () => {
  it('enforces STRIPE_CATALOG_CONCURRENCY cap on large catalogs during sync and check', async () => {
    const catalog = buildCatalog(30, 25, 3, 15);
    const env = createFakeCatalogStripe({ delayMs: () => 2 });

    const synced = await reconcileCatalog(env.stripe, catalog, true);
    expect(env.metrics().maxInFlight).toBe(STRIPE_CATALOG_CONCURRENCY);
    expect(Object.keys(synced.prices)).toHaveLength(25 * 3 + 15);
    expect(synced.changes.length).toBeGreaterThan(0);

    env.resetMetrics();
    const checked = await reconcileCatalog(env.stripe, catalog, false);
    expect(env.metrics().maxInFlight).toBe(STRIPE_CATALOG_CONCURRENCY);
    expect(checked.changes).toEqual([]);
    expect(checked.prices).toEqual(synced.prices);
  });

  it('produces identical deterministic changes[] under inverted/jittered latencies and partial drift', async () => {
    const base = buildCatalog(18, 14, 3, 12);
    const drifted: CatalogInput = {
      namespace: base.namespace,
      features: [
        ...base.features.map((f, i) => (i % 3 === 0 ? { ...f, name: `${f.name} v2` } : f)),
        { key: 'feat_extra', name: 'Extra Feature' },
      ],
      plans: [
        ...base.plans.map((p, i) => ({
          ...p,
          name: i % 2 === 0 ? `${p.name} Pro` : p.name,
          features: i % 2 === 0 ? [...p.features.slice(1), 'feat_extra'] : p.features,
          prices: p.prices.map((pr, j) =>
            j === 0 && i % 2 === 0 ? { ...pr, amount: pr.amount + 250 } : pr,
          ),
        })),
        {
          key: 'plan_new',
          name: 'New Plan',
          description: 'Added later',
          features: ['feat_0', 'feat_extra'],
          prices: [
            {
              key: 'p_0',
              lookupKey: 'plumbus:app:plan_new:p_0',
              amount: 2900,
              currency: 'usd',
              interval: 'month',
              intervalCount: 1,
              perSeat: false,
            },
          ],
        },
      ],
      meters: [
        ...base.meters.map((m, i) => ({
          ...m,
          name: i % 2 === 0 ? `${m.name} Renamed` : m.name,
          unitAmountDecimal: i % 3 === 0 ? '0.009' : m.unitAmountDecimal,
        })),
        {
          key: 'meter_new',
          lookupKey: 'plumbus:app:meter:meter_new',
          name: 'New Meter',
          eventName: 'evt_meter_new',
          aggregation: 'sum',
          unitAmountDecimal: '0.01',
          currency: 'usd',
          interval: 'month',
        },
      ],
    };

    // Baseline deterministic run with zero delay.
    const refEnv = createFakeCatalogStripe();
    const refColdCheck = await reconcileCatalog(refEnv.stripe, base, false);
    const refColdSync = await reconcileCatalog(refEnv.stripe, base, true);
    const refDriftCheck = await reconcileCatalog(refEnv.stripe, drifted, false);
    const refDriftSync = await reconcileCatalog(refEnv.stripe, drifted, true);

    expect(refColdCheck.changes).toEqual(refColdSync.changes);
    expect(refDriftCheck.changes).toEqual(refDriftSync.changes);

    // Inverted/varying delay run so concurrent requests resolve out of order.
    const jitterEnv = createFakeCatalogStripe({
      delayMs: (_req, n) => ((17 - (n % 17)) % 9) + 1,
    });
    const jitterColdCheck = await reconcileCatalog(jitterEnv.stripe, base, false);
    const jitterColdSync = await reconcileCatalog(jitterEnv.stripe, base, true);
    const jitterDriftCheck = await reconcileCatalog(jitterEnv.stripe, drifted, false);
    const jitterDriftSync = await reconcileCatalog(jitterEnv.stripe, drifted, true);

    expect(jitterEnv.metrics().maxInFlight).toBeLessThanOrEqual(STRIPE_CATALOG_CONCURRENCY);
    expect(jitterColdCheck.changes).toEqual(refColdCheck.changes);
    expect(jitterColdSync.changes).toEqual(refColdSync.changes);
    expect(Object.keys(jitterColdSync.prices)).toEqual(Object.keys(refColdSync.prices));
    expect(jitterDriftCheck.changes).toEqual(refDriftCheck.changes);
    expect(jitterDriftSync.changes).toEqual(refDriftSync.changes);
    expect(Object.keys(jitterDriftSync.prices)).toEqual(Object.keys(refDriftSync.prices));
  });

  it('rejects cleanly with zero unhandled rejections when Stripe fails mid-sync in any phase', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const catalog = buildCatalog(20, 15, 3, 10);
      const scenarios: Array<{
        name: string;
        failOn: NonNullable<FakeStripeOptions['failOn']>;
      }> = [
        {
          name: 'Phase 1 Stripe 500',
          failOn: (req, n) =>
            req.method === 'POST' && req.path === '/v1/entitlements/features' && n >= 12
              ? { status: 500, body: { error: { type: 'api_error', message: 'Internal error' } } }
              : null,
        },
        {
          name: 'Phase 2 network drop',
          failOn: (req) =>
            req.method === 'POST' && req.path === '/v1/products'
              ? new Error('ECONNRESET: socket hang up')
              : null,
        },
        {
          name: 'Phase 3 Stripe 429',
          failOn: (req) =>
            req.method === 'POST' && req.path === '/v1/prices'
              ? {
                  status: 429,
                  body: { error: { type: 'rate_limit_error', message: 'Rate limited' } },
                }
              : null,
        },
      ];

      for (const scenario of scenarios) {
        const env = createFakeCatalogStripe({
          delayMs: (_req, n) => (n % 5) + 1,
          failOn: scenario.failOn,
        });
        await expect(reconcileCatalog(env.stripe, catalog, true)).rejects.toThrow();
        await delay(20);
        expect(env.metrics().inFlight, scenario.name).toBe(0);
        expect(env.metrics().maxInFlight, scenario.name).toBeLessThanOrEqual(
          STRIPE_CATALOG_CONCURRENCY,
        );
      }

      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('fails fast on meter aggregation mismatch before Phase 2 writes', async () => {
    const catalog = buildCatalog(4, 3, 1, 2);
    const env = createFakeCatalogStripe();
    await reconcileCatalog(env.stripe, catalog, true);

    const firstMeter = [...env.state.meters.values()][0] as Row;
    firstMeter.default_aggregation = { formula: 'count' };

    env.resetMetrics();
    await expect(reconcileCatalog(env.stripe, catalog, true)).rejects.toThrow(
      'cannot change a meter',
    );
    // No product or meter writes should have occurred after mismatch detection.
    const writes = env.stub.requests.filter((r) => r.method === 'POST' || r.method === 'DELETE');
    expect(writes).toEqual([]);
  });
});
