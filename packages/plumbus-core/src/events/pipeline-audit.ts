import type { AuditService } from '../types/audit.js';
import type { LoggerService } from '../types/context.js';

/**
 * Records an outbox-dispatch or event-delivery audit entry. These entries are
 * best-effort bookkeeping: a failed audit write is logged and never stops a
 * publish, a consumer handler, or a dead-letter write. Capabilities that run
 * inside a consumer still record (and enforce) their own audit.
 *
 * `metadata.outcome` must stay within what `createAuditService` accepts
 * (`success | failure | denied`); retry vs dead-letter detail belongs in other
 * metadata fields.
 */
export async function recordPipelineAudit(
  audit: AuditService | undefined,
  logger: LoggerService | undefined,
  action: string,
  metadata: Record<string, unknown>,
  id?: string,
): Promise<void> {
  if (!audit) return;
  try {
    if (id !== undefined) {
      await audit.record(action, metadata, { id });
    } else {
      await audit.record(action, metadata);
    }
  } catch (err) {
    const details = {
      action,
      eventId: metadata.eventId,
      error: err instanceof Error ? err.message : String(err),
    };
    if (logger) logger.error('Event pipeline audit write failed', details);
    else console.error('[plumbus] event pipeline audit write failed', details);
  }
}

export interface PipelineAuditEntry {
  action: string;
  metadata: Record<string, unknown>;
}

function extractBatchFailureInfo(
  err: unknown,
  total: number,
): { failedIndices?: number[]; alreadyRetriedIndividually: boolean } {
  if (!err || typeof err !== 'object') {
    return { alreadyRetriedIndividually: false };
  }
  const container =
    'metadata' in err && err.metadata && typeof err.metadata === 'object'
      ? (err.metadata as Record<string, unknown>)
      : (err as Record<string, unknown>);
  const alreadyRetriedIndividually = container.alreadyRetriedIndividually === true;
  if (Array.isArray(container.failedIndices)) {
    const unique = new Set<number>();
    for (const value of container.failedIndices) {
      if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < total) {
        unique.add(value);
      }
    }
    return { failedIndices: Array.from(unique), alreadyRetriedIndividually };
  }
  return { alreadyRetriedIndividually };
}

/**
 * Records a batch of pipeline audit entries in one round-trip when the
 * AuditService supports `recordMany`, falling back to individual `record()`
 * calls for failed entries with pre-assigned stable IDs so already-persisted
 * entries are never duplicated. Best-effort: failures are logged and never throw.
 */
export async function recordPipelineAuditBatch(
  audit: AuditService | undefined,
  logger: LoggerService | undefined,
  entries: PipelineAuditEntry[],
): Promise<void> {
  if (!audit || entries.length === 0) return;
  if (entries.length === 1) {
    const single = entries[0];
    if (single) await recordPipelineAudit(audit, logger, single.action, single.metadata);
    return;
  }
  if (audit.recordMany) {
    const prepared = entries.map((entry) => ({
      id: crypto.randomUUID(),
      entry,
    }));
    try {
      await audit.recordMany(
        prepared.map(({ id, entry }) => ({
          id,
          eventType: entry.action,
          metadata: entry.metadata,
        })),
      );
      return;
    } catch (err) {
      const { failedIndices, alreadyRetriedIndividually } = extractBatchFailureInfo(
        err,
        prepared.length,
      );
      const errorMsg = err instanceof Error ? err.message : String(err);
      if (alreadyRetriedIndividually) {
        const indicesToLog =
          failedIndices && failedIndices.length > 0
            ? failedIndices
            : prepared.map((_item, idx) => idx);
        for (const idx of indicesToLog) {
          const item = prepared[idx];
          if (!item) continue;
          const details = {
            action: item.entry.action,
            eventId: item.entry.metadata.eventId,
            error: errorMsg,
          };
          if (logger) logger.error('Event pipeline audit write failed', details);
          else console.error('[plumbus] event pipeline audit write failed', details);
        }
        return;
      }

      const first = entries[0];
      const details = {
        action: first?.action ?? 'batch',
        eventId: first?.metadata.eventId,
        count: entries.length,
        error: errorMsg,
      };
      if (logger) logger.error('Event pipeline audit write failed', details);
      else console.error('[plumbus] event pipeline audit write failed', details);

      // Fall back to individual record() writes ONLY for failed/unconfirmed entries,
      // reusing the pre-assigned stable IDs so ON CONFLICT deduplicates any partial writes.
      const itemsToRetry =
        failedIndices !== undefined
          ? failedIndices
              .map((idx) => prepared[idx])
              .filter((item): item is (typeof prepared)[number] => item !== undefined)
          : prepared;
      await Promise.allSettled(
        itemsToRetry.map(({ id, entry }) =>
          recordPipelineAudit(audit, logger, entry.action, entry.metadata, id),
        ),
      );
      return;
    }
  }
  await Promise.allSettled(
    entries.map((entry) => recordPipelineAudit(audit, logger, entry.action, entry.metadata)),
  );
}
