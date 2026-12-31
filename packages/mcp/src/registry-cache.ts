import {
  assertTransactionalIdempotency,
  type CapabilityContract,
  CapabilityRegistry,
  getCanonicalCapabilityName,
  IdempotencyConfigError,
  type IdempotencyStore,
  requiresTransactionalIdempotency,
} from '@plumbus/core';
import {
  assertUniqueMcpToolNames,
  buildMcpToolDefinition,
  declaresMcpIdempotencyKeyField,
  hasMcpIdempotencyArgument,
  isMcpEligible,
  MCP_IDEMPOTENCY_KEY_ARGUMENT,
  type McpToolDefinition,
  resolveMcpToolCapability,
} from '@plumbus/core/mcp';

const STANDARD_GET = CapabilityRegistry.prototype.get;
const STANDARD_GET_ALL = CapabilityRegistry.prototype.getAll;
const STANDARD_REGISTER = CapabilityRegistry.prototype.register;

/**
 * Cached validation and lookup index for one snapshot of a standard, immutable
 * {@link CapabilityRegistry}.
 *
 * Automatically invalidated whenever capabilities are added to the registry. Keeps stateless
 * HTTP requests, renamed tool lookups, and `tools/list` schema generation fast without
 * rescanning or recompiling Zod schemas on every request.
 *
 * Custom/subclassed registries, registries with overridden `get`/`getAll`/`register`, and
 * registries containing unfrozen contracts bypass snapshot caching and fall back directly
 * to live registry lookups.
 */
export interface McpRegistrySnapshot {
  readonly size: number;
  readonly rawMap: ReadonlyMap<string, CapabilityContract>;
  readonly eligibleCaps: readonly CapabilityContract[];
  readonly idempotentTools: readonly CapabilityContract[];
  readonly transactionalIdempotentTools: readonly CapabilityContract[];
  readonly toolByName: ReadonlyMap<string, CapabilityContract>;
  uniqueNamesValidated: boolean;
  idempotentFieldsValidated: boolean;
  readonly definitionWithoutOutput: Map<CapabilityContract, McpToolDefinition>;
  readonly definitionWithOutput: Map<CapabilityContract, McpToolDefinition>;
}

const snapshots = new WeakMap<CapabilityRegistry, McpRegistrySnapshot>();

/**
 * Returns the internal `capabilities` Map of an unmodified {@link CapabilityRegistry}
 * instance so snapshot freshness can be checked in O(1) via `map.size`.
 *
 * `CapabilityRegistry.register` only inserts new unique canonical keys and never deletes or
 * overwrites, so `map.size` strictly increases on every mutation. Subclassed, mocked, or
 * spied registries (or any instance overriding `get`, `getAll`, or `register`) return
 * `undefined` and bypass snapshot caching.
 */
function getStandardRegistryMap(
  registry: CapabilityRegistry,
): ReadonlyMap<string, CapabilityContract> | undefined {
  if (
    Object.getPrototypeOf(registry) !== CapabilityRegistry.prototype ||
    registry.get !== STANDARD_GET ||
    registry.getAll !== STANDARD_GET_ALL ||
    registry.register !== STANDARD_REGISTER
  ) {
    return undefined;
  }
  const candidate = (registry as unknown as { capabilities?: unknown }).capabilities;
  return candidate instanceof Map
    ? (candidate as ReadonlyMap<string, CapabilityContract>)
    : undefined;
}

/**
 * Snapshot caching relies on contracts not mutating exposure, metadata, access, or
 * idempotency fields after registration (guaranteed for `defineCapability()` outputs,
 * which are deeply frozen). Any unfrozen contract opts the registry out of caching.
 */
function isImmutableContract(cap: CapabilityContract): boolean {
  if (!Object.isFrozen(cap)) return false;
  if (cap.exposeAs !== undefined && !Object.isFrozen(cap.exposeAs)) return false;
  if (cap.mcp !== undefined) {
    if (!Object.isFrozen(cap.mcp)) return false;
    if (cap.mcp.annotations !== undefined && !Object.isFrozen(cap.mcp.annotations)) return false;
    if (cap.mcp.agentTags !== undefined && !Object.isFrozen(cap.mcp.agentTags)) return false;
  }
  if (cap.idempotency !== undefined && !Object.isFrozen(cap.idempotency)) return false;
  if (cap.access !== undefined && !Object.isFrozen(cap.access)) return false;
  return true;
}

