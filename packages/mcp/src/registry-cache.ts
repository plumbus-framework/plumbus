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

const MAX_FAST_CLONE_DEPTH = 32;
const MAX_CLONE_DEPTH = 512;
const MAX_NESTED_TO_JSON_EXPANSIONS = 4096;
const NO_TO_JSON_RESULT = Symbol('noToJsonResult');
const RESTART_WITH_STATE = Symbol('restartWithState');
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

type FastPassToJsonOutcome =
  | { kind: 'materialized'; value: unknown; triggeredReuse?: boolean }
  | { kind: 'resolved'; value: unknown }
  | { kind: 'none'; triggeredReuse?: boolean };

interface ToJsonContext {
  readonly resolving: Map<object, Set<string>>;
  readonly fastPassResults: Map<object, Map<string, FastPassToJsonOutcome[]>>;
  readonly fastPassLog: FastPassToJsonOutcome[][];
  readonly hiddenOutcomes: Map<object, Map<string, FastPassToJsonOutcome>>;
  replaying: boolean;
  nestedDepth: number;
  nestedExpansions: number;
}

function createToJsonContext(): ToJsonContext {
  return {
    resolving: new Map(),
    fastPassResults: new Map(),
    fastPassLog: [],
    hiddenOutcomes: new Map(),
    replaying: false,
    nestedDepth: 0,
    nestedExpansions: 0,
  };
}

/**
 * Cycle and memo state for one clone. `active` holds only the objects currently being cloned
 * (ancestors), so a repeated but non-cyclic reference is cloned again, with its own key, exactly
 * as `JSON.stringify` visits it. `clones` is consulted for finished objects only when `reuse` is
 * set: after a real cycle (which `JSON.stringify` rejects anyway) or inside content JSON never
 * reads (`Map`/`Set` entries), where re-cloning could grow exponentially.
 */
interface CloneState {
  readonly clones: WeakMap<object, unknown>;
  readonly ancestorClones?: WeakMap<object, unknown>;
  readonly active: Set<object>;
  reuse: boolean;
  hidden?: boolean;
  referencedAncestor?: boolean;
}

function createCloneState(): CloneState {
  return { clones: new WeakMap(), active: new Set(), reuse: false };
}

/**
 * State for content `JSON.stringify` never visits (`Map`/`Set` entries, `Error.cause`,
 * `RegExp.lastIndex`). Uses its own `clones` map so hidden clones never leak into or
 * short-circuit visible serialization or repeated container clones, while keeping a
 * read-only fallback to `ancestorClones` + shared `active` so hidden references back
 * to visible ancestors keep their cloned identity.
 */
