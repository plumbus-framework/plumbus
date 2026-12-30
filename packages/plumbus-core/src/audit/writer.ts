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
  /**
   * Called when records are lost: the queue overflowed, or they could not be saved after
   * retrying connection failures and inserting the batch's records one by one.
   */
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
/** Waits between attempts when the database is briefly unavailable. */
const TRANSIENT_RETRY_DELAYS_MS = [100, 400, 1_000];

/** SQLSTATE or driver code of an error, looking through wrappers such as Drizzle's. */
export function databaseErrorCode(error: unknown): string | undefined {
  let current = error;
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/** True when the same insert may succeed shortly: connection, resource or restart problems. */
function isTransientDatabaseError(error: unknown): boolean {
  const code = databaseErrorCode(error);
  return (
    code !== undefined &&
    /^(08...|40001|40P01|53...|57P0[1-3]|CONNECT.*|ECONN.*|EPIPE|ETIMEDOUT|ENOTFOUND|EAI_AGAIN)$/.test(
      code,
    )
  );
}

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
        void flushInternal(false, 'timer');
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

  async function insertRows(rows: AuditInsertRow[]): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await db.insert(auditRecords).values(rows).onConflictDoNothing({ target: auditRecords.id });
        return;
      } catch (err) {
        const delayMs = TRANSIENT_RETRY_DELAYS_MS[attempt];
        if (delayMs === undefined || !isTransientDatabaseError(err)) throw err;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  /**
   * Save a batch. One record the database rejects must not take the others with it, so a
   * rejected batch is inserted record by record; ids make repeating an insert harmless.
   * Returns what was lost, if anything.
   */
  async function persistBatch(
    batch: AuditInsertRow[],
  ): Promise<{ error: unknown; dropped: number } | undefined> {
    try {
      await insertRows(batch);
      return undefined;
    } catch (batchError) {
      if (batch.length === 1 || isTransientDatabaseError(batchError)) {
        return { error: batchError, dropped: batch.length };
      }
    }
    let lost: { error: unknown; dropped: number } | undefined;
    for (let i = 0; i < batch.length; i++) {
      const row = batch[i];
      if (!row) continue;
      try {
        await insertRows([row]);
      } catch (error) {
        const dropped = isTransientDatabaseError(error) ? batch.length - i : 1;
        lost = { error: lost?.error ?? error, dropped: (lost?.dropped ?? 0) + dropped };
        if (dropped !== 1) break;
      }
    }
    return lost;
  }

  type DrainMode = 'threshold' | 'timer' | 'all';

  async function drainQueue(rethrow: boolean, mode: DrainMode): Promise<void> {
    thresholdFlushQueued = false;
    if (mode === 'timer' || mode === 'all') {
      timerFlushQueued = false;
    }
    let firstError: unknown;
    let hasError = false;
    // Timer flushes bound sub-batch draining to the backlog present when the timer
    // began draining so a steady trickle arriving mid-flush cannot degenerate into
    // continuous 1-row INSERTs. Full batches still drain immediately, and explicit
    // flush()/close() ('all') always drains until the queue is empty.
    let timerRemaining = mode === 'timer' ? queue.length - head : 0;
    while (
      mode === 'all'
        ? queue.length - head > 0
        : mode === 'timer'
          ? queue.length - head >= maxBatchSize || (timerRemaining > 0 && queue.length - head > 0)
          : queue.length - head >= maxBatchSize
    ) {
      const end = Math.min(head + maxBatchSize, queue.length);
      const batch = queue.slice(head, end);
      head = end;
      if (mode === 'timer' && timerRemaining > 0) {
        timerRemaining = Math.max(0, timerRemaining - batch.length);
      }
      compactQueue();
      const lost = await persistBatch(batch);
      if (lost) {
        options.onError?.(lost.error, lost.dropped);
        if (rethrow && !hasError) {
          firstError = lost.error;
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

  function flushInternal(rethrow: boolean, mode: DrainMode): Promise<void> {
    const next = flushChain.then(
      () => drainQueue(rethrow, mode),
      () => drainQueue(rethrow, mode),
    );
    flushChain = next.catch(() => {});
    return next;
  }

  function enqueueRows(rows: AuditInsertRow[]): void {
    if (rows.length === 0) return;
    const pending = queue.length - head;
    const total = pending + rows.length;
    let accepted = rows;
    if (total > maxQueueSize) {
      const overflow = total - maxQueueSize;
      if (overflow >= pending) {
        queue.length = 0;
        head = 0;
        accepted = rows.slice(rows.length - maxQueueSize);
      } else {
        head += overflow;
        compactQueue();
      }
      options.onError?.(new Error('Batched audit queue overflow'), overflow);
    }
    for (const row of accepted) {
      queue.push(row);
    }
    if (queue.length - head >= maxBatchSize) {
      if (!thresholdFlushQueued) {
        thresholdFlushQueued = true;
        void flushInternal(false, 'threshold');
      }
    } else {
      ensureTimer();
    }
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
      enqueueRows([row]);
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
      enqueueRows(rows);
    },

    async flush(): Promise<void> {
      await flushInternal(true, 'all');
    },

    async close(): Promise<void> {
      closed = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      await flushInternal(true, 'all');
    },
  };
}
