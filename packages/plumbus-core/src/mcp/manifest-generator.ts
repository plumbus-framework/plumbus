import { getCanonicalCapabilityName } from '../execution/canonical-name.js';
import type { CapabilityRegistry } from '../execution/capability-registry.js';
import { zodToMcpInputSchema, zodToMcpOutputSchema } from '../schema/mcp-json-schema.js';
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
  /**
   * JSON Schema of the result, from the capability's `output`. Present only when requested
   * (`outputSchemas: true`), the output is an object and the capability is not a job.
   */
  outputSchema?: Record<string, unknown>;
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
  /** Add each tool's `outputSchema`. Default `false`. */
  outputSchemas?: boolean;
}

/** Options of {@link buildMcpToolDefinition}. */
export interface BuildMcpToolDefinitionOptions {
  /** Add the tool's `outputSchema`. Default `false`. */
  outputSchema?: boolean;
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

export function buildMcpToolDefinition(
  cap: CapabilityContract,
  options: BuildMcpToolDefinitionOptions = {},
): McpToolDefinition {
  const agentTags = cap.mcp?.agentTags;
  const canonicalName = getCanonicalCapabilityName(cap);
  const name = getMcpToolName(cap);
  const title = cap.mcp?.title;
  const inputSchema = zodToMcpInputSchema(cap.input);
  // A job can answer with its task instead of its output, which a published schema would refuse.
  const outputSchema =
    options.outputSchema === true && cap.kind !== 'job'
      ? zodToMcpOutputSchema(cap.output)
      : undefined;
  const tool: McpToolDefinition = {
    name,
    ...(name !== canonicalName && { canonicalName }),
    ...(title !== undefined && { title }),
    description: cap.mcp?.description ?? cap.description ?? canonicalName,
    inputSchema:
      cap.idempotency !== undefined
        ? injectMcpIdempotencyArgument(inputSchema, cap.idempotency.mode)
        : inputSchema,
    ...(outputSchema !== undefined && { outputSchema }),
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
  const { auth, isToolAvailable, outputSchemas } = options;
  const eligible = registry.getAll().filter(isMcpEligible);
  assertUniqueMcpToolNames(eligible);
  const tools = eligible
    .filter((cap) => auth === undefined || evaluateAccess(cap.access, auth).allowed)
    .filter((cap) => isToolAvailable === undefined || isToolAvailable(cap, auth ?? ANONYMOUS_AUTH))
    .map((cap) => buildMcpToolDefinition(cap, { outputSchema: outputSchemas === true }));
  return { tools };
}
