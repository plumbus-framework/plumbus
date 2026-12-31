import { createHash } from 'node:crypto';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { IdempotencyPayloadError } from '../errors/index.js';
import { getCanonicalCapabilityName } from '../execution/canonical-name.js';
import type { AuthContext } from '../types/security.js';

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
  | { status: 'new'; leaseToken?: string; token?: string }
  | { status: 'replay'; record: IdempotencyRecord }
  | { status: 'conflict'; reason: 'principal' | 'payload' }
  | { status: 'in-flight'; wait: Promise<IdempotencyRecord> }
  | { status: 'in-progress'; retryAfterSeconds: number };

export interface IdempotencyStoreOptions {
  /** Entry TTL in milliseconds; applied when a request completes successfully. */
  ttlMs?: number;
  /**
   * The database the request's capability runs its transaction on (the route generator sets
   * it): a database-backed store keeps the key there, so the completion can commit with the
   * business writes. In-memory stores ignore it.
   */
  database?: PostgresJsDatabase;
  /** Whether `database` is the control plane (`'spine'`) or a tenant data plane. */
  plane?: 'spine' | 'tenant';
  /** The token of this request's claim (`{ status: 'new', token }`), for complete/abort. */
  claimToken?: string;
  /**
   * The caller's auth context (the core `/api` routes pass it), for a store that decides per
   * request where a key is kept (`createDatabaseIdempotencyStore({ resolveDatabase })`).
   */
  auth?: AuthContext;
}

export interface IdempotencyClaimOptions extends IdempotencyStoreOptions {
  /**
   * The caller's open database transaction, when the call runs inside one and its writes
   * stand or fall with it (a nested keyed call sharing its parent's transaction). A store
   * that can, writes the claim through it: the claim needs no second connection and commits
   * or rolls back with the transaction. Stores that cannot use it ignore it. The Postgres
   * store expects the drizzle transaction handed to `db.transaction(async (tx) => …)`.
   */
  transaction?: unknown;
}

export interface IdempotencyAbortOptions extends IdempotencyStoreOptions {
  /**
   * The `leaseToken` from the `new` claim. When given, the store only releases the claim
   * that token identifies; a stale holder's abort is a no-op.
   */
  leaseToken?: string;
  /**
   * The claim was made with `transaction` and that transaction rolled back. A store that
   * wrote the claim inside it has nothing left to delete and only clears its own
   * bookkeeping; other stores release the claim as usual.
   */
  transactionRolledBack?: boolean;
}

export interface IdempotencyCompleteOptions
  extends IdempotencyStoreOptions,
    IdempotencyAbortOptions {
  /** Correlation ID of the call that produced the result; replays audit under it. */
  correlationId?: string;
  /**
   * `completeInTransaction` already stored this result and its transaction committed. The
   * store has nothing left to write and only gives up what it holds for the claim.
   */
  completedInTransaction?: boolean;
}

/** Storage contract shared by HTTP (`@plumbus/api`), MCP and in-process idempotent calls. */
export interface IdempotencyStore {
  /** `'memory'` for a process-local store; production and staging warn when one is active. */
  readonly kind?: string;
  /**
   * Optional lease renewal interval in milliseconds for long-running executions. When set
   * alongside `renewLease`, execution wrappers renew the active claim periodically until the
   * handler finishes so slow operations do not lose their lease mid-flight.
   */
  readonly heartbeatIntervalMs?: number;
  /**
   * Maximum wall-clock duration in milliseconds that an execution wrapper will keep heartbeating
   * a claim before stopping renewal so a hung (not crashed) process cannot pin a key indefinitely.
   * Default: 30 minutes when unset.
   */
  readonly maxLeaseDurationMs?: number;
  claim(
    key: string,
    payloadHash: string,
    principal: IdempotencyPrincipal,
    options?: IdempotencyClaimOptions,
  ): Promise<IdempotencyClaimResult>;
  /**
   * Extend the lease of an active `in-progress` claim held by this caller. Returns `true`
   * when the claim is still owned by this caller and was extended, or `false` if it was
   * already completed, aborted, or overtaken. Optional.
   */
  renewLease?(key: string, options?: IdempotencyStoreOptions): Promise<boolean>;
  complete(key: string, result: unknown, options?: IdempotencyCompleteOptions): Promise<void>;
  /**
   * Optional: store the result through the call's open business transaction (`tx`, on
   * `options.database` when the caller gave one), so the writes and the stored result commit
   * or roll back together.
   *
   * Resolves `false`, having written nothing, when it cannot use this transaction or keep this
   * result (the key is kept on another database, the result is too large): the caller then
   * uses `complete` after the commit. Anything else means stored. Throws
   * `IdempotencyClaimLostError` when another caller took the claim over, which rolls the
   * transaction back. After storing, the caller still ends the claim: `complete` with
   * `completedInTransaction` once committed, or `abort` after a rollback.
   */
  completeInTransaction?(
    tx: PostgresJsDatabase,
    key: string,
    result: unknown,
    options?: IdempotencyCompleteOptions,
    // biome-ignore lint/suspicious/noConfusingVoidType: stores written before `false` existed resolve void, and must still satisfy this.
  ): Promise<void | boolean>;
  abort(key: string, options?: IdempotencyAbortOptions): Promise<void>;
  /**
   * The request is done with its claim (completed, released, or the execution threw): give
   * back what the claim holds, such as a data-plane lease taken to reach the key's database.
   * Optional. `executeIdempotently` calls it once after every claim that returned
   * `{ status: 'new' }`.
   */
  release?(key: string, options?: IdempotencyAbortOptions): void;
}

