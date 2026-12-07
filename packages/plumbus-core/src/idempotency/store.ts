import { createHash } from 'node:crypto';
import { getCanonicalCapabilityName } from '../execution/canonical-name.js';

/** Who made an idempotent call. Keys are scoped to this principal. */
export interface IdempotencyPrincipal {
  userId?: string;
  tenantId?: string;
}

/** A completed idempotent call: the input hash, the stored result and its owner. */
export interface IdempotencyRecord {
  payloadHash: string;
  result: unknown;
  principal: IdempotencyPrincipal;
  /** Epoch milliseconds after which the record no longer replays. */
  expiresAt?: number;
  /** Correlation ID of the call that produced the result (when the store keeps it). */
  correlationId?: string;
}

/**
 * Result of {@link IdempotencyStore.claim}:
 * - `new` — the caller owns the key and must `complete` or `abort` it. `leaseToken`
 *   identifies this claim; pass it back to `complete`/`abort` so a holder whose claim was
 *   taken over (its lease expired) cannot complete or release the new owner's claim.
 *   Stores that never hand a claim to another caller may omit it.
 * - `replay` — a completed record exists; return its result.
 * - `conflict` — the key was used with a different input or principal.
 * - `in-flight` — another call holds the key; `wait` settles with its record, or rejects
 *   with `IdempotencyAbortedError` (that call failed) or `IdempotencyInProgressError`
 *   (gave up waiting).
 */
export type IdempotencyClaimResult =
  | { status: 'new'; leaseToken?: string }
  | { status: 'replay'; record: IdempotencyRecord }
  | { status: 'conflict'; reason: 'principal' | 'payload' }
  | { status: 'in-flight'; wait: Promise<IdempotencyRecord> };

export interface IdempotencyStoreOptions {
  /** Entry TTL in milliseconds; applied when a request completes successfully. */
  ttlMs?: number;
}

export interface IdempotencyAbortOptions {
  /**
   * The `leaseToken` from the `new` claim. When given, the store only releases the claim
   * that token identifies; a stale holder's abort is a no-op.
   */
  leaseToken?: string;
}

export interface IdempotencyCompleteOptions
  extends IdempotencyStoreOptions,
    IdempotencyAbortOptions {
  /** Correlation ID of the call that produced the result; replays audit under it. */
  correlationId?: string;
}

/** Storage contract shared by HTTP (`@plumbus/api`), MCP and in-process idempotent calls. */
export interface IdempotencyStore {
  claim(
    key: string,
    payloadHash: string,
    principal: IdempotencyPrincipal,
    options?: IdempotencyStoreOptions,
  ): Promise<IdempotencyClaimResult>;
  complete(key: string, result: unknown, options?: IdempotencyCompleteOptions): Promise<void>;
  abort(key: string, options?: IdempotencyAbortOptions): Promise<void>;
}

const TTL_MULTIPLIERS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/** Parse idempotency TTL strings such as `24h`, `30m`, `45s` or `7d` into milliseconds. */
export function parseIdempotencyTtl(ttl: string): number | undefined {
  const match = /^(\d+)([smhd])$/.exec(ttl.trim());
  if (match === null) {
    return undefined;
  }
  const value = Number(match[1]);
  const unit = match[2];
  if (unit === undefined) {
    return undefined;
  }
  const multiplier = TTL_MULTIPLIERS[unit];
  if (multiplier === undefined) {
    return undefined;
  }
  return value * multiplier;
}

/**
 * Store key for one idempotent call: canonical capability name, tenant ID, user ID and
 * the caller's key. The same key from another user, tenant or capability never collides;
 * the same key over HTTP, MCP or `ctx.capabilities.invoke` does.
 */
export function buildIdempotencyStoreKey(
  capability: string | { domain: string; name: string },
  principal: IdempotencyPrincipal,
  idempotencyKey: string,
): string {
  const name = typeof capability === 'string' ? capability : getCanonicalCapabilityName(capability);
  const tenantPart = principal.tenantId ?? '';
  const userPart = principal.userId ?? '';
  return `${name}:${tenantPart}:${userPart}:${idempotencyKey}`;
}

export function principalsMatch(a: IdempotencyPrincipal, b: IdempotencyPrincipal): boolean {
  return a.userId === b.userId && a.tenantId === b.tenantId;
}

/** True when neither userId nor tenantId is set (anonymous `::` principal). */
export function isAnonymousIdempotencyPrincipal(principal: IdempotencyPrincipal): boolean {
  return principal.userId === undefined && principal.tenantId === undefined;
}

/**
 * Plain-object keys starting with `$` get one more `$`, so a plain object can never look like
 * a tagged value (`{ "$date": … }`, `{ "$bigint": … }`, …). The mapping is one-to-one.
 */
function escapeKey(key: string): string {
  return key.startsWith('$') ? `$${key}` : key;
}

function sortByJson(entries: unknown[]): unknown[] {
  return entries
    .map((entry) => ({ entry, json: JSON.stringify(entry) ?? '' }))
    .sort((a, b) => (a.json < b.json ? -1 : a.json > b.json ? 1 : 0))
    .map(({ entry }) => entry);
}

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

function canonicalize(value: unknown, ancestors: Set<object>): unknown {
  if (typeof value === 'bigint') {
    return { $bigint: value.toString() };
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    return { $number: String(value) };
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (value instanceof Date) {
    const time = value.getTime();
    return { $date: Number.isNaN(time) ? null : value.toISOString() };
  }
  if (ancestors.has(value)) {
    throw new TypeError('Idempotency payload contains a circular reference');
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => canonicalize(item, ancestors));
    }
    if (value instanceof Map) {
      return {
        $map: sortByJson(
          [...value.entries()].map(([k, v]) => [
            canonicalize(k, ancestors),
            canonicalize(v, ancestors),
          ]),
        ),
      };
    }
    if (value instanceof Set) {
      return { $set: sortByJson([...value].map((item) => canonicalize(item, ancestors))) };
    }
    if (!isPlainObject(value)) {
      const toJSON = (value as { toJSON?: unknown }).toJSON;
      if (typeof toJSON === 'function') {
        return canonicalize(toJSON.call(value), ancestors);
      }
    }
    const obj = value as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      result[escapeKey(key)] = canonicalize(obj[key], ancestors);
    }
    return result;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Stable JSON serialization with sorted object keys. Values JSON cannot represent are tagged
 * so they still count: a Date becomes `{ "$date": iso }` (`null` when invalid), a bigint
 * `{ "$bigint": "123" }`, a Map or Set its sorted entries (`$map`, `$set`), and a non-finite
 * number `{ "$number": "NaN" }`. Plain-object keys starting with `$` are escaped with one more
 * `$`, so tagged values never collide with plain data. Other class instances use `toJSON()`
 * when they have it. Throws a `TypeError` on a circular reference.
 */
export function canonicalIdempotencyJson(payload: unknown): string {
  return JSON.stringify(canonicalize(payload, new Set())) ?? 'undefined';
}

/**
 * SHA-256 hex digest of the canonical JSON of `payload` (object key order does not matter;
 * see {@link canonicalIdempotencyJson}). Throws a `TypeError` on a circular reference.
 */
export function hashIdempotencyPayload(payload: unknown): string {
  return createHash('sha256').update(canonicalIdempotencyJson(payload)).digest('hex');
}
