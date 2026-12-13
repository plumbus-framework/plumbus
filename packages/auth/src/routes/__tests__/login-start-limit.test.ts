import { describe, expect, it } from 'vitest';
import {
  aggregateCapacity,
  createLoginStartLimiter,
  isLoopbackOrPrivateIp,
  LOGIN_START_OVERFLOW_BUCKET,
  loginStartClient,
  loginStartClientKey,
} from '../login-start-limit.js';

describe('loginStartClientKey', () => {
  it.each([
    ['203.0.113.7', 'ipv4:203.0.113.7'],
    ['::ffff:203.0.113.7', 'ipv4:203.0.113.7'],
    ['::ffff:cb00:7107', 'ipv4:203.0.113.7'],
    ['2001:db8:1:2::1', 'ipv6:2001:db8:1:2::/64'],
    ['2001:DB8:1:2:ffff:ffff:ffff:ffff', 'ipv6:2001:db8:1:2::/64'],
    ['2001:0db8:0001:0002:0000:0000:0000:0001', 'ipv6:2001:db8:1:2::/64'],
    ['fe80::1%eth0', 'ipv6:fe80:0:0:0::/64'],
    ['::1', 'ipv6:0:0:0:0::/64'],
    [undefined, 'unknown'],
    ['', 'unknown'],
    ['not-an-ip', 'unknown'],
  ])('%j -> %s', (ip, key) => {
    expect(loginStartClientKey(ip)).toBe(key);
  });

  it('groups IPv6 under its /48 (parent key and fairness bucket); IPv4 is its own bucket', () => {
    expect(loginStartClient('2001:db8:1:2::1')).toEqual({
      key: 'ipv6:2001:db8:1:2::/64',
      parentKey: 'ipv6:2001:db8:1::/48',
      fairnessBucket: 'ipv6:2001:db8:1::/48',
    });
    expect(loginStartClient('2001:db8:1:ffff::9').parentKey).toBe('ipv6:2001:db8:1::/48');
    expect(loginStartClient('203.0.113.7')).toEqual({
      key: 'ipv4:203.0.113.7',
      fairnessBucket: 'ipv4:203.0.113.7',
    });
    expect(loginStartClient(undefined)).toEqual({ key: 'unknown', fairnessBucket: 'unknown' });
  });
});

describe('isLoopbackOrPrivateIp', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '100.64.0.1',
    '169.254.1.1',
    '::1',
    '::ffff:10.0.0.1',
    'fd00::1',
    'fe80::1%eth0',
  ])('%s is loopback/private', (ip) => {
    expect(isLoopbackOrPrivateIp(ip)).toBe(true);
  });

  it.each([
    '203.0.113.7',
    '172.32.0.1',
    '8.8.8.8',
    '2001:db8::1',
    '::ffff:8.8.8.8',
    '',
    undefined,
    'not-an-ip',
  ])('%j is not', (ip) => {
    expect(isLoopbackOrPrivateIp(ip)).toBe(false);
  });
});

const v4 = (ip: string) => loginStartClient(ip);