function buildSnapshot(
  registry: CapabilityRegistry,
  rawMap: ReadonlyMap<string, CapabilityContract>,
  allCaps: readonly CapabilityContract[],
): McpRegistrySnapshot {
  const eligibleCaps: CapabilityContract[] = [];
  const idempotentTools: CapabilityContract[] = [];
  const transactionalIdempotentTools: CapabilityContract[] = [];
  const toolByName = new Map<string, CapabilityContract>();

  for (const cap of allCaps) {
    if (!isMcpEligible(cap)) continue;
    eligibleCaps.push(cap);
    if (hasMcpIdempotencyArgument(cap)) {
      idempotentTools.push(cap);
      if (requiresTransactionalIdempotency(cap)) {
        transactionalIdempotentTools.push(cap);
      }
    }
    toolByName.set(getCanonicalCapabilityName(cap), cap);
  }

  // Add public `mcp.name` aliases after canonical names so canonical lookup takes precedence
  // (matching `resolveMcpToolCapability`), and first-match wins if unvalidated.
  for (const cap of eligibleCaps) {
    const alias = cap.mcp?.name;
    if (alias !== undefined && !toolByName.has(alias)) {
      toolByName.set(alias, cap);
    }
  }

  const snapshot: McpRegistrySnapshot = {
    size: rawMap.size,
    rawMap,
    eligibleCaps,
    idempotentTools,
    transactionalIdempotentTools,
    toolByName,
    uniqueNamesValidated: false,
    idempotentFieldsValidated: false,
    definitionWithoutOutput: new Map(),
    definitionWithOutput: new Map(),
  };
  snapshots.set(registry, snapshot);
  return snapshot;
}

/**
 * Return the current cached snapshot for a genuine, standard {@link CapabilityRegistry}
 * whose registered capabilities are frozen, rebuilding automatically if new capabilities
 * were registered. Returns `undefined` for custom/subclassed registries, registries with
 * overridden `get`/`getAll`/`register`, or registries containing mutable contracts.
 */
export function getMcpRegistrySnapshot(
  registry: CapabilityRegistry,
): McpRegistrySnapshot | undefined {
  const rawMap = getStandardRegistryMap(registry);
  if (rawMap === undefined) {
    snapshots.delete(registry);
    return undefined;
  }
  const cached = snapshots.get(registry);
  if (cached !== undefined && cached.rawMap === rawMap && cached.size === rawMap.size) {
    return cached;
  }
  const allCaps = Array.from(rawMap.values());
  if (!allCaps.every(isImmutableContract)) {
    snapshots.delete(registry);
    return undefined;
  }
  return buildSnapshot(registry, rawMap, allCaps);
}

/**
 * O(1) equivalent of `resolveMcpToolCapability(registry, toolName)` backed by the registry
 * snapshot's `toolByName` index (handles both canonical and renamed `mcp.name` tools).
 * Falls back directly to core's `resolveMcpToolCapability` for custom/subclassed registries
 * or registries containing unfrozen contracts.
 */
export function resolveMcpToolCapabilityCached(
  registry: CapabilityRegistry,
  toolName: string,
): CapabilityContract | undefined {
  const snapshot = getMcpRegistrySnapshot(registry);
  if (snapshot !== undefined) {
    return snapshot.toolByName.get(toolName);
  }
  return resolveMcpToolCapability(registry, toolName);
}

/** Validate unique MCP tool names once per registry snapshot. */
export function ensureUniqueMcpToolNames(snapshot: McpRegistrySnapshot): void {
  if (snapshot.uniqueNamesValidated) return;
  assertUniqueMcpToolNames(snapshot.eligibleCaps);
  snapshot.uniqueNamesValidated = true;
}

function assertIdempotentKeyFields(idempotentTools: readonly CapabilityContract[]): void {
  for (const cap of idempotentTools) {
    if (declaresMcpIdempotencyKeyField(cap)) {
      throw new IdempotencyConfigError(
        `MCP tool "${getCanonicalCapabilityName(cap)}" declares an input field "${MCP_IDEMPOTENCY_KEY_ARGUMENT}", which is reserved for the idempotency key argument injected into tools with an idempotency policy. Rename the field.`,
        { capability: getCanonicalCapabilityName(cap), field: MCP_IDEMPOTENCY_KEY_ARGUMENT },
      );
    }
  }
}

/**
 * Validate idempotent tool input-field collisions (cached once per snapshot) and
 * transactional store compatibility (always rechecked live against `store`).
 */
export function ensureIdempotentToolsValid(
  snapshot: McpRegistrySnapshot,
  store: IdempotencyStore | undefined,
): void {
  if (!snapshot.idempotentFieldsValidated) {
    assertIdempotentKeyFields(snapshot.idempotentTools);
    snapshot.idempotentFieldsValidated = true;
  }

  if (snapshot.transactionalIdempotentTools.length > 0) {
    assertTransactionalIdempotency(snapshot.transactionalIdempotentTools, store);
  }
}

/**
 * Validate unique MCP tool names, idempotency key field collisions, and transactional
 * idempotency store compatibility for `createMcpServer`. Uses the registry snapshot cache
 * for static checks on standard immutable registries while always checking `store` live.
 * Returns the MCP-eligible idempotent tools for startup warning reporting.
 */
export function validateMcpRegistryForServer(
  registry: CapabilityRegistry,
  store: IdempotencyStore | undefined,
): readonly CapabilityContract[] {
  const snapshot = getMcpRegistrySnapshot(registry);
  if (snapshot !== undefined) {
    ensureUniqueMcpToolNames(snapshot);
    ensureIdempotentToolsValid(snapshot, store);
    return snapshot.idempotentTools;
  }
  const allCaps = registry.getAll();
  assertUniqueMcpToolNames(allCaps);
  const idempotentTools = allCaps.filter(
    (cap) => isMcpEligible(cap) && hasMcpIdempotencyArgument(cap),
  );
  assertIdempotentKeyFields(idempotentTools);
  assertTransactionalIdempotency(idempotentTools, store);
  return idempotentTools;
}

