import { McpToolNameConflictError } from '../errors/index.js';
import { getCanonicalCapabilityName } from '../execution/canonical-name.js';
import type { CapabilityRegistry } from '../execution/capability-registry.js';
import type { CapabilityContract } from '../types/capability.js';
import { isMcpEligible } from './exposure.js';

/**
 * MCP tool-name format (MCP 2025-11-25 "Tool names"): 1–128 characters of ASCII
 * letters, digits, `_`, `-` and `.`. A structured identifier, so a pattern is the check.
 */
export const MCP_TOOL_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;

/** True when `name` satisfies the MCP tool-name format. */
export function isValidMcpToolName(name: string): boolean {
  return MCP_TOOL_NAME_PATTERN.test(name);
}

/**
 * The name MCP clients see for a capability: `mcp.name` when set, else the canonical
 * `<domain>.<name>`. Execution, audit, hooks, tasks and idempotency keys always use the
 * canonical name ({@link getCanonicalCapabilityName}).
 */
export function getMcpToolName(cap: CapabilityContract): string {
  return cap.mcp?.name ?? getCanonicalCapabilityName(cap);
}

/**
 * Check that no two MCP-eligible capabilities answer to the same tool name. Every
 * tool claims its canonical name and, when set, its public `mcp.name`; a name claimed
 * by two different capabilities throws {@link McpToolNameConflictError}.
 */
export function assertUniqueMcpToolNames(caps: readonly CapabilityContract[]): void {
  const owners = new Map<string, string>();
  for (const cap of caps.filter(isMcpEligible)) {
    const canonical = getCanonicalCapabilityName(cap);
    for (const name of new Set([canonical, getMcpToolName(cap)])) {
      const owner = owners.get(name);
      if (owner !== undefined && owner !== canonical) {
        throw new McpToolNameConflictError(name, [owner, canonical]);
      }
      owners.set(name, canonical);
    }
  }
}

interface CachedMcpAliasIndex {
  size: number;
  byAlias: Map<string, CapabilityContract>;
}

const mcpAliasIndexCache = new WeakMap<CapabilityRegistry, CachedMcpAliasIndex>();

function getMcpAliasIndex(
  registry: CapabilityRegistry,
  size: number,
): ReadonlyMap<string, CapabilityContract> {
  const cached = mcpAliasIndexCache.get(registry);
  if (cached && cached.size === size) return cached.byAlias;
  const byAlias = new Map<string, CapabilityContract>();
  for (const cap of registry.getAll()) {
    const alias = cap.mcp?.name;
    if (alias !== undefined && isMcpEligible(cap) && !byAlias.has(alias)) {
      byAlias.set(alias, cap);
    }
  }
  mcpAliasIndexCache.set(registry, { size, byAlias });
  return byAlias;
}

/**
 * Resolve a `tools/call` name to its MCP-eligible capability: the public `mcp.name`, or
 * the canonical name (always accepted, for compatibility). Returns `undefined` for
 * unknown names and for capabilities that are not MCP-eligible.
 */
export function resolveMcpToolCapability(
  registry: CapabilityRegistry,
  toolName: string,
): CapabilityContract | undefined {
  const direct = registry.get(toolName);
  if (direct !== undefined && isMcpEligible(direct)) return direct;
  const size =
    typeof (registry as { size?: unknown }).size === 'number'
      ? (registry as { size: number }).size
      : undefined;
  if (size !== undefined) {
    return getMcpAliasIndex(registry, size).get(toolName);
  }
  return registry.getAll().find((cap) => isMcpEligible(cap) && cap.mcp?.name === toolName);
}