const TTL_MULTIPLIERS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/**
 * Parse idempotency TTL strings such as `24h`, `30m`, `45s` or `7d` into milliseconds;
 * `never` is `Infinity`.
 */
export function parseIdempotencyTtl(ttl: string): number | undefined {
  if (ttl.trim() === 'never') return Number.POSITIVE_INFINITY;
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
 * Store key for one idempotent call: the JSON array `[capability, tenantId, userId, key]`
 * (canonical capability name; a missing tenant or user is `null`). JSON escaping keeps the
 * parts apart, so the same key from another user, tenant or capability never collides, even
 * when a part contains a separator character; the same key over HTTP, MCP or
 * `ctx.capabilities.invoke` does.
 */
export function buildIdempotencyStoreKey(
  capability: string | { domain: string; name: string },
  principal: IdempotencyPrincipal,
  idempotencyKey: string,
): string {
  const name = typeof capability === 'string' ? capability : getCanonicalCapabilityName(capability);
  return JSON.stringify([
    name,
    principal.tenantId ?? null,
    principal.userId ?? null,
    idempotencyKey,
  ]);
}

/**
 * Capability name of a key built by {@link buildIdempotencyStoreKey}; `undefined` for a key
 * in another format (custom callers of a store may use their own keys).
 */
export function idempotencyStoreKeyCapability(storeKey: string): string | undefined {
  if (!storeKey.startsWith('[')) return undefined;
  try {
    const parts: unknown = JSON.parse(storeKey);
    return Array.isArray(parts) && parts.length === 4 && typeof parts[0] === 'string'
      ? parts[0]
      : undefined;
  } catch {
    return undefined;
  }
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

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

/**
 * Version of the payload-hash scheme that {@link hashIdempotencyPayload} produces. It is the
 * scheme version only — never a prefix of the hash, which is exactly 64 lowercase hex
 * characters, like the version 1 hashes of core 0.8.9 and earlier, so stores with a
 * fixed-width (`char(64)` / `varchar(64)`) payload-hash column keep working. Version 2 hashes
 * a domain tag, a NUL byte and the version 2 encoding; version 1 hashed bare JSON, which
 * never contains a raw NUL, so a version 2 hash never equals a version 1 hash (except by a
 * SHA-256 collision). `executeIdempotent` relies only on that inequality: on a payload
 * conflict it claims again with the input's version 1 hash, so a key claimed or completed
 * before the upgrade still replays, waits or is taken over.
 */
export const IDEMPOTENCY_PAYLOAD_HASH_VERSION = 'v2';

// ── Version 1 (core ≤ 0.8.9) payload hash ──────────────────────────────────────────────
// Kept byte-for-byte so records written before the upgrade (and by instances that are not
// upgraded yet) still match. Exported from the SDK only so apps can compare hashes they stored themselves; new code hashes with version 2.

function sortByJsonV1(entries: unknown[]): unknown[] {
  return entries
    .map((entry) => ({ entry, json: JSON.stringify(entry) ?? '' }))
    .sort((a, b) => (a.json < b.json ? -1 : a.json > b.json ? 1 : 0))
    .map(({ entry }) => entry);
}

function canonicalizeV1(value: unknown, ancestors: Set<object>): unknown {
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
      return value.map((item) => canonicalizeV1(item, ancestors));
    }
    if (value instanceof Map) {
      return {
        $map: sortByJsonV1(
          [...value.entries()].map(([k, v]) => [
            canonicalizeV1(k, ancestors),
            canonicalizeV1(v, ancestors),
          ]),
        ),
      };
    }
    if (value instanceof Set) {
      return { $set: sortByJsonV1([...value].map((item) => canonicalizeV1(item, ancestors))) };
    }
    if (!isPlainObject(value)) {
      const toJSON = (value as { toJSON?: unknown }).toJSON;
      if (typeof toJSON === 'function') {
        return canonicalizeV1(toJSON.call(value), ancestors);
      }
    }
    const obj = value as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      result[escapeKey(key)] = canonicalizeV1(obj[key], ancestors);
    }
    return result;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * The version 1 payload hash of core 0.8.9 and earlier: bare SHA-256 hex of the
 * old canonical JSON, byte-for-byte. Used only to match records stored with a version 1
 * hash (and, with `PLUMBUS_IDEMPOTENCY_HASH_VERSION=v1`, to write them during a rolling
 * upgrade). Throws a `TypeError` on a circular reference, as it always did.
 */
export function legacyIdempotencyPayloadHash(payload: unknown): string {
  const json = JSON.stringify(canonicalizeV1(payload, new Set())) ?? 'undefined';
  return createHash('sha256').update(json).digest('hex');
}

function sortKeysInPlace(keys: string[]): void {
  const len = keys.length;
  if (len <= 1) return;
  if (len <= 24) {
    // Insertion sort: O(N) on already-sorted keys and avoids TimSort setup overhead on small objects.
    for (let i = 1; i < len; i++) {
      const key = keys[i];
      if (key === undefined) continue;
      let j = i - 1;
      while (j >= 0) {
        const prev = keys[j];
        if (prev === undefined || prev <= key) break;
        keys[j + 1] = prev;
        j--;
      }
      keys[j + 1] = key;
    }
    return;
  }
  keys.sort();
}

function describePath(path: readonly (string | number)[]): string {
  return path.length === 0 ? '$' : `$${path.map((part) => `[${JSON.stringify(part)}]`).join('')}`;
}

/**
 * Quote a string identically to `JSON.stringify` (ECMA-262 QuoteJSONString).
 * Fast-paths strings without `"`, `\`, ASCII control characters (`< 0x20`), or UTF-16
 * surrogates (`0xD800`–`0xDFFF`); delegates everything else to `JSON.stringify`.
 */
function quoteJsonString(value: string): string {
  const len = value.length;
  for (let i = 0; i < len; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x20 || c === 0x22 || c === 0x5c || (c >= 0xd800 && c <= 0xdfff)) {
      return JSON.stringify(value);
    }
  }
  return `"${value}"`;
}