function hiddenContentState(state: CloneState): CloneState {
  return {
    clones: new WeakMap(),
    ancestorClones: state.ancestorClones ?? state.clones,
    active: state.active,
    reuse: true,
    hidden: true,
  };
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

function hasCallableToJson(value: object): boolean {
  const toJson = (value as { toJSON?: unknown }).toJSON;
  if (typeof toJson !== 'function') return false;
  // Plain finite Dates with unmodified toJSON, Symbol.toPrimitive, valueOf, and
  // toISOString keep their Date type; the clone serializes to the same ISO string.
  // Invalid Dates or any override run toJSON so native JSON.stringify semantics hold
  // (e.g. invalid Date with throwing toISOString getter still serializes as null).
  if (value instanceof Date && toJson === Date.prototype.toJSON) {
    const isPlainFiniteDate = readInternal(() => {
      const time = Date.prototype.getTime.call(value);
      return (
        Number.isFinite(time) &&
        (value as { [Symbol.toPrimitive]?: unknown })[Symbol.toPrimitive] ===
          Date.prototype[Symbol.toPrimitive] &&
        value.valueOf === Date.prototype.valueOf &&
        (value as { toISOString?: unknown }).toISOString === Date.prototype.toISOString
      );
    });
    if (isPlainFiniteDate === true) {
      return false;
    }
  }
  return true;
}

function tryInvokeToJson(
  value: object,
  depth: number,
  state: CloneState | undefined,
  toJsonCtx: ToJsonContext,
  key: string,
): unknown {
  const isHidden = state?.hidden === true;
  // Check memoized hidden outcomes (for Map/Set/Error.cause/RegExp.lastIndex) or
  // depth-32 restart replay FIRST (before cycle/expansion checks) so completed
  // outcomes are always replayed without invoking hooks twice or hitting caps.
  let cachedOutcome: FastPassToJsonOutcome | undefined;
  if (isHidden) {
    cachedOutcome = toJsonCtx.hiddenOutcomes.get(value)?.get(key);
  } else if (toJsonCtx.replaying) {
    const queue = toJsonCtx.fastPassResults.get(value)?.get(key);
    if (queue !== undefined && queue.length > 0) {
      cachedOutcome = queue.shift();
    }
  }
  if (cachedOutcome !== undefined) {
    if (cachedOutcome.kind === 'none') {
      if (cachedOutcome.triggeredReuse && state !== undefined) state.reuse = true;
      return NO_TO_JSON_RESULT;
    }
    if (cachedOutcome.kind === 'materialized') {
      if (cachedOutcome.triggeredReuse && state !== undefined) state.reuse = true;
      if (state?.reuse && cachedOutcome.value !== undefined) {
        state.clones.set(value, cachedOutcome.value);
      }
      return cachedOutcome.value;
    }
  }

  const activeKeys = toJsonCtx.resolving.get(value);
  if (activeKeys?.has(key)) {
    // True key-cycle: enable reuse so factorial self-references collapse immediately.
    if (state !== undefined) state.reuse = true;
    return NO_TO_JSON_RESULT;
  }

  // Only bound nested toJSON expansion (toJSON calls triggered inside another toJSON),
  // so wide flat arrays of thousands of ordinary objects with toJSON never hit a cap.
  // Never fall back to raw own properties when the limit trips — fail explicitly.
  if (cachedOutcome === undefined && toJsonCtx.nestedDepth > 0) {
    toJsonCtx.nestedExpansions += 1;
    if (toJsonCtx.nestedExpansions > MAX_NESTED_TO_JSON_EXPANSIONS) {
      throw TO_JSON_LIMIT_EXCEEDED;
    }
  }

  const recordOutcome = (outcome: FastPassToJsonOutcome): void => {
    if (isHidden) {
      let byKey = toJsonCtx.hiddenOutcomes.get(value);
      if (byKey === undefined) {
        byKey = new Map();
        toJsonCtx.hiddenOutcomes.set(value, byKey);
      }
      byKey.set(key, outcome);
      return;
    }
    if (toJsonCtx.replaying) return;
    let byKey = toJsonCtx.fastPassResults.get(value);
    if (byKey === undefined) {
      byKey = new Map();
      toJsonCtx.fastPassResults.set(value, byKey);
    }
    let queue = byKey.get(key);
    if (queue === undefined) {
      queue = [];
      byKey.set(key, queue);
    }
    queue.push(outcome);
    toJsonCtx.fastPassLog.push(queue);
  };

  const discardNestedFastPassSince = (mark: number): void => {
    if (toJsonCtx.replaying || isHidden) return;
    while (toJsonCtx.fastPassLog.length > mark) {
      toJsonCtx.fastPassLog.pop()?.pop();
    }
  };

  let keySet = toJsonCtx.resolving.get(value);
  if (keySet === undefined) {
    keySet = new Set<string>();
    toJsonCtx.resolving.set(value, keySet);
  }
  keySet.add(key);
  const logMark = toJsonCtx.fastPassLog.length;
  const reuseBefore = state?.reuse === true;
  const ancestorRefBefore = state?.referencedAncestor === true;
  toJsonCtx.nestedDepth += 1;
  try {
    let resolved: unknown;
    if (cachedOutcome !== undefined) {
      resolved = cachedOutcome.value;
    } else {
      try {
        resolved = (value as { toJSON: (key: string) => unknown }).toJSON(key);
      } catch (err) {
        if (err === RESTART_WITH_STATE || err === TO_JSON_LIMIT_EXCEEDED) throw err;
        recordOutcome({
          kind: 'none',
          ...(!reuseBefore && state?.reuse === true ? { triggeredReuse: true } : {}),
        });
        return NO_TO_JSON_RESULT;
      }
    }
    if (resolved === value) {
      if (toJsonCtx.nestedDepth === 1) toJsonCtx.nestedExpansions = 0;
      recordOutcome({
        kind: 'none',
        ...(!reuseBefore && state?.reuse === true ? { triggeredReuse: true } : {}),
      });
      return NO_TO_JSON_RESULT;
    }
    if (typeof resolved === 'function' || typeof resolved === 'symbol') {
      if (toJsonCtx.nestedDepth === 1) toJsonCtx.nestedExpansions = 0;
      recordOutcome({
        kind: 'materialized',
        value: undefined,
        ...(!reuseBefore && state?.reuse === true ? { triggeredReuse: true } : {}),
      });
      return undefined;
    }
    let materialized: unknown;
    try {
      materialized = cloneSchemaValue(resolved, depth + 1, state, toJsonCtx, true, key);
    } catch (err) {
      if (err === RESTART_WITH_STATE) {
        // This hook was an ancestor of the depth-32 restart trigger: preserve its raw
        // return value so restart clones it with CloneState without re-invoking toJSON().
        recordOutcome({ kind: 'resolved', value: resolved });
      }
      throw err;
    }
    // Reset the nested expansion budget whenever a top-level hook completes so wide
    // arrays of sibling hooks with nested children never accumulate across siblings,
    // while keeping the budget intact across a depth-32 restart inside a single hook.
    if (toJsonCtx.nestedDepth === 1) {
      toJsonCtx.nestedExpansions = 0;
    }
    // Materializing an outer hook means restart will replay it directly without
    // descending into its subtree, so discard any nested fast-pass outcomes recorded
    // inside this subtree to prevent stale entries from mis-replaying on later siblings.
    discardNestedFastPassSince(logMark);
    const triggeredReuse = !reuseBefore && state?.reuse === true;
    const touchedAncestor = !ancestorRefBefore && state?.referencedAncestor === true;
    if (isHidden && touchedAncestor) {
      // Hidden hook returned a reference back to an active visible ancestor (e.g. `{ self: m }`):
      // store the raw resolved value so a depth-32 restart rebinds it to pass 2's ancestor clone
      // without invoking `toJSON()` a second time.
      recordOutcome({ kind: 'resolved', value: resolved });
    } else {
      recordOutcome({
        kind: 'materialized',
        value: materialized,
        ...(triggeredReuse ? { triggeredReuse: true } : {}),
      });
    }
    if (state?.reuse && materialized !== undefined) {
      state.clones.set(value, materialized);
    }
    return materialized;
  } catch (err) {
    if (err === RESTART_WITH_STATE || err === TO_JSON_LIMIT_EXCEEDED) throw err;
    if (toJsonCtx.nestedDepth === 1) {
      toJsonCtx.nestedExpansions = 0;
    }
    discardNestedFastPassSince(logMark);
    recordOutcome({
      kind: 'none',
      ...(!reuseBefore && state?.reuse === true ? { triggeredReuse: true } : {}),
    });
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
  state: CloneState | undefined,
  toJsonCtx: ToJsonContext,
  skipIndexLength?: number,
): void {
  const record = source as Record<string, unknown>;
  const targetRecord = target as Record<string, unknown>;
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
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
  state: CloneState | undefined,
  toJsonCtx: ToJsonContext,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (state !== undefined) state.clones.set(value, out);
  copyOwnEnumerableProperties(value, out, depth, state, toJsonCtx);
  return out;
}

function cloneArray(
  value: readonly unknown[],
  depth: number,
  state: CloneState | undefined,
  toJsonCtx: ToJsonContext,
): unknown[] {
  const len = value.length;
  const out = new Array<unknown>(len);
  if (state !== undefined) state.clones.set(value, out);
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
  state.clones.set(value, copy);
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
  state.clones.set(value, cloned);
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
  state.clones.set(value, cloned);
  const causeDesc = Object.getOwnPropertyDescriptor(value, 'cause');
  if (causeDesc !== undefined && !causeDesc.enumerable) {
    const rawCause = readInternal(() => (value as { cause?: unknown }).cause);
    let clonedCause: unknown;
    if (typeof rawCause !== 'function' && typeof rawCause !== 'symbol') {
      try {
        clonedCause = cloneSchemaValue(
          rawCause,
          depth + 1,
          hiddenContentState(state),
          toJsonCtx,
          false,
          'cause',
        );
      } catch (err) {
        if (err === RESTART_WITH_STATE || err === TO_JSON_LIMIT_EXCEEDED) throw err;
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
  state.clones.set(value, cloned);
  // `lastIndex` accepts any value, so an object there must be cloned and a function dropped.
  const lastIndex = readInternal(() => (value as { lastIndex?: unknown }).lastIndex);
  if (lastIndex !== undefined && typeof lastIndex !== 'function') {
    try {
      cloned.lastIndex = cloneSchemaValue(
        lastIndex,
        depth + 1,
        hiddenContentState(state),
        toJsonCtx,
        false,
        'lastIndex',
      ) as number;
    } catch (err) {
      if (err === RESTART_WITH_STATE || err === TO_JSON_LIMIT_EXCEEDED) throw err;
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
  state.clones.set(value, cloned);
  const hidden = hiddenContentState(state);
  for (const [k, v] of entries) {
    if (typeof k === 'function' || typeof v === 'function') continue;
    try {
      cloned.set(
        cloneSchemaValue(k, depth + 1, hidden, toJsonCtx),
        cloneSchemaValue(v, depth + 1, hidden, toJsonCtx),
      );
    } catch (err) {
      if (err === RESTART_WITH_STATE || err === TO_JSON_LIMIT_EXCEEDED) throw err;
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
  state.clones.set(value, cloned);
  const hidden = hiddenContentState(state);
  for (const item of items) {
    if (typeof item === 'function') continue;
    try {
      cloned.add(cloneSchemaValue(item, depth + 1, hidden, toJsonCtx));
    } catch (err) {
      if (err === RESTART_WITH_STATE || err === TO_JSON_LIMIT_EXCEEDED) throw err;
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
    cloned = cloneDateOrBoxed(value);
    if (cloned !== undefined) {
      state.clones.set(value, cloned);
      const skipIndexLength = value instanceof String ? value.length : undefined;
      copyOwnEnumerableProperties(value, cloned, depth, state, toJsonCtx, skipIndexLength);
    }
  }
  // Class instances, and proxies or prototype-only imitations of built-ins.
  return cloned ?? clonePlainObjectProperties(value, depth, state, toJsonCtx);
}

/**
 * Fast-path pure-JS JSON-safe deep cloner for JSON Schema trees inside
 * {@link McpToolDefinition}, with targeted handlers for exceptional non-plain objects.
 *
 * Plain objects and arrays are cloned directly in pure JS with zero cycle-tracking
 * allocation below `MAX_FAST_CLONE_DEPTH`. Callable `toJSON(key)` hooks on both plain
 * objects and class instances are evaluated for every non-cyclic occurrence with the exact
 * property/index key matching `JSON.stringify` and deep-cloned (guarding against
 * self-returning, cyclic, or throwing `toJSON()` calls). Non-JSON function/symbol properties
 * are omitted instead of throwing `DataCloneError`. Non-plain objects immediately track
 * cycles via {@link CloneState}; built-in exotic objects (`Date`, `RegExp`, `Map`, `Set`,
 * `ArrayBuffer`/`SharedArrayBuffer`, typed arrays/`DataView`, `Error`, boxed primitives) are
 * isolated into fresh backing memory while preserving own enumerable properties, and
 * arbitrary class instances have their own enumerable properties recursively cloned so no
 * object or function reference is ever shared across callers.
 */
function cloneSchemaValue(
  value: unknown,
  depth: number,
  state: CloneState | undefined,
  toJsonCtx: ToJsonContext,
  skipToJson = false,
  key = '',
): unknown {
  if (value === null || typeof value !== 'object') return value;

  if (state?.reuse) {
    const existing = state.clones.get(value);
    if (existing !== undefined) return existing;
  }

  if (depth >= MAX_CLONE_DEPTH) {
    throw TO_JSON_LIMIT_EXCEEDED;
  }

  if (state === undefined && depth >= MAX_FAST_CLONE_DEPTH) {
    // Restart once from the root with a single shared CloneState so cyclic plain
    // objects/arrays never expand exponentially across untracked branches.
    throw RESTART_WITH_STATE;
  }

  const isArray = Array.isArray(value);
  const proto = isArray ? null : Object.getPrototypeOf(value);
  const isPlain = proto === null || proto === Object.prototype;
  const activeState = state ?? (!isPlain ? createCloneState() : undefined);

  // Before the cycle check: `toJSON(key)` may answer differently for this occurrence's key.
  if (!skipToJson && hasCallableToJson(value)) {
    const materialized = tryInvokeToJson(value, depth, activeState, toJsonCtx, key);
    if (materialized !== NO_TO_JSON_RESULT) return materialized;
  }

  if (activeState === undefined) {
    return isArray
      ? cloneArray(value, depth, undefined, toJsonCtx)
      : clonePlainObjectProperties(value, depth, undefined, toJsonCtx);
  }

  if (activeState.active.has(value)) {
    activeState.reuse = true;
    if (activeState.clones.has(value)) {
      return activeState.clones.get(value);
    }
    if (activeState.ancestorClones?.has(value)) {
      activeState.referencedAncestor = true;
      return activeState.ancestorClones.get(value);
    }
    return undefined;
  }
  activeState.active.add(value);
  try {
    if (isArray) return cloneArray(value, depth, activeState, toJsonCtx);
    if (isPlain) return clonePlainObjectProperties(value, depth, activeState, toJsonCtx);
    return cloneNonPlainObject(value, depth, activeState, toJsonCtx);
  } catch (err) {
    activeState.clones.delete(value);
    throw err;
  } finally {
    activeState.active.delete(value);
  }
}

function cloneSchemaRoot(value: unknown): unknown {
  const toJsonCtx = createToJsonContext();
  try {
    try {
      return cloneSchemaValue(value, 0, undefined, toJsonCtx);
    } catch (err) {
      if (err !== RESTART_WITH_STATE) throw err;
      toJsonCtx.resolving.clear();
      toJsonCtx.nestedDepth = 0;
      toJsonCtx.replaying = true;
      return cloneSchemaValue(value, 0, createCloneState(), toJsonCtx);
    }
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
  const cache = outputSchemas ? snapshot.definitionWithOutput : snapshot.definitionWithoutOutput;
  let def = cache.get(cap);
  if (def === undefined) {
    def = buildMcpToolDefinition(cap, { outputSchema: outputSchemas });
    cache.set(cap, def);
  }
  return cloneToolDefinition(def);
}