describe('createLoginStartLimiter', () => {
  it('allows max starts per window, then reports Retry-After until the window resets', () => {
    const limiter = createLoginStartLimiter({
      max: 3,
      windowMs: 10_000,
      maxTrackedClients: 100,
      overflowMax: 30,
    });
    const a = v4('192.0.2.1');
    expect(limiter.take(a, 0)).toEqual({ allowed: true, bucket: a.key });
    expect(limiter.take(a, 1)).toMatchObject({ allowed: true });
    expect(limiter.take(a, 2)).toMatchObject({ allowed: true });
    expect(limiter.take(a, 2_500)).toEqual({
      allowed: false,
      bucket: a.key,
      retryAfterSeconds: 8,
    });
    expect(limiter.take(v4('192.0.2.2'), 2_500)).toMatchObject({ allowed: true });
    expect(limiter.take(a, 10_000)).toMatchObject({ allowed: true });
  });

  it('drops stale windows to admit new clients, and is bounded', () => {
    const limiter = createLoginStartLimiter({
      max: 1,
      windowMs: 1_000,
      maxTrackedClients: 100,
      overflowMax: 10,
    });
    for (let i = 0; i < 10_000; i++) {
      // 10 new clients per ms window slice: stale windows are reclaimed as time passes.
      const client = v4(`198.51.${Math.floor(i / 250) % 250}.${i % 250}`);
      limiter.take(client, Math.floor(i * 10));
      expect(limiter.size()).toBeLessThanOrEqual(100 + aggregateCapacity(100));
    }
  });

  it('never evicts a live window: a full table of fresh IPv4 keys cannot reset a limited client', () => {
    const limiter = createLoginStartLimiter({
      max: 2,
      windowMs: 60_000,
      maxTrackedClients: 100,
      overflowMax: 20,
    });
    const victimOfOwnLimit = v4('192.0.2.50');
    limiter.take(victimOfOwnLimit, 0);
    limiter.take(victimOfOwnLimit, 0);
    expect(limiter.take(victimOfOwnLimit, 0)).toMatchObject({ allowed: false });

    // 5000 distinct IPv4 addresses inside one window.
    let overflowAllowed = 0;
    for (let i = 0; i < 5_000; i++) {
      const decision = limiter.take(v4(`198.18.${Math.floor(i / 250)}.${i % 250}`), 1);
      if (decision.bucket === LOGIN_START_OVERFLOW_BUCKET && decision.allowed) overflowAllowed++;
    }
    expect(overflowAllowed).toBe(20);
    expect(limiter.size()).toBeLessThanOrEqual(100);
    // The limited client is still limited, on its own key.
    expect(limiter.take(victimOfOwnLimit, 2)).toMatchObject({
      allowed: false,
      bucket: victimOfOwnLimit.key,
    });
  });

  it('a /48 rotating through 65,536 /64s keeps the limiter effective', () => {
    const settings = { max: 5, windowMs: 60_000, maxTrackedClients: 1_000, overflowMax: 50 };
    const limiter = createLoginStartLimiter(settings);

    // Clients tracked before the flood: one already over its limit, one with quota left.
    const limitedV6 = loginStartClient('2001:db8:aaaa:1::1');
    for (let i = 0; i < 5; i++) limiter.take(limitedV6, 0);
    expect(limiter.take(limitedV6, 0)).toMatchObject({ allowed: false });
    const legitV4 = v4('192.0.2.10');
    limiter.take(legitV4, 0);

    // Attacker: one request from every /64 of 2001:db8:bad::/48, all in one window.
    let allowed = 0;
    for (let i = 0; i < 65_536; i++) {
      const decision = limiter.take(loginStartClient(`2001:db8:bad:${i.toString(16)}::1`), 10);
      if (decision.allowed) allowed++;
    }
    // At most one start per free client slot, plus one /48 quota once the table is full.
    expect(allowed).toBeLessThanOrEqual(settings.maxTrackedClients + settings.max);
    expect(limiter.size()).toBeLessThanOrEqual(
      settings.maxTrackedClients + aggregateCapacity(settings.maxTrackedClients),
    );
    // Further rotation inside the /48 is refused on the /48 aggregate.
    expect(limiter.take(loginStartClient('2001:db8:bad:ffff::2'), 20)).toMatchObject({
      allowed: false,
      bucket: 'ipv6:2001:db8:bad::/48',
    });

    // Counters were never reset by the churn.
    expect(limiter.take(limitedV6, 20)).toMatchObject({ allowed: false, bucket: limitedV6.key });
    for (let i = 0; i < 4; i++) {
      expect(limiter.take(legitV4, 20)).toMatchObject({ allowed: true, bucket: legitV4.key });
    }
    expect(limiter.take(legitV4, 20)).toMatchObject({ allowed: false });

    // A new IPv4 client arriving during the flood uses the overflow bucket, which the
    // /48 attacker never touched.
    expect(limiter.take(v4('203.0.113.99'), 20)).toEqual({
      allowed: true,
      bucket: LOGIN_START_OVERFLOW_BUCKET,
    });

    // After the window everything starts fresh.
    expect(limiter.take(limitedV6, 60_001)).toMatchObject({ allowed: true });
  });

  it('many /48s fill the aggregate table, then share one bounded overflow quota', () => {
    const settings = { max: 3, windowMs: 60_000, maxTrackedClients: 100, overflowMax: 7 };
    const limiter = createLoginStartLimiter(settings);
    let allowed = 0;
    for (let site = 0; site < 500; site++) {
      for (let subnet = 0; subnet < 4; subnet++) {
        const ip = `2001:db8:${site.toString(16)}:${subnet.toString(16)}::1`;
        if (limiter.take(loginStartClient(ip), 1).allowed) allowed++;
      }
    }
    const aggregates = aggregateCapacity(settings.maxTrackedClients);
    expect(allowed).toBeLessThanOrEqual(
      settings.maxTrackedClients + aggregates * settings.max + settings.overflowMax,
    );
    expect(limiter.size()).toBeLessThanOrEqual(settings.maxTrackedClients + aggregates);
    expect(limiter.take(v4('203.0.113.5'), 2)).toMatchObject({
      allowed: false,
      bucket: LOGIN_START_OVERFLOW_BUCKET,
    });
  });
});
