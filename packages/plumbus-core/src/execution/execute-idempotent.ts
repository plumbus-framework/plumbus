import { randomUUID } from 'node:crypto';
import { inspect, types as nodeTypes } from 'node:util';
import type { z } from 'zod';
import {
  IdempotencyAbortedError,
  IdempotencyConfigError,
  IdempotencyConflictError,
  IdempotencyPayloadError,
  isPlumbusError,
  UnauthorizedError,
} from '../errors/index.js';
import {
  buildIdempotencyStoreKey,
  hashIdempotencyPayload,
  type IdempotencyPrincipal,
  type IdempotencyRecord,
  type IdempotencyStore,
  isAnonymousIdempotencyPrincipal,
  legacyIdempotencyPayloadHash,
  parseIdempotencyTtl,
  principalsMatch,
  requiresTransactionalIdempotency,
  transactionalStoreProblem,
} from '../idempotency/index.js';
import type { CapabilityContract } from '../types/capability.js';
import type {
  ExecutionContext,
  PendingIdempotentCall,
  TransactionScope,
} from '../types/context.js';
import { evaluateAccess } from './authorization.js';
import { getCanonicalCapabilityName } from './canonical-name.js';
import {
  attachInputValidation,
  type CapabilityResult,
  type ExecuteCapabilityOptions,
  type ExecutionFailure,
  type ExecutionResult,
  executeCapability,
  recordAudit,
} from './capability-executor.js';
import { shouldUseTransactionalOutbox } from './transactional-outbox.js';

/** Longest idempotency key accepted (characters). */
export const MAX_IDEMPOTENCY_KEY_LENGTH = 255;

export interface ExecuteIdempotentOptions {
  /** The caller's idempotency key: one per logical operation, reused on retry. */
  key: string;
  /** Where claims and results live (shared across transports and instances when durable). */
  store: IdempotencyStore;
  /** Stored-result lifetime. Default: the capability policy `ttl`, else the store default. */
  ttlMs?: number;
  /**
   * The input exactly as the transport received it, before any parsing, when `input` is not
   * that (for example `@plumbus/api` hands the capability its already-parsed input, as it
   * did in 0.3.1). The payload hash is computed from `capability.input.parse(hashInput)`, so
   * a key sent over HTTP and retried over MCP hashes the same value even when the input
   * schema transforms it. The capability still runs with `input`. Default: `input`.
   */
  hashInput?: unknown;
}

/** Result of {@link executeIdempotent}: `replayed` is true when the stored result was returned. */
export type IdempotentCapabilityResult<T = unknown> =
  | (ExecutionResult<T> & { replayed: boolean })
  | ExecutionFailure;

/** Stored-result TTL from the capability policy, when it declares one. */
export function capabilityIdempotencyTtlMs(capability: CapabilityContract): number | undefined {
  const ttl = capability.idempotency?.ttl;
  return ttl === undefined ? undefined : parseIdempotencyTtl(ttl);
}

/**
 * Environment variable choosing the payload hash written to the store: `v1` writes the
 * hash of core 0.8.9 and earlier, for a rolling upgrade in which instances not yet upgraded
 * share the store; anything else (the default) writes `v2`. Both versions are always read.
 */
export const IDEMPOTENCY_HASH_VERSION_ENV = 'PLUMBUS_IDEMPOTENCY_HASH_VERSION';

function writesLegacyHash(): boolean {
  return process.env[IDEMPOTENCY_HASH_VERSION_ENV]?.trim().toLowerCase() === 'v1';
}

/** Stores already warned about (one warning each per process, not per call). */
const legacyMatchWarned = new WeakSet<IdempotencyStore>();
const legacyWriteWarned = new WeakSet<IdempotencyStore>();

function warnOnce(
  warned: WeakSet<IdempotencyStore>,
  store: IdempotencyStore,
  ctx: ExecutionContext,
  message: string,
  meta: Record<string, unknown>,
): void {
  if (warned.has(store)) return;
  warned.add(store);
  ctx.logger.warn(message, meta);
}

/** The other version's hash of the same input, or `undefined` when it cannot be computed. */
function alternateHash(data: unknown, legacyPrimary: boolean): string | undefined {
  try {
    return legacyPrimary ? hashIdempotencyPayload(data) : legacyIdempotencyPayloadHash(data);
  } catch {
    return undefined;
  }
}

function failure(error: ExecutionFailure['error']): ExecutionFailure {
  return { success: false, error };
}

async function replay<T>(
  ctx: ExecutionContext,
  capability: CapabilityContract,
  canonicalName: string,
  record: Pick<IdempotencyRecord, 'result' | 'correlationId'>,
): Promise<IdempotentCapabilityResult<T>> {
  const current = ctx.__runtime?.correlationId;
  const original = record.correlationId ?? current;
  const replayCtx: ExecutionContext = {
    ...ctx,
    __runtime: { ...ctx.__runtime, correlationId: original },
  };
  await recordAudit(replayCtx, capability, canonicalName, 'success', {
    idempotentReplay: true,
    ...(current !== undefined && current !== original ? { replayCorrelationId: current } : {}),
  });
  return { success: true, data: record.result as T, replayed: true };
}

/** Why this call would not run in a database transaction, or `undefined` when it would. */
function transactionProblem(
  capability: CapabilityContract,
  ctx: ExecutionContext,
): string | undefined {
  if (!shouldUseTransactionalOutbox(capability, ctx)) {
    return 'it does not run in a transaction (see execution.transactionalOutbox)';
  }
  const runtime = ctx.__runtime;
  if (runtime?.transactionScope === undefined) {
    return runtime?.withTransaction === undefined
      ? 'this context has no database transaction'
      : undefined;
  }
  // Inside a caller's transaction the result is stored with it, and given up with it.
  return runtime.deferredPostCommit === undefined || runtime.deferredRollback === undefined
    ? "its caller's transaction runner provides no deferred and rollback callbacks"
    : undefined;
}

type PendingOutcome = Awaited<PendingIdempotentCall['result']>;

type IsolateResult = { ok: true; value: unknown } | { ok: false };

function setOwnDataProperty(target: Record<string, unknown>, key: string, value: unknown): void {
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

const MAX_ISOLATION_DEPTH = 512;

function hasOnlyStandardOwnProps(obj: object, expectedNames?: readonly string[]): boolean {
  if (Object.getOwnPropertySymbols(obj).length > 0) return false;
  const ownNames = Object.getOwnPropertyNames(obj);
  if (expectedNames === undefined) {
    return ownNames.length === 0;
  }
  if (ownNames.length !== expectedNames.length) return false;
  for (let i = 0; i < expectedNames.length; i++) {
    if (ownNames[i] !== expectedNames[i]) return false;
  }
  return true;
}

type TypedArrayCtor = new (
  buffer: ArrayBufferLike,
  byteOffset?: number,
  length?: number,
) => ArrayBufferView;

const STANDARD_TYPED_ARRAY_CTORS = new Map<object, TypedArrayCtor>([
  [Uint8Array.prototype, Uint8Array as unknown as TypedArrayCtor],
  [Int8Array.prototype, Int8Array as unknown as TypedArrayCtor],
  [Uint8ClampedArray.prototype, Uint8ClampedArray as unknown as TypedArrayCtor],
  [Int16Array.prototype, Int16Array as unknown as TypedArrayCtor],
  [Uint16Array.prototype, Uint16Array as unknown as TypedArrayCtor],
  [Int32Array.prototype, Int32Array as unknown as TypedArrayCtor],
  [Uint32Array.prototype, Uint32Array as unknown as TypedArrayCtor],
  [Float32Array.prototype, Float32Array as unknown as TypedArrayCtor],
  [Float64Array.prototype, Float64Array as unknown as TypedArrayCtor],
  [BigInt64Array.prototype, BigInt64Array as unknown as TypedArrayCtor],
  [BigUint64Array.prototype, BigUint64Array as unknown as TypedArrayCtor],
]);
if (typeof globalThis.Float16Array === 'function') {
  STANDARD_TYPED_ARRAY_CTORS.set(
    globalThis.Float16Array.prototype,
    globalThis.Float16Array as unknown as TypedArrayCtor,
  );
}

const INSPECT_NO_EXTRA_OPTS = {
  maxArrayLength: 0,
  depth: 0,
  customInspect: false,
  showHidden: true,
  getters: false,
  colors: false,
  breakLength: Infinity,
} as const;

const TYPED_ARRAY_BYTE_LENGTH_GETTER = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype),
  'byteLength',
)?.get;
const DATA_VIEW_BYTE_LENGTH_GETTER = Object.getOwnPropertyDescriptor(
  DataView.prototype,
  'byteLength',
)?.get;
const ARRAY_BUFFER_BYTE_LENGTH_GETTER = Object.getOwnPropertyDescriptor(
  ArrayBuffer.prototype,
  'byteLength',
)?.get;
const SHARED_ARRAY_BUFFER_BYTE_LENGTH_GETTER =
  typeof SharedArrayBuffer !== 'undefined'
    ? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength')?.get
    : undefined;

function getIntrinsicBufferByteLength(buf: ArrayBufferLike): number {
  if (buf instanceof ArrayBuffer && ARRAY_BUFFER_BYTE_LENGTH_GETTER) {
    return ARRAY_BUFFER_BYTE_LENGTH_GETTER.call(buf) as number;
  }
  if (
    typeof SharedArrayBuffer !== 'undefined' &&
    buf instanceof SharedArrayBuffer &&
    SHARED_ARRAY_BUFFER_BYTE_LENGTH_GETTER
  ) {
    return SHARED_ARRAY_BUFFER_BYTE_LENGTH_GETTER.call(buf) as number;
  }
  return buf.byteLength;
}

