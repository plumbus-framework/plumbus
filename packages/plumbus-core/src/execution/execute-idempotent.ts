import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual, types as nodeTypes } from 'node:util';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { z } from 'zod';
import {
  IdempotencyAbortedError,
  IdempotencyConfigError,
  IdempotencyConflictError,
  IdempotencyInProgressError,
  IdempotencyPayloadError,
  isPlumbusError,
  UnauthorizedError,
} from '../errors/index.js';
import {
  buildIdempotencyStoreKey,
  hashIdempotencyPayload,
  type IdempotencyCompleteOptions,
  type IdempotencyPrincipal,
  type IdempotencyRecord,
  type IdempotencyStore,
  type IdempotencyStoreOptions,
  isAnonymousIdempotencyPrincipal,
  legacyIdempotencyPayloadHash,
  parseIdempotencyTtl,
  principalsMatch,
  requiresTransactionalIdempotency,
  transactionalStoreProblem,
} from '../idempotency/index.js';
import type { CapabilityContract } from '../types/capability.js';
import type { ExecutionContext, PendingIdempotentCall } from '../types/context.js';
import { resolveInputArrayMaxItems, safeParseBounded } from '../validation/bounded-parse.js';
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
  /**
   * Where the call's capability runs its transaction, for a store that keeps keys in a
   * database (`createDatabaseIdempotencyStore`): the `database` and `plane` the core `/api`
   * routes pass for the same call. Without it such a store refuses the claim. The caller's
   * `auth` is always passed (a store that picks the database per caller reads it).
   */
  storeOptions?: Pick<IdempotencyStoreOptions, 'database' | 'plane'>;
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
 * share the store; anything else (the default) writes `v2`. Cross-version reads are supported
 * for detachable inputs and pure static non-detachable objects; non-detachable inputs with
 * executable hooks fail closed to the primary version.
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

/**
 * @internal Why this call would not run in a database transaction, or `undefined` when it would.
 */