/**
 * Most `toJSON()` results nested inside one another. A `toJSON` that returns a fresh object
 * with its own `toJSON` every time never forms a cycle, so this bounds it instead. High
 * enough that any finite input version 1 (`JSON.stringify`) hashed is still accepted.
 */
const MAX_TOJSON_DEPTH = 1024;

function constructorName(value: object, fallback: string): string {
  const ctor = (value as { constructor?: { name?: unknown } }).constructor;
  return typeof ctor?.name === 'string' && ctor.name !== '' ? ctor.name : fallback;
}

const ARRAY_BUFFER_BYTE_LENGTH_GETTER = Object.getOwnPropertyDescriptor(
  ArrayBuffer.prototype,
  'byteLength',
)?.get;
const SHARED_ARRAY_BUFFER_BYTE_LENGTH_GETTER =
  typeof SharedArrayBuffer !== 'undefined'
    ? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength')?.get
    : undefined;

function intrinsicBufferByteLength(buffer: ArrayBufferLike): number {
  if (buffer instanceof ArrayBuffer && ARRAY_BUFFER_BYTE_LENGTH_GETTER) {
    return ARRAY_BUFFER_BYTE_LENGTH_GETTER.call(buffer) as number;
  }
  if (
    typeof SharedArrayBuffer !== 'undefined' &&
    buffer instanceof SharedArrayBuffer &&
    SHARED_ARRAY_BUFFER_BYTE_LENGTH_GETTER
  ) {
    return SHARED_ARRAY_BUFFER_BYTE_LENGTH_GETTER.call(buffer) as number;
  }
  return buffer.byteLength;
}

function bytesOf(buffer: ArrayBufferLike, byteOffset: number, byteLength: number): string {
  const proto = Object.getPrototypeOf(buffer);
  if (
    (proto === ArrayBuffer.prototype ||
      (typeof SharedArrayBuffer !== 'undefined' && proto === SharedArrayBuffer.prototype)) &&
    !Object.hasOwn(buffer, 'byteLength')
  ) {
    return Buffer.from(buffer, byteOffset, byteLength).toString('base64');
  }
  // Construct the intrinsic byte view directly so overridden `byteLength` getters
  // on ArrayBuffer/SharedArrayBuffer subclasses or instances are never invoked.
  return Buffer.from(new Uint8Array(buffer, byteOffset, byteLength)).toString('base64');
}

/**
 * Internal error used to reconstruct the exact JSON path on rare failure paths (circular
 * references, throwing `toJSON()`, or unbounded `toJSON()` chains) without maintaining a
 * path array on the hot path.
 */
class CanonicalPathError extends Error {
  readonly reversedPath: (string | number)[] = [];
  constructor(
    readonly reason: 'circular' | 'unsupported_type' | 'too_deep',
    readonly extraMeta?: Record<string, unknown>,
  ) {
    super(reason);
  }
}

interface CanonicalSink {
  writeAscii(text: string): void;
  writeUtf8(text: string): void;
  writeQuoted(text: string): void;
  writeByte(byte: number): void;
  writeBytes2(b0: number, b1: number): void;
  writeStrTag(value: string): void;
  writeNumTag(value: number): void;
}

