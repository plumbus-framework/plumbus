// Bounded-concurrency, per-product serialization, request-rate pacing, and 429
// retry guarantees for catalog sync/check and price lookup.

import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import type { CatalogInput } from '@plumbus/payments';
import Stripe from 'stripe';
import { describe, expect, it } from 'vitest';
import {
  catalogProductId,
  createRequestPacer,
  findPricesByLookupKey,
  reconcileCatalog,
  STRIPE_CATALOG_CONCURRENCY,
  STRIPE_CATALOG_MAX_RATE_LIMIT_RETRIES,
  STRIPE_CATALOG_MAX_REQUESTS_PER_SECOND,
  withStripeRateLimitRetry,
} from '../catalog.js';
import { createStripeHttpStub, type RecordedStripeRequest } from '../testing/index.js';
import { list } from './fixtures.js';

/** Fast options for concurrency/determinism stress tests that run hundreds of mock requests. */
const FAST_UNPACED = {
  maxRequestsPerSecond: Number.POSITIVE_INFINITY,
  retryBaseDelayMs: 5,
} as const;

type Row = Record<string, unknown> & { id: string };

interface FakeStripeOptions {
  delayMs?: (req: RecordedStripeRequest, callNumber: number) => number;
  failOn?: (
    req: RecordedStripeRequest,
    callNumber: number,
  ) => Error | { status: number; body: unknown; headers?: Record<string, string> } | null;
  onStart?: (req: RecordedStripeRequest, callNumber: number, startedAt: number) => void;
  onEnd?: (req: RecordedStripeRequest, callNumber: number, endedAt: number) => void;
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
  const startTimestamps: number[] = [];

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
      const startedAt = performance.now();
      startTimestamps.push(startedAt);
      opts.onStart?.(req, callNumber, startedAt);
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
        opts.onEnd?.(req, callNumber, performance.now());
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
      startTimestamps.length = 0;
      stub.requests.length = 0;
    },
    metrics: () => ({
      inFlight,
      maxInFlight,
      calls,
      requests: stub.requests.length,
      startTimestamps: [...startTimestamps],
    }),
  };
}

describe('findPricesByLookupKey bounded concurrency', () => {
  it('uses safe default concurrency and pacing constants', () => {
    expect(STRIPE_CATALOG_CONCURRENCY).toBe(5);
    expect(STRIPE_CATALOG_MAX_REQUESTS_PER_SECOND).toBe(20);
    expect(STRIPE_CATALOG_MAX_RATE_LIMIT_RETRIES).toBe(3);
  });

  it('returns an empty map with zero requests for empty input', async () => {
    const env = createFakeCatalogStripe();
    const result = await findPricesByLookupKey(env.stripe, [], {}, FAST_UNPACED);
    expect(result.size).toBe(0);
    expect(env.metrics().requests).toBe(0);
  });

  it('caps in-flight chunks at STRIPE_CATALOG_CONCURRENCY and merges in deterministic order', async () => {
    // 140 unique keys => 14 chunks of 10 (> STRIPE_CATALOG_CONCURRENCY = 5).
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
    const found = await findPricesByLookupKey(
      env.stripe,
      [...keys, ...keys.slice(0, 15)],
      {},
      FAST_UNPACED,
    );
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

      await expect(findPricesByLookupKey(env.stripe, keys, {}, FAST_UNPACED)).rejects.toThrow(
        'Boom',
      );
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

    const synced = await reconcileCatalog(env.stripe, catalog, true, FAST_UNPACED);
    expect(env.metrics().maxInFlight).toBe(STRIPE_CATALOG_CONCURRENCY);
    expect(Object.keys(synced.prices)).toHaveLength(25 * 3 + 15);
    expect(synced.changes.length).toBeGreaterThan(0);

    env.resetMetrics();
    const checked = await reconcileCatalog(env.stripe, catalog, false, FAST_UNPACED);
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
    const refColdCheck = await reconcileCatalog(refEnv.stripe, base, false, FAST_UNPACED);
    const refColdSync = await reconcileCatalog(refEnv.stripe, base, true, FAST_UNPACED);
    const refDriftCheck = await reconcileCatalog(refEnv.stripe, drifted, false, FAST_UNPACED);
    const refDriftSync = await reconcileCatalog(refEnv.stripe, drifted, true, FAST_UNPACED);

    expect(refColdCheck.changes).toEqual(refColdSync.changes);
    expect(refDriftCheck.changes).toEqual(refDriftSync.changes);

    // Inverted/varying delay run so concurrent requests resolve out of order.
    const jitterEnv = createFakeCatalogStripe({
      delayMs: (_req, n) => ((17 - (n % 17)) % 9) + 1,
    });
    const jitterColdCheck = await reconcileCatalog(jitterEnv.stripe, base, false, FAST_UNPACED);
    const jitterColdSync = await reconcileCatalog(jitterEnv.stripe, base, true, FAST_UNPACED);
    const jitterDriftCheck = await reconcileCatalog(jitterEnv.stripe, drifted, false, FAST_UNPACED);
    const jitterDriftSync = await reconcileCatalog(jitterEnv.stripe, drifted, true, FAST_UNPACED);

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
          name: 'Phase 3 permanent Stripe 429',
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
        await expect(reconcileCatalog(env.stripe, catalog, true, FAST_UNPACED)).rejects.toThrow();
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
    await reconcileCatalog(env.stripe, catalog, true, FAST_UNPACED);

    const firstMeter = [...env.state.meters.values()][0] as Row;
    firstMeter.default_aggregation = { formula: 'count' };

    env.resetMetrics();
    await expect(reconcileCatalog(env.stripe, catalog, true, FAST_UNPACED)).rejects.toThrow(
      'cannot change a meter',
    );
    // No product or meter writes should have occurred after mismatch detection.
    const writes = env.stub.requests.filter((r) => r.method === 'POST' || r.method === 'DELETE');
    expect(writes).toEqual([]);
  });
});

