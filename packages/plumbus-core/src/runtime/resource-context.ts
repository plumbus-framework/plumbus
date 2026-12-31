// Shared governed resource context for MCP and scoped voice workers.

import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { PromptRegistry } from '../ai/prompt-registry.js';
import type { RouteGeneratorConfig } from '../api/route-generator.js';
import type { AuthAdapter } from '../auth/index.js';
import type { DiscoveredResources } from '../cli/discover.js';
import { closeDatabaseConnection, resolveDatabaseConnection } from '../data/connection.js';
import { resolveEncryptionKey } from '../data/field-encryption.js';
import { collectMaskedFieldsFromEntities } from '../data/mask-fields.js';
import { readCeilingPolicyFromConfig } from '../data/read-ceiling.js';
import { EntityRegistry } from '../data/registry.js';
import type { EventQueue } from '../events/queue.js';
import { EventRegistry } from '../events/registry.js';
import { buildCapabilityRuntimeDeps } from '../execution/capability-invocation.js';
import { CapabilityRegistry } from '../execution/capability-registry.js';
import { wireContextDependencies } from '../execution/context-deps.js';
import type { ContextDependencies } from '../execution/context-factory.js';
import {
  createInvocationEmitScope,
  resolveInvocationCausationId,
} from '../execution/invocation-emit-scope.js';
import { createFlowEngine } from '../flows/engine.js';
import { createFlowService } from '../flows/flow-service.js';
import { FlowRegistry } from '../flows/registry.js';
import type { IdempotencyStore } from '../idempotency/index.js';
import { createStructuredLogger } from '../observability/metrics.js';
import { buildWorkerAiService } from '../runtime/bootstrap.js';
import { resolveRuntimeQueues } from '../runtime/queue-factory.js';
import { createTranslationService, TranslationRegistry } from '../translations/index.js';
import type { PlumbusConfig } from '../types/config.js';
import type { EntityDefinition } from '../types/entity.js';
import type { AuthContext } from '../types/security.js';
import type { ServerExtensions } from './bootstrap.js';
import { resolveIdempotencyStoreExtension } from './idempotency-store-extension.js';
import { resolveAISpendLimiterExtension } from './spend-limiter-extension.js';
export interface ResourceContext {
  config: PlumbusConfig;
  db: PostgresJsDatabase;
  capabilities: CapabilityRegistry;
  routeConfig: RouteGeneratorConfig;
  /** Resolved `idempotencyStore` export of app/server.ts, if any (also wired into ctx deps). */
  idempotencyStore?: IdempotencyStore;
  jobQueue?: EventQueue;
  closeQueues: () => Promise<void>;
  closeDb: () => Promise<void>;
}

export async function buildResourceContext(options: {
  config: PlumbusConfig;
  resources: DiscoveredResources;
  extensions: ServerExtensions;
  authAdapter: AuthAdapter;
  component: string;
  openQueues: boolean;
  enableFlows: boolean;
  securityEntities?: EntityDefinition[];
}): Promise<ResourceContext> {
  const { config, resources, extensions, authAdapter, component } = options;
  const capabilities = new CapabilityRegistry();
  capabilities.registerAll(resources.capabilities);

  const promptRegistry = new PromptRegistry();
  for (const prompt of resources.prompts) {
    promptRegistry.register(prompt);
  }

  const entities = new EntityRegistry();
  entities.registerAll(resources.entities);
  entities.configureReadCeiling(readCeilingPolicyFromConfig(config.data));

  const events = new EventRegistry();
  events.registerAll(resources.events);

  const flows = new FlowRegistry();
  flows.registerAll(resources.flows);

  const dbConnection = await resolveDatabaseConnection(config.database, {});
  const db = dbConnection.db;

  let queues: Awaited<ReturnType<typeof resolveRuntimeQueues>> | undefined;
  try {
    queues = options.openQueues ? await resolveRuntimeQueues(config) : undefined;

    const translationRegistry = new TranslationRegistry();
    translationRegistry.registerAll(resources.translations ?? []);
    const defaultLocale = resources.translations?.[0]?.defaultLocale ?? 'en';
    const supportedLocales = translationRegistry.getSupportedLocales();
    const resolvedSupportedLocales =
      supportedLocales.length > 0 ? supportedLocales : [defaultLocale];
    const maskKeys = collectMaskedFieldsFromEntities([
      ...resources.entities,
      ...(options.securityEntities ?? []),
    ]);
    const maskKeySet: ReadonlySet<string> | undefined =
      maskKeys.length > 0 ? new Set(maskKeys) : undefined;
    const capRuntime = buildCapabilityRuntimeDeps(capabilities);
    const encryptionKey = resolveEncryptionKey();

    const aiService = buildWorkerAiService({
      config,
      db,
      promptRegistry,
      entities,
      securityEntities: options.securityEntities,
      decisions: extensions.decisions,
      onAICostRecorded: extensions.onAICostRecorded,
      resolveAiOverrides: extensions.resolveAiOverrides,
      aiOverridesCacheTtlMs: extensions.aiOverridesCacheTtlMs,
      enableStrictStructuredOutputs: extensions.enableStrictStructuredOutputs,
      spendLimiter: resolveAISpendLimiterExtension(extensions.aiSpendLimiter, db),
    });

    const requestFlowEngine = options.enableFlows
      ? createFlowEngine({
          db,
          registry: flows,
          authorizeFlowAccess: extensions.authorizeFlowAccess,
          stepDeps: {
            async executeCapability() {
              return {
                success: false,
                error: 'Flow execution is worker-owned',
              };
            },
            evaluateCondition() {
              return false;
            },
          },
        })
      : undefined;

    const idempotencyStore = resolveIdempotencyStoreExtension(extensions.idempotencyStore, db);
    const routeConfig: RouteGeneratorConfig = {
      db,
      authAdapter,
      defaultLocale,
      supportedLocales: resolvedSupportedLocales,
      createDependencies: (auth: AuthContext, options?): ContextDependencies => {
        const invocationEmitScope = createInvocationEmitScope();
        const locale = options?.locale ?? defaultLocale;
        const requestLogger = createStructuredLogger({
          component,
          tenantId: auth.tenantId,
          actorId: auth.userId,
          maskKeys: maskKeySet,
        });
        return wireContextDependencies(
          {
            db,
            auth,
            entities,
            events,
            bypassTenantScope: options?.bypassTenantScope,
            getCausationId: () => resolveInvocationCausationId(invocationEmitScope),
            encryptionKey,
            onAuditWriteFailure: extensions.onAuditWriteFailure,
          },
          {
            ...(requestFlowEngine
              ? { flows: createFlowService(requestFlowEngine, auth, flows) }
              : {}),
            ai: aiService,
            logger: requestLogger,
            config: config as unknown as Record<string, unknown>,
            translations: createTranslationService(translationRegistry, locale),
            invocationEmitScope,
            ...(idempotencyStore ? { idempotencyStore } : {}),
            ...capRuntime,
          },
        );
      },
    };

    return {
      config,
      db,
      capabilities,
      routeConfig,
      ...(idempotencyStore ? { idempotencyStore } : {}),
      ...(queues?.isDurable ? { jobQueue: queues.jobs } : {}),
      closeQueues: async () => {
        await queues?.close();
      },
      closeDb: async () => {
        await closeDatabaseConnection(dbConnection);
      },
    };
  } catch (error) {
    await Promise.allSettled([queues?.close(), closeDatabaseConnection(dbConnection)]);
    throw error;
  }
}
