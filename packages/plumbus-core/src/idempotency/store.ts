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

/** One node of the canonical encoding: a type tag followed by its parts. */
type CanonicalNode = [string, ...unknown[]];

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortEncoded(nodes: CanonicalNode[]): CanonicalNode[] {
  return nodes
    .map((node) => ({ node, json: JSON.stringify(node) }))
    .sort((a, b) => compareStrings(a.json, b.json))
    .map(({ node }) => node);
}

function describePath(path: readonly (string | number)[]): string {
  return path.length === 0 ? '$' : `$${path.map((part) => `[${JSON.stringify(part)}]`).join('')}`;
}

function unsupported(path: readonly (string | number)[], type: string): IdempotencyPayloadError {
  return new IdempotencyPayloadError('unsupported_type', { path: describePath(path), type });
}

function encodeNumber(value: number): CanonicalNode {
  // -0 is 0: JSON transports cannot carry -0, so a retry over HTTP or MCP must hash the same.
  // `String` gives the shortest round-trip form, distinct for every other double, and
  // `NaN` / `Infinity` / `-Infinity` for the non-finite ones.
  return ['num', Object.is(value, -0) ? '0' : String(value)];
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

function bytesOf(buffer: ArrayBufferLike, byteOffset: number, byteLength: number): string {
  return Buffer.from(buffer, byteOffset, byteLength).toString('base64');
}

/**
 * Binary data as `["bytes", <type>, <base64>]`. The type is the view's constructor name
 * (`Uint8Array`, `Buffer`, `Float64Array`, `DataView`, …) or `ArrayBuffer` /
 * `SharedArrayBuffer`; together with the bytes it fully determines the value, so a
 * `Uint8Array`, a `Buffer` and an `Int8Array` with the same bytes all hash differently. Only
 * the bytes the view covers count, not the rest of its underlying buffer.
 */
function encodeBinary(value: object): CanonicalNode | undefined {
  if (ArrayBuffer.isView(value)) {
    const fallback = Object.prototype.toString.call(value).slice(8, -1);
    return [
      'bytes',
      constructorName(value, fallback),
      bytesOf(value.buffer, value.byteOffset, value.byteLength),
    ];
  }
  if (value instanceof ArrayBuffer) {
    return ['bytes', 'ArrayBuffer', bytesOf(value, 0, value.byteLength)];
  }
  if (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer) {
    return ['bytes', 'SharedArrayBuffer', bytesOf(value, 0, value.byteLength)];
  }
  return undefined;
}

function canonicalNode(
  value: unknown,
  ancestors: Set<object>,
  path: (string | number)[],
  toJsonDepth = 0,
): CanonicalNode {
  switch (typeof value) {
    case 'undefined':
      return ['undef'];
    case 'boolean':
      return ['bool', value];
    case 'number':
      return encodeNumber(value);
    case 'string':
      return ['str', value];
    case 'bigint':
      return ['bigint', value.toString()];
    case 'function':
      // Version 1 hashed a function like `undefined`; its own tag keeps it apart from that.
      // Its code is not hashed: two functions are the same input here.
      return ['fn'];
    case 'symbol':
      // Version 1 hashed a symbol like `undefined`. Only the description is hashed.
      return ['sym', value.description ?? null];
  }
  if (value === null) {
    return ['null'];
  }
  if (typeof value !== 'object') {
    throw unsupported(path, typeof value);
  }
  if (value instanceof Date) {
    return ['date', String(value.getTime())];
  }
  const binary = encodeBinary(value);
  if (binary !== undefined) {
    return binary;
  }
  if (value instanceof URL) {
    return ['url', value.href];
  }
  if (value instanceof RegExp) {
    // `lastIndex` is iteration state, not part of the pattern.
    return ['regexp', value.source, value.flags];
  }
  if (ancestors.has(value)) {
    throw new IdempotencyPayloadError('circular', { path: describePath(path) });
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const items: CanonicalNode[] = [];
      for (let index = 0; index < value.length; index++) {
        path.push(index);
        // A hole is not an `undefined` item: `[ , ]` and `[undefined]` differ.
        items.push(
          index in value ? canonicalNode(value[index], ancestors, path, toJsonDepth) : ['hole'],
        );
        path.pop();
      }
      return ['arr', ...items];
    }
    if (value instanceof Map) {
      const entries: CanonicalNode[] = [];
      let index = 0;
      for (const [k, v] of value) {
        path.push(`<map:${index++}>`);
        entries.push([
          'entry',
          canonicalNode(k, ancestors, path, toJsonDepth),
          canonicalNode(v, ancestors, path, toJsonDepth),
        ]);
        path.pop();
      }
      return ['map', ...sortEncoded(entries)];
    }
    if (value instanceof Set) {
      const items: CanonicalNode[] = [];
      let index = 0;
      for (const item of value) {
        path.push(`<set:${index++}>`);
        items.push(canonicalNode(item, ancestors, path, toJsonDepth));
        path.pop();
      }
      return ['set', ...sortEncoded(items)];
    }
    if (!isPlainObject(value)) {
      const name = constructorName(value, 'object');
      if (isBoxedPrimitive(value)) {
        return ['boxed', name, canonicalNode(value.valueOf(), ancestors, path, toJsonDepth)];
      }
      const toJSON = (value as { toJSON?: unknown }).toJSON;
      if (typeof toJSON !== 'function') {
        // A class instance without `toJSON` (`Blob`, `File`, a custom class): its constructor
        // name and own enumerable properties. State they do not expose (private fields,
        // internal slots such as a Blob's bytes) is not hashed, as in version 1, so two
        // instances differing only there share a hash. The tag keeps it apart from a plain
        // object with the same properties.
        return ['instance', name, ...encodeOwnProperties(value, ancestors, path, toJsonDepth)];
      }
      if (toJsonDepth >= MAX_TOJSON_DEPTH) {
        throw new IdempotencyPayloadError('too_deep', {
          path: describePath(path),
          type: name,
          maxToJsonDepth: MAX_TOJSON_DEPTH,
        });
      }
      let json: unknown;
      try {
        json = toJSON.call(value);
      } catch {
        throw unsupported(path, name);
      }
      // The constructor name keeps `Decimal("1")` apart from `"1"` and from another class
      // whose `toJSON` gives the same value. A `toJSON` returning `this` (or an ancestor) is
      // caught as circular because `value` is still in `ancestors`.
      return ['tojson', name, canonicalNode(json, ancestors, path, toJsonDepth + 1)];
    }
    return ['obj', ...encodeOwnProperties(value, ancestors, path, toJsonDepth)];
  } finally {
    ancestors.delete(value);
  }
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
function encodeOwnProperties(
  value: object,
  ancestors: Set<object>,
  path: (string | number)[],
  toJsonDepth: number,
): CanonicalNode[] {
  const obj = value as Record<string | symbol, unknown>;
  const entries: CanonicalNode[] = [];
  for (const key of Object.keys(obj).sort(compareStrings)) {
    path.push(key);
    entries.push([key, canonicalNode(obj[key], ancestors, path, toJsonDepth)]);
    path.pop();
  }
  const symbols = Object.getOwnPropertySymbols(obj).filter((symbol) =>
    Object.prototype.propertyIsEnumerable.call(obj, symbol),
  );
  if (symbols.length > 0) {
    const symbolEntries: CanonicalNode[] = [];
    for (const symbol of symbols) {
      const description = symbol.description ?? null;
      path.push(`<symbol:${description ?? ''}>`);
      symbolEntries.push([
        'sym',
        description,
        canonicalNode(obj[symbol], ancestors, path, toJsonDepth),
      ]);
      path.pop();
    }
    // Never equal to a string key `"symkeys"` entry: that entry's value is one node, and no
    // node is a three-item `sym` array (a symbol value encodes as `["sym", <description>]`).
    entries.push(['symkeys', ...sortEncoded(symbolEntries)]);
  }
  return entries;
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
  return JSON.stringify(canonicalNode(payload, new Set(), []));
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
  return createHash('sha256')
    .update(PAYLOAD_HASH_V2_DOMAIN)
    .update('\0')
    .update(canonicalIdempotencyJson(payload))
    .digest('hex');
}

const TAGS = ['$undefined', '$bigint', '$number', '$date', '$map', '$set'] as const;

function encodeValue(value: unknown, ancestors: Set<object>): unknown {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return { $undefined: true };
  }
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
    throw new TypeError('Idempotency result contains a circular reference');
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return Array.from(value, (item) => encodeValue(item, ancestors));
    }
    if (value instanceof Map) {
      return {
        $map: [...value.entries()].map(([k, v]) => [
          encodeValue(k, ancestors),
          encodeValue(v, ancestors),
        ]),
      };
    }
    if (value instanceof Set) {
      return { $set: [...value].map((item) => encodeValue(item, ancestors)) };
    }
    if (!isPlainObject(value)) {
      const toJSON = (value as { toJSON?: unknown }).toJSON;
      if (typeof toJSON === 'function') {
        return encodeValue(toJSON.call(value), ancestors);
      }
    }
    const obj = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(obj).map((key) => [escapeKey(key), encodeValue(obj[key], ancestors)]),
    );
  } finally {
    ancestors.delete(value);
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
  if (Array.isArray(value)) {
    return value.map(decodeValue);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  const only = keys.length === 1 ? keys[0] : undefined;
  const tag = TAGS.find((candidate) => candidate === only);
  if (tag !== undefined) {
    return decodeTag(tag, obj[tag]);
  }
  // Plain keys starting with `$` were escaped with one more `$` (see escapeKey).
  return Object.fromEntries(
    keys.map((key) => [key.startsWith('$') ? key.slice(1) : key, decodeValue(obj[key])]),
  );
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