const HASH_BUF_SIZE = 65_536;
const SHARED_HASH_BUF = Buffer.allocUnsafe(HASH_BUF_SIZE);
let sharedHashBufInUse = false;

function createHashSink(
  hash: ReturnType<typeof createHash>,
  buf: Buffer,
): CanonicalSink & {
  flush(): void;
} {
  let pos = 0;

  const flush = (): void => {
    if (pos > 0) {
      hash.update(buf.subarray(0, pos));
      pos = 0;
    }
  };

  const writeAscii = (text: string): void => {
    const len = text.length;
    if (pos + len > HASH_BUF_SIZE) flush();
    if (len > HASH_BUF_SIZE) {
      hash.update(text, 'utf8');
      return;
    }
    for (let i = 0; i < len; i++) {
      buf[pos++] = text.charCodeAt(i);
    }
  };

  const writeUtf8 = (text: string): void => {
    if (text.length === 0) return;
    const byteLen = Buffer.byteLength(text, 'utf8');
    if (pos + byteLen > HASH_BUF_SIZE) flush();
    if (byteLen > HASH_BUF_SIZE) {
      hash.update(text, 'utf8');
    } else {
      pos += buf.write(text, pos, 'utf8');
    }
  };

  const writeQuoted = (text: string): void => {
    const len = text.length;
    if (pos + len + 2 <= HASH_BUF_SIZE) {
      const startPos = pos;
      buf[pos++] = 34; // '"'
      let fast = true;
      for (let i = 0; i < len; i++) {
        const c = text.charCodeAt(i);
        if (c < 0x20 || c === 0x22 || c === 0x5c || c >= 0x80) {
          fast = false;
          break;
        }
        buf[pos++] = c;
      }
      if (fast) {
        buf[pos++] = 34; // '"'
        return;
      }
      pos = startPos;
    }
    writeUtf8(JSON.stringify(text));
  };

  return {
    flush,
    writeAscii,
    writeUtf8,
    writeQuoted,
    writeByte(byte: number): void {
      if (pos >= HASH_BUF_SIZE) flush();
      buf[pos++] = byte;
    },
    writeBytes2(b0: number, b1: number): void {
      if (pos + 2 > HASH_BUF_SIZE) flush();
      buf[pos++] = b0;
      buf[pos++] = b1;
    },
    writeStrTag(value: string): void {
      if (pos + 7 > HASH_BUF_SIZE) flush();
      // ["str",
      buf[pos++] = 91;
      buf[pos++] = 34;
      buf[pos++] = 115;
      buf[pos++] = 116;
      buf[pos++] = 114;
      buf[pos++] = 34;
      buf[pos++] = 44;
      writeQuoted(value);
      if (pos >= HASH_BUF_SIZE) flush();
      buf[pos++] = 93; // ]
    },
    writeNumTag(value: number): void {
      const s = Object.is(value, -0) ? '0' : String(value);
      const len = s.length;
      if (pos + len + 10 > HASH_BUF_SIZE) flush();
      // ["num","
      buf[pos++] = 91;
      buf[pos++] = 34;
      buf[pos++] = 110;
      buf[pos++] = 117;
      buf[pos++] = 109;
      buf[pos++] = 34;
      buf[pos++] = 44;
      buf[pos++] = 34;
      for (let i = 0; i < len; i++) {
        buf[pos++] = s.charCodeAt(i);
      }
      buf[pos++] = 34;
      buf[pos++] = 93;
    },
  };
}

function createStringSink(): CanonicalSink & { value(): string } {
  let out = '';
  return {
    value(): string {
      return out;
    },
    writeAscii(text: string): void {
      out += text;
    },
    writeUtf8(text: string): void {
      out += text;
    },
    writeQuoted(text: string): void {
      out += quoteJsonString(text);
    },
    writeByte(byte: number): void {
      out += String.fromCharCode(byte);
    },
    writeBytes2(b0: number, b1: number): void {
      out += String.fromCharCode(b0, b1);
    },
    writeStrTag(value: string): void {
      out += `["str",${quoteJsonString(value)}]`;
    },
    writeNumTag(value: number): void {
      out += `["num","${Object.is(value, -0) ? '0' : String(value)}"]`;
    },
  };
}

/**
 * Binary data as `["bytes", <type>, <base64>]`. The type is the view's constructor name
 * (`Uint8Array`, `Buffer`, `Float64Array`, `DataView`, …) or `ArrayBuffer` /
 * `SharedArrayBuffer`; together with the bytes it fully determines the value, so a
 * `Uint8Array`, a `Buffer` and an `Int8Array` with the same bytes all hash differently. Only
 * the bytes the view covers count, not the rest of its underlying buffer.
 */
