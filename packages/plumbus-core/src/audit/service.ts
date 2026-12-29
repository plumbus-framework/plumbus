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

  function buildEvent(eventType: string, metadata?: Record<string, unknown>) {
    const parsedOutcome = auditOutcomeSchema.safeParse(metadata?.outcome ?? 'success');
    if (!parsedOutcome.success) throw createErrorService().validation('Invalid audit outcome');
    const outcome = parsedOutcome.data;
    const maskedFields = (metadata?._maskedFields as string[]) ?? undefined;

    const storedMetadata = metadata ? { ...metadata } : undefined;
    if (storedMetadata) {
      delete storedMetadata._maskedFields;
    }

    return {
      id: crypto.randomUUID(),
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

  return {
    async record(eventType: string, metadata?: Record<string, unknown>): Promise<void> {
      const event = buildEvent(eventType, metadata);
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
      const events = entries.map((entry) => buildEvent(entry.eventType, entry.metadata));
      if (writer.writeMany) {
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            await writer.writeMany(events);
            return;
          } catch (error) {
            if (attempt === 2)
              throw createErrorService().internal('Audit persistence failed', { cause: error });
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
      const firstRejected = results.find(
        (result): result is PromiseRejectedResult => result.status === 'rejected',
      );
      if (firstRejected) {
        throw firstRejected.reason;
      }
    },
  };
}