const MAX_CLONE_DEPTH = 512;
const MAX_NESTED_TO_JSON_EXPANSIONS = 4096;
const NO_TO_JSON_RESULT = Symbol('noToJsonResult');
const TO_JSON_LIMIT_EXCEEDED = Symbol('toJsonLimitExceeded');
const TYPED_ARRAY_PROTOTYPE = Object.getPrototypeOf(Uint8Array.prototype) as object;
const TYPED_ARRAY_TO_STRING_TAG = Object.getOwnPropertyDescriptor(
  TYPED_ARRAY_PROTOTYPE,
  Symbol.toStringTag,
)?.get;
const REGEXP_FLAG_GETTERS: ReadonlyArray<readonly [string, (() => unknown) | undefined]> = [
  ['d', Object.getOwnPropertyDescriptor(RegExp.prototype, 'hasIndices')?.get],
  ['g', Object.getOwnPropertyDescriptor(RegExp.prototype, 'global')?.get],
  ['i', Object.getOwnPropertyDescriptor(RegExp.prototype, 'ignoreCase')?.get],
  ['m', Object.getOwnPropertyDescriptor(RegExp.prototype, 'multiline')?.get],
  ['s', Object.getOwnPropertyDescriptor(RegExp.prototype, 'dotAll')?.get],
  ['u', Object.getOwnPropertyDescriptor(RegExp.prototype, 'unicode')?.get],
  ['v', Object.getOwnPropertyDescriptor(RegExp.prototype, 'unicodeSets')?.get],
  ['y', Object.getOwnPropertyDescriptor(RegExp.prototype, 'sticky')?.get],
];
const FLOAT16_ARRAY_CTOR = (
  globalThis as { Float16Array?: new (buffer: ArrayBuffer) => ArrayBufferView }
).Float16Array;
const TYPED_ARRAY_CTORS_BY_TAG: Record<
  string,
  (new (buffer: ArrayBuffer) => ArrayBufferView) | undefined
> = {
  Int8Array,
  Uint8Array,
  Uint8ClampedArray,
  Int16Array,
  Uint16Array,
  Int32Array,
  Uint32Array,
  Float16Array: FLOAT16_ARRAY_CTOR,
  Float32Array,
  Float64Array,
  BigInt64Array,
  BigUint64Array,
};

interface ToJsonContext {
  readonly resolving: Map<object, Set<string>>;
  nestedDepth: number;
  nestedExpansions: number;
}

function createToJsonContext(): ToJsonContext {
  return {
    resolving: new Map(),
    nestedDepth: 0,
    nestedExpansions: 0,
  };
}

/**
 * Cycle and memo state for a single-pass clone. `active` holds only the objects currently being
 * cloned (ancestors), so repeated non-cyclic visible references are cloned independently with
 * their own key, matching `JSON.stringify`. `clones` is consulted for finished objects only when
 * `reuse` is set: after a real cycle (scoped to the enclosing non-plain container) or inside
 * content JSON never reads (`Map`/`Set` entries, `Error.cause`, `RegExp.lastIndex`), where
 * re-cloning could grow exponentially.
 */
interface CloneState {
  readonly clones: WeakMap<object, unknown>;
  readonly cloneSeqs?: WeakMap<object, number>;
  readonly ancestorClones?: WeakMap<object, unknown>;
  readonly active: Set<object>;
  readonly entryAdded?: object[];
  reuse: boolean;
  cyclic: boolean;
  reuseMinSeq: number;
  nextSeq: number;
  nonPlainDepth: number;
  hidden?: boolean;
}

function createCloneState(): CloneState {
  return {
    clones: new WeakMap(),
    cloneSeqs: new WeakMap(),
    active: new Set(),
    reuse: false,
    cyclic: false,
    reuseMinSeq: 0,
    nextSeq: 0,
    nonPlainDepth: 0,
  };
}

/**
 * State for content `JSON.stringify` never visits (`Map`/`Set` entries, `Error.cause`,
 * `RegExp.lastIndex`). Reuses the same hidden state across nested hidden containers so nested
 * cycles and shared hidden DAGs stay O(N), while isolating hidden clones from visible siblings
 * and repeated top-level containers. `ancestorClones` preserves references back to visible
 * ancestors, and `entryAdded` lets failing hidden entries roll back partial clones cleanly.
 */
function hiddenContentState(state: CloneState): CloneState {
  if (state.hidden) return state;
  return {
    clones: new WeakMap(),
    ancestorClones: state.clones,
    active: state.active,
    entryAdded: [],
    reuse: true,
    cyclic: true,
    reuseMinSeq: 0,
    nextSeq: 0,
    nonPlainDepth: state.nonPlainDepth,
    hidden: true,
  };
}

