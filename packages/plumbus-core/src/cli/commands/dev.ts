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
import { logHookError } from '../../errors/hook-log.js';
import { ConsumerRegistry } from '../../events/consumer-registry.js';
import { EventRegistry } from '../../events/registry.js';
import { CapabilityRegistry } from '../../execution/capability-registry.js';
import { FlowRegistry } from '../../flows/registry.js';
import { createPlumbusMetrics } from '../../observability/metrics.js';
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
} {
  const validation = validateConfig(config);

  const port = parseInt(options.port ?? '3000', 10);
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

  return { config, validation, serverUrl };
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
  const { config, validation, serverUrl } = runDev(
    options,
    await loadAppConfig({ environment: 'development' }),
  );

  if (!validation.valid) {
    throw new Error(`Config validation failed: ${validation.errors.join(', ')}`);
  }

  const port = parseInt(options.port ?? '3000', 10);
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

  // Connect to database, load server extensions, and initialize queues concurrently
  // while preserving error-reporting priority and deterministic log order.
  const queueWarnings: string[] = [];
  const [dbResult, extensionsResult, queuesResult] = await Promise.allSettled([
    resolveDatabaseConnection(config.database, options),
    loadServerExtensions(undefined, resources.decisions),
    resolveRuntimeQueues(config, {
      preferInMemory: true,
      onWarning: (message) => queueWarnings.push(message),
    }),
  ]);

  if (dbResult.status === 'rejected') {
    if (queuesResult.status === 'fulfilled') {
      await queuesResult.value.close().catch(() => {});
    }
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
    if (queuesResult.status === 'fulfilled') {
      await queuesResult.value.close().catch(() => {});
    }
    await closeDatabaseConnection(dbConnection).catch(() => {});
    throw extensionsResult.reason;
  }
  const extensions = extensionsResult.value;

  if (queuesResult.status === 'rejected') {
    await closeDatabaseConnection(dbConnection).catch(() => {});
    throw queuesResult.reason;
  }
  for (const message of queueWarnings) {
    warn(message);
  }
  const queues = queuesResult.value;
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
    decisions: extensions.decisions,
    enableStrictStructuredOutputs: extensions.enableStrictStructuredOutputs,
    authenticationRuntime: extensions.authenticationRuntime,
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

  // Process-level error handlers — catch crashes that bypass capability/flow hooks
  if (extensions.onProcessError) {
    const errorHook = extensions.onProcessError;
    process.on('uncaughtException', (err) => {
      logError(`Uncaught exception: ${err.message}`);
      Promise.resolve(
        errorHook({
          source: 'uncaughtException',
          message: err.message,
          stack: err.stack,
        }),
      ).catch((hookErr) => {
        logHookError('onProcessError', hookErr);
      });
    });
    process.on('unhandledRejection', (reason) => {
      const message =
        reason instanceof Error ? reason.message : String(reason ?? 'Unknown rejection');
      const stack = reason instanceof Error ? reason.stack : undefined;
      logError(`Unhandled rejection: ${message}`);
      Promise.resolve(
        errorHook({
          source: 'unhandledRejection',
          message,
          stack,
        }),
      ).catch((hookErr) => {
        logHookError('onProcessError', hookErr);
      });
    });
    info('Process-level error handlers registered');
  }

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
    .option('-p, --port <port>', 'Server port', '3000')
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
        return;
      }

      // Start the actual server if config is valid
      if (result.validation.valid) {
        try {
          await startDevServer(opts);
        } catch (err) {
          logError(`Failed to start server: ${err instanceof Error ? err.message : String(err)}`);
          info('Ensure the database is running and config is correct.');
        }
      }
    });
}
