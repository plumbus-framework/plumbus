import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VoiceCatalogFetch } from '../../providers/base/provider-registration.js';
import { fakeTtsRegistration } from '../../providers/__tests__/fake-registrations.js';
import { createProviderRegistry } from '../../providers/registry.js';
import { clearVoiceProviderOptionsCache, fetchVoiceProviderOptions } from '../fetch-options.js';

function createCountingFetcher(): {
  fetcher: VoiceCatalogFetch;
  calls: ReturnType<typeof vi.fn<VoiceCatalogFetch>>;
} {
  const calls = vi.fn<VoiceCatalogFetch>().mockImplementation(async () => ({
    ok: true,
    status: 200,
    async json() {
      return {
        voices: [{ id: 'atlas', displayName: 'Atlas', locale: 'en-US' }],
      };
    },
  }));
  return { fetcher: calls, calls };
}

describe('fetchVoiceProviderOptions cache eviction', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    clearVoiceProviderOptionsCache();
  });

  afterEach(() => {
    clearVoiceProviderOptionsCache();
    vi.useRealTimers();
  });

  it('prunes expired entries before evicting live entries even with heterogeneous TTLs', async () => {
    const { fetcher, calls } = createCountingFetcher();
    const registry = createProviderRegistry({
      tts: { deepdub: fakeTtsRegistration('deepdub') },
    });
    const providers = {
      providers: { deepdub: { apiKey: 'key-1', baseUrl: 'https://api.deepdub.test' } },
    };

    // Insert 255 long-TTL entries first (so model-0 is the oldest LRU entry).
    for (let i = 0; i < 255; i++) {
      const res = await fetchVoiceProviderOptions({
        kind: 'tts',
        providerId: 'deepdub',
        modelId: `long-${i}`,
        providers,
        registry,
        fetcher,
        ttlMs: 600_000,
      });
      expect(res.cached).toBeUndefined();
    }

    // Insert the 256th entry with a much shorter TTL (after the long-TTL entries).
    await fetchVoiceProviderOptions({
      kind: 'tts',
      providerId: 'deepdub',
      modelId: 'short-tail',
      providers,
      registry,
      fetcher,
      ttlMs: 1_000,
    });
    expect(calls).toHaveBeenCalledTimes(256);

    // Advance past only the short-TTL entry's expiry; all 255 long-TTL entries remain live.
    vi.advanceTimersByTime(2_000);

    // Writing a 257th entry at capacity must prune 'short-tail' rather than evicting 'long-0'.
    const extra = await fetchVoiceProviderOptions({
      kind: 'tts',
      providerId: 'deepdub',
      modelId: 'extra-1',
      providers,
      registry,
      fetcher,
      ttlMs: 600_000,
    });
    expect(extra.cached).toBeUndefined();
    expect(calls).toHaveBeenCalledTimes(257);

    // 'long-0' (oldest live entry) must still be served from cache.
    const oldestLive = await fetchVoiceProviderOptions({
      kind: 'tts',
      providerId: 'deepdub',
      modelId: 'long-0',
      providers,
      registry,
      fetcher,
      ttlMs: 600_000,
    });
    expect(oldestLive.cached).toBe(true);
    expect(calls).toHaveBeenCalledTimes(257);

    // 'short-tail' was pruned and must miss cache.
    const shortAgain = await fetchVoiceProviderOptions({
      kind: 'tts',
      providerId: 'deepdub',
      modelId: 'short-tail',
      providers,
      registry,
      fetcher,
      ttlMs: 600_000,
    });
    expect(shortAgain.cached).toBeUndefined();
    expect(calls).toHaveBeenCalledTimes(258);
  });

  it('evicts the least-recently-used live entry at the 256-entry cap', async () => {
    const { fetcher, calls } = createCountingFetcher();
    const registry = createProviderRegistry({
      tts: { deepdub: fakeTtsRegistration('deepdub') },
    });
    const providers = {
      providers: { deepdub: { apiKey: 'key-lru', baseUrl: 'https://api.deepdub.test' } },
    };

    for (let i = 0; i < 256; i++) {
      await fetchVoiceProviderOptions({
        kind: 'tts',
        providerId: 'deepdub',
        modelId: `lru-${i}`,
        providers,
        registry,
        fetcher,
        ttlMs: 600_000,
      });
    }
    expect(calls).toHaveBeenCalledTimes(256);

    // Touch 'lru-0' so it becomes most-recently-used; 'lru-1' is now the oldest LRU entry.
    const touched = await fetchVoiceProviderOptions({
      kind: 'tts',
      providerId: 'deepdub',
      modelId: 'lru-0',
      providers,
      registry,
      fetcher,
      ttlMs: 600_000,
    });
    expect(touched.cached).toBe(true);
    expect(calls).toHaveBeenCalledTimes(256);

    // Insert a 257th live entry while all 256 entries are unexpired -> must evict 'lru-1'.
    await fetchVoiceProviderOptions({
      kind: 'tts',
      providerId: 'deepdub',
      modelId: 'lru-256',
      providers,
      registry,
      fetcher,
      ttlMs: 600_000,
    });
    expect(calls).toHaveBeenCalledTimes(257);

    // 'lru-0' must remain cached.
    const stillCached = await fetchVoiceProviderOptions({
      kind: 'tts',
      providerId: 'deepdub',
      modelId: 'lru-0',
      providers,
      registry,
      fetcher,
      ttlMs: 600_000,
    });
    expect(stillCached.cached).toBe(true);
    expect(calls).toHaveBeenCalledTimes(257);

    // 'lru-1' must have been evicted and re-fetched.
    const evicted = await fetchVoiceProviderOptions({
      kind: 'tts',
      providerId: 'deepdub',
      modelId: 'lru-1',
      providers,
      registry,
      fetcher,
      ttlMs: 600_000,
    });
    expect(evicted.cached).toBeUndefined();
    expect(calls).toHaveBeenCalledTimes(258);
  });

  it('recovers cleanly when the earliest-expiring entry is LRU-evicted before expiring', async () => {
    const { fetcher, calls } = createCountingFetcher();
    const registry = createProviderRegistry({
      tts: { deepdub: fakeTtsRegistration('deepdub') },
    });
    const providers = {
      providers: { deepdub: { apiKey: 'key-stale', baseUrl: 'https://api.deepdub.test' } },
    };

    // Entry 0 has a short TTL; entries 1..255 have long TTLs.
    await fetchVoiceProviderOptions({
      kind: 'tts',
      providerId: 'deepdub',
      modelId: 'stale-0',
      providers,
      registry,
      fetcher,
      ttlMs: 5_000,
    });
    for (let i = 1; i < 256; i++) {
      await fetchVoiceProviderOptions({
        kind: 'tts',
        providerId: 'deepdub',
        modelId: `stale-${i}`,
        providers,
        registry,
        fetcher,
        ttlMs: 600_000,
      });
    }

    // Before stale-0 expires, write stale-256 -> LRU-evicts stale-0.
    vi.advanceTimersByTime(1_000);
    await fetchVoiceProviderOptions({
      kind: 'tts',
      providerId: 'deepdub',
      modelId: 'stale-256',
      providers,
      registry,
      fetcher,
      ttlMs: 600_000,
    });

    // Advance past stale-0's original expiry; write stale-257 -> sweeps, refreshes bound, evicts stale-1.
    vi.advanceTimersByTime(10_000);
    await fetchVoiceProviderOptions({
      kind: 'tts',
      providerId: 'deepdub',
      modelId: 'stale-257',
      providers,
      registry,
      fetcher,
      ttlMs: 600_000,
    });
    expect(calls).toHaveBeenCalledTimes(258);

    // stale-2 is still cached, stale-1 was evicted.
    const hit = await fetchVoiceProviderOptions({
      kind: 'tts',
      providerId: 'deepdub',
      modelId: 'stale-2',
      providers,
      registry,
      fetcher,
      ttlMs: 600_000,
    });
    expect(hit.cached).toBe(true);
    expect(calls).toHaveBeenCalledTimes(258);

    const miss = await fetchVoiceProviderOptions({
      kind: 'tts',
      providerId: 'deepdub',
      modelId: 'stale-1',
      providers,
      registry,
      fetcher,
      ttlMs: 600_000,
    });
    expect(miss.cached).toBeUndefined();
    expect(calls).toHaveBeenCalledTimes(259);
  });

  it('does not cache thrown errors from unregistered providers', async () => {
    const emptyRegistry = createProviderRegistry();
    const providers = {
      providers: { deepdub: { apiKey: 'key-err', baseUrl: 'https://api.deepdub.test' } },
    };

    await expect(
      fetchVoiceProviderOptions({
        kind: 'tts',
        providerId: 'deepdub',
        modelId: 'err-model',
        providers,
        registry: emptyRegistry,
        ttlMs: 600_000,
      }),
    ).rejects.toThrow(/not registered/);

    // Once registered, the exact same query succeeds without any cached error.
    const { fetcher, calls } = createCountingFetcher();
    const validRegistry = createProviderRegistry({
      tts: { deepdub: fakeTtsRegistration('deepdub') },
    });
    const result = await fetchVoiceProviderOptions({
      kind: 'tts',
      providerId: 'deepdub',
      modelId: 'err-model',
      providers,
      registry: validRegistry,
      fetcher,
      ttlMs: 600_000,
    });
    expect(result.cached).toBeUndefined();
    expect(result.source).toBe('live-api');
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it('clearVoiceProviderOptionsCache resets cached entries and expiry tracking', async () => {
    const { fetcher, calls } = createCountingFetcher();
    const registry = createProviderRegistry({
      tts: { deepdub: fakeTtsRegistration('deepdub') },
    });
    const providers = {
      providers: { deepdub: { apiKey: 'key-clear', baseUrl: 'https://api.deepdub.test' } },
    };

    await fetchVoiceProviderOptions({
      kind: 'tts',
      providerId: 'deepdub',
      modelId: 'clear-test',
      providers,
      registry,
      fetcher,
      ttlMs: 1_000,
    });
    expect(calls).toHaveBeenCalledTimes(1);

    clearVoiceProviderOptionsCache();

    const afterClear = await fetchVoiceProviderOptions({
      kind: 'tts',
      providerId: 'deepdub',
      modelId: 'clear-test',
      providers,
      registry,
      fetcher,
      ttlMs: 600_000,
    });
    expect(afterClear.cached).toBeUndefined();
    expect(calls).toHaveBeenCalledTimes(2);
  });
});