function writeBinary(value: object, sink: CanonicalSink): boolean {
  if (ArrayBuffer.isView(value)) {
    const fallback = Object.prototype.toString.call(value).slice(8, -1);
    sink.writeAscii('["bytes",');
    sink.writeQuoted(constructorName(value, fallback));
    sink.writeAscii(',"');
    sink.writeAscii(bytesOf(value.buffer, value.byteOffset, value.byteLength));
    sink.writeAscii('"]');
    return true;
  }
  if (value instanceof ArrayBuffer) {
    sink.writeAscii('["bytes","ArrayBuffer","');
    sink.writeAscii(bytesOf(value, 0, intrinsicBufferByteLength(value)));
    sink.writeAscii('"]');
    return true;
  }
  if (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer) {
    sink.writeAscii('["bytes","SharedArrayBuffer","');
    sink.writeAscii(bytesOf(value, 0, intrinsicBufferByteLength(value)));
    sink.writeAscii('"]');
    return true;
  }
  return false;
}

function serializeCanonicalSubtree(
  value: unknown,
  ancestors: Set<object>,
  toJsonDepth: number,
): string {
  const sink = createStringSink();
  writeCanonical(value, ancestors, sink, toJsonDepth);
  return sink.value();
}

/** `new Number(1)`, `new String('x')`, `Object(1n)`, …: encoded through `valueOf()`. */
function isBoxedPrimitive(value: object): value is { valueOf(): unknown } {
  return (
    value instanceof Number ||
    value instanceof String ||
    value instanceof Boolean ||
    value instanceof BigInt ||
    value instanceof Symbol
  );
}

/**
 * Own enumerable properties as sorted `[key, <value>]` entries (a key holding `undefined` is
 * kept, so `{ a: undefined }` differs from `{}`). Enumerable symbol keys, which have no
 * string form, follow as one `["symkeys", ["sym", <description>, <value>], …]` node sorted by
 * encoding; it is only present when there are such keys, so ordinary objects encode exactly
 * as before. Two different symbols with the same description are not told apart.
 */
function writeOwnProperties(
  value: object,
  ancestors: Set<object>,
  sink: CanonicalSink,
  toJsonDepth: number,
): void {
  const obj = value as Record<string | symbol, unknown>;
  const keys = Object.keys(obj);
  sortKeysInPlace(keys);
  let currentSegment: string | undefined;
  try {
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (key === undefined) continue;
      currentSegment = key;
      sink.writeBytes2(44, 91); // ,[
      sink.writeQuoted(key);
      sink.writeByte(44); // ,
      writeCanonical(obj[key], ancestors, sink, toJsonDepth);
      sink.writeByte(93); // ]
    }
    const rawSymbols = Object.getOwnPropertySymbols(obj);
    if (rawSymbols.length > 0) {
      let symbolEntries: string[] | undefined;
      for (const symbol of rawSymbols) {
        if (!Object.prototype.propertyIsEnumerable.call(obj, symbol)) {
          continue;
        }
        const description = symbol.description ?? null;
        currentSegment = `<symbol:${description ?? ''}>`;
        const descJson = description === null ? 'null' : quoteJsonString(description);
        const encoded = `["sym",${descJson},${serializeCanonicalSubtree(obj[symbol], ancestors, toJsonDepth)}]`;
        if (symbolEntries === undefined) {
          symbolEntries = [encoded];
        } else {
          symbolEntries.push(encoded);
        }
      }
      if (symbolEntries !== undefined) {
        sortKeysInPlace(symbolEntries);
        // Never equal to a string key `"symkeys"` entry: that entry's value is one node, and no
        // node is a three-item `sym` array (a symbol value encodes as `["sym", <description>]`).
        sink.writeAscii(',["symkeys"');
        for (const entry of symbolEntries) {
          sink.writeByte(44);
          sink.writeUtf8(entry);
        }
        sink.writeByte(93);
      }
    }
  } catch (err) {
    if (err instanceof CanonicalPathError && currentSegment !== undefined) {
      err.reversedPath.push(currentSegment);
    }
    throw err;
  }
}

