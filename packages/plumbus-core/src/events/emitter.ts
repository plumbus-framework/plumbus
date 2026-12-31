import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { randomUUID } from 'node:crypto';
import type { AuditService } from '../types/audit.js';
import type { EventService } from '../types/context.js';
import type { EventEnvelope } from '../types/event.js';
import type { AuthContext } from '../types/security.js';
import { outboxTable } from './outbox.js';
import type { EventRegistry } from './registry.js';

export interface EventEmitterConfig {
  db: PostgresJsDatabase;
  auth: AuthContext;
  registry: EventRegistry;
  audit?: AuditService;
  /** Optional correlation ID propagated from the triggering request/flow */
  correlationId?: string;
  /** Optional causation ID linking to the originating event */
  causationId?: string;
  /** Resolve causation at emit time (e.g. nested capability invocation caller). */
  getCausationId?: () => string | undefined;
}

/**
 * Create an EventService that validates payloads against registered schemas,
 * writes events to the outbox table (so they can be dispatched transactionally),
 * and records audit entries for each emission.
 */
export function createEventEmitter(config: EventEmitterConfig): EventService {
  const { db, auth, registry, audit, correlationId, causationId, getCausationId } = config;

  function buildEnvelope(eventName: string, payload: unknown): EventEnvelope {
    const eventDef = registry.get(eventName);
    if (eventDef) {
      const parseResult = eventDef.payload.safeParse(payload);
      if (!parseResult.success) {
        throw new Error(`Event "${eventName}": invalid payload — ${parseResult.error.message}`);
      }
    }

    return {
      id: randomUUID(),
      eventType: eventName,
      version: eventDef?.version ?? '1',
      occurredAt: new Date(),
      actor: auth.userId ?? 'anonymous',
      tenantId: auth.tenantId,
      correlationId: correlationId ?? randomUUID(),
      causationId: getCausationId?.() ?? causationId,
      payload: payload as Record<string, unknown>,
    };
  }

  function outboxRow(envelope: EventEnvelope): typeof outboxTable.$inferInsert {
    return {
      ...envelope,
      tenantId: envelope.tenantId ?? null,
      causationId: envelope.causationId ?? null,
      status: 'pending',
    };
  }

  return {
    async emit(eventName: string, payload: unknown): Promise<void> {
      const envelope = buildEnvelope(eventName, payload);
      await db.insert(outboxTable).values(outboxRow(envelope));

      if (audit) {
        await audit.record(`event.emitted.${eventName}`, {
          eventId: envelope.id,
          eventType: eventName,
          actor: envelope.actor,
          tenantId: envelope.tenantId,
          outcome: 'success',
        });
      }
    },

    async emitMany(events): Promise<void> {
      if (events.length === 0) return;

      const envelopes = events.map(({ eventName, payload }) => buildEnvelope(eventName, payload));
      await db.insert(outboxTable).values(envelopes.map(outboxRow));

      if (audit) {
        const first = envelopes[0];
        if (!first) return;
        await audit.record('event.emitted.batch', {
          count: envelopes.length,
          eventType: first.eventType,
          actor: first.actor,
          tenantId: first.tenantId,
          outcome: 'success',
        });
      }
    },
  };
}