describe('per-product feature mutation serialization', () => {
  it('serializes revoke-before-grant mutations per product while parallelizing across distinct products', async () => {
    const initial: CatalogInput = {
      namespace: 'app',
      features: [
        { key: 'f0', name: 'F0' },
        { key: 'f1', name: 'F1' },
        { key: 'f2', name: 'F2' },
        { key: 'f3', name: 'F3' },
        { key: 'f4', name: 'F4' },
      ],
      plans: Array.from({ length: 6 }, (_, i) => ({
        key: `plan_${i}`,
        name: `Plan ${i}`,
        description: `Plan ${i}`,
        features: ['f0', 'f1', 'f2'],
        prices: [],
      })),
      meters: [],
    };

    const drifted: CatalogInput = {
      ...initial,
      plans: initial.plans.map((p) => ({
        ...p,
        // Revoke f0 & f1, keep f2, grant f3 & f4 on every product.
        features: ['f2', 'f3', 'f4'],
      })),
    };

    const productInFlight = new Map<string, number>();
    const maxProductInFlight = new Map<string, number>();
    const timelineByProduct = new Map<string, Array<{ method: string; phase: 'start' | 'end' }>>();
    let globalFeatureInFlight = 0;
    let maxGlobalFeatureInFlight = 0;
    let trackingMutations = false;

    const isFeatureMutation = (req: RecordedStripeRequest) =>
      (req.method === 'DELETE' && /^\/v1\/products\/[^/]+\/features\/[^/]+$/.test(req.path)) ||
      (req.method === 'POST' && /^\/v1\/products\/[^/]+\/features$/.test(req.path));

    const env = createFakeCatalogStripe({
      // Make DELETE slower than POST so unserialized execution would overlap or
      // start POST before DELETE finished.
      delayMs: (req) => {
        if (!trackingMutations || !isFeatureMutation(req)) return 0;
        return req.method === 'DELETE' ? 12 : 4;
      },
      onStart: (req) => {
        if (!trackingMutations || !isFeatureMutation(req)) return;
        const productId = req.path.split('/')[3] as string;
        const next = (productInFlight.get(productId) ?? 0) + 1;
        productInFlight.set(productId, next);
        maxProductInFlight.set(productId, Math.max(maxProductInFlight.get(productId) ?? 0, next));

        globalFeatureInFlight += 1;
        if (globalFeatureInFlight > maxGlobalFeatureInFlight) {
          maxGlobalFeatureInFlight = globalFeatureInFlight;
        }

        const events = timelineByProduct.get(productId) ?? [];
        events.push({ method: req.method, phase: 'start' });
        timelineByProduct.set(productId, events);
      },
      onEnd: (req) => {
        if (!trackingMutations || !isFeatureMutation(req)) return;
        const productId = req.path.split('/')[3] as string;
        productInFlight.set(productId, (productInFlight.get(productId) ?? 1) - 1);
        globalFeatureInFlight -= 1;

        const events = timelineByProduct.get(productId) ?? [];
        events.push({ method: req.method, phase: 'end' });
        timelineByProduct.set(productId, events);
      },
    });

    await reconcileCatalog(env.stripe, initial, true, FAST_UNPACED);
    trackingMutations = true;
    await reconcileCatalog(env.stripe, drifted, true, FAST_UNPACED);

    expect(timelineByProduct.size).toBe(6);
    for (const [productId, events] of timelineByProduct) {
      // Never more than 1 feature mutation in flight for the same product.
      expect(maxProductInFlight.get(productId), productId).toBe(1);

      // Every DELETE must end before any POST starts for the same product.
      const lastDeleteEnd = events.reduce(
        (acc, e, idx) => (e.method === 'DELETE' && e.phase === 'end' ? idx : acc),
        -1,
      );
      const firstPostStart = events.findIndex((e) => e.method === 'POST' && e.phase === 'start');
      expect(lastDeleteEnd, `${productId} delete end`).toBeGreaterThan(-1);
      expect(firstPostStart, `${productId} post start`).toBeGreaterThan(lastDeleteEnd);
    }

    // Distinct products DO execute their feature mutations concurrently.
    expect(maxGlobalFeatureInFlight).toBeGreaterThan(1);
    expect(maxGlobalFeatureInFlight).toBeLessThanOrEqual(STRIPE_CATALOG_CONCURRENCY);

    // Final attachments match drifted catalog.
    for (const plan of drifted.plans) {
      const productId = catalogProductId('app', 'plan', plan.key);
      const keys = (env.state.attachments.get(productId) ?? [])
        .map((a) => String((a.entitlement_feature as Row).lookup_key))
        .sort();
      expect(keys).toEqual([
        'plumbus:app:feature:f2',
        'plumbus:app:feature:f3',
        'plumbus:app:feature:f4',
      ]);
    }
  });

  it('does not run grants for a product when a revoke fails on that product, and recovers on re-run', async () => {
    const initial: CatalogInput = {
      namespace: 'app',
      features: [
        { key: 'old_feat', name: 'Old Feature' },
        { key: 'new_feat', name: 'New Feature' },
      ],
      plans: [
        {
          key: 'pro',
          name: 'Pro',
          description: 'Pro plan',
          features: ['old_feat'],
          prices: [],
        },
      ],
      meters: [],
    };
    const basePlan = initial.plans[0] as CatalogInput['plans'][number];
    const drifted: CatalogInput = {
      ...initial,
      plans: [{ ...basePlan, features: ['new_feat'] }],
    };

    const proProductId = catalogProductId('app', 'plan', 'pro');
    let shouldFailDelete = false;
    const env = createFakeCatalogStripe({
      failOn: (req) =>
        shouldFailDelete &&
        req.method === 'DELETE' &&
        req.path.startsWith(`/v1/products/${proProductId}/features/`)
          ? { status: 500, body: { error: { type: 'api_error', message: 'Revoke failed' } } }
          : null,
    });

    await reconcileCatalog(env.stripe, initial, true, FAST_UNPACED);
    env.resetMetrics();

    shouldFailDelete = true;
    await expect(reconcileCatalog(env.stripe, drifted, true, FAST_UNPACED)).rejects.toThrow(
      'Revoke failed',
    );

    // No grant (POST /v1/products/:id/features) ran for the product whose revoke failed.
    const proGrants = env.stub.requests.filter(
      (r) => r.method === 'POST' && r.path === `/v1/products/${proProductId}/features`,
    );
    expect(proGrants).toEqual([]);

    // Re-running after transient failure succeeds idempotently.
    shouldFailDelete = false;
    await reconcileCatalog(env.stripe, drifted, true, FAST_UNPACED);
    const attached = (env.state.attachments.get(proProductId) ?? []).map((a) =>
      String((a.entitlement_feature as Row).lookup_key),
    );
    expect(attached).toEqual(['plumbus:app:feature:new_feat']);
  });
});

