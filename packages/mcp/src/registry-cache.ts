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
 * Custom/subclassed registries and registries containing unfrozen contracts are read live:
 * core's own alias index only notices a changed registry size.
 */
export function resolveMcpToolCapabilityCached(
  registry: CapabilityRegistry,
  toolName: string,
): CapabilityContract | undefined {
  const snapshot = getMcpRegistrySnapshot(registry);
  if (snapshot !== undefined) {
    return snapshot.toolByName.get(toolName);
  }
  const direct = registry.get(toolName);
  if (direct !== undefined && isMcpEligible(direct)) return direct;
  return registry.getAll().find((cap) => isMcpEligible(cap) && cap.mcp?.name === toolName);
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

/** Zod parts whose published value application code computes (a tenant in a `.default()`). */
const COMPUTED_SCHEMA_TYPES = new Set(['default', 'prefault', 'catch', 'lazy']);

/** Whether anything below `schema` is computed, so its JSON Schema may differ per call. */
function isComputedSchema(schema: unknown, seen: Set<unknown> = new Set()): boolean {
  if (Array.isArray(schema)) return schema.some((item) => isComputedSchema(item, seen));
  const def = (schema as { _zod?: { def?: Record<string, unknown> } } | null | undefined)?._zod
    ?.def;
  if (!def || seen.has(schema)) return false;
  seen.add(schema);
  if (COMPUTED_SCHEMA_TYPES.has(String(def.type))) return true;
  const shape = def.type === 'object' ? Object.values(def.shape as Record<string, unknown>) : [];
  return isComputedSchema(shape, seen) || isComputedSchema(Object.values(def), seen);
}

function deepFreeze(value: unknown): void {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
}

/**
 * The definition of one tool as one frozen object for every caller, for `tools/list`, whose
 * result is only serialized. It holds nothing about a caller: a tool whose schema contains a
 * value the application computes (a tenant in a `.default()`) is built for each request.
 * Everyone who may change the definition calls core's `buildMcpToolDefinition`, which returns
 * a copy.
 *
 * Callers must filter by access policy and `isToolAvailable` before invoking this so
 * inaccessible tools never undergo schema conversion.
 */
export function getSharedToolDefinition(
  snapshot: McpRegistrySnapshot,
  cap: CapabilityContract,
  outputSchemas: boolean,
): McpToolDefinition {
  const cache = outputSchemas ? snapshot.definitionWithOutput : snapshot.definitionWithoutOutput;
  const cached = cache.get(cap);
  if (cached !== undefined) return cached;
  const def = buildMcpToolDefinition(cap, { outputSchema: outputSchemas });
  if (!isComputedSchema([cap.input, cap.output])) {
    deepFreeze(def);
    cache.set(cap, def);
  }
  return def;
}
