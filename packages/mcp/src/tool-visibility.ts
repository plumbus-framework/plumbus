import type { AuthContext, CapabilityContract } from '@plumbus/core';
import { buildMcpManifest, type McpManifest, type McpToolDefinition } from '@plumbus/core/mcp';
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

/** The manifest filtered for one caller (access policy, then `isToolAvailable`). */
export async function buildManifestFor(
  config: Pick<McpServerConfig, 'registry' | 'isToolAvailable' | 'structuredOutput'>,
  auth: AuthContext,
): Promise<McpManifest> {
  const { tools } = buildMcpManifest(config.registry, {
    auth,
    outputSchemas: config.structuredOutput !== false,
  });
  const kept = await Promise.all(
    tools.map(async (tool): Promise<McpToolDefinition | undefined> => {
      const cap = config.registry.get(tool.canonicalName ?? tool.name);
      if (!cap) return undefined;
      return (await isToolAvailableFor(config, cap, auth)) ? tool : undefined;
    }),
  );
  return { tools: kept.filter((tool): tool is McpToolDefinition => tool !== undefined) };
}
