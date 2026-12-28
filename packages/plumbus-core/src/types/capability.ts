import type { RetryPolicy } from '../config/index.js';
import type { z } from 'zod';
import type { ExecutionContext } from './context.js';
import type { CapabilityKind } from './enums.js';
import type { AccessPolicy } from './security.js';

// ── Capability Effects ──
export interface CapabilityEffects {
  data: string[];
  events: string[];
  external: string[];
  flows?: string[];
  /** Canonical capability names this capability may invoke via ctx.capabilities.invoke */
  capabilities?: string[];
  ai: boolean;
}

// ── Capability Audit Config ──
export interface CapabilityAuditConfig {
  enabled?: boolean;
  event: string;
  includeInput?: string[];
  includeOutput?: string[];
}

// ── Capability Explanation Config ──
export interface CapabilityExplanationConfig {
  enabled?: boolean;
  summary?: string;
}

// ── Surface exposure ──
export type CapabilityExposeAs = 'mcp' | 'api';

// ── MCP exposure (agent surface) ──
/**
 * MCP tool annotation hints (MCP `ToolAnnotations`). Every field is optional; explicit
 * values set on `mcp.annotations` win over the ones Plumbus derives from the contract.
 */
export interface McpToolAnnotationHints {
  /** Human-readable title shown by clients that read annotations. */
  title?: string;
  /** The tool does not modify its environment. Derived: `kind === 'query'`. */
  readOnlyHint?: boolean;
  /** The tool may perform destructive updates. Derived: `mcp.dangerous ?? false`. */
  destructiveHint?: boolean;
  /** Repeating the call with the same arguments has no additional effect. Not derived. */
  idempotentHint?: boolean;
  /** The tool interacts with an open world of external entities. Not derived. */
  openWorldHint?: boolean;
}

export interface McpExposureConfig {
  /** Agent-facing description override for MCP manifest and skills */
  description?: string;
  /** Maps to MCP annotations.destructiveHint */
  dangerous?: boolean;
  /** Categorization hints for tool selection (manifest + skills) */
  agentTags?: readonly string[];
  /**
   * Public MCP tool name (1–128 characters of `[A-Za-z0-9_.-]`). Default: the canonical
   * `<domain>.<name>`. `tools/list`, the manifest and skill files show it; execution,
   * audit, hooks, tasks and idempotency keys keep the canonical name. Must be unique
   * across every MCP tool's public and canonical names.
   */
  name?: string;
  /** Human-readable tool title (`Tool.title` in `tools/list` and the manifest). */
  title?: string;
  /** Annotation hints merged over the derived ones; explicit values win. */
  annotations?: McpToolAnnotationHints;
}

// ── API exposure (external-system surface) ──
export const ApiStability = {
  Experimental: 'experimental',
  Beta: 'beta',
  Stable: 'stable',
  Deprecated: 'deprecated',
  Internal: 'internal',
} as const;
export type ApiStability = (typeof ApiStability)[keyof typeof ApiStability];

export const ApiHttpMethod = {
  Get: 'GET',
  Post: 'POST',
  Patch: 'PATCH',
  Put: 'PUT',
  Delete: 'DELETE',
} as const;
export type ApiHttpMethod = (typeof ApiHttpMethod)[keyof typeof ApiHttpMethod];

export type ApiTestMode = 'validate-only' | 'safe-reply';

export interface ApiIdempotencyConfig {
  /** When true, requests without the header get 400. Overrides the capability policy over HTTP. */
  required: boolean;
  /** Header carrying the idempotency key. Default 'Idempotency-Key'. */
  header: string;
  /** Stored-result lifetime, e.g. '24h' (`<n>s|m|h|d`). Falls back to the capability policy. */
  ttl?: string;
}

// ── Capability idempotency policy (all transports) ──
export const IdempotencyMode = {
  /** Every call must carry an idempotency key. */
  Required: 'required',
  /** A key is used when the caller sends one. */
  Optional: 'optional',
} as const;
export type IdempotencyMode = (typeof IdempotencyMode)[keyof typeof IdempotencyMode];