function getSafeViewByteLength(view: ArrayBufferView): number {
  try {
    if (view instanceof DataView) {
      return DATA_VIEW_BYTE_LENGTH_GETTER ? (DATA_VIEW_BYTE_LENGTH_GETTER.call(view) as number) : 0;
    }
    return TYPED_ARRAY_BYTE_LENGTH_GETTER
      ? (TYPED_ARRAY_BYTE_LENGTH_GETTER.call(view) as number)
      : 0;
  } catch {
    return 0;
  }
}

/**
 * Inspect `prop` along `obj`'s prototype chain up to `stopProto` without invoking
 * getters. Returns `{ ok: false }` if an accessor descriptor is encountered or the
 * chain does not reach `stopProto`.
 */
function getDataMethod(
  obj: object,
  prop: PropertyKey,
  stopProto: object,
): { ok: true; fn: unknown } | { ok: false } {
  let cur: object | null = obj;
  while (cur !== null && cur !== stopProto) {
    const desc = Object.getOwnPropertyDescriptor(cur, prop);
    if (desc !== undefined) {
      if (desc.get !== undefined || desc.set !== undefined) {
        return { ok: false };
      }
      return { ok: true, fn: desc.value };
    }
    cur = Object.getPrototypeOf(cur);
  }
  if (cur === stopProto) {
    const desc = Object.getOwnPropertyDescriptor(stopProto, prop);
    if (desc !== undefined && (desc.get !== undefined || desc.set !== undefined)) {
      return { ok: false };
    }
    return { ok: true, fn: desc?.value };
  }
  return { ok: false };
}

const TYPED_ARRAY_BUILTIN_PROPS = [
  'BYTES_PER_ELEMENT',
  'length',
  'byteLength',
  'byteOffset',
  'buffer',
  'parent',
  'offset',
] as const;

function hasOwnTypedArrayBuiltinProp(obj: object): boolean {
  for (let i = 0; i < TYPED_ARRAY_BUILTIN_PROPS.length; i++) {
    if (Object.hasOwn(obj, TYPED_ARRAY_BUILTIN_PROPS[i] as string)) {
      return true;
    }
  }
  return false;
}

function hasExtraOwnPropsOnTypedArray(
  obj: ArrayBufferView,
  makeCleanView: () => ArrayBufferView,
): boolean {
  if (Object.getOwnPropertySymbols(obj).length > 0) return true;
  // Check built-in TypedArray/Buffer property names BEFORE reading `.length` or calling
  // `util.inspect(..., { showHidden: true })` so own getters (including throwing `length`
  // or `BYTES_PER_ELEMENT` getters) are never invoked.
  if (hasOwnTypedArrayBuiltinProp(obj)) return true;
  const len = (obj as Uint8Array).length;
  if (len <= 1024) {
    return Object.getOwnPropertyNames(obj).length !== len;
  }
  return inspect(obj, INSPECT_NO_EXTRA_OPTS) !== inspect(makeCleanView(), INSPECT_NO_EXTRA_OPTS);
}

const NO_TOJSON_KEY = Symbol('no-tojson-key');
// Cumulative binary-byte threshold above which eager legacy v1 hashing (`Object.keys(typed).sort()`
// / `Buffer.toJSON()`) would measurably block the event loop on non-isolated graphs.
const LARGE_V1_BINARY_LENGTH = 16_384;

interface SingleReadHashViewResult<T> {
  view: T;
  hasUncapturedAlternateState: () => boolean;
  shouldDeferAlternateHash: () => boolean;
  shouldDisallowAlternateHash: () => boolean;
}

const ARRAY_INDEX_KEY_RE = /^(?:0|[1-9]\d*)$/;

function isArrayIndexKey(name: string): boolean {
  return ARRAY_INDEX_KEY_RE.test(name) && Number(name) < 0xffff_ffff;
}

function hasArrayAccessorElement(arr: object): boolean {
  let cur: object | null = arr;
  while (cur !== null && cur !== Array.prototype && cur !== Object.prototype) {
    const names = Object.getOwnPropertyNames(cur);
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      if (name === undefined || !isArrayIndexKey(name)) continue;
      const desc = Object.getOwnPropertyDescriptor(cur, name);
      if (desc && (desc.get !== undefined || desc.set !== undefined)) {
        return true;
      }
    }
    cur = Object.getPrototypeOf(cur);
  }
  return false;
}

/**
 * Wrap a non-detachable object graph in a lightweight read-once view for synchronous
 * hashing so computing both the primary hash and alternate fallback hash observes the
 * exact same single read of every accessor property, iterator, Date/URL/RegExp/binary
 * leaf, and `toJSON()` hook, including inside frozen objects/arrays, class instances,
 * Maps, and Sets.
 */
interface AncestorNode {
  readonly obj: object;
  readonly wrapped: object;
  readonly parent: AncestorNode | null;
}

function findAncestorWrapped(chain: AncestorNode | null, target: object): object | undefined {
  let cur = chain;
  while (cur !== null) {
    if (cur.obj === target) return cur.wrapped;
    cur = cur.parent;
  }
  return undefined;
}

