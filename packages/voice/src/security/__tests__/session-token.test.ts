import { describe, expect, it } from 'vitest';
import {
  ConsumedVoiceTokenStore,
  mintVoiceSessionToken,
  verifyVoiceSessionToken,
} from '../session-token.js';

const SECRET = 'voice-session-secret-for-tests-1234567890';

describe('voice session token', () => {
  it('accepts any non-empty transport id (not a hard-coded vendor list)', async () => {
    const token = mintVoiceSessionToken({
      secret: SECRET,
      auth: {
        userId: 'user-1',
        roles: ['user'],
        scopes: [],
        provider: 'jwt',
        tenantId: 'tenant-1',
      },
      claims: {
        voiceName: 'assistant',
        sessionId: 'session-1',
        transport: 'room',
        room: 'room-1',
        identity: 'user-1',
      },
    });

    const verified = await verifyVoiceSessionToken({ token, secret: SECRET });
    expect(verified).toMatchObject({
      claims: {
        voiceName: 'assistant',
        sessionId: 'session-1',
        transport: 'room',
        room: 'room-1',
        identity: 'user-1',
      },
    });
  });

  it('rejects empty transport ids', async () => {
    const token = mintVoiceSessionToken({
      secret: SECRET,
      auth: {
        userId: 'user-1',
        roles: ['user'],
        scopes: [],
        provider: 'jwt',
      },
      claims: {
        voiceName: 'assistant',
        sessionId: 'session-1',
        transport: '',
      },
    });

    await expect(verifyVoiceSessionToken({ token, secret: SECRET })).resolves.toBeNull();
  });
});

it('preserves explicitly configured valid handshake lifetimes', async () => {
  const token = mintVoiceSessionToken({
    secret: SECRET,
    auth: { userId: 'u', roles: [], scopes: [], provider: 'test' },
    claims: { voiceName: 'v', sessionId: 's', transport: 'websocket' },
    expiresInSeconds: 600,
  });
  expect(await verifyVoiceSessionToken({ token, secret: SECRET })).toMatchObject({
    auth: { userId: 'u' },
  });
});

it.each([
  0,
  -1,
  1.5,
  Infinity,
  -Infinity,
  NaN,
])('rejects invalid handshake lifetime %s', (expiresInSeconds) => {
  expect(() =>
    mintVoiceSessionToken({
      secret: SECRET,
      auth: { userId: 'u', roles: [], scopes: [], provider: 'test' },
      claims: { voiceName: 'v', sessionId: 's', transport: 'websocket' },
      expiresInSeconds,
    }),
  ).toThrow('finite positive');
});

