import { isAccessAllowedWithRoles } from '../execution/authorization.js';
import { getCanonicalCapabilityName } from '../execution/canonical-name.js';
import {
  CAPABILITY_REGISTRY_REVISION,
  CAPABILITY_REGISTRY_SIZE,
  CAPABILITY_REGISTRY_VALUES,
  CapabilityRegistry,
} from '../execution/capability-registry.js';
import {
  convertMcpInputSchemaUncached,
  convertMcpOutputSchemaUncached,
} from '../schema/mcp-json-schema.js';
import {
  areStaticZodSchemaGuardsValid,
  canCacheZodSchemas,
  cloneJsonValue,
  isFrozenDataObject,
  runWithStaticSchemaCapture,
  type StaticZodSchemaGuards,
} from '../schema/static-schema-cache.js';
import type { CapabilityContract } from '../types/capability.js';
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

interface CachedToolDefEntry {
  readonly tool: McpToolDefinition;
  readonly guards: StaticZodSchemaGuards;
}

const toolDefCacheNoOutput = new WeakMap<CapabilityContract, CachedToolDefEntry>();
const toolDefCacheWithOutput = new WeakMap<CapabilityContract, CachedToolDefEntry>();

interface RegistryMcpCacheEntry {
  readonly revision: number;
  readonly size: number;
  readonly eligible: readonly CapabilityContract[];
}

const registryMcpCache = new WeakMap<CapabilityRegistry, RegistryMcpCacheEntry>();

function cloneMcpToolDefinition(tool: McpToolDefinition): McpToolDefinition {
  return {
    name: tool.name,
    ...(tool.canonicalName !== undefined && { canonicalName: tool.canonicalName }),
    ...(tool.title !== undefined && { title: tool.title }),
    description: tool.description,
    inputSchema: cloneJsonValue(tool.inputSchema),
    ...(tool.outputSchema !== undefined && { outputSchema: cloneJsonValue(tool.outputSchema) }),
    ...(tool.agentTags !== undefined && { agentTags: [...tool.agentTags] }),
    annotations: { ...tool.annotations },
  };
}

const immutableCapabilityCache = new WeakSet<CapabilityContract>();

/**
 * True when all metadata read by MCP manifest generation and access checks is frozen
 * with data-only own properties and plain prototypes (no own or inherited getters).
 * Positive results are permanently valid in JS and memoized in a WeakSet.
 */
function isImmutableMcpCapability(cap: CapabilityContract): boolean {
  if (immutableCapabilityCache.has(cap)) {
    return true;
  }
  const immutable =
    isFrozenDataObject(cap) &&
    isFrozenDataObject(cap.exposeAs) &&
    isFrozenDataObject(cap.mcp) &&
    isFrozenDataObject(cap.mcp?.annotations) &&
    isFrozenDataObject(cap.mcp?.agentTags) &&
    isFrozenDataObject(cap.idempotency) &&
    isFrozenDataObject(cap.access) &&
    isFrozenDataObject(cap.access?.roles) &&
    isFrozenDataObject(cap.access?.scopes) &&
    isFrozenDataObject(cap.access?.serviceAccounts);
  if (immutable) {
    immutableCapabilityCache.add(cap);
  }
  return immutable;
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
  const inputSchema = convertMcpInputSchemaUncached(cap.input);
  // A job can answer with its task instead of its output, which a published schema would refuse.
  const outputSchema =
    withOutputSchema && cap.kind !== 'job' ? convertMcpOutputSchemaUncached(cap.output) : undefined;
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
    if (cached && areStaticZodSchemaGuardsValid(cached.guards)) {
      return cloneMcpToolDefinition(cached.tool);
    }
    if (cached) {
      cache.delete(cap);
    }
    const schemas = withOutputSchema && cap.kind !== 'job' ? [cap.input, cap.output] : [cap.input];
    const guards = canCacheZodSchemas(schemas);
    if (guards !== null) {
      const { result: tool, cacheable } = runWithStaticSchemaCapture(guards, () =>
        buildMcpToolDefinitionUncached(cap, withOutputSchema),
      );
      if (cacheable) {
        cache.set(cap, { tool, guards });
        return cloneMcpToolDefinition(tool);
      }
      return tool;
    }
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

function resolveValidatedEligible(registry: CapabilityRegistry): readonly CapabilityContract[] {
  if (isStandardCapabilityRegistry(registry)) {
    const revision = registry[CAPABILITY_REGISTRY_REVISION]();
    const size = registry[CAPABILITY_REGISTRY_SIZE]();
    const cached = registryMcpCache.get(registry);
    if (cached && cached.revision === revision && cached.size === size) {
      return cached.eligible;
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
      registryMcpCache.set(registry, {
        revision,
        size,
        eligible,
      });
      return eligible;
    }

    registryMcpCache.delete(registry);
    return eligible;
  }

  const eligible = registry.getAll().filter(isMcpEligible);
  assertUniqueMcpToolNames(eligible);
  return eligible;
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
  const eligible = resolveValidatedEligible(registry);

  // Two-phase filtering matching the original manifest semantics:
  // 1) Snapshot caller roles and filter ALL eligible capabilities by access policy first
  //    so an `isToolAvailable` callback mutating `auth.roles` cannot affect later auth checks.
  // 2) Filter authorized capabilities by `isToolAvailable`.
  // 3) Convert schemas lazily ONLY for surviving visible capabilities so hidden/excluded
  //    tools never fail manifest generation for callers who cannot see them.
  let visible: readonly CapabilityContract[] = eligible;
  if (auth !== undefined) {
    const resolvedRoles =
      auth.internal === true && !auth.roles.includes(AuthRole.System)
        ? [...auth.roles, AuthRole.System]
        : [...auth.roles];
    const authorized: CapabilityContract[] = [];
    for (let i = 0; i < eligible.length; i += 1) {
      const cap = eligible[i] as CapabilityContract;
      if (isAccessAllowedWithRoles(cap.access, auth, resolvedRoles)) {
        authorized.push(cap);
      }
    }
    visible = authorized;
  }

  if (isToolAvailable !== undefined) {
    const effectiveAuth = auth ?? ANONYMOUS_AUTH;
    const available: CapabilityContract[] = [];
    for (let i = 0; i < visible.length; i += 1) {
      const cap = visible[i] as CapabilityContract;
      if (isToolAvailable(cap, effectiveAuth)) {
        available.push(cap);
      }
    }
    visible = available;
  }

  const tools = new Array<McpToolDefinition>(visible.length);
  for (let i = 0; i < visible.length; i += 1) {
    tools[i] = buildMcpToolDefinition(visible[i] as CapabilityContract, {
      outputSchema: withOutput,
    });
  }

  return { tools };
}