function createSingleReadHashView<T>(
  root: T,
  deferCustomIterLeafSnapshot = false,
): SingleReadHashViewResult<T> {
  const proxyCache = new WeakMap<object, { wrapped: object; epoch: number }>();
  const containerBinaryBytes = new WeakMap<object, number>();
  // Monotonically incremented whenever user code executes during traversal (accessor
  // getters, custom `map()`, custom Map/Set iterators, custom `toJSON()`, or user Proxies).
  // Reusing cached proxies while `sideEffectEpoch` is unchanged keeps shared DAGs O(N) in
  // memory (no exponential blowup), while any user side effect forces fresh snapshots on
  // subsequent visits to reused mutable scratch objects.
  let sideEffectEpoch = 0;
  // True whenever the graph contains any leaf/container whose alternate-version hash reads
  // mutable state not already snapshotted by the primary hash (uncloned binary/Date/URL/
  // RegExp/subclass/tagged leaves, custom Buffer.toJSON, custom Map/Set iterators/entries,
  // or non-plain objects with a `toJSON` property). When `deferAlternateHash` is also true
  // (cumulative binary bytes > 16 KiB), cross-version fallback is refused instead of
  // risking a post-claim mutation replaying a different stored record.
  let uncapturedAlternateState = false;
  let deferAlternateHash = false;
  let disallowAlternateHash = false;
  let binaryBytes = 0;

  // Copy ONLY the view's covered byte range via an intrinsic ArrayBuffer + Uint8Array
  // (neither v1 nor v2 hashes uncovered backing bytes or `byteOffset`, so copying only
  // the slice avoids O(views * backingBufferSize) work on small subarrays of large buffers).
  const cloneViewSlice = (
    buf: ArrayBufferLike,
    byteOffset: number,
    byteLength: number,
  ): ArrayBuffer => {
    const copy = new ArrayBuffer(byteLength);
    new Uint8Array(copy).set(new Uint8Array(buf, byteOffset, byteLength));
    return copy;
  };

  const isLeafUnwrapped = (v: object): boolean =>
    nodeTypes.isDate(v) ||
    nodeTypes.isRegExp(v) ||
    nodeTypes.isArrayBuffer(v) ||
    nodeTypes.isSharedArrayBuffer(v) ||
    ArrayBuffer.isView(v) ||
    nodeTypes.isBoxedPrimitive(v) ||
    nodeTypes.isPromise(v) ||
    nodeTypes.isWeakMap(v) ||
    nodeTypes.isWeakSet(v) ||
    v instanceof URL;

  const snapshotLeaf = (obj: object): object | undefined => {
    if (nodeTypes.isProxy(obj)) {
      uncapturedAlternateState = true;
      return undefined;
    }
    const proto = Object.getPrototypeOf(obj);
    // Only snapshot plain Dates so subclasses overriding `toISOString()` (e.g. TZDate)
    // keep identical v1 hashing with direct hashing.
    if (obj instanceof Date && proto === Date.prototype && hasOnlyStandardOwnProps(obj)) {
      return new Date(obj.getTime());
    }
    if (obj instanceof URL && proto === URL.prototype && hasOnlyStandardOwnProps(obj)) {
      return new URL(obj.href);
    }
    if (
      obj instanceof RegExp &&
      proto === RegExp.prototype &&
      hasOnlyStandardOwnProps(obj, ['lastIndex'])
    ) {
      const copy = new RegExp(obj.source, obj.flags);
      copy.lastIndex = obj.lastIndex;
      return copy;
    }
    if (Buffer.isBuffer(obj) && proto === Buffer.prototype) {
      if (
        hasOwnTypedArrayBuiltinProp(obj) ||
        Object.getOwnPropertyDescriptor(obj, 'constructor') !== undefined
      ) {
        uncapturedAlternateState = true;
        return undefined;
      }
      const toJsonProp = getDataMethod(obj, 'toJSON', Buffer.prototype);
      // Both v2 (`writeBinary`) and v1 (`Buffer.prototype.toJSON`) hash only raw bytes
      // when `toJSON` and `constructor` are unmodified, so copying the bytes safely
      // captures tagged and SharedArrayBuffer-backed Buffers too.
      if (toJsonProp.ok && toJsonProp.fn === Buffer.prototype.toJSON) {
        return Buffer.from(cloneViewSlice(obj.buffer, obj.byteOffset, obj.byteLength));
      }
      uncapturedAlternateState = true;
      return undefined;
    }
    if (proto === DataView.prototype && obj instanceof DataView) {
      if (!hasOnlyStandardOwnProps(obj)) {
        uncapturedAlternateState = true;
        return undefined;
      }
      return new DataView(cloneViewSlice(obj.buffer, obj.byteOffset, obj.byteLength));
    }
    if (ArrayBuffer.isView(obj)) {
      const TypedCtor = proto !== null ? STANDARD_TYPED_ARRAY_CTORS.get(proto) : undefined;
      if (!TypedCtor) {
        uncapturedAlternateState = true;
        return undefined;
      }
      const typed = obj as Uint8Array;
      if (
        hasExtraOwnPropsOnTypedArray(
          typed,
          () => new TypedCtor(typed.buffer, typed.byteOffset, typed.length),
        )
      ) {
        uncapturedAlternateState = true;
        return undefined;
      }
      return new TypedCtor(cloneViewSlice(typed.buffer, typed.byteOffset, typed.byteLength));
    }
    if (proto === ArrayBuffer.prototype && obj instanceof ArrayBuffer) {
      if (!hasOnlyStandardOwnProps(obj)) {
        uncapturedAlternateState = true;
        return undefined;
      }
      return cloneViewSlice(obj, 0, getIntrinsicBufferByteLength(obj));
    }
    if (
      typeof SharedArrayBuffer !== 'undefined' &&
      proto === SharedArrayBuffer.prototype &&
      obj instanceof SharedArrayBuffer
    ) {
      if (!hasOnlyStandardOwnProps(obj)) {
        uncapturedAlternateState = true;
        return undefined;
      }
      const copy = new SharedArrayBuffer(obj.byteLength);
      new Uint8Array(copy).set(new Uint8Array(obj));
      return copy;
    }
    return undefined;
  };

  const recordBinaryBytes = (bytes: number): void => {
    if (bytes <= 0) return;
    binaryBytes += bytes;
    if (binaryBytes > LARGE_V1_BINARY_LENGTH) {
      deferAlternateHash = true;
    }
  };

  const wrap = <V>(
    val: V,
    countBytes = true,
    ancestors: AncestorNode | null = null,
    skipLeafSnapshot = false,
  ): V => {
    if (typeof val === 'function') {
      // Functions can carry own `toJSON()` properties or have one attached mid-claim,
      // which v1 (`JSON.stringify`) reads while v2 ignores.
      uncapturedAlternateState = true;
      return val;
    }
    if (val === null || typeof val !== 'object') return val;
    const obj = val as object;
    if (countBytes && ArrayBuffer.isView(obj)) {
      // Count binary bytes on EVERY property/element read (including repeated references to
      // the same view).
      recordBinaryBytes(getSafeViewByteLength(obj));
    }
    // Preserve true circular references by returning the exact ancestor wrapper.
    const cycleWrapped = findAncestorWrapped(ancestors, obj);
    if (cycleWrapped !== undefined) {
      return cycleWrapped as V;
    }
    const isObjUserProxy = nodeTypes.isProxy(obj);
    if (!isObjUserProxy) {
      // Reuse the cached wrapper for shared DAG nodes whenever no user side-effect code
      // has executed since it was created, keeping DAG memory O(N) while still giving
      // reused mutable scratch objects fresh snapshots after any getter/iterator/map call.
      const cachedEntry = proxyCache.get(obj);
      if (cachedEntry !== undefined && cachedEntry.epoch === sideEffectEpoch) {
        if (countBytes) {
          const cachedBytes = containerBinaryBytes.get(cachedEntry.wrapped);
          if (cachedBytes !== undefined) {
            recordBinaryBytes(cachedBytes);
          }
        }
        return cachedEntry.wrapped as V;
      }
    }
    if (isLeafUnwrapped(obj)) {
      if (skipLeafSnapshot) {
        uncapturedAlternateState = true;
        return val;
      }
      const leafCopy = snapshotLeaf(obj);
      if (leafCopy !== undefined) {
        proxyCache.set(obj, { wrapped: leafCopy, epoch: sideEffectEpoch });
        return leafCopy as unknown as V;
      }
      // Any leaf that could not be safely cloned (boxed primitives, Promises, WeakMaps,
      // WeakSets, cross-realm/subclassed/tagged leaves, custom Buffer.toJSON) keeps its
      // identity and marks `uncapturedAlternateState` so deferred (>16 KiB) cross-version
      // fallback never runs against live mutable alternate-only state.
      uncapturedAlternateState = true;
      return val;
    }

    const proto = Object.getPrototypeOf(obj);
    if (obj instanceof Map) {
      // Inspect `Symbol.iterator` and `entries` via descriptors without invoking getters so
      // a Map with a throwing `get entries()` still succeeds on fresh v2 calls.
      const iterProp = getDataMethod(obj, Symbol.iterator, Map.prototype);
      const entriesProp = getDataMethod(obj, 'entries', Map.prototype);
      if (
        iterProp.ok &&
        iterProp.fn === Map.prototype[Symbol.iterator] &&
        entriesProp.ok &&
        entriesProp.fn === Map.prototype.entries
      ) {
        const copy = new Map<unknown, unknown>();
        const childAncestors: AncestorNode = { obj, wrapped: copy, parent: ancestors };
        const bytesBefore = binaryBytes;
        for (const [k, v] of obj) {
          copy.set(wrap(k, true, childAncestors), wrap(v, true, childAncestors));
        }
        const delta = binaryBytes - bytesBefore;
        if (delta > 0) {
          containerBinaryBytes.set(copy, delta);
        }
        if (!countBytes) {
          binaryBytes = bytesBefore;
          deferAlternateHash = binaryBytes > LARGE_V1_BINARY_LENGTH;
        }
        proxyCache.set(obj, { wrapped: copy, epoch: sideEffectEpoch });
        return copy as unknown as V;
      }
      uncapturedAlternateState = true;
      const sameIteratorMethod = iterProp.ok && entriesProp.ok && iterProp.fn === entriesProp.fn;
      if (!sameIteratorMethod) {
        // When `entries` and `[Symbol.iterator]` differ, v2 and v1 invoke distinct
        // custom iterators and can observe different values or double-read element getters.
        disallowAlternateHash = true;
      }
      let cachedIter: unknown[] | undefined;
      let cachedEntries: unknown[] | undefined;
      let iterBytes = 0;
      let entriesBytes = 0;
      let mapAncestors!: AncestorNode;
      const trackSeenIterRef = (seen: Set<object>, value: unknown): void => {
        if (value !== null && typeof value === 'object') {
          if (seen.has(value)) {
            // Reused object/leaf yielded multiple times by a custom iterator can be
            // observed differently by lazy v2 vs eager `Array.from()` in v1.
            disallowAlternateHash = true;
          } else {
            seen.add(value);
          }
        }
      };
      const mapProxy: object = new Proxy(new Map<unknown, unknown>(), {
        getPrototypeOf() {
          return Reflect.getPrototypeOf(obj);
        },
        get(_t, prop) {
          if (prop === Symbol.iterator) {
            return function* () {
              if (!cachedIter) {
                const items: unknown[] = [];
                const seenRefs = new Set<object>();
                const bytesBefore = binaryBytes;
                for (const entry of obj as Map<unknown, unknown>) {
                  sideEffectEpoch += 1;
                  let wrappedEntry: unknown;
                  if (Array.isArray(entry)) {
                    trackSeenIterRef(seenRefs, entry[0]);
                    trackSeenIterRef(seenRefs, entry[1]);
                    wrappedEntry = [
                      wrap(entry[0], true, mapAncestors, deferCustomIterLeafSnapshot),
                      wrap(entry[1], true, mapAncestors, deferCustomIterLeafSnapshot),
                    ];
                  } else {
                    trackSeenIterRef(seenRefs, entry);
                    wrappedEntry = wrap(entry, true, mapAncestors, deferCustomIterLeafSnapshot);
                  }
                  items.push(wrappedEntry);
                  yield wrappedEntry;
                }
                cachedIter = items;
                iterBytes = binaryBytes - bytesBefore;
                if (sameIteratorMethod) {
                  cachedEntries = cachedIter;
                  entriesBytes = iterBytes;
                }
              } else {
                if (iterBytes > 0) recordBinaryBytes(iterBytes);
                yield* cachedIter;
              }
            };
          }
          if (prop === 'entries') {
            return function* () {
              if (!cachedEntries) {
                const items: unknown[] = [];
                const seenRefs = new Set<object>();
                const bytesBefore = binaryBytes;
                for (const entry of (obj as Map<unknown, unknown>).entries()) {
                  sideEffectEpoch += 1;
                  let wrappedEntry: unknown;
                  if (Array.isArray(entry)) {
                    trackSeenIterRef(seenRefs, entry[0]);
                    trackSeenIterRef(seenRefs, entry[1]);
                    wrappedEntry = [
                      wrap(entry[0], true, mapAncestors, deferCustomIterLeafSnapshot),
                      wrap(entry[1], true, mapAncestors, deferCustomIterLeafSnapshot),
                    ];
                  } else {
                    trackSeenIterRef(seenRefs, entry);
                    wrappedEntry = wrap(entry, true, mapAncestors, deferCustomIterLeafSnapshot);
                  }
                  items.push(wrappedEntry);
                  yield wrappedEntry;
                }
                cachedEntries = items;
                entriesBytes = binaryBytes - bytesBefore;
                if (sameIteratorMethod && !cachedIter) {
                  cachedIter = cachedEntries;
                  iterBytes = entriesBytes;
                }
              } else {
                if (entriesBytes > 0) recordBinaryBytes(entriesBytes);
                yield* cachedEntries;
              }
            };
          }
          sideEffectEpoch += 1;
          const raw = Reflect.get(obj, prop, obj);
          return typeof raw === 'function' ? raw.bind(obj) : wrap(raw, true, mapAncestors);
        },
      });
      mapAncestors = { obj, wrapped: mapProxy, parent: ancestors };
      return mapProxy as unknown as V;
    }
    if (obj instanceof Set) {
      const iterProp = getDataMethod(obj, Symbol.iterator, Set.prototype);
      if (iterProp.ok && iterProp.fn === Set.prototype[Symbol.iterator]) {
        const copy = new Set<unknown>();
        const childAncestors: AncestorNode = { obj, wrapped: copy, parent: ancestors };
        const bytesBefore = binaryBytes;
        for (const item of obj) {
          copy.add(wrap(item, true, childAncestors));
        }
        const delta = binaryBytes - bytesBefore;
        if (delta > 0) {
          containerBinaryBytes.set(copy, delta);
        }
        if (!countBytes) {
          binaryBytes = bytesBefore;
          deferAlternateHash = binaryBytes > LARGE_V1_BINARY_LENGTH;
        }
        proxyCache.set(obj, { wrapped: copy, epoch: sideEffectEpoch });
        return copy as unknown as V;
      }
      uncapturedAlternateState = true;
      let cachedIter: unknown[] | undefined;
      let iterBytes = 0;
      let setAncestors!: AncestorNode;
      const setProxy: object = new Proxy(new Set<unknown>(), {
        getPrototypeOf() {
          return Reflect.getPrototypeOf(obj);
        },
        get(_t, prop) {
          if (prop === Symbol.iterator) {
            return function* () {
              if (!cachedIter) {
                const items: unknown[] = [];
                const seenRefs = new Set<object>();
                const bytesBefore = binaryBytes;
                for (const item of obj as Set<unknown>) {
                  sideEffectEpoch += 1;
                  if (item !== null && typeof item === 'object') {
                    if (seenRefs.has(item)) {
                      disallowAlternateHash = true;
                    } else {
                      seenRefs.add(item);
                    }
                  }
                  const wrappedItem = wrap(item, true, setAncestors, deferCustomIterLeafSnapshot);
                  items.push(wrappedItem);
                  yield wrappedItem;
                }
                cachedIter = items;
                iterBytes = binaryBytes - bytesBefore;
              } else {
                if (iterBytes > 0) recordBinaryBytes(iterBytes);
                yield* cachedIter;
              }
            };
          }
          sideEffectEpoch += 1;
          const raw = Reflect.get(obj, prop, obj);
          return typeof raw === 'function' ? raw.bind(obj) : wrap(raw, true, setAncestors);
        },
      });
      setAncestors = { obj, wrapped: setProxy, parent: ancestors };
      return setProxy as unknown as V;
    }

    const isArray = Array.isArray(obj);
    let isCleanStandardArray = false;
    if (isArray) {
      // `canonicalizeV1` invokes `value.map(...)` (which also reads `constructor[Symbol.species]`);
      // custom array subclasses, overridden `map`, or own `constructor` can read mutable external
      // state during deferred v1 hashing.
      if (proto !== Array.prototype) {
        uncapturedAlternateState = true;
      } else {
        const mapProp = getDataMethod(obj, 'map', Array.prototype);
        const hasOwnCtor = Object.getOwnPropertyDescriptor(obj, 'constructor') !== undefined;
        if (!mapProp.ok || mapProp.fn !== Array.prototype.map || hasOwnCtor) {
          uncapturedAlternateState = true;
        } else {
          isCleanStandardArray = true;
        }
      }
    }
    // Capture array index accessor presence eagerly BEFORE v2 reads any indices, so a
    // self-replacing getter (`get 0() { delete this[0]; this[0] = 2; return 1; }`) on a
    // custom-map array cannot hide itself before v1 invokes custom `map()`.
    const arrayHadAccessorElementOnEntry =
      isArray && !isCleanStandardArray && hasArrayAccessorElement(obj);
    if (!uncapturedAlternateState) {
      // Plain objects and arrays are not converted via `toJSON()` by v2, whereas v1
      // (`JSON.stringify`) calls own/inherited `toJSON()`. Flag any `toJSON` descriptor
      // along the prototype chain (without invoking getters) as uncaptured alternate state.
      let cur: object | null = obj;
      while (cur !== null) {
        if (Object.getOwnPropertyDescriptor(cur, 'toJSON') !== undefined) {
          uncapturedAlternateState = true;
          break;
        }
        cur = Object.getPrototypeOf(cur);
      }
    }
    // Capture prototype once so mid-claim `Object.setPrototypeOf()` cannot alter deferred hashing.
    const capturedProto = proto;
    // Use an unfrozen shadow target so wrapping frozen/non-configurable objects
    // (such as Zod `.readonly()` outputs or `Object.freeze()` graphs) never trips
    // JavaScript Proxy invariants when returning wrapped child views.
    const shadow: object = isArray ? [] : Object.create(capturedProto);
    const cachedProps = new Map<PropertyKey, unknown>();
    const HOLE_SENTINEL = Symbol('idempotency.arrayHole');
    const cachedRawArrayElements =
      isArray && !isCleanStandardArray ? new Map<string, unknown>() : undefined;
    let capturedBoundMapLength: number | undefined;
    let boundMapSnapshotted = false;
    const readArrayIndexRawNoAccessor = (
      idxKey: string,
    ): { ok: true; present: boolean; value: unknown } | { ok: false } => {
      let cur: object | null = obj;
      while (cur !== null) {
        const desc = Object.getOwnPropertyDescriptor(cur, idxKey);
        if (desc !== undefined) {
          if (desc.get !== undefined || desc.set !== undefined) {
            return { ok: false };
          }
          return { ok: true, present: true, value: desc.value };
        }
        cur = Object.getPrototypeOf(cur);
      }
      return { ok: true, present: false, value: HOLE_SENTINEL };
    };
    const pendingMetaBinaryProps = new Set<PropertyKey>();
    const cachedHas = new Map<PropertyKey, boolean>();
    const cachedDescs = new Map<PropertyKey, PropertyDescriptor | undefined>();
    let cachedStringKeys: string[] | undefined;
    let cachedOwnKeys: (string | symbol)[] | undefined;
    let cachedOwnKeysEpoch = -1;
    let perKeyToJson:
      | Map<
          string | symbol,
          { ok: true; value: unknown; bytes: number } | { ok: false; error: unknown }
        >
      | undefined;

    const getCachedDesc = (prop: PropertyKey): PropertyDescriptor | undefined => {
      if (cachedDescs.has(prop)) return cachedDescs.get(prop);
      const desc = Reflect.getOwnPropertyDescriptor(obj, prop);
      cachedDescs.set(prop, desc);
      return desc;
    };

    const isPropertyAccessor = (prop: PropertyKey): boolean => {
      const own = getCachedDesc(prop);
      if (own !== undefined) return own.get !== undefined;
      let cur = capturedProto;
      while (cur !== null && cur !== Object.prototype && cur !== Array.prototype) {
        const d = Object.getOwnPropertyDescriptor(cur, prop);
        if (d !== undefined) return d.get !== undefined;
        cur = Object.getPrototypeOf(cur);
      }
      return false;
    };

    let childAncestors!: AncestorNode;
    const proxy: object = new Proxy(shadow, {
      getPrototypeOf() {
        return capturedProto;
      },
      ownKeys() {
        if (!cachedStringKeys || !cachedOwnKeys) {
          const initial = Reflect.ownKeys(obj);
          cachedStringKeys = initial.filter((k): k is string => typeof k === 'string');
          cachedOwnKeys = initial;
          cachedOwnKeysEpoch = sideEffectEpoch;
          return cachedOwnKeys;
        }
        if (sideEffectEpoch !== cachedOwnKeysEpoch) {
          // A getter ran since string keys were captured: keep string keys pinned for
          // Pass 1/Pass 2 parity while refreshing symbol keys live so `Object.getOwnPropertySymbols()`
          // (called after string getters in v2) observes symbols added/removed by string getters.
          const liveSymbols = Reflect.ownKeys(obj).filter(
            (k): k is symbol => typeof k === 'symbol',
          );
          cachedOwnKeys = [...cachedStringKeys, ...liveSymbols];
          cachedOwnKeysEpoch = sideEffectEpoch;
        }
        return cachedOwnKeys;
      },
      has(_target, prop) {
        if (cachedHas.has(prop)) return cachedHas.get(prop) as boolean;
        const result = Reflect.has(obj, prop);
        cachedHas.set(prop, result);
        if (cachedRawArrayElements && typeof prop === 'string' && isArrayIndexKey(prop)) {
          if (cachedRawArrayElements.has(prop)) {
            const expected = cachedRawArrayElements.get(prop);
            const expectedPresent = expected !== HOLE_SENTINEL;
            if (result !== expectedPresent) {
              disallowAlternateHash = true;
            }
          } else if (
            boundMapSnapshotted &&
            capturedBoundMapLength !== undefined &&
            Number(prop) < capturedBoundMapLength
          ) {
            // Index was absent when `boundMap` snapshotted the array; a newly filled hole
            // means v1 and v2 observed different array states.
            if (result) {
              disallowAlternateHash = true;
            }
          } else if (!result) {
            cachedRawArrayElements.set(prop, HOLE_SENTINEL);
          }
        }
        return result;
      },
      getOwnPropertyDescriptor(target, prop) {
        const desc = getCachedDesc(prop);
        if (!desc) return undefined;
        if (isArray && prop === 'length') {
          const len = (obj as unknown[]).length;
          (target as unknown[]).length = len;
          return { value: len, writable: true, enumerable: false, configurable: false };
        }
        return {
          enumerable: desc.enumerable,
          configurable: true,
          writable: true,
          // `Object.keys()` only inspects `enumerable`; defer child wrapping until `get`
          // so descriptor checks never create duplicate child snapshots or count bytes twice.
          value: desc.get !== undefined ? undefined : desc.value,
        };
      },
      get(_target, prop) {
        if (cachedProps.has(prop)) {
          const cached = cachedProps.get(prop);
          // Account for binary bytes when a class metadata probe (`constructor` / `toJSON`)
          // precedes `writeOwnProperties` (skip metadata read and count once on property read).
          if (cached !== null && typeof cached === 'object') {
            const isMetaProp =
              !isArray &&
              capturedProto !== Object.prototype &&
              capturedProto !== null &&
              (prop === 'toJSON' || prop === 'constructor');
            let skipForMeta = false;
            if (isMetaProp && !pendingMetaBinaryProps.delete(prop)) {
              pendingMetaBinaryProps.add(prop);
              skipForMeta = true;
            }
            if (!skipForMeta) {
              if (ArrayBuffer.isView(cached)) {
                recordBinaryBytes(getSafeViewByteLength(cached));
              } else {
                const cachedBytes = containerBinaryBytes.get(cached);
                if (cachedBytes !== undefined) {
                  recordBinaryBytes(cachedBytes);
                }
              }
            }
          }
          return cached;
        }
        if (isCleanStandardArray) {
          if (prop === 'map') {
            cachedProps.set(prop, Array.prototype.map);
            return Array.prototype.map;
          }
          if (prop === 'constructor') {
            cachedProps.set(prop, Array);
            return Array;
          }
        }
        if (isArray && prop === 'length') {
          const len = (obj as unknown[]).length;
          if (capturedBoundMapLength !== undefined && len !== capturedBoundMapLength) {
            disallowAlternateHash = true;
          }
          cachedProps.set(prop, len);
          return len;
        }
        // Always pass the real `obj` as receiver when reading properties so frozen-state checks,
        // private-field getters, and built-in slots match direct hashing.
        if (isObjUserProxy || isPropertyAccessor(prop)) {
          sideEffectEpoch += 1;
        }
        const raw = Reflect.get(obj, prop, obj);
        if (
          isArray &&
          !isCleanStandardArray &&
          prop === 'map' &&
          typeof raw === 'function' &&
          raw !== Array.prototype.map
        ) {
          // Only custom `map()` overrides bind to `obj` (native `Array.prototype.map` on
          // subclasses / own-constructor arrays stays on the proxy so cached index reads
          // preserve the single-read guarantee). If the array had accessor elements on entry
          // (or now), forbid cross-version fallback because custom `map()` reads raw `obj`.
          if (arrayHadAccessorElementOnEntry || hasArrayAccessorElement(obj)) {
            disallowAlternateHash = true;
          }
          const boundMap = (cb: unknown, ...rest: unknown[]): unknown => {
            // Verify no sibling getter mutated the live array's length, holes, or own/inherited
            // elements between v2 traversal and v1's custom `map()` invocation (and snapshot
            // current elements before calling custom `map()` so v1-primary mode catches later
            // mutations before v2 reads them). Never short-circuit with `[]`: in v1-primary
            // mode this call produces the primary hash, so we only set `disallowAlternateHash`
            // and always delegate to the real `map()`.
            if (cachedRawArrayElements) {
              const currentLen = (obj as unknown[]).length;
              const cachedLen = cachedProps.get('length');
              if (
                (cachedLen !== undefined && currentLen !== cachedLen) ||
                (capturedBoundMapLength !== undefined && currentLen !== capturedBoundMapLength)
              ) {
                disallowAlternateHash = true;
              }
              if (capturedBoundMapLength === undefined) {
                capturedBoundMapLength = currentLen;
              }
              for (const [idxKey, expectedRaw] of cachedRawArrayElements) {
                const live = readArrayIndexRawNoAccessor(idxKey);
                if (!live.ok) {
                  disallowAlternateHash = true;
                  continue;
                }
                if (expectedRaw === HOLE_SENTINEL) {
                  if (live.present) {
                    disallowAlternateHash = true;
                  }
                } else if (!live.present || !Object.is(live.value, expectedRaw)) {
                  disallowAlternateHash = true;
                }
              }
              if (!boundMapSnapshotted) {
                const seenKeys = new Set<string>();
                let cur: object | null = obj;
                while (cur !== null) {
                  for (const key of Object.getOwnPropertyNames(cur)) {
                    if (seenKeys.has(key) || !isArrayIndexKey(key)) continue;
                    seenKeys.add(key);
                    if (Number(key) >= currentLen) continue;
                    const live = readArrayIndexRawNoAccessor(key);
                    if (!live.ok) {
                      disallowAlternateHash = true;
                      continue;
                    }
                    if (!cachedRawArrayElements.has(key)) {
                      cachedRawArrayElements.set(key, live.present ? live.value : HOLE_SENTINEL);
                    }
                  }
                  cur = Object.getPrototypeOf(cur);
                }
                boundMapSnapshotted = true;
              }
            }
            const seenMappedObjs = new Set<object>();
            sideEffectEpoch += 1;
            const wrappedCb =
              typeof cb === 'function'
                ? (el: unknown, idx: number, arr: unknown) => {
                    const idxKey = String(idx);
                    const isObj = el !== null && typeof el === 'object';
                    const isReusedInMap = isObj && seenMappedObjs.has(el as object);
                    if (isReusedInMap) {
                      disallowAlternateHash = true;
                    } else if (isObj) {
                      seenMappedObjs.add(el as object);
                    }
                    let wrappedEl: unknown;
                    const matchesCapturedSlot =
                      !isReusedInMap &&
                      cachedRawArrayElements !== undefined &&
                      cachedRawArrayElements.has(idxKey) &&
                      Object.is(cachedRawArrayElements.get(idxKey), el);
                    if (matchesCapturedSlot && cachedProps.has(idxKey)) {
                      // Reuse the exact wrapper captured during the first pass so element
                      // getters execute once across primary and alternate hashes.
                      wrappedEl = cachedProps.get(idxKey);
                    } else {
                      if (!matchesCapturedSlot) {
                        disallowAlternateHash = true;
                      }
                      sideEffectEpoch += 1;
                      wrappedEl = wrap(el, true, childAncestors);
                      if (matchesCapturedSlot && !cachedProps.has(idxKey)) {
                        cachedProps.set(idxKey, wrappedEl);
                      }
                    }
                    return (cb as (v: unknown, i: number, a: unknown) => unknown).call(
                      rest[0],
                      wrappedEl,
                      idx,
                      arr,
                    );
                  }
                : cb;
            return rest.length > 0
              ? Reflect.apply(raw, obj, [wrappedCb, ...rest])
              : Reflect.apply(raw, obj, [wrappedCb]);
          };
          cachedProps.set(prop, boundMap);
          return boundMap;
        }
        if (cachedRawArrayElements && typeof prop === 'string' && isArrayIndexKey(prop)) {
          const present = cachedHas.has(prop)
            ? (cachedHas.get(prop) as boolean)
            : Reflect.has(obj, prop);
          if (cachedRawArrayElements.has(prop)) {
            const expected = cachedRawArrayElements.get(prop);
            if (expected === HOLE_SENTINEL) {
              if (present) {
                disallowAlternateHash = true;
              }
            } else if (!present || !Object.is(raw, expected)) {
              disallowAlternateHash = true;
            }
          } else if (
            boundMapSnapshotted &&
            capturedBoundMapLength !== undefined &&
            Number(prop) < capturedBoundMapLength
          ) {
            if (present) {
              disallowAlternateHash = true;
            }
          } else {
            cachedRawArrayElements.set(prop, present ? raw : HOLE_SENTINEL);
          }
        }
        if (prop === 'toJSON' && typeof raw === 'function') {
          // For plain objects, v2 hashes `toJSON` as `["fn"]` without invoking it, while v1
          // copies own properties onto a canonical object and calls `canonical.toJSON()`.
          // Returning the original callable preserves both the canonical receiver and any
          // custom properties on the function itself (e.g. `this.toJSON.version`).
          if (!isArray && (capturedProto === Object.prototype || capturedProto === null)) {
            cachedProps.set(prop, raw);
            return raw;
          }
          if (!perKeyToJson) {
            perKeyToJson = new Map();
          }
          const perKey = perKeyToJson;
          const memoToJson = function (this: unknown, ...args: unknown[]): unknown {
            if (this !== proxy && this !== obj) {
              return Reflect.apply(raw, this, args);
            }
            const cacheKey: string | symbol = args.length === 0 ? NO_TOJSON_KEY : String(args[0]);
            const hit = perKey.get(cacheKey);
            if (hit !== undefined) {
              if (hit.ok) {
                if (hit.bytes > 0) {
                  recordBinaryBytes(hit.bytes);
                }
                return hit.value;
              }
              throw hit.error;
            }
            try {
              sideEffectEpoch += 1;
              const converted = Reflect.apply(raw, obj, args);
              const bytesBefore = binaryBytes;
              const wrapped = wrap(converted, true, childAncestors);
              const delta = binaryBytes - bytesBefore;
              perKey.set(cacheKey, { ok: true, value: wrapped, bytes: delta });
              return wrapped;
            } catch (err) {
              perKey.set(cacheKey, { ok: false, error: err });
              throw err;
            }
          };
          cachedProps.set(prop, memoToJson);
          return memoToJson;
        }
        // v1 never reads an inherited `constructor` on non-arrays; skipping `wrap()` prevents
        // ordinary class instances from being falsely flagged as having function values.
        // For non-array class-instance metadata probes (`constructor` / `toJSON`) that hold a
        // binary value or binary-bearing container, defer counting until `writeOwnProperties`
        // reads the key. Plain/null-prototype objects are never probed for metadata before
        // `writeOwnProperties`, so their `toJSON`/`constructor` binary properties count immediately.
        const isMetaProp =
          !isArray &&
          capturedProto !== Object.prototype &&
          capturedProto !== null &&
          (prop === 'toJSON' || prop === 'constructor');
        const deferMetaBytes =
          isMetaProp && raw !== null && typeof raw === 'object' && typeof raw !== 'function';
        if (deferMetaBytes) {
          pendingMetaBinaryProps.add(prop);
        }
        const wrapped =
          prop === 'constructor' && !Object.hasOwn(obj, 'constructor')
            ? raw
            : wrap(raw, !deferMetaBytes, childAncestors);
        cachedProps.set(prop, wrapped);
        return wrapped;
      },
    });
    childAncestors = { obj, wrapped: proxy, parent: ancestors };
    if (!isObjUserProxy) {
      proxyCache.set(obj, { wrapped: proxy, epoch: sideEffectEpoch });
    }
    if (!isArray && proto !== Object.prototype && proto !== null) {
      const toJsonProp = getDataMethod(obj, 'toJSON', Object.prototype);
      if (!toJsonProp.ok || typeof toJsonProp.fn === 'function') {
        uncapturedAlternateState = true;
      }
    }
    return proxy as V;
  };

  return {
    view: wrap(root),
    hasUncapturedAlternateState: () => uncapturedAlternateState,
    shouldDeferAlternateHash: () => deferAlternateHash,
    shouldDisallowAlternateHash: () => disallowAlternateHash,
  };
}