describe('request-rate pacing and HTTP 429 retry', () => {
  it('paces request starts at or below maxRequestsPerSecond across all catalog phases including lookup-key queries', async () => {
    const maxRps = 40; // 25ms minimum spacing between starts
    const minIntervalMs = 1000 / maxRps;
    // Enough items to cross all phases + multiple 10-key lookup chunks (> 10 prices).
    const catalog = buildCatalog(4, 3, 4, 2); // 14 prices => 2 lookup chunks, ~35+ total requests
    const env = createFakeCatalogStripe({ delayMs: () => 2 });

    await reconcileCatalog(env.stripe, catalog, true, { maxRequestsPerSecond: maxRps });

    const starts = env.metrics().startTimestamps;
    expect(starts.length).toBeGreaterThanOrEqual(20);

    // Verify requests actually spanned lookup-key queries and all phases.
    expect(env.stub.requests.some((r) => r.path === '/v1/entitlements/features')).toBe(true);
    expect(env.stub.requests.some((r) => r.path === '/v1/products')).toBe(true);
    expect(
      env.stub.requests.filter((r) => r.method === 'GET' && r.path === '/v1/prices').length,
    ).toBe(2);
    expect(env.stub.requests.some((r) => r.method === 'POST' && r.path === '/v1/prices')).toBe(
      true,
    );

    // Overall start rate across the entire run must stay <= maxRps.
    const elapsedSeconds = ((starts[starts.length - 1] as number) - (starts[0] as number)) / 1000;
    const actualRps = (starts.length - 1) / elapsedSeconds;
    expect(actualRps).toBeLessThanOrEqual(maxRps);

    // No bursts: a start is seen a little after the pacer releases it, later on a busy machine,
    // which can shorten one gap. The rate above is the limit itself.
    for (let i = 1; i < starts.length; i++) {
      const gap = (starts[i] as number) - (starts[i - 1] as number);
      expect(gap, `gap between request ${i - 1} and ${i}`).toBeGreaterThanOrEqual(
        minIntervalMs / 2,
      );
    }
  });

  it('by default never waits while no request is in flight, and still paces overlapping ones', async () => {
    const pacer = createRequestPacer();
    const request = (ms: number) =>
      withStripeRateLimitRetry(() => new Promise<void>((r) => setTimeout(r, ms)), { pacer });
    const elapsed = async (run: () => Promise<unknown>) => {
      const startedAt = performance.now();
      await run();
      return performance.now() - startedAt;
    };
    // 20 requests of 5 ms: one after another at once, not one per 50 ms.
    const fast = await elapsed(() => Promise.all(Array.from({ length: 20 }, () => request(5))));
    expect(fast).toBeLessThan(500);
    // 5 slow ones overlap, so their starts are 50 ms apart.
    await request(1);
    const slow = await elapsed(() => Promise.all(Array.from({ length: 5 }, () => request(400))));
    expect(slow).toBeGreaterThan(590);
    expect(slow).toBeLessThan(1_500);
  });

  it('paces standalone findPricesByLookupKey requests at or below maxRequestsPerSecond', async () => {
    const maxRps = 25; // 40ms spacing
    const env = createFakeCatalogStripe({ delayMs: () => 1 });
    const keys = Array.from({ length: 50 }, (_, i) => `plumbus:app:plan:p_${i}`); // 5 chunks

    await findPricesByLookupKey(env.stripe, keys, {}, { maxRequestsPerSecond: maxRps });

    const starts = env.metrics().startTimestamps;
    expect(starts).toHaveLength(5);
    const elapsedSeconds = ((starts[starts.length - 1] as number) - (starts[0] as number)) / 1000;
    const actualRps = (starts.length - 1) / elapsedSeconds;
    expect(actualRps).toBeLessThanOrEqual(maxRps);
  });

  it('retries transient HTTP 429 with Stripe-Rate-Limited-Reason and Retry-After and succeeds', async () => {
    const catalog = buildCatalog(2, 1, 1, 1);
    const attemptsByKey = new Map<string, number>();
    const timestampsByKey = new Map<string, number[]>();

    const keyOf = (req: RecordedStripeRequest): string =>
      req.method === 'POST' && req.path === '/v1/prices'
        ? `POST /v1/prices:${String(req.body.lookup_key)}`
        : `${req.method} ${req.path}`;

    const env = createFakeCatalogStripe({
      onStart: (req, _n, ts) => {
        const key = keyOf(req);
        const list = timestampsByKey.get(key) ?? [];
        list.push(ts);
        timestampsByKey.set(key, list);
      },
      failOn: (req) => {
        const key = keyOf(req);
        const count = (attemptsByKey.get(key) ?? 0) + 1;
        attemptsByKey.set(key, count);

        // Return 429 with Stripe-Rate-Limited-Reason + Retry-After on the first
        // attempt of lookup-key GET and first attempt of the plan price POST.
        if (
          (key === 'GET /v1/prices' && count === 1) ||
          (key === 'POST /v1/prices:plumbus:app:plan_0:p_0' && count === 1)
        ) {
          return {
            status: 429,
            headers: {
              'Stripe-Rate-Limited-Reason': 'rate_limit',
              'Retry-After': '0.04',
            },
            body: {
              error: {
                type: 'rate_limit_error',
                code: 'rate_limit',
                message: 'Too many requests',
              },
            },
          };
        }
        return null;
      },
    });

    const result = await reconcileCatalog(env.stripe, catalog, true, FAST_UNPACED);
    expect(Object.keys(result.prices)).toHaveLength(2);
    expect(attemptsByKey.get('GET /v1/prices')).toBe(2);
    expect(attemptsByKey.get('POST /v1/prices:plumbus:app:plan_0:p_0')).toBe(2);

    // Both retried calls must wait at least Retry-After (40ms).
    const getStarts = timestampsByKey.get('GET /v1/prices') ?? [];
    const postStarts = timestampsByKey.get('POST /v1/prices:plumbus:app:plan_0:p_0') ?? [];
    expect((getStarts[1] as number) - (getStarts[0] as number)).toBeGreaterThanOrEqual(35);
    expect((postStarts[1] as number) - (postStarts[0] as number)).toBeGreaterThanOrEqual(35);
  });

  it('retries transient statusCode 429 without Retry-After using exponential backoff + jitter', async () => {
    const catalog = buildCatalog(1, 1, 1, 0);
    let priceCreateAttempts = 0;
    const priceCreateStarts: number[] = [];

    const env = createFakeCatalogStripe({
      onStart: (req, _n, ts) => {
        if (req.method === 'POST' && req.path === '/v1/prices') {
          priceCreateStarts.push(ts);
        }
      },
      failOn: (req) => {
        if (req.method === 'POST' && req.path === '/v1/prices') {
          priceCreateAttempts += 1;
          if (priceCreateAttempts <= 2) {
            return {
              status: 429,
              body: {
                error: {
                  type: 'rate_limit_error',
                  message: 'Rate limit exceeded',
                },
              },
            };
          }
        }
        return null;
      },
    });

    const result = await reconcileCatalog(env.stripe, catalog, true, {
      maxRequestsPerSecond: Number.POSITIVE_INFINITY,
      retryBaseDelayMs: 20,
    });
    expect(Object.keys(result.prices)).toHaveLength(1);
    expect(priceCreateAttempts).toBe(3);
    expect(priceCreateStarts).toHaveLength(3);
    // Attempt 0 backoff is [10, 20]ms and attempt 1 backoff is [20, 40]ms => total >= 28ms.
    const totalRetrySpan = (priceCreateStarts[2] as number) - (priceCreateStarts[0] as number);
    expect(totalRetrySpan).toBeGreaterThanOrEqual(25);
  });

  it('fails fast without retrying non-429 errors (400, 401, 500) and settles cleanly', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const catalog = buildCatalog(3, 2, 1, 0);
      const nonRetryableCases = [
        { status: 400, type: 'invalid_request_error', message: 'Bad request' },
        { status: 401, type: 'authentication_error', message: 'Invalid API key' },
        { status: 500, type: 'api_error', message: 'Stripe server error' },
      ];

      for (const tc of nonRetryableCases) {
        let failingCalls = 0;
        const env = createFakeCatalogStripe({
          delayMs: () => 5,
          failOn: (req) => {
            if (req.method === 'POST' && req.path === '/v1/entitlements/features') {
              failingCalls += 1;
              return {
                status: tc.status,
                body: { error: { type: tc.type, message: tc.message } },
              };
            }
            return null;
          },
        });

        await expect(reconcileCatalog(env.stripe, catalog, true, FAST_UNPACED)).rejects.toThrow(
          tc.message,
        );
        await delay(15);
        // Feature creates for 3 distinct features may run concurrently, so check
        // that NO single feature lookup_key was retried (every lookup_key appears once).
        const createLookupKeys = env.stub.requests
          .filter((r) => r.method === 'POST' && r.path === '/v1/entitlements/features')
          .map((r) => String(r.body.lookup_key));
        expect(failingCalls, `status ${tc.status}`).toBe(createLookupKeys.length);
        expect(new Set(createLookupKeys).size, `status ${tc.status} no retries`).toBe(
          createLookupKeys.length,
        );
        expect(env.metrics().inFlight, `status ${tc.status}`).toBe(0);
      }

      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('exhausts maxRateLimitRetries on permanent 429 and rejects cleanly', async () => {
    const catalog = buildCatalog(1, 0, 0, 0);
    let attempts = 0;
    const env = createFakeCatalogStripe({
      failOn: (req) => {
        if (req.method === 'GET' && req.path === '/v1/entitlements/features') {
          attempts += 1;
          return {
            status: 429,
            headers: { 'Stripe-Rate-Limited-Reason': 'rate_limit' },
            body: {
              error: { type: 'rate_limit_error', code: 'rate_limit', message: 'Still busy' },
            },
          };
        }
        return null;
      },
    });

    await expect(
      reconcileCatalog(env.stripe, catalog, true, {
        maxRequestsPerSecond: Number.POSITIVE_INFINITY,
        retryBaseDelayMs: 5,
      }),
    ).rejects.toThrow('Still busy');

    expect(attempts).toBe(1 + STRIPE_CATALOG_MAX_RATE_LIMIT_RETRIES);
  });

  it('propagates 429 immediately without retrying early when Retry-After exceeds retryMaxDelayMs', async () => {
    const catalog = buildCatalog(1, 0, 0, 0);
    let attempts = 0;
    const env = createFakeCatalogStripe({
      failOn: (req) => {
        if (req.method === 'GET' && req.path === '/v1/entitlements/features') {
          attempts += 1;
          return {
            status: 429,
            headers: {
              'Stripe-Rate-Limited-Reason': 'rate_limit',
              'Retry-After': '60',
            },
            body: {
              error: {
                type: 'rate_limit_error',
                code: 'rate_limit',
                message: 'Retry in 60 seconds',
              },
            },
          };
        }
        return null;
      },
    });

    const startedAt = performance.now();
    await expect(
      reconcileCatalog(env.stripe, catalog, true, {
        maxRequestsPerSecond: Number.POSITIVE_INFINITY,
        retryMaxDelayMs: 10_000,
      }),
    ).rejects.toThrow('Retry in 60 seconds');
    const elapsedMs = performance.now() - startedAt;

    expect(attempts).toBe(1);
    expect(elapsedMs).toBeLessThan(1_000);
  });
});