function recordClone(state: CloneState, source: object, cloned: unknown): void {
  if (state.entryAdded !== undefined && !state.clones.has(source)) {
    state.entryAdded.push(source);
  }
  state.clones.set(source, cloned);
  if (state.cloneSeqs !== undefined) {
    state.cloneSeqs.set(source, ++state.nextSeq);
  }
}

function rollbackHiddenEntry(state: CloneState, mark: number): void {
  const added = state.entryAdded;
  if (!added) return;
  while (added.length > mark) {
    const key = added.pop();
    if (key !== undefined) state.clones.delete(key);
  }
}

/**
 * Read an internal slot through its built-in prototype method. Returns `undefined` for objects
 * that only look like the built-in (`new Proxy(new Map(), {})`, `Object.create(Map.prototype)`).
 */
function readInternal<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

function isSharedArrayBuffer(value: unknown): value is SharedArrayBuffer {
  return typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer;
}

function isElementIndex(key: string, length: number): boolean {
  if (key.length === 0) return false;
  const n = Number(key);
  return Number.isInteger(n) && n >= 0 && n < length && String(n) === key;
}

function isPlainFiniteDate(value: Date): boolean {
  const ok = readInternal(() => {
    const time = Date.prototype.getTime.call(value);
    return (
      Number.isFinite(time) &&
      (value as { [Symbol.toPrimitive]?: unknown })[Symbol.toPrimitive] ===
        Date.prototype[Symbol.toPrimitive] &&
      value.valueOf === Date.prototype.valueOf &&
      (value as { toISOString?: unknown }).toISOString === Date.prototype.toISOString
    );
  });
  return ok === true;
}

function tryInvokeToJson(
  value: object,
  toJson: (key: string) => unknown,
  depth: number,
  state: CloneState,
  toJsonCtx: ToJsonContext,
  key: string,
): unknown {
  const activeKeys = toJsonCtx.resolving.get(value);
  if (activeKeys?.has(key)) {
    // Inside a non-plain container, collapse repeated key-cycles via scoped reuse;
    // for standalone plain branching explosions, let the expansion cap throw RangeError.
    if (state.nonPlainDepth > 0) state.reuse = true;
    return NO_TO_JSON_RESULT;
  }

  // Only bound nested toJSON expansion (toJSON calls triggered inside another toJSON),
  // so wide flat arrays of thousands of ordinary objects with toJSON never hit a cap.
  // Never fall back to raw own properties when the limit trips — fail explicitly.
  if (toJsonCtx.nestedDepth > 0) {
    toJsonCtx.nestedExpansions += 1;
    if (toJsonCtx.nestedExpansions > MAX_NESTED_TO_JSON_EXPANSIONS) {
      throw TO_JSON_LIMIT_EXCEEDED;
    }
  }

  let keySet = toJsonCtx.resolving.get(value);
  if (keySet === undefined) {
    keySet = new Set<string>();
    toJsonCtx.resolving.set(value, keySet);
  }
  keySet.add(key);
  toJsonCtx.nestedDepth += 1;
  const hiddenMark = state.entryAdded?.length;
  try {
    let resolved: unknown;
    try {
      resolved = Reflect.apply(toJson, value, [key]);
    } catch (err) {
      if (err === TO_JSON_LIMIT_EXCEEDED) throw err;
      return NO_TO_JSON_RESULT;
    }
    if (resolved === value) {
      if (toJsonCtx.nestedDepth === 1) toJsonCtx.nestedExpansions = 0;
      return NO_TO_JSON_RESULT;
    }
    if (typeof resolved === 'function' || typeof resolved === 'symbol') {
      if (toJsonCtx.nestedDepth === 1) toJsonCtx.nestedExpansions = 0;
      if (state.reuse) recordClone(state, value, undefined);
      return undefined;
    }
    const materialized = cloneSchemaValue(resolved, depth + 1, state, toJsonCtx, true, key);
    if (toJsonCtx.nestedDepth === 1) {
      toJsonCtx.nestedExpansions = 0;
    }
    if (state.reuse) {
      recordClone(state, value, materialized);
    }
    return materialized;
  } catch (err) {
    if (hiddenMark !== undefined) {
      rollbackHiddenEntry(state, hiddenMark);
    }
    if (err === TO_JSON_LIMIT_EXCEEDED) throw err;
    if (toJsonCtx.nestedDepth === 1) {
      toJsonCtx.nestedExpansions = 0;
    }
    return NO_TO_JSON_RESULT;
  } finally {
    toJsonCtx.nestedDepth -= 1;
    keySet.delete(key);
    if (keySet.size === 0) toJsonCtx.resolving.delete(value);
  }
}