function writeCanonical(
  value: unknown,
  ancestors: Set<object>,
  sink: CanonicalSink,
  toJsonDepth: number,
): void {
  const valueType = typeof value;
  if (valueType === 'string') {
    sink.writeStrTag(value as string);
    return;
  }
  if (valueType === 'number') {
    // -0 is 0: JSON transports cannot carry -0, so a retry over HTTP or MCP must hash the same.
    // `String` gives the shortest round-trip form, distinct for every other double, and
    // `NaN` / `Infinity` / `-Infinity` for the non-finite ones.
    sink.writeNumTag(value as number);
    return;
  }
  if (valueType === 'boolean') {
    sink.writeAscii(value ? '["bool",true]' : '["bool",false]');
    return;
  }
  if (valueType === 'undefined') {
    sink.writeAscii('["undef"]');
    return;
  }
  if (value === null) {
    sink.writeAscii('["null"]');
    return;
  }
  if (valueType !== 'object') {
    if (valueType === 'bigint') {
      sink.writeAscii('["bigint","');
      sink.writeAscii((value as bigint).toString());
      sink.writeAscii('"]');
      return;
    }
    if (valueType === 'function') {
      // Version 1 hashed a function like `undefined`; its own tag keeps it apart from that.
      // Its code is not hashed: two functions are the same input here.
      sink.writeAscii('["fn"]');
      return;
    }
    if (valueType === 'symbol') {
      // Version 1 hashed a symbol like `undefined`. Only the description is hashed.
      const desc = (value as symbol).description;
      sink.writeAscii('["sym",');
      if (desc === undefined) {
        sink.writeAscii('null');
      } else {
        sink.writeQuoted(desc);
      }
      sink.writeByte(93);
      return;
    }
    throw new CanonicalPathError('unsupported_type', { type: valueType });
  }

  const obj = value as object;

  // Fast path for arrays (most common container alongside plain objects).
  if (Array.isArray(obj)) {
    if (ancestors.has(obj)) {
      throw new CanonicalPathError('circular');
    }
    ancestors.add(obj);
    let currentIndex = 0;
    try {
      sink.writeAscii('["arr"');
      for (let i = 0; i < obj.length; i++) {
        currentIndex = i;
        sink.writeByte(44); // ,
        // A hole is not an `undefined` item: `[ , ]` and `[undefined]` differ.
        if (i in obj) {
          writeCanonical(obj[i], ancestors, sink, toJsonDepth);
        } else {
          sink.writeAscii('["hole"]');
        }
      }
      sink.writeByte(93); // ]
    } catch (err) {
      if (err instanceof CanonicalPathError) {
        err.reversedPath.push(currentIndex);
      }
      throw err;
    } finally {
      ancestors.delete(obj);
    }
    return;
  }

  // Fast path for plain objects: skips Date/URL/RegExp/Map/Set instanceof walks.
  const proto = Object.getPrototypeOf(obj);
  if ((proto === Object.prototype || proto === null) && !ArrayBuffer.isView(obj)) {
    if (ancestors.has(obj)) {
      throw new CanonicalPathError('circular');
    }
    ancestors.add(obj);
    try {
      sink.writeAscii('["obj"');
      writeOwnProperties(obj, ancestors, sink, toJsonDepth);
      sink.writeByte(93); // ]
    } finally {
      ancestors.delete(obj);
    }
    return;
  }

  if (obj instanceof Date) {
    sink.writeAscii('["date","');
    sink.writeAscii(String(obj.getTime()));
    sink.writeAscii('"]');
    return;
  }
  if (writeBinary(obj, sink)) {
    return;
  }
  if (obj instanceof URL) {
    sink.writeAscii('["url",');
    sink.writeQuoted(obj.href);
    sink.writeByte(93);
    return;
  }
  if (obj instanceof RegExp) {
    // `lastIndex` is iteration state, not part of the pattern.
    sink.writeAscii('["regexp",');
    sink.writeQuoted(obj.source);
    sink.writeByte(44);
    sink.writeQuoted(obj.flags);
    sink.writeByte(93);
    return;
  }

  if (ancestors.has(obj)) {
    throw new CanonicalPathError('circular');
  }
  ancestors.add(obj);
  try {
    if (obj instanceof Map) {
      let currentIndex = 0;
      try {
        const entries: string[] = [];
        for (const [k, v] of obj) {
          entries.push(
            `["entry",${serializeCanonicalSubtree(k, ancestors, toJsonDepth)},${serializeCanonicalSubtree(v, ancestors, toJsonDepth)}]`,
          );
          currentIndex++;
        }
        sortKeysInPlace(entries);
        sink.writeAscii('["map"');
        for (const entry of entries) {
          sink.writeByte(44);
          sink.writeUtf8(entry);
        }
        sink.writeByte(93);
      } catch (err) {
        if (err instanceof CanonicalPathError) {
          err.reversedPath.push(`<map:${currentIndex}>`);
        }
        throw err;
      }
      return;
    }
    if (obj instanceof Set) {
      let currentIndex = 0;
      try {
        const items: string[] = [];
        for (const item of obj) {
          items.push(serializeCanonicalSubtree(item, ancestors, toJsonDepth));
          currentIndex++;
        }
        sortKeysInPlace(items);
        sink.writeAscii('["set"');
        for (const item of items) {
          sink.writeByte(44);
          sink.writeUtf8(item);
        }
        sink.writeByte(93);
      } catch (err) {
        if (err instanceof CanonicalPathError) {
          err.reversedPath.push(`<set:${currentIndex}>`);
        }
        throw err;
      }
      return;
    }
    const name = constructorName(obj, 'object');
    if (isBoxedPrimitive(obj)) {
      sink.writeAscii('["boxed",');
      sink.writeQuoted(name);
      sink.writeByte(44);
      writeCanonical(obj.valueOf(), ancestors, sink, toJsonDepth);
      sink.writeByte(93);
      return;
    }
    const toJSON = (obj as { toJSON?: unknown }).toJSON;
    if (typeof toJSON !== 'function') {
      // A class instance without `toJSON` (`Blob`, `File`, a custom class): its constructor
      // name and own enumerable properties. State they do not expose (private fields,
      // internal slots such as a Blob's bytes) is not hashed, as in version 1, so two
      // instances differing only there share a hash. The tag keeps it apart from a plain
      // object with the same properties.
      sink.writeAscii('["instance",');
      sink.writeQuoted(name);
      writeOwnProperties(obj, ancestors, sink, toJsonDepth);
      sink.writeByte(93);
      return;
    }
    if (toJsonDepth >= MAX_TOJSON_DEPTH) {
      throw new CanonicalPathError('too_deep', {
        type: name,
        maxToJsonDepth: MAX_TOJSON_DEPTH,
      });
    }
    let json: unknown;
    try {
      json = toJSON.call(obj);
    } catch {
      throw new CanonicalPathError('unsupported_type', { type: name });
    }
    // The constructor name keeps `Decimal("1")` apart from `"1"` and from another class
    // whose `toJSON` gives the same value. A `toJSON` returning `this` (or an ancestor) is
    // caught as circular because `obj` is still in `ancestors`.
    sink.writeAscii('["tojson",');
    sink.writeQuoted(name);
    sink.writeByte(44);
    writeCanonical(json, ancestors, sink, toJsonDepth + 1);
    sink.writeByte(93);
  } finally {
    ancestors.delete(obj);
  }
}

