import { z } from 'zod';
import { createErrorService } from '../errors/index.js';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { AuditService, AuditWriter } from '../types/audit.js';
import type { AuthContext } from '../types/security.js';
import { createDatabaseAuditWriter } from './writer.js';

const auditOutcomeSchema = z.enum(['success', 'failure', 'denied']);

export interface AuditServiceConfig {
  db: PostgresJsDatabase;
  auth: AuthContext;
  /** Component name for this audit context (e.g. capability name) */
  component?: string;
  writer?: AuditWriter;
}

/**
 * Creates a persistent AuditService that writes records to PostgreSQL.
 */
export function createAuditService(config: AuditServiceConfig): AuditService {
  const { db, auth, component = 'system' } = config;
  const writer = config.writer ?? createDatabaseAuditWriter(db);

  function buildEvent(eventType: string, metadata?: Record<string, unknown>, id?: string) {
    const parsedOutcome = auditOutcomeSchema.safeParse(metadata?.outcome ?? 'success');
    if (!parsedOutcome.success) throw createErrorService().validation('Invalid audit outcome');
    const outcome = parsedOutcome.data;
    const maskedFields = (metadata?._maskedFields as string[]) ?? undefined;

    const storedMetadata = metadata ? { ...metadata } : undefined;
    if (storedMetadata) {
      delete storedMetadata._maskedFields;
    }

    return {
      id: id ?? crypto.randomUUID(),
      actor: auth.userId ?? 'anonymous',
      tenantId: auth.tenantId,
      component,
      action: eventType,
      outcome,
      timestamp: new Date(),
      metadata: storedMetadata,
      maskedFields,
    };
  }

  function getPersistedChunkCount(error: unknown, remaining: number): number {
    if (error && typeof error === 'object' && 'persistedCount' in error) {
      const count = (error as { persistedCount?: unknown }).persistedCount;
      if (typeof count === 'number' && Number.isFinite(count) && count > 0) {
        return Math.min(remaining, Math.floor(count));
      }
    }
    return 0;
  }

  return {
    async record(
      eventType: string,
      metadata?: Record<string, unknown>,
      options?: { id?: string },
    ): Promise<void> {
      const event = buildEvent(eventType, metadata, options?.id);
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await writer.write(event);
          return;
        } catch (error) {
          if (attempt === 2)
            throw createErrorService().internal('Audit persistence failed', { cause: error });
        }
      }
    },

    async recordMany(entries): Promise<void> {
      if (entries.length === 0) return;
      const events = entries.map((entry) => buildEvent(entry.eventType, entry.metadata, entry.id));
      if (writer.writeMany) {
        let persistedCount = 0;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            await writer.writeMany(events.slice(persistedCount));
            return;
          } catch (error) {
            persistedCount += getPersistedChunkCount(error, events.length - persistedCount);
            if (attempt === 2) {
              const failedIndices: number[] = [];
              for (let idx = persistedCount; idx < events.length; idx++) {
                failedIndices.push(idx);
              }
              throw createErrorService().internal('Audit persistence failed', {
                cause: error,
                failedIndices,
                alreadyRetriedIndividually: false,
              });
            }
          }
        }
        return;
      }
      const results = await Promise.allSettled(
        events.map(async (event) => {
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              await writer.write(event);
              return;
            } catch (error) {
              if (attempt === 2)
                throw createErrorService().internal('Audit persistence failed', { cause: error });
            }
          }
        }),
      );
      const failedIndices: number[] = [];
      let firstReason: unknown;
      for (let idx = 0; idx < results.length; idx++) {
        const result = results[idx];
        if (result?.status === 'rejected') {
          if (failedIndices.length === 0) firstReason = result.reason;
          failedIndices.push(idx);
        }
      }
      if (failedIndices.length > 0) {
        throw createErrorService().internal('Audit persistence failed', {
          cause: firstReason,
          failedIndices,
          alreadyRetriedIndividually: true,
        });
      }
    },
  };
}
