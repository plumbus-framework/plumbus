import {
  assertTransactionalIdempotency,
  type CapabilityContract,
  CapabilityRegistry,
  getCanonicalCapabilityName,
  IdempotencyConfigError,
  type IdempotencyStore,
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

/**
 * Cached validation and lookup index for one snapshot of a {@link CapabilityRegistry}.
 *
 * Automatically invalidated whenever capabilities are added to the registry (or changed in
 * a custom/mocked registry implementation). Keeps stateless HTTP requests, renamed tool
 * lookups, and `tools/list` schema generation O(1) instead of rescanning and recompiling
 * Zod schemas on every request.
 */
export interface McpRegistrySnapshot {
  readonly size: number;
  readonly rawMap: ReadonlyMap<string, CapabilityContract> | undefined;
  readonly allCaps: readonly CapabilityContract[];
  readonly eligibleCaps: readonly CapabilityContract[];
  readonly idempotentTools: readonly CapabilityContract[];
  readonly toolByName: ReadonlyMap<string, CapabilityContract>;
  uniqueNamesValidated: boolean;
  idempotentFieldsValidated: boolean;
  readonly validatedStores: WeakSet<IdempotencyStore>;
  validatedUndefinedStore: boolean;
  definitionsWithoutOutput?: readonly McpToolDefinition[];
  definitionsWithOutput?: readonly McpToolDefinition[];
}

const snapshots = new WeakMap<CapabilityRegistry, McpRegistrySnapshot>();

/**
 * Returns the internal `capabilities` Map of an unmodified {@link CapabilityRegistry}
 * instance so snapshot freshness can be checked in O(1) via `map.size`.
 *
 * `CapabilityRegistry.register` only inserts new unique canonical keys and never deletes or
 * overwrites, so `map.size` strictly increases on every mutation. Subclassed, mocked, or
 * spied registries return `undefined` and fall back to comparing `registry.getAll()`.
 */
function getStandardRegistryMap(
  registry: CapabilityRegistry,
): ReadonlyMap<string, CapabilityContract> | undefined {
  if (
    Object.getPrototypeOf(registry) !== CapabilityRegistry.prototype ||
    Object.hasOwn(registry, 'getAll') ||
    Object.hasOwn(registry, 'get')
  ) {
    return undefined;
  }
  const candidate = (registry as unknown as { capabilities?: unknown }).capabilities;
  return candidate instanceof Map
    ? (candidate as ReadonlyMap<string, CapabilityContract>)
    : undefined;
}

function buildSnapshot(
  registry: CapabilityRegistry,
  rawMap: ReadonlyMap<string, CapabilityContract> | undefined,
  allCaps: readonly CapabilityContract[],
): McpRegistrySnapshot {
  const eligibleCaps: CapabilityContract[] = [];
  const idempotentTools: CapabilityContract[] = [];
  const toolByName = new Map<string, CapabilityContract>();

  for (const cap of allCaps) {
    if (!isMcpEligible(cap)) continue;
    eligibleCaps.push(cap);
    if (hasMcpIdempotencyArgument(cap)) {
      idempotentTools.push(cap);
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
    size: rawMap ? rawMap.size : allCaps.length,
    rawMap,
    allCaps,
    eligibleCaps,
    idempotentTools,
    toolByName,
    uniqueNamesValidated: false,
    idempotentFieldsValidated: false,
    validatedStores: new WeakSet<IdempotencyStore>(),
    validatedUndefinedStore: false,
  };
  snapshots.set(registry, snapshot);
  return snapshot;
}

/** Return the current cached snapshot for `registry`, rebuilding automatically if mutated. */
export function getMcpRegistrySnapshot(registry: CapabilityRegistry): McpRegistrySnapshot {
  const cached = snapshots.get(registry);
  const rawMap = getStandardRegistryMap(registry);
  if (rawMap !== undefined) {
    if (cached !== undefined && cached.rawMap === rawMap && cached.size === rawMap.size) {
      return cached;
    }
    return buildSnapshot(registry, rawMap, Array.from(rawMap.values()));
  }

  const allCaps = registry.getAll();
  if (
    cached !== undefined &&
    cached.rawMap === undefined &&
    cached.allCaps.length === allCaps.length &&
    allCaps.every((cap, index) => cap === cached.allCaps[index])
  ) {
    return cached;
  }
  return buildSnapshot(registry, undefined, allCaps);
}

/**
 * O(1) equivalent of `resolveMcpToolCapability(registry, toolName)` backed by the registry
 * snapshot's `toolByName` index (handles both canonical and renamed `mcp.name` tools).
 */
export function resolveMcpToolCapabilityCached(
  registry: CapabilityRegistry,
  toolName: string,
): CapabilityContract | undefined {
  return getMcpRegistrySnapshot(registry).toolByName.get(toolName);
}

/** Validate unique MCP tool names once per registry snapshot. */
export function ensureUniqueMcpToolNames(snapshot: McpRegistrySnapshot): void {
  if (snapshot.uniqueNamesValidated) return;
  assertUniqueMcpToolNames(snapshot.eligibleCaps);
  snapshot.uniqueNamesValidated = true;
}

/**
 * Validate idempotent tool input-field collisions (once per snapshot) and transactional store
 * compatibility (once per `(snapshot, store)` pair).
 */
export function ensureIdempotentToolsValid(
  snapshot: McpRegistrySnapshot,
  store: IdempotencyStore | undefined,
): void {
  if (!snapshot.idempotentFieldsValidated) {
    for (const cap of snapshot.idempotentTools) {
      if (declaresMcpIdempotencyKeyField(cap)) {
        throw new IdempotencyConfigError(
          `MCP tool "${getCanonicalCapabilityName(cap)}" declares an input field "${MCP_IDEMPOTENCY_KEY_ARGUMENT}", which is reserved for the idempotency key argument injected into tools with an idempotency policy. Rename the field.`,
          { capability: getCanonicalCapabilityName(cap), field: MCP_IDEMPOTENCY_KEY_ARGUMENT },
        );
      }
    }
    snapshot.idempotentFieldsValidated = true;
  }

  const storeValidated =
    store === undefined ? snapshot.validatedUndefinedStore : snapshot.validatedStores.has(store);
  if (!storeValidated) {
    assertTransactionalIdempotency(snapshot.idempotentTools, store);
    if (store === undefined) snapshot.validatedUndefinedStore = true;
    else snapshot.validatedStores.add(store);
  }
}

/**
 * Return cached {@link McpToolDefinition} entries aligned 1-to-1 with `snapshot.eligibleCaps`,
 * building each mode (`outputSchemas` false/true) at most once per registry snapshot.
 */
export function getCachedToolDefinitions(
  snapshot: McpRegistrySnapshot,
  outputSchemas: boolean,
): readonly McpToolDefinition[] {
  ensureUniqueMcpToolNames(snapshot);
  if (outputSchemas) {
    if (!snapshot.definitionsWithOutput) {
      snapshot.definitionsWithOutput = snapshot.eligibleCaps.map((cap) =>
        buildMcpToolDefinition(cap, { outputSchema: true }),
      );
    }
    return snapshot.definitionsWithOutput;
  }
  if (!snapshot.definitionsWithoutOutput) {
    snapshot.definitionsWithoutOutput = snapshot.eligibleCaps.map((cap) =>
      buildMcpToolDefinition(cap, { outputSchema: false }),
    );
  }
  return snapshot.definitionsWithoutOutput;
}