function runCanonicalWriter(payload: unknown, sink: CanonicalSink): void {
  try {
    writeCanonical(payload, new Set(), sink, 0);
  } catch (err) {
    if (err instanceof CanonicalPathError) {
      err.reversedPath.reverse();
      throw new IdempotencyPayloadError(err.reason, {
        path: describePath(err.reversedPath),
        ...err.extraMeta,
      });
    }
    throw err;
  }
}

/**
 * Canonical, injective, type-tagged JSON of an idempotency payload. Every value becomes a
 * JSON array whose first item is its type: `["null"]`, `["undef"]`, `["bool",true]`,
 * `["num","1.5"]` (also `"NaN"`, `"Infinity"`, `"-Infinity"`; `-0` is encoded as `0`),
 * `["str","…"]`, `["bigint","123"]`, `["date","<epoch ms>"]` (`"NaN"` when invalid),
 * `["arr",…items]` (a hole is `["hole"]`, distinct from `["undef"]`),
 * `["obj",["key",<value>],…]` (keys sorted; a key holding `undefined` is kept, so it differs
 * from an absent key), `["map",["entry",<k>,<v>],…]` and `["set",…]` (entries sorted by
 * their encoding), `["bytes","<type>","<base64>"]` for `ArrayBuffer`, `SharedArrayBuffer`
 * and every view (typed arrays, `Buffer`, `DataView`; the type is the view's constructor
 * name), `["url","<href>"]`, `["regexp","<source>","<flags>"]`, and
 * `["tojson","<constructor name>",<encoding of toJSON()>]` for any other class instance with
 * a callable own or inherited `toJSON` (such as a decimal type),
 * `["boxed","<Number|String|…>",<encoding of valueOf()>]` for a boxed primitive,
 * `["instance","<constructor name>",["key",<value>],…]` for a class instance without
 * `toJSON` (its own enumerable properties, like a plain object), `["fn"]` for a function and
 * `["sym",<description>]` for a symbol. Enumerable symbol keys of an object follow its string
 * keys as `["symkeys",["sym",<description>,<value>],…]`. Two payloads get the same string
 * only when they are the same value, except for what the encoding cannot see: a class
 * instance's state outside its own enumerable properties (private fields, internal slots such
 * as a `Blob`'s bytes), a function's code, and a symbol's identity beyond its description.
 * Version 1 did not see those either.
 *
 * Throws {@link IdempotencyPayloadError} only for a circular reference (including a `toJSON()`
 * returning itself), a `toJSON()` that throws, or `toJSON()` results nested more than 1,024 deep
 * — inputs version 1 could not hash either.
 */
export function canonicalIdempotencyJson(payload: unknown): string {
  const sink = createStringSink();
  runCanonicalWriter(payload, sink);
  return sink.value();
}

/** Domain tag separating version 2 payload hashes from version 1 (bare JSON) hashes. */
const PAYLOAD_HASH_V2_DOMAIN = 'plumbus.idempotency.payload.v2';

/**
 * SHA-256 of a domain tag, a NUL byte and {@link canonicalIdempotencyJson}, as 64 lowercase hex
 * characters (object key order does not matter). The same width and alphabet as version 1
 * hashes, but never equal to one: see {@link IDEMPOTENCY_PAYLOAD_HASH_VERSION}. Throws
 * {@link IdempotencyPayloadError} for a payload that cannot be encoded.
 */
export function hashIdempotencyPayload(payload: unknown): string {
  const hash = createHash('sha256');
  const useShared = !sharedHashBufInUse;
  if (useShared) sharedHashBufInUse = true;
  const buf = useShared ? SHARED_HASH_BUF : Buffer.allocUnsafe(HASH_BUF_SIZE);
  try {
    const sink = createHashSink(hash, buf);
    sink.writeAscii(`${PAYLOAD_HASH_V2_DOMAIN}\0`);
    runCanonicalWriter(payload, sink);
    sink.flush();
    return hash.digest('hex');
  } finally {
    if (useShared) sharedHashBufInUse = false;
  }
}

