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
const MAX_TO_JSON_DEPTH = 16;
const NO_TO_JSON_RESULT = Symbol('noToJsonResult');

function isSharedArrayBuffer(value: unknown): value is SharedArrayBuffer {
  return typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer;
}

function isElementIndex(key: string, length: number): boolean {
  if (key.length === 0) return false;
  const n = Number(key);
  return Number.isInteger(n) && n >= 0 && n < length && String(n) === key;
}

function tryInvokeToJson(
  value: object,
  depth: number,
  activeSeen: WeakMap<object, unknown> | undefined,
  resolvingToJson: Set<object> | undefined,
  key: string,
): unknown {
  if (resolvingToJson !== undefined) {
    if (resolvingToJson.has(value) || resolvingToJson.size >= MAX_TO_JSON_DEPTH) {
      return NO_TO_JSON_RESULT;
    }
  }
  const activeResolving = resolvingToJson ?? new Set<object>();
  activeResolving.add(value);
  try {
    const resolved = (value as { toJSON: (key: string) => unknown }).toJSON(key);
    if (resolved === value) return NO_TO_JSON_RESULT;
    if (typeof resolved === 'function' || typeof resolved === 'symbol') {
      return undefined;
    }
    return cloneSchemaValue(resolved, depth + 1, activeSeen, activeResolving, true, key);
  } catch {
    return NO_TO_JSON_RESULT;
  } finally {
    activeResolving.delete(value);
  }
}

function copyOwnEnumerableProperties(
  source: object,
  target: object,
  depth: number,
  activeSeen: WeakMap<object, unknown> | undefined,
  resolvingToJson: Set<object> | undefined,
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
        ? cloneSchemaValue(prop, depth + 1, activeSeen, resolvingToJson, false, key)
        : prop;
    if (cloned === undefined && prop !== undefined) continue;
    if (key === '__proto__' || Object.hasOwn(target, key)) {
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
      targetRecord[key] = cloned;
    }
  }
}

function clonePlainObjectProperties(
  value: object,
  depth: number,
  activeSeen: WeakMap<object, unknown> | undefined,
  resolvingToJson: Set<object> | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (activeSeen !== undefined) activeSeen.set(value, out);
  copyOwnEnumerableProperties(value, out, depth, activeSeen, resolvingToJson);
  return out;
}

function cloneBufferObject(
  value: ArrayBuffer | SharedArrayBuffer,
  depth: number,
  activeSeen: WeakMap<object, unknown>,
  resolvingToJson: Set<object> | undefined,
): ArrayBuffer {
  let copy: ArrayBuffer;
  try {
    copy = new ArrayBuffer(value.byteLength);
    new Uint8Array(copy).set(new Uint8Array(value));
  } catch {
    copy = new ArrayBuffer(0);
  }
  activeSeen.set(value, copy);
  copyOwnEnumerableProperties(value, copy, depth, activeSeen, resolvingToJson);
  return copy;
}

function createViewOverCopy(value: ArrayBufferView, copy: ArrayBuffer): ArrayBufferView {
  if (value instanceof DataView) return new DataView(copy);
  if (Buffer.isBuffer(value)) return Buffer.from(copy);
  if (value instanceof Int8Array) return new Int8Array(copy);
  if (value instanceof Uint8Array) return new Uint8Array(copy);
  if (value instanceof Uint8ClampedArray) return new Uint8ClampedArray(copy);
  if (value instanceof Int16Array) return new Int16Array(copy);
  if (value instanceof Uint16Array) return new Uint16Array(copy);
  if (value instanceof Int32Array) return new Int32Array(copy);
  if (value instanceof Uint32Array) return new Uint32Array(copy);
  if (value instanceof Float32Array) return new Float32Array(copy);
  if (value instanceof Float64Array) return new Float64Array(copy);
  if (value instanceof BigInt64Array) return new BigInt64Array(copy);
  if (value instanceof BigUint64Array) return new BigUint64Array(copy);
  const Ctor = value.constructor as (new (buffer: ArrayBuffer) => ArrayBufferView) | undefined;
  if (typeof Ctor === 'function') {
    try {
      return new Ctor(copy);
    } catch {
      // Fall through to Uint8Array
    }
  }
  return new Uint8Array(copy);
}