function copyOwnEnumerableProperties(
  source: object,
  target: object,
  depth: number,
  state: CloneState,
  toJsonCtx: ToJsonContext,
  skipIndexLength?: number,
  skipToJsonKey = false,
): void {
  const record = source as Record<string, unknown>;
  const targetRecord = target as Record<string, unknown>;
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
    if (skipToJsonKey && key === 'toJSON') continue;
    if (skipIndexLength !== undefined && isElementIndex(key, skipIndexLength)) continue;
    const prop = record[key];
    if (typeof prop === 'function' || typeof prop === 'symbol') continue;
    const cloned =
      prop !== null && typeof prop === 'object'
        ? cloneSchemaValue(prop, depth + 1, state, toJsonCtx, false, key)
        : prop;
    if (cloned === undefined && prop !== undefined) continue;
    if (key in target) {
      // Own or inherited (`__proto__`, getter-only `Map.prototype.size`): assignment could hit
      // a setter or throw, so define an own data property.
      const desc = Object.getOwnPropertyDescriptor(target, key);
      if (desc === undefined || desc.configurable) {
        Object.defineProperty(target, key, {
          value: cloned,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    } else {
      // Same result as defineProperty when the key exists nowhere on the chain, but faster.
      targetRecord[key] = cloned;
    }
  }
}

function clonePlainObjectProperties(
  value: object,
  depth: number,
  state: CloneState,
  toJsonCtx: ToJsonContext,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  recordClone(state, value, out);
  copyOwnEnumerableProperties(value, out, depth, state, toJsonCtx);
  return out;
}

function cloneArray(
  value: readonly unknown[],
  depth: number,
  state: CloneState,
  toJsonCtx: ToJsonContext,
): unknown[] {
  const len = value.length;
  const out = new Array<unknown>(len);
  recordClone(state, value, out);
  for (let i = 0; i < len; i++) {
    const el = value[i];
    if (el !== null && typeof el === 'object') {
      const cloned = cloneSchemaValue(el, depth + 1, state, toJsonCtx, false, String(i));
      out[i] = cloned === undefined ? null : cloned;
    } else if (typeof el === 'function' || typeof el === 'symbol') {
      out[i] = null;
    } else {
      out[i] = el;
    }
  }
  return out;
}

function cloneBufferObject(
  value: ArrayBuffer | SharedArrayBuffer,
  depth: number,
  state: CloneState,
  toJsonCtx: ToJsonContext,
): ArrayBuffer {
  let copy: ArrayBuffer;
  try {
    const bytes = new Uint8Array(value);
    copy = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(copy).set(bytes);
  } catch {
    copy = new ArrayBuffer(0);
  }
  recordClone(state, value, copy);
  copyOwnEnumerableProperties(value, copy, depth, state, toJsonCtx);
  return copy;
}

function isIntrinsicDataView(value: ArrayBufferView): boolean {
  // Never call Object.prototype.toString (which reads user-controlled Symbol.toStringTag).
  // Use `DataView.prototype.buffer` (not `byteLength`) because `buffer` succeeds even
  // on detached or out-of-bounds DataViews, while rejecting TypedArrays.
  return (
    readInternal(() => TYPED_ARRAY_TO_STRING_TAG?.call(value)) === undefined &&
    readInternal(() => Reflect.get(DataView.prototype, 'buffer', value)) !== undefined
  );
}

function createViewOverCopy(value: ArrayBufferView, copy: ArrayBuffer): ArrayBufferView {
  if (Buffer.isBuffer(value)) return Buffer.from(copy);
  const tag = readInternal(() => TYPED_ARRAY_TO_STRING_TAG?.call(value));
  if (typeof tag === 'string') {
    const IntrinsicCtor = TYPED_ARRAY_CTORS_BY_TAG[tag];
    if (IntrinsicCtor) return new IntrinsicCtor(copy);
  }
  if (isIntrinsicDataView(value)) {
    return new DataView(copy);
  }
  // Never invoke `value.constructor`: an overridden constructor could return the source view.
  return new Uint8Array(copy);
}

function cloneBufferView(
  value: ArrayBufferView,
  depth: number,
  state: CloneState,
  toJsonCtx: ToJsonContext,
): ArrayBufferView {
  // Read through the prototype: a subclass field may shadow `buffer`, `byteLength` or `length`.
  const isDataView = isIntrinsicDataView(value);
  const proto = isDataView ? DataView.prototype : TYPED_ARRAY_PROTOTYPE;
  let copy: ArrayBuffer;
  try {
    const bytes = new Uint8Array(
      Reflect.get(proto, 'buffer', value) as ArrayBufferLike,
      Reflect.get(proto, 'byteOffset', value) as number,
      Reflect.get(proto, 'byteLength', value) as number,
    );
    copy = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(copy).set(bytes);
  } catch {
    copy = new ArrayBuffer(0);
  }
  const cloned = createViewOverCopy(value, copy);
  recordClone(state, value, cloned);
  const skipIndexLength = isDataView ? undefined : (Reflect.get(proto, 'length', value) as number);
  copyOwnEnumerableProperties(value, cloned, depth, state, toJsonCtx, skipIndexLength);
  return cloned;
}

function defineHidden(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: false,
    configurable: true,
  });
}