export function transactionProblem(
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

const TYPED_ARRAY_BUILTIN_PROPS = [
  'BYTES_PER_ELEMENT',
  'length',
  'byteLength',
  'byteOffset',
  'buffer',
  'parent',
  'offset',
  'constructor',
  'toJSON',
  'valueOf',
  'toString',
] as const;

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

function hasOwnTypedArrayBuiltinProp(obj: object): boolean {
  for (let i = 0; i < TYPED_ARRAY_BUILTIN_PROPS.length; i++) {
    if (Object.hasOwn(obj, TYPED_ARRAY_BUILTIN_PROPS[i] as string)) {
      return true;
    }
  }
  return false;
}

const MAX_EXACT_TYPED_ARRAY_ISOLATION_LEN = 8_192;
const MAX_TOTAL_EXACT_TYPED_ARRAY_ISOLATION_ELEMENTS = 16_384;
const MAX_SINGLE_BINARY_ISOLATION_BYTES = Math.max(8_192, Buffer.poolSize + 256);
const MAX_TOTAL_BINARY_ISOLATION_BYTES = Math.max(65_536, Buffer.poolSize * 2);

function hasExtraOwnPropsOnTypedArray(
  obj: ArrayBufferView,
  makeCleanView: () => ArrayBufferView,
  exactOnlyLimit?: number,
  elementBudget?: { elements: number },
): boolean {
  if (Object.getOwnPropertySymbols(obj).length > 0) return true;
  // Check built-in TypedArray/Buffer property names (including `constructor` and `toJSON`)
  // BEFORE reading `.length` or checking extra properties so proxy constructors
  // (`Symbol.hasInstance`), non-enumerable `toJSON`, and built-in getters are caught in O(1).
  if (hasOwnTypedArrayBuiltinProp(obj)) return true;
  const len = (obj as Uint8Array).length;
  if (exactOnlyLimit !== undefined) {
    // Isolation path: use exact `Object.getOwnPropertyNames` up to 8 KiB per view and 16 KiB
    // cumulative elements across all views in one call (zero JS traps, sub-millisecond latency,
    // full hidden-metadata preservation); above the cap decline isolation cleanly so large or
    // repeated views never stall the event loop, while `verify()` still guards mutations.
    if (len > exactOnlyLimit) return true;
    if (elementBudget !== undefined) {
      if (elementBudget.elements + len > MAX_TOTAL_EXACT_TYPED_ARRAY_ISOLATION_ELEMENTS) {
        return true;
      }
      elementBudget.elements += len;
    }
    return Object.getOwnPropertyNames(obj).length !== len;
  }
  if (
    len <= 1024 &&
    (elementBudget === undefined ||
      elementBudget.elements + len <= MAX_TOTAL_EXACT_TYPED_ARRAY_ISOLATION_ELEMENTS)
  ) {
    if (elementBudget !== undefined) {
      elementBudget.elements += len;
    }
    return Object.getOwnPropertyNames(obj).length !== len;
  }
  // Alternate-hash safety path above 1,024 elements (or once the cumulative exact-enumeration
  // element budget is exhausted): `util.isDeepStrictEqual` compares the view against a clean
  // view over the same buffer with zero RSS blowup and zero JS traps (and `toJSON` / symbols
  // / built-ins were already checked above).
  return !isDeepStrictEqual(obj, makeCleanView());
}

function isArrayIndexKey(key: PropertyKey, len: number): boolean {
  if (typeof key !== 'string' || key.length === 0) return false;
  const idx = Number(key);
  return Number.isInteger(idx) && idx >= 0 && idx < len && String(idx) === key;
}

function hasProxyInProtoChain(obj: object): boolean {
  let cur: object | null = obj;
  while (cur !== null) {
    if (nodeTypes.isProxy(cur)) return true;
    cur = Object.getPrototypeOf(cur);
  }
  return false;
}

/** More binary than this is not hashed a second time before the claim. */
const MAX_EAGER_ALTERNATE_BINARY_BYTES = 16_384;
const MAX_EAGER_ALTERNATE_NODES = 100_000;

function binaryByteLength(value: object): number | undefined {
  try {
    if (nodeTypes.isAnyArrayBuffer(value)) return new Uint8Array(value).byteLength;
    if (nodeTypes.isDataView(value)) {
      return Reflect.get(DataView.prototype, 'byteLength', value) as number;
    }
    if (nodeTypes.isTypedArray(value)) {
      return Reflect.get(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength', value);
    }
  } catch {
    return 0; // detached
  }
  return undefined;
}

/**
 * True when hashing `root` once more would be expensive: it holds a lot of binary data
 * (version 1 writes binary as JSON) or very many values, counting repeated references each
 * time. Runs no code of the input, so what a `toJSON()` or getter returns is not counted.
 */
function isCostlyToHashAgain(root: unknown): boolean {
  let bytes = 0;
  let nodes = 0;
  const pending: Array<{ value: unknown; ancestors: ReadonlySet<object> }> = [
    { value: root, ancestors: new Set() },
  ];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { value, ancestors } = next;
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) continue;
    if (nodeTypes.isProxy(value) || ancestors.has(value)) continue;
    if (++nodes > MAX_EAGER_ALTERNATE_NODES) return true;
    const binary = binaryByteLength(value);
    if (binary !== undefined) {
      bytes += binary;
      if (bytes > MAX_EAGER_ALTERNATE_BINARY_BYTES) return true;
      continue;
    }
    const path = new Set(ancestors).add(value);
    const visit = (child: unknown): void => {
      if (child !== null && typeof child === 'object') {
        pending.push({ value: child, ancestors: path });
      }
    };
    if (nodeTypes.isMap(value)) {
      Map.prototype.forEach.call(value, (item, key) => {
        visit(key);
        visit(item);
      });
    } else if (nodeTypes.isSet(value)) {
      Set.prototype.forEach.call(value, visit);
    }
    for (const key of Reflect.ownKeys(value)) {
      visit(Object.getOwnPropertyDescriptor(value, key)?.value);
    }
  }
  return false;
}

/**
 * Purely descriptor-based static inspection (zero getter, iterator, or method invocations)
 * determining whether a non-isolated input graph can safely be hashed a second time with
 * the alternate idempotency version (`v1` <-> `v2`) without running user code or risking
 * side-effect divergence.
 */
