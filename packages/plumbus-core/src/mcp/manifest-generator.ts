import { getCanonicalCapabilityName } from '../execution/canonical-name.js';
import type { CapabilityRegistry } from '../execution/capability-registry.js';
import { zodInputToJsonSchema } from '../schema/zod-input-to-json-schema.js';
import { evaluateAccess } from '../execution/authorization.js';
import type { CapabilityContract } from '../types/capability.js';
import type { AuthContext } from '../types/security.js';
import { isMcpEligible } from './exposure.js';
import { injectMcpIdempotencyArgument } from './idempotency-argument.js';
import { assertUniqueMcpToolNames, getMcpToolName } from './tool-name.js';

/**
 * MCP tool annotations: the derived `destructiveHint` / `readOnlyHint`, with the
 * capability's explicit `mcp.annotations` merged over them (explicit values win).
 */
export interface McpToolAnnotations {
  destructiveHint: boolean;
  readOnlyHint: boolean;
  title?: string;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolDefinition {
  /** Public tool name: `mcp.name` when set, else the canonical `<domain>.<name>`. */
  name: string;
  /**
   * Canonical capability name (`<domain>.<name>`). Present only when it differs from
   * `name` (a public `mcp.name` is set).
   */
  canonicalName?: string;
  /** Human-readable title (`mcp.title`). */
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  agentTags?: readonly string[];
  annotations: McpToolAnnotations;
}

export interface McpManifest {
  tools: McpToolDefinition[];
}

/**
 * Optional per-caller filtering for {@link buildMcpManifest}. Without options the
 * manifest lists every MCP-eligible capability (the `plumbus generate` output).
 */
export interface BuildMcpManifestOptions {
  /**
   * When set, keep only tools whose access policy allows this caller
   * (`evaluateAccess(cap.access, auth).allowed`). Pass an anonymous context
   * (`{ roles: [], scopes: [], provider: 'anonymous' }`) to list what an
   * unauthenticated caller may use.
   */
  auth?: AuthContext;
  /**
   * When set, keep only tools for which this returns `true`. Receives `auth`, or an
   * anonymous context when `auth` is omitted. Use it to hide tools whose backing
   * service is unavailable.
   */
  isToolAvailable?: (cap: CapabilityContract, auth: AuthContext) => boolean;
}

const ANONYMOUS_AUTH: AuthContext = Object.freeze({
  userId: undefined,
  roles: [],
  scopes: [],
  provider: 'anonymous',
}) as AuthContext;

/** Derived annotations with `mcp.annotations` merged over them; undefined values are ignored. */
function buildAnnotations(cap: CapabilityContract): McpToolAnnotations {
  const explicit = Object.fromEntries(
    Object.entries(cap.mcp?.annotations ?? {}).filter(([, value]) => value !== undefined),
  ) as Partial<McpToolAnnotations>;
  return {
    destructiveHint: cap.mcp?.dangerous ?? false,
    readOnlyHint: cap.kind === 'query',
    ...explicit,
  };
}

export function buildMcpToolDefinition(cap: CapabilityContract): McpToolDefinition {
  const agentTags = cap.mcp?.agentTags;
  const canonicalName = getCanonicalCapabilityName(cap);
  const name = getMcpToolName(cap);
  const title = cap.mcp?.title;
  const tool: McpToolDefinition = {
    name,
    ...(name !== canonicalName && { canonicalName }),
    ...(title !== undefined && { title }),
    description: cap.mcp?.description ?? cap.description ?? canonicalName,
    inputSchema:
      cap.idempotency !== undefined
        ? injectMcpIdempotencyArgument(zodInputToJsonSchema(cap.input), cap.idempotency.mode)
        : zodInputToJsonSchema(cap.input),
    annotations: buildAnnotations(cap),
  };
  if (agentTags !== undefined && agentTags.length > 0) {
    return { ...tool, agentTags };
  }
  return tool;
}

/**
 * Build the MCP tool manifest from a registry. With no `options` the output lists
 * every MCP-eligible capability, unchanged from earlier releases. With `options`,
 * tools the caller may not use are left out. Throws `McpToolNameConflictError` when
 * two tools answer to the same public or canonical name.
 */
export function buildMcpManifest(
  registry: CapabilityRegistry,
  options: BuildMcpManifestOptions = {},
): McpManifest {
  const { auth, isToolAvailable } = options;
  const eligible = registry.getAll().filter(isMcpEligible);
  assertUniqueMcpToolNames(eligible);
  const tools = eligible
    .filter((cap) => auth === undefined || evaluateAccess(cap.access, auth).allowed)
    .filter((cap) => isToolAvailable === undefined || isToolAvailable(cap, auth ?? ANONYMOUS_AUTH))
    .map((cap) => buildMcpToolDefinition(cap));
  return { tools };
}
