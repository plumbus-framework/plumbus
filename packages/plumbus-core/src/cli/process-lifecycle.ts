import { logHookError } from '../errors/hook-log.js';
import type { ServerConfig } from '../server/index.js';
import { info, error as logError } from './utils.js';

interface ProcessLifecycle {
  onProcessError?: ServerConfig['onProcessError'];
  worker?: { shutdownTimeoutMs?: number; durable: boolean };
  stop: () => Promise<void>;
}

function shutdownDeadlineMs(worker: ProcessLifecycle['worker']): number {
  // Retain the CLI's original budget for HTTP, database and other cleanup.
  const cleanupMs = 10_000;
  if (!worker) return cleanupMs;

  // WorkerPool.stop can wait for two claim releases, drain, abandonment grace
  // and queue close. Memory deliveries get a separate drain after flow steps.
  const timeoutMs = worker.shutdownTimeoutMs ?? 10_000;
  const windows = worker.durable ? 4 : 5;
  const graceMs = Math.min(timeoutMs, 1_000);
  // Larger delays overflow Node's timers and would force exit almost immediately.
  return Math.min(2_147_483_647, cleanupMs + windows * timeoutMs + graceMs);
}

function registerErrorHandlers(hook: NonNullable<ServerConfig['onProcessError']>): void {
  function report(details: Parameters<typeof hook>[0]): void {
    void Promise.resolve()
      .then(() => hook(details))
      .catch((err) => logHookError('onProcessError', err));
  }

  process.on('uncaughtException', (err) => {
    logError(`Uncaught exception: ${err.message}`);
    report({ source: 'uncaughtException', message: err.message, stack: err.stack });
  });
  process.on('unhandledRejection', (reason) => {
    const message =
      reason instanceof Error ? reason.message : String(reason ?? 'Unknown rejection');
    logError(`Unhandled rejection: ${message}`);
    report({
      source: 'unhandledRejection',
      message,
      stack: reason instanceof Error ? reason.stack : undefined,
    });
  });
  info('Process-level error handlers registered');
}

/** Install the same process hooks and bounded shutdown for dev, start and worker. */
export function registerProcessLifecycle({ onProcessError, worker, stop }: ProcessLifecycle) {
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    info('Graceful shutdown initiated...');
    const timeoutMs = shutdownDeadlineMs(worker);
    const deadline = setTimeout(() => {
      logError(`Graceful shutdown timed out after ${timeoutMs / 1000}s — forcing exit`);
      process.exit(1);
    }, timeoutMs);
    deadline.unref();
    await stop();
    clearTimeout(deadline);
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
  if (onProcessError) registerErrorHandlers(onProcessError);
  return shutdown;
}