export const IdempotencyCommit = {
  BestEffort: 'best-effort',
  Transactional: 'transactional',
} as const;
export type IdempotencyCommit = (typeof IdempotencyCommit)[keyof typeof IdempotencyCommit];

/**
 * Transport-independent idempotency policy for `action` and `job` capabilities. HTTP
 * (`Idempotency-Key` header unless `api.idempotency` says otherwise), MCP (`_meta` key or
 * the injected `idempotencyKey` argument) and `ctx.capabilities.invoke({ idempotencyKey })`
 * all honor it. See docs/core-concepts/idempotency.md.
 */
export interface CapabilityIdempotencyPolicy {
  mode: IdempotencyMode;
  /**
   * Stored-result lifetime, `<n>s|m|h|d` (e.g. '24h'), or `'never'` to keep results forever.
   * Default: the store's default (24h). Once a result expires, the same key runs again.
   */
  ttl?: string;
  /**
   * When the result is stored.
   *
   * - `'best-effort'` (default): with the business writes when the store and the capability
   *   allow it, else right after they are committed. A crash in between runs a retry again.
   * - `'transactional'`: always with the business writes, in one transaction. A call that
   *   cannot do that is refused, and so is a server whose store cannot. Only for `action`
   *   capabilities that run in a transaction (no external or AI effects).
   */
  commit?: IdempotencyCommit;
}

export interface ApiTestConfig {
  enabled: boolean;
  modes: readonly ApiTestMode[];
  defaultMode?: ApiTestMode;
  safeReply?: { fixture?: string };
}

export interface ApiDocsConfig {
  summary?: string;
  description?: string;
  tags?: readonly string[];
}

export interface ApiDeprecationConfig {
  /** ISO 8601 date string. */
  sunset?: string;
  /** Replacement operationId or capability name. */
  replacement?: string;
}

export interface ApiExposureConfig {
  operationId: string;
  method: ApiHttpMethod;
  path: string;
  stability?: ApiStability;
  auth?: { scopes?: readonly string[] };
  idempotency?: ApiIdempotencyConfig;
  test?: ApiTestConfig;
  docs?: ApiDocsConfig;
  deprecation?: ApiDeprecationConfig;
}

// ── Event Handler Trigger (optional — auto-registers consumer when present) ──
export interface EventHandlerTrigger {
  retry?: RetryPolicy;
  event: string;
  versionConstraint?: string;
}

// ── Capability Contract ──
export interface CapabilityContract<
  TInput extends z.ZodTypeAny = z.ZodTypeAny,
  TOutput extends z.ZodTypeAny = z.ZodTypeAny,
> {
  name: string;
  kind: CapabilityKind;
  domain: string;
  description?: string;
  tags?: string[];
  version?: string;
  owner?: string;

  input: TInput;
  output: TOutput;

  access?: AccessPolicy;
  effects: CapabilityEffects;
  audit?: CapabilityAuditConfig;
  explanation?: CapabilityExplanationConfig;
  /** Surfaces this capability is exposed on (e.g. MCP tools) */
  exposeAs?: readonly CapabilityExposeAs[];
  /** MCP-specific metadata when `exposeAs` includes `'mcp'` */
  mcp?: McpExposureConfig;
  /** API-specific metadata when `exposeAs` includes `'api'` */
  api?: ApiExposureConfig;
  /** Event subscription for kind: 'eventHandler' — optional; enables auto-registration */
  trigger?: EventHandlerTrigger;
  /** Safe-retry policy for `action` / `job` capabilities (see docs/core-concepts/idempotency.md). */
  idempotency?: CapabilityIdempotencyPolicy;
  /**
   * When `false`, opts out of the transactional outbox for this capability.
   * Default: transactional for `action` / `eventHandler` (auto-excluded for `job` and `effects.ai: true`).
   */
  transactional?: boolean;

  handler: (ctx: ExecutionContext, input: z.infer<TInput>) => Promise<z.infer<TOutput>>;
}
