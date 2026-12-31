// ── plumbus dev ──
// Development server command: starts API server + workers
// with auto-reload awareness and dev-friendly defaults.

import type { Command } from 'commander';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { PromptRegistry } from '../../ai/prompt-registry.js';
import { loadAppConfig, loadConfig, validateConfig } from '../../config/index.js';
import {
  closeDatabaseConnection,
  type DatabaseConnection,
  resolveDatabaseConnection,
} from '../../data/connection.js';
import { EntityRegistry } from '../../data/registry.js';
import { ConsumerRegistry } from '../../events/consumer-registry.js';
import { EventRegistry } from '../../events/registry.js';
import { CapabilityRegistry } from '../../execution/capability-registry.js';
import { FlowRegistry } from '../../flows/registry.js';
import { createPlumbusMetrics } from '../../observability/metrics.js';
import { bootLogger, runAppBoot } from '../../runtime/app-boot.js';
import {
  discoverRuntimeResources,
  needsJobQueuePublish,
  needsWorkerPool,
  resolveAISpendLimiterExtension,
  resolveIdempotencyStoreExtension,
  resolveRuntimeRole,
  shouldStartWorkerPool,
} from '../../runtime/bootstrap.js';
import { loadServerExtensions } from '../../runtime/load-extensions.js';
import { installKeepAliveProcessHandlers } from '../../runtime/process-errors.js';
import { resolveRuntimeQueues } from '../../runtime/queue-factory.js';
import { startWorkerPool } from '../../runtime/start-worker-pool.js';
import type { PlumbusServer } from '../../server/bootstrap.js';
import { createServer } from '../../server/bootstrap.js';
import type { WorkerPool } from '../../worker/bootstrap.js';
import { info, error as logError, warn } from '../utils.js';

export interface DevOptions {
  port?: string;
  host?: string;
  json?: boolean;
}

/**
 * Resolve the listen port from `--port` or `PLUMBUS_DEV_PORT`.
 * No default port is assumed.
 */
export function resolveDevPort(
  explicit: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const fromFlag = explicit?.trim();
  const raw = fromFlag || env.PLUMBUS_DEV_PORT?.trim();
  if (!raw) {
    throw new Error(
      '--port is required (or set PLUMBUS_DEV_PORT). No default listen port is assumed.',
    );
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `Invalid port "${raw}". Expected an integer in 1-65535 from --port or PLUMBUS_DEV_PORT.`,
    );
  }
  return port;
}

/**
 * Run the development server config validation (sync).
 *
 * This:
 * 1. Loads config from env variables with dev defaults
 * 2. Validates the config
 * 3. Prints server info
 *
 * Returns config and validation result. Call startDevServer() to start the actual server.
 */
export function runDev(
  options: DevOptions,
  config = loadConfig({ environment: 'development' }),
): {
  config: ReturnType<typeof loadConfig>;
  validation: ReturnType<typeof validateConfig>;
  serverUrl: string;
  port: number;
} {
  const validation = validateConfig(config);

  const port = resolveDevPort(options.port);
  const host = options.host ?? 'localhost';
  const serverUrl = `http://${host}:${port}`;

  if (!options.json) {
    info('Plumbus Development Server');
    info(`Environment: ${config.environment}`);
    info(`Server URL: ${serverUrl}`);
    info(`Database: ${config.database.host}:${config.database.port}/${config.database.database}`);
    info(`Queue: ${config.queue.host}:${config.queue.port}`);

    if (config.ai) {
      info(`AI Provider: ${config.ai.provider}`);
    } else {
      warn('AI provider not configured (set AI_PROVIDER and AI_API_KEY)');
    }

    if (validation.errors.length > 0) {
      logError('Config errors:');
      for (const err of validation.errors) {
        logError(`  - ${err}`);
      }
    }

    if (validation.warnings.length > 0) {
      for (const w of validation.warnings) {
        warn(w);
      }
    }

    if (validation.valid) {
      info('Config valid — ready to start');
    }
  }

  return { config, validation, serverUrl, port };
}

/**
 * Start the actual development server (async).
 * Discovers resources from app/, populates registries, connects to DB,
 * and starts the Fastify server. Sets up graceful shutdown on SIGINT/SIGTERM.
 */
