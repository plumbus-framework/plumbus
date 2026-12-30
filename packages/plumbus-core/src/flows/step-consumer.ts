import { FlowDefinitionUnavailableError, FlowStepAbandonedError } from '../errors/index.js';
import type { EventQueue } from '../events/queue.js';
import type { PlumbusMetrics } from '../observability/metrics.js';
import type { ExecutionContext, LoggerService } from '../types/context.js';
import type { createFlowEngine } from './engine.js';
import { parseFlowStepExecutionId } from './flow-queue.js';
import { FlowStatus } from './state-machine.js';

export interface FlowStepConsumerConfig {
  flowsQueue: EventQueue;
  engine: ReturnType<typeof createFlowEngine>;
  buildContext: () => ExecutionContext;
  logger?: LoggerService;
  metrics?: PlumbusMetrics;
  /** Re-enqueue when execution still running after a drain cycle. */
  onReenqueue?: (executionId: string) => Promise<void>;
  /**
   * Optional shared concurrency limiter slot acquisition (shared with the DB poll loop
   * so queue wakes and polled flows obey the same per-worker `flowConcurrency` cap).
   * Returns a release callback, or `null` when the worker is shutting down.
   */
  acquireSlot?: () => Promise<(() => void) | null>;
  maxStepsPerCycle?: number;
}

/**
 * Subscribe to the flows queue and execute flow steps when wake messages arrive.
 * Complements the DB poll loop — queue provides immediate wake, poll is fallback.
 */
export function createFlowStepConsumer(config: FlowStepConsumerConfig): {
  start(): void;
  stop(): void;
  /** Wake messages still being handled (settles when each handler returns). */
  inFlight(): Promise<void>[];
} {
  const { flowsQueue, engine, buildContext, logger, onReenqueue, metrics } = config;
  const maxSteps = config.maxStepsPerCycle ?? 1000;
  let unsubscribe: (() => void) | null = null;
  const handling = new Set<Promise<void>>();

  function trackEnvelope(envelope: { eventType: string }): Promise<void> {
    const handled = handleEnvelope(envelope);
    const settled = handled.then(
      () => undefined,
      () => undefined,
    );
    handling.add(settled);
    void settled.finally(() => handling.delete(settled));
    return handled;
  }

  async function handleEnvelope(envelope: { eventType: string }): Promise<void> {
    const executionId = parseFlowStepExecutionId(envelope.eventType);
    if (!executionId) return;

    const releaseSlot = config.acquireSlot ? await config.acquireSlot() : null;
    if (config.acquireSlot && !releaseSlot) {
      throw new FlowStepAbandonedError(executionId, { reason: 'worker_shutdown' });
    }

    try {
      const claimed = await engine.claimExecution(executionId);
      if (!claimed && engine.claimsPaused) {
        // The worker is shutting down: do not acknowledge the wake, so a durable queue hands it
        // to another worker (any claim this call made was released for it).
        throw new FlowStepAbandonedError(executionId, { reason: 'worker_shutdown' });
      }
      if (!claimed) {
        logger?.debug?.('Flow step wake skipped — execution not claimable', { executionId });
        return;
      }

      let stepsRun = 0;
      const started = Date.now();
      try {
        const baseCtx = buildContext();
        while (stepsRun < maxSteps) {
          const result = await engine.runNext(
            executionId,
            baseCtx,
            claimed.leaseToken ?? undefined,
          );
          stepsRun += 1;
          if (result.status !== FlowStatus.Running) {
            metrics?.flowCompleted.inc({ source: 'queue' });
            return;
          }
        }
        // More steps are left: give the claim up, or the wake below could not claim the
        // execution until its lease ran out.
        await engine.releaseClaim(executionId, claimed.leaseToken ?? undefined);
        if (onReenqueue) {
          await onReenqueue(executionId);
        }
      } catch (err) {
        if (err instanceof FlowStepAbandonedError) {
          // The worker shut down mid-step: nothing was committed and the lease is left to
          // expire. Reject so a durable queue does not acknowledge the wake message.
          logger?.warn('Flow step abandoned at worker shutdown; lease left to expire', {
            executionId,
          });
          throw err;
        }
        // A missing definition released the execution for another worker; nothing failed.
        if (!(err instanceof FlowDefinitionUnavailableError)) {
          metrics?.flowFailed.inc({ source: 'queue' });
          logger?.error('Flow step consumer failed', {
            executionId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        try {
          await engine.markFailedFromRunner(executionId, err, claimed.leaseToken ?? undefined);
        } catch (finalizeErr) {
          logger?.error('Failed to finalize flow after step consumer error', {
            executionId,
            error: finalizeErr instanceof Error ? finalizeErr.message : String(finalizeErr),
          });
        }
      } finally {
        metrics?.flowStepDuration.observe(Date.now() - started, {
          source: 'queue',
        });
      }
    } finally {
      releaseSlot?.();
    }
  }

  return {
    start() {
      if (unsubscribe) return;
      unsubscribe = flowsQueue.subscribe(trackEnvelope);
    },
    stop() {
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
    },
    inFlight() {
      return [...handling];
    },
  };
}
