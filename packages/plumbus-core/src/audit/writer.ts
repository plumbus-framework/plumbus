import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { AuditEvent, AuditWriter } from '../types/audit.js';
import { auditRecords } from './schema.js';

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

const MAX_DATABASE_AUDIT_INSERT_CHUNK = 500;

export function createDatabaseAuditWriter(db: PostgresJsDatabase): AuditWriter {
  return {
    async write(event: AuditEvent): Promise<void> {
      await db
        .insert(auditRecords)
        .values(toAuditInsertRow(event))
        .onConflictDoNothing({ target: auditRecords.id });
    },

    async writeMany(events: AuditEvent[]): Promise<void> {
      if (events.length === 0) return;
      if (events.length === 1) {
        const first = events[0];
        if (!first) return;
        await db
          .insert(auditRecords)
          .values(toAuditInsertRow(first))
          .onConflictDoNothing({ target: auditRecords.id });
        return;
      }
      const rows = events.map(toAuditInsertRow);
      let persistedCount = 0;
      for (let i = 0; i < rows.length; i += MAX_DATABASE_AUDIT_INSERT_CHUNK) {
        const chunk = rows.slice(i, i + MAX_DATABASE_AUDIT_INSERT_CHUNK);
        try {
          await db
            .insert(auditRecords)
            .values(chunk)
            .onConflictDoNothing({ target: auditRecords.id });
          persistedCount += chunk.length;
        } catch (error) {
          if (persistedCount > 0) {
            throw Object.assign(
              new Error(error instanceof Error ? error.message : String(error), { cause: error }),
              { persistedCount },
            );
          }
          throw error;
        }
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
  let head = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  let flushChain: Promise<void> = Promise.resolve();
  let thresholdFlushQueued = false;
  let timerFlushQueued = false;
  let closed = false;

  function compactQueue(): void {
    if (head === 0) return;
    if (head >= queue.length) {
      queue.length = 0;
      head = 0;
    } else if (head >= 1024 && head * 2 >= queue.length) {
      queue.splice(0, head);
      head = 0;
    }
  }

  function ensureTimer(): void {
    if (timer || closed) return;
    timer = setInterval(() => {
      if (!timerFlushQueued) {
        timerFlushQueued = true;
        void flushInternal(false, true);
      }
    }, flushIntervalMs);
    timer.unref?.();
  }

  function clearTimerIfIdle(): void {
    if (timer && queue.length - head === 0) {
      clearInterval(timer);
      timer = null;
    }
  }

  async function drainQueue(rethrow: boolean, drainAll: boolean): Promise<void> {
    thresholdFlushQueued = false;
    if (drainAll) {
      timerFlushQueued = false;
    }
    let firstError: unknown;
    let hasError = false;
    const minBatch = drainAll ? 1 : maxBatchSize;
    while (queue.length - head >= minBatch) {
      const end = Math.min(head + maxBatchSize, queue.length);
      const batch = queue.slice(head, end);
      head = end;
      compactQueue();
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
    if (queue.length - head > 0 && !closed) {
      ensureTimer();
    } else {
      clearTimerIfIdle();
    }
    if (hasError) {
      throw firstError;
    }
  }

  function flushInternal(rethrow: boolean, drainAll: boolean): Promise<void> {
    const next = flushChain.then(
      () => drainQueue(rethrow, drainAll),
      () => drainQueue(rethrow, drainAll),
    );
    flushChain = next.catch(() => {});
    return next;
  }

  return {
    get pendingCount(): number {
      return queue.length - head;
    },

    async write(event: AuditEvent): Promise<void> {
      const row = toAuditInsertRow(event);
      if (closed) {
        await db.insert(auditRecords).values(row).onConflictDoNothing({ target: auditRecords.id });
        return;
      }

      const pending = queue.length - head;
      if (pending >= maxQueueSize) {
        const overflow = pending - maxQueueSize + 1;
        head += overflow;
        compactQueue();
        options.onError?.(new Error('Batched audit queue overflow'), overflow);
      }
      queue.push(row);

      if (queue.length - head >= maxBatchSize) {
        if (!thresholdFlushQueued) {
          thresholdFlushQueued = true;
          void flushInternal(false, false);
        }
      } else {
        ensureTimer();
      }
    },

    async writeMany(events: AuditEvent[]): Promise<void> {
      if (events.length === 0) return;
      const rows = events.map(toAuditInsertRow);
      if (closed) {
        for (let i = 0; i < rows.length; i += MAX_DATABASE_AUDIT_INSERT_CHUNK) {
          await db
            .insert(auditRecords)
            .values(rows.slice(i, i + MAX_DATABASE_AUDIT_INSERT_CHUNK))
            .onConflictDoNothing({ target: auditRecords.id });
        }
        return;
      }

      if (queue.length + rows.length > maxQueueSize) {
        const overflow = queue.length + rows.length - maxQueueSize;
        if (overflow >= queue.length) {
          queue.length = 0;
        } else {
          queue.splice(0, overflow);
        }
        options.onError?.(new Error('Batched audit queue overflow'), overflow);
      }
      const accepted = rows.length > maxQueueSize ? rows.slice(rows.length - maxQueueSize) : rows;
      queue.push(...accepted);

      if (queue.length >= maxBatchSize) {
        void flushInternal(false, false);
      } else {
        ensureTimer();
      }
    },

    async flush(): Promise<void> {
      await flushInternal(true, true);
    },

    async close(): Promise<void> {
      closed = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      await flushInternal(true, true);
    },
  };
}
