import { afterEach, describe, expect, it } from 'vitest';
import {
  STRIPE_METER_EVENTS,
  STRIPE_PLATFORM_SNAPSHOT_EVENTS,
  STRIPE_SNAPSHOT_EVENTS,
  STRIPE_THIN_EVENTS,
} from '../events.js';
import { STRIPE_API_VERSION, STRIPE_DESTINATION_NAMES, stripeProvider } from '../provider.js';
import { createStripeHttpStub } from '../testing/index.js';
import { list } from './fixtures.js';

const originalEnv = process.env.NODE_ENV;
afterEach(() => {
  process.env.NODE_ENV = originalEnv;
});

function destination(overrides: Record<string, unknown>) {
  return {
    id: 'ed_1',
    object: 'v2.core.event_destination',
    name: STRIPE_DESTINATION_NAMES.snapshot,
    event_payload: 'snapshot',
    status: 'enabled',
    enabled_events: [...STRIPE_SNAPSHOT_EVENTS],
    events_from: ['@self', '@accounts'],
    snapshot_api_version: STRIPE_API_VERSION,
    webhook_endpoint: { url: 'https://app.test/payments/webhooks/stripe' },
    ...overrides,
  };
}

function setup(key = 'sk_test_1', secrets = ['whsec_1', 'whsec_2']) {
  const stub = createStripeHttpStub();
  const provider = stripeProvider({
    secretKey: key,
    webhookSecrets: secrets,
    httpClient: stub.httpClient,
    maxNetworkRetries: 0,
  });
  return { stub, provider };
}

