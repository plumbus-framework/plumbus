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
): Promise<void> {
  if (!audit) return;
  try {
    await audit.record(action, metadata);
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

/**
 * Records a batch of pipeline audit entries in one round-trip when the
 * AuditService supports `recordMany`, falling back to concurrent `record()`
 * calls for custom AuditService implementations. Best-effort: failures are
 * logged and never throw.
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
    try {
      await audit.recordMany(
        entries.map((entry) => ({ eventType: entry.action, metadata: entry.metadata })),
      );
      return;
    } catch (err) {
      const first = entries[0];
      const details = {
        action: first?.action ?? 'batch',
        eventId: first?.metadata.eventId,
        count: entries.length,
        error: err instanceof Error ? err.message : String(err),
      };
      if (logger) logger.error('Event pipeline audit write failed', details);
      else console.error('[plumbus] event pipeline audit write failed', details);
      // Fall back to individual record() writes so a single bad entry does not drop the batch.
    }
  }
  await Promise.allSettled(
    entries.map((entry) => recordPipelineAudit(audit, logger, entry.action, entry.metadata)),
  );
}