export async function startDevServer(
  options: DevOptions & { db?: PostgresJsDatabase; connection?: DatabaseConnection },
): Promise<{
  server: PlumbusServer;
  shutdown: () => Promise<void>;
}> {
  const { config, validation, serverUrl, port } = runDev(
    options,
    await loadAppConfig({ environment: 'development' }),
  );

  if (!validation.valid) {
    throw new Error(`Config validation failed: ${validation.errors.join(', ')}`);
  }

  const host = options.host ?? '0.0.0.0';

  // Auto-discover resources from app/ directory
  info('Discovering resources from app/ ...');
  const resources = await discoverRuntimeResources();
  const runtimeRole = resolveRuntimeRole('dev');
  info(
    `Found ${resources.capabilities.length} capabilities, ${resources.entities.length} entities, ` +
      `${resources.flows.length} flows, ${resources.events.length} events, ${resources.prompts.length} prompts`,
  );

  // Populate registries
  const capabilities = new CapabilityRegistry();
  capabilities.registerAll(resources.capabilities);

  const entities = new EntityRegistry();
  entities.registerAll(resources.entities);

  const events = new EventRegistry();
  events.registerAll(resources.events);

  const flows = new FlowRegistry();
  flows.registerAll(resources.flows);

  const consumers = new ConsumerRegistry();

  const promptRegistry = new PromptRegistry();
  for (const prompt of resources.prompts) {
    promptRegistry.register(prompt);
  }

  // The database connects while app/server.ts loads. Queues wait for `onBoot`, which may still
  // prepare what they need.
  const [dbResult, extensionsResult] = await Promise.allSettled([
    resolveDatabaseConnection(config.database, options),
    loadServerExtensions(undefined, resources.decisions),
  ]);
  if (dbResult.status === 'rejected') {
    const err = dbResult.reason;
    throw new Error(
      `Database connection failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const dbConnection = dbResult.value;
  if (dbConnection.sql) {
    info('Database connected');
  }
  const db = dbConnection.db;

  if (extensionsResult.status === 'rejected') {
    await closeDatabaseConnection(dbConnection).catch(() => {});
    throw extensionsResult.reason;
  }
  const extensions = extensionsResult.value;
  // The app's process setup, before the server or the worker pool. `plumbus dev` always serves.
  await runAppBoot(extensions.onBoot, {
    command: 'dev',
    role: runtimeRole,
    servesHttp: true,
    runsWorkers: shouldStartWorkerPool(runtimeRole),
    config,
    db,
    resources,
    logger: bootLogger({ info, warn, error: logError }),
  });
  const queues = await resolveRuntimeQueues(config, {
    preferInMemory: true,
    onWarning: (message) => warn(message),
  });
  const workerNeeded = needsWorkerPool(resources) && shouldStartWorkerPool(runtimeRole);
  const jobQueueNeeded = needsJobQueuePublish(resources);
  const metrics = workerNeeded ? createPlumbusMetrics() : undefined;

  const server = createServer({
    config,
    db: db,
    capabilities,
    entities,
    events,
    consumers,
    flows,
    translations: resources.translations,
    promptRegistry,
    host,
    port,
    onRoutesRegistered: extensions.onRoutesRegistered,
    resolveAiOverrides: extensions.resolveAiOverrides,
    aiOverridesCacheTtlMs: extensions.aiOverridesCacheTtlMs,
    onCapabilityError: extensions.onCapabilityError,
    onProcessError: extensions.onProcessError,
    onAICostRecorded: extensions.onAICostRecorded,
    onAuditWriteFailure: extensions.onAuditWriteFailure,
    aiProviderConcurrency: extensions.aiProviderConcurrency,
    resolveAIProviderHeaders: extensions.resolveAIProviderHeaders,
    onAIProviderSpan: extensions.onAIProviderSpan,
    onTelemetrySpan: extensions.onTelemetrySpan,
    frameworkSchema: extensions.frameworkSchema,
    decisions: extensions.decisions,
    enableStrictStructuredOutputs: extensions.enableStrictStructuredOutputs,
    credentials: extensions.credentials,
    authenticationRuntime: extensions.authenticationRuntime,
    ...(extensions.authorizeFlowAccess && { authorizeFlowAccess: extensions.authorizeFlowAccess }),
    ...(extensions.bodyLimit != null && { bodyLimit: extensions.bodyLimit }),
    ...(extensions.requestIds && { requestIds: extensions.requestIds }),
    ...(extensions.rejectActionsOverGet && { rejectActionsOverGet: true }),
    ...(extensions.dataPlaneResolver && { dataPlaneResolver: extensions.dataPlaneResolver }),
    ...(extensions.untenantedDataPlane && { untenantedDataPlane: extensions.untenantedDataPlane }),
    ...(extensions.resolveTenantRef && { resolveTenantRef: extensions.resolveTenantRef }),
    ...(extensions.requestDataPlane && { requestDataPlane: extensions.requestDataPlane }),
    idempotencyStore: resolveIdempotencyStoreExtension(extensions.idempotencyStore, db),
    aiSpendLimiter: resolveAISpendLimiterExtension(extensions.aiSpendLimiter, db),
    jobQueue: jobQueueNeeded ? queues.jobs : undefined,
    checkQueueReadiness: queues.isDurable ? queues.pingRedis : undefined,
    metrics,
    ...(process.env.TRUST_PROXY && {
      trustProxy: process.env.TRUST_PROXY === 'true' || process.env.TRUST_PROXY,
    }),
  });

  // Graceful shutdown handler
  let shuttingDown = false;
  let workerPool: WorkerPool | undefined;

  if (workerNeeded) {
    workerPool = await startWorkerPool({
      config,
      db,
      queues,
      capabilities,
      entities,
      events,
      flows,
      consumers,
      promptRegistry,
      extensions,
      metrics,
    });
    info('Worker pool started');
  }

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    info('Graceful shutdown initiated...');
    // In-flight work can hang indefinitely (e.g. a wedged provider socket
    // inside a flow step keeps workerPool.stop() waiting forever). Never let
    // that turn a Ctrl+C or closed terminal into a headless zombie worker
    // that keeps polling the shared DB: force-exit after a hard deadline.
    const deadline = setTimeout(() => {
      logError('Graceful shutdown timed out after 10s — forcing exit');
      process.exit(1);
    }, 10_000);
    deadline.unref();
    if (workerPool) {
      await workerPool.stop();
      info('Worker pool stopped');
    }
    await server.stop();
    await closeDatabaseConnection(dbConnection);
    clearTimeout(deadline);
    info('Server stopped');
  };

  const onSignal = () => {
    if (shuttingDown) {
      logError('Second signal received during shutdown — forcing exit');
      process.exit(130);
    }
    void shutdown();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  // Long-running process: report every uncaught error and keep serving (process-errors.ts).
  installKeepAliveProcessHandlers({
    ...(extensions.onProcessError ? { onProcessError: extensions.onProcessError } : {}),
    ...(extensions.classifyProcessError
      ? { classifyProcessError: extensions.classifyProcessError }
      : {}),
    logError,
    logWarn: warn,
  });

  // Start listening
  const address = await server.start();
  info(`Server listening on ${address}`);
  info(`Health check: ${serverUrl}/health`);
  info('Press Ctrl+C to stop');

  return { server, shutdown };
}

export function registerDevCommand(program: Command): void {
  program
    .command('dev')
    .description('Start development server with hot-reload')
    .option('-p, --port <port>', 'Server port (or set PLUMBUS_DEV_PORT)')
    .option('-H, --host <host>', 'Server host', 'localhost')
    .option('--json', 'Output JSON')
    .action(async (opts: DevOptions) => {
      const result = runDev(opts);

      if (opts.json) {
        console.log(
          JSON.stringify(
            {
              config: {
                environment: result.config.environment,
                database: `${result.config.database.host}:${result.config.database.port}/${result.config.database.database}`,
                queue: `${result.config.queue.host}:${result.config.queue.port}`,
                ai: result.config.ai?.provider ?? null,
              },
              validation: result.validation,
              serverUrl: result.serverUrl,
            },
            null,
            2,
          ),
        );
        if (!result.validation.valid) process.exitCode = 1;
        return;
      }

      if (!result.validation.valid) {
        // `runDev` has printed what is wrong.
        process.exit(1);
      }
      try {
        await startDevServer(opts);
      } catch (err) {
        logError(`Failed to start server: ${err instanceof Error ? err.message : String(err)}`);
        info('Ensure the database is running and config is correct.');
        process.exit(1);
      }
    });
}