function isSafeForAlternateHash(root: unknown): boolean {
  const visited = new Set<object>();
  const elementBudget = { elements: 0 };

  const visit = (val: unknown, depth: number): boolean => {
    if (val === null) return true;
    const t = typeof val;
    if (
      t === 'string' ||
      t === 'number' ||
      t === 'boolean' ||
      t === 'undefined' ||
      t === 'bigint' ||
      t === 'symbol'
    ) {
      return true;
    }
    if (t === 'function') {
      // Functions can carry own `toJSON()` properties that v1 reads while v2 ignores.
      return false;
    }
    if (depth > MAX_ISOLATION_DEPTH) {
      return false;
    }
    const obj = val as object;
    if (hasProxyInProtoChain(obj)) return false;
    if (visited.has(obj)) return true;
    visited.add(obj);

    const proto = Object.getPrototypeOf(obj);
    if (
      nodeTypes.isBoxedPrimitive(obj) ||
      nodeTypes.isPromise(obj) ||
      nodeTypes.isWeakMap(obj) ||
      nodeTypes.isWeakSet(obj)
    ) {
      return false;
    }
    if (nodeTypes.isDate(obj)) {
      return obj instanceof Date && proto === Date.prototype && hasOnlyStandardOwnProps(obj);
    }
    if (obj instanceof URL) {
      if (proto !== URL.prototype || !hasOnlyStandardOwnProps(obj)) return false;
      const toJsonProp = getDataMethod(obj, 'toJSON', URL.prototype);
      return toJsonProp.ok && toJsonProp.fn === URL.prototype.toJSON;
    }
    if (nodeTypes.isRegExp(obj)) {
      return (
        obj instanceof RegExp &&
        proto === RegExp.prototype &&
        hasOnlyStandardOwnProps(obj, ['lastIndex'])
      );
    }
    const isSafeBackingBuffer = (buf: ArrayBufferLike): boolean => {
      if (hasProxyInProtoChain(buf)) return false;
      if (nodeTypes.isArrayBuffer(buf)) {
        return (
          buf instanceof ArrayBuffer &&
          Object.getPrototypeOf(buf) === ArrayBuffer.prototype &&
          hasOnlyStandardOwnProps(buf)
        );
      }
      if (nodeTypes.isSharedArrayBuffer(buf)) {
        return (
          typeof SharedArrayBuffer !== 'undefined' &&
          buf instanceof SharedArrayBuffer &&
          Object.getPrototypeOf(buf) === SharedArrayBuffer.prototype &&
          hasOnlyStandardOwnProps(buf)
        );
      }
      return false;
    };
    if (Buffer.isBuffer(obj)) {
      if (
        proto !== Buffer.prototype ||
        Object.getOwnPropertySymbols(obj).length > 0 ||
        hasOwnTypedArrayBuiltinProp(obj) ||
        Object.getOwnPropertyDescriptor(obj, 'constructor') !== undefined
      ) {
        return false;
      }
      const toJsonProp = getDataMethod(obj, 'toJSON', Buffer.prototype);
      if (!toJsonProp.ok || toJsonProp.fn !== Buffer.prototype.toJSON) return false;
      try {
        // `Buffer.prototype.toJSON()` only reads byte indices and `length`, so extra own
        // string properties do not affect v1 or v2 hashing; backing-buffer safety suffices
        // in O(1) for buffers of any size.
        return isSafeBackingBuffer(obj.buffer);
      } catch {
        return false;
      }
    }
    if (nodeTypes.isDataView(obj)) {
      if (proto !== DataView.prototype || !(obj instanceof DataView)) return false;
      if (!hasOnlyStandardOwnProps(obj)) return false;
      try {
        return isSafeBackingBuffer(obj.buffer);
      } catch {
        return false;
      }
    }
    if (ArrayBuffer.isView(obj)) {
      const TypedCtor = proto !== null ? STANDARD_TYPED_ARRAY_CTORS.get(proto) : undefined;
      if (!TypedCtor) return false;
      const typed = obj as Uint8Array;
      if (hasOwnTypedArrayBuiltinProp(typed)) return false;
      try {
        if (!isSafeBackingBuffer(typed.buffer)) return false;
        return !hasExtraOwnPropsOnTypedArray(
          typed,
          () => new TypedCtor(typed.buffer, typed.byteOffset, typed.length),
          undefined,
          elementBudget,
        );
      } catch {
        return false;
      }
    }
    if (nodeTypes.isArrayBuffer(obj)) {
      return (
        proto === ArrayBuffer.prototype &&
        obj instanceof ArrayBuffer &&
        hasOnlyStandardOwnProps(obj)
      );
    }
    if (nodeTypes.isSharedArrayBuffer(obj)) {
      return (
        typeof SharedArrayBuffer !== 'undefined' &&
        proto === SharedArrayBuffer.prototype &&
        obj instanceof SharedArrayBuffer &&
        hasOnlyStandardOwnProps(obj)
      );
    }
    if (nodeTypes.isMap(obj)) {
      if (!(obj instanceof Map) || proto !== Map.prototype || !hasOnlyStandardOwnProps(obj)) {
        return false;
      }
      const iterProp = getDataMethod(obj, Symbol.iterator, Map.prototype);
      const entriesProp = getDataMethod(obj, 'entries', Map.prototype);
      if (
        !iterProp.ok ||
        iterProp.fn !== Map.prototype[Symbol.iterator] ||
        !entriesProp.ok ||
        entriesProp.fn !== Map.prototype.entries
      ) {
        return false;
      }
      let cur: object | null = obj;
      while (cur !== null) {
        if (Object.getOwnPropertyDescriptor(cur, 'toJSON') !== undefined) return false;
        cur = Object.getPrototypeOf(cur);
      }
      for (const [k, v] of obj) {
        if (!visit(k, depth + 1) || !visit(v, depth + 1)) return false;
      }
      return true;
    }
    if (nodeTypes.isSet(obj)) {
      if (!(obj instanceof Set) || proto !== Set.prototype || !hasOnlyStandardOwnProps(obj)) {
        return false;
      }
      const iterProp = getDataMethod(obj, Symbol.iterator, Set.prototype);
      if (!iterProp.ok || iterProp.fn !== Set.prototype[Symbol.iterator]) {
        return false;
      }
      let cur: object | null = obj;
      while (cur !== null) {
        if (Object.getOwnPropertyDescriptor(cur, 'toJSON') !== undefined) return false;
        cur = Object.getPrototypeOf(cur);
      }
      for (const item of obj) {
        if (!visit(item, depth + 1)) return false;
      }
      return true;
    }
    if (Array.isArray(obj)) {
      if (proto !== Array.prototype) return false;
      const mapProp = getDataMethod(obj, 'map', Array.prototype);
      if (
        !mapProp.ok ||
        mapProp.fn !== Array.prototype.map ||
        Object.getOwnPropertyDescriptor(obj, 'constructor') !== undefined
      ) {
        return false;
      }
    }
    // Reject any own or inherited callable/accessor `toJSON` descriptor so user `toJSON()`
    // hooks never run twice or diverge between v1 and v2. Static non-function data fields
    // named `toJSON` (e.g. a DTO field holding binary/string data) are safe to traverse.
    let cur: object | null = obj;
    while (cur !== null) {
      const toJsonDesc = Object.getOwnPropertyDescriptor(cur, 'toJSON');
      if (
        toJsonDesc !== undefined &&
        (toJsonDesc.get !== undefined ||
          toJsonDesc.set !== undefined ||
          typeof toJsonDesc.value === 'function')
      ) {
        return false;
      }
      cur = Object.getPrototypeOf(cur);
    }
    // Reject any own accessor descriptors (string or symbol) anywhere in the graph.
    // For arrays, also inspect non-enumerable index elements because both hashers
    // traverse indices `0..length - 1` regardless of enumerability.
    const isArr = Array.isArray(obj);
    const arrLen = isArr ? obj.length : 0;
    const ownKeys = Reflect.ownKeys(obj);
    for (let i = 0; i < ownKeys.length; i++) {
      const key = ownKeys[i] as PropertyKey;
      const desc = Object.getOwnPropertyDescriptor(obj, key);
      if (!desc) continue;
      if (desc.get !== undefined || desc.set !== undefined) {
        return false;
      }
      if (
        (desc.enumerable || (isArr && isArrayIndexKey(key, arrLen))) &&
        !visit(desc.value, depth + 1)
      ) {
        return false;
      }
    }
    // Also reject accessor-backed inherited `constructor` (or `constructor.name`) on class instances.
    if (!isArr && proto !== Object.prototype && proto !== null) {
      const ctorProp = getDataMethod(obj, 'constructor', Object.prototype);
      if (!ctorProp.ok) return false;
      if (ctorProp.fn && (typeof ctorProp.fn === 'function' || typeof ctorProp.fn === 'object')) {
        if (hasProxyInProtoChain(ctorProp.fn as object)) return false;
        const nameProp = getDataMethod(ctorProp.fn as object, 'name', Function.prototype);
        if (!nameProp.ok) return false;
      }
    }
    return true;
  };

  try {
    return visit(root, 0);
  } catch {
    return false;
  }
}