function cloneError(
  value: Error,
  depth: number,
  state: CloneState,
  toJsonCtx: ToJsonContext,
): Error {
  let cloned: Error;
  try {
    cloned = structuredClone(value);
  } catch {
    // Non-enumerable like the native fields, so JSON output only has the source's own
    // enumerable properties. Non-string values or throwing getters are dropped safely.
    const message = readInternal(() => (value as { message?: unknown }).message);
    const name = readInternal(() => (value as { name?: unknown }).name);
    const stack = readInternal(() => (value as { stack?: unknown }).stack);
    cloned = new Error(typeof message === 'string' ? message : '');
    if (typeof name === 'string') defineHidden(cloned, 'name', name);
    if (typeof stack === 'string') defineHidden(cloned, 'stack', stack);
  }
  recordClone(state, value, cloned);
  const causeDesc = Object.getOwnPropertyDescriptor(value, 'cause');
  if (causeDesc !== undefined && !causeDesc.enumerable) {
    const rawCause = readInternal(() => (value as { cause?: unknown }).cause);
    let clonedCause: unknown;
    if (typeof rawCause !== 'function' && typeof rawCause !== 'symbol') {
      const hidden = hiddenContentState(state);
      const mark = hidden.entryAdded?.length ?? 0;
      try {
        clonedCause = cloneSchemaValue(rawCause, depth + 1, hidden, toJsonCtx, false, 'cause');
      } catch (err) {
        if (err === TO_JSON_LIMIT_EXCEEDED) throw err;
        rollbackHiddenEntry(hidden, mark);
        clonedCause = undefined;
      }
    }
    defineHidden(cloned, 'cause', clonedCause);
  }
  copyOwnEnumerableProperties(value, cloned, depth, state, toJsonCtx);
  return cloned;
}

function readIntrinsicRegExpFlags(value: RegExp): string {
  let flags = '';
  for (const [letter, getter] of REGEXP_FLAG_GETTERS) {
    if (getter?.call(value)) flags += letter;
  }
  return flags;
}

function cloneRegExp(
  value: RegExp,
  depth: number,
  state: CloneState,
  toJsonCtx: ToJsonContext,
): RegExp | undefined {
  const cloned = readInternal(
    () =>
      new RegExp(
        Reflect.get(RegExp.prototype, 'source', value) as string,
        readIntrinsicRegExpFlags(value),
      ),
  );
  if (cloned === undefined) return undefined;
  recordClone(state, value, cloned);
  // `lastIndex` accepts any value, so an object there must be cloned and a function dropped.
  const lastIndex = readInternal(() => (value as { lastIndex?: unknown }).lastIndex);
  if (lastIndex !== undefined && typeof lastIndex !== 'function') {
    const hidden = hiddenContentState(state);
    const mark = hidden.entryAdded?.length ?? 0;
    try {
      cloned.lastIndex = cloneSchemaValue(
        lastIndex,
        depth + 1,
        hidden,
        toJsonCtx,
        false,
        'lastIndex',
      ) as number;
    } catch (err) {
      if (err === TO_JSON_LIMIT_EXCEEDED) throw err;
      rollbackHiddenEntry(hidden, mark);
    }
  }
  copyOwnEnumerableProperties(value, cloned, depth, state, toJsonCtx);
  return cloned;
}

/** Entries never reach JSON; ones holding a function or throwing getter are omitted safely. */
function cloneMap(
  value: Map<unknown, unknown>,
  depth: number,
  state: CloneState,
  toJsonCtx: ToJsonContext,
): Map<unknown, unknown> | undefined {
  const entries = readInternal(() => Map.prototype.entries.call(value));
  if (entries === undefined) return undefined;
  const cloned = new Map<unknown, unknown>();
  recordClone(state, value, cloned);
  const hidden = hiddenContentState(state);
  for (const [k, v] of entries) {
    if (typeof k === 'function' || typeof v === 'function') continue;
    const mark = hidden.entryAdded?.length ?? 0;
    try {
      cloned.set(
        cloneSchemaValue(k, depth + 1, hidden, toJsonCtx),
        cloneSchemaValue(v, depth + 1, hidden, toJsonCtx),
      );
    } catch (err) {
      if (err === TO_JSON_LIMIT_EXCEEDED) throw err;
      rollbackHiddenEntry(hidden, mark);
    }
  }
  copyOwnEnumerableProperties(value, cloned, depth, state, toJsonCtx);
  return cloned;
}

/** See {@link cloneMap}: function items and throwing entries are omitted safely. */
function cloneSet(
  value: Set<unknown>,
  depth: number,
  state: CloneState,
  toJsonCtx: ToJsonContext,
): Set<unknown> | undefined {
  const items = readInternal(() => Set.prototype.values.call(value));
  if (items === undefined) return undefined;
  const cloned = new Set<unknown>();
  recordClone(state, value, cloned);
  const hidden = hiddenContentState(state);
  for (const item of items) {
    if (typeof item === 'function') continue;
    const mark = hidden.entryAdded?.length ?? 0;
    try {
      cloned.add(cloneSchemaValue(item, depth + 1, hidden, toJsonCtx));
    } catch (err) {
      if (err === TO_JSON_LIMIT_EXCEEDED) throw err;
      rollbackHiddenEntry(hidden, mark);
    }
  }
  copyOwnEnumerableProperties(value, cloned, depth, state, toJsonCtx);
  return cloned;
}