describe('setupWebhooks', () => {
  it('creates a snapshot destination for sellers and a thin one for v2 accounts', async () => {
    const { stub, provider } = setup();
    stub.on('GET /v2/core/event_destinations', () => ({ data: [], next_page_url: null }));
    let n = 0;
    stub.on('POST /v2/core/event_destinations', (request) => ({
      id: `ed_${++n}`,
      ...request.body,
      webhook_endpoint: { url: 'https://app.test/hook', signing_secret: `whsec_new_${n}` },
    }));

    const result = await provider.setupWebhooks?.({ url: 'https://app.test/hook' });
    expect(result?.destinations).toEqual([
      expect.objectContaining({ format: 'snapshot', secret: 'whsec_new_1', created: true }),
      expect.objectContaining({ format: 'thin', secret: 'whsec_new_2', created: true }),
    ]);
    const [snapshot, thin] = stub.requests.filter((r) => r.method === 'POST').map((r) => r.body);
    expect(snapshot).toMatchObject({
      name: STRIPE_DESTINATION_NAMES.snapshot,
      type: 'webhook_endpoint',
      event_payload: 'snapshot',
      events_from: ['@self', '@accounts'],
      snapshot_api_version: STRIPE_API_VERSION,
      enabled_events: [...STRIPE_SNAPSHOT_EVENTS],
      webhook_endpoint: { url: 'https://app.test/hook' },
      include: ['webhook_endpoint.signing_secret', 'webhook_endpoint.url'],
    });
    expect(thin).toMatchObject({
      name: STRIPE_DESTINATION_NAMES.thin,
      event_payload: 'thin',
      events_from: ['@self'],
      enabled_events: [...STRIPE_THIN_EVENTS],
    });
    expect(thin?.snapshot_api_version).toBeUndefined();
  });

  it('leaves existing destinations for the same URL alone', async () => {
    const { stub, provider } = setup();
    stub.on('GET /v2/core/event_destinations', () =>
      list([
        destination({ webhook_endpoint: { url: 'https://app.test/hook' } }),
        thinDestination({ webhook_endpoint: { url: 'https://app.test/hook' } }),
      ]),
    );
    const result = await provider.setupWebhooks?.({ url: 'https://app.test/hook' });
    expect(result?.destinations.map((d) => d.created)).toEqual([false, false]);
    expect(stub.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
  });

  it('adds the events a newer release needs to an existing destination', async () => {
    const { stub, provider } = setup();
    stub.on('GET /v2/core/event_destinations', () =>
      list([
        destination({
          enabled_events: ['checkout.session.completed'],
          webhook_endpoint: { url: 'https://app.test/hook' },
        }),
        thinDestination({ webhook_endpoint: { url: 'https://app.test/hook' } }),
      ]),
    );
    stub.on('POST /v2/core/event_destinations/*', (request) => destination(request.body));
    const result = await provider.setupWebhooks?.({ url: 'https://app.test/hook' });
    expect(result?.destinations.map((d) => d.created)).toEqual([false, false]);
    const [update] = stub.requests.filter((r) => r.method === 'POST');
    expect(update?.path).toBe('/v2/core/event_destinations/ed_1');
    expect(update?.body.enabled_events).toEqual([...STRIPE_SNAPSHOT_EVENTS]);
  });

  it('makes a new snapshot destination when the old one takes no platform events', async () => {
    const { stub, provider } = setup();
    stub.on('GET /v2/core/event_destinations', () =>
      list([
        destination({
          events_from: ['@accounts'],
          webhook_endpoint: { url: 'https://app.test/hook' },
        }),
        thinDestination({ webhook_endpoint: { url: 'https://app.test/hook' } }),
      ]),
    );
    stub.on('POST /v2/core/event_destinations', (request) => ({
      id: 'ed_new',
      ...request.body,
      webhook_endpoint: { url: 'https://app.test/hook', signing_secret: 'whsec_new' },
    }));
    const result = await provider.setupWebhooks?.({ url: 'https://app.test/hook' });
    expect(result?.destinations).toEqual([
      expect.objectContaining({ id: 'ed_new', format: 'snapshot', created: true }),
      expect.objectContaining({ id: 'ed_2', format: 'thin', created: false }),
    ]);
    expect(stub.requests.find((r) => r.method === 'POST')?.body.events_from).toEqual([
      '@self',
      '@accounts',
    ]);
  });
});

describe('setupWebhooks — a platform without sellers', () => {
  it("creates one snapshot destination for the platform's own events, and nothing for Connect", async () => {
    const { stub, provider } = setup();
    stub.on('GET /v2/core/event_destinations', () => ({ data: [], next_page_url: null }));
    stub.on('POST /v2/core/event_destinations', (request) => ({
      id: 'ed_1',
      ...request.body,
      webhook_endpoint: { url: 'https://app.test/hook', signing_secret: 'whsec_new_1' },
    }));

    const result = await provider.setupWebhooks?.({ url: 'https://app.test/hook', sellers: false });
    expect(result?.destinations).toEqual([
      expect.objectContaining({ format: 'snapshot', secret: 'whsec_new_1', created: true }),
    ]);
    const posts = stub.requests.filter((r) => r.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0]?.body).toMatchObject({
      name: STRIPE_DESTINATION_NAMES.snapshot,
      event_payload: 'snapshot',
      events_from: ['@self'],
      snapshot_api_version: STRIPE_API_VERSION,
      enabled_events: [...STRIPE_PLATFORM_SNAPSHOT_EVENTS],
    });
    const events = posts[0]?.body.enabled_events as string[];
    expect(events).toContain('checkout.session.completed');
    expect(events).toContain('charge.dispute.created');
    expect(events.some((type) => type.startsWith('transfer.') || type.startsWith('payout.'))).toBe(
      false,
    );
  });

  it('keeps an existing platform destination at the URL', async () => {
    const { stub, provider } = setup();
    stub.on('GET /v2/core/event_destinations', () =>
      list([
        destination({
          events_from: ['@self'],
          enabled_events: [...STRIPE_PLATFORM_SNAPSHOT_EVENTS],
          webhook_endpoint: { url: 'https://app.test/hook' },
        }),
      ]),
    );
    const result = await provider.setupWebhooks?.({ url: 'https://app.test/hook', sellers: false });
    expect(result?.destinations.map((d) => d.created)).toEqual([false]);
    expect(stub.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
  });
});

function thinDestination(overrides: Record<string, unknown> = {}) {
  return destination({
    id: 'ed_2',
    name: STRIPE_DESTINATION_NAMES.thin,
    event_payload: 'thin',
    events_from: ['@self'],
    enabled_events: [...STRIPE_THIN_EVENTS],
    snapshot_api_version: null,
    ...overrides,
  });
}

describe('diagnose — duplicate destinations', () => {
  it('keeps the destination with both sources when an old one shares its name and URL', async () => {
    const { stub, provider } = setup();
    stub.on('GET /v2/core/accounts', () => ({ data: [], next_page_url: null }));
    stub.on('GET /v2/core/event_destinations', () =>
      list([
        destination({ id: 'ed_old', events_from: ['@accounts'] }),
        destination({ id: 'ed_new' }),
        thinDestination(),
      ]),
    );
    const findings = await provider.diagnose?.({
      webhookUrl: 'https://app.test/payments/webhooks/stripe',
    });
    expect(findings?.map((f) => f.code)).toEqual([
      'stripe_use_restricted_key',
      'stripe_snapshot_destination_duplicate',
    ]);
    expect(findings?.[1]?.message).toContain('Keep ed_new and delete ed_old');
  });
});

describe('diagnose', () => {
  it('passes a correctly wired platform with only the restricted-key hint', async () => {
    const { stub, provider } = setup();
    stub.on('GET /v2/core/accounts', () => ({ data: [], next_page_url: null }));
    stub.on('GET /v2/core/event_destinations', () => list([destination({}), thinDestination()]));
    const findings = await provider.diagnose?.({
      webhookUrl: 'https://app.test/payments/webhooks/stripe',
    });
    expect(findings?.map((f) => f.code)).toEqual(['stripe_use_restricted_key']);
  });

  it('reports a snapshot destination that takes no platform events', async () => {
    const { stub, provider } = setup('rk_test_1');
    stub.on('GET /v2/core/accounts', () => ({ data: [], next_page_url: null }));
    stub.on('GET /v2/core/event_destinations', () =>
      list([destination({ events_from: ['@accounts'] }), thinDestination()]),
    );
    const findings = await provider.diagnose?.({
      webhookUrl: 'https://app.test/payments/webhooks/stripe',
    });
    expect(findings?.map((f) => f.code)).toEqual(['stripe_snapshot_destination_sources']);
  });

  it('reports a test key in production, missing destinations, and a disabled Connect platform', async () => {
    process.env.NODE_ENV = 'production';
    const { stub, provider } = setup('rk_test_1', ['whsec_only']);
    stub.on('GET /v2/core/accounts', () => ({
      status: 400,
      body: {
        error: {
          type: 'invalid_request_error',
          code: 'accounts_v2_access_blocked',
          message: 'Accounts v2 is not enabled',
        },
      },
    }));
    stub.on('GET /v2/core/event_destinations', () => list([]));
    const codes = (await provider.diagnose?.({}))?.map((f) => f.code);
    expect(codes).toEqual([
      'stripe_test_key_in_production',
      'stripe_webhook_secrets_incomplete',
      'stripe_accounts_v2_unavailable',
      'stripe_snapshot_destination_missing',
      'stripe_thin_destination_missing',
    ]);
  });

  it('reports wrong URLs, missing events, disabled destinations, and version drift', async () => {
    const { stub, provider } = setup('rk_live_1');
    stub.on('GET /v2/core/accounts', () => ({ data: [], next_page_url: null }));
    stub.on('GET /v2/core/event_destinations', () =>
      list([
        destination({
          status: 'disabled',
          enabled_events: ['checkout.session.completed'],
          snapshot_api_version: '2025-03-31.basil',
          webhook_endpoint: { url: 'https://old.test/hook' },
        }),
        thinDestination(),
      ]),
    );
    const codes = (
      await provider.diagnose?.({ webhookUrl: 'https://app.test/payments/webhooks/stripe' })
    )?.map((f) => f.code);
    expect(codes).toEqual([
      'stripe_live_key_outside_production',
      'stripe_snapshot_destination_disabled',
      'stripe_snapshot_destination_url',
      'stripe_snapshot_destination_events',
      'stripe_snapshot_version_mismatch',
    ]);
  });
});

describe('diagnose — a platform without sellers', () => {
  it('needs one destination and one secret, and never asks for Connect', async () => {
    const { stub, provider } = setup('rk_test_1', ['whsec_only']);
    stub.on('GET /v2/core/event_destinations', () =>
      list([
        destination({
          events_from: ['@self'],
          enabled_events: [...STRIPE_PLATFORM_SNAPSHOT_EVENTS],
        }),
      ]),
    );
    const findings = await provider.diagnose?.({
      webhookUrl: 'https://app.test/payments/webhooks/stripe',
      sellers: false,
    });
    expect(findings).toEqual([]);
    expect(stub.requests.some((r) => r.path.startsWith('/v2/core/accounts'))).toBe(false);
  });

  it('reports a missing destination and a missing secret', async () => {
    const { stub, provider } = setup('rk_test_1', []);
    stub.on('GET /v2/core/event_destinations', () => list([]));
    const codes = (await provider.diagnose?.({ sellers: false }))?.map((f) => f.code);
    expect(codes).toEqual([
      'stripe_webhook_secrets_incomplete',
      'stripe_snapshot_destination_missing',
    ]);
  });
});

describe('usage meter error report destination', () => {
  it('adds a thin meter destination only when the app bills usage meters', async () => {
    const { stub, provider } = setup();
    stub.on('GET /v2/core/event_destinations', () => ({ data: [], next_page_url: null }));
    let n = 0;
    stub.on('POST /v2/core/event_destinations', (request) => ({
      id: `ed_${++n}`,
      ...request.body,
      webhook_endpoint: { url: 'https://app.test/hook', signing_secret: `whsec_new_${n}` },
    }));

    const result = await provider.setupWebhooks?.({
      url: 'https://app.test/hook',
      sellers: false,
      meters: true,
    });
    expect(result?.destinations.map((d) => [d.name, d.format])).toEqual([
      [STRIPE_DESTINATION_NAMES.snapshot, 'snapshot'],
      [STRIPE_DESTINATION_NAMES.meters, 'thin'],
    ]);
    const meters = stub.requests.filter((r) => r.method === 'POST')[1]?.body;
    expect(meters).toMatchObject({
      name: STRIPE_DESTINATION_NAMES.meters,
      event_payload: 'thin',
      events_from: ['@self'],
      enabled_events: [...STRIPE_METER_EVENTS],
    });

    const plain = setup();
    plain.stub.on('GET /v2/core/event_destinations', () => ({ data: [], next_page_url: null }));
    plain.stub.on('POST /v2/core/event_destinations', (request) => ({
      id: 'ed_x',
      ...request.body,
      webhook_endpoint: { url: 'https://app.test/hook', signing_secret: 'whsec_x' },
    }));
    const without = await plain.provider.setupWebhooks?.({
      url: 'https://app.test/hook',
      sellers: false,
    });
    expect(without?.destinations).toHaveLength(1);
  });

  it('adds the meter error report to the existing thin destination for sellers: no new secret', async () => {
    const { stub, provider } = setup();
    stub.on('GET /v2/core/event_destinations', () =>
      list([
        destination({ webhook_endpoint: { url: 'https://app.test/hook' } }),
        thinDestination({ id: 'ed_thin', webhook_endpoint: { url: 'https://app.test/hook' } }),
      ]),
    );
    stub.on('POST /v2/core/event_destinations/*', (request) => thinDestination(request.body));
    const result = await provider.setupWebhooks?.({ url: 'https://app.test/hook', meters: true });
    expect(result?.destinations.map((d) => [d.name, d.created, d.secret])).toEqual([
      [STRIPE_DESTINATION_NAMES.snapshot, false, null],
      [STRIPE_DESTINATION_NAMES.thin, false, null],
    ]);
    const posts = stub.requests.filter((r) => r.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0]?.path).toBe('/v2/core/event_destinations/ed_thin');
    expect(posts[0]?.body.enabled_events).toEqual([...STRIPE_THIN_EVENTS, ...STRIPE_METER_EVENTS]);
  });

  /** A catalog with one usage meter, as @plumbus/payments passes it. */
  const meterCatalog = {
    namespace: 'app',
    plans: [],
    features: [],
    meters: [
      {
        key: 'aiTokens',
        name: 'AI tokens',
        eventName: 'ai_tokens',
        aggregation: 'sum',
        lookupKey: 'plumbus:app:meter:aiTokens',
        unitAmountDecimal: '0.002',
        currency: 'usd',
        interval: 'month',
      },
    ],
  } as any;

  function catalogStubs(stub: ReturnType<typeof setup>['stub']) {
    stub.on('GET /v1/billing/meters', () => list([]));
    stub.on('GET /v1/prices', () => list([]));
    stub.on('GET /v1/products/*', () => ({
      status: 404,
      body: { error: { type: 'invalid_request_error', code: 'resource_missing' } },
    }));
  }

  const platformSnapshot = () =>
    destination({ events_from: ['@self'], enabled_events: [...STRIPE_PLATFORM_SNAPSHOT_EVENTS] });

  const meterFindings = (findings: Array<{ code: string }> | undefined) =>
    (findings ?? []).filter(
      (f) => f.code.includes('meter') || f.code.includes('thin') || f.code.includes('secrets'),
    );

  it('doctor only recommends the meter destination, as info, for a platform that has not set it up', async () => {
    const { stub, provider } = setup('rk_test_1', ['whsec_only']);
    stub.on('GET /v2/core/event_destinations', () => list([platformSnapshot()]));
    catalogStubs(stub);
    const findings = await provider.diagnose?.({
      webhookUrl: 'https://app.test/payments/webhooks/stripe',
      sellers: false,
      meters: true,
      catalog: meterCatalog,
    });
    // As before upgrading: one destination, one secret, no destination errors.
    expect(meterFindings(findings)).toEqual([
      expect.objectContaining({
        level: 'info',
        code: 'stripe_meter_error_reports_off',
        message: expect.stringContaining(STRIPE_DESTINATION_NAMES.meters),
      }),
    ]);
  });

  it('doctor checks the meter destination and its secret once it exists', async () => {
    const { stub, provider } = setup('rk_test_1', ['whsec_only']);
    stub.on('GET /v2/core/event_destinations', () =>
      list([
        platformSnapshot(),
        thinDestination({
          id: 'ed_m',
          name: STRIPE_DESTINATION_NAMES.meters,
          enabled_events: [...STRIPE_METER_EVENTS],
        }),
      ]),
    );
    catalogStubs(stub);
    const findings = await provider.diagnose?.({
      webhookUrl: 'https://app.test/payments/webhooks/stripe',
      sellers: false,
      meters: true,
      catalog: meterCatalog,
    });
    expect(meterFindings(findings)).toEqual([
      expect.objectContaining({ level: 'warning', code: 'stripe_meters_destination_secret' }),
    ]);
  });

  it('doctor recommends adding the report to the thin destination for sellers, as info', async () => {
    const { stub, provider } = setup();
    const thin = thinDestination({});
    stub.on('GET /v2/core/event_destinations', () => list([destination({}), thin]));
    stub.on('GET /v2/core/accounts', () => list([]));
    catalogStubs(stub);
    const before = await provider.diagnose?.({
      webhookUrl: 'https://app.test/payments/webhooks/stripe',
      meters: true,
      catalog: meterCatalog,
    });
    expect(meterFindings(before)).toEqual([
      expect.objectContaining({
        level: 'info',
        code: 'stripe_meter_error_reports_off',
        message: expect.stringContaining('keeps its signing secret'),
      }),
    ]);

    (thin as { enabled_events: string[] }).enabled_events = [
      ...STRIPE_THIN_EVENTS,
      ...STRIPE_METER_EVENTS,
    ];
    const after = await provider.diagnose?.({
      webhookUrl: 'https://app.test/payments/webhooks/stripe',
      meters: true,
      catalog: meterCatalog,
    });
    expect(meterFindings(after)).toEqual([]);
  });

  it('works with an older @plumbus/payments that passes no meters flag (version skew)', async () => {
    const { stub, provider } = setup('rk_test_1', ['whsec_only']);
    stub.on('GET /v2/core/event_destinations', () => list([platformSnapshot()]));
    stub.on('POST /v2/core/event_destinations', () => {
      throw new Error('must not create a destination');
    });
    catalogStubs(stub);
    // @plumbus/payments 0.3.2 calls diagnose and setupWebhooks without `meters`.
    const findings = await provider.diagnose?.({
      webhookUrl: 'https://app.test/payments/webhooks/stripe',
      sellers: false,
      catalog: meterCatalog,
    });
    expect(meterFindings(findings)).toEqual([
      expect.objectContaining({ level: 'info', code: 'stripe_meter_error_reports_unsupported' }),
    ]);
    const result = await provider.setupWebhooks?.({
      url: 'https://app.test/payments/webhooks/stripe',
      sellers: false,
    });
    expect(result?.destinations).toHaveLength(1);
    expect(stub.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
  });
});
