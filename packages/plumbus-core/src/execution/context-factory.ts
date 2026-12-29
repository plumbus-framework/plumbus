import { createErrorService, PlumbusError } from '../errors/index.js';
import { ErrorCode } from '../types/enums.js';
import type { AuditService } from '../types/audit.js';
import type {
  AIService,
  ContextDependencies,
  EventService,
  ExecutionContext,
  FlowService,
  JobDispatchService,
  LoggerService,
  SecurityService,
  TimeService,
} from '../types/context.js';
import type { AuthContext } from '../types/security.js';
import type { TranslationService } from '../types/translation.js';
import { createUnavailableCapabilityService } from './capability-invocation.js';

export type { ContextDependencies } from '../types/context.js';

const noopAudit: AuditService = {
  async record() {
    throw new PlumbusError(ErrorCode.Internal, 'Audit service not configured');
  },
};

const noopTranslations: TranslationService = {
  locale: 'en',
  t: (key) => key,
};

const noopEvents: EventService = {
  async emit() {},
  async emitMany() {},
};

function unavailableJobs(): never {
  throw new PlumbusError(ErrorCode.Internal, 'Job queue not configured on this execution context');
}

const noopJobs: JobDispatchService = {
  assertAvailable: unavailableJobs,
  enqueue: async () => unavailableJobs(),
};

const noopFlows: FlowService = {
  async start() {
    return { id: '', flowName: '', status: 'not_started' };
  },
  async resume() {},
  async cancel() {},
  async status() {
    return { id: '', flowName: '', status: 'unknown' };
  },
  async heartbeat() {},
};

function unavailableAI(): never {
  throw new Error('AI service not configured');
}

const rejectAI = async (): Promise<never> => unavailableAI();

const noopAI: AIService = {
  recordProviderCost: rejectAI,
  checkProviderCostBudget: unavailableAI,
  generate: rejectAI,
  generateWithUsage: rejectAI,
  streamGenerate: unavailableAI,
  extract: rejectAI,
  classify: rejectAI,
  async decide() {
    throw new PlumbusError(ErrorCode.Internal, 'Decision providers are not configured');
  },
  retrieve: rejectAI,
};

const consoleLogger: LoggerService = {
  debug(message, metadata) {
    console.debug(message, metadata ?? '');
  },
  info(message, metadata) {
    console.info(message, metadata ?? '');
  },
  warn(message, metadata) {
    console.warn(message, metadata ?? '');
  },
  error(message, metadata) {
    console.error(message, metadata ?? '');
  },
};

const realTime: TimeService = {
  now() {
    return new Date();
  },
};

function createSecurityService(auth: AuthContext): SecurityService {
  return {
    hasRole(role: string): boolean {
      return auth.roles.includes(role);
    },
    hasScope(scope: string): boolean {
      return auth.scopes.includes(scope);
    },
    hasAllRoles(roles: string[]): boolean {
      return roles.every((r) => auth.roles.includes(r));
    },
    hasAllScopes(scopes: string[]): boolean {
      return scopes.every((s) => auth.scopes.includes(s));
    },
    requireRole(role: string): void {
      if (!auth.roles.includes(role)) {
        throw Object.assign(new Error(`Forbidden: requires role "${role}"`), { code: 'forbidden' });
      }
    },
    requireScope(scope: string): void {
      if (!auth.scopes.includes(scope)) {
        throw Object.assign(new Error(`Forbidden: requires scope "${scope}"`), {
          code: 'forbidden',
        });
      }
    },
  };
}

/**
 * Build an ExecutionContext from the provided dependencies.
 * Missing optional services are replaced with safe defaults/stubs.
 */
export function createExecutionContext(deps: ContextDependencies): ExecutionContext {
  const baseRuntime = {
    invokeCapability: deps.invokeCapability,
    resolveCapability: deps.resolveCapability,
    correlationId: deps.correlationId,
    invocationEmitScope: deps.invocationEmitScope,
    withTransaction: deps.withTransaction,
    idempotencyStore: deps.idempotencyStore,
  };

  const ctx: ExecutionContext = {
    auth: deps.auth,
    data: deps.data,
    events: deps.events ?? noopEvents,
    flows: deps.flows ?? noopFlows,
    jobs: deps.jobs ?? noopJobs,
    ai:
      deps.ai?.withContext?.({ tenantId: deps.auth.tenantId, actor: deps.auth.userId }) ??
      deps.ai ??
      noopAI,
    audit: deps.audit ?? noopAudit,
    errors: createErrorService(),
    logger: deps.logger ?? consoleLogger,
    time: deps.time ?? realTime,
    config: deps.config ?? {},
    security: createSecurityService(deps.auth),
    translations: deps.translations ?? noopTranslations,
    request: deps.request,
    progress: deps.progress,
    capabilities: createUnavailableCapabilityService({} as ExecutionContext),
    __runtime: baseRuntime,
  };

  ctx.capabilities = createUnavailableCapabilityService(ctx);

  return ctx;
}
