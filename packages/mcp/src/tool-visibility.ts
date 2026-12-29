import {
  type AuthContext,
  type CapabilityContract,
  type CapabilityRegistry,
  evaluateAccess,
} from '@plumbus/core';
import type { McpManifest, McpToolDefinition } from '@plumbus/core/mcp';
import { getCachedToolDefinitions, getMcpRegistrySnapshot } from './registry-cache.js';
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

/** Unfiltered manifest backed by the cached registry snapshot's tool definitions. */
export function getCachedFullManifest(
  registry: CapabilityRegistry,
  outputSchemas: boolean,
): McpManifest {
  const snapshot = getMcpRegistrySnapshot(registry);
  const definitions = getCachedToolDefinitions(snapshot, outputSchemas);
  return { tools: [...definitions] };
}

/** The manifest filtered for one caller (access policy, then `isToolAvailable`). */
export async function buildManifestFor(
  config: Pick<McpServerConfig, 'registry' | 'isToolAvailable' | 'structuredOutput'>,
  auth: AuthContext,
): Promise<McpManifest> {
  const snapshot = getMcpRegistrySnapshot(config.registry);
  const definitions = getCachedToolDefinitions(snapshot, config.structuredOutput === true);
  const eligibleCaps = snapshot.eligibleCaps;

  if (!config.isToolAvailable) {
    const tools: McpToolDefinition[] = [];
    for (let i = 0; i < eligibleCaps.length; i++) {
      const cap = eligibleCaps[i];
      const def = definitions[i];
      if (cap && def && evaluateAccess(cap.access, auth).allowed) {
        tools.push(def);
      }
    }
    return { tools };
  }

  const allowed: Array<{ cap: CapabilityContract; def: McpToolDefinition }> = [];
  for (let i = 0; i < eligibleCaps.length; i++) {
    const cap = eligibleCaps[i];
    const def = definitions[i];
    if (cap && def && evaluateAccess(cap.access, auth).allowed) {
      allowed.push({ cap, def });
    }
  }

  const kept = await Promise.all(
    allowed.map(
      async ({ cap, def }): Promise<McpToolDefinition | undefined> =>
        (await isToolAvailableFor(config, cap, auth)) ? def : undefined,
    ),
  );
  return { tools: kept.filter((tool): tool is McpToolDefinition => tool !== undefined) };
}