function isPlainFixedArrayBuffer(buf: ArrayBufferLike): buf is ArrayBuffer {
  return (
    buf instanceof ArrayBuffer &&
    Object.getPrototypeOf(buf) === ArrayBuffer.prototype &&
    !(buf as { resizable?: boolean }).resizable &&
    hasOnlyStandardOwnProps(buf)
  );
}

function isolateValidatedValue(
  value: unknown,
  seen: Map<object, unknown>,
  clonedBuffers: Map<ArrayBuffer, ArrayBuffer>,
  ancestors: Set<object>,
  depth: number,
): IsolateResult {
  const cloneArrayBuffer = (buf: ArrayBuffer): ArrayBuffer => {
    const existing = clonedBuffers.get(buf);
    if (existing !== undefined) return existing;
    const copy = new ArrayBuffer(buf.byteLength);
    new Uint8Array(copy).set(new Uint8Array(buf));
    clonedBuffers.set(buf, copy);
    return copy;
  };
  if (value === null) return { ok: true, value: null };
  const t = typeof value;
  if (
    t === 'string' ||
    t === 'number' ||
    t === 'boolean' ||
    t === 'undefined' ||
    t === 'bigint' ||
    t === 'symbol'
  ) {
    return { ok: true, value };
  }
  if (t !== 'object') {
    return { ok: false };
  }
  if (depth > MAX_ISOLATION_DEPTH) {
    return { ok: false };
  }

  const obj = value as object;
  if (nodeTypes.isProxy(obj)) {
    return { ok: false };
  }
  if (ancestors.has(obj)) {
    return { ok: false };
  }
  if (seen.has(obj)) {
    return { ok: true, value: seen.get(obj) };
  }

  const proto = Object.getPrototypeOf(obj);

  if (proto === Date.prototype && obj instanceof Date) {
    if (!hasOnlyStandardOwnProps(obj)) return { ok: false };
    const copy = new Date(obj.getTime());
    const result = Object.isFrozen(obj) ? Object.freeze(copy) : copy;
    seen.set(obj, result);
    return { ok: true, value: result };
  }
  if (proto === RegExp.prototype && obj instanceof RegExp) {
    if (!hasOnlyStandardOwnProps(obj, ['lastIndex'])) return { ok: false };
    const copy = new RegExp(obj.source, obj.flags);
    copy.lastIndex = obj.lastIndex;
    const result = Object.isFrozen(obj) ? Object.freeze(copy) : copy;
    seen.set(obj, result);
    return { ok: true, value: result };
  }
  if (proto === URL.prototype && obj instanceof URL) {
    if (!hasOnlyStandardOwnProps(obj)) return { ok: false };
    const copy = new URL(obj.href);
    const result = Object.isFrozen(obj) ? Object.freeze(copy) : copy;
    seen.set(obj, result);
    return { ok: true, value: result };
  }
  if (Buffer.isBuffer(obj) && proto === Buffer.prototype) {
    if (!isPlainFixedArrayBuffer(obj.buffer)) {
      return { ok: false };
    }
    if (
      hasExtraOwnPropsOnTypedArray(obj, () =>
        Buffer.from(obj.buffer as ArrayBuffer, obj.byteOffset, obj.byteLength),
      )
    ) {
      return { ok: false };
    }
    const clonedBuf = cloneArrayBuffer(obj.buffer);
    const copy = Buffer.from(clonedBuf, obj.byteOffset, obj.byteLength);
    seen.set(obj, copy);
    return { ok: true, value: copy };
  }
  if (proto === DataView.prototype && obj instanceof DataView) {
    if (!isPlainFixedArrayBuffer(obj.buffer)) {
      return { ok: false };
    }
    if (!hasOnlyStandardOwnProps(obj)) return { ok: false };
    const clonedBuf = cloneArrayBuffer(obj.buffer);
    const copy = new DataView(clonedBuf, obj.byteOffset, obj.byteLength);
    const result = Object.isFrozen(obj) ? Object.freeze(copy) : copy;
    seen.set(obj, result);
    return { ok: true, value: result };
  }
  if (ArrayBuffer.isView(obj)) {
    if (!isPlainFixedArrayBuffer(obj.buffer)) {
      return { ok: false };
    }
    const TypedCtor = proto !== null ? STANDARD_TYPED_ARRAY_CTORS.get(proto) : undefined;
    if (!TypedCtor) return { ok: false };
    const typed = obj as Uint8Array;
    if (
      hasExtraOwnPropsOnTypedArray(
        typed,
        () => new TypedCtor(typed.buffer as ArrayBuffer, typed.byteOffset, typed.length),
      )
    ) {
      return { ok: false };
    }
    const clonedBuf = cloneArrayBuffer(typed.buffer as ArrayBuffer);
    const copy = new TypedCtor(clonedBuf, typed.byteOffset, typed.length);
    seen.set(obj, copy);
    return { ok: true, value: copy };
  }
  if (proto === ArrayBuffer.prototype && obj instanceof ArrayBuffer) {
    if (!isPlainFixedArrayBuffer(obj)) return { ok: false };
    const copy = cloneArrayBuffer(obj);
    const result = Object.isFrozen(obj) ? Object.freeze(copy) : copy;
    seen.set(obj, result);
    return { ok: true, value: result };
  }
  if (typeof SharedArrayBuffer !== 'undefined' && obj instanceof SharedArrayBuffer) {
    return { ok: false };
  }

  ancestors.add(obj);
  try {
    if (Array.isArray(obj)) {
      if (proto !== Array.prototype) return { ok: false };
      if (Object.getOwnPropertySymbols(obj).length > 0) return { ok: false };
      const keys = Object.keys(obj);
      // Standard arrays have only `'length'` as a non-enumerable own property.
      if (Object.getOwnPropertyNames(obj).length !== keys.length + 1) return { ok: false };
      const len = obj.length;
      const copy = new Array<unknown>(len);
      seen.set(obj, copy);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        if (key === undefined) continue;
        const idx = Number(key);
        if (!Number.isInteger(idx) || idx < 0 || idx >= len || String(idx) !== key) {
          return { ok: false };
        }
        const desc = Object.getOwnPropertyDescriptor(obj, key);
        if (!desc || desc.get !== undefined || desc.set !== undefined) {
          return { ok: false };
        }
        const item = isolateValidatedValue(desc.value, seen, clonedBuffers, ancestors, depth + 1);
        if (!item.ok) return item;
        copy[idx] = item.value;
      }
      return { ok: true, value: Object.isFrozen(obj) ? Object.freeze(copy) : copy };
    }
    if (proto === Map.prototype && obj instanceof Map) {
      if (!hasOnlyStandardOwnProps(obj)) return { ok: false };
      const copy = new Map<unknown, unknown>();
      seen.set(obj, copy);
      for (const [k, v] of obj) {
        const ik = isolateValidatedValue(k, seen, clonedBuffers, ancestors, depth + 1);
        if (!ik.ok) return ik;
        const iv = isolateValidatedValue(v, seen, clonedBuffers, ancestors, depth + 1);
        if (!iv.ok) return iv;
        copy.set(ik.value, iv.value);
      }
      return { ok: true, value: Object.isFrozen(obj) ? Object.freeze(copy) : copy };
    }
    if (proto === Set.prototype && obj instanceof Set) {
      if (!hasOnlyStandardOwnProps(obj)) return { ok: false };
      const copy = new Set<unknown>();
      seen.set(obj, copy);
      for (const item of obj) {
        const ii = isolateValidatedValue(item, seen, clonedBuffers, ancestors, depth + 1);
        if (!ii.ok) return ii;
        copy.add(ii.value);
      }
      return { ok: true, value: Object.isFrozen(obj) ? Object.freeze(copy) : copy };
    }
    if (proto !== Object.prototype && proto !== null) {
      return { ok: false };
    }
    if (Object.getOwnPropertySymbols(obj).length > 0) {
      return { ok: false };
    }
    const keys = Object.keys(obj);
    if (Object.getOwnPropertyNames(obj).length !== keys.length) {
      return { ok: false };
    }
    const copy: Record<string, unknown> =
      proto === null ? (Object.create(null) as Record<string, unknown>) : {};
    seen.set(obj, copy);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (key === undefined) continue;
      const desc = Object.getOwnPropertyDescriptor(obj, key);
      if (!desc || desc.get !== undefined || desc.set !== undefined) {
        return { ok: false };
      }
      const iv = isolateValidatedValue(desc.value, seen, clonedBuffers, ancestors, depth + 1);
      if (!iv.ok) return iv;
      setOwnDataProperty(copy, key, iv.value);
    }
    return { ok: true, value: Object.isFrozen(obj) ? Object.freeze(copy) : copy };
  } finally {
    ancestors.delete(obj);
  }
}