describe('ConsumedVoiceTokenStore', () => {
  it('rejects replay of a live token and re-admits once expired (including exact exp === nowMs)', () => {
    const store = new ConsumedVoiceTokenStore(10);
    const now = 10_000;

    expect(store.consume('tok-1', now + 100, now)).toBe(true);
    // Live replay at now and at exp - 1 must be rejected.
    expect(store.consume('tok-1', now + 500, now)).toBe(false);
    expect(store.consume('tok-1', now + 500, now + 99)).toBe(false);

    // At exact expiry (exp <= nowMs), the token is expired and can be re-admitted with a new expiry.
    expect(store.consume('tok-1', now + 500, now + 100)).toBe(true);
    expect(store.size).toBe(1);
    // Subsequent replay against the refreshed expiry is rejected again.
    expect(store.consume('tok-1', now + 600, now + 200)).toBe(false);
  });

  it('prunes expired short-TTL tokens inserted after long-TTL tokens before evicting live entries', () => {
    const store = new ConsumedVoiceTokenStore(4);
    const now = 50_000;

    // Insert 3 long-TTL entries first, then 1 short-TTL entry last.
    expect(store.consume('long-1', now + 60_000, now)).toBe(true);
    expect(store.consume('long-2', now + 60_000, now)).toBe(true);
    expect(store.consume('long-3', now + 60_000, now)).toBe(true);
    expect(store.consume('short-tail', now + 500, now)).toBe(true);
    expect(store.size).toBe(4);

    // After short-tail expires, consuming a new token at capacity must prune short-tail
    // and keep all three earlier long-TTL live entries intact.
    expect(store.consume('new-1', now + 60_000, now + 1_000)).toBe(true);
    expect(store.size).toBe(4);

    // All three long-TTL entries must still reject replays.
    expect(store.consume('long-1', now + 60_000, now + 1_000)).toBe(false);
    expect(store.consume('long-2', now + 60_000, now + 1_000)).toBe(false);
    expect(store.consume('long-3', now + 60_000, now + 1_000)).toBe(false);
    expect(store.consume('new-1', now + 60_000, now + 1_000)).toBe(false);
  });

  it('recovers cleanly when the earliest-expiring entry is evicted via FIFO before expiring', () => {
    const store = new ConsumedVoiceTokenStore(3);
    const now = 100_000;

    expect(store.consume('short-first', now + 500, now)).toBe(true);
    expect(store.consume('long-2', now + 60_000, now)).toBe(true);
    expect(store.consume('long-3', now + 60_000, now)).toBe(true);

    // Before short-first expires, evict it by FIFO.
    expect(store.consume('long-4', now + 60_000, now + 100)).toBe(true);
    expect(store.size).toBe(3);

    // After short-first's old expiry passes, inserting long-5 triggers a sweep that refreshes
    // earliestExpiry and evicts long-2 (oldest remaining live entry).
    expect(store.consume('long-5', now + 60_000, now + 1_000)).toBe(true);
    expect(store.size).toBe(3);
    expect(store.consume('long-3', now + 60_000, now + 1_000)).toBe(false);
    expect(store.consume('long-4', now + 60_000, now + 1_000)).toBe(false);
    expect(store.consume('long-5', now + 60_000, now + 1_000)).toBe(false);
    // long-2 was evicted in exact FIFO order.
    expect(store.consume('long-2', now + 60_000, now + 1_000)).toBe(true);
  });

  it('preserves exact FIFO eviction order under 10k-entry churn stress', () => {
    const maxEntries = 10_000;
    const churn = 5_000;
    const store = new ConsumedVoiceTokenStore(maxEntries);
    const now = 1_700_000_000_000;
    const exp = now + 90_000;

    for (let i = 0; i < maxEntries; i++) {
      expect(store.consume(`init-${i}`, exp, now)).toBe(true);
    }
    for (let i = 0; i < churn; i++) {
      expect(store.consume(`extra-${i}`, exp, now + 1)).toBe(true);
    }
    expect(store.size).toBe(maxEntries);

    // Surviving entries: init-5000..init-9999 and extra-0..extra-4999 must reject replays.
    for (let i = churn; i < maxEntries; i++) {
      expect(store.consume(`init-${i}`, exp, now + 2)).toBe(false);
    }
    for (let i = 0; i < churn; i++) {
      expect(store.consume(`extra-${i}`, exp, now + 2)).toBe(false);
    }

    // Evicted entries: init-0..init-4999 must be accepted again (check boundary and sample).
    expect(store.consume('init-0', exp, now + 2)).toBe(true);
    expect(store.consume(`init-${churn - 1}`, exp, now + 2)).toBe(true);
  });

  it('resets entries and expiry lower bound on clear() and handles maxEntries=1', () => {
    const store = new ConsumedVoiceTokenStore(0); // clamped to 1
    const now = 20_000;

    expect(store.consume('a', now + 50, now)).toBe(true);
    expect(store.size).toBe(1);
    expect(store.consume('a', now + 50, now + 10)).toBe(false);

    // Evicting sole entry at cap=1 leaves size 1 and updates earliest expiry cleanly.
    expect(store.consume('b', now + 5_000, now + 10)).toBe(true);
    expect(store.size).toBe(1);
    expect(store.consume('b', now + 5_000, now + 20)).toBe(false);

    store.clear();
    expect(store.size).toBe(0);
    // Previously consumed live token is accepted again after clear().
    expect(store.consume('b', now + 5_000, now + 20)).toBe(true);
    expect(store.size).toBe(1);
  });
});
