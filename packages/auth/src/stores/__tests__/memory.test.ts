import { describe, expect, it } from 'vitest';
import {
  createMemoryLoginTransactionStore,
  createMemorySessionStore,
  isMemoryLoginTransactionStore,
  isMemorySessionStore,
} from '../memory.js';
import { describeLoginTransactionStoreContract, describeSessionStoreContract } from './contract.js';

describeSessionStoreContract('memory', createMemorySessionStore);
describeLoginTransactionStoreContract('memory', createMemoryLoginTransactionStore);

describe('memory auth store bounds & eviction', () => {
  it('identifies memory stores via internal brand predicates', () => {
    expect(isMemorySessionStore(createMemorySessionStore())).toBe(true);
    expect(isMemoryLoginTransactionStore(createMemoryLoginTransactionStore())).toBe(true);
    expect(isMemorySessionStore({})).toBe(false);
    expect(isMemoryLoginTransactionStore({})).toBe(false);
  });

  function tx(i: number | string, createdAt: Date, expiresAt: Date, binding = `bind-${i}`) {
    return {
      applicationId: 'app',
      stateHash: `state-${i}`,
      providerId: 'oidc',
      browserBindingHash: binding,
      payloadEnvelope: 'env',
      schemaVersion: 1,
      createdAt,
      expiresAt,
    };
  }

  function session(
    i: number | string,
    userLookup: string,
    createdAt: Date,
    expiresAt: Date,
    applicationId = 'app',
  ) {
    return {
      applicationId,
      sessionRef: `ref-${i}`,
      sessionIdHash: `sid-${i}`,
      userLookup,
      principalEnvelope: 'env',
      csrfHash: `csrf-${i}`,
      schemaVersion: 1,
      createdAt,
      expiresAt,
    };
  }

  it('login transaction store at capacity sweeps expired rows first, then evicts the oldest live one', async () => {
    const store = createMemoryLoginTransactionStore({ maxEntries: 10 });
    const now = new Date('2026-01-01T00:00:00.000Z');
    const shortLived = new Date(now.getTime() + 1_000);
    const longLived = new Date(now.getTime() + 600_000);

    // 0..4 expire soon, 5..9 are live.
    for (let i = 0; i < 10; i++) {
      await store.create(tx(i, new Date(now.getTime() + i), i < 5 ? shortLived : longLived));
    }

    // After expiry: one create sweeps all five expired rows and evicts nothing live.
    const later = new Date(shortLived.getTime() + 1);
    await store.create(tx('a', later, longLived));
    for (let i = 5; i < 10; i++) {
      expect(
        await store.countForBinding({ applicationId: 'app', browserBindingHash: `bind-${i}` }),
      ).toBe(1);
    }

    // Fill to capacity with live rows; a flood never throws, it evicts oldest-first.
    for (let i = 0; i < 20; i++) {
      await expect(store.create(tx(`flood-${i}`, later, longLived))).resolves.toBeUndefined();
    }
    expect(
      await store.countForBinding({ applicationId: 'app', browserBindingHash: 'bind-5' }),
    ).toBe(0);
    expect(
      await store.countForBinding({ applicationId: 'app', browserBindingHash: 'bind-flood-19' }),
    ).toBe(1);
    // Evicted transactions cannot be consumed; the newest still can.
    await expect(
      store.consume({
        applicationId: 'app',
        stateHash: 'state-5',
        browserBindingHash: 'bind-5',
        providerId: 'oidc',
        now: later,
      }),
    ).resolves.toBeNull();
    await expect(
      store.consume({
        applicationId: 'app',
        stateHash: 'state-flood-19',
        browserBindingHash: 'bind-flood-19',
        providerId: 'oidc',
        now: later,
      }),
    ).resolves.not.toBeNull();
    expect(await store.deleteExpired(new Date(longLived.getTime() + 1))).toBe(9);
  });

  it("login transaction store at capacity evicts from the heaviest client bucket, never a quiet client's pending login", async () => {
    const store = createMemoryLoginTransactionStore({ maxEntries: 10 });
    const now = new Date('2026-01-01T00:00:00.000Z');
    const expiresAt = new Date(now.getTime() + 600_000);
    const at = (ms: number) => new Date(now.getTime() + ms);
    // Two legitimate users waiting on the IdP, one with no bucket (own bucket).
    await store.create({ ...tx('alice', at(0), expiresAt), clientBucket: 'bucket-alice' });
    await store.create(tx('legacy', at(1), expiresAt));
    // A flood from one bucket, far beyond capacity.
    for (let i = 0; i < 500; i++) {
      await store.create({
        ...tx(`flood-${i}`, at(10 + i), expiresAt),
        clientBucket: 'bucket-bad',
      });
    }
    for (const id of ['alice', 'legacy']) {
      await expect(
        store.consume({
          applicationId: 'app',
          stateHash: `state-${id}`,
          browserBindingHash: `bind-${id}`,
          providerId: 'oidc',
          now: at(1_000),
        }),
      ).resolves.not.toBeNull();
    }
    // The flooder keeps only its newest transactions.
    expect(
      await store.countForBinding({ applicationId: 'app', browserBindingHash: 'bind-flood-0' }),
    ).toBe(0);
    expect(
      await store.countForBinding({ applicationId: 'app', browserBindingHash: 'bind-flood-499' }),
    ).toBe(1);
  });

  it('login transaction store evicts the oldest overall when every bucket holds one', async () => {
    const store = createMemoryLoginTransactionStore({ maxEntries: 3 });
    const now = new Date('2026-01-01T00:00:00.000Z');
    const expiresAt = new Date(now.getTime() + 600_000);
    for (let i = 0; i < 4; i++) {
      await store.create({
        ...tx(i, new Date(now.getTime() + i), expiresAt),
        clientBucket: `bucket-${i}`,
      });
    }
    expect(
      await store.countForBinding({ applicationId: 'app', browserBindingHash: 'bind-0' }),
    ).toBe(0);
    for (const i of [1, 2, 3]) {
      expect(
        await store.countForBinding({ applicationId: 'app', browserBindingHash: `bind-${i}` }),
      ).toBe(1);
    }
  });

  it("session store at capacity gives a newcomer the LRU session of the same application's heaviest user (fair share)", async () => {
    const store = createMemorySessionStore({ maxEntries: 5 });
    const now = new Date('2026-01-01T00:00:00.000Z');
    const expiresAt = new Date(now.getTime() + 60_000);
    const at = (ms: number) => new Date(now.getTime() + ms);
    await store.create(session('m1', 'mallory', at(0), expiresAt));
    await store.create(session('m2', 'mallory', at(1), expiresAt));
    await store.create(session('m3', 'mallory', at(2), expiresAt));
    await store.create(session('a1', 'alice', at(3), expiresAt));
    // Another application's heavy user is never touched.
    await store.create(session('x1', 'mallory', at(4), expiresAt, 'app-other'));
    // Mallory used m1 recently, so m2 is her least recently used session.
    await store.getByIdHash({ applicationId: 'app', sessionIdHash: 'sid-m1' });

    expect(await store.createWithSessionCap?.(session('d1', 'dave', at(10), expiresAt), 5)).toBe(1);
    expect(await store.getByIdHash({ applicationId: 'app', sessionIdHash: 'sid-m2' })).toBeNull();
    expect(
      await store.getByIdHash({ applicationId: 'app', sessionIdHash: 'sid-m1' }),
    ).not.toBeNull();

    await store.create(session('e1', 'erin', at(11), expiresAt));
    expect(await store.countForUser({ applicationId: 'app', userLookup: 'mallory' })).toBe(1);

    // Everyone in `app` now holds one session: the newcomer takes the application's least
    // recently used session (0.3.2 behaviour, scoped to the application).
    await store.getByIdHash({ applicationId: 'app', sessionIdHash: 'sid-d1' });
    await store.create(session('f1', 'frank', at(12), expiresAt));
    expect(await store.getByIdHash({ applicationId: 'app', sessionIdHash: 'sid-a1' })).toBeNull();
    for (const [id, user] of [
      ['m1', 'mallory'],
      ['d1', 'dave'],
      ['e1', 'erin'],
      ['f1', 'frank'],
    ] as const) {
      expect(await store.countForUser({ applicationId: 'app', userLookup: user })).toBe(1);
      expect(
        await store.getByIdHash({ applicationId: 'app', sessionIdHash: `sid-${id}` }),
      ).not.toBeNull();
    }
    expect(
      await store.getByIdHash({ applicationId: 'app-other', sessionIdHash: 'sid-x1' }),
    ).not.toBeNull();
  });

  it("session store fair share never crosses applications: a heavy user elsewhere doesn't make room", async () => {
    const store = createMemorySessionStore({ maxEntries: 3 });
    const now = new Date('2026-01-01T00:00:00.000Z');
    const expiresAt = new Date(now.getTime() + 60_000);
    await store.create(session('b1', 'heavy', now, expiresAt, 'app-b'));
    await store.create(session('b2', 'heavy', now, expiresAt, 'app-b'));
    await store.create(session('a1', 'alice', now, expiresAt, 'app-a'));
    // app-a's own least recently used session makes room; app-b's heavy user is untouched.
    await store.create(session('a2', 'newcomer', now, expiresAt, 'app-a'));
    expect(await store.getByIdHash({ applicationId: 'app-a', sessionIdHash: 'sid-a1' })).toBeNull();
    expect(await store.countForUser({ applicationId: 'app-a', userLookup: 'newcomer' })).toBe(1);
    expect(await store.countForUser({ applicationId: 'app-b', userLookup: 'heavy' })).toBe(2);
  });

  it('session store full of one session per user admits a new login by evicting the LRU session (0.3.2 compat)', async () => {
    const store = createMemorySessionStore({ maxEntries: 3 });
    const now = new Date('2026-01-01T00:00:00.000Z');
    const expiresAt = new Date(now.getTime() + 60_000);
    await store.create(session(1, 'alice', now, expiresAt));
    await store.create(session(2, 'bob', now, expiresAt));
    await store.create(session(3, 'carol', now, expiresAt));
    // Alice is active, so bob holds the least recently used session.
    await store.getByIdHash({ applicationId: 'app', sessionIdHash: 'sid-1' });

    expect(await store.createWithSessionCap?.(session(4, 'dave', now, expiresAt), 5)).toBe(1);
    expect(await store.getByIdHash({ applicationId: 'app', sessionIdHash: 'sid-2' })).toBeNull();
    // Without any reads, the next LRU is the oldest remaining session (carol).
    await store.create(session(5, 'erin', now, expiresAt));
    expect(await store.getByIdHash({ applicationId: 'app', sessionIdHash: 'sid-3' })).toBeNull();
    for (const [i, user] of [
      [1, 'alice'],
      [4, 'dave'],
      [5, 'erin'],
    ] as const) {
      expect(
        await store.getByIdHash({ applicationId: 'app', sessionIdHash: `sid-${i}` }),
      ).not.toBeNull();
      expect(await store.countForUser({ applicationId: 'app', userLookup: user })).toBe(1);
    }
  });

  it("session store admits an application's first login when full of other applications' sessions (0.3.2 parity)", async () => {
    const store = createMemorySessionStore({ maxEntries: 3 });
    const now = new Date('2026-01-01T00:00:00.000Z');
    const expiresAt = new Date(now.getTime() + 60_000);
    await store.create(session(1, 'alice', now, expiresAt, 'app-b'));
    await store.create(session(2, 'bob', now, expiresAt, 'app-b'));
    await store.create(session(3, 'carol', now, expiresAt, 'app-b'));

    // app-a holds nothing: the store-wide oldest session (alice) makes room, as in 0.3.2.
    await store.createWithSessionCap?.(session(4, 'dave', now, expiresAt, 'app-a'), 5);
    expect(await store.countForUser({ applicationId: 'app-a', userLookup: 'dave' })).toBe(1);
    expect(await store.getByIdHash({ applicationId: 'app-b', sessionIdHash: 'sid-1' })).toBeNull();

    // Once app-a holds a session, its next new user evicts within app-a, never app-b again.
    await store.create(session(5, 'erin', now, expiresAt, 'app-a'));
    expect(await store.countForUser({ applicationId: 'app-a', userLookup: 'erin' })).toBe(1);
    expect(await store.countForUser({ applicationId: 'app-a', userLookup: 'dave' })).toBe(0);
    for (const i of [2, 3]) {
      expect(
        await store.getByIdHash({ applicationId: 'app-b', sessionIdHash: `sid-${i}` }),
      ).not.toBeNull();
    }
  });

  it("session store at capacity sweeps expired sessions, then replaces only the same user's oldest session", async () => {
    const store = createMemorySessionStore({ maxEntries: 3 });
    const now = new Date('2026-01-01T00:00:00.000Z');
    await store.create(session(1, 'alice', now, new Date(now.getTime() + 1_000)));
    await store.create(
      session(2, 'alice', new Date(now.getTime() + 1), new Date(now.getTime() + 60_000)),
    );
    await store.create(session(3, 'bob', now, new Date(now.getTime() + 60_000)));

    // Expired alice session is swept; nobody live is evicted.
    const later = new Date(now.getTime() + 2_000);
    const swept = await store.createWithSessionCap?.(
      session(4, 'carol', later, new Date(later.getTime() + 60_000)),
      5,
    );
    expect(swept).toBe(0);
    expect(await store.getByIdHash({ applicationId: 'app', sessionIdHash: 'sid-1' })).toBeNull();

    // Full of live sessions: alice's next login replaces alice's oldest, not bob's or carol's.
    const evicted = await store.createWithSessionCap?.(
      session(5, 'alice', new Date(later.getTime() + 1), new Date(later.getTime() + 60_000)),
      5,
    );
    expect(evicted).toBe(1);
    expect(await store.getByIdHash({ applicationId: 'app', sessionIdHash: 'sid-2' })).toBeNull();
    expect(
      await store.getByIdHash({ applicationId: 'app', sessionIdHash: 'sid-5' }),
    ).not.toBeNull();
    expect(await store.countForUser({ applicationId: 'app', userLookup: 'bob' })).toBe(1);
    expect(await store.countForUser({ applicationId: 'app', userLookup: 'carol' })).toBe(1);
  });

  it('session store enforces the per-user cap before the global cap', async () => {
    const store = createMemorySessionStore({ maxEntries: 100 });
    const now = new Date('2026-01-01T00:00:00.000Z');
    const expiresAt = new Date(now.getTime() + 60_000);
    let evicted = 0;
    for (let i = 0; i < 10; i++) {
      evicted +=
        (await store.createWithSessionCap?.(
          session(i, 'alice', new Date(now.getTime() + i), expiresAt),
          3,
        )) ?? 0;
    }
    expect(evicted).toBe(7);
    expect(await store.countForUser({ applicationId: 'app', userLookup: 'alice' })).toBe(3);
    expect(
      await store.getByIdHash({ applicationId: 'app', sessionIdHash: 'sid-9' }),
    ).not.toBeNull();
    expect(await store.getByIdHash({ applicationId: 'app', sessionIdHash: 'sid-6' })).toBeNull();
  });

  it('session store under capacity pressure isolates applications sharing one store', async () => {
    const store = createMemorySessionStore({ maxEntries: 4 });
    const now = new Date('2026-01-01T00:00:00.000Z');
    const expiresAt = new Date(now.getTime() + 60_000);
    await store.create(session('a1', 'shared-user', now, expiresAt, 'app-a'));
    await store.create(session('a2', 'other', now, expiresAt, 'app-a'));
    await store.create(session('b1', 'shared-user', now, expiresAt, 'app-b'));
    await store.create(session('b2', 'other', now, expiresAt, 'app-b'));

    // Same user lookup in app-a replaces only app-a's own session for that user.
    await store.createWithSessionCap?.(
      session('a3', 'shared-user', new Date(now.getTime() + 1), expiresAt, 'app-a'),
      5,
    );
    expect(await store.getByIdHash({ applicationId: 'app-a', sessionIdHash: 'sid-a1' })).toBeNull();

    // Flood of new users in app-a: app-a evicts only its own sessions, app-b untouched.
    for (let i = 0; i < 20; i++) {
      await store.createWithSessionCap?.(
        session(`af-${i}`, `flood-${i}`, now, expiresAt, 'app-a'),
        5,
      );
    }
    expect(
      await store.getByIdHash({ applicationId: 'app-a', sessionIdHash: 'sid-af-19' }),
    ).not.toBeNull();
    expect(await store.getByIdHash({ applicationId: 'app-a', sessionIdHash: 'sid-a3' })).toBeNull();
    expect(
      await store.getByIdHash({ applicationId: 'app-b', sessionIdHash: 'sid-b1' }),
    ).not.toBeNull();
    expect(
      await store.getByIdHash({ applicationId: 'app-b', sessionIdHash: 'sid-b2' }),
    ).not.toBeNull();
    expect(await store.countForUser({ applicationId: 'app-b', userLookup: 'shared-user' })).toBe(1);
  });

  it('sweeps a short-TTL session inserted after long-TTL sessions before evicting any live entry', async () => {
    const store = createMemorySessionStore({ maxEntries: 3 });
    const t0 = new Date('2026-01-01T00:00:00.000Z');
    const longExpiry = new Date(t0.getTime() + 3_600_000);
    const shortExpiry = new Date(t0.getTime() + 1_000);

    // Insert long-TTL sessions first, then a short-TTL session last.
    await store.create(session('long-1', 'alice', t0, longExpiry));
    await store.create(session('long-2', 'bob', new Date(t0.getTime() + 1), longExpiry));
    await store.create(session('short-3', 'carol', new Date(t0.getTime() + 2), shortExpiry));

    // Advance past shortExpiry while long-TTL sessions are still live.
    const tAfterShort = new Date(t0.getTime() + 2_000);
    const evicted = await store.createWithSessionCap?.(
      session('new-4', 'dave', tAfterShort, longExpiry),
      5,
    );
    expect(evicted).toBe(0);
    expect(
      await store.getByIdHash({ applicationId: 'app', sessionIdHash: 'sid-short-3' }),
    ).toBeNull();
    // Both long-TTL sessions must remain intact.
    expect(
      await store.getByIdHash({ applicationId: 'app', sessionIdHash: 'sid-long-1' }),
    ).not.toBeNull();
    expect(
      await store.getByIdHash({ applicationId: 'app', sessionIdHash: 'sid-long-2' }),
    ).not.toBeNull();
    expect(
      await store.getByIdHash({ applicationId: 'app', sessionIdHash: 'sid-new-4' }),
    ).not.toBeNull();
  });

  it('refreshes minExpiresAt accurately when earliest-expiring sessions are deleted before expiry', async () => {
    const store = createMemorySessionStore({ maxEntries: 3 });
    const t0 = new Date('2026-01-01T00:00:00.000Z');
    const t1s = new Date(t0.getTime() + 1_000);
    const t5s = new Date(t0.getTime() + 5_000);
    const t60s = new Date(t0.getTime() + 60_000);

    await store.create(session('s1', 'alice', t0, t1s));
    await store.create(session('s2', 'bob', t0, t5s));
    await store.create(session('s3', 'carol', t0, t60s));

    // Explicitly delete the earliest-expiring entry (s1) before t1s.
    expect(await store.deleteByIdHash({ applicationId: 'app', sessionIdHash: 'sid-s1' })).toBe(
      true,
    );
    // Refill to capacity with a 60s entry.
    await store.create(session('s4', 'dave', t0, t60s));

    // At t=2s: nothing is expired yet (s1 was deleted, s2 expires at 5s), so deleteExpired sweeps 0 entries and refreshes minExpiresAt to 5s.
    const t2s = new Date(t0.getTime() + 2_000);
    expect(await store.deleteExpired(t2s)).toBe(0);
    // At t=6s: s2 is now expired and must be swept cleanly.
    const t6s = new Date(t0.getTime() + 6_000);
    expect(await store.deleteExpired(t6s)).toBe(1);
    expect(await store.getByIdHash({ applicationId: 'app', sessionIdHash: 'sid-s2' })).toBeNull();
    expect(
      await store.getByIdHash({ applicationId: 'app', sessionIdHash: 'sid-s3' }),
    ).not.toBeNull();
    expect(
      await store.getByIdHash({ applicationId: 'app', sessionIdHash: 'sid-s4' }),
    ).not.toBeNull();
  });

  it('handles 10k-entry capacity churn stress without losing eviction order or expiry accuracy', async () => {
    const cap = 10_000;
    const churn = 500;
    const store = createMemorySessionStore({ maxEntries: cap });
    const t0 = new Date('2026-01-01T00:00:00.000Z');
    const exp = new Date(t0.getTime() + 3_600_000);

    for (let i = 0; i < cap; i++) {
      await store.create(session(`init-${i}`, `user-${i}`, t0, exp));
    }

    for (let i = 0; i < churn; i++) {
      const evicted = await store.createWithSessionCap?.(
        session(`new-${i}`, `new-user-${i}`, t0, exp),
        5,
      );
      expect(evicted).toBe(1);
    }

    // Oldest `churn` entries were evicted in FIFO/LRU order; entry `churn` and newest survive.
    expect(
      await store.getByIdHash({ applicationId: 'app', sessionIdHash: 'sid-init-0' }),
    ).toBeNull();
    expect(
      await store.getByIdHash({
        applicationId: 'app',
        sessionIdHash: `sid-init-${churn - 1}`,
      }),
    ).toBeNull();
    expect(
      await store.getByIdHash({ applicationId: 'app', sessionIdHash: `sid-init-${churn}` }),
    ).not.toBeNull();
    expect(
      await store.getByIdHash({ applicationId: 'app', sessionIdHash: `sid-new-${churn - 1}` }),
    ).not.toBeNull();

    // Advancing clock past expiry sweeps all 10,000 entries in one pass.
    expect(await store.deleteExpired(new Date(exp.getTime() + 1))).toBe(cap);
    expect(
      await store.getByIdHash({ applicationId: 'app', sessionIdHash: `sid-new-${churn - 1}` }),
    ).toBeNull();
  });

  it('defensively clones Date fields on insert and read so external expiresAt mutations cannot invalidate minExpiresAt', async () => {
    const store = createMemorySessionStore({ maxEntries: 2 });
    const t0 = new Date('2026-01-01T00:00:00.000Z');
    const s1Created = new Date(t0.getTime());
    const s1Expires = new Date(t0.getTime() + 60_000);
    const s2Expires = new Date(t0.getTime() + 60_000);

    await store.create(session('s1', 'alice', s1Created, s1Expires));
    await store.create(session('s2', 'bob', new Date(t0.getTime() + 1), s2Expires));

    // Mutate the original insertion Date arguments to shorten s1's expiry to t0+1s.
    s1Expires.setTime(t0.getTime() + 1_000);
    s1Created.setTime(t0.getTime() + 999_999);

    const fetched = await store.getByIdHash({ applicationId: 'app', sessionIdHash: 'sid-s1' });
    expect(fetched).not.toBeNull();
    expect(fetched?.expiresAt.getTime()).toBe(t0.getTime() + 60_000);
    expect(fetched?.createdAt.getTime()).toBe(t0.getTime());

    // Mutate the returned record's Date fields and scalar properties.
    if (fetched) {
      fetched.expiresAt.setTime(t0.getTime() + 1_000);
      fetched.createdAt.setTime(t0.getTime() + 999_999);
      fetched.userLookup = 'tampered';
    }

    // Stored record and minExpiresAt remain intact.
    const refetched = await store.getByIdHash({ applicationId: 'app', sessionIdHash: 'sid-s1' });
    expect(refetched?.expiresAt.getTime()).toBe(t0.getTime() + 60_000);
    expect(refetched?.createdAt.getTime()).toBe(t0.getTime());
    expect(refetched?.userLookup).toBe('alice');

    // At t0+2s neither session has expired, and minExpiresAt stays consistent with stored rows.
    expect(await store.deleteExpired(new Date(t0.getTime() + 2_000))).toBe(0);
    expect(await store.deleteExpired(new Date(t0.getTime() + 60_000))).toBe(2);
  });
});
