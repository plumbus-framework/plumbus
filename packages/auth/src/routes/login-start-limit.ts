import { BlockList, isIPv4, isIPv6 } from 'node:net';

/** Normalized login-start limiter settings (`transactions.loginStartLimit`). */
export interface LoginStartLimitSettings {
  /** Login starts allowed per client key (and per aggregate prefix) per window. */
  max: number;
  windowMs: number;
  /** Upper bound on exact client keys tracked at once. */
  maxTrackedClients: number;
  /** Login starts allowed per window in the shared overflow bucket. */
  overflowMax: number;
  /** Limit loopback/private client addresses too (default false: never limited). */
  limitPrivateClients?: boolean;
}

/** Key of the shared bucket used once the client and aggregate tables are full. */
export const LOGIN_START_OVERFLOW_BUCKET = 'overflow';

export type LoginStartDecision =
  | { allowed: true; bucket: string }
  | { allowed: false; bucket: string; retryAfterSeconds: number };

/**
 * A client as seen by the limiter: its exact key (IPv4 address or IPv6 /64) and, for
 * IPv6, the /48 prefix that new keys are aggregated into when the table is full.
 */
export interface LoginStartClient {
  key: string;
  parentKey?: string;
}

export interface LoginStartLimiter {
  take(client: LoginStartClient, nowMs: number): LoginStartDecision;
  /** Number of exact and aggregate keys currently tracked (for tests and diagnostics). */
  size(): number;
}

interface Window {
  windowStart: number;
  count: number;
}

/**
 * A bounded table of fixed windows. Windows are inserted when they start, so the Map is
 * ordered by window start and stale windows are dropped from the front in O(dropped).
 * A live window is never dropped to admit a new key.
 */
function createWindowTable(capacity: number, windowMs: number) {
  const windows = new Map<string, Window>();
  return {
    getLive(key: string, nowMs: number): Window | undefined {
      const window = windows.get(key);
      if (window && nowMs - window.windowStart >= windowMs) {
        windows.delete(key);
        return undefined;
      }
      return window;
    },
    tryInsert(key: string, nowMs: number): Window | undefined {
      if (windows.size >= capacity) {
        for (const [staleKey, window] of windows) {
          if (nowMs - window.windowStart < windowMs) break;
          windows.delete(staleKey);
        }
        if (windows.size >= capacity) return undefined;
      }
      const window = { windowStart: nowMs, count: 0 };
      windows.set(key, window);
      return window;
    },
    size(): number {
      return windows.size;
    },
  };
}

/** Aggregate (/48) table size: a tenth of the client table, at least 16 prefixes. */
export function aggregateCapacity(maxTrackedClients: number): number {
  return Math.max(16, Math.ceil(maxTrackedClients / 10));
}

/**
 * Fixed-window limiter for `GET /auth/login[/:provider]`, checked before a login
 * transaction is created. Memory is bounded by `maxTrackedClients` exact keys plus
 * `aggregateCapacity(maxTrackedClients)` /48 prefixes plus one overflow window.
 *
 * Live windows are never evicted, so churning through fresh addresses cannot reset
 * anybody's counter. When the client table is full of live windows, a new key is
 * charged to a coarser bucket instead:
 *
 * - IPv6 /64 → its /48 prefix (limit `max`; sticky — while the /48 window is live,
 *   every untracked /64 in it keeps charging the /48, even if client slots free up);
 * - then (IPv4, unknown, or the /48 table also full) → one shared overflow bucket with
 *   its own `overflowMax` quota.
 *
 * Clients already tracked keep their own window and are unaffected by the flood.
 */
export function createLoginStartLimiter(settings: LoginStartLimitSettings): LoginStartLimiter {
  const clients = createWindowTable(settings.maxTrackedClients, settings.windowMs);
  const aggregates = createWindowTable(
    aggregateCapacity(settings.maxTrackedClients),
    settings.windowMs,
  );
  let overflow: Window = { windowStart: Number.NEGATIVE_INFINITY, count: 0 };

  function charge(window: Window, limit: number, bucket: string, nowMs: number) {
    if (window.count >= limit) {
      const remainingMs = Math.max(0, window.windowStart + settings.windowMs - nowMs);
      return {
        allowed: false as const,
        bucket,
        retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)),
      };
    }
    window.count += 1;
    return { allowed: true as const, bucket };
  }

  return {
    take(client, nowMs) {
      const own = clients.getLive(client.key, nowMs);
      if (own) return charge(own, settings.max, client.key, nowMs);

      const parent = client.parentKey;
      const liveAggregate = parent ? aggregates.getLive(parent, nowMs) : undefined;
      if (parent && liveAggregate) return charge(liveAggregate, settings.max, parent, nowMs);

      const inserted = clients.tryInsert(client.key, nowMs);
      if (inserted) return charge(inserted, settings.max, client.key, nowMs);

      const aggregate = parent ? aggregates.tryInsert(parent, nowMs) : undefined;
      if (parent && aggregate) return charge(aggregate, settings.max, parent, nowMs);

      if (nowMs - overflow.windowStart >= settings.windowMs) {
        overflow = { windowStart: nowMs, count: 0 };
      }
      return charge(overflow, settings.overflowMax, LOGIN_START_OVERFLOW_BUCKET, nowMs);
    },
    size() {
      return clients.size() + aggregates.size();
    },
  };
}