const TAGS = ['$undefined', '$bigint', '$number', '$date', '$map', '$set'] as const;
const TAG_SET = new Set<string>(TAGS);

/** Define an own enumerable data property safely (prevents `__proto__` prototype mutation). */
function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}

function encodeValue(value: unknown, ancestors: Set<object>): unknown {
  if (value === null) {
    return null;
  }
  const valueType = typeof value;
  if (valueType === 'string' || valueType === 'boolean') {
    return value;
  }
  if (valueType === 'number') {
    return Number.isFinite(value) ? value : { $number: String(value) };
  }
  if (valueType === 'undefined' || valueType === 'function' || valueType === 'symbol') {
    return { $undefined: true };
  }
  if (valueType === 'bigint') {
    return { $bigint: (value as bigint).toString() };
  }
  if (value instanceof Date) {
    const time = value.getTime();
    return { $date: Number.isNaN(time) ? null : value.toISOString() };
  }
  const objVal = value as object;
  if (ancestors.has(objVal)) {
    throw new TypeError('Idempotency result contains a circular reference');
  }
  ancestors.add(objVal);
  try {
    if (Array.isArray(objVal)) {
      const len = objVal.length;
      const out = new Array<unknown>(len);
      for (let i = 0; i < len; i++) {
        out[i] = encodeValue(objVal[i], ancestors);
      }
      return out;
    }
    if (objVal instanceof Map) {
      return {
        $map: [...objVal.entries()].map(([k, v]) => [
          encodeValue(k, ancestors),
          encodeValue(v, ancestors),
        ]),
      };
    }
    if (objVal instanceof Set) {
      return { $set: [...objVal].map((item) => encodeValue(item, ancestors)) };
    }
    if (!isPlainObject(objVal)) {
      const toJSON = (objVal as { toJSON?: unknown }).toJSON;
      if (typeof toJSON === 'function') {
        return encodeValue(toJSON.call(objVal), ancestors);
      }
    }
    const record = objVal as Record<string, unknown>;
    const keys = Object.keys(record);
    const out: Record<string, unknown> = {};
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (key === undefined) continue;
      const escapedKey = key.charCodeAt(0) === 36 ? `$${key}` : key;
      setOwnProperty(out, escapedKey, encodeValue(record[key], ancestors));
    }
    return out;
  } finally {
    ancestors.delete(objVal);
  }
}

function decodeTag(tag: (typeof TAGS)[number], payload: unknown): unknown {
  switch (tag) {
    case '$undefined':
      return undefined;
    case '$bigint':
      return BigInt(String(payload));
    case '$number':
      return Number(payload);
    case '$date':
      return new Date(payload === null ? Number.NaN : String(payload));
    case '$map':
      return new Map(
        (payload as [unknown, unknown][]).map(([k, v]) => [decodeValue(k), decodeValue(v)]),
      );
    case '$set':
      return new Set((payload as unknown[]).map(decodeValue));
  }
}

function decodeValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    const len = value.length;
    const out = new Array<unknown>(len);
    for (let i = 0; i < len; i++) {
      out[i] = decodeValue(value[i]);
    }
    return out;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 1) {
    const only = keys[0];
    if (only !== undefined && only.charCodeAt(0) === 36 && TAG_SET.has(only)) {
      return decodeTag(only as (typeof TAGS)[number], obj[only]);
    }
  }
  // Plain keys starting with `$` were escaped with one more `$` (see escapeKey).
  const out: Record<string, unknown> = {};
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (key === undefined) continue;
    const decodedKey = key.charCodeAt(0) === 36 ? key.slice(1) : key;
    setOwnProperty(out, decodedKey, decodeValue(obj[key]));
  }
  return out;
}

/**
 * Encode a capability result as JSON-safe data that {@link decodeIdempotencyResult} turns
 * back into a value of the same types. Keeps object key and Map/Set entry
 * order: `Date` → `{ "$date": iso }` (`null` when invalid),
 * `bigint` → `{ "$bigint": "123" }`, `Map` → `{ "$map": [[k, v], …] }`, `Set` →
 * `{ "$set": […] }`, `NaN`/`±Infinity` → `{ "$number": "NaN" }`, and `undefined` (also as an
 * object property or array item) → `{ "$undefined": true }`. Plain-object keys starting with
 * `$` are escaped. Other class instances use `toJSON()` when they have it, else their own
 * enumerable properties. Throws a `TypeError` on a circular reference.
 */
export function encodeIdempotencyResult(result: unknown): unknown {
  return encodeValue(result, new Set());
}

/** Inverse of {@link encodeIdempotencyResult}. */
export function decodeIdempotencyResult(encoded: unknown): unknown {
  return decodeValue(encoded);
}
