import { isAccessAllowedWithRoles } from '../execution/authorization.js';
import { getCanonicalCapabilityName } from '../execution/canonical-name.js';
import {
  CAPABILITY_REGISTRY_REVISION,
  CAPABILITY_REGISTRY_SIZE,
  CAPABILITY_REGISTRY_VALUES,
  CapabilityRegistry,
} from '../execution/capability-registry.js';
import { zodToMcpInputSchema, zodToMcpOutputSchema } from '../schema/mcp-json-schema.js';
import type { CapabilityContract } from '../types/capability.js';
import { deepFreeze } from '../types/deep-freeze.js';
import { AuthRole } from '../types/enums.js';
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

const toolDefCacheNoOutput = new WeakMap<CapabilityContract, McpToolDefinition>();
const toolDefCacheWithOutput = new WeakMap<CapabilityContract, McpToolDefinition>();

interface RegistryMcpCacheEntry {
  readonly revision: number;
  readonly size: number;
  readonly eligible: readonly CapabilityContract[];
  toolsNoOutput?: readonly McpToolDefinition[];
  toolsWithOutput?: readonly McpToolDefinition[];
}

const registryMcpCache = new WeakMap<CapabilityRegistry, RegistryMcpCacheEntry>();

function isFrozenIfDefined(value: unknown): boolean {
  return (
    value === undefined || value === null || typeof value !== 'object' || Object.isFrozen(value)
  );
}

/**
 * True when all metadata read by MCP manifest generation and access checks is frozen
 * (always true for `defineCapability()` outputs, which are deeply frozen).
 */
function isImmutableMcpCapability(cap: CapabilityContract): boolean {
  return (
    Object.isFrozen(cap) &&
    isFrozenIfDefined(cap.exposeAs) &&
    isFrozenIfDefined(cap.mcp) &&
    isFrozenIfDefined(cap.mcp?.annotations) &&
    isFrozenIfDefined(cap.mcp?.agentTags) &&
    isFrozenIfDefined(cap.idempotency) &&
    isFrozenIfDefined(cap.access) &&
    isFrozenIfDefined(cap.access?.roles) &&
    isFrozenIfDefined(cap.access?.scopes) &&
    isFrozenIfDefined(cap.access?.serviceAccounts)
  );
}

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

function buildMcpToolDefinitionUncached(
  cap: CapabilityContract,
  withOutputSchema: boolean,
): McpToolDefinition {
  const agentTags = cap.mcp?.agentTags;
  const canonicalName = getCanonicalCapabilityName(cap);
  const name = getMcpToolName(cap);
  const title = cap.mcp?.title;
  const inputSchema = zodToMcpInputSchema(cap.input);
  // A job can answer with its task instead of its output, which a published schema would refuse.
  const outputSchema =
    withOutputSchema && cap.kind !== 'job' ? zodToMcpOutputSchema(cap.output) : undefined;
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

export function buildMcpToolDefinition(
  cap: CapabilityContract,
  options: BuildMcpToolDefinitionOptions = {},
): McpToolDefinition {
  const withOutputSchema = options.outputSchema === true;
  if (isImmutableMcpCapability(cap)) {
    const cache = withOutputSchema ? toolDefCacheWithOutput : toolDefCacheNoOutput;
    const cached = cache.get(cap);
    if (cached) return cached;
    const tool = deepFreeze(buildMcpToolDefinitionUncached(cap, withOutputSchema));
    cache.set(cap, tool);
    return tool;
  }
  return buildMcpToolDefinitionUncached(cap, withOutputSchema);
}

function isStandardCapabilityRegistry(registry: CapabilityRegistry): boolean {
  return (
    registry instanceof CapabilityRegistry &&
    registry.getAll === CapabilityRegistry.prototype.getAll &&
    registry.register === CapabilityRegistry.prototype.register
  );
}

function resolveValidatedEligible(registry: CapabilityRegistry): {
  eligible: readonly CapabilityContract[];
  entry?: RegistryMcpCacheEntry;
} {
  if (isStandardCapabilityRegistry(registry)) {
    const revision = registry[CAPABILITY_REGISTRY_REVISION]();
    const size = registry[CAPABILITY_REGISTRY_SIZE]();
    const cached = registryMcpCache.get(registry);
    if (cached && cached.revision === revision && cached.size === size) {
      return { eligible: cached.eligible, entry: cached };
    }

    const eligible: CapabilityContract[] = [];
    let allImmutable = true;
    for (const cap of registry[CAPABILITY_REGISTRY_VALUES]()) {
      if (allImmutable && !isImmutableMcpCapability(cap)) {
        allImmutable = false;
      }
      if (isMcpEligible(cap)) {
        eligible.push(cap);
      }
    }
    assertUniqueMcpToolNames(eligible);

    if (allImmutable) {
      const entry: RegistryMcpCacheEntry = {
        revision,
        size,
        eligible,
      };
      registryMcpCache.set(registry, entry);
      return { eligible, entry };
    }

    registryMcpCache.delete(registry);
    return { eligible };
  }

  const eligible = registry.getAll().filter(isMcpEligible);
  assertUniqueMcpToolNames(eligible);
  return { eligible };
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
  const withOutput = outputSchemas === true;
  const { eligible, entry } = resolveValidatedEligible(registry);

  let cachedTools: readonly McpToolDefinition[] | undefined;
  if (entry) {
    cachedTools = withOutput ? entry.toolsWithOutput : entry.toolsNoOutput;
    if (!cachedTools) {
      const built = eligible.map((cap) =>
        buildMcpToolDefinition(cap, { outputSchema: withOutput }),
      );
      if (withOutput) {
        entry.toolsWithOutput = built;
      } else {
        entry.toolsNoOutput = built;
      }
      cachedTools = built;
    }
  }

  if (auth === undefined && isToolAvailable === undefined && cachedTools !== undefined) {
    return { tools: cachedTools.slice() };
  }

  const resolvedRoles =
    auth !== undefined
      ? auth.internal === true && !auth.roles.includes(AuthRole.System)
        ? [...auth.roles, AuthRole.System]
        : auth.roles
      : undefined;
  const effectiveAuth = auth ?? ANONYMOUS_AUTH;
  const tools: McpToolDefinition[] = [];

  for (let i = 0; i < eligible.length; i += 1) {
    const cap = eligible[i] as CapabilityContract;
    if (
      auth !== undefined &&
      !isAccessAllowedWithRoles(cap.access, auth, resolvedRoles as readonly string[])
    ) {
      continue;
    }
    if (isToolAvailable !== undefined && !isToolAvailable(cap, effectiveAuth)) {
      continue;
    }
    tools.push(
      cachedTools
        ? (cachedTools[i] as McpToolDefinition)
        : buildMcpToolDefinition(cap, { outputSchema: withOutput }),
    );
  }

  return { tools };
}
