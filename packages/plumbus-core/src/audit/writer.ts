import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { AuditEvent, AuditWriter } from '../types/audit.js';
import { auditRecords } from './schema.js';

/** Rows per INSERT of `writeMany` (9 parameters a row, far under the 65,535 limit). */
export const AUDIT_WRITE_BATCH_SIZE = 1000;

interface AuditInsertRow {
  id: string;
  actor: string;
  tenantId: string | null;
  component: string;
  action: string;
  outcome: AuditEvent['outcome'];
  metadata: Record<string, unknown> | null;
  maskedFields: string[] | null;
  timestamp: Date;
}

function toAuditInsertRow(event: AuditEvent): AuditInsertRow {
  return {
    id: event.id ?? crypto.randomUUID(),
    actor: event.actor ?? 'anonymous',
    tenantId: event.tenantId ?? null,
    component: event.component,
    action: event.action,
    outcome: event.outcome,
    metadata: event.metadata ?? null,
    maskedFields: event.maskedFields ?? null,
    timestamp: event.timestamp ?? new Date(),
  };
}

export function createDatabaseAuditWriter(db: PostgresJsDatabase): AuditWriter {
  return {
    async write(event: AuditEvent): Promise<void> {
      await db
        .insert(auditRecords)
        .values(toAuditInsertRow(event))
        .onConflictDoNothing({ target: auditRecords.id });
    },
    async writeMany(events: AuditEvent[]): Promise<void> {
      for (let start = 0; start < events.length; start += AUDIT_WRITE_BATCH_SIZE) {
        await db
          .insert(auditRecords)
          .values(events.slice(start, start + AUDIT_WRITE_BATCH_SIZE).map(toAuditInsertRow))
          .onConflictDoNothing({ target: auditRecords.id });
      }
    },
  };
}

export interface BatchedAuditWriterOptions {
  /** Maximum time in ms before buffered audit rows are flushed (default: 500). */
  flushIntervalMs?: number;
  /** Flush immediately when this many records accumulate (default: 50). */
  maxBatchSize?: number;
  /** Maximum queued rows retained in memory if the database is slow/unreachable (default: 10_000). */
  maxQueueSize?: number;
  /** Optional callback invoked when a flush fails or drops records. */
  onError?: (error: unknown, droppedCount: number) => void;
}

export interface BatchedAuditWriter extends AuditWriter {
  /** Flush all currently buffered audit records to PostgreSQL. */
  flush(): Promise<void>;
  /** Stop the background timer and flush all remaining buffered records. */
  close(): Promise<void>;
  /** Number of audit records currently buffered in memory. */
  readonly pendingCount: number;
}

const DEFAULT_FLUSH_INTERVAL_MS = 500;
const DEFAULT_MAX_BATCH_SIZE = 50;
const MAX_SAFE_BATCH_SIZE = 5_000;
const DEFAULT_MAX_QUEUE_SIZE = 10_000;

/**
 * Opt-in batched PostgreSQL audit writer.
 * Buffers `write()` calls and flushes multi-row `INSERT`s on size threshold,
 * timer interval, or explicit `flush()`/`close()` during shutdown.
 * Synchronous `createDatabaseAuditWriter()` remains the default for strict
 * per-request durability.
 */
export function createBatchedAuditWriter(
  db: PostgresJsDatabase,
  options: BatchedAuditWriterOptions = {},
): BatchedAuditWriter {
  const flushIntervalMs = Math.max(
    10,
    Math.floor(options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS),
  );
  const maxBatchSize = Math.min(
    MAX_SAFE_BATCH_SIZE,
    Math.max(1, Math.floor(options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE)),
  );
  const maxQueueSize = Math.max(
    maxBatchSize,
    Math.floor(options.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE),
  );

  const queue: AuditInsertRow[] = [];
  let timer: ReturnType<typeof setInterval> | null = null;
  let flushChain: Promise<void> = Promise.resolve();
  let closed = false;

  function ensureTimer(): void {
    if (timer || closed) return;
    timer = setInterval(() => {
      void flushInternal(false);
    }, flushIntervalMs);
    timer.unref?.();
  }

  function clearTimerIfIdle(): void {
    if (timer && queue.length === 0) {
      clearInterval(timer);
      timer = null;
    }
  }

  async function drainQueue(rethrow: boolean): Promise<void> {
    let firstError: unknown;
    let hasError = false;
    while (queue.length > 0) {
      const batch = queue.splice(0, maxBatchSize);
      try {
        await db
          .insert(auditRecords)
          .values(batch)
          .onConflictDoNothing({ target: auditRecords.id });
      } catch (err) {
        options.onError?.(err, batch.length);
        if (rethrow && !hasError) {
          firstError = err;
          hasError = true;
        }
      }
    }
    clearTimerIfIdle();
    if (hasError) {
      throw firstError;
    }
  }

  function flushInternal(rethrow: boolean): Promise<void> {
    const next = flushChain.then(
      () => drainQueue(rethrow),
      () => drainQueue(rethrow),
    );
    flushChain = next.catch(() => {});
    return next;
  }

  return {
    get pendingCount(): number {
      return queue.length;
    },

    async write(event: AuditEvent): Promise<void> {
      const row = toAuditInsertRow(event);
      if (closed) {
        await db.insert(auditRecords).values(row).onConflictDoNothing({ target: auditRecords.id });
        return;
      }

      if (queue.length >= maxQueueSize) {
        const overflow = queue.length - maxQueueSize + 1;
        queue.splice(0, overflow);
        options.onError?.(new Error('Batched audit queue overflow'), overflow);
      }
      queue.push(row);

      if (queue.length >= maxBatchSize) {
        void flushInternal(false);
      } else {
        ensureTimer();
      }
    },

    async flush(): Promise<void> {
      await flushInternal(true);
    },

    async close(): Promise<void> {
      closed = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      await flushInternal(true);
    },
  };
}
