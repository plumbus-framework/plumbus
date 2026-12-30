import {
  type AuthContext,
  type CapabilityContract,
  type CapabilityRegistry,
  evaluateAccess,
  getCanonicalCapabilityName,
} from '@plumbus/core';
import {
  assertUniqueMcpToolNames,
  buildMcpManifest,
  buildMcpToolDefinition,
  isMcpEligible,
  type McpManifest,
} from '@plumbus/core/mcp';
import {
  cloneToolDefinition,
  ensureUniqueMcpToolNames,
  getCachedToolDefinition,
  getMcpRegistrySnapshot,
  getSharedToolDefinition,
} from './registry-cache.js';
import type { McpServerConfig } from './types.js';

/** Identity used for callers that sent no valid credentials. */
export function anonymousAuthContext(): AuthContext {
  return { userId: undefined, roles: [], scopes: [], provider: 'anonymous' };
}

/** Runs `config.isToolAvailable`; a missing hook means available, a throwing hook means unavailable. */
export async function isToolAvailableFor(
  config: Pick<McpServerConfig, 'isToolAvailable'>,
  cap: CapabilityContract,
  auth: AuthContext,
): Promise<boolean> {
  if (!config.isToolAvailable) return true;
  try {
    return (await config.isToolAvailable(cap, auth)) === true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[plumbus:mcp] isToolAvailable threw; hiding the tool: ${msg}`);
    return false;
  }
}

/**
 * Unfiltered manifest backed by the cached registry snapshot's lazy tool definitions
 * (for standard immutable registries) or live `buildMcpManifest` (for custom/mutable ones).
 * Always returns deep-cloned tool definitions so callers cannot mutate shared cache state.
 */
export function getCachedFullManifest(
  registry: CapabilityRegistry,
  outputSchemas: boolean,
): McpManifest {
  const snapshot = getMcpRegistrySnapshot(registry);
  if (snapshot !== undefined) {
    ensureUniqueMcpToolNames(snapshot);
    return {
      tools: snapshot.eligibleCaps.map((cap) =>
        getCachedToolDefinition(snapshot, cap, outputSchemas),
      ),
    };
  }
  const manifest = buildMcpManifest(registry, { outputSchemas });
  return { tools: manifest.tools.map((tool) => cloneToolDefinition(tool)) };
}

/**
 * The manifest filtered for one caller (access policy, then `isToolAvailable`).
 *
 * Tool definitions (and their JSON Schemas) are built lazily only after access and
 * availability checks pass, so inaccessible tools never trigger schema conversion errors
 * and every caller receives deep-cloned definitions isolated from other requests, unless it
 * asks for the shared frozen ones (`shared`) because it only serializes them.
 */
export async function buildManifestFor(
  config: Pick<McpServerConfig, 'registry' | 'isToolAvailable' | 'structuredOutput'>,
  auth: AuthContext,
  options: { shared?: boolean } = {},
): Promise<McpManifest> {
  const definitionOf = options.shared ? getSharedToolDefinition : getCachedToolDefinition;
  const outputSchemas = config.structuredOutput === true;
  const snapshot = getMcpRegistrySnapshot(config.registry);

  if (snapshot !== undefined) {
    ensureUniqueMcpToolNames(snapshot);
    const allowed: CapabilityContract[] = [];
    for (const cap of snapshot.eligibleCaps) {
      if (evaluateAccess(cap.access, auth).allowed) {
        allowed.push(cap);
      }
    }

    const visible = config.isToolAvailable
      ? (
          await Promise.all(
            allowed.map(async (cap) =>
              (await isToolAvailableFor(config, cap, auth)) ? cap : undefined,
            ),
          )
        ).filter((cap): cap is CapabilityContract => cap !== undefined)
      : allowed;

    return {
      tools: visible.map((cap) => definitionOf(snapshot, cap, outputSchemas)),
    };
  }

  // Fallback for custom/subclassed registries or registries with unfrozen contracts:
  // read live from `getAll()` and recheck `registry.get(canonical)` before availability
  // and schema conversion, without caching mutable arrays or definitions by reference.
  const eligibleCaps = config.registry.getAll().filter(isMcpEligible);
  assertUniqueMcpToolNames(eligibleCaps);
  const allowed: CapabilityContract[] = [];
  for (const cap of eligibleCaps) {
    if (!evaluateAccess(cap.access, auth).allowed) continue;
    const resolved = config.registry.get(getCanonicalCapabilityName(cap));
    if (!resolved || !isMcpEligible(resolved)) continue;
    if (resolved !== cap && !evaluateAccess(resolved.access, auth).allowed) continue;
    allowed.push(resolved);
  }

  const visible = config.isToolAvailable
    ? (
        await Promise.all(
          allowed.map(async (cap) =>
            (await isToolAvailableFor(config, cap, auth)) ? cap : undefined,
          ),
        )
      ).filter((cap): cap is CapabilityContract => cap !== undefined)
    : allowed;

  return {
    tools: visible.map((cap) =>
      cloneToolDefinition(buildMcpToolDefinition(cap, { outputSchema: outputSchemas })),
    ),
  };
}
