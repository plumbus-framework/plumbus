import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createProviderAvailabilityMap } from '../availability.js';
import { clearDiscoveryRetries, createDiscoveryCache, discoverProvider } from '../discovery.js';
import type { NormalizedOidcProviderRegistration } from '../../config/types.js';
import { startFakeOidcProvider } from '../../testing/fake-oidc-provider.js';

describe('discoverProvider cache isolation', () => {
  let fake: Awaited<ReturnType<typeof startFakeOidcProvider>>;
  const retries = new Map<string, ReturnType<typeof setTimeout>>();

  beforeAll(async () => {
    fake = await startFakeOidcProvider();
  });

  afterAll(async () => {
    clearDiscoveryRetries(retries);
    await fake.close();
  });

  function registration(clientId: string): NormalizedOidcProviderRegistration {
    return {
      type: 'oidc',
      issuer: fake.issuer,
      clientId,
      clientSecret: 'unused',
      scopes: ['openid'],
      fetchUserInfo: false,
      discoverable: false,
    };
  }

  function discover(
    cache: ReturnType<typeof createDiscoveryCache>,
    clientId: string,
    clientSecret: string,
  ) {
    return discoverProvider('test', registration(clientId), {
      cache,
      environment: 'development',
      fetchTimeoutMs: 5_000,
      clientSecret,
      availability: createProviderAvailabilityMap(['test']),
      retryRegistry: retries,
    });
  }

  it('separate runtime caches never share a Configuration for the same provider id and issuer', async () => {
    const a = await discover(createDiscoveryCache(), 'client-a', 'secret-a');
    const b = await discover(createDiscoveryCache(), 'client-b', 'secret-b');
    expect(a?.config.clientMetadata().client_id).toBe('client-a');
    expect(b?.config.clientMetadata().client_id).toBe('client-b');
    expect(a?.config).not.toBe(b?.config);
  });

  it('within one cache, a different client id or secret is a cache miss; the same registration is a hit', async () => {
    const cache = createDiscoveryCache();
    const first = await discover(cache, 'client-a', 'secret-a');
    const again = await discover(cache, 'client-a', 'secret-a');
    expect(again?.config).toBe(first?.config);

    const otherClient = await discover(cache, 'client-b', 'secret-a');
    expect(otherClient?.config).not.toBe(first?.config);
    expect(otherClient?.config.clientMetadata().client_id).toBe('client-b');

    const rotatedSecret = await discover(cache, 'client-a', 'secret-rotated');
    expect(rotatedSecret?.config).not.toBe(first?.config);
    expect(rotatedSecret?.config.clientMetadata().client_secret).toBe('secret-rotated');
    expect(cache.entries.size).toBe(3);
  });
});
