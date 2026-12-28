import { resolveRetryPolicy, type RetryPolicy } from '../config/index.js';
import { z } from 'zod';
import {
  getCanonicalCapabilityName,
  isCanonicalCapabilityName,
} from '../execution/canonical-name.js';
import type {
  ApiExposureConfig,
  CapabilityContract,
  CapabilityIdempotencyPolicy,
  McpExposureConfig,
} from '../types/capability.js';
import type { ExecutionContext } from '../types/context.js';
import type { CapabilityKind } from '../types/enums.js';
import { deepFreeze } from '../types/deep-freeze.js';
import { isMcpExposed } from '../mcp/exposure.js';
import { MCP_TOOL_NAME_PATTERN } from '../mcp/tool-name.js';
import { parseIdempotencyTtl } from '../idempotency/store.js';
import type { AccessPolicy } from '../types/security.js';
import { throwDefineValidationError } from './validation-error.js';

/** Duck-type check for Zod schemas (works across different Zod instances) */
function isZodSchema(value: unknown): value is z.ZodTypeAny {
  return (
    typeof value === 'object' &&
    value !== null &&
    '_def' in value &&
    'safeParse' in value &&
    typeof (value as Record<string, unknown>).safeParse === 'function'
  );
}

interface DefineCapabilityInput<TInput extends z.ZodTypeAny, TOutput extends z.ZodTypeAny> {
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
  effects: {
    data: string[];
    events: string[];
    external: string[];
    flows?: string[];
    capabilities?: string[];
    ai: boolean;
  };
  audit?: {
    enabled?: boolean;
    event: string;
    includeInput?: string[];
    includeOutput?: string[];
  };
  explanation?: {
    enabled?: boolean;
    summary?: string;
  };
  exposeAs?: readonly ('mcp' | 'api')[];
  mcp?: McpExposureConfig;
  api?: ApiExposureConfig;
  trigger?: { event: string; versionConstraint?: string; retry?: RetryPolicy };
  /** Safe-retry policy (`action` / `job` only). See docs/core-concepts/idempotency.md. */
  idempotency?: CapabilityIdempotencyPolicy;
  /** When `false`, opts out of transactional outbox for this capability. */
  transactional?: boolean;

  handler: (ctx: ExecutionContext, input: z.infer<TInput>) => Promise<z.infer<TOutput>>;
}

const McpToolAnnotationHintsSchema = z
  .object({
    title: z.string().min(1).optional(),
    readOnlyHint: z.boolean().optional(),
    destructiveHint: z.boolean().optional(),
    idempotentHint: z.boolean().optional(),
    openWorldHint: z.boolean().optional(),
  })
  .strict();

const McpExposureConfigSchema = z
  .object({
    description: z.string().optional(),
    dangerous: z.boolean().optional(),
    agentTags: z.array(z.string()).optional(),
    name: z
      .string()
      .regex(
        MCP_TOOL_NAME_PATTERN,
        'mcp.name must be 1-128 characters of letters, digits, "_", "-" or "."',
      )
      .optional(),
    title: z.string().min(1).optional(),
    annotations: McpToolAnnotationHintsSchema.optional(),
  })
  .strict();

const ExposeAsSchema = z.array(z.enum(['mcp', 'api'])).optional();

