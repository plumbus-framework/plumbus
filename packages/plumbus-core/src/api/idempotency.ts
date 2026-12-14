import { createHash } from 'node:crypto';
import {
  createInMemoryIdempotencyStore,
  DEFAULT_IN_MEMORY_IDEMPOTENCY_MAX_ENTRIES,
  DEFAULT_IN_MEMORY_IDEMPOTENCY_TTL_MS,
  IdempotencyAbortedError,
  type IdempotencyClaimResult,
  type IdempotencyPrincipal,
  type IdempotencyRecord,
  type IdempotencyStore,
  type IdempotencyStoreOptions,
  type InMemoryIdempotencyStoreOptions,
  parseIdempotencyTtl,
} from '../idempotency/index.js';

export {
  createInMemoryIdempotencyStore,
  DEFAULT_IN_MEMORY_IDEMPOTENCY_MAX_ENTRIES,
  DEFAULT_IN_MEMORY_IDEMPOTENCY_TTL_MS,
  IdempotencyAbortedError,
  type IdempotencyClaimResult,
  type IdempotencyPrincipal,
  type IdempotencyRecord,
  type IdempotencyStore,
  type IdempotencyStoreOptions,
  type InMemoryIdempotencyStoreOptions,
  parseIdempotencyTtl,
};

export function buildIdempotencyStoreKey(
  operationId: string,
  principal: IdempotencyPrincipal,
  idempotencyKey: string,
): string {
  const tenantPart = principal.tenantId ?? '';
  const userPart = principal.userId ?? '';
  return `${operationId}:${tenantPart}:${userPart}:${idempotencyKey}`;
}

export function principalsMatch(a: IdempotencyPrincipal, b: IdempotencyPrincipal): boolean {
  return a.userId === b.userId && a.tenantId === b.tenantId;
}

/** True when neither userId nor tenantId is set (anonymous `::` principal). */
export function isAnonymousIdempotencyPrincipal(principal: IdempotencyPrincipal): boolean {
  return principal.userId === undefined && principal.tenantId === undefined;
}

/**
 * How deep a payload may nest before fingerprinting refuses it.
 *
 * `hashCanonical` recurses once per level, and a body that nests tens of thousands of levels
 * (JSON.parse accepts it) took the whole request handler down with a `RangeError` — an
 * unhandled 500 from a tiny payload. No real input comes close to this depth; a payload past
 * it is refused as malformed rather than hashed.
 */
export const MAX_PAYLOAD_DEPTH = 64;

/** Thrown by {@link hashPayload} when a payload nests deeper than {@link MAX_PAYLOAD_DEPTH}. */
export class PayloadTooDeepError extends Error {
  constructor() {
    super(`Payload nests deeper than ${MAX_PAYLOAD_DEPTH} levels`);
    this.name = 'PayloadTooDeepError';
  }
}

const HASH_FLUSH_THRESHOLD = 4096;

interface BufferedHasher {
  write(chunk: string): void;
  digest(): string;
}

function createBufferedSha256(): BufferedHasher {
  const hash = createHash('sha256');
  let buffer = '';
  return {
    write(chunk: string) {
      buffer += chunk;
      if (buffer.length >= HASH_FLUSH_THRESHOLD) {
        hash.update(buffer);
        buffer = '';
      }
    },
    digest() {
      if (buffer.length > 0) {
        hash.update(buffer);
        buffer = '';
      }
      return hash.digest('hex');
    },
  };
}

function hashCanonical(out: BufferedHasher, value: unknown, depth: number): void {
  if (value === null) {
    out.write('null');
    return;
  }
  const type = typeof value;
  if (type === 'string') {
    out.write(JSON.stringify(value));
    return;
  }
  if (type === 'number') {
    out.write(Number.isFinite(value as number) ? String(value) : 'null');
    return;
  }
  if (type === 'boolean') {
    out.write(value ? 'true' : 'false');
    return;
  }
  // `<digits>n` is a token no JSON value produces: distinct bigints hash apart, and plain JSON
  // payloads keep the fingerprint they always had.
  if (type === 'bigint') {
    out.write(`${String(value)}n`);
    return;
  }
  if (type !== 'object') {
    out.write('null');
    return;
  }
  if (depth >= MAX_PAYLOAD_DEPTH) {
    throw new PayloadTooDeepError();
  }
  if (Array.isArray(value)) {
    out.write('[');
    for (let i = 0; i < value.length; i++) {
      if (i > 0) out.write(',');
      hashCanonical(out, value[i], depth + 1);
    }
    out.write(']');
    return;
  }
  if (value instanceof Date) {
    out.write(JSON.stringify(value.toISOString()));
    return;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length > 1) keys.sort();
  out.write('{');
  let wrote = false;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i] as string;
    const v = obj[key];
    // Match JSON.stringify semantics: skip undefined object properties.
    if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
    if (wrote) out.write(',');
    wrote = true;
    out.write(JSON.stringify(key));
    out.write(':');
    hashCanonical(out, v, depth + 1);
  }
  out.write('}');
}

/**
 * Stable SHA-256 fingerprint for idempotency payloads (sorted object keys, streamed in bounded
 * chunks into SHA-256 with no intermediate cloned object tree or retained raw body string).
 * A `bigint` is hashed as `<digits>n`, so distinct bigints never share a fingerprint; plain JSON
 * payloads hash exactly as before. A `Date` is hashed as its ISO string.
 *
 * Throws {@link PayloadTooDeepError} for a payload nested past {@link MAX_PAYLOAD_DEPTH}; a
 * route answers that as a `validation` refusal, never as an unhandled error.
 */
export function hashPayload(payload: unknown): string {
  const out = createBufferedSha256();
  hashCanonical(out, payload, 0);
  return out.digest();
}
