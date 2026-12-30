import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { type AuditWriteFailure, createAuditService } from '../audit/service.js';
import type { EntityRegistry } from '../data/registry.js';
import { createEventEmitter } from '../events/emitter.js';
import type { EventRegistry } from '../events/registry.js';
import type { AuditService, AuditWriter } from '../types/audit.js';
import type { ContextDependencies } from '../types/context.js';
import type { AuthContext } from '../types/security.js';
import {
  createTransactionRunner,
  type DurableDispatchRunnerConfig,
} from './transactional-outbox.js';

export interface WireContextDependenciesOptions {
  db: PostgresJsDatabase;
  auth: AuthContext;
  entities: EntityRegistry;
  events: EventRegistry;
  audit?: AuditService;
  /** Optional shared AuditWriter passed to `createAuditService` when `audit` is omitted. */
  auditWriter?: AuditWriter;
  bypassTenantScope?: boolean;
  correlationId?: string;
  traceparent?: string;
  onTelemetrySpan?: import('../observability/index.js').TelemetrySpanHook;
  getCausationId?: () => string | undefined;
  encryptionKey?: Buffer;
  durableDispatch?: DurableDispatchRunnerConfig;
  /**
   * Told about every audit record of work already done that could not be written (the default
   * service's `onWriteFailure`; default an error-level log line). Ignored when `audit` is given.
   */
  onAuditWriteFailure?: (failure: AuditWriteFailure) => void;
}

/**
 * Build ContextDependencies with outer-db audit, request-scoped data/events,
 * and a `withTransaction` hook for transactional outbox execution.
 */
export function wireContextDependencies(
  options: WireContextDependenciesOptions,
  extras: Partial<ContextDependencies> = {},
): ContextDependencies {
  const audit =
    options.audit ??
    createAuditService({
      db: options.db,
      auth: options.auth,
      ...(options.auditWriter ? { writer: options.auditWriter } : {}),
      ...(options.onAuditWriteFailure ? { onWriteFailure: options.onAuditWriteFailure } : {}),
    });
  const data = options.entities.createDataService({
    db: options.db,
    auth: options.auth,
    audit,
    bypassTenantScope: options.bypassTenantScope,
    encryptionKey: options.encryptionKey,
  });
  const eventService = createEventEmitter({
    db: options.db,
    auth: options.auth,
    registry: options.events,
    audit,
    correlationId: options.correlationId,
    getCausationId: options.getCausationId,
  });
  const withTransaction = createTransactionRunner({
    db: options.db,
    entities: options.entities,
    events: options.events,
    getAuth: () => options.auth,
    getAudit: () => audit,
    getCausationId: options.getCausationId,
    correlationId: options.correlationId,
    bypassTenantScope: options.bypassTenantScope,
    encryptionKey: options.encryptionKey,
    durableDispatch: options.durableDispatch,
    getOuterData: () => data,
  });

  return {
    auth: options.auth,
    data,
    events: eventService,
    audit,
    withTransaction,
    correlationId: options.correlationId,
    traceparent: options.traceparent,
    onTelemetrySpan: options.onTelemetrySpan,
    ...extras,
  };
}