const ApiExposureConfigSchema = z
  .object({
    operationId: z.string(),
    method: z.enum(['GET', 'POST', 'PATCH', 'PUT', 'DELETE']),
    path: z.string(),
    stability: z.enum(['experimental', 'beta', 'stable', 'deprecated', 'internal']).optional(),
    auth: z
      .object({
        scopes: z.array(z.string()).optional(),
      })
      .strict()
      .optional(),
    idempotency: z
      .object({
        required: z.boolean(),
        header: z.string(),
        ttl: z.string().optional(),
      })
      .strict()
      .optional(),
    test: z
      .object({
        enabled: z.boolean(),
        modes: z.array(z.enum(['validate-only', 'safe-reply'])),
        defaultMode: z.enum(['validate-only', 'safe-reply']).optional(),
        safeReply: z
          .object({
            fixture: z.string().optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    docs: z
      .object({
        summary: z.string().optional(),
        description: z.string().optional(),
        tags: z.array(z.string()).optional(),
      })
      .strict()
      .optional(),
    deprecation: z
      .object({
        sunset: z.string().optional(),
        replacement: z.string().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const IdempotencyPolicySchema = z
  .object({
    mode: z.enum(['required', 'optional']),
    ttl: z
      .string()
      .refine((ttl) => {
        const ms = parseIdempotencyTtl(ttl);
        return ms !== undefined && ms > 0;
      }, "ttl must be a positive duration such as 30s, 15m, 24h or 7d, or 'never'")
      .optional(),
    commit: z.enum(['best-effort', 'transactional']).optional(),
  })
  .strict();

const IDEMPOTENT_KINDS: readonly CapabilityKind[] = ['action', 'job'];

function validateIdempotencyPolicy(
  config: DefineCapabilityInput<z.ZodTypeAny, z.ZodTypeAny>,
): void {
  if (config.idempotency === undefined) {
    return;
  }
  if (!IDEMPOTENT_KINDS.includes(config.kind)) {
    throwDefineValidationError(
      `Capability "${config.name}": idempotency is only valid for action and job capabilities`,
      { field: 'idempotency' },
    );
  }
  const result = IdempotencyPolicySchema.safeParse(config.idempotency);
  if (!result.success) {
    throwDefineValidationError(
      `Capability "${config.name}": invalid idempotency policy (${result.error.issues
        .map((issue) => issue.message)
        .join('; ')})`,
      { field: 'idempotency' },
    );
  }
  if (config.idempotency.commit !== 'transactional') return;
  const obstacle =
    config.kind !== 'action'
      ? 'only action capabilities run in a transaction'
      : config.transactional === false
        ? 'it sets transactional: false'
        : config.effects.ai === true || (config.effects.external ?? []).length > 0
          ? 'capabilities with external or AI effects run outside a transaction'
          : undefined;
  if (obstacle !== undefined) {
    throwDefineValidationError(
      `Capability "${config.name}": idempotency.commit 'transactional' is not possible, because ${obstacle}`,
      { field: 'idempotency.commit' },
    );
  }
}

function isApiExposedDraft(config: DefineCapabilityInput<z.ZodTypeAny, z.ZodTypeAny>): boolean {
  return config.exposeAs?.includes('api') ?? false;
}

function hasAgentFacingDescription(
  config: DefineCapabilityInput<z.ZodTypeAny, z.ZodTypeAny>,
): boolean {
  const summary = config.explanation?.summary;
  if (typeof summary === 'string' && summary.length > 0) {
    return true;
  }
  if (typeof config.description === 'string' && config.description.length > 0) {
    return true;
  }
  const mcpDesc = config.mcp?.description;
  return typeof mcpDesc === 'string' && mcpDesc.length > 0;
}

function validateMcpExposure(config: DefineCapabilityInput<z.ZodTypeAny, z.ZodTypeAny>): void {
  const draft = { exposeAs: config.exposeAs, mcp: config.mcp } as CapabilityContract;
  if (!isMcpExposed(draft)) {
    return;
  }

  if (config.kind === 'eventHandler') {
    throwDefineValidationError(
      `Capability "${config.name}": eventHandler cannot be exposed via MCP`,
      { field: 'exposeAs' },
    );
  }
  if (!hasAgentFacingDescription(config)) {
    throwDefineValidationError(
      `Capability "${config.name}": MCP-exposed capabilities require description, mcp.description, or explanation.summary`,
      { field: 'mcp' },
    );
  }
  if (config.exposeAs !== undefined) {
    const exposeResult = ExposeAsSchema.safeParse(config.exposeAs);
    if (!exposeResult.success) {
      throwDefineValidationError(`Capability "${config.name}": invalid exposeAs`, {
        field: 'exposeAs',
      });
    }
  }
  if (config.mcp !== undefined) {
    const mcpResult = McpExposureConfigSchema.safeParse(config.mcp);
    if (!mcpResult.success) {
      const first = mcpResult.error.issues[0];
      const field =
        first !== undefined && first.path.length > 0 ? `mcp.${first.path.join('.')}` : 'mcp';
      throwDefineValidationError(
        `Capability "${config.name}": invalid mcp config (${mcpResult.error.issues
          .map((issue) => issue.message)
          .join('; ')})`,
        { field },
      );
    }
  }
}

function validateApiExposure(config: DefineCapabilityInput<z.ZodTypeAny, z.ZodTypeAny>): void {
  if (config.api !== undefined && !isApiExposedDraft(config)) {
    throwDefineValidationError(
      `Capability "${config.name}": api metadata requires exposeAs: ['api']`,
      { field: 'api' },
    );
  }
  if (!isApiExposedDraft(config)) {
    return;
  }
  if (config.kind === 'eventHandler') {
    throwDefineValidationError(
      `Capability "${config.name}": eventHandler cannot be exposed via API`,
      { field: 'exposeAs' },
    );
  }
  if (config.kind === 'job') {
    throwDefineValidationError(`Capability "${config.name}": job cannot be exposed via API`, {
      field: 'exposeAs',
    });
  }
  if (config.api === undefined) {
    throwDefineValidationError(
      `Capability "${config.name}": API-exposed capabilities require an api block with operationId, method, and path`,
      { field: 'api' },
    );
  }
  const apiResult = ApiExposureConfigSchema.safeParse(config.api);
  if (!apiResult.success) {
    throwDefineValidationError(`Capability "${config.name}": invalid api config`, {
      field: 'api',
    });
  }
}

export function defineCapability<TInput extends z.ZodTypeAny, TOutput extends z.ZodTypeAny>(
  config: DefineCapabilityInput<TInput, TOutput>,
): CapabilityContract<TInput, TOutput> {
  if (!config.name) {
    throwDefineValidationError('Capability name is required', { field: 'name' });
  }
  if (!config.kind) {
    throwDefineValidationError('Capability kind is required', { field: 'kind' });
  }
  if (!config.domain) {
    throwDefineValidationError('Capability domain is required', { field: 'domain' });
  }
  if (!isZodSchema(config.input)) {
    throwDefineValidationError(`Capability "${config.name}": input must be a Zod schema`, {
      field: 'input',
    });
  }
  if (!isZodSchema(config.output)) {
    throwDefineValidationError(`Capability "${config.name}": output must be a Zod schema`, {
      field: 'output',
    });
  }
  if (!config.effects) {
    throwDefineValidationError(`Capability "${config.name}": effects declaration is required`, {
      field: 'effects',
    });
  }
  if (typeof config.handler !== 'function') {
    throwDefineValidationError(`Capability "${config.name}": handler function is required`, {
      field: 'handler',
    });
  }

  validateMcpExposure(config as unknown as DefineCapabilityInput<z.ZodTypeAny, z.ZodTypeAny>);
  validateApiExposure(config as unknown as DefineCapabilityInput<z.ZodTypeAny, z.ZodTypeAny>);
  validateIdempotencyPolicy(config as unknown as DefineCapabilityInput<z.ZodTypeAny, z.ZodTypeAny>);

  if (config.trigger?.retry)
    resolveRetryPolicy(config.trigger.retry, {
      maxAttempts: 3,
      backoff: 'exponential',
      baseDelayMs: 100,
      maxDelayMs: 5000,
    });
  if (config.trigger !== undefined && config.kind !== 'eventHandler') {
    throwDefineValidationError(
      `Capability "${config.name}": trigger is only valid for eventHandler capabilities`,
      { field: 'trigger' },
    );
  }

  validateCapabilityDependencies(
    config as unknown as DefineCapabilityInput<z.ZodTypeAny, z.ZodTypeAny>,
  );

  return deepFreeze({ ...config });
}

function validateCapabilityDependencies(
  config: DefineCapabilityInput<z.ZodTypeAny, z.ZodTypeAny>,
): void {
  const deps = config.effects.capabilities;
  if (deps === undefined) {
    return;
  }

  const self = getCanonicalCapabilityName({ domain: config.domain, name: config.name });

  for (const dep of deps) {
    if (typeof dep !== 'string' || dep.trim().length === 0) {
      throwDefineValidationError(
        `Capability "${config.name}": effects.capabilities entries must be non-empty canonical capability names`,
        { field: 'effects.capabilities' },
      );
    }
    if (!isCanonicalCapabilityName(dep)) {
      throwDefineValidationError(
        `Capability "${config.name}": effects.capabilities entry "${dep}" must use canonical format <domain>.<capabilityName>`,
        { field: 'effects.capabilities' },
      );
    }
    if (dep === self) {
      throwDefineValidationError(
        `Capability "${config.name}": cannot declare a dependency on itself in effects.capabilities`,
        { field: 'effects.capabilities' },
      );
    }
  }
}