function cloneBufferView(
  value: ArrayBufferView,
  depth: number,
  activeSeen: WeakMap<object, unknown>,
  resolvingToJson: Set<object> | undefined,
): ArrayBufferView {
  let copy: ArrayBuffer;
  try {
    copy = new ArrayBuffer(value.byteLength);
    new Uint8Array(copy).set(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  } catch {
    copy = new ArrayBuffer(0);
  }
  const cloned = createViewOverCopy(value, copy);
  activeSeen.set(value, cloned);
  const skipIndexLength =
    value instanceof DataView ? undefined : (value as { length?: number }).length;
  copyOwnEnumerableProperties(value, cloned, depth, activeSeen, resolvingToJson, skipIndexLength);
  return cloned;
}

function cloneError(
  value: Error,
  depth: number,
  activeSeen: WeakMap<object, unknown>,
  resolvingToJson: Set<object> | undefined,
): Error {
  let cloned: Error;
  try {
    cloned = structuredClone(value);
  } catch {
    cloned = new Error(value.message);
    cloned.name = value.name;
    if (value.stack !== undefined) cloned.stack = value.stack;
  }
  activeSeen.set(value, cloned);
  if (Object.hasOwn(value, 'cause')) {
    const desc = Object.getOwnPropertyDescriptor(value, 'cause');
    if (desc !== undefined && !desc.enumerable) {
      const rawCause = (value as { cause?: unknown }).cause;
      const clonedCause =
        typeof rawCause === 'function' || typeof rawCause === 'symbol'
          ? undefined
          : cloneSchemaValue(rawCause, depth + 1, activeSeen, resolvingToJson, false, 'cause');
      Object.defineProperty(cloned, 'cause', {
        value: clonedCause,
        writable: true,
        enumerable: false,
        configurable: true,
      });
    }
  }
  copyOwnEnumerableProperties(value, cloned, depth, activeSeen, resolvingToJson);
  return cloned;
}

/**
 * Fast-path pure-JS JSON-safe deep cloner for JSON Schema trees inside
 * {@link McpToolDefinition}, with targeted handlers for exceptional non-plain objects.
 *
 * Plain objects and arrays are cloned directly in pure JS with zero `WeakMap`/`Set`
 * allocation below `MAX_FAST_CLONE_DEPTH`. Callable `toJSON(key)` hooks on both plain
 * objects and class instances are materialized with the exact property/index key matching
 * `JSON.stringify` and deep-cloned (guarding against self-returning, cyclic, or throwing
 * `toJSON()` calls). Non-JSON function/symbol properties are omitted instead of throwing
 * `DataCloneError`. Non-plain objects immediately track cycles via `WeakMap`; built-in
 * exotic objects (`Date`, `RegExp`, `Map`, `Set`, `ArrayBuffer`/`SharedArrayBuffer`,
 * typed arrays/`DataView`, `Error`, boxed primitives) are isolated into fresh backing
 * memory while preserving own enumerable properties, and arbitrary class instances have
 * their own enumerable properties recursively cloned so no object reference is ever
 * shared across callers.
 */
function cloneSchemaValue(
  value: unknown,
  depth = 0,
  seen?: WeakMap<object, unknown>,
  resolvingToJson?: Set<object>,
  skipToJson = false,
  key = '',
): unknown {
  if (value === null || typeof value !== 'object') return value;

  if (seen !== undefined) {
    const existing = seen.get(value);
    if (existing !== undefined) return existing;
  }
  const activeSeen =
    seen ?? (depth >= MAX_FAST_CLONE_DEPTH ? new WeakMap<object, unknown>() : undefined);

  if (Array.isArray(value)) {
    if (!skipToJson && typeof (value as { toJSON?: unknown }).toJSON === 'function') {
      const materialized = tryInvokeToJson(value, depth, activeSeen, resolvingToJson, key);
      if (materialized !== NO_TO_JSON_RESULT) return materialized;
    }
    const len = value.length;
    const out = new Array<unknown>(len);
    if (activeSeen !== undefined) activeSeen.set(value, out);
    for (let i = 0; i < len; i++) {
      const el = value[i];
      if (el !== null && typeof el === 'object') {
        const cloned = cloneSchemaValue(
          el,
          depth + 1,
          activeSeen,
          resolvingToJson,
          false,
          String(i),
        );
        out[i] = cloned === undefined ? null : cloned;
      } else if (typeof el === 'function' || typeof el === 'symbol') {
        out[i] = null;
      } else {
        out[i] = el;
      }
    }
    return out;
  }

  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    const nonPlainSeen = activeSeen ?? new WeakMap<object, unknown>();

    if (
      !skipToJson &&
      !(value instanceof Date && value.toJSON === Date.prototype.toJSON) &&
      typeof (value as { toJSON?: unknown }).toJSON === 'function'
    ) {
      const materialized = tryInvokeToJson(value, depth, nonPlainSeen, resolvingToJson, key);
      if (materialized !== NO_TO_JSON_RESULT) return materialized;
    }
    if (value instanceof Date) {
      const cloned = new Date(value.getTime());
      nonPlainSeen.set(value, cloned);
      copyOwnEnumerableProperties(value, cloned, depth, nonPlainSeen, resolvingToJson);
      return cloned;
    }
    if (value instanceof RegExp) {
      const cloned = new RegExp(value.source, value.flags);
      cloned.lastIndex = value.lastIndex;
      nonPlainSeen.set(value, cloned);
      copyOwnEnumerableProperties(value, cloned, depth, nonPlainSeen, resolvingToJson);
      return cloned;
    }
    if (value instanceof Map) {
      const cloned = new Map<unknown, unknown>();
      nonPlainSeen.set(value, cloned);
      for (const [k, v] of value.entries()) {
        cloned.set(
          cloneSchemaValue(k, depth + 1, nonPlainSeen, resolvingToJson),
          cloneSchemaValue(v, depth + 1, nonPlainSeen, resolvingToJson),
        );
      }
      copyOwnEnumerableProperties(value, cloned, depth, nonPlainSeen, resolvingToJson);
      return cloned;
    }
    if (value instanceof Set) {
      const cloned = new Set<unknown>();
      nonPlainSeen.set(value, cloned);
      for (const item of value.values()) {
        cloned.add(cloneSchemaValue(item, depth + 1, nonPlainSeen, resolvingToJson));
      }
      copyOwnEnumerableProperties(value, cloned, depth, nonPlainSeen, resolvingToJson);
      return cloned;
    }
    if (value instanceof ArrayBuffer || isSharedArrayBuffer(value)) {
      return cloneBufferObject(value, depth, nonPlainSeen, resolvingToJson);
    }
    if (ArrayBuffer.isView(value)) {
      return cloneBufferView(value, depth, nonPlainSeen, resolvingToJson);
    }
    if (value instanceof Error) {
      return cloneError(value, depth, nonPlainSeen, resolvingToJson);
    }
    if (value instanceof String) {
      const cloned = Object(value.valueOf()) as object;
      nonPlainSeen.set(value, cloned);
      copyOwnEnumerableProperties(
        value,
        cloned,
        depth,
        nonPlainSeen,
        resolvingToJson,
        value.length,
      );
      return cloned;
    }
    if (value instanceof Number || value instanceof Boolean) {
      const cloned = Object(value.valueOf()) as object;
      nonPlainSeen.set(value, cloned);
      copyOwnEnumerableProperties(value, cloned, depth, nonPlainSeen, resolvingToJson);
      return cloned;
    }
    return clonePlainObjectProperties(value, depth, nonPlainSeen, resolvingToJson);
  }

  if (!skipToJson) {
    const toJson = (value as { toJSON?: unknown }).toJSON;
    if (toJson !== undefined && typeof toJson === 'function') {
      const materialized = tryInvokeToJson(value, depth, activeSeen, resolvingToJson, key);
      if (materialized !== NO_TO_JSON_RESULT) return materialized;
    }
  }

  return clonePlainObjectProperties(value, depth, activeSeen, resolvingToJson);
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
    inputSchema: cloneSchemaValue(def.inputSchema) as Record<string, unknown>,
    annotations: { ...def.annotations },
  };
  if (def.outputSchema !== undefined) {
    cloned.outputSchema = cloneSchemaValue(def.outputSchema) as Record<string, unknown>;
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