/**
 * Fresh `Date` or boxed primitive holding the value JSON would use, or `undefined` when `value`
 * is neither (or only inherits from the prototype).
 */
function cloneDateOrBoxed(value: object): object | undefined {
  if (value instanceof Date) {
    return readInternal(() => new Date(Date.prototype.getTime.call(value)));
  }
  // The `valueOf.call` is a brand check; `String()`/`Number()` then coerce as JSON.stringify does.
  if (value instanceof String) {
    return readInternal(() => {
      String.prototype.valueOf.call(value);
      return Object(String(value)) as object;
    });
  }
  if (value instanceof Number) {
    return readInternal(() => {
      Number.prototype.valueOf.call(value);
      return Object(Number(value)) as object;
    });
  }
  if (value instanceof Boolean) {
    return readInternal(() => Object(Boolean.prototype.valueOf.call(value)) as object);
  }
  return undefined;
}

function cloneNonPlainObject(
  value: object,
  depth: number,
  state: CloneState,
  toJsonCtx: ToJsonContext,
  dateUsesNativeToJson: boolean,
): unknown {
  let cloned: object | undefined;
  if (value instanceof RegExp) {
    cloned = cloneRegExp(value, depth, state, toJsonCtx);
  } else if (value instanceof Map) {
    cloned = cloneMap(value, depth, state, toJsonCtx);
  } else if (value instanceof Set) {
    cloned = cloneSet(value, depth, state, toJsonCtx);
  } else if (value instanceof ArrayBuffer || isSharedArrayBuffer(value)) {
    cloned = cloneBufferObject(value, depth, state, toJsonCtx);
  } else if (ArrayBuffer.isView(value)) {
    cloned = cloneBufferView(value, depth, state, toJsonCtx);
  } else if (value instanceof Error) {
    cloned = cloneError(value, depth, state, toJsonCtx);
  } else {
    // Only preserve `Date` wrapper when native `Date.prototype.toJSON` will serialize
    // it as an ISO string. A `Date` returned from `toJSON` (`skipToJson === true`), or
    // one whose `toJSON` is disabled or returned `this`, serializes its own enumerable
    // properties like a plain object in `JSON.stringify`, so let it fall through below.
    cloned = value instanceof Date && !dateUsesNativeToJson ? undefined : cloneDateOrBoxed(value);
    if (cloned !== undefined) {
      recordClone(state, value, cloned);
      const skipIndexLength = value instanceof String ? value.length : undefined;
      // Boxed primitives (Number/String/Boolean) and plain finite Dates with unmodified
      // `Date.prototype.toJSON` never serialize extra own properties in JSON.stringify;
      // clone them in hidden state and skip `toJSON` so enumerable getters are not re-read.
      copyOwnEnumerableProperties(
        value,
        cloned,
        depth,
        hiddenContentState(state),
        toJsonCtx,
        skipIndexLength,
        true,
      );
    }
  }
  // Class instances, and proxies or prototype-only imitations of built-ins.
  return cloned ?? clonePlainObjectProperties(value, depth, state, toJsonCtx);
}

