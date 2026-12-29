// ── Audit Record ──
export interface AuditRecord {
  id: string;
  actor: string;
  tenantId?: string;
  timestamp: Date;
  component: string;
  action: string;
  outcome: 'success' | 'failure' | 'denied';
  metadata?: Record<string, unknown>;
  maskedFields?: string[];
}

export interface AuditEvent {
  /** Stable id for idempotent write retries. */
  id?: string;
  actor?: string;
  tenantId?: string;
  component: string;
  action: string;
  outcome: 'success' | 'failure' | 'denied';
  timestamp?: Date;
  metadata?: Record<string, unknown>;
  maskedFields?: string[];
}

export interface AuditWriter {
  write(event: AuditEvent): Promise<void>;
  /** Optional batched write for persisting multiple audit events in one round-trip. */
  writeMany?(events: AuditEvent[]): Promise<void>;
}

export interface AuditRecordOptions {
  /** Optional stable id for idempotent writes/retries. */
  id?: string;
}

// ── Audit Service ──
export interface AuditService {
  record(
    eventType: string,
    metadata?: Record<string, unknown>,
    options?: AuditRecordOptions,
  ): Promise<void>;
  /** Optional batched record for writing multiple audit entries in a single round-trip. */
  recordMany?(
    entries: Array<{ id?: string; eventType: string; metadata?: Record<string, unknown> }>,
  ): Promise<void>;
}