function isPlainFixedArrayBuffer(buf: ArrayBufferLike): buf is ArrayBuffer {
  return (
    !hasProxyInProtoChain(buf) &&
    buf instanceof ArrayBuffer &&
    Object.getPrototypeOf(buf) === ArrayBuffer.prototype &&
    hasOnlyStandardOwnProps(buf) &&
    !(buf as { resizable?: boolean }).resizable
  );
}

function isolateValidatedValue(
  value: unknown,
  seen: Map<object, unknown>,
  clonedBuffers: Map<ArrayBuffer, ArrayBuffer>,
  ancestors: Set<object>,
  depth: number,
  binaryBudget: { bytes: number; elements: number },
): IsolateResult {
  const canCloneArrayBuffer = (buf: ArrayBuffer): boolean =>
    clonedBuffers.has(buf) ||
    (buf.byteLength <= MAX_SINGLE_BINARY_ISOLATION_BYTES &&
      binaryBudget.bytes + buf.byteLength <= MAX_TOTAL_BINARY_ISOLATION_BYTES);
  const cloneArrayBuffer = (buf: ArrayBuffer): ArrayBuffer | null => {
    const existing = clonedBuffers.get(buf);
    if (existing !== undefined) return existing;
    if (
      buf.byteLength > MAX_SINGLE_BINARY_ISOLATION_BYTES ||
      binaryBudget.bytes + buf.byteLength > MAX_TOTAL_BINARY_ISOLATION_BYTES
    ) {
      return null;
    }
    binaryBudget.bytes += buf.byteLength;
    const copy = new ArrayBuffer(buf.byteLength);
    new Uint8Array(copy).set(new Uint8Array(buf));
    const result = Object.isFrozen(buf) ? Object.freeze(copy) : copy;
    clonedBuffers.set(buf, result);
    return result;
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
  if (hasProxyInProtoChain(obj)) {
    return { ok: false };
  }
  if (ancestors.has(obj)) {
    return { ok: false };
  }
  if (seen.has(obj)) {
    return { ok: true, value: seen.get(obj) };
  }
  // Decline isolation for sealed / non-extensible non-frozen objects so handler-visible
  // extensibility and property descriptor attributes are preserved verbatim.
  const isFrozen = Object.isFrozen(obj);
  if (!isFrozen && !Object.isExtensible(obj)) {
    return { ok: false };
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
    const lastIndexDesc = Object.getOwnPropertyDescriptor(obj, 'lastIndex');
    if (!lastIndexDesc || (!isFrozen && !lastIndexDesc.writable)) return { ok: false };
    // Decline isolation when `lastIndex` holds a non-number (e.g., a caller-owned object
    // reference) so shared-reference identity is preserved without leaking aliases.
    if (typeof lastIndexDesc.value !== 'number') return { ok: false };
    const copy = new RegExp(obj.source, obj.flags);
    copy.lastIndex = lastIndexDesc.value;
    const result = isFrozen ? Object.freeze(copy) : copy;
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
    if (hasOwnTypedArrayBuiltinProp(obj)) {
      return { ok: false };
    }
    if (!isPlainFixedArrayBuffer(obj.buffer) || !canCloneArrayBuffer(obj.buffer)) {
      return { ok: false };
    }
    if (
      hasExtraOwnPropsOnTypedArray(
        obj,
        () => Buffer.from(obj.buffer as ArrayBuffer, obj.byteOffset, obj.byteLength),
        MAX_EXACT_TYPED_ARRAY_ISOLATION_LEN,
        binaryBudget,
      )
    ) {
      return { ok: false };
    }
    const clonedBuf = cloneArrayBuffer(obj.buffer);
    if (!clonedBuf) return { ok: false };
    const copy = Buffer.from(clonedBuf, obj.byteOffset, obj.byteLength);
    const result = isFrozen ? Object.freeze(copy) : copy;
    seen.set(obj, result);
    return { ok: true, value: result };
  }
  if (proto === DataView.prototype && obj instanceof DataView) {
    if (!hasOnlyStandardOwnProps(obj)) return { ok: false };
    if (!isPlainFixedArrayBuffer(obj.buffer)) {
      return { ok: false };
    }
    const clonedBuf = cloneArrayBuffer(obj.buffer);
    if (!clonedBuf) return { ok: false };
    const copy = new DataView(clonedBuf, obj.byteOffset, obj.byteLength);
    const result = Object.isFrozen(obj) ? Object.freeze(copy) : copy;
    seen.set(obj, result);
    return { ok: true, value: result };
  }
  if (ArrayBuffer.isView(obj)) {
    const TypedCtor = proto !== null ? STANDARD_TYPED_ARRAY_CTORS.get(proto) : undefined;
    if (!TypedCtor) return { ok: false };
    const typed = obj as Uint8Array;
    if (hasOwnTypedArrayBuiltinProp(typed)) {
      return { ok: false };
    }
    if (!isPlainFixedArrayBuffer(typed.buffer) || !canCloneArrayBuffer(typed.buffer)) {
      return { ok: false };
    }
    if (
      hasExtraOwnPropsOnTypedArray(
        typed,
        () => new TypedCtor(typed.buffer as ArrayBuffer, typed.byteOffset, typed.length),
        MAX_EXACT_TYPED_ARRAY_ISOLATION_LEN,
        binaryBudget,
      )
    ) {
      return { ok: false };
    }
    const clonedBuf = cloneArrayBuffer(typed.buffer as ArrayBuffer);
    if (!clonedBuf) return { ok: false };
    const copy = new TypedCtor(clonedBuf, typed.byteOffset, typed.length);
    const result = isFrozen ? Object.freeze(copy) : copy;
    seen.set(obj, result);
    return { ok: true, value: result };
  }
  if (proto === ArrayBuffer.prototype && obj instanceof ArrayBuffer) {
    if (!isPlainFixedArrayBuffer(obj)) return { ok: false };
    const copy = cloneArrayBuffer(obj);
    if (!copy) return { ok: false };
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
      const lenDesc = Object.getOwnPropertyDescriptor(obj, 'length');
      if (!lenDesc) return { ok: false };
      // Decline isolation when a non-frozen array has a read-only `length`, OR when a
      // non-extensible empty array (`Object.preventExtensions([])`, which V8 reports as
      // frozen) still has a writable `length` that `Object.freeze(copy)` would lose.
      if ((!isFrozen && !lenDesc.writable) || (isFrozen && lenDesc.writable)) {
        return { ok: false };
      }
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
        if (
          !desc ||
          desc.get !== undefined ||
          desc.set !== undefined ||
          (!isFrozen && (!desc.writable || !desc.configurable))
        ) {
          return { ok: false };
        }
        const item = isolateValidatedValue(
          desc.value,
          seen,
          clonedBuffers,
          ancestors,
          depth + 1,
          binaryBudget,
        );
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
        const ik = isolateValidatedValue(
          k,
          seen,
          clonedBuffers,
          ancestors,
          depth + 1,
          binaryBudget,
        );
        if (!ik.ok) return ik;
        const iv = isolateValidatedValue(
          v,
          seen,
          clonedBuffers,
          ancestors,
          depth + 1,
          binaryBudget,
        );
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
        const ii = isolateValidatedValue(
          item,
          seen,
          clonedBuffers,
          ancestors,
          depth + 1,
          binaryBudget,
        );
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
      if (
        !desc ||
        desc.get !== undefined ||
        desc.set !== undefined ||
        (!isFrozen && (!desc.writable || !desc.configurable))
      ) {
        return { ok: false };
      }
      const iv = isolateValidatedValue(
        desc.value,
        seen,
        clonedBuffers,
        ancestors,
        depth + 1,
        binaryBudget,
      );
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
 * references as well as view offsets (bounded to 8 KiB elements per view, 16 KiB cumulative
 * elements per call, and `MAX_SINGLE_BINARY_ISOLATION_BYTES` / `MAX_TOTAL_BINARY_ISOLATION_BYTES`),
 * and rejects non-enumerable/symbol/accessor/custom properties, subclasses, `SharedArrayBuffer`,
 * cycles, and excessive nesting depth (`{ ok: false }`). Non-detachable values run a single-pass
 * hash verification immediately before invoking the handler.
 */
function tryIsolateValidatedInput(value: unknown): IsolateResult {
  try {
    return isolateValidatedValue(value, new Map(), new Map(), new Set(), 0, {
      bytes: 0,
      elements: 0,
    });
  } catch {
    return { ok: false };
  }
}

/**
 * The executor's own bounded parse, whose result replaces it. The bound check reads the input
 * before the schema does: when a getter of an in-process input throws there, the schema alone
 * decides, so such an input is still answered as one that cannot be hashed.
 */
function parseInput(schema: z.ZodTypeAny, rawInput: unknown): z.ZodSafeParseResult<unknown> {
  const limit = resolveInputArrayMaxItems();
  try {
    return safeParseBounded(schema, rawInput, limit);
  } catch {
    return schema.safeParse(rawInput);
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

  // Denied access and invalid input never touch the store; the executor reports (and audits)
  // them exactly as for a call without a key. A stored result is only replayed to a caller
  // that is still allowed to run the capability. The input of a denied caller is not read:
  // the executor checks access before it parses, too.
  if (!evaluateAccess(capability.access, ctx.auth).allowed) {
    const result = await execute(ctx);
    return result.success ? { ...result, replayed: false } : result;
  }
  const parsed = parseInput(capability.input, rawInput);
  if (!parsed.success) {
    const result = await execute(
      ctx,
      attachInputValidation({}, { status: 'invalid', capability, issues: parsed.error.issues }),
    );
    return result.success ? { ...result, replayed: false } : result;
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
    // Nothing is claimed or hashed, so the parsed input is passed on as it is.
    const result = await execute(
      ctx,
      attachInputValidation({}, { status: 'valid', capability, input: parsed.data }),
    );
    return result.success ? { ...result, replayed: false } : result;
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
  let payloadHash: string;
  let executionHash: string;
  // The other version's hash is only needed on a payload conflict. A plain static graph gets it
  // then, guarded by its primary hash. Any other live input (`toJSON()`, getters, functions...)
  // may change unnoticed while the claim is awaited, so it is hashed now; so is every live input
  // in v1-primary mode, where v1 ignores details v2 observes (symbol keys, `undefined`).
  // A non-static input that is costly to hash twice gets it on the conflict, as in core 0.8.12.
  // Inspected BEFORE hashing, which can run code that replaces a getter with a data property.
  const isStaticGraph = !hashSnapshot.ok && isSafeForAlternateHash(hashData);
  const deferAlternateHash = isStaticGraph && !legacyPrimary;
  let eagerAlternateHash: string | undefined;
  let costlyAlternateHash = false;
  try {
    // Always hash the primary version directly from `hashData` (detached when isolated,
    // live otherwise) so primary hashing is byte-for-byte identical to direct hashing
    // with zero proxy overhead or DAG memory blowup.
    payloadHash = computePayloadHash(hashData);
    executionHash =
      !isolated.ok && distinctHashInput ? computePayloadHash(parsed.data) : payloadHash;
    if (!hashSnapshot.ok && !deferAlternateHash) {
      costlyAlternateHash = !isStaticGraph && isCostlyToHashAgain(hashData);
    }
    if (!hashSnapshot.ok && !deferAlternateHash && !costlyAlternateHash) {
      const candidate = alternateHash(hashData, legacyPrimary);
      // Hashing can run code of the input that changes it; then the two hashes describe
      // different payloads and must not be used as one.
      if (computePayloadHash(hashData) === payloadHash) eagerAlternateHash = candidate;
    }
  } catch (err) {
    return hashErrorFailure(err);
  }

  const verify = (): void => {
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
  // The same store options the core `/api` routes pass: the caller, and the request's
  // database when the transport knows it.
  const storeArgs = {
    ...(options.storeOptions?.database !== undefined
      ? { database: options.storeOptions.database }
      : {}),
    ...(options.storeOptions?.plane !== undefined ? { plane: options.storeOptions.plane } : {}),
    auth: ctx.auth,
  };
  try {
    const claimArgs = {
      ...(ttlMs !== undefined ? { ttlMs } : {}),
      ...(claimTransaction !== undefined ? { transaction: claimTransaction } : {}),
      ...storeArgs,
    };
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
      } else if (!deferAlternateHash && !costlyAlternateHash) {
        alternate = eagerAlternateHash;
      } else {
        // Accept the live input's other hash only if it still has the claimed hash, before and
        // after (and, unless it was too costly to hash early, is still a static graph).
        try {
          if (
            (costlyAlternateHash || isSafeForAlternateHash(hashData)) &&
            computePayloadHash(hashData) === payloadHash
          ) {
            const candidate = alternateHash(hashData, legacyPrimary);
            if (computePayloadHash(hashData) === payloadHash) alternate = candidate;
          }
        } catch {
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
  if (claim.status === 'in-progress') {
    return failure(
      new IdempotencyInProgressError({
        capability: canonicalName,
        retryAfterSeconds: claim.retryAfterSeconds,
      }),
    );
  }

  const correlationId = ctx.__runtime?.correlationId ?? randomUUID();
  const execCtx: ExecutionContext = {
    ...ctx,
    __runtime: { ...ctx.__runtime, correlationId },
  };
  const lease = {
    ...(claim.leaseToken !== undefined ? { leaseToken: claim.leaseToken } : {}),
    ...(claim.token !== undefined ? { claimToken: claim.token } : {}),
  };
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

  // The store is done with this claim once its completion or abort is written: give back what
  // the claim holds (`IdempotencyStore.release`, such as a data-plane lease taken to reach the
  // key's database), once per `new` claim, as the `/api` routes do.
  let released = false;
  const releaseClaim = (): void => {
    if (released) return;
    released = true;
    try {
      store.release?.(storeKey, { ...storeArgs, ...lease });
    } catch (err) {
      ctx.logger.warn('Could not give back what an idempotency claim holds', {
        capability: canonicalName,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  };
  // A call whose result is stored when the parent transaction ends releases there instead.
  let releasedByTransaction = false;

  /**
   * The call's writes are in its caller's transaction, without a stored result. The caller may
   * catch the error and carry on; committing then would let a retry write them again.
   */
  const spoilSharedTransaction = (reason: unknown): void => {
    if (sharedScope !== undefined) sharedScope.rollbackOnly ??= { reason };
  };

  const completion: IdempotencyCompleteOptions = {
    ...storeArgs,
    ...(ttlMs !== undefined ? { ttlMs } : {}),
    correlationId,
    ...lease,
  };

  try {
    return await runClaimed();
  } finally {
    if (!releasedByTransaction) releaseClaim();
  }

  async function runClaimed(): Promise<IdempotentCapabilityResult<T>> {
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    const stopHeartbeat = () => {
      if (heartbeatTimer !== undefined) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = undefined;
      }
    };
    const startHeartbeat = () => {
      if (
        !store.renewLease ||
        typeof store.heartbeatIntervalMs !== 'number' ||
        store.heartbeatIntervalMs <= 0
      ) {
        return;
      }
      const renewLease = store.renewLease.bind(store);
      const maxLeaseDurationMs = store.maxLeaseDurationMs ?? 30 * 60_000;
      const deadlineAt = Date.now() + maxLeaseDurationMs;
      let renewing = false;
      heartbeatTimer = setInterval(() => {
        if (Date.now() >= deadlineAt) {
          stopHeartbeat();
          return;
        }
        if (renewing) return;
        renewing = true;
        void renewLease(storeKey, { ...storeArgs, ...lease })
          .then((alive) => {
            if (!alive) stopHeartbeat();
          })
          .catch(() => undefined)
          .finally(() => {
            renewing = false;
          });
      }, store.heartbeatIntervalMs);
      heartbeatTimer.unref?.();
    };

    /** The result is in the business transaction: stored if, and only if, that commits. */
    let storedInTransaction = false;
    const storeInTransaction = async (tx: PostgresJsDatabase, output: unknown): Promise<void> => {
      // The row stays locked until the transaction ends: a renewal would only wait on it.
      stopHeartbeat();
      try {
        storedInTransaction =
          store.completeInTransaction !== undefined &&
          (await store.completeInTransaction(tx, storeKey, output, completion)) !== false;
        if (strict && !storedInTransaction) {
          throw new IdempotencyConfigError(
            `"${canonicalName}" declares idempotency.commit 'transactional', but its result could not be stored in the transaction: the store's table must be reachable from it, and the result must be storable (see maxResultBytes)`,
            { capability: canonicalName },
          );
        }
      } catch (err) {
        spoilSharedTransaction(err);
        throw err;
      }
      if (!storedInTransaction) startHeartbeat();
    };

    // Preserve the payload conflict for mutations during claim. Transaction setup can
    // yield again, so the executor also re-verifies the handler input right before invocation.
    if (!isolated.ok) {
      try {
        verify();
      } catch (err) {
        release({ status: 'failed' });
        await abort();
        if (isPlumbusError(err)) return failure(err);
        throw err;
      }
    }

    startHeartbeat();
    let result: CapabilityResult<T>;
    try {
      result = await execute(
        execCtx,
        executionOptions({
          beforeCommit: storeInTransaction,
          ...(strict ? { requireTransaction: true } : {}),
        }),
      );
      if (!result.success && strict) spoilSharedTransaction(result.error);
    } catch (err) {
      if (strict) spoilSharedTransaction(err);
      stopHeartbeat();
      release({ status: 'failed' });
      await abort();
      throw err;
    }
    if (!result.success) {
      stopHeartbeat();
      release({ status: 'failed' });
      await abort();
      return result;
    }

    const complete = async (): Promise<void> => {
      if (!storedInTransaction) {
        await store.complete(storeKey, result.data, completion);
        return;
      }
      try {
        await store.complete(storeKey, result.data, {
          ...completion,
          completedInTransaction: true,
        });
      } catch (err) {
        // The result is committed; this only ends the claim.
        ctx.logger.warn('Could not end an idempotency claim after its result was committed', {
          capability: canonicalName,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    };
    if (deferred !== undefined) {
      settle({ status: 'completed', result: result.data, correlationId });
      // The pending entry answers repeats until the transaction ends; then the store does.
      const pending = deferred;
      releasedByTransaction = true;
      // The claim stays this call's until its parent's transaction ends: the lease keeps being
      // renewed until then, so a slow parent does not let a retry run the call a second time.
      pending.postCommit.push(async () => {
        stopHeartbeat();
        try {
          await complete();
        } finally {
          pending.pendingCalls.delete(storeKey);
          releaseClaim();
        }
      });
      pending.onRollback.push(async () => {
        stopHeartbeat();
        pending.pendingCalls.delete(storeKey);
        try {
          await abort(true);
        } finally {
          releaseClaim();
        }
      });
    } else {
      stopHeartbeat();
      await complete();
    }
    return { ...result, replayed: false };
  }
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