function cloneSchemaValue(
  value: unknown,
  depth: number,
  state: CloneState,
  toJsonCtx: ToJsonContext,
  skipToJson = false,
  key = '',
): unknown {
  if (value === null || typeof value !== 'object') return value;

  if (state.reuse && state.clones.has(value)) {
    if (state.cyclic || state.hidden || (state.cloneSeqs?.get(value) ?? -1) >= state.reuseMinSeq) {
      return state.clones.get(value);
    }
  }

  if (depth >= MAX_CLONE_DEPTH) {
    throw TO_JSON_LIMIT_EXCEEDED;
  }

  const isArray = Array.isArray(value);
  const proto = isArray ? null : Object.getPrototypeOf(value);
  const isPlain = proto === null || proto === Object.prototype;

  // Inside hidden content (e.g. extra own properties of boxed primitives, Dates,
  // Maps, Sets, Errors), resolve active ancestor back-references BEFORE inspecting
  // `.toJSON` so cyclic extras like `boxedNum.self = boxedNum` never trigger a
  // second read of a one-shot `toJSON` getter.
  if (state.hidden && state.active.has(value)) {
    state.reuse = true;
    state.cyclic = true;
    state.reuseMinSeq = 0;
    if (state.clones.has(value)) {
      return state.clones.get(value);
    }
    if (state.ancestorClones?.has(value)) {
      return state.ancestorClones.get(value);
    }
    return undefined;
  }

  // Before the cycle check: `toJSON(key)` may answer differently for this occurrence's key.
  // Inspect `.toJSON` at most once (and never when `skipToJson` is true).
  let dateUsesNativeToJson = false;
  if (!skipToJson) {
    const toJson = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJson === 'function') {
      if (value instanceof Date && toJson === Date.prototype.toJSON && isPlainFiniteDate(value)) {
        dateUsesNativeToJson = true;
      } else {
        const materialized = tryInvokeToJson(
          value,
          toJson as (key: string) => unknown,
          depth,
          state,
          toJsonCtx,
          key,
        );
        if (materialized !== NO_TO_JSON_RESULT) return materialized;
      }
    }
  }

  if (state.active.has(value)) {
    // A nested reference back to an active plain finite Date (e.g. `d.self = d`
    // inside a Date returned from `toJSON`) serializes via `Date.prototype.toJSON`
    // as an ISO string in native `JSON.stringify`, not as a circular error — return
    // a clean finite Date copy without flipping visible `state.cyclic` / `state.reuse`.
    if (!state.hidden && dateUsesNativeToJson && value instanceof Date) {
      const clonedDate = cloneDateOrBoxed(value);
      if (clonedDate !== undefined) return clonedDate;
    }
    state.reuse = true;
    state.cyclic = true;
    state.reuseMinSeq = 0;
    if (state.clones.has(value)) {
      return state.clones.get(value);
    }
    if (state.ancestorClones?.has(value)) {
      return state.ancestorClones.get(value);
    }
    return undefined;
  }

  const prevReuse = state.reuse;
  const prevReuseMinSeq = state.reuseMinSeq;
  const scopeReuse = !isPlain && !state.hidden && !prevReuse && !state.cyclic;
  if (scopeReuse) {
    state.reuseMinSeq = state.nextSeq + 1;
  }
  if (!isPlain) state.nonPlainDepth += 1;
  state.active.add(value);
  try {
    if (isArray) return cloneArray(value, depth, state, toJsonCtx);
    if (isPlain) return clonePlainObjectProperties(value, depth, state, toJsonCtx);
    return cloneNonPlainObject(value, depth, state, toJsonCtx, dateUsesNativeToJson);
  } catch (err) {
    state.clones.delete(value);
    state.cloneSeqs?.delete(value);
    throw err;
  } finally {
    state.active.delete(value);
    if (!isPlain) state.nonPlainDepth -= 1;
    if (scopeReuse && !state.cyclic) {
      state.reuse = prevReuse;
      state.reuseMinSeq = prevReuseMinSeq;
    }
  }
}

function cloneSchemaRoot(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  const toJsonCtx = createToJsonContext();
  const state = createCloneState();
  try {
    return cloneSchemaValue(value, 0, state, toJsonCtx);
  } catch (err) {
    if (err === TO_JSON_LIMIT_EXCEEDED) {
      throw new RangeError('Maximum schema clone depth or nested toJSON expansion exceeded');
    }
    throw err;
  }
}

/**
 * Return an isolated, JSON-safe deep clone of a {@link McpToolDefinition}.
 * Shallow-copies top-level metadata, `annotations`, and `agentTags`, and deep-clones
 * `inputSchema` / `outputSchema` via the fast-path pure-JS cloner with targeted
 * exceptional-object fallbacks (avoiding `DataCloneError` on non-cloneable Zod
 * `.default()` properties).
 */
export function cloneToolDefinition(def: McpToolDefinition): McpToolDefinition {
  const cloned: McpToolDefinition = {
    ...def,
    inputSchema: cloneSchemaRoot(def.inputSchema) as Record<string, unknown>,
    annotations: { ...def.annotations },
  };
  if (def.outputSchema !== undefined) {
    cloned.outputSchema = cloneSchemaRoot(def.outputSchema) as Record<string, unknown>;
  }
  if (def.agentTags !== undefined) {
    cloned.agentTags = [...def.agentTags];
  }
  return cloned;
}

/**
 * Lazily build and cache one tool's {@link McpToolDefinition} on `snapshot`, returning an
 * isolated deep clone so per-request mutations (for example Fastify `preSerialization`
 * hooks) cannot contaminate other callers.
 *
 * Callers must filter by access policy and `isToolAvailable` before invoking this so
 * inaccessible tools never undergo schema conversion.
 */
export function getCachedToolDefinition(
  snapshot: McpRegistrySnapshot,
  cap: CapabilityContract,
  outputSchemas: boolean,
): McpToolDefinition {
  return cloneToolDefinition(getSharedToolDefinition(snapshot, cap, outputSchemas));
}

function freezeSchema(value: unknown): void {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return;
  const proto = Object.getPrototypeOf(value);
  // Anything else in a schema (a `Date` default) belongs to the application.
  if (proto !== Object.prototype && proto !== Array.prototype && proto !== null) return;
  Object.freeze(value);
  for (const child of Object.values(value)) freezeSchema(child);
}

/**
 * As {@link getCachedToolDefinition} without the copy: one frozen definition for every caller.
 * For `tools/list`, whose result is only serialized.
 */
export function getSharedToolDefinition(
  snapshot: McpRegistrySnapshot,
  cap: CapabilityContract,
  outputSchemas: boolean,
): McpToolDefinition {
  const cache = outputSchemas ? snapshot.definitionWithOutput : snapshot.definitionWithoutOutput;
  let def = cache.get(cap);
  if (def === undefined) {
    def = buildMcpToolDefinition(cap, { outputSchema: outputSchemas });
    freezeSchema(def);
    cache.set(cap, def);
  }
  return def;
}