/**
 * Snapshot a validated input into a detached copy so in-process caller mutations of
 * reference-preserving schemas (such as `z.custom` or `z.any().refine`) across an async
 * `store.claim()` or handler await cannot alter the payload between hashing and handler execution.
 * Requires exact built-in prototypes, preserves shared object and backing `ArrayBuffer`
 * references as well as view offsets, and rejects non-enumerable/symbol/accessor/custom
 * properties, subclasses, `SharedArrayBuffer`, cycles, and excessive nesting depth
 * (`{ ok: false }`). Non-detachable values run a single-pass hash verification immediately
 * before invoking the handler.
 */
function tryIsolateValidatedInput(value: unknown): IsolateResult {
  try {
    return isolateValidatedValue(value, new Map(), new Map(), new Set(), 0);
  } catch {
    return { ok: false };
  }
}

/**
 * @internal Shared by {@link executeIdempotent} and nested `ctx.capabilities.invoke`.
 * `execute` runs the capability (with the context and options it is given) when the key is new.
 */
export async function runIdempotent<T>(
  capability: CapabilityContract,
  ctx: ExecutionContext,
  rawInput: unknown,
  options: ExecuteIdempotentOptions,
  execute: (
    execCtx: ExecutionContext,
    execOptions?: ExecuteCapabilityOptions,
  ) => Promise<CapabilityResult<T>>,
): Promise<IdempotentCapabilityResult<T>> {
  const canonicalName = getCanonicalCapabilityName(capability);
  const { key, store } = options;

  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    return failure(
      ctx.errors.validation(
        `Idempotency key must be a non-empty string of at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`,
        { capability: canonicalName },
      ),
    );
  }

  // Invalid input and denied access never touch the store; the executor reports (and audits)
  // them exactly as for a call without a key. A stored result is only replayed to a caller
  // that is still allowed to run the capability.
  const parsed = capability.input.safeParse(rawInput);
  if (!parsed.success) {
    const result = await execute(
      ctx,
      attachInputValidation({}, { status: 'invalid', capability, issues: parsed.error.issues }),
    );
    return result.success ? { ...result, replayed: false } : result;
  }

  const executeWithoutClaim = async (
    skipIsolation = false,
  ): Promise<IdempotentCapabilityResult<T>> => {
    const input = skipIsolation
      ? parsed.data
      : (() => {
          const snapshot = tryIsolateValidatedInput(parsed.data);
          return snapshot.ok ? snapshot.value : parsed.data;
        })();
    const result = await execute(
      ctx,
      attachInputValidation(
        {},
        {
          status: 'valid',
          capability,
          input,
        },
      ),
    );
    return result.success ? { ...result, replayed: false } : result;
  };

  if (!evaluateAccess(capability.access, ctx.auth).allowed) {
    // Denied callers fail before the handler runs, so skip input cloning overhead.
    return executeWithoutClaim(true);
  }

  const principal: IdempotencyPrincipal = {
    userId: ctx.auth.userId,
    tenantId: ctx.auth.tenantId,
  };
  if (isAnonymousIdempotencyPrincipal(principal)) {
    // Keys are scoped to a principal, so an anonymous caller cannot have one. A capability
    // that requires keys refuses the call; otherwise the key is ignored, as over HTTP.
    if (capability.idempotency?.mode === 'required') {
      return failure(
        new UnauthorizedError('Idempotency keys require an authenticated caller', {
          capability: canonicalName,
        }),
      );
    }
    return executeWithoutClaim();
  }

  // `commit: 'transactional'`: refuse before anything runs when the promise cannot be kept.
  const strict = requiresTransactionalIdempotency(capability);
  if (strict) {
    const problem = transactionalStoreProblem(store) ?? transactionProblem(capability, ctx);
    if (problem !== undefined) {
      return failure(
        new IdempotencyConfigError(
          `"${canonicalName}" declares idempotency.commit 'transactional', but ${problem}`,
          { capability: canonicalName },
        ),
      );
    }
  }

  // The hash covers one parse of what the transport received, whatever `rawInput` is.
  // Skip parsing `hashInput` separately when it is identical to `rawInput`.
  const distinctHashInput = 'hashInput' in options && !Object.is(options.hashInput, rawInput);
  let hashedData: unknown;
  if (distinctHashInput) {
    const hashed = capability.input.safeParse(options.hashInput);
    if (!hashed.success) {
      const result = await execute(ctx);
      return result.success ? { ...result, replayed: false } : result;
    }
    hashedData = hashed.data;
  } else {
    hashedData = parsed.data;
  }

  const storeKey = buildIdempotencyStoreKey(canonicalName, principal, key);
  // Version 2 is written by default. Version 1 is written only when the operator opts in for
  // a rolling upgrade (instances still on core 0.8.9 or earlier only recognise version 1).
  const legacyPrimary = writesLegacyHash();
  const computePayloadHash = (data: unknown): string =>
    legacyPrimary ? legacyIdempotencyPayloadHash(data) : hashIdempotencyPayload(data);
  const hashErrorFailure = (err: unknown): ExecutionFailure => {
    // Fail closed: an input the hash cannot encode faithfully never runs and never touches
    // the store, so two different inputs can never share a stored result.
    if (err instanceof IdempotencyPayloadError) {
      return failure(
        new IdempotencyPayloadError(err.reason, { ...err.metadata, capability: canonicalName }),
      );
    }
    return failure(
      ctx.errors.validation('Input cannot be hashed for idempotency', {
        capability: canonicalName,
      }),
    );
  };

  const isolated = tryIsolateValidatedInput(parsed.data);
  const hashSnapshot = distinctHashInput ? tryIsolateValidatedInput(hashedData) : isolated;
  const hashData = hashSnapshot.ok ? hashSnapshot.value : hashedData;
  let hashView: unknown;
  let viewHasUncapturedAlternateState = () => false;
  let viewDefersAlternateHash = () => false;
  let viewDisallowsAlternateHash = () => false;
  let payloadHash: string;
  let executionHash: string;
  try {
    if (hashSnapshot.ok) {
      hashView = hashData;
    } else {
      const created = createSingleReadHashView(hashData, legacyPrimary);
      hashView = created.view;
      viewHasUncapturedAlternateState = created.hasUncapturedAlternateState;
      viewDefersAlternateHash = created.shouldDeferAlternateHash;
      viewDisallowsAlternateHash = created.shouldDisallowAlternateHash;
    }
    payloadHash = computePayloadHash(hashView);
    executionHash =
      !isolated.ok && distinctHashInput
        ? computePayloadHash(createSingleReadHashView(parsed.data, legacyPrimary).view)
        : payloadHash;
  } catch (err) {
    return hashErrorFailure(err);
  }

  // Compute the alternate version's hash synchronously before `store.claim()` for
  // non-isolated graphs unless v2 is primary and cumulative binary bytes exceed 16 KiB
  // (where eager v1 byte enumeration would stall the event loop). When `legacyPrimary`
  // is true, the alternate hash is v2 (always fast O(N)), so always compute it pre-claim
  // (avoiding symbol-keyed / uncaptured v1-primary races). When deferred, cross-version
  // fallback only runs if every visited node was cleanly snapshotted.
  const deferAlternate = !legacyPrimary && viewDefersAlternateHash();
  let eagerFallbackHash: string | undefined;
  if (!hashSnapshot.ok && !deferAlternate && !viewDisallowsAlternateHash()) {
    const computed = alternateHash(hashView, legacyPrimary);
    eagerFallbackHash = viewDisallowsAlternateHash() ? undefined : computed;
  }

  const verify = (_input?: unknown): void => {
    let current: string;
    try {
      current = computePayloadHash(parsed.data);
    } catch (err) {
      throw hashErrorFailure(err).error;
    }
    if (current !== executionHash) {
      throw new IdempotencyConflictError('payload', { capability: canonicalName });
    }
  };
  const executionOptions = (opts: ExecuteCapabilityOptions) =>
    attachInputValidation(
      opts,
      isolated.ok
        ? { status: 'valid', capability, input: isolated.value }
        : { status: 'valid', capability, input: parsed.data, verify },
    );

  // Centralized authorization recheck across every replay path (transaction-local pending,
  // direct store replay, and in-flight wait completion).
  const replayAuthorized = async (
    record: Pick<IdempotencyRecord, 'result' | 'correlationId'>,
  ): Promise<IdempotentCapabilityResult<T>> => {
    if (!evaluateAccess(capability.access, ctx.auth).allowed) {
      const result = await execute(ctx, executionOptions({}));
      return result.success ? { ...result, replayed: false } : result;
    }
    return replay(ctx, capability, canonicalName, record);
  };
  const ttlMs = options.ttlMs ?? capabilityIdempotencyTtlMs(capability);

  // Nested inside a transactional parent and sharing its transaction scope: the child's writes
  // only stand once the parent commits, so the result is stored on commit and the claim is
  // released on rollback. A child that does not share the scope (it declares external or AI
  // effects, or is not an action/event handler) has already done its work for good, so its
  // result is stored now: a parent rollback must not let a retry run those effects again.
  const sharedScope = ctx.__runtime?.transactionScope;
  const postCommit = sharedScope ? ctx.__runtime?.deferredPostCommit : undefined;
  const onRollback = sharedScope ? ctx.__runtime?.deferredRollback : undefined;
  let deferred:
    | {
        postCommit: Array<() => Promise<void>>;
        onRollback: Array<() => Promise<void>>;
        pendingCalls: Map<string, PendingIdempotentCall>;
      }
    | undefined;
  if (sharedScope !== undefined && postCommit !== undefined && onRollback !== undefined) {
    // Custom transaction runners may not create the map; the built-in one clears it on commit.
    sharedScope.pendingIdempotency ??= new Map();
    deferred = { postCommit, onRollback, pendingCalls: sharedScope.pendingIdempotency };
  }
  // The claim of a call whose result is stored on commit is written through the parent's
  // transaction when the store can: it then needs no second pool connection (the parent
  // holds one, and a small pool may have no other) and rolls back with the parent.
  const claimTransaction = deferred !== undefined ? sharedScope?.db : undefined;

  // The same key earlier in this transaction: the store holds that call's claim open until
  // commit, so waiting on the store would never end. Answer from the pending call instead.
  for (let pending = deferred?.pendingCalls.get(storeKey); pending !== undefined; ) {
    if (!principalsMatch(pending.principal, principal)) {
      return failure(new IdempotencyConflictError('principal', { capability: canonicalName }));
    }
    if (pending.payloadHash !== payloadHash) {
      return failure(new IdempotencyConflictError('payload', { capability: canonicalName }));
    }
    const outcome = await pending.result;
    if (outcome.status === 'completed') {
      return replayAuthorized(outcome);
    }
    if (outcome.status === 'failed') {
      return failure(new IdempotencyAbortedError({ capability: canonicalName }));
    }
    // `released`: the earlier call never ran here (the store answered it); ask the store too.
    pending = deferred?.pendingCalls.get(storeKey);
  }

  // Registered before the claim (no await in between), so a concurrent repeat in this
  // transaction waits for this call instead of for the store's claim.
  let settle: (outcome: PendingOutcome) => void = () => {};
  if (deferred !== undefined) {
    const outcome = new Promise<PendingOutcome>((resolve) => {
      settle = resolve;
    });
    deferred.pendingCalls.set(storeKey, { payloadHash, principal, result: outcome });
  }
  const release = (outcome: PendingOutcome): void => {
    deferred?.pendingCalls.delete(storeKey);
    settle(outcome);
  };

  let claim: Awaited<ReturnType<IdempotencyStore['claim']>>;
  try {
    const claimOptions = {
      ...(ttlMs !== undefined ? { ttlMs } : {}),
      ...(claimTransaction !== undefined ? { transaction: claimTransaction } : {}),
    };
    const claimArgs = Object.keys(claimOptions).length > 0 ? claimOptions : undefined;
    claim = await store.claim(storeKey, payloadHash, principal, claimArgs);
    if (legacyPrimary) {
      warnOnce(
        legacyWriteWarned,
        store,
        ctx,
        `[plumbus:idempotency] ${IDEMPOTENCY_HASH_VERSION_ENV}=v1 writes the version 1 payload hash, which merges some different inputs. Remove it once no instance sharing the store runs core 0.8.9 or earlier.`,
        { capability: canonicalName },
      );
    }
    if (claim.status === 'conflict' && claim.reason === 'payload') {
      // The stored claim or record may hold the other version's hash of this same input: a
      // record written before the upgrade (bare hex, version 1) or, with the variable set to
      // v1, by an upgraded instance. Hashes of different versions never compare equal
      // (version 2 is domain-separated; both are 64 hex chars), so a second claim with the
      // other version only matches a row of that version — it never lets a version 2 row of
      // another input through.
      let alternate: string | undefined;
      if (hashSnapshot.ok) {
        alternate = alternateHash(hashSnapshot.value, legacyPrimary);
      } else if (viewDisallowsAlternateHash()) {
        alternate = undefined;
      } else if (!deferAlternate) {
        alternate = eagerFallbackHash;
      } else {
        // Large cumulative binary views (>16 KiB) in a non-isolated graph: compute alternate
        // hash lazily only when every leaf/container was cleanly snapshotted (zero uncaptured
        // alternate-only state); otherwise refuse cross-version fallback rather than risking
        // a post-claim mutation replaying a different stored record.
        alternate = viewHasUncapturedAlternateState()
          ? undefined
          : alternateHash(hashView, legacyPrimary);
        if (viewDisallowsAlternateHash()) {
          alternate = undefined;
        }
      }
      if (alternate !== undefined) {
        const retried = await store.claim(storeKey, alternate, principal, claimArgs);
        if (retried.status !== 'conflict') {
          claim = retried;
          if (!legacyPrimary) {
            warnOnce(
              legacyMatchWarned,
              store,
              ctx,
              '[plumbus:idempotency] Matched an idempotency record stored with the version 1 payload hash (core 0.8.9 or earlier); such records are accepted until they expire.',
              { capability: canonicalName },
            );
          }
        }
      }
    }
  } catch (err) {
    release({ status: 'released' });
    throw err;
  }
  if (claim.status !== 'new') release({ status: 'released' });

  if (claim.status === 'replay') {
    return replayAuthorized(claim.record);
  }
  if (claim.status === 'conflict') {
    return failure(new IdempotencyConflictError(claim.reason, { capability: canonicalName }));
  }
  if (claim.status === 'in-flight') {
    let record: IdempotencyRecord;
    try {
      record = await claim.wait;
    } catch (err) {
      return failure(
        isPlumbusError(err) ? err : new IdempotencyAbortedError({ capability: canonicalName }),
      );
    }
    return replayAuthorized(record);
  }

  const correlationId = ctx.__runtime?.correlationId ?? randomUUID();
  const execCtx: ExecutionContext = {
    ...ctx,
    __runtime: { ...ctx.__runtime, correlationId },
  };
  const lease = claim.leaseToken !== undefined ? { leaseToken: claim.leaseToken } : {};
  // Releasing the claim is best effort: the call's own outcome (its failure or the error it
  // threw) is what the caller needs. A claim left behind expires with its lease.
  const abort = async (rolledBack = false): Promise<void> => {
    try {
      await store.abort(storeKey, {
        ...lease,
        ...(rolledBack && claimTransaction !== undefined ? { transactionRolledBack: true } : {}),
      });
    } catch (err) {
      ctx.logger.warn('Could not release an idempotency claim; it expires with its lease', {
        capability: canonicalName,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const completion = {
    ...(ttlMs !== undefined ? { ttlMs } : {}),
    correlationId,
    ...lease,
  };
  /** The result is in the business transaction: stored if, and only if, that commits. */
  let storedInTransaction = false;
  const storeInTransaction = async (scope: TransactionScope, output: unknown): Promise<void> => {
    storedInTransaction =
      scope.db !== undefined &&
      (await store.completeInTransaction?.(scope.db, storeKey, output, completion)) === true;
    if (strict && !storedInTransaction) {
      throw new IdempotencyConfigError(
        `"${canonicalName}" declares idempotency.commit 'transactional', but its result could not be stored in the transaction: the store's table must be reachable from it, and the result must be storable (see maxResultBytes)`,
        { capability: canonicalName },
      );
    }
  };

  /**
   * The call's writes are in its caller's transaction, without a stored result. The caller may
   * catch the error and carry on; committing then would let a retry write them again.
   */
  const spoilSharedTransaction = (reason: unknown): void => {
    if (sharedScope !== undefined) sharedScope.rollbackOnly ??= { reason };
  };

  // Preserve the payload conflict for mutations during claim. Transaction setup can
  // yield again, so the executor also re-verifies the handler input right before invocation.
  if (!isolated.ok) {
    try {
      verify(parsed.data);
    } catch (err) {
      release({ status: 'failed' });
      await abort();
      if (isPlumbusError(err)) return failure(err);
      throw err;
    }
  }

  let result: CapabilityResult<T>;
  try {
    result = await execute(execCtx, executionOptions({ beforeCommit: storeInTransaction }));
    // Inside its caller's transaction the call has no commit of its own.
    if (result.success && deferred !== undefined && sharedScope !== undefined) {
      try {
        await storeInTransaction(sharedScope, result.data);
      } catch (err) {
        spoilSharedTransaction(err);
        throw err;
      }
    }
    if (!result.success && strict) spoilSharedTransaction(result.error);
  } catch (err) {
    if (strict) spoilSharedTransaction(err);
    release({ status: 'failed' });
    await abort();
    throw err;
  }
  if (!result.success) {
    release({ status: 'failed' });
    await abort();
    return result;
  }

  const complete = (): Promise<void> =>
    store.complete(storeKey, result.data, {
      ...completion,
      ...(storedInTransaction ? { completedInTransaction: true } : {}),
    });
  if (deferred !== undefined) {
    settle({ status: 'completed', result: result.data, correlationId });
    // The pending entry answers repeats until the transaction ends; then the store does.
    deferred.postCommit.push(async () => {
      try {
        await complete();
      } finally {
        deferred.pendingCalls.delete(storeKey);
      }
    });
    deferred.onRollback.push(async () => {
      deferred.pendingCalls.delete(storeKey);
      await abort(true);
    });
  } else {
    await complete();
  }
  return { ...result, replayed: false };
}

/**
 * Run a capability once per idempotency key, and return the stored result on a retry.
 *
 * The key is scoped to the canonical capability name, tenant and user. The first call claims
 * it, runs `executeCapability`, and stores a successful result (failures are not stored and
 * release the claim). A repeat with the same key and input returns the stored result and
 * writes an audit record with `idempotentReplay: true` under the original correlation ID.
 * A concurrent repeat waits for the first call. The same key with a different input fails
 * with `IdempotencyConflictError` (`idempotency_conflict`, HTTP 409). If the first call fails
 * while a repeat waits, the repeat gets a retryable `IdempotencyAbortedError`.
 *
 * The result is stored in the capability's own transaction when it has one and the store can
 * write through it (`IdempotencyStore.completeInTransaction`): its database work and the
 * stored result then commit together, and a crash never leaves one without the other.
 * Otherwise the result is stored right after the work, and if the process dies in between, the
 * claim's lease expires and a retry runs the handler again. A capability declared
 * `idempotency: { commit: 'transactional' }` refuses the second case.
 *
 * Neither covers work outside the database. Handlers with external effects (payments, e-mail, third-party APIs) should
 * also pass their own idempotency key downstream (for example Stripe's `idempotencyKey`).
 *
 * Anonymous callers cannot hold keys: when the capability's policy is `required` the call
 * fails with `UnauthorizedError`; otherwise the key is ignored and the call runs normally.
 */
export async function executeIdempotent<TInput extends z.ZodTypeAny, TOutput extends z.ZodTypeAny>(
  capability: CapabilityContract<TInput, TOutput>,
  ctx: ExecutionContext,
  input: unknown,
  options: ExecuteIdempotentOptions,
): Promise<IdempotentCapabilityResult<z.infer<TOutput>>> {
  const anyCap = capability as unknown as CapabilityContract;
  return runIdempotent<z.infer<TOutput>>(anyCap, ctx, input, options, (execCtx, execOptions) =>
    executeCapability(capability, execCtx, input, execOptions),
  );
}