function ipv4ToGroups(address: string): number[] {
  const octets = address.split('.').map((part) => Number.parseInt(part, 10));
  const [a = 0, b = 0, c = 0, d = 0] = octets;
  return [(a << 8) | b, (c << 8) | d];
}

function ipv6Groups(address: string): number[] {
  const parse = (part: string): number[] =>
    part === ''
      ? []
      : part
          .split(':')
          .flatMap((group) =>
            group.includes('.') ? ipv4ToGroups(group) : [Number.parseInt(group, 16)],
          );
  const doubleColon = address.indexOf('::');
  if (doubleColon === -1) {
    return parse(address);
  }
  const head = parse(address.slice(0, doubleColon));
  const tail = parse(address.slice(doubleColon + 2));
  const fill = Math.max(0, 8 - head.length - tail.length);
  return [...head, ...new Array<number>(fill).fill(0), ...tail];
}

type ParsedIp = { family: 4; address: string } | { family: 6; groups: number[] };

/** Parses an IP literal; IPv4-mapped IPv6 is returned as IPv4 and zone ids are dropped. */
function parseIp(ip: string | undefined): ParsedIp | undefined {
  if (!ip) return undefined;
  if (isIPv4(ip)) return { family: 4, address: ip };
  const zoneless = ip.split('%')[0] ?? ip;
  if (!isIPv6(zoneless)) return undefined;
  const groups = ipv6Groups(zoneless.toLowerCase());
  if (groups.length !== 8) return undefined;
  const isMapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
  if (isMapped) {
    const hi = groups[6] ?? 0;
    const lo = groups[7] ?? 0;
    return { family: 4, address: `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}` };
  }
  return { family: 6, groups };
}

function ipv6Prefix(groups: number[], count: number, bits: number): string {
  return `ipv6:${groups
    .slice(0, count)
    .map((g) => g.toString(16))
    .join(':')}::/${bits}`;
}

/**
 * Network identity of a login-start client, derived from Fastify's `request.ip`.
 *
 * `request.ip` honours the Fastify `trustProxy` setting: behind a proxy or load balancer,
 * configure `trustProxy` (Plumbus: `ServerConfig.trustProxy` / `TRUST_PROXY`) or every
 * client shares the proxy's address and therefore one quota.
 *
 * - `key`: IPv4 (and IPv4-mapped IPv6) addresses key on the full address; other IPv6
 *   addresses key on their /64, because one subscriber is routinely given a whole /64.
 * - `parentKey`: for IPv6, the /48 a site is commonly assigned. The limiter charges it
 *   when its client table is full.
 * - `fairnessBucket`: the group a pending login transaction is recorded under, so a full
 *   transaction store evicts from the client holding the most (IPv4 address, IPv6 /48).
 */
export function loginStartClient(
  ip: string | undefined,
): LoginStartClient & { fairnessBucket: string } {
  const parsed = parseIp(ip);
  if (!parsed) return { key: 'unknown', fairnessBucket: 'unknown' };
  if (parsed.family === 4) {
    const key = `ipv4:${parsed.address}`;
    return { key, fairnessBucket: key };
  }
  const parentKey = ipv6Prefix(parsed.groups, 3, 48);
  return { key: ipv6Prefix(parsed.groups, 4, 64), parentKey, fairnessBucket: parentKey };
}

/** Exact limiter key for an address (IPv4 address or IPv6 /64). */
export function loginStartClientKey(ip: string | undefined): string {
  return loginStartClient(ip).key;
}

const NON_PUBLIC_ADDRESSES = (() => {
  const list = new BlockList();
  list.addSubnet('127.0.0.0', 8, 'ipv4'); // loopback
  list.addSubnet('10.0.0.0', 8, 'ipv4'); // RFC 1918
  list.addSubnet('172.16.0.0', 12, 'ipv4'); // RFC 1918
  list.addSubnet('192.168.0.0', 16, 'ipv4'); // RFC 1918
  list.addSubnet('100.64.0.0', 10, 'ipv4'); // RFC 6598 shared (CGNAT / cloud LB ranges)
  list.addSubnet('169.254.0.0', 16, 'ipv4'); // link-local
  list.addAddress('::1', 'ipv6'); // loopback
  list.addSubnet('fc00::', 7, 'ipv6'); // unique local
  list.addSubnet('fe80::', 10, 'ipv6'); // link-local
  return list;
})();

/**
 * True for loopback, private (RFC 1918 / unique-local), shared (RFC 6598) and link-local
 * IP literals — addresses a proxy or load balancer typically connects from.
 */
export function isLoopbackOrPrivateIp(ip: string | undefined): boolean {
  const parsed = parseIp(ip);
  if (!parsed) return false;
  if (parsed.family === 4) return NON_PUBLIC_ADDRESSES.check(parsed.address, 'ipv4');
  const zoneless = (ip ?? '').split('%')[0] ?? '';
  return NON_PUBLIC_ADDRESSES.check(zoneless, 'ipv6');
}
